package server

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"strings"
	"sync"
	"syscall"
	"testing"
	"testing/synctest"
	"time"

	"kaiju/distributor/internal/copies"
	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/settings"
)

// rig is an altmount door with the default settings inside a synctest bubble, its upstream answered by hand.
type rig struct {
	t   *testing.T
	up  *fakeUpstream
	srv *Server
	ds  *doorState
	reg *copies.Registry
}

func inRig(t *testing.T, test func(r *rig)) {
	t.Helper()
	synctest.Test(t, func(t *testing.T) {
		up := newFakeUpstream(nil)
		srv := New(up, slog.New(slog.DiscardHandler))
		defer srv.Close()
		configureDefault(srv)
		reg := copies.NewRegistry()
		test(&rig{t: t, up: up, srv: srv, reg: reg,
			ds: newDoorState(srv, Door{Name: "altmount", Side: nntp.AltMountSide, Guards: true, Copies: reg})})
	})
}

// client is a new connection past its login.
func (r *rig) client() *nntpClient {
	r.t.Helper()
	server, client := net.Pipe()
	if !r.srv.startConn(server, r.ds) {
		r.t.Fatal("startConn failed")
	}
	r.t.Cleanup(func() { _ = client.Close() })
	return wrapIn(r.t, client)
}

// wantBody reads a whole 222 answer.
func (c *nntpClient) wantBody(t *testing.T, want []byte) {
	t.Helper()
	if st := c.readLine(t); !strings.HasPrefix(st, "222 ") {
		t.Fatalf("status = %q, want 222", st)
	}
	if !bytes.Equal(c.readMultiline(t), want) {
		t.Fatal("wrong body")
	}
}

func (c *nntpClient) want(t *testing.T, code string) {
	t.Helper()
	if st := c.readLine(t); !strings.HasPrefix(st, code+" ") {
		t.Fatalf("got %q, want %s", st, code)
	}
}

func (r *rig) asked(msgid string, want int) {
	r.t.Helper()
	if got := r.up.countFor(nntp.BODY, msgid); got != want {
		r.t.Fatalf("%s was asked %d times upstream, want %d", msgid, got, want)
	}
}

func body(msgid string) nntp.Answer {
	return nntp.Answer{Code: 222, MsgID: msgid, Body: testBody(msgid)}
}

// stream sends and reports bytes every 100 ms for so long, then answers.
func stream(c *fakeCall, conn int64, long time.Duration) {
	c.pending.MarkSent(conn)
	for end := time.Now().Add(long); time.Now().Before(end); {
		time.Sleep(100 * time.Millisecond)
		c.pending.Progress()
	}
	c.pending.Resolve(body(c.req.MsgID))
}

// --- 480 without a login ---

func TestNoPieceWithoutALogin(t *testing.T) {
	for _, name := range []string{"altmount", "kaiju"} {
		t.Run(name, func(t *testing.T) {
			up := newFakeUpstream(func(_ context.Context, r nntp.Request, p *nntp.Pending) {
				p.Resolve(nntp.Answer{Code: 223, MsgID: r.MsgID})
			})
			srv, addr := openTestServer(t, up, Door{Name: name, Listen: "127.0.0.1:0", Guards: name == "altmount"})
			c := dialNNTP(t, addr)
			refused := func(when string) {
				t.Helper()
				for _, line := range []string{"GROUP g", "STAT <a@b>", "HEAD <a@b>", "BODY <a@b>", "ARTICLE <a@b>"} {
					c.send(t, line)
					if got := c.readLine(t); !strings.HasPrefix(got, "480 ") {
						t.Fatalf("%s: %s = %q, want 480", when, line, got)
					}
				}
			}
			login := testLogins[name]
			c.login(t, login.Username, login.Password)
			refused("before Configure")
			configureDefault(srv)
			refused("after Configure, without a login")
			c.login(t, login.Username, "wrong")
			refused("after a wrong login")
			if up.count() != 0 {
				t.Fatalf("%d asks went upstream without a login", up.count())
			}
			c.login(t, login.Username, login.Password)
			c.send(t, "STAT <a@b>")
			c.want(t, "223")
			c.login(t, login.Username, "wrong")
			refused("after a wrong login on a connection that was logged in")
		})
	}
}

