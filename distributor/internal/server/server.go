// Package server serves NNTP doors for downstream clients (AltMount with its
// guards, and Codename: Kaiju as a pass-through that shares first pieces) backed by one shared upstream pool.
package server

import (
	"context"
	"crypto/subtle"
	"errors"
	"log/slog"
	"maps"
	"net"
	"sync"
	"time"

	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/copies"
	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/settings"
)

const (
	altmountAttemptWindow = 2 * time.Second
	// A held answer goes out this long after the quiet zone; the 436 that would fall in it, this long before.
	afterQuietZone  = 5 * time.Millisecond
	beforeQuietZone = 10 * time.Millisecond
	// How long after its status line went out a body may take to come. AltMount gives up after 8 s without a byte.
	bodyAfterStatus = 7500 * time.Millisecond
	// How long after its status line went out a connection stays silent when no body comes: a bit longer than AltMount
	// waits, which closes it itself then. One closed under it stays in its pool.
	silentAfterStatus = 9 * time.Second
	// AltMount's second and last attempt for a piece takes this long. A line that comes this soon after another for the same
	// piece is one.
	altmountLastAttempt = 8 * time.Second
	lastAttemptWithin   = 10 * time.Second
	attemptGrace        = 250 * time.Millisecond
	// How long before the silent limit a waiting ask is looked at once more (doorState.lookLocked says why).
	resendLook     = 250 * time.Millisecond
	keepTTL        = 30 * time.Second
	maxKeptBodies  = 64
	pipelineBuffer = 256
	maxAcceptWait  = time.Second
)

// Door describes one NNTP listening door.
type Door struct {
	Name   string // "altmount" | "kaiju"
	Listen string // host:port
	Side   nntp.Side
	Guards bool             // true for altmount: all guards on; false for kaiju: a pass-through at nntp.Check
	Copies *copies.Registry // this backend's copies; for kaiju, those whose first pieces it shares (Registry.Body)
}

// Server owns open NNTP doors, live configuration, and per-door state.
type Server struct {
	up  nntp.Upstream
	log *slog.Logger

	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup

	cfgMu  sync.RWMutex
	set    settings.Settings
	logins map[string]api.Login // none before Configure

	mu        sync.Mutex
	closed    bool
	listeners []net.Listener
	conns     map[net.Conn]struct{}
}

// New creates a Server backed by up. Logins are refused with 481 until Configure is called.
func New(up nntp.Upstream, log *slog.Logger) *Server {
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Server{
		up:     up,
		log:    log,
		ctx:    ctx,
		cancel: cancel,
		set:    settings.Default(),
		conns:  make(map[net.Conn]struct{}),
	}
}

// Configure applies settings and door logins live. Before Configure is called,
// every AUTHINFO PASS attempt is answered 481.
func (s *Server) Configure(set settings.Settings, logins map[string]api.Login) {
	s.cfgMu.Lock()
	s.set = set
	s.logins = maps.Clone(logins)
	s.cfgMu.Unlock()
}

func (s *Server) settings() settings.Settings {
	s.cfgMu.RLock()
	set := s.set
	s.cfgMu.RUnlock()
	return set
}

func (s *Server) checkLogin(doorName, user, pass string) bool {
	s.cfgMu.RLock()
	want, ok := s.logins[doorName]
	s.cfgMu.RUnlock()
	if !ok {
		return false
	}
	userOK := subtle.ConstantTimeCompare([]byte(user), []byte(want.Username)) == 1
	passOK := subtle.ConstantTimeCompare([]byte(pass), []byte(want.Password)) == 1
	return userOK && passOK
}

// Open starts listening for NNTP connections on d.Listen and returns the bound address.
func (s *Server) Open(d Door) (net.Addr, error) {
	ln, err := net.Listen("tcp", d.Listen)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		_ = ln.Close()
		return nil, net.ErrClosed
	}
	s.listeners = append(s.listeners, ln)
	s.wg.Add(1)
	s.mu.Unlock()

	ds := newDoorState(s, d)
	go s.acceptLoop(ln, ds)
	return ln.Addr(), nil
}

