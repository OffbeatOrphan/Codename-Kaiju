// Package upstream is the one pool of connections to the Usenet provider. Who gets a connection is decided in
// schedule.go, and how one is used in conn.go.
package upstream

import (
	"bufio"
	"cmp"
	"context"
	"errors"
	"log/slog"
	"net"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/settings"
)

const (
	maxTries  = 3
	waitLimit = 30 * time.Second // a request in the queue without a connection
	// silentLimit closes a connection without a byte while something waits on it. A slow provider may need over 10 s to look
	// an old piece up, and AltMount gives a piece up after 15 s: this leaves 3 s to ask it again.
	silentLimit  = 12 * time.Second
	provingLimit = time.Second // a new login without an answer so long no longer keeps the next one waiting
	idleLimit    = 60 * time.Second
	sleptLimit   = idleLimit + 10*time.Second // without work so long, by the clock on the wall, only when the machine slept

	extraShare   = 5                      // one in so many of the plan's connections, at most, is on an extra ask
	shortSilence = 100 * time.Millisecond // no silence so short makes a provider slow
	slowFor      = 30 * time.Second       // how long it counts that the provider took long for an answer
	freshLimit   = 10 * time.Second       // a connection without work, not heard from for so long, may be dead: it gets no extra ask
	firstPause   = 250 * time.Millisecond // after a failed login; it doubles up to lastPause
	lastPause    = 30 * time.Second
)

// Pool is the one pool of connections to the provider.
type Pool struct {
	log  *slog.Logger
	dial func(context.Context, nntp.Provider) (net.Conn, error)

	ctx      context.Context // ends with Close
	cancel   context.CancelFunc
	wg       sync.WaitGroup
	recheck  chan struct{} // wakes the watchdog for a pause that began
	bodySize atomic.Int64  // how long the last long piece was, with a little to spare

	// mu is never held while anything goes over the network.
	mu         sync.Mutex
	closed     bool
	configured bool
	provider   nntp.Provider
	plan       int
	set        settings.Settings

	// generation counts the providers. A login begun for an earlier one is cancelled, and not used if it still works out.
	generation  int
	genCtx      context.Context
	genCancel   context.CancelFunc
	lastID      int64
	lastSeq     uint64
	queue       [nntp.CheckAhead + 1][2][kinds][]*request // by priority, side and kind; each in the order asked
	lastSide    nntp.Side                                 // who used a connection last: a plan of 1 goes by turns
	loginTests  []*loginWaiter                            // waiting for a place; turn is closed when they have it or cannot get it
	lastRefused bool                                      // the last login failed because the provider said no
	works       bool                                      // a login led to a good answer, and none has failed since
	extras      int                                       // extra asks on a connection now
	slowest     time.Duration                             // the longest silence that ended in an answer lately
	slowestAt   time.Time                                 // when it ended

	// Every place in the plan is one of these.
	conns   []*conn
	opening int // dialling and logging in
	testing int // login tests
	leaving int // logged in, but not needed any more

	fails      int // logins failed in a row
	pauseUntil time.Time
	peak       int
	drops      int
	loginError string
}

type loginWaiter struct {
	turn    chan struct{}
	granted bool
}

// New is a pool that holds no connection and answers Reason "closed" until Configure.
func New(log *slog.Logger) *Pool {
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Pool{log: log, dial: dial, ctx: ctx, cancel: cancel, recheck: make(chan struct{}, 1)}
}

// Configure changes the provider, the plan and the settings while the pool works.
func (p *Pool) Configure(pr nntp.Provider, plan int, s settings.Settings) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return
	}
	if !p.configured {
		p.wg.Add(1)
		go p.watchdog()
	}
	surplus := 0
	if !p.configured || p.provider != pr {
		if p.genCancel != nil {
			p.genCancel()
		}
		p.generation++
		p.genCtx, p.genCancel = context.WithCancel(p.ctx)
		p.fails, p.pauseUntil = 0, time.Time{}
		p.loginError, p.lastRefused, p.works = "", false, false
		surplus = len(p.conns)
	} else {
		surplus = p.testing - plan // one still logging in is let go when it finds no place
		for _, c := range p.conns {
			if c.usable() {
				surplus++
			}
		}
	}
	p.configured, p.provider, p.plan, p.set = true, pr, plan, s
	if plan < 1 {
		p.rejectLoginTestsLocked()
	}
	p.retireLocked(surplus)
	p.scheduleLocked()
	p.lookAgain() // the silence allowed may be shorter now
}