// --- The quiet zone with the default settings ---

func TestWithTheDefaultsASilentProvidersAnswerGoesOutBeforeTheQuietZone(t *testing.T) {
	inRig(t, func(r *rig) {
		c := r.client()
		start := time.Now()
		c.send(t, "BODY <silent@x>")
		call := r.up.waitCall(t)
		call.pending.MarkSent(1)
		c.want(t, "436")
		if dt := time.Since(start); dt >= 1880*time.Millisecond || dt < 1800*time.Millisecond {
			t.Fatalf("436 after %v, want just before 1.88 s", dt)
		}
		synctest.Wait()
		if call.ctx.Err() != nil {
			t.Fatal("the ask must go on for AltMount's next one")
		}
		// One byte early on puts the limit at 2.05 s, inside the zone: before it too.
		start = time.Now()
		c.send(t, "BODY <one-byte@x>")
		call = r.up.waitCall(t)
		call.pending.MarkSent(1)
		time.Sleep(50 * time.Millisecond)
		call.pending.Progress()
		c.want(t, "436")
		if dt := time.Since(start); dt >= 1880*time.Millisecond || dt < 1800*time.Millisecond {
			t.Fatalf("436 after %v, want just before 1.88 s", dt)
		}
	})
}

func TestAProviders430IsHeldInTheQuietZoneLikeAnyAnswer(t *testing.T) {
	inRig(t, func(r *rig) {
		c := r.client()
		start := time.Now()
		c.send(t, "BODY <late-miss@x>")
		call := r.up.waitCall(t)
		call.pending.MarkSent(1)
		time.Sleep(time.Second)
		call.pending.Progress()
		time.Sleep(950 * time.Millisecond)
		call.pending.Resolve(nntp.Answer{Code: 430})
		c.want(t, "430")
		if dt := time.Since(start); dt <= 2120*time.Millisecond {
			t.Fatalf("430 after %v, inside the quiet zone", dt)
		}
	})
}

// What is known at once waits behind a slow answer, and its own quiet zone may be open when its turn comes.
func TestAnswersFromMemoryBehindASlowOneKeepOutOfTheQuietZone(t *testing.T) {
	for _, line := range []string{"BODY <held@x>", "STAT <own@x>", "STAT <missing@x>", "DATE"} {
		t.Run(line, func(t *testing.T) {
			inRig(t, func(r *rig) {
				r.reg.Register(copies.Copy{ID: "c", Pieces: []string{"held@x", "own@x", "missing@x"}})
				r.reg.Set("c", func(s *copies.State) { s.Verified = true })
				r.reg.Hold("held@x", testBody("held"))
				r.reg.MarkMissing("missing@x")
				c := r.client()
				c.send(t, "BODY <slow@x>")
				call := r.up.waitCall(t)
				go stream(call, 1, 1950*time.Millisecond)
				time.Sleep(50 * time.Millisecond)
				start := time.Now()
				c.send(t, line)
				c.wantBody(t, testBody("slow@x"))
				c.readLine(t)
				if dt := time.Since(start); dt <= 2120*time.Millisecond {
					t.Fatalf("answered %v after it was asked, inside the quiet zone", dt)
				}
				if r.up.count() != 1 {
					t.Fatal("it must come from memory")
				}
			})
		})
	}
}

// --- A body that came but was not written out ---

