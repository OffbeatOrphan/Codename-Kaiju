// Package gate checks a copy's pieces before handing it to a backend, fetches its first pieces, and checks ahead while
// it plays.
package gate

import (
	"context"
	"log/slog"
	"maps"
	"math"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/copies"
	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/settings"
)

const (
	firstPiecesAtOnce = 8
	// All checks together keep at least this many connections' worth of STATs waiting, however small the plan.
	leastConnections = 4
)

type copyKey struct {
	reg *copies.Registry
	id  string
}

// Gate runs piece checks and check-ahead against one shared upstream pool.
type Gate struct {
	up     nntp.Upstream
	log    *slog.Logger
	checks atomic.Int32 // under way

	mu      sync.Mutex
	set     settings.Settings
	checked map[copyKey]map[string]struct{}
}

// New creates a Gate using the default settings until Configure is called.
func New(up nntp.Upstream, log *slog.Logger) *Gate {
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	return &Gate{
		up:      up,
		log:     log,
		set:     settings.Default(),
		checked: make(map[copyKey]map[string]struct{}),
	}
}

// Configure updates the gate's settings live. A Check or Ahead already under way keeps the numbers it started with.
func (g *Gate) Configure(set settings.Settings) {
	g.mu.Lock()
	g.set = set
	g.mu.Unlock()
}

func (g *Gate) settings() settings.Settings {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.set
}

func (g *Gate) pruneCheckedLocked() {
	for k := range g.checked {
		if _, _, ok := k.reg.Get(k.id); !ok {
			delete(g.checked, k)
		}
	}
}

func (g *Gate) resetChecked(reg *copies.Registry, id string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.pruneCheckedLocked()
	g.checked[copyKey{reg: reg, id: id}] = make(map[string]struct{})
}

func (g *Gate) markChecked(reg *copies.Registry, id, msgid string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	key := copyKey{reg: reg, id: id}
	if g.checked[key] == nil {
		g.checked[key] = make(map[string]struct{})
	}
	g.checked[key][msgid] = struct{}{}
}

func (g *Gate) snapshotChecked(reg *copies.Registry, id string) map[string]struct{} {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.pruneCheckedLocked()
	return maps.Clone(g.checked[copyKey{reg: reg, id: id}])
}

// check is one copy's check under way.
type check struct {
	g     *Gate
	ctx   context.Context
	reg   *copies.Registry
	id    string
	set   settings.Settings
	emit  func(api.Event)
	start time.Time

	share      int // the STATs all checks together may keep waiting
	yes, asked int
	lost       chan struct{} // a first piece turned out gone while it was fetched
}

// Check runs the gate's check on the copy registered under id: SendThreshold pieces, then "send", then the rest of
// GateThreshold and every first piece, then "gate". Until then first pieces are fetched for the backend too, but the gate
// does not wait for them: in a set of hundreds of parts they are hundreds of MB. emit is called from Check's goroutine, with one event that ends it.
// Without one it ends when ctx does, and when the copy is refused or forgotten meanwhile.
func (g *Gate) Check(ctx context.Context, reg *copies.Registry, id string, emit func(api.Event)) {
	if ctx.Err() != nil {
		return
	}
	set := g.settings()
	kaiju, _ := set.Split(g.up.Status().Plan)
	c := &check{g: g, ctx: ctx, reg: reg, id: id, set: set, emit: emit, start: time.Now(),
		share: max(leastConnections, kaiju) * set.StatInflight, lost: make(chan struct{}, 1)}
	cp, _, ok := reg.Get(id)
	if !ok {
		c.tell(api.EventIncomplete, "not_registered")
		return
	}
	g.checks.Add(1)
	defer g.checks.Add(-1)
	g.resetChecked(reg, id)

	gateSample := pickSample(dedup(cp.Pieces), set.GateThreshold*max(1, cp.Episodes))
	sendSample := pickSample(gateSample, set.SendThreshold)
	inSend := make(map[string]bool, len(sendSample))
	for _, m := range sendSample {
		inSend[m] = true
	}
	var rest []string
	for _, m := range gateSample {
		if !inSend[m] {
			rest = append(rest, m)
		}
	}

	if !c.ask(sendSample, nil, time.After(set.SlowCopy.D())) {
		return
	}
	verified := false
	reg.Set(id, func(s *copies.State) {
		if !s.Refused {
			s.Verified = true
			verified = true
		}
	})
	if !verified {
		return
	}
	c.say(api.EventSend, "")
	firsts := dedup(cp.FirstPieces)
	defer c.fetch(firsts)()
	if !c.ask(rest, without(firsts, gateSample), nil) {
		return
	}
	c.say(api.EventGate, "")
}

