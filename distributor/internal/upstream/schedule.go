package upstream

import (
	"cmp"
	"slices"
	"time"

	"kaiju/distributor/internal/nntp"
)

// turn is one run of the scheduler: what there is to give away, and what each side has and wants. Check ahead counts
// for neither side, as it only gets what both leave.
type turn struct {
	plan    int
	idle    int  // connections without work
	coming  int  // connections that will be: being opened, still to open, or only finishing what they have
	behind  int  // requests put behind another one in this run, for want of a connection of their own
	extra   int  // extra asks that wait for a new connection
	leaving int  // connections saying goodbye: their places will be free
	silent  bool // a connection is overdue

	right       [2]int // connections a side may insist on for non-playback work while the other wants more too
	playMax     [2]int // connections a side's playback may take while the other wants work
	playBusy    [2]int // connections currently carrying at least one playback request for this side
	playWaiting [2]int // playback requests in the queue for this side
	busy        [2]int // connections working for it
	waiting     [2]int // its requests in the queue
	awaiting    [2]int // those of them left there for a coming connection
	preparing   [2]int // connections with Prepare work and no playback
	owed        [2]int // 1 when the side plays and its Prepare has work but no such connection: the next one is for that
}

// mayTake: a side may have one of these free connections when that leaves the other side what it waits for by right.
// Playback may take up to playMax (all but one connection when only this side plays) even if this side's own share is
// occupied by less urgent work.
func (t *turn) mayTake(side nntp.Side, prio nntp.Priority, free int) bool {
	if prio == nntp.Prepare && t.owed[side] > 0 {
		return true
	}
	if free -= t.owed[0] + t.owed[1]; free <= 0 {
		return false
	}
	if t.busy[side]+t.awaiting[side] < t.right[side] {
		return true
	}
	o := 1 - side
	otherRight := t.right[o]
	if prio == nntp.Playback {
		otherRight = min(otherRight, t.plan-t.playMax[side])
	}
	return free > max(0, min(t.waiting[o]-t.awaiting[o], otherRight-t.busy[o]-t.awaiting[o]))
}

// planToPrepare is the smallest plan in which a playing film leaves a connection to Prepare.
const planToPrepare = 4

type outcome int

const (
	blocked outcome = iota
	sent
	awaits // a connection of its own is coming
)

// scheduleLocked hands out the connections. It runs after every change: a request, an answer, a connection gained or lost.
func (p *Pool) scheduleLocked() {
	if p.closed {
		return
	}
	p.serveLoginTestsLocked()
	if p.plan < 1 {
		return
	}

	t := p.newTurnLocked()
	for prio := nntp.Playback; prio < nntp.CheckAhead; prio++ {
		p.serveLocked(t, prio)
		p.askAgainLocked(t, prio)
		if prio == nntp.Playback {
			p.holdExcessLocked(t)
		}
	}
	waiting := t.waiting[0] + t.waiting[1]
	p.openLackingLocked(waiting+t.behind+t.extra, p.roomLocked())
	if waiting > 0 {
		if t.idle > 0 && t.coming <= 0 && p.slotsLocked() >= p.plan && p.fails == 0 {
			p.makeWayLocked(nntp.Playback, nntp.Check)
		}
		return
	}

	if p.plan > 1 && p.slotsLocked()-t.idle == p.plan {
		// Check ahead keeps one connection free, so one of its own runs dry when the others need the rest.
		if c := p.leastBusyLocked(func(c *conn) bool { return c.usable() && c.ahead() }); c != nil {
			c.held = true
		}
	}
	t.behind = 0
	p.serveLocked(t, nntp.CheckAhead)
	aheadWaiting := p.waitingLocked(nntp.CheckAhead)
	spare := max(1, p.plan-1) - p.slotsLocked()
	p.openLackingLocked(aheadWaiting+t.behind, min(spare, p.roomLocked()))
	if room := max(1, p.plan-1); aheadWaiting > 0 && t.idle > 0 && p.slotsLocked()-t.idle < room && p.slotsLocked() >= room && p.fails == 0 {
		p.makeWayLocked(nntp.CheckAhead, nntp.CheckAhead)
	}
}