func TestABodyHeldWhenAltMountGivesUpIsThereForItsNextAsk(t *testing.T) {
	inRig(t, func(r *rig) {
		c := r.client()
		c.send(t, "BODY <p@x>")
		go stream(r.up.waitCall(t), 1, 1900*time.Millisecond)
		time.Sleep(2 * time.Second)
		// AltMount asks on another connection, with the first still open and with it closed.
		for range 2 {
			c2 := r.client()
			start := time.Now()
			c2.send(t, "BODY <p@x>")
			if st := c2.readLine(t); !strings.HasPrefix(st, "222 ") {
				t.Fatalf("next ask = %q, want 222", st)
			}
			if dt := time.Since(start); dt != 0 {
				t.Fatalf("next ask waited %v for a body that is here", dt)
			}
			// It closes in the middle of the body: that was not written out either.
			_ = c.conn.Close()
			_ = c2.conn.Close()
			synctest.Wait()
		}
		r.asked("p@x", 1)
	})
}

func TestABodyStillBeingWrittenIsThereForTheNextAsk(t *testing.T) {
	inRig(t, func(r *rig) {
		c := r.client()
		c.send(t, "BODY <p@x>")
		r.up.waitCall(t).pending.Resolve(body("p@x"))
		c.want(t, "222") // and it reads no further
		c2 := r.client()
		c2.send(t, "BODY <p@x>")
		c2.wantBody(t, testBody("p@x"))
		r.asked("p@x", 1)
	})
}

func TestBodiesWaitingBehindASlowOneAreKeptWhenAltMountGivesUp(t *testing.T) {
	inRig(t, func(r *rig) {
		c := r.client()
		c.send(t, "BODY <slow@x>")
		go stream(r.up.waitCall(t), 1, 10*time.Second)
		for i := range 3 {
			c.send(t, fmt.Sprintf("BODY <ready-%d@x>", i))
			r.up.waitCall(t).pending.Resolve(body(fmt.Sprintf("ready-%d@x", i)))
		}
		time.Sleep(2 * time.Second)
		_ = c.conn.Close()
		synctest.Wait()
		c2 := r.client()
		for i := range 3 {
			c2.send(t, fmt.Sprintf("BODY <ready-%d@x>", i))
			c2.wantBody(t, testBody(fmt.Sprintf("ready-%d@x", i)))
			r.asked(fmt.Sprintf("ready-%d@x", i), 1)
		}
		// The slow one was on its way: it went on, and is joined.
		c2.send(t, "BODY <slow@x>")
		c2.wantBody(t, testBody("slow@x"))
		r.asked("slow@x", 1)
		// Written out, nothing is left in memory.
		synctest.Wait()
		if n := len(r.ds.asks); n != 0 {
			t.Fatalf("%d asks left", n)
		}
	})
}

func TestKeptBodiesLeaveMemoryAfter30sWithoutAnotherAsk(t *testing.T) {
	inRig(t, func(r *rig) {
		left := func() int {
			synctest.Wait()
			r.ds.mu.Lock()
			defer r.ds.mu.Unlock()
			return len(r.ds.asks)
		}
		// Bodies of both kinds count: 40 and 40 are over the 64 kept.
		for i := range 80 {
			c := r.client()
			verb := "BODY"
			if i%2 == 1 {
				verb = "ARTICLE"
			}
			c.send(t, "STAT <first@x>") // silent: what comes behind it is not written out
			c.send(t, fmt.Sprintf("%s <k-%d@x>", verb, i))
			for {
				if call := r.up.waitCall(t); call.req.MsgID != "first@x" {
					call.pending.Resolve(body(call.req.MsgID))
					break
				}
			}
			synctest.Wait()
			_ = c.conn.Close()
			synctest.Wait()
		}
		if n := left(); n != 64 {
			t.Fatalf("%d bodies kept, want 64", n)
		}
		time.Sleep(29 * time.Second)
		if n := left(); n != 64 {
			t.Fatalf("%d bodies left after 29 s, want 64", n)
		}
		time.Sleep(2 * time.Second)
		if n := left(); n != 0 {
			t.Fatalf("%d bodies still in memory after 31 s", n)
		}
	})
}