// Close stops all listeners, closes active client connections, cancels detached
// upstream work, and waits for all goroutines to finish.
func (s *Server) Close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		s.wg.Wait()
		return
	}
	s.closed = true
	listeners := s.listeners
	s.listeners = nil
	conns := make([]net.Conn, 0, len(s.conns))
	for c := range s.conns {
		conns = append(conns, c)
	}
	s.mu.Unlock()

	s.cancel()
	for _, ln := range listeners {
		_ = ln.Close()
	}
	for _, c := range conns {
		_ = c.Close()
	}
	s.wg.Wait()
}

// acceptLoop takes connections until the server closes. Any other error (too many open files, say) passes: it is tried
// again after a growing wait, or the door would stay listening and never answer.
func (s *Server) acceptLoop(ln net.Listener, ds *doorState) {
	defer s.wg.Done()
	var wait time.Duration
	for {
		conn, err := ln.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			var op *net.OpError
			if errors.As(err, &op) {
				err = op.Err // without the address
			}
			wait = min(max(2*wait, 5*time.Millisecond), maxAcceptWait)
			s.log.Warn("door could not take a connection", "door", ds.door.Name, "err", err, "again_in", wait)
			select {
			case <-time.After(wait):
				continue
			case <-s.ctx.Done():
				return
			}
		}
		wait = 0
		if !s.startConn(conn, ds) {
			_ = conn.Close()
			return
		}
	}
}

func (s *Server) startConn(conn net.Conn, ds *doorState) bool {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return false
	}
	s.conns[conn] = struct{}{}
	s.wg.Add(1)
	s.mu.Unlock()

	go func() {
		defer s.wg.Done()
		defer s.untrackConn(conn)
		s.serveConn(conn, ds)
	}()
	return true
}

func (s *Server) untrackConn(c net.Conn) {
	s.mu.Lock()
	delete(s.conns, c)
	s.mu.Unlock()
}

// doorState is what the connections of one guarded door share: every piece asked of the provider, once.
type doorState struct {
	srv  *Server
	door Door

	mu       sync.Mutex
	asks     map[askKey]*ask
	attempts map[string]*attempt // by Message-ID
	kept     uint64              // counts the answers kept
}

type askKey struct {
	verb  nntp.Verb
	msgid string
}

// ask is one piece asked of the provider. It stays in doorState.asks while it is under way and, once answered, until its
// answer was written out: AltMount's next ask for the piece joins it either way. An answer nobody waits for any more is
// kept for keepTTL. doorState.mu guards all of it.
type ask struct {
	key     askKey
	prio    nntp.Priority
	waiters int
	newest  time.Time // when the last line that asks for it was read

	pending *nntp.Pending
	cancel  context.CancelFunc

	conn   int64     // the provider connection it went out on, as last seen
	sentAt time.Time // its last activity when that was first seen

	kept   uint64 // its place among the answers kept, 0 when it is not
	expiry *time.Timer
}

// attempt is AltMount's newest line for the body of a piece, watched by the clock until it is answered: a line that waits
// behind another, or whose connection ended, may never get its turn. doorState.mu guards it.
type attempt struct {
	readAt time.Time
	clock  *time.Timer
}

// watch starts the clock of a line for the body of a copy's piece, in the place of an earlier line's. After the first
// attempt AltMount asks again, so the piece is only overdue until it is answered; after the last one it has given up.
func (d *doorState) watch(sl *slot) {
	if d.door.Copies == nil || d.piece(sl.msgid).CopyID == "" {
		return
	}
	msgid, a := sl.msgid, &attempt{readAt: sl.readAt}
	d.mu.Lock()
	defer d.mu.Unlock()
	before := d.attempts[msgid]
	if before != nil {
		before.clock.Stop()
	}
	d.attempts[msgid], sl.attempt = a, a
	if before != nil && sl.readAt.Sub(before.readAt) < lastAttemptWithin {
		a.clock = time.AfterFunc(altmountLastAttempt+attemptGrace, func() {
			if d.ended(msgid, a) {
				d.door.Copies.Unanswered(msgid)
			}
		})
		return
	}
	a.clock = time.AfterFunc(altmountAttemptWindow+attemptGrace, func() {
		d.mu.Lock()
		defer d.mu.Unlock()
		if d.attempts[msgid] != a {
			return
		}
		d.door.Copies.Overdue(msgid, true)
		a.clock = time.AfterFunc(lastAttemptWithin-altmountAttemptWindow, func() { d.ended(msgid, a) })
	})
}