// stands: the copy is registered and not refused.
func (c *check) stands() bool {
	_, st, ok := c.reg.Get(c.id)
	return ok && !st.Refused
}

// say sends an event, unless the copy was refused or forgotten meanwhile.
func (c *check) say(typ, reason string) {
	if c.stands() {
		c.tell(typ, reason)
	}
}

func (c *check) tell(typ, reason string) {
	if c.ctx.Err() != nil {
		return
	}
	ev := api.Event{Type: typ, Yes: c.yes, Asked: c.asked, MS: time.Since(c.start).Milliseconds(), Reason: reason}
	c.g.log.Debug("gate event", "copy", c.id, "type", ev.Type, "yes", ev.Yes, "asked", ev.Asked, "ms", ev.MS, "reason", ev.Reason)
	c.emit(ev)
}

// window is how many STATs this check may keep waiting now: an even part of what all checks may.
func (c *check) window() int { return max(1, c.share/int(c.g.checks.Load())) }

// fetch gets the first pieces not held yet for the backend and holds them, until the function it gives is called. The check ends when one is
// gone, whatever its STAT said. One that does not come for another reason is asked for by the backend itself.
func (c *check) fetch(firsts []string) (stop func()) {
	ctx, cancel := context.WithCancel(c.ctx)
	next := make(chan string, len(firsts))
	for _, m := range firsts {
		next <- m
	}
	close(next)
	var wg sync.WaitGroup
	for range min(firstPiecesAtOnce, len(firsts)) {
		wg.Go(func() {
			for m := range next {
				if ctx.Err() != nil || !c.stands() {
					return
				}
				ans := c.reg.Body(ctx, c.g.up, nntp.Request{MsgID: m, Priority: nntp.Prepare, Side: nntp.KaijuSide}) // holds it
				if ans.Missing() {
					c.reg.MarkMissing(m)
					select {
					case c.lost <- struct{}{}:
					default:
					}
				}
			}
		})
	}
	return func() {
		cancel()
		wg.Wait()
	}
}