func (p *Pool) newTurnLocked() *turn {
	t := &turn{plan: p.plan, coming: p.opening + p.roomLocked()}
	if !p.works && p.fails == 0 {
		t.coming = p.plan - p.slotsLocked() + p.opening // after the first login the others follow: better wait for one than behind it
	}
	for side := range t.waiting {
		for prio := nntp.Playback; prio < nntp.CheckAhead; prio++ {
			for _, q := range p.queue[prio][side] {
				t.waiting[side] += len(q)
				if prio == nntp.Playback {
					t.playWaiting[side] += len(q)
				}
			}
		}
	}
	now := time.Now()
	late := [kinds]time.Duration{kindStat: p.patienceLocked(p.set.RetryLate), kindPiece: p.patienceLocked(p.set.SilentProvider)}
	for _, c := range p.conns {
		c.held = false
		silent := now.Sub(c.silentSince())
		c.late = len(c.inflight) > 0 && silent >= late[c.kind]
		c.overdue = len(c.inflight) > 0 && silent >= late[kindPiece]
		if c.usable() && len(c.inflight) == 0 && now.UnixNano()-c.lastWall.Load() >= int64(sleptLimit) {
			c.retireInLocked(suspectQuitTimeout) // the machine slept, and the provider has hung up long ago
		}
		t.silent = t.silent || c.overdue
		if c.quitting {
			t.leaving++
		}
		switch {
		case !c.usable():
		case len(c.inflight) == 0:
			t.idle++
		case c.ahead():
			if !c.late {
				t.coming++
			}
		default:
			t.busy[c.side]++
			if c.urgency[nntp.Playback] > 0 {
				t.playBusy[c.side]++
			} else if c.urgency[nntp.Prepare] > 0 {
				t.preparing[c.side]++
			}
		}
	}
	p.setRightsLocked(t)
	for s := range t.owed {
		plays := t.playBusy[s]+t.playWaiting[s] > 0
		if p.plan < planToPrepare || !plays || t.preparing[s] > 0 || len(p.queue[nntp.Prepare][s][kindStat])+len(p.queue[nntp.Prepare][s][kindPiece]) == 0 {
			continue
		}
		t.owed[s] = 1
		if t.idle+t.coming == 0 {
			t.coming += p.holdLocked(1, func(c *conn) bool { return c.side == nntp.Side(s) })
		}
	}
	p.holdExcessLocked(t)
	return t
}

// holdExcessLocked keeps excess connections of a borrowing side from being refilled when the other side waits for its
// share, taking non-playback connections before any playing film.
func (p *Pool) holdExcessLocked(t *turn) {
	// How many connections each side may insist on holding from the other right now: its normal share, raised only for
	// connections its playback actually uses or waits for.
	var insist [2]int
	for s := range insist {
		insist[s] = max(t.right[s], min(t.playBusy[s]+t.playWaiting[s], t.playMax[s]))
	}
	for s := range insist {
		o := 1 - s
		if insist[s] > t.right[s] {
			insist[o] = min(insist[o], p.plan-insist[s])
		}
	}

	for side := range t.waiting {
		o := 1 - side
		lacks := min(t.waiting[side], insist[side]-t.busy[side]) - max(0, t.idle+t.coming-t.owed[0]-t.owed[1])
		need := min(lacks, t.busy[o]-insist[o])
		held := p.holdLocked(need, func(c *conn) bool {
			return c.side == nntp.Side(o) && c.urgency[nntp.Playback] == 0
		})
		held += p.holdLocked(need-held, func(c *conn) bool { return c.side == nntp.Side(o) })
		t.coming += held
	}
}