// ended ends the watch of a line; false when it was over, or a later line for the piece took its place.
func (d *doorState) ended(msgid string, a *attempt) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.attempts[msgid] != a {
		return false
	}
	a.clock.Stop()
	delete(d.attempts, msgid)
	return true
}

// answered ends the watch of a slot's line once its answer went out.
func (d *doorState) answered(sl slot) {
	if sl.attempt != nil && d.ended(sl.msgid, sl.attempt) {
		d.door.Copies.Overdue(sl.msgid, false)
	}
}

// outcome is how a connection is done with an ask.
type outcome int

const (
	written  outcome = iota // its answer went out
	begun                   // its status line may go out, the body is still to come
	toldWait                // 436: AltMount asks again, and joins it
	refused                 // its copy is refused
	gone                    // the client is gone, or never read the whole answer
)

func newDoorState(srv *Server, d Door) *doorState {
	return &doorState{srv: srv, door: d, asks: make(map[askKey]*ask), attempts: make(map[string]*attempt)}
}

func (d *doorState) piece(msgid string) copies.Piece {
	if d.door.Copies == nil {
		return copies.Piece{}
	}
	return d.door.Copies.Piece(msgid)
}

// markMissing remembers the provider's own 430.
func (d *doorState) markMissing(msgid string, ans nntp.Answer) {
	if ans.Missing() && d.door.Copies != nil {
		d.door.Copies.MarkMissing(msgid)
	}
}

// vouched: the piece is a verified copy's own and not known missing, so AltMount may be told it is there.
func vouched(p copies.Piece) bool {
	return p.CopyID != "" && p.State.Verified && !p.State.Refused && !p.Extra && !p.Missing
}

func (d *doorState) refusals() <-chan struct{} {
	if d.door.Copies == nil {
		return nil
	}
	return d.door.Copies.Refusals()
}

// join makes the caller a waiter for a piece: on the ask under way or the answer kept, else on a new ask. One that still
// waits its turn behind others is raised to the more urgent priority of the two.
func (d *doorState) join(verb nntp.Verb, msgid string, prio nntp.Priority, readAt time.Time) *ask {
	d.mu.Lock()
	defer d.mu.Unlock()
	key := askKey{verb: verb, msgid: msgid}
	a := d.asks[key]
	if a == nil {
		a = &ask{key: key, prio: prio}
		d.asks[key] = a
		d.submitLocked(a)
	} else if prio < a.prio && !isClosed(a.pending.Sent()) && !isClosed(a.pending.Done()) {
		// A request cannot be raised in the pool: it is given up and asked again in its place. Giving it up resolves
		// it, which wakes who waits.
		a.cancel()
		a.prio = prio
		d.submitLocked(a)
	}
	a.waiters++
	if readAt.After(a.newest) {
		a.newest = readAt
	}
	if a.kept != 0 {
		a.kept = 0
		a.expiry.Stop()
	}
	return a
}

func (d *doorState) submitLocked(a *ask) {
	ctx, cancel := context.WithCancel(d.srv.ctx)
	copyID := ""
	if d.door.Copies != nil {
		copyID = d.door.Copies.Piece(a.key.msgid).CopyID
	}
	p := d.srv.up.Submit(ctx, nntp.Request{
		Verb:     a.key.verb,
		MsgID:    a.key.msgid,
		Priority: a.prio,
		Side:     d.door.Side,
		CopyID:   copyID,
	})
	a.pending, a.cancel = p, cancel
	d.srv.wg.Go(func() { d.follow(a, p) })
}