// ask STATs the pieces and the first pieces, which are not counted. True when every one is there; else the check is at
// its end, and has said so.
func (c *check) ask(pieces, firsts []string, slow <-chan time.Time) bool {
	type result struct {
		msgid string
		first bool
		ans   nntp.Answer
	}
	results := make(chan result, len(pieces)+len(firsts))
	ctx, cancel := context.WithCancel(c.ctx)
	var wg sync.WaitGroup
	stop := func() {
		cancel()
		wg.Wait()
	}
	defer stop()

	var out int
	var missing, failed string // why, once a piece is not there or could not be had
	take := func(r result) {
		out--
		switch {
		case r.ans.Missing():
			c.reg.MarkMissing(r.msgid)
			missing = "missing_430"
			if r.first {
				missing = "first_piece_430"
			}
		case !r.ans.Present():
			failed = "provider_error"
			if r.ans.Code == 0 && r.ans.Reason != "" {
				failed = r.ans.Reason
			}
		default:
			if !r.first {
				c.yes++
			}
			c.g.markChecked(c.reg, c.id, r.msgid)
			c.reg.MarkPiece(c.id, r.msgid, copies.PieceChecked)
		}
	}

	for {
		refusals := c.reg.Refusals() // before the look, so none slips in between
		if c.ctx.Err() != nil || !c.stands() {
			return false
		}
		for out < c.window() && len(firsts)+len(pieces) > 0 {
			first := len(firsts) > 0
			from := &pieces
			if first {
				from = &firsts
			} else {
				c.asked++
			}
			out++
			msgid := (*from)[0]
			*from = (*from)[1:]
			wait := c.g.stat(ctx, c.id, msgid, nntp.Check, c.set.RetryLate.D())
			wg.Go(func() { results <- result{msgid: msgid, first: first, ans: wait()} })
		}
		if out == 0 {
			return true
		}

		late := false
		select {
		case <-ctx.Done():
			return false
		case <-refusals:
			continue
		case <-slow:
			late = true
		case <-c.lost:
			missing = "first_piece_430"
		case r := <-results:
			take(r)
		}
		if !late && missing == "" && failed == "" {
			continue
		}

		// The end. Answers that came in the same instant count too, a 430 most of all.
		stop()
		close(results)
		for r := range results {
			if r.ans.Reason != "cancelled" {
				take(r)
			}
		}
		switch {
		case missing != "":
			c.bad(missing)
		case failed != "":
			c.say(api.EventIncomplete, failed)
		case out+len(pieces) == 0:
			return true // the last yes came just in time
		default:
			c.say(api.EventSlow, "slow_copy")
		}
		return false
	}
}

// bad refuses the copy, then says so, unless someone else refused or forgot it first.
func (c *check) bad(reason string) {
	mine := false
	c.reg.Set(c.id, func(s *copies.State) {
		mine = !s.Refused
		s.Refused = true
	})
	if mine {
		c.tell(api.EventBad, reason)
	}
}

// stat asks for a piece now; the function it gives waits for the answer. Once the ask has been on the wire for late, the
// piece is asked again on another connection: the first yes or 430 wins, any other answer waits for the other ask.
func (g *Gate) stat(ctx context.Context, copyID, msgid string, prio nntp.Priority, late time.Duration) func() nntp.Answer {
	ctx, giveUp := context.WithCancel(ctx)
	submit := func(notOn int64) *nntp.Pending {
		return g.up.Submit(ctx, nntp.Request{Verb: nntp.STAT, MsgID: msgid, Priority: prio, Side: nntp.KaijuSide, CopyID: copyID, NotOn: notOn})
	}
	one := submit(0)
	return func() nntp.Answer {
		defer giveUp()
		select {
		case <-one.Done():
			return one.Answer()
		case <-ctx.Done():
			return nntp.Wait(ctx, one)
		case <-one.Sent():
		}
		for { // again when it went out again on another connection meanwhile
			left := time.Until(one.LastActivity().Add(late))
			if left <= 0 {
				break
			}
			select {
			case <-one.Done():
				return one.Answer()
			case <-ctx.Done():
				return nntp.Wait(ctx, one)
			case <-time.After(left):
			}
		}

		first, other := one, submit(one.Conn())
		select {
		case <-first.Done():
		case <-other.Done():
			first, other = other, first
		case <-ctx.Done():
		}
		if ans := nntp.Wait(ctx, first); ans.Present() || ans.Missing() {
			return ans
		}
		return nntp.Wait(ctx, other)
	}
}

func dedup(in []string) []string {
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

// without is in, less what others holds too.
func without(in, others []string) []string {
	have := make(map[string]bool, len(others))
	for _, s := range others {
		have[s] = true
	}
	return slices.DeleteFunc(slices.Clone(in), func(s string) bool { return have[s] })
}

// pickSample chooses count (2 or more) of the pieces spread evenly, the first and the last among them; all when there
// are no more than that.
func pickSample(msgids []string, count int) []string {
	n := len(msgids)
	if count >= n {
		return msgids
	}
	out := make([]string, count)
	for i := range out {
		out[i] = msgids[int(math.Round(float64(i)*float64(n-1)/float64(count-1)))]
	}
	return out
}