func TestABodyTakenButNotWrittenOutIsKeptAnother30s(t *testing.T) {
	inRig(t, func(r *rig) {
		c := r.client()
		c.send(t, "BODY <p@x>")
		call := r.up.waitCall(t)
		call.pending.MarkSent(1)
		_ = c.conn.Close()
		synctest.Wait()
		call.pending.Resolve(body("p@x"))
		for range 3 { // each 20 s after the last
			time.Sleep(20 * time.Second)
			c = r.client()
			c.send(t, "BODY <p@x>")
			c.want(t, "222")
			_ = c.conn.Close()
			synctest.Wait()
		}
		r.asked("p@x", 1)
	})
}

// --- Joining ---

func TestJoiningRaisesAnAskThatStillWaitsItsTurn(t *testing.T) {
	inRig(t, func(r *rig) {
		r.reg.Register(copies.Copy{ID: "c", Pieces: []string{"p@x", "q@x"}})
		c1, c2 := r.client(), r.client()
		c1.send(t, "BODY <p@x>")
		first := r.up.waitCall(t)
		if first.req.Priority != nntp.Prepare {
			t.Fatalf("priority %v, want Prepare", first.req.Priority)
		}
		r.reg.Set("c", func(s *copies.State) { s.Playing = true })
		c2.send(t, "BODY <p@x>")
		second := r.up.waitCall(t)
		if second.req.Priority != nntp.Playback {
			t.Fatalf("priority %v, want Playback", second.req.Priority)
		}
		if first.ctx.Err() == nil {
			t.Fatal("the ask it replaces must be given up: one request upstream")
		}
		first.pending.Resolve(nntp.Answer{Reason: "cancelled"})
		synctest.Wait()
		start := time.Now()
		second.pending.Resolve(body("p@x"))
		c1.wantBody(t, testBody("p@x"))
		c2.wantBody(t, testBody("p@x"))
		if dt := time.Since(start); dt != 0 {
			t.Fatalf("who waited before the raise got its answer %v late", dt)
		}

		// On its way already, or no less urgent: there is nothing to raise.
		r.reg.Set("c", func(s *copies.State) { s.Playing = false })
		c1.send(t, "BODY <q@x>")
		sent := r.up.waitCall(t)
		sent.pending.MarkSent(1)
		r.reg.Set("c", func(s *copies.State) { s.Playing = true })
		c2.send(t, "BODY <q@x>")
		synctest.Wait()
		r.asked("q@x", 1)
		sent.pending.Resolve(body("q@x"))
		c1.wantBody(t, testBody("q@x"))
		c2.wantBody(t, testBody("q@x"))
	})
}

// --- Refusals and silence, without a poll ---

func TestARefusalAnswersWhoWaitsAtOnce(t *testing.T) {
	inRig(t, func(r *rig) {
		r.reg.Register(copies.Copy{ID: "other"})
		r.reg.Register(copies.Copy{ID: "c", Pieces: []string{"p@x"}})
		c := r.client()
		start := time.Now()
		c.send(t, "BODY <p@x>")
		call := r.up.waitCall(t)
		call.pending.MarkSent(1)
		time.Sleep(300 * time.Millisecond)
		r.reg.Set("other", func(s *copies.State) { s.Refused = true })
		synctest.Wait()
		r.reg.Set("c", func(s *copies.State) { s.Refused = true })
		c.want(t, "430")
		if dt := time.Since(start); dt != 300*time.Millisecond {
			t.Fatalf("430 after %v, want at the refusal (300 ms)", dt)
		}
		synctest.Wait()
		if call.ctx.Err() == nil {
			t.Fatal("nobody wants a refused copy's piece: its ask must be given up")
		}
	})
}