// lookAgain wakes the watchdog.
func (p *Pool) lookAgain() {
	select {
	case p.recheck <- struct{}{}:
	default:
	}
}

func (p *Pool) rejectLoginTestsLocked() {
	for _, w := range p.loginTests {
		close(w.turn)
	}
	p.loginTests = nil
}

// retireLocked retires n connections, those with the least to finish first.
func (p *Pool) retireLocked(n int) {
	for ; n > 0; n-- {
		c := p.leastBusyLocked((*conn).usable)
		if c == nil {
			return
		}
		c.retireLocked()
	}
}

// Submit asks for a piece at once, without ever blocking.
func (p *Pool) Submit(ctx context.Context, nr nntp.Request) *nntp.Pending {
	r := &request{Request: nr, kind: kindPiece, pending: nntp.NewPending()}
	if r.Verb == nntp.STAT {
		r.kind = kindStat
	}

	p.mu.Lock()
	var refused *nntp.Answer
	switch {
	case p.closed || !p.configured:
		refused = &nntp.Answer{Reason: "closed"}
	case ctx.Err() != nil:
		refused = &nntp.Answer{Reason: "cancelled"}
	case strings.ContainsAny(r.MsgID, "\r\n"):
		// It would be two commands with two answers, and every later answer on the connection would go to the wrong piece.
		refused = &nntp.Answer{Code: 501}
	default:
		r.stop = context.AfterFunc(ctx, func() { p.giveUp(r) })
		p.lastSeq++
		r.seq = p.lastSeq
		p.enqueueLocked(r)
		p.scheduleLocked()
	}
	p.mu.Unlock()

	if refused != nil {
		r.resolve(*refused)
	}
	return r.pending
}

func (p *Pool) enqueueLocked(r *request) {
	r.queued, r.since = true, time.Now()
	q := &p.queue[r.Priority][r.Side][r.kind]
	i, _ := slices.BinarySearchFunc(*q, r.seq, func(a *request, seq uint64) int { return cmp.Compare(a.seq, seq) })
	*q = slices.Insert(*q, i, r)
}

func (p *Pool) dequeueLocked(r *request) {
	if !r.queued {
		return
	}
	r.queued = false
	q := &p.queue[r.Priority][r.Side][r.kind]
	i := slices.Index(*q, r)
	*q = slices.Delete(*q, i, i+1)
}

// giveUp ends a request whose asker has gone. One on the wire stays in its pipeline, and its answer is thrown away.
func (p *Pool) giveUp(r *request) {
	p.mu.Lock()
	defer p.mu.Unlock()
	r.done = true
	r.pending.Resolve(nntp.Answer{MsgID: r.MsgID, Reason: "cancelled"})
	if r.queued {
		p.dequeueLocked(r)
		p.scheduleLocked() // others may have stood back for it
	}
}

// prove: the connection gave its first good answer, so its login works. One that retires may have the login of before.
func (p *Pool) prove(c *conn) {
	p.mu.Lock()
	defer p.mu.Unlock()
	c.proven = true
	if c.retiring {
		return
	}
	p.fails, p.pauseUntil, p.loginError, p.lastRefused, p.works = 0, time.Time{}, "", false, true
	p.scheduleLocked()
}

// spokeAgain: the provider answers on a connection that was silent. If for long, it is slow and the connection was not dead.
func (p *Pool) spokeAgain(c *conn, now time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(c.inflight) == 0 {
		return
	}
	if silent := now.Sub(c.silentSince()); silent >= p.slowest || now.Sub(p.slowestAt) > slowFor {
		p.slowest, p.slowestAt = silent, now
	}
}