// follow sees a request through, whoever still waits for it.
func (d *doorState) follow(a *ask, p *nntp.Pending) {
	select {
	case <-p.Sent():
		d.mu.Lock()
		if a.pending == p {
			d.lookLocked(a)
		}
		d.mu.Unlock()
	case <-p.Done():
	case <-d.srv.ctx.Done():
	}
	select {
	case <-p.Done():
	case <-d.srv.ctx.Done():
		return
	}
	d.markMissing(a.key.msgid, p.Answer())
	d.mu.Lock()
	defer d.mu.Unlock()
	if a.pending != p {
		return // raised
	}
	a.cancel()
	if !answers(a.key.verb, p.Answer()) {
		d.dropLocked(a)
	} else if a.waiters == 0 {
		d.keepLocked(a)
	}
}

// lookLocked is when the provider last sent a byte of the answer, or zero. Pending has one time for "went out" and "got
// bytes", so its time when first seen on a connection counts as going out, and only a later one there as a byte. That is
// why a waiting ask is also looked at shortly before its limit: a request that went out again on another connection, its
// first one dropped, would else be taken for silent while its answer streams in.
func (d *doorState) lookLocked(a *ask) time.Time {
	conn, at := a.pending.Conn(), a.pending.LastActivity()
	if conn != a.conn {
		a.conn, a.sentAt = conn, at
	}
	if at.After(a.sentAt) {
		return at
	}
	return time.Time{}
}

// taking detaches an ask whose answer has no body before that is written out: the client's next ask for the piece is a
// new one, even when it comes before leave. One with a body stays until it is written out, so that an ask that comes
// meanwhile has it too.
func (d *doorState) taking(a *ask) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.asks[a.key] == a {
		delete(d.asks, a.key)
	}
}

// leave ends one connection's wait for an ask.
func (d *doorState) leave(a *ask, how outcome) {
	d.mu.Lock()
	defer d.mu.Unlock()
	a.waiters--
	coming := a.key.verb == nntp.BODY && isClosed(a.pending.Sent())
	switch {
	case how == written:
		d.dropLocked(a)
	case a.waiters > 0:
	case isClosed(a.pending.Done()):
		if d.asks[a.key] == nil {
			d.asks[a.key] = a
		}
		d.keepLocked(a)
	case how == toldWait, how == gone && coming:
	default:
		d.dropLocked(a)
		a.cancel()
	}
}

// keepLocked keeps an answer nobody waits for, for AltMount's next ask: keepTTL long, and of bodies the newest
// maxKeptBodies.
func (d *doorState) keepLocked(a *ask) {
	if d.asks[a.key] != a || a.kept != 0 {
		return
	}
	if !answers(a.key.verb, a.pending.Answer()) || d.piece(a.key.msgid).State.Refused {
		d.dropLocked(a)
		return
	}
	d.kept++
	a.kept = d.kept
	a.expiry = time.AfterFunc(keepTTL, func() {
		d.mu.Lock()
		defer d.mu.Unlock()
		if a.waiters == 0 {
			d.dropLocked(a)
		}
	})
	bodies, oldest := 0, a
	for _, k := range d.asks {
		if k.kept != 0 && k.pending.Answer().Body != nil {
			bodies++
			if k.kept < oldest.kept {
				oldest = k
			}
		}
	}
	if bodies > maxKeptBodies {
		d.dropLocked(oldest)
	}
}

func (d *doorState) dropLocked(a *ask) {
	if d.asks[a.key] == a {
		delete(d.asks, a.key)
	}
	if a.kept != 0 {
		a.kept = 0
		a.expiry.Stop()
	}
}

// answers: the provider said yes, with its lines where there are any, or 430.
func answers(verb nntp.Verb, ans nntp.Answer) bool {
	return ans.Missing() || ans.Present() && (verb == nntp.STAT || ans.Body != nil)
}

func isClosed(c <-chan struct{}) bool {
	select {
	case <-c:
		return true
	default:
		return false
	}
}