func TestARequestThatWentOutAgainIsNotTakenForSilent(t *testing.T) {
	inRig(t, func(r *rig) {
		c := r.client()
		c.send(t, "BODY <again@x>")
		call := r.up.waitCall(t)
		call.pending.MarkSent(1)
		time.Sleep(1200 * time.Millisecond)
		go stream(call, 2, 1300*time.Millisecond) // the first connection dropped; the body comes on the second
		c.wantBody(t, testBody("again@x"))

		// Going out again is no byte: still silent.
		start := time.Now()
		c.send(t, "BODY <again-silent@x>")
		call = r.up.waitCall(t)
		call.pending.MarkSent(3)
		time.Sleep(1200 * time.Millisecond)
		call.pending.MarkSent(4)
		c.want(t, "436")
		if dt := time.Since(start); dt >= 1880*time.Millisecond {
			t.Fatalf("436 after %v, want just before 1.88 s", dt)
		}
	})
}

func TestAnAnswerThatCameWhileTheOneBeforeWentOutIsGiven(t *testing.T) {
	inRig(t, func(r *rig) {
		c := r.client()
		c.sendRaw(t, "BODY <1@x>\r\nBODY <2@x>\r\nBODY <3@x>\r\n")
		one, two, three := r.up.waitCall(t), r.up.waitCall(t), r.up.waitCall(t)
		go stream(one, 1, 3*time.Second)
		go func() {
			time.Sleep(2500 * time.Millisecond)
			two.pending.Resolve(body("2@x")) // long past its silent limit
		}()
		go stream(three, 2, 3500*time.Millisecond) // its bytes still come at its turn
		for _, id := range []string{"1@x", "2@x", "3@x"} {
			c.wantBody(t, testBody(id))
		}
	})
}

// --- A connection and a door that must not hang ---

// halfClosed is a client that sent its lines, shut its sending side and reads nothing past the login.
type halfClosed struct {
	net.Conn
	in      io.Reader
	closing sync.Once
	closed  chan struct{}
}

func (h *halfClosed) Read(p []byte) (int, error) { return h.in.Read(p) }
func (h *halfClosed) Write(p []byte) (int, error) {
	if len(p) < 1000 {
		return len(p), nil
	}
	<-h.closed
	return 0, net.ErrClosed
}
func (h *halfClosed) Close() error { h.closing.Do(func() { close(h.closed) }); return nil }

func TestAClientThatOnlyStoppedSendingDoesNotHoldItsConnection(t *testing.T) {
	inRig(t, func(r *rig) {
		in, lines := io.Pipe()
		h := &halfClosed{in: in, closed: make(chan struct{})}
		r.srv.startConn(h, r.ds)
		fmt.Fprint(lines, "AUTHINFO USER alt-user\r\nAUTHINFO PASS alt-pass\r\nBODY <big@x>\r\n")
		r.up.waitCall(t).pending.Resolve(nntp.Answer{Code: 222, Body: bytes.Repeat([]byte("x"), 2000)})
		synctest.Wait() // the writer is in the body now
		_ = lines.Close()
		synctest.Wait()
		r.srv.mu.Lock()
		defer r.srv.mu.Unlock()
		if len(r.srv.conns) != 0 {
			t.Fatal("the connection is still held")
		}
	})
}

// failing is a listener whose first Accepts fail.
type failing struct {
	net.Listener
	fails int
	conns chan net.Conn
}

func (f *failing) Accept() (net.Conn, error) {
	if f.fails > 0 {
		f.fails--
		return nil, &net.OpError{Op: "accept", Net: "tcp", Addr: &net.TCPAddr{IP: net.IPv4(192, 0, 2, 7)}, Err: os.NewSyscallError("accept4", syscall.EMFILE)}
	}
	if c, ok := <-f.conns; ok {
		return c, nil
	}
	return nil, &net.OpError{Op: "accept", Err: net.ErrClosed}
}