// patienceLocked is how long a connection may be silent before it counts as late: limit, or longer than the provider took
// lately. What a provider that is only slow has not answered yet is no better asked elsewhere, where it takes a connection
// from other pieces.
func (p *Pool) patienceLocked(limit settings.Seconds) time.Duration {
	if p.slowest >= limit.D() && time.Since(p.slowestAt) <= slowFor {
		return p.slowest + time.Second
	}
	return limit.D()
}

// answered takes the request just answered off its connection, which then gets new work. refused: with this answer the
// provider serves nothing more on the connection. It says whether the asker gets the answer.
func (p *Pool) answered(c *conn, r *request, a nntp.Answer, refused *loginError) (final bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	c.doneLocked()
	if refused != nil && !c.proven && !c.retiring {
		p.loginFailedLocked(refused)
	}
	if c.retiring || refused != nil {
		c.retireLocked()
	}
	if refused != nil {
		r.tries++
	}
	switch {
	case r.done:
	case !a.Present() && !a.Missing() && len(r.on) > 0:
		// Another connection may do better.
	case refused != nil && p.tryAgainLocked(r):
	default:
		final, r.done = true, true
	}
	p.scheduleLocked()
	return final
}

// tryAgainLocked puts a request that no connection carries any more back in the queue; false when that was its last try.
func (p *Pool) tryAgainLocked(r *request) bool {
	if r.tries >= maxTries {
		r.done = true
		return false
	}
	p.enqueueLocked(r)
	return true
}

// lost takes a closed connection out of the pool. What waited on it is asked again.
func (p *Pool) lost(c *conn) {
	var ended []*request
	reason := "disconnect"

	p.mu.Lock()
	c.closed = true
	p.conns = slices.DeleteFunc(p.conns, func(o *conn) bool { return o == c })
	// writeLoop has already stopped, so anything left in c.toWrite never went on the wire.
	unwritten := c.toWrite
	c.toWrite = nil
	waited := len(c.inflight) - len(unwritten)
	if p.closed {
		ended, reason = c.inflight, "closed"
	} else {
		if waited > 0 {
			p.drops++
			if !c.proven && !c.retiring {
				p.loginFailedLocked(&loginError{words: "the login worked, but the provider answers nothing after it", refused: true})
			}
		}
		for _, r := range unwritten {
			r.tries--
		}
		for _, r := range c.inflight {
			c.leftLocked(r)
			r.tries++
			if !r.done && len(r.on) == 0 && !p.tryAgainLocked(r) {
				ended = append(ended, r)
			}
		}
		p.scheduleLocked()
	}
	clear(unwritten)
	p.mu.Unlock()

	if waited > 0 && reason != "closed" {
		p.log.Warn("provider connection dropped", "conn", c.id, "waiting", waited)
	}
	for _, r := range ended {
		r.resolve(nntp.Answer{Conn: c.id, Reason: reason})
	}
}

// slotsLocked is how many of the plan's connections are taken, whatever for.
func (p *Pool) slotsLocked() int { return len(p.conns) + p.opening + p.testing + p.leaving }

// countLocked keeps the peak. Call it after a connection was added.
func (p *Pool) countLocked() { p.peak = max(p.peak, p.openLocked()) }

func (p *Pool) openLocked() int { return len(p.conns) + p.testing + p.leaving }

func (p *Pool) openOneLocked() {
	p.opening++
	p.wg.Add(1)
	go p.open(p.genCtx, p.generation, p.provider)
}