func (p *Pool) setRightsLocked(t *turn) {
	t.right[nntp.KaijuSide], t.right[nntp.AltMountSide] = p.set.Split(p.plan)
	playing := [2]bool{
		t.playBusy[0]+t.playWaiting[0] > 0,
		t.playBusy[1]+t.playWaiting[1] > 0,
	}
	if p.plan == 1 {
		// One connection for both: they take turns, a pipeline each.
		t.right = [2]int{}
		side := p.lastSide
		if t.waiting[1-side] > 0 {
			side = 1 - side
		}
		for s := range playing {
			if playing[s] && !playing[1-s] {
				side = nntp.Side(s)
			}
		}
		t.right[side] = 1
		t.playMax = t.right
		return
	}
	t.playMax = t.right
	for s := range playing {
		if playing[s] && !playing[1-s] {
			t.playMax[s] = p.plan - 1
		}
	}
}

// serveLocked places one priority's requests, the one asked first first.
func (p *Pool) serveLocked(t *turn, prio nntp.Priority) {
	var next, kept [2][kinds]int
	var stuck [2][kinds]bool
	for {
		var r *request
		var side nntp.Side
		var k kind
		for s := range p.queue[prio] {
			for i, q := range p.queue[prio][s] {
				if n := next[s][i]; !stuck[s][i] && n < len(q) && (r == nil || q[n].seq < r.seq) {
					r, side, k = q[n], nntp.Side(s), kind(i)
				}
			}
		}
		if r == nil {
			break
		}
		q := p.queue[prio][side][k]
		result := p.placeLocked(t, r)
		if result == blocked {
			// Nor can the rest of its line go out, unless the one connection it may not use is what it lacks. Its side's work
			// of the other kind, if less urgent or asked later, makes way.
			n := 1
			if r.NotOn == 0 {
				stuck[side][k] = true
				n = len(q) - next[side][k]
			}
			if prio != nntp.CheckAhead {
				p.holdLocked(n, func(c *conn) bool { return c.side == side && c.kind != k && !c.barred(r) })
			}
			if stuck[side][k] {
				continue
			}
		}
		if result != sent {
			q[kept[side][k]] = r
			kept[side][k]++
		}
		next[side][k]++
	}
	for s := range next {
		for k, n := range next[s] {
			if to := kept[s][k]; to < n {
				q := p.queue[prio][s][k]
				to += copy(q[to:], q[n:])
				clear(q[to:])
				p.queue[prio][s][k] = q[:to]
			}
		}
	}
}

func (p *Pool) placeLocked(t *turn, r *request) outcome {
	ahead := r.Priority == nntp.CheckAhead
	mayTake := t.mayTake(r.Side, r.Priority, t.idle)
	if ahead {
		// Spare connections only: one always stays free for who comes next.
		mayTake = p.plan == 1 || p.slotsLocked()-t.idle < p.plan-1
	}
	if t.idle > 0 && mayTake {
		if c := p.idleLocked(t, r); c != nil {
			p.sendLocked(t, c, r)
			t.idle--
			if !ahead {
				t.busy[r.Side]++
				p.lastSide = r.Side
			}
			return sent
		}
	}
	// STATs are small: one behind another goes out at once, and a new connection is opened all the same. A piece behind
	// another waits for all of it, so it rather waits for a coming connection.
	if ahead || r.kind == kindStat {
		if c := p.pipelineLocked(t, r); c != nil {
			p.sendLocked(t, c, r)
			t.behind++
			return sent
		}
	}
	if ahead {
		return blocked
	}
	if t.coming > 0 && t.mayTake(r.Side, r.Priority, t.coming) {
		t.coming--
		t.awaiting[r.Side]++
		if r.Priority == nntp.Prepare {
			t.owed[r.Side] = 0
		}
		return awaits
	}
	if r.kind != kindStat {
		if c := p.pipelineLocked(t, r); c != nil {
			p.sendLocked(t, c, r)
			return sent
		}
	}
	return blocked
}