func TestADoorOutlivesAnAcceptError(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var log bytes.Buffer
		srv := New(newFakeUpstream(nil), slog.New(slog.NewTextHandler(&log, nil)))
		configureDefault(srv)
		ln := &failing{fails: 12, conns: make(chan net.Conn, 1)}
		srv.wg.Add(1)
		go srv.acceptLoop(ln, newDoorState(srv, Door{Name: "altmount", Guards: true}))
		server, client := net.Pipe()
		defer client.Close()
		ln.conns <- server
		wrapIn(t, client)
		close(ln.conns)
		srv.Close()
		if got := strings.Count(log.String(), "too many open files"); got != 12 {
			t.Fatalf("%d log lines, want one for each error:\n%s", got, log.String())
		}
		if strings.Contains(log.String(), "192.0.2.7") {
			t.Fatalf("an address in the log:\n%s", log.String())
		}
	})
	// Closing ends it while it waits, too.
	synctest.Test(t, func(t *testing.T) {
		srv := New(newFakeUpstream(nil), slog.New(slog.DiscardHandler))
		srv.wg.Add(1)
		go srv.acceptLoop(&failing{fails: 1 << 30}, newDoorState(srv, Door{Guards: true}))
		time.Sleep(time.Minute)
		srv.Close()
	})
}

func TestStreamingBodyWithShortSilentLimitIsNotCutOffByQuietZone(t *testing.T) {
	inRig(t, func(r *rig) {
		set := settings.Default()
		set.SilentProvider = 0.2
		r.srv.Configure(set, testLogins)

		// A body streaming every 50 ms across the 2 s quiet zone must not trigger a premature 436.
		c := r.client()
		c.send(t, "BODY <stream@x>")
		call := r.up.waitCall(t)
		go func() {
			call.pending.MarkSent(1)
			for end := time.Now().Add(2500 * time.Millisecond); time.Now().Before(end); {
				time.Sleep(50 * time.Millisecond)
				call.pending.Progress()
			}
			call.pending.Resolve(body("stream@x"))
		}()
		c.wantBody(t, testBody("stream@x"))

		// If a streaming body genuinely stalls inside the quiet zone, 436 goes out after the zone (never inside it).
		start := time.Now()
		c.send(t, "BODY <stall@x>")
		call = r.up.waitCall(t)
		go func() {
			call.pending.MarkSent(1)
			for end := time.Now().Add(1860 * time.Millisecond); time.Now().Before(end); {
				time.Sleep(50 * time.Millisecond)
				call.pending.Progress()
			}
		}()
		c.want(t, "436")
		if dt := time.Since(start); dt <= 2120*time.Millisecond {
			t.Fatalf("stalled stream answered 436 after %v, inside the quiet zone", dt)
		}
	})
}

// --- The body of a piece that is vouched for ---

// verified registers a copy past its check.
func (r *rig) verified(c copies.Copy) {
	r.reg.Register(c)
	r.reg.Set(c.ID, func(s *copies.State) { s.Verified = true })
}

func (r *rig) wantState(id string, unanswered, late bool) {
	r.t.Helper()
	if _, st, _ := r.reg.Get(id); st.Unanswered != unanswered || st.Late != late {
		r.t.Fatalf("%s: unanswered %v late %v, want %v %v", id, st.Unanswered, st.Late, unanswered, late)
	}
}

func TestALateBodyOfAVerifiedCopyIsPromisedBeforeTheQuietZone(t *testing.T) {
	inRig(t, func(r *rig) {
		r.verified(copies.Copy{ID: "c", Pieces: []string{"p1@x"}, Extras: []string{"e1@x"}})
		c, start := r.client(), time.Now()
		c.send(t, "BODY <p1@x>")
		call := r.up.waitCall(t)
		call.pending.MarkSent(1)
		time.AfterFunc(6*time.Second, func() { call.pending.Resolve(body("p1@x")) })
		c.want(t, "222")
		if dt := time.Since(start); dt < 1800*time.Millisecond || dt >= 1880*time.Millisecond {
			t.Fatalf("status line after %v, want just before 1.88 s", dt)
		}
		if !bytes.Equal(c.readMultiline(t), testBody("p1@x")) || time.Since(start) != 6*time.Second {
			t.Fatalf("wrong body, or after %v", time.Since(start))
		}
		r.wantState("c", false, false)

		// Nobody vouches for a piece past a file's end.
		c.send(t, "BODY <e1@x>")
		c.want(t, "436")
		r.wantState("c", true, false)
	})
}