func (p *Pool) open(ctx context.Context, generation int, pr nntp.Provider) {
	defer p.wg.Done()
	nc, br, _, failed := p.login(ctx, pr)

	p.mu.Lock()
	p.opening--
	current := generation == p.generation && !p.closed
	if failed != nil {
		pause := time.Duration(0)
		if current {
			pause = p.loginFailedLocked(failed)
		}
		p.scheduleLocked()
		p.mu.Unlock()
		if pause > 0 {
			p.log.Warn("no connection to the provider", "why", failed.words, "next_try_in", pause)
		}
		return
	}
	if !current || p.slotsLocked() >= p.plan { // the provider or the plan changed meanwhile
		p.leaving++
		p.countLocked()
		p.mu.Unlock()
		p.quit(nc, br)
		p.mu.Lock()
		p.leaving--
		p.scheduleLocked()
		p.mu.Unlock()
		return
	}
	p.lastID++
	c := newConn(p, p.lastID, nc, br)
	p.conns = append(p.conns, c)
	p.countLocked()
	p.wg.Add(1)
	go c.writeLoop()
	go c.readLoop()
	p.scheduleLocked()
	p.mu.Unlock()
}

// loginFailedLocked returns the pause before the next try, or 0 when one is running already: logins begun together and
// failing together count once.
func (p *Pool) loginFailedLocked(failed *loginError) time.Duration {
	p.works = false
	p.lastRefused = failed.refused
	if failed.refused {
		p.loginError = failed.words
	}
	now := time.Now()
	if now.Before(p.pauseUntil) {
		return 0
	}
	pause := min(firstPause<<min(p.fails, 10), lastPause)
	p.fails++
	p.pauseUntil = now.Add(pause)
	p.lookAgain()
	return pause
}

// LoginTest tries a login, with a place in the plan like every other connection. Its error is in plain words, without
// the login or the host.
func (p *Pool) LoginTest(ctx context.Context, pr nntp.Provider) (code int, err error) {
	w := &loginWaiter{turn: make(chan struct{})}
	p.mu.Lock()
	switch {
	case p.closed:
		p.mu.Unlock()
		return 0, errors.New("the Distributor is stopping")
	case p.configured && p.plan < 1:
		p.mu.Unlock()
		return 0, errors.New("the plan has no connections")
	case ctx.Err() != nil:
		p.mu.Unlock()
		return 0, unreachable(ctx, ctx.Err())
	}
	p.loginTests = append(p.loginTests, w)
	p.scheduleLocked()
	p.mu.Unlock()

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stopped := make(chan struct{})
	unwatch := context.AfterFunc(p.ctx, func() {
		cancel()
		close(stopped)
	})
	defer func() {
		if !unwatch() {
			<-stopped
		}
	}()
	select {
	case <-w.turn:
	case <-ctx.Done():
	}
	var failed *loginError
	switch {
	case ctx.Err() != nil:
		failed = unreachable(ctx, ctx.Err())
	case !w.granted:
		failed = &loginError{words: "the plan has no connections"}
	default:
		var nc net.Conn
		var br *bufio.Reader
		if nc, br, code, failed = p.login(ctx, pr); failed == nil {
			p.quit(nc, br)
		}
	}

	p.mu.Lock()
	if w.granted {
		p.testing--
	} else if i := slices.Index(p.loginTests, w); i >= 0 {
		p.loginTests = slices.Delete(p.loginTests, i, i+1)
	}
	p.scheduleLocked()
	p.mu.Unlock()
	switch {
	case failed == nil:
		return code, nil
	case p.ctx.Err() != nil:
		return 0, errors.New("the Distributor is stopping")
	}
	return code, failed
}

// Status is what the pool holds now.
func (p *Pool) Status() nntp.PoolStatus {
	p.mu.Lock()
	defer p.mu.Unlock()
	st := nntp.PoolStatus{Plan: p.plan, Open: p.openLocked(), Peak: p.peak, Drops: p.drops, LoginError: p.loginError}
	for prio := range p.queue {
		st.Waiting += p.waitingLocked(nntp.Priority(prio))
	}
	for _, c := range p.conns {
		if len(c.inflight) == 0 {
			continue
		}
		st.Busy++
		switch {
		case c.urgency[nntp.Playback] > 0:
			st.Playback++
		case c.urgency[nntp.Prepare] > 0:
			st.Prepare++
		default:
			st.Check++
		}
	}
	return st
}