// askAgainLocked: what waits on silent connections only is asked on another one too, once every first ask of this priority
// is out. An extra ask takes a connection that was heard from lately, else a new one, else it goes behind other work.
// Check ahead has none: the gate asks again itself.
func (p *Pool) askAgainLocked(t *turn, prio nntp.Priority) {
	most := p.plan / extraShare
	if !p.works {
		most = min(most, 1) // nothing tells yet how long this provider takes
	}
	left := most - p.extras - t.extra
	if left <= 0 || p.waitingLocked(prio) > 0 {
		return
	}
	var lone []*request
	for _, c := range p.conns {
		if !c.overdue {
			continue
		}
		for _, r := range c.inflight {
			waits := func(o *conn) bool { return !o.overdue }
			if r.Priority == prio && !r.done && r.on[0] == c && r.tries+len(r.on) < maxTries && !slices.ContainsFunc(r.on, waits) {
				lone = append(lone, r)
			}
		}
	}
	slices.SortFunc(lone, func(a, b *request) int { return cmp.Compare(a.seq, b.seq) })
	room := p.roomLocked() + p.opening + t.leaving - t.waiting[0] - t.waiting[1] - t.extra
	for _, r := range lone[:min(left, len(lone))] {
		var c *conn
		if t.mayTake(r.Side, r.Priority, t.idle) {
			if c = p.idleLocked(t, r); c != nil && time.Since(c.heard()) >= freshLimit {
				c = nil
			}
		}
		if c != nil {
			t.idle--
			t.busy[r.Side]++
		} else if room > 0 {
			room--
			t.extra++
			continue
		} else if t.idle > 0 && p.makeRoomLocked() {
			t.idle--
			t.extra++
			continue
		} else if c = p.pipelineLocked(t, r); c == nil {
			if prio == nntp.Playback {
				// Less urgent work makes way.
				t.extra += p.holdLocked(1, func(c *conn) bool { return c.urgency[nntp.Playback] == 0 })
			}
			continue
		}
		c.sendLocked(r)
		r.extra = append(r.extra, c)
		p.extras++
	}
}

// makeRoomLocked closes the connection without work that was not heard from for the longest time, as it may be dead, so
// that a new one can be opened.
func (p *Pool) makeRoomLocked() bool {
	if p.slotsLocked() < p.plan || p.fails > 0 {
		return false
	}
	var stalest *conn
	for _, c := range p.conns {
		if c.usable() && len(c.inflight) == 0 && time.Since(c.heard()) >= freshLimit && (stalest == nil || c.heard().Before(stalest.heard())) {
			stalest = c
		}
	}
	if stalest == nil {
		return false
	}
	stalest.retireInLocked(suspectQuitTimeout)
	return true
}

func (p *Pool) sendLocked(t *turn, c *conn, r *request) {
	r.queued = false
	if r.Priority != nntp.CheckAhead {
		t.waiting[r.Side]--
		if r.Priority == nntp.Playback {
			t.playWaiting[r.Side]--
		} else if r.Priority == nntp.Prepare {
			t.owed[r.Side] = 0
		}
	}
	wasPlay := c.urgency[nntp.Playback] > 0
	c.sendLocked(r)
	if !wasPlay && c.urgency[nntp.Playback] > 0 {
		t.playBusy[c.side]++
		if c.urgency[nntp.Prepare] > 0 {
			t.preparing[c.side]--
		}
	}
}

// idleLocked is a connection without work that this request may use. It is the first in the list each time, so the ones
// that are not needed reach idleLimit. While another one is silent it is the one heard from last, as the rest may be dead.
func (p *Pool) idleLocked(t *turn, r *request) *conn {
	var best *conn
	for _, c := range p.conns {
		if c.usable() && len(c.inflight) == 0 && !c.barred(r) && (best == nil || t.silent && c.heard().After(best.heard())) {
			best = c
		}
	}
	return best
}