// Closed by the Distributor, the connection would stay in AltMount's pool and fail the next copies' pieces.
func TestAPromisedBodyThatDoesNotComeLeavesTheConnectionSilent(t *testing.T) {
	for name, tc := range map[string]struct {
		ends       func(r *rig, call *fakeCall)
		after      time.Duration
		unanswered bool
	}{
		"never":            {func(*rig, *fakeCall) {}, 9380 * time.Millisecond, true},
		"the provider 430": {func(_ *rig, c *fakeCall) { c.pending.Resolve(nntp.Answer{Code: 430}) }, 3 * time.Second, true},
		"no provider":      {func(_ *rig, c *fakeCall) { c.pending.Resolve(nntp.Answer{Reason: "disconnect"}) }, 3 * time.Second, true},
		"the copy refused": {func(r *rig, _ *fakeCall) { r.reg.Set("c", func(s *copies.State) { s.Refused = true }) }, 3 * time.Second, false},
	} {
		t.Run(name, func(t *testing.T) {
			inRig(t, func(r *rig) {
				r.verified(copies.Copy{ID: "c", Pieces: []string{"p1@x"}})
				c, start := r.client(), time.Now()
				c.send(t, "BODY <p1@x>")
				call := r.up.waitCall(t)
				call.pending.MarkSent(1)
				time.AfterFunc(3*time.Second, func() { tc.ends(r, call) })
				c.want(t, "222")
				go func() {
					time.Sleep(time.Until(start.Add(tc.after)))
					synctest.Wait()
					r.wantState("c", tc.unanswered, false)
				}()
				if line, err := c.r.ReadString('\n'); err == nil {
					t.Fatalf("got %q, want silence", line)
				}
				if dt := time.Since(start); dt < 10800*time.Millisecond || dt > 10880*time.Millisecond {
					t.Fatalf("closed after %v, want 9 s after the status line", dt)
				}
				if name == "the provider 430" != r.reg.LacksPiece("c") {
					t.Fatalf("lacks a piece: %v", r.reg.LacksPiece("c"))
				}
				// AltMount's next ask gets the truth, and one still under way is joined.
				again := r.client()
				again.send(t, "BODY <p1@x>")
				switch name {
				case "never":
					call.pending.Resolve(body("p1@x"))
					again.wantBody(t, testBody("p1@x"))
					r.asked("p1@x", 1)
				case "no provider":
					r.up.waitCall(t).pending.Resolve(body("p1@x"))
					again.wantBody(t, testBody("p1@x"))
				default:
					again.want(t, "430")
				}
			})
		})
	}
}

func TestASilentConnectionEndsWithItsClient(t *testing.T) {
	for name, lines := range map[string]int{"at rest": 0, "with the pipeline full": 2 * pipelineBuffer} {
		t.Run(name, func(t *testing.T) {
			inRig(t, func(r *rig) {
				r.verified(copies.Copy{ID: "c", Pieces: []string{"p1@x"}})
				c := r.client()
				c.send(t, "BODY <p1@x>")
				call := r.up.waitCall(t)
				call.pending.MarkSent(1)
				c.want(t, "222")
				go func() {
					for range lines {
						if _, err := fmt.Fprint(c.conn, "DATE\r\n"); err != nil {
							return
						}
					}
				}()
				time.Sleep(time.Second)
				call.pending.Resolve(nntp.Answer{Reason: "disconnect"})
				time.Sleep(time.Second)
				_ = c.conn.Close()
				synctest.Wait()
				r.srv.mu.Lock()
				defer r.srv.mu.Unlock()
				if n := len(r.srv.conns); n != 0 {
					t.Fatalf("%d connections still served", n)
				}
			})
		})
	}
}