// LiveConns returns per-copy active connection counts (plus unattributed busy count).
// A pipelined connection is attributed to its highest-priority in-flight request's CopyID.
func (p *Pool) LiveConns() (map[string]int, int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	byCopy := make(map[string]int)
	other := 0
	for _, c := range p.conns {
		if len(c.inflight) == 0 {
			continue
		}
		best := c.inflight[0]
		for _, r := range c.inflight[1:] {
			if r.Priority < best.Priority || (r.Priority == best.Priority && best.CopyID == "" && r.CopyID != "") {
				best = r
			}
		}
		if best.CopyID != "" {
			byCopy[best.CopyID]++
		} else {
			other++
		}
	}
	return byCopy, other
}

// Close ends every request with Reason "closed" and returns when nothing of the pool runs any more.
func (p *Pool) Close() {
	p.mu.Lock()
	p.closed = true
	p.cancel()
	p.rejectLoginTestsLocked()
	var waiting []*request
	for prio := range p.queue {
		for side := range p.queue[prio] {
			for k, q := range p.queue[prio][side] {
				for _, r := range q {
					r.queued = false
				}
				waiting = append(waiting, q...)
				p.queue[prio][side][k] = nil
			}
		}
	}
	conns := slices.Clone(p.conns)
	p.mu.Unlock()

	for _, r := range waiting {
		r.resolve(nntp.Answer{Reason: "closed"})
	}
	for _, c := range conns {
		_ = c.nc.Close()
	}
	p.wg.Wait()
}

// watchdog acts on what only time tells: a pause that is over, a request that waited too long, a connection silent or
// idle too long.
func (p *Pool) watchdog() {
	defer p.wg.Done()
	for {
		timer := time.NewTimer(time.Until(p.checkTimes()))
		select {
		case <-p.ctx.Done():
			timer.Stop()
			return
		case <-p.recheck:
			timer.Stop()
		case <-timer.C:
		}
	}
}

// checkTimes returns when to look again. Every limit but the pause, which wakes the watchdog itself, is at least as far
// away when it begins as the shortest of them is long, so looking that often is enough for those that begin meanwhile.
func (p *Pool) checkTimes() time.Time {
	p.mu.Lock()
	shortest := min(p.set.SilentProvider.D(), provingLimit)
	p.mu.Unlock()
	now := time.Now()
	next := now.Add(shortest)
	over := func(limit time.Time) bool {
		if !limit.After(now) {
			return true
		}
		if limit.Before(next) {
			next = limit
		}
		return false
	}
	var expired []*request
	var silent []*conn

	p.mu.Lock()
	reason := "timeout"
	if p.lastRefused && len(p.conns) == 0 {
		reason = "login"
	}
	for prio := range p.queue {
		for side := range p.queue[prio] {
			for k := range p.queue[prio][side] {
				q := &p.queue[prio][side][k]
				*q = slices.DeleteFunc(*q, func(r *request) bool {
					if !over(r.since.Add(waitLimit)) {
						return false
					}
					r.queued = false
					r.done = true
					expired = append(expired, r)
					return true
				})
			}
		}
	}
	for _, c := range p.conns {
		switch {
		case c.closed || c.quitting:
		case len(c.inflight) > 0:
			since := c.silentSince()
			if !c.proven {
				over(since.Add(provingLimit))
			}
			over(since.Add(p.patienceLocked(p.set.SilentProvider))) // what waits on it is asked again then
			if over(since.Add(silentLimit)) {
				c.closed = true
				silent = append(silent, c)
			}
		case over(c.idleSince.Add(idleLimit)):
			c.retireLocked()
		}
	}
	if !p.pauseUntil.IsZero() && over(p.pauseUntil) {
		p.pauseUntil = time.Time{}
	}
	p.scheduleLocked()
	p.mu.Unlock()

	for _, r := range expired {
		r.resolve(nntp.Answer{Reason: reason})
	}
	for _, c := range silent {
		_ = c.nc.Close() // its reader hands the requests back
	}
	return next
}