// pipelineLocked is the connection with the shortest pipeline that this request may join.
func (p *Pool) pipelineLocked(t *turn, r *request) *conn {
	limit := p.set.PieceInflight
	if r.kind == kindStat {
		limit = p.set.StatInflight
	}
	ahead := r.Priority == nntp.CheckAhead
	// Less urgent work never pipelines behind Playback: a playing film's connection stays ready for its next piece
	// rather than getting clogged behind Prepare and forcing Playback to borrow the other side's share.
	noBehindPlay := !ahead && r.Priority > nntp.Playback
	// And playback leaves Prepare its last connection.
	lastToPrepare := r.Priority == nntp.Playback && p.plan >= planToPrepare && t.preparing[r.Side] == 1
	return p.leastBusyLocked(func(c *conn) bool {
		n := len(c.inflight)
		return n > 0 && n < limit && c.usable() && !c.late && !c.held && c.kind == r.kind && c.ahead() == ahead &&
			(ahead || c.side == r.Side) && (!noBehindPlay || c.urgency[nntp.Playback] == 0) &&
			(!lastToPrepare || c.urgency[nntp.Playback] > 0 || c.urgency[nntp.Prepare] == 0) && !c.barred(r)
	})
}

func (p *Pool) leastBusyLocked(fits func(*conn) bool) *conn {
	var best *conn
	for _, c := range p.conns {
		if fits(c) && (best == nil || len(c.inflight) < len(best.inflight)) {
			best = c
		}
	}
	return best
}

// holdLocked keeps up to n working connections from being refilled, those that finish first, and says how many.
func (p *Pool) holdLocked(n int, whose func(*conn) bool) int {
	held := 0
	for ; held < n; held++ {
		c := p.leastBusyLocked(func(c *conn) bool {
			return c.usable() && !c.late && !c.held && len(c.inflight) > 0 && !c.ahead() && whose(c)
		})
		if c == nil {
			break
		}
		c.held = true
	}
	return held
}

// roomLocked is how many connections may be opened now. Until a login has led to a good answer, and again after a failed
// one, there is one try at a time, after a pause for each that failed.
func (p *Pool) roomLocked() int {
	if len(p.loginTests) > 0 || time.Now().Before(p.pauseUntil) {
		return 0
	}
	room := p.plan - p.slotsLocked()
	if !p.works {
		trying, atOnce := p.opening, 1
		for _, c := range p.conns {
			switch {
			case c.proven || !c.usable() || len(c.inflight) == 0:
			case time.Since(c.silentSince()) < provingLimit:
				trying++
			case p.fails == 0:
				atOnce++ // nobody refused, so the provider is rather slow: twice as many each time
			}
		}
		room = min(room, atOnce-trying)
	}
	return max(0, room)
}

// openLackingLocked opens a connection for each of wanted requests that has none coming.
func (p *Pool) openLackingLocked(wanted, room int) {
	for n := min(wanted-p.opening, room); n > 0; n-- {
		p.openOneLocked()
	}
}

// makeWayLocked helps a request that may not go out on the one connection that is free, when no other can be opened
// beside it: that one is closed for a new one.
func (p *Pool) makeWayLocked(from, to nntp.Priority) {
	for prio := from; prio <= to; prio++ {
		for _, side := range p.queue[prio] {
			for _, q := range side {
				for _, r := range q {
					for _, c := range p.conns {
						if c.id == r.NotOn && c.usable() && len(c.inflight) == 0 {
							c.retireLocked()
							return
						}
					}
				}
			}
		}
	}
}

func (p *Pool) waitingLocked(prio nntp.Priority) int {
	n := 0
	for _, side := range p.queue[prio] {
		for _, q := range side {
			n += len(q)
		}
	}
	return n
}

// serveLoginTestsLocked gives login tests their place. When the plan is full, a connection is retired for each.
func (p *Pool) serveLoginTestsLocked() {
	for len(p.loginTests) > 0 && (!p.configured || p.slotsLocked() < p.plan) {
		w := p.loginTests[0]
		p.loginTests = p.loginTests[1:]
		w.granted = true
		close(w.turn)
		p.testing++
		p.countLocked()
	}
	lacks := len(p.loginTests) - p.leaving
	for _, c := range p.conns {
		if !c.usable() {
			lacks--
		}
	}
	p.retireLocked(lacks)
}