// Two copies' pieces share AltMount's connections, and answers go out in order.
func TestAPieceBehindAPromisedBodyIsNotedByTheClock(t *testing.T) {
	behind := func(t *testing.T, test func(r *rig, b *nntpClient)) {
		inRig(t, func(r *rig) {
			r.verified(copies.Copy{ID: "a", Pieces: []string{"p1@a"}})
			r.verified(copies.Copy{ID: "b", Pieces: []string{"p1@b"}})
			c := r.client()
			c.send(t, "BODY <p1@a>")
			r.up.waitCall(t).pending.MarkSent(1)
			c.send(t, "BODY <p1@b>")
			r.up.waitCall(t).pending.Resolve(body("p1@b"))
			time.Sleep(2200 * time.Millisecond)
			synctest.Wait()
			r.wantState("b", false, false)
			test(r, c)
		})
	}
	later := func(d time.Duration) { time.Sleep(d); synctest.Wait() }
	t.Run("not asked again", func(t *testing.T) {
		behind(t, func(r *rig, _ *nntpClient) {
			later(100 * time.Millisecond)
			r.wantState("b", true, false)
		})
	})
	t.Run("not asked again, and its connection gone", func(t *testing.T) {
		behind(t, func(r *rig, c *nntpClient) {
			_ = c.conn.Close()
			later(100 * time.Millisecond)
			if _, st, _ := r.reg.Get("b"); !st.Unanswered {
				t.Fatal("not noted")
			}
		})
	})
	t.Run("asked again late and answered", func(t *testing.T) {
		behind(t, func(r *rig, _ *nntpClient) {
			later(time.Second)
			r.wantState("b", true, false)
			again := r.client()
			again.send(t, "BODY <p1@b>")
			again.wantBody(t, testBody("p1@b"))
			synctest.Wait()
			r.wantState("b", false, false)
		})
	})
	t.Run("asked again behind another", func(t *testing.T) {
		behind(t, func(r *rig, _ *nntpClient) {
			r.verified(copies.Copy{ID: "a2", Pieces: []string{"p2@a"}})
			again := r.client()
			again.send(t, "BODY <p2@a>")
			r.up.waitCall(t).pending.MarkSent(2)
			again.send(t, "BODY <p1@b>")
			later(8200 * time.Millisecond)
			if _, st, _ := r.reg.Get("b"); st.Unanswered {
				t.Fatal("noted before the last attempt's end")
			}
			later(100 * time.Millisecond)
			if _, st, _ := r.reg.Get("b"); !st.Unanswered {
				t.Fatal("not noted")
			}
		})
	})
}

func TestALineAskedAgainHoldsNothingBack(t *testing.T) {
	inRig(t, func(r *rig) {
		r.verified(copies.Copy{ID: "c", Pieces: []string{"p1@x", "p2@x"}})
		first, start := r.client(), time.Now()
		first.send(t, "BODY <p1@x>")
		one := r.up.waitCall(t)
		first.send(t, "BODY <p2@x>")
		two := r.up.waitCall(t)
		one.pending.MarkSent(1)
		two.pending.MarkSent(2)
		first.want(t, "222")
		// AltMount's attempt for the second ends at 2 s, behind the first: it asks again on another connection.
		time.Sleep(2*time.Second - time.Since(start))
		next := r.client()
		next.send(t, "BODY <p2@x>")
		time.Sleep(time.Second)
		one.pending.Resolve(body("p1@x"))
		first.readMultiline(t)
		first.want(t, "436") // nobody hears it
		next.want(t, "222")
		two.pending.Resolve(body("p2@x"))
		next.readMultiline(t)
		r.wantState("c", false, true)
	})
}

func TestACopyThatPlaysIsNotNoted(t *testing.T) {
	inRig(t, func(r *rig) {
		r.verified(copies.Copy{ID: "c", Pieces: []string{"p1@x"}})
		r.reg.Set("c", func(s *copies.State) { s.Playing = true })
		c := r.client()
		c.send(t, "BODY <p1@x>")
		r.up.waitCall(t).pending.Resolve(nntp.Answer{Reason: "disconnect"})
		c.want(t, "436")
		r.wantState("c", false, false)
	})
}
