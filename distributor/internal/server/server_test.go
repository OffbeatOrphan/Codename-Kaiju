package server

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
	"unsafe"

	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/copies"
	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/settings"
)

// fakeCall records one Submit to fakeUpstream.
type fakeCall struct {
	req     nntp.Request
	ctx     context.Context
	pending *nntp.Pending
}

// fakeUpstream is a controllable nntp.Upstream for tests.
type fakeUpstream struct {
	mu      sync.Mutex
	calls   []*fakeCall
	handler func(ctx context.Context, r nntp.Request, p *nntp.Pending)
	notify  chan *fakeCall
}

func newFakeUpstream(handler func(ctx context.Context, r nntp.Request, p *nntp.Pending)) *fakeUpstream {
	return &fakeUpstream{
		handler: handler,
		notify:  make(chan *fakeCall, 256),
	}
}

func (f *fakeUpstream) Submit(ctx context.Context, r nntp.Request) *nntp.Pending {
	p := nntp.NewPending()
	c := &fakeCall{req: r, ctx: ctx, pending: p}
	f.mu.Lock()
	f.calls = append(f.calls, c)
	h := f.handler
	f.mu.Unlock()

	select {
	case f.notify <- c:
	default:
	}

	if h != nil {
		h(ctx, r, p)
	}
	return p
}

func (f *fakeUpstream) Status() nntp.PoolStatus { return nntp.PoolStatus{} }

func (f *fakeUpstream) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.calls)
}

func (f *fakeUpstream) countFor(verb nntp.Verb, msgid string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.calls {
		if c.req.Verb == verb && c.req.MsgID == msgid {
			n++
		}
	}
	return n
}

func (f *fakeUpstream) waitCall(t *testing.T) *fakeCall {
	t.Helper()
	select {
	case c := <-f.notify:
		return c
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for upstream Submit")
		return nil
	}
}

// nntpClient talks NNTP over a net.Conn (loopback TCP or net.Pipe).
type nntpClient struct {
	conn     net.Conn
	r        *bufio.Reader
	greeting string
}

func dialNNTP(t *testing.T, addr net.Addr) *nntpClient {
	t.Helper()
	conn, err := net.Dial("tcp", addr.String())
	if err != nil {
		t.Fatalf("dial %s: %v", addr, err)
	}
	c := wrapNNTP(t, conn)
	t.Cleanup(func() { _ = conn.Close() })
	return c
}

func wrapNNTP(t *testing.T, conn net.Conn) *nntpClient {
	t.Helper()
	r := bufio.NewReader(conn)
	g, err := r.ReadString('\n')
	if err != nil {
		t.Fatalf("read greeting: %v", err)
	}
	return &nntpClient{conn: conn, r: r, greeting: g}
}

func (c *nntpClient) send(t *testing.T, line string) {
	t.Helper()
	if _, err := io.WriteString(c.conn, line+"\r\n"); err != nil {
		t.Fatalf("write %q: %v", line, err)
	}
}

func (c *nntpClient) sendRaw(t *testing.T, s string) {
	t.Helper()
	if _, err := io.WriteString(c.conn, s); err != nil {
		t.Fatalf("write raw: %v", err)
	}
}

func (c *nntpClient) readLine(t *testing.T) string {
	t.Helper()
	line, err := c.r.ReadString('\n')
	if err != nil {
		t.Fatalf("read line: %v", err)
	}
	return line
}

func (c *nntpClient) readMultiline(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer
	for {
		line, err := c.r.ReadBytes('\n')
		if err != nil {
			t.Fatalf("read multiline: %v", err)
		}
		buf.Write(line)
		if bytes.Equal(line, []byte(".\r\n")) {
			return buf.Bytes()
		}
	}
}

func (c *nntpClient) login(t *testing.T, user, pass string) string {
	t.Helper()
	c.send(t, "AUTHINFO USER "+user)
	l1 := c.readLine(t)
	if !strings.HasPrefix(l1, "381 ") {
		t.Fatalf("AUTHINFO USER got %q, want 381", l1)
	}
	c.send(t, "AUTHINFO PASS "+pass)
	return c.readLine(t)
}

func testBody(tag string) []byte {
	return []byte("=ybegin line=128 name=" + tag + "\r\n..dot-stuffed-" + tag + "\r\n=yend\r\n.\r\n")
}

func openTestServer(t *testing.T, up nntp.Upstream, d Door) (*Server, net.Addr) {
	t.Helper()
	srv := New(up, nil)
	t.Cleanup(srv.Close)
	addr, err := srv.Open(d)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	return srv, addr
}

var testLogins = map[string]api.Login{
	"altmount":   {Username: "alt-user", Password: "alt-pass"},
	"altmount-a": {Username: "alt-user", Password: "alt-pass"},
	"altmount-b": {Username: "alt-user", Password: "alt-pass"},
	"kaiju":      {Username: "kj-user", Password: "kj-pass"},
}

func configureDefault(srv *Server) { srv.Configure(settings.Default(), testLogins) }

// dialIn and wrapIn are a client past its login on an altmount door.
func dialIn(t *testing.T, addr net.Addr) *nntpClient { return dialNNTP(t, addr).in(t) }
func wrapIn(t *testing.T, conn net.Conn) *nntpClient { return wrapNNTP(t, conn).in(t) }

func (c *nntpClient) in(t *testing.T) *nntpClient {
	t.Helper()
	if got := c.login(t, "alt-user", "alt-pass"); !strings.HasPrefix(got, "281 ") {
		t.Fatalf("login = %q, want 281", got)
	}
	return c
}

// --- Authentication & Configure ---

func TestLoginRefusedBeforeConfigureAndCheckedLiveAfter(t *testing.T) {
	up := newFakeUpstream(nil)
	srv := New(up, nil)
	defer srv.Close()

	altAddr, err := srv.Open(Door{Name: "altmount", Listen: "127.0.0.1:0", Side: nntp.AltMountSide, Guards: true})
	if err != nil {
		t.Fatalf("open altmount: %v", err)
	}
	kjAddr, err := srv.Open(Door{Name: "kaiju", Listen: "127.0.0.1:0", Side: nntp.KaijuSide, Guards: false})
	if err != nil {
		t.Fatalf("open kaiju: %v", err)
	}

	// Before Configure, every login on every door is refused with 481.
	c1 := dialNNTP(t, altAddr)
	if got := c1.login(t, "alt-user", "alt-pass"); !strings.HasPrefix(got, "481 ") {
		t.Fatalf("before Configure altmount login = %q, want 481", got)
	}
	c2 := dialNNTP(t, kjAddr)
	if got := c2.login(t, "kj-user", "kj-pass"); !strings.HasPrefix(got, "481 ") {
		t.Fatalf("before Configure kaiju login = %q, want 481", got)
	}

	// Configure both doors live.
	logins := map[string]api.Login{
		"altmount": {Username: "alt-user", Password: "alt pass with spaces"},
		"kaiju":    {Username: "kj-user", Password: "kj-pass"},
	}
	srv.Configure(settings.Default(), logins)
	// Mutating the caller's map after Configure must not affect the server.
	logins["altmount"] = api.Login{Username: "mutated", Password: "mutated"}

	// Wrong password, wrong user, and cross-door login are answered 481.
	if got := c1.login(t, "alt-user", "wrong"); !strings.HasPrefix(got, "481 ") {
		t.Fatalf("wrong password = %q, want 481", got)
	}
	if got := c1.login(t, "kj-user", "kj-pass"); !strings.HasPrefix(got, "481 ") {
		t.Fatalf("cross-door login = %q, want 481", got)
	}
	// PASS without USER is refused with 481.
	c1.send(t, "AUTHINFO PASS alt pass with spaces")
	if got := c1.readLine(t); !strings.HasPrefix(got, "481 ") {
		t.Fatalf("PASS without USER = %q, want 481", got)
	}

	// Right logins succeed.
	if got := c1.login(t, "alt-user", "alt pass with spaces"); !strings.HasPrefix(got, "281 ") {
		t.Fatalf("valid altmount login = %q, want 281", got)
	}
	if got := c2.login(t, "kj-user", "kj-pass"); !strings.HasPrefix(got, "281 ") {
		t.Fatalf("valid kaiju login = %q, want 281", got)
	}

	// Live reconfigure rotates passwords immediately.
	srv.Configure(settings.Default(), map[string]api.Login{
		"altmount": {Username: "alt-user", Password: "new-pass"},
	})
	if got := c1.login(t, "alt-user", "alt pass with spaces"); !strings.HasPrefix(got, "481 ") {
		t.Fatalf("old password after live Configure = %q, want 481", got)
	}
	if got := c1.login(t, "alt-user", "new-pass"); !strings.HasPrefix(got, "281 ") {
		t.Fatalf("new password after live Configure = %q, want 281", got)
	}
	if got := c2.login(t, "kj-user", "kj-pass"); !strings.HasPrefix(got, "481 ") {
		t.Fatalf("removed door login = %q, want 481", got)
	}
}

// --- Rule 1: Never 502; never stay silent past silent_provider_sec ---

func TestRule1Never502OnBothDoors(t *testing.T) {
	poolAnswers := []nntp.Answer{
		{Code: 502},
		{Code: 400},
		{Code: 480},
		{Code: 481},
		{Code: 482},
		{Code: 500},
		{Code: 503},
		{Code: 0, Reason: "timeout"},
		{Code: 0, Reason: "disconnect"},
		{Code: 0, Reason: "cancelled"},
		{Code: 0, Reason: "login"},
		{Code: 0, Reason: "closed"},
		// Malformed 222 with nil body must also become 436, never a broken 222 or 502.
		{Code: 222, Body: nil},
	}

	for _, guards := range []bool{true, false} {
		name := "kaiju"
		side := nntp.KaijuSide
		if guards {
			name = "altmount"
			side = nntp.AltMountSide
		}
		t.Run(name, func(t *testing.T) {
			var mu sync.Mutex
			nextIdx := 0
			up := newFakeUpstream(func(_ context.Context, r nntp.Request, p *nntp.Pending) {
				mu.Lock()
				ans := poolAnswers[nextIdx]
				nextIdx++
				mu.Unlock()
				ans.MsgID = r.MsgID
				p.Resolve(ans)
			})
			srv, addr := openTestServer(t, up, Door{Name: name, Listen: "127.0.0.1:0", Side: side, Guards: guards})
			configureDefault(srv)

			c := dialNNTP(t, addr)
			c.login(t, testLogins[name].Username, testLogins[name].Password)
			for i := range poolAnswers {
				c.send(t, fmt.Sprintf("BODY <piece-%d@example.test>", i))
				got := c.readLine(t)
				if !strings.HasPrefix(got, "436 ") {
					t.Fatalf("case %d (%+v): got %q, want 436 (never 502, never unconfirmed 430)", i, poolAnswers[i], got)
				}
			}
		})
	}
}

func TestRule1SilentProviderLimitAndStreamingProgress(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		up := newFakeUpstream(nil)
		srv := New(up, nil)
		defer srv.Close()
		set := settings.Default()
		set.SilentProvider = 2.0
		set.QuietZoneMS = 0
		srv.Configure(set, testLogins)

		ds := newDoorState(srv, Door{Name: "altmount", Side: nntp.AltMountSide, Guards: true})
		sConn, cConn := net.Pipe()
		defer cConn.Close()
		if !srv.startConn(sConn, ds) {
			t.Fatal("startConn failed")
		}
		cli := wrapIn(t, cConn)

		// Case A: silent provider (even with MarkSent halfway through) triggers 436 at 2.0 s from line read.
		t0 := time.Now()
		cli.send(t, "BODY <silent-1@example.test>")
		call1 := up.waitCall(t)

		go func() {
			time.Sleep(1 * time.Second)
			call1.pending.MarkSent(1)
		}()

		line1 := cli.readLine(t)
		dt1 := time.Since(t0)
		if !strings.HasPrefix(line1, "436 ") {
			t.Fatalf("silent provider got %q, want 436", line1)
		}
		if dt1 != 2*time.Second {
			t.Fatalf("silent provider waited %v, want exactly 2s from line read (MarkSent must not reset silence)", dt1)
		}
		call1.pending.Resolve(nntp.Answer{Code: 0, Reason: "timeout"})

		// Case B: a body that keeps reporting Progress() past silent_provider_sec is NOT silent.
		wantBody := testBody("streaming")
		t1 := time.Now()
		cli.send(t, "BODY <stream-1@example.test>")
		call2 := up.waitCall(t)

		go func() {
			call2.pending.MarkSent(2)
			for range 4 {
				time.Sleep(900 * time.Millisecond)
				call2.pending.Progress()
			}
			time.Sleep(500 * time.Millisecond)
			call2.pending.Resolve(nntp.Answer{Code: 222, MsgID: "stream-1@example.test", Body: wantBody})
		}()

		line2 := cli.readLine(t)
		if !strings.HasPrefix(line2, "222 ") {
			t.Fatalf("streaming body got %q, want 222", line2)
		}
		gotBody := cli.readMultiline(t)
		if !bytes.Equal(gotBody, wantBody) {
			t.Fatalf("streaming body mismatch")
		}
		if dt2 := time.Since(t1); dt2 < 4*time.Second {
			t.Fatalf("streaming body finished too early: %v", dt2)
		}

		// Case C: a body that reports Progress() once then stalls for silent_provider_sec gets 436.
		t2 := time.Now()
		cli.send(t, "BODY <stall-1@example.test>")
		call3 := up.waitCall(t)
		go func() {
			call3.pending.MarkSent(3)
			time.Sleep(1 * time.Second)
			call3.pending.Progress()
		}()
		line3 := cli.readLine(t)
		dt3 := time.Since(t2)
		if !strings.HasPrefix(line3, "436 ") {
			t.Fatalf("stalled body got %q, want 436", line3)
		}
		if dt3 != 3*time.Second {
			t.Fatalf("stalled body waited %v, want 3s (1s progress + 2s silence)", dt3)
		}
		call3.pending.Resolve(nntp.Answer{Code: 0, Reason: "timeout"})

		cli.send(t, "QUIT")
		_ = cli.readLine(t)
	})
}

// --- Rule 2: 430 only for provider 430 (or remembered) or refused copy; refusal while waiting ---

func TestRule2Confirmed430MarkMissingAndRefusal(t *testing.T) {
	reg := copies.NewRegistry()
	reg.Register(copies.Copy{ID: "copy-1", Pieces: []string{"reg-miss@example.test", "reg-refuse@example.test", "reg-wait@example.test"}})

	up := newFakeUpstream(func(ctx context.Context, r nntp.Request, p *nntp.Pending) {
		switch r.MsgID {
		case "reg-miss@example.test", "unreg-miss@example.test":
			p.Resolve(nntp.Answer{Code: 430, MsgID: r.MsgID})
		case "reg-wait@example.test":
			go func() {
				<-ctx.Done()
				p.Resolve(nntp.Answer{Reason: "cancelled"})
			}()
		default:
			p.Resolve(nntp.Answer{Code: 223, MsgID: r.MsgID})
		}
	})

	srv, addr := openTestServer(t, up, Door{
		Name: "altmount", Listen: "127.0.0.1:0", Side: nntp.AltMountSide, Guards: true, Copies: reg,
	})
	configureDefault(srv)
	c := dialIn(t, addr)

	// Registered piece: provider 430 is remembered via MarkMissing; repeat does not hit upstream.
	c.send(t, "STAT <reg-miss@example.test>")
	if got := c.readLine(t); !strings.HasPrefix(got, "430 ") {
		t.Fatalf("first STAT = %q, want 430", got)
	}
	if !reg.Piece("reg-miss@example.test").Missing {
		t.Fatal("expected MarkMissing to remember provider 430 for registered piece")
	}
	c.send(t, "BODY <reg-miss@example.test>")
	if got := c.readLine(t); !strings.HasPrefix(got, "430 ") {
		t.Fatalf("repeat BODY = %q, want 430", got)
	}
	if up.countFor(nntp.STAT, "reg-miss@example.test") != 1 || up.countFor(nntp.BODY, "reg-miss@example.test") != 0 {
		t.Fatalf("expected 1 upstream ask total for remembered missing piece, got stat=%d body=%d",
			up.countFor(nntp.STAT, "reg-miss@example.test"), up.countFor(nntp.BODY, "reg-miss@example.test"))
	}

	// Unregistered piece: provider 430 goes out, not stored in Copies.
	c.send(t, "STAT <unreg-miss@example.test>")
	if got := c.readLine(t); !strings.HasPrefix(got, "430 ") {
		t.Fatalf("unregistered STAT = %q, want 430", got)
	}
	c.send(t, "STAT <unreg-miss@example.test>")
	if got := c.readLine(t); !strings.HasPrefix(got, "430 ") {
		t.Fatalf("unregistered repeat STAT = %q, want 430", got)
	}
	if up.countFor(nntp.STAT, "unreg-miss@example.test") != 2 {
		t.Fatalf("unregistered piece should hit upstream again, got %d", up.countFor(nntp.STAT, "unreg-miss@example.test"))
	}

	// Refused copy while a request is already waiting: answered 430 at once and upstream cancelled.
	c.send(t, "BODY <reg-wait@example.test>")
	waitCall := up.waitCall(t)
	for waitCall.req.MsgID != "reg-wait@example.test" {
		waitCall = up.waitCall(t)
	}
	reg.Set("copy-1", func(s *copies.State) { s.Refused = true })

	if got := c.readLine(t); !strings.HasPrefix(got, "430 ") {
		t.Fatalf("refused while waiting got %q, want 430", got)
	}
	select {
	case <-waitCall.ctx.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("expected upstream request for refused copy to be cancelled")
	}

	// Subsequent STAT/HEAD/BODY/ARTICLE on refused copy answer 430 without hitting upstream.
	before := up.count()
	for _, verb := range []string{"STAT", "HEAD", "BODY", "ARTICLE"} {
		c.send(t, verb+" <reg-refuse@example.test>")
		if got := c.readLine(t); !strings.HasPrefix(got, "430 ") {
			t.Fatalf("refused %s = %q, want 430", verb, got)
		}
	}
	if up.count() != before {
		t.Fatalf("refused copy should not hit upstream, count went %d -> %d", before, up.count())
	}
}

// --- Rule 3: Status line in its own write; body written straight without copying ---

type recordingConn struct {
	net.Conn
	mu        sync.Mutex
	writes    [][]byte
	writePtrs []uintptr
}

func (r *recordingConn) Write(p []byte) (int, error) {
	cp := append([]byte(nil), p...)
	var ptr uintptr
	if len(p) > 0 {
		ptr = uintptr(unsafe.Pointer(&p[0]))
	}
	r.mu.Lock()
	r.writes = append(r.writes, cp)
	r.writePtrs = append(r.writePtrs, ptr)
	r.mu.Unlock()
	return r.Conn.Write(p)
}

func TestRule3StatusLineOwnWriteAndZeroCopyBody(t *testing.T) {
	body := testBody("zero-copy")
	held := testBody("held-zero-copy")
	reg := copies.NewRegistry()
	reg.Register(copies.Copy{ID: "c1", Pieces: []string{"p-up@example.test", "p-held@example.test"}})
	reg.Hold("p-held@example.test", held)

	up := newFakeUpstream(func(_ context.Context, r nntp.Request, p *nntp.Pending) {
		p.Resolve(nntp.Answer{Code: 222, MsgID: r.MsgID, Body: body})
	})

	srv := New(up, nil)
	defer srv.Close()
	configureDefault(srv)
	ds := newDoorState(srv, Door{Name: "altmount", Side: nntp.AltMountSide, Guards: true, Copies: reg})

	sPipe, cPipe := net.Pipe()
	rec := &recordingConn{Conn: sPipe}
	defer cPipe.Close()
	if !srv.startConn(rec, ds) {
		t.Fatal("startConn failed")
	}

	cli := wrapIn(t, cPipe)

	// Upstream BODY: status line in its own Write, body passed straight from Answer.Body.
	cli.send(t, "BODY <p-up@example.test>")
	st := cli.readLine(t)
	if st != "222 0 <p-up@example.test>\r\n" {
		t.Fatalf("status = %q", st)
	}
	got := cli.readMultiline(t)
	if !bytes.Equal(got, body) {
		t.Fatalf("body mismatch")
	}

	// Held first piece BODY: status line in its own Write, body passed straight from held slice.
	cli.send(t, "BODY <p-held@example.test>")
	st2 := cli.readLine(t)
	if st2 != "222 0 <p-held@example.test>\r\n" {
		t.Fatalf("held status = %q", st2)
	}
	got2 := cli.readMultiline(t)
	if !bytes.Equal(got2, held) {
		t.Fatalf("held body mismatch")
	}

	cli.send(t, "QUIT")
	_ = cli.readLine(t)

	rec.mu.Lock()
	defer rec.mu.Unlock()
	// After the greeting and the login: [1] status, [2] body, [3] held status, [4] held body, [5] bye.
	rec.writes, rec.writePtrs = rec.writes[2:], rec.writePtrs[2:]
	if len(rec.writes) < 5 {
		t.Fatalf("expected >=5 writes, got %d", len(rec.writes))
	}
	if string(rec.writes[1]) != "222 0 <p-up@example.test>\r\n" {
		t.Fatalf("write[1] = %q, want status line alone", rec.writes[1])
	}
	if rec.writePtrs[2] != uintptr(unsafe.Pointer(&body[0])) {
		t.Fatal("Answer.Body was copied instead of written straight")
	}
	if string(rec.writes[3]) != "222 0 <p-held@example.test>\r\n" {
		t.Fatalf("write[3] = %q, want held status line alone", rec.writes[3])
	}
	if rec.writePtrs[4] != uintptr(unsafe.Pointer(&held[0])) {
		t.Fatal("held body was copied instead of written straight")
	}
}

// --- Rule 4: Quiet zone around 2 s from when request line was read ---

func TestRule4QuietZone(t *testing.T) {
	runCase := func(t *testing.T, quietMS int, answerAfter time.Duration) time.Duration {
		t.Helper()
		var firstByteDelay time.Duration
		synctest.Test(t, func(t *testing.T) {
			body := testBody("qz")
			up := newFakeUpstream(func(_ context.Context, r nntp.Request, p *nntp.Pending) {
				go func() {
					time.Sleep(answerAfter)
					p.Resolve(nntp.Answer{Code: 222, MsgID: r.MsgID, Body: body})
				}()
			})
			srv := New(up, nil)
			defer srv.Close()
			set := settings.Default()
			set.SilentProvider = 5.0
			set.QuietZoneMS = quietMS
			srv.Configure(set, testLogins)
			ds := newDoorState(srv, Door{Name: "altmount", Side: nntp.AltMountSide, Guards: true})

			sPipe, cPipe := net.Pipe()
			defer cPipe.Close()
			if !srv.startConn(sPipe, ds) {
				t.Fatal("startConn failed")
			}
			cli := wrapIn(t, cPipe)

			t0 := time.Now()
			cli.send(t, "BODY <qz@example.test>")
			line := cli.readLine(t)
			firstByteDelay = time.Since(t0)
			if !strings.HasPrefix(line, "222 ") {
				t.Fatalf("got %q, want 222", line)
			}
			_ = cli.readMultiline(t)
			cli.send(t, "QUIT")
			_ = cli.readLine(t)
		})
		return firstByteDelay
	}

	// Inside 2 s +/- 120 ms (at 1.95 s and at 2.05 s): held until strictly past 2.12 s.
	if dt := runCase(t, 120, 1950*time.Millisecond); dt <= 2120*time.Millisecond {
		t.Fatalf("at 1.95s with quiet_zone_ms=120: first byte at %v, want > 2.12s", dt)
	}
	if dt := runCase(t, 120, 2050*time.Millisecond); dt <= 2120*time.Millisecond {
		t.Fatalf("at 2.05s with quiet_zone_ms=120: first byte at %v, want > 2.12s", dt)
	}
	// Outside quiet zone (1.80 s and 2.20 s): not held.
	if dt := runCase(t, 120, 1800*time.Millisecond); dt != 1800*time.Millisecond {
		t.Fatalf("at 1.80s: first byte at %v, want 1.80s", dt)
	}
	if dt := runCase(t, 120, 2200*time.Millisecond); dt != 2200*time.Millisecond {
		t.Fatalf("at 2.20s: first byte at %v, want 2.20s", dt)
	}
	// Negative control: with quiet_zone_ms=0, 1.95 s is delivered immediately without holding.
	if dt := runCase(t, 0, 1950*time.Millisecond); dt != 1950*time.Millisecond {
		t.Fatalf("with quiet_zone_ms=0: first byte at %v, want 1.95s", dt)
	}

	// Pipelined request #2 read at t=0, answered fast upstream, but held behind #1 until 1.95 s:
	// its quiet zone is still counted from when its line was read (t=0), so it holds past 2.12 s.
	synctest.Test(t, func(t *testing.T) {
		b1 := testBody("pipe-1")
		b2 := testBody("pipe-2")
		up := newFakeUpstream(func(_ context.Context, r nntp.Request, p *nntp.Pending) {
			go func() {
				if r.MsgID == "pipe-1@example.test" {
					time.Sleep(1850 * time.Millisecond)
					p.Resolve(nntp.Answer{Code: 222, MsgID: r.MsgID, Body: b1})
				} else {
					time.Sleep(100 * time.Millisecond)
					p.Resolve(nntp.Answer{Code: 222, MsgID: r.MsgID, Body: b2})
				}
			}()
		})
		srv := New(up, nil)
		defer srv.Close()
		set := settings.Default()
		set.SilentProvider = 5.0
		set.QuietZoneMS = 120
		srv.Configure(set, testLogins)
		ds := newDoorState(srv, Door{Name: "altmount", Side: nntp.AltMountSide, Guards: true})

		sPipe, cPipe := net.Pipe()
		defer cPipe.Close()
		if !srv.startConn(sPipe, ds) {
			t.Fatal("startConn failed")
		}
		cli := wrapIn(t, cPipe)

		t0 := time.Now()
		cli.sendRaw(t, "BODY <pipe-1@example.test>\r\nBODY <pipe-2@example.test>\r\n")
		// Read #1 status at 1.85 s, then pause 100 ms before reading #1's body so #2 reaches writeLoop at 1.95 s.
		if st := cli.readLine(t); st != "222 0 <pipe-1@example.test>\r\n" {
			t.Fatalf("pipe-1 status = %q", st)
		}
		time.Sleep(100 * time.Millisecond)
		_ = cli.readMultiline(t)

		// Now #2 is ready to emit at 1.95 s from its readAt (t=0) -> must be held strictly past 2.12 s.
		if st := cli.readLine(t); st != "222 0 <pipe-2@example.test>\r\n" {
			t.Fatalf("pipe-2 status = %q", st)
		}
		dt2 := time.Since(t0)
		if dt2 <= 2120*time.Millisecond {
			t.Fatalf("pipelined #2 emitted at %v, want > 2.12s (counted from when line was read)", dt2)
		}
		_ = cli.readMultiline(t)
		cli.send(t, "QUIT")
		_ = cli.readLine(t)
	})

	// Copy refused while its answer is held: the 430 waits for the end of the zone too.
	synctest.Test(t, func(t *testing.T) {
		reg := copies.NewRegistry()
		reg.Register(copies.Copy{ID: "c1", Pieces: []string{"qz-ref@example.test"}})
		up := newFakeUpstream(func(_ context.Context, r nntp.Request, p *nntp.Pending) {
			go func() {
				time.Sleep(1950 * time.Millisecond)
				p.Resolve(nntp.Answer{Code: 222, MsgID: r.MsgID, Body: testBody("qz-ref")})
			}()
		})
		srv := New(up, nil)
		defer srv.Close()
		set := settings.Default()
		set.SilentProvider = 5.0
		set.QuietZoneMS = 120
		srv.Configure(set, testLogins)
		ds := newDoorState(srv, Door{Name: "altmount", Side: nntp.AltMountSide, Guards: true, Copies: reg})

		sPipe, cPipe := net.Pipe()
		defer cPipe.Close()
		if !srv.startConn(sPipe, ds) {
			t.Fatal("startConn failed")
		}
		cli := wrapIn(t, cPipe)

		t0 := time.Now()
		cli.send(t, "BODY <qz-ref@example.test>")
		go func() {
			time.Sleep(1980 * time.Millisecond)
			reg.Set("c1", func(s *copies.State) { s.Refused = true })
		}()
		line := cli.readLine(t)
		dt := time.Since(t0)
		if !strings.HasPrefix(line, "430 ") {
			t.Fatalf("refused during quiet zone got %q, want 430", line)
		}
		if dt <= 2120*time.Millisecond {
			t.Fatalf("430 went out at %v, inside the quiet zone", dt)
		}
		cli.send(t, "QUIT")
		_ = cli.readLine(t)
	})
}

// --- Rule 5: Coalescing, disconnect rules, and 30 s late-kept cache (cap 64, oldest first) ---

func TestRule5CoalescingConcurrentAndAfter436(t *testing.T) {
	body := testBody("coal")
	up := newFakeUpstream(nil)
	srv, addr := openTestServer(t, up, Door{Name: "altmount", Listen: "127.0.0.1:0", Side: nntp.AltMountSide, Guards: true})
	configureDefault(srv)

	// Part 1 (loopback): two concurrent asks for the same piece -> single upstream Submit.
	c1 := dialIn(t, addr)
	c2 := dialIn(t, addr)

	c1.send(t, "BODY <shared@example.test>")
	call := up.waitCall(t)

	// Send shared BODY followed by a sentinel STAT on c2; once upstream sees the sentinel,
	// c2's BODY has already executed acquireInflight and attached to the inflight request.
	c2.sendRaw(t, "BODY <shared@example.test>\r\nSTAT <sentinel@example.test>\r\n")
	sentCall := up.waitCall(t)
	if sentCall.req.MsgID != "sentinel@example.test" {
		t.Fatalf("expected sentinel STAT (proving BODY coalesced), got %+v", sentCall.req)
	}

	sentCall.pending.Resolve(nntp.Answer{Code: 223, MsgID: "sentinel@example.test"})
	call.pending.Resolve(nntp.Answer{Code: 222, MsgID: "shared@example.test", Body: body})

	for idx, c := range []*nntpClient{c1, c2} {
		st := c.readLine(t)
		if !strings.HasPrefix(st, "222 ") {
			t.Fatalf("client %d status = %q, want 222", idx+1, st)
		}
		if !bytes.Equal(c.readMultiline(t), body) {
			t.Fatalf("client %d body mismatch", idx+1)
		}
	}
	if st := c2.readLine(t); st != "223 0 <sentinel@example.test>\r\n" {
		t.Fatalf("sentinel STAT = %q", st)
	}
	if got := up.countFor(nntp.BODY, "shared@example.test"); got != 1 {
		t.Fatalf("expected 1 upstream BODY for concurrent asks, got %d", got)
	}

	// Part 2 (synctest): after 436 timeout, retry coalesces onto the still-running upstream
	// request for both 222 (present) and 430 (missing), issuing only one upstream ask each.
	synctest.Test(t, func(t *testing.T) {
		up2 := newFakeUpstream(func(_ context.Context, r nntp.Request, p *nntp.Pending) {
			go func() {
				time.Sleep(1500 * time.Millisecond)
				if r.MsgID == "late-miss@example.test" {
					p.Resolve(nntp.Answer{Code: 430, MsgID: r.MsgID})
				} else {
					p.Resolve(nntp.Answer{Code: 222, MsgID: r.MsgID, Body: testBody(r.MsgID)})
				}
			}()
		})
		srv2 := New(up2, nil)
		defer srv2.Close()
		set := settings.Default()
		set.SilentProvider = 1.0
		set.QuietZoneMS = 0
		srv2.Configure(set, testLogins)
		ds := newDoorState(srv2, Door{Name: "altmount", Side: nntp.AltMountSide, Guards: true})

		s1, p1 := net.Pipe()
		s2, p2 := net.Pipe()
		defer p1.Close()
		defer p2.Close()
		srv2.startConn(s1, ds)
		srv2.startConn(s2, ds)
		cli1 := wrapIn(t, p1)
		cli2 := wrapIn(t, p2)

		// Present piece: attempt 1 times out with 436 at 1.0 s; retry on cli2 coalesces and gets 222 at 1.5 s.
		cli1.send(t, "BODY <late-ok@example.test>")
		if st := cli1.readLine(t); !strings.HasPrefix(st, "436 ") {
			t.Fatalf("attempt 1 got %q, want 436", st)
		}
		cli2.send(t, "BODY <late-ok@example.test>")
		if st := cli2.readLine(t); !strings.HasPrefix(st, "222 ") {
			t.Fatalf("attempt 2 got %q, want 222", st)
		}
		if !bytes.Equal(cli2.readMultiline(t), testBody("late-ok@example.test")) {
			t.Fatal("late coalesced body mismatch")
		}
		if got := up2.countFor(nntp.BODY, "late-ok@example.test"); got != 1 {
			t.Fatalf("expected 1 upstream BODY across 436 retry, got %d", got)
		}

		// Missing piece: attempt 1 times out with 436 at 1.0 s; retry gets 430 with 1 upstream ask.
		cli1.send(t, "BODY <late-miss@example.test>")
		if st := cli1.readLine(t); !strings.HasPrefix(st, "436 ") {
			t.Fatalf("missing attempt 1 got %q, want 436", st)
		}
		cli2.send(t, "BODY <late-miss@example.test>")
		if st := cli2.readLine(t); !strings.HasPrefix(st, "430 ") {
			t.Fatalf("missing attempt 2 got %q, want 430", st)
		}
		if got := up2.countFor(nntp.BODY, "late-miss@example.test"); got != 1 {
			t.Fatalf("expected 1 upstream BODY across 436 retry for 430, got %d", got)
		}

		cli1.send(t, "QUIT")
		_ = cli1.readLine(t)
		cli2.send(t, "QUIT")
		_ = cli2.readLine(t)
	})
}

func TestRule5DisconnectCancelsOrKeepsBodyAnd30sTTL(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		up := newFakeUpstream(func(ctx context.Context, _ nntp.Request, p *nntp.Pending) {
			go func() {
				<-ctx.Done()
				p.Resolve(nntp.Answer{Reason: "cancelled"})
			}()
		})
		srv := New(up, nil)
		defer srv.Close()
		configureDefault(srv)
		ds := newDoorState(srv, Door{Name: "altmount", Side: nntp.AltMountSide, Guards: true})

		connect := func() (*nntpClient, net.Conn) {
			sp, cp := net.Pipe()
			if !srv.startConn(sp, ds) {
				t.Fatal("startConn failed")
			}
			return wrapIn(t, cp), cp
		}

		// 1. STAT dropped with no other waiter -> upstream cancelled immediately.
		c1, p1 := connect()
		c1.send(t, "STAT <drop-stat@example.test>")
		statCall := up.waitCall(t)
		statCall.pending.MarkSent(1)
		_ = p1.Close()
		synctest.Wait()
		if statCall.ctx.Err() == nil {
			t.Fatal("dropped STAT with no other waiter must cancel upstream")
		}

		// 2. Queued BODY (not yet sent) dropped with no other waiter -> upstream cancelled.
		c2, p2 := connect()
		c2.send(t, "BODY <drop-queued@example.test>")
		qCall := up.waitCall(t)
		_ = p2.Close()
		synctest.Wait()
		if qCall.ctx.Err() == nil {
			t.Fatal("dropped queued BODY not yet sent must cancel upstream")
		}

		// 3. Shared STAT: one client drops while another still waits -> NOT cancelled.
		c3a, p3a := connect()
		c3b, p3b := connect()
		defer p3b.Close()
		c3a.send(t, "STAT <shared-drop@example.test>")
		sharedCall := up.waitCall(t)
		c3b.send(t, "STAT <shared-drop@example.test>")
		synctest.Wait()
		_ = p3a.Close()
		synctest.Wait()
		if sharedCall.ctx.Err() != nil {
			t.Fatal("upstream must not be cancelled while another waiter still waits")
		}
		sharedCall.pending.Resolve(nntp.Answer{Code: 223, MsgID: "shared-drop@example.test"})
		if got := c3b.readLine(t); !strings.HasPrefix(got, "223 ") {
			t.Fatalf("surviving waiter got %q, want 223", got)
		}

		// 4. BODY already coming (MarkSent) dropped -> NOT cancelled; finished and kept 30 s.
		bodyA := testBody("kept-hit")
		c4, p4 := connect()
		c4.send(t, "BODY <coming-hit@example.test>")
		hitCall := up.waitCall(t)
		hitCall.pending.MarkSent(2)
		_ = p4.Close()
		synctest.Wait()
		if hitCall.ctx.Err() != nil {
			t.Fatal("BODY already coming must NOT be cancelled when AltMount drops")
		}
		hitCall.pending.Resolve(nntp.Answer{Code: 222, MsgID: "coming-hit@example.test", Body: bodyA})
		synctest.Wait()

		// Within 30 s (at 29 s): retry gets kept body without a second upstream request.
		time.Sleep(29 * time.Second)
		c5, p5 := connect()
		defer p5.Close()
		c5.send(t, "BODY <coming-hit@example.test>")
		if st := c5.readLine(t); !strings.HasPrefix(st, "222 ") {
			t.Fatalf("kept hit status = %q, want 222", st)
		}
		if !bytes.Equal(c5.readMultiline(t), bodyA) {
			t.Fatal("kept hit body mismatch")
		}
		if up.countFor(nntp.BODY, "coming-hit@example.test") != 1 {
			t.Fatalf("expected 1 upstream ask for kept hit, got %d", up.countFor(nntp.BODY, "coming-hit@example.test"))
		}

		// 5. After 30 s (at 31 s): kept body expires and asks upstream again.
		bodyB := testBody("kept-expire")
		c6, p6 := connect()
		c6.send(t, "BODY <coming-exp@example.test>")
		expCall := up.waitCall(t)
		expCall.pending.MarkSent(3)
		_ = p6.Close()
		synctest.Wait()
		expCall.pending.Resolve(nntp.Answer{Code: 222, MsgID: "coming-exp@example.test", Body: bodyB})
		synctest.Wait()

		time.Sleep(31 * time.Second)
		c5.send(t, "BODY <coming-exp@example.test>")
		expCall2 := up.waitCall(t)
		expCall2.pending.Resolve(nntp.Answer{Code: 222, MsgID: "coming-exp@example.test", Body: bodyB})
		if st := c5.readLine(t); !strings.HasPrefix(st, "222 ") {
			t.Fatalf("expired retry status = %q, want 222", st)
		}
		_ = c5.readMultiline(t)
		if up.countFor(nntp.BODY, "coming-exp@example.test") != 2 {
			t.Fatalf("expected 2 upstream asks after 30s expiry, got %d", up.countFor(nntp.BODY, "coming-exp@example.test"))
		}
	})
}

func TestRule5LateKeptBoundedTo64OldestFirst(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		up := newFakeUpstream(nil)
		srv := New(up, nil)
		defer srv.Close()
		configureDefault(srv)
		ds := newDoorState(srv, Door{Name: "altmount", Side: nntp.AltMountSide, Guards: true})

		connect := func() (*nntpClient, net.Conn) {
			sp, cp := net.Pipe()
			if !srv.startConn(sp, ds) {
				t.Fatal("startConn failed")
			}
			return wrapIn(t, cp), cp
		}

		// Produce 65 late-kept bodies in strict order 0..64.
		for i := range 65 {
			msgid := fmt.Sprintf("kept-%02d@example.test", i)
			c, p := connect()
			c.send(t, fmt.Sprintf("BODY <%s>", msgid))
			call := up.waitCall(t)
			call.pending.MarkSent(1)
			_ = p.Close()
			synctest.Wait()
			call.pending.Resolve(nntp.Answer{Code: 222, MsgID: msgid, Body: testBody(msgid)})
			synctest.Wait()
		}

		probe, probeConn := connect()
		defer probeConn.Close()

		// Body 64 (newest) and body 1 (oldest survivor) must hit the 64-body cache (upstream count stays 1).
		for _, idx := range []int{64, 1} {
			msgid := fmt.Sprintf("kept-%02d@example.test", idx)
			probe.send(t, fmt.Sprintf("BODY <%s>", msgid))
			if st := probe.readLine(t); !strings.HasPrefix(st, "222 ") {
				t.Fatalf("kept-%02d status = %q, want 222", idx, st)
			}
			if !bytes.Equal(probe.readMultiline(t), testBody(msgid)) {
				t.Fatalf("kept-%02d body mismatch", idx)
			}
			if got := up.countFor(nntp.BODY, msgid); got != 1 {
				t.Fatalf("kept-%02d should be served from 64-body cache, upstream asks = %d", idx, got)
			}
		}

		// #0 (oldest) was evicted -> triggers a 2nd upstream Submit.
		msgid0 := "kept-00@example.test"
		probe.send(t, fmt.Sprintf("BODY <%s>", msgid0))
		call0 := up.waitCall(t)
		if call0.req.MsgID != msgid0 {
			t.Fatalf("expected evicted oldest %s upstream, got %s", msgid0, call0.req.MsgID)
		}
		call0.pending.Resolve(nntp.Answer{Code: 222, MsgID: msgid0, Body: testBody(msgid0)})
		if st := probe.readLine(t); !strings.HasPrefix(st, "222 ") {
			t.Fatalf("evicted oldest status = %q, want 222", st)
		}
		_ = probe.readMultiline(t)
		if got := up.countFor(nntp.BODY, msgid0); got != 2 {
			t.Fatalf("evicted oldest should hit upstream twice, got %d", got)
		}
		probe.send(t, "QUIT")
		_ = probe.readLine(t)
	})
}

// --- Rule 6: Verified copy instant 223 for STAT, never for extras or known-missing ---

func TestRule6VerifiedStatInstantYesTruthForExtrasAndMissing(t *testing.T) {
	reg := copies.NewRegistry()
	reg.Register(copies.Copy{
		ID:     "film-1",
		Pieces: []string{"own-ok@example.test", "own-miss@example.test"},
		Extras: []string{"extra-miss@example.test", "extra-ok@example.test"},
	})

	up := newFakeUpstream(func(_ context.Context, r nntp.Request, p *nntp.Pending) {
		switch r.MsgID {
		case "extra-miss@example.test":
			p.Resolve(nntp.Answer{Code: 430, MsgID: r.MsgID})
		default:
			p.Resolve(nntp.Answer{Code: 223, MsgID: r.MsgID})
		}
	})

	srv, addr := openTestServer(t, up, Door{
		Name: "altmount", Listen: "127.0.0.1:0", Side: nntp.AltMountSide, Guards: true, Copies: reg,
	})
	configureDefault(srv)
	c := dialIn(t, addr)

	// Before Verified: own piece hits upstream.
	c.send(t, "STAT <own-ok@example.test>")
	if st := c.readLine(t); !strings.HasPrefix(st, "223 ") {
		t.Fatalf("unverified STAT = %q", st)
	}
	if up.countFor(nntp.STAT, "own-ok@example.test") != 1 {
		t.Fatalf("unverified STAT should hit upstream")
	}

	// Mark copy verified and mark own-miss missing.
	reg.Set("film-1", func(s *copies.State) { s.Verified = true })
	reg.MarkMissing("own-miss@example.test")

	// Verified own piece: instant 223, no additional upstream ask.
	c.send(t, "STAT <own-ok@example.test>")
	if st := c.readLine(t); st != "223 0 <own-ok@example.test>\r\n" {
		t.Fatalf("verified STAT = %q", st)
	}
	if up.countFor(nntp.STAT, "own-ok@example.test") != 1 {
		t.Fatalf("verified STAT must not ask upstream, count=%d", up.countFor(nntp.STAT, "own-ok@example.test"))
	}

	// Known-missing piece on verified copy: gets 430, NEVER 223.
	c.send(t, "STAT <own-miss@example.test>")
	if st := c.readLine(t); !strings.HasPrefix(st, "430 ") {
		t.Fatalf("known-missing STAT on verified copy = %q, want 430", st)
	}
	if up.countFor(nntp.STAT, "own-miss@example.test") != 0 {
		t.Fatal("known-missing piece should answer 430 from memory")
	}

	// Extras on verified copy: never blindly answered 223; go upstream for truth.
	c.send(t, "STAT <extra-miss@example.test>")
	if st := c.readLine(t); !strings.HasPrefix(st, "430 ") {
		t.Fatalf("missing extra STAT = %q, want 430", st)
	}
	if up.countFor(nntp.STAT, "extra-miss@example.test") != 1 {
		t.Fatal("missing extra must ask upstream")
	}
	c.send(t, "STAT <extra-ok@example.test>")
	if st := c.readLine(t); !strings.HasPrefix(st, "223 ") {
		t.Fatalf("present extra STAT = %q, want 223", st)
	}
	if up.countFor(nntp.STAT, "extra-ok@example.test") != 1 {
		t.Fatal("present extra must ask upstream")
	}
}

// --- Rule 7: Held first pieces ---

func TestRule7HeldFirstPiece(t *testing.T) {
	held := testBody("first-piece")
	reg := copies.NewRegistry()
	reg.Register(copies.Copy{ID: "film-1", Pieces: []string{"first@example.test"}})
	reg.Hold("first@example.test", held)

	up := newFakeUpstream(func(_ context.Context, r nntp.Request, p *nntp.Pending) {
		p.Resolve(nntp.Answer{Code: 222, MsgID: r.MsgID, Body: testBody("from-upstream")})
	})

	srv, addr := openTestServer(t, up, Door{
		Name: "altmount", Listen: "127.0.0.1:0", Side: nntp.AltMountSide, Guards: true, Copies: reg,
	})
	configureDefault(srv)
	c := dialIn(t, addr)

	c.send(t, "BODY <first@example.test>")
	if st := c.readLine(t); st != "222 0 <first@example.test>\r\n" {
		t.Fatalf("held BODY status = %q", st)
	}
	if got := c.readMultiline(t); !bytes.Equal(got, held) {
		t.Fatalf("held BODY bytes mismatch")
	}
	if up.count() != 0 {
		t.Fatalf("held first piece must not hit upstream, count=%d", up.count())
	}

	// Refusal overrides held first piece.
	reg.Set("film-1", func(s *copies.State) { s.Refused = true })
	c.send(t, "BODY <first@example.test>")
	if st := c.readLine(t); !strings.HasPrefix(st, "430 ") {
		t.Fatalf("refused held piece = %q, want 430", st)
	}
}

// --- Rule 8: Priority Playback when copy plays, else Prepare; multi-backend isolation ---

func TestRule8PriorityPlaybackVsPrepareAndMultiBackendIsolation(t *testing.T) {
	regA := copies.NewRegistry()
	regA.Register(copies.Copy{ID: "playing-copy", Pieces: []string{"play@example.test"}})
	regA.Register(copies.Copy{ID: "idle-copy", Pieces: []string{"idle@example.test"}})
	regA.Set("playing-copy", func(s *copies.State) { s.Playing = true })

	regB := copies.NewRegistry()
	regB.Register(copies.Copy{ID: "other-backend-copy", Pieces: []string{"play@example.test"}})

	up := newFakeUpstream(func(_ context.Context, r nntp.Request, p *nntp.Pending) {
		p.Resolve(nntp.Answer{Code: 223, MsgID: r.MsgID})
	})

	srv := New(up, nil)
	defer srv.Close()
	addrA, err := srv.Open(Door{Name: "altmount-a", Listen: "127.0.0.1:0", Side: nntp.AltMountSide, Guards: true, Copies: regA})
	if err != nil {
		t.Fatalf("open A: %v", err)
	}
	addrB, err := srv.Open(Door{Name: "altmount-b", Listen: "127.0.0.1:0", Side: nntp.AltMountSide, Guards: true, Copies: regB})
	if err != nil {
		t.Fatalf("open B: %v", err)
	}
	configureDefault(srv)

	cA := dialIn(t, addrA)
	cB := dialIn(t, addrB)

	cases := []struct {
		client *nntpClient
		msgid  string
		want   nntp.Priority
	}{
		{cA, "play@example.test", nntp.Playback},
		{cA, "idle@example.test", nntp.Prepare},
		{cA, "unknown@example.test", nntp.Prepare},
		// Same msgid on backend B where it is NOT playing must be Prepare (backend isolation).
		{cB, "play@example.test", nntp.Prepare},
	}

	for _, tc := range cases {
		tc.client.send(t, fmt.Sprintf("STAT <%s>", tc.msgid))
		if st := tc.client.readLine(t); !strings.HasPrefix(st, "223 ") {
			t.Fatalf("STAT %s = %q", tc.msgid, st)
		}
		call := up.waitCall(t)
		if call.req.Priority != tc.want {
			t.Fatalf("msgid %s priority = %v, want %v", tc.msgid, call.req.Priority, tc.want)
		}
		if call.req.Side != nntp.AltMountSide {
			t.Fatalf("side = %v, want AltMountSide", call.req.Side)
		}
	}
}

// --- Rule 9: Pipelining in order while requests behind the first are already upstream ---

func TestRule9PipeliningInOrderConcurrentUpstream(t *testing.T) {
	up := newFakeUpstream(nil)
	srv, addr := openTestServer(t, up, Door{Name: "altmount", Listen: "127.0.0.1:0", Side: nntp.AltMountSide, Guards: true})
	configureDefault(srv)

	c := dialIn(t, addr)
	c.sendRaw(t, "BODY <p1@example.test>\r\nBODY <p2@example.test>\r\nSTAT <p3@example.test>\r\n")

	// All three must reach upstream BEFORE the first is answered.
	c1 := up.waitCall(t)
	c2 := up.waitCall(t)
	c3 := up.waitCall(t)
	if c1.req.MsgID != "p1@example.test" || c2.req.MsgID != "p2@example.test" || c3.req.MsgID != "p3@example.test" {
		t.Fatalf("unexpected upstream order: %s, %s, %s", c1.req.MsgID, c2.req.MsgID, c3.req.MsgID)
	}

	// Resolve in reverse order: #3, #2, #1.
	b1 := testBody("one")
	b2 := testBody("two")
	c3.pending.Resolve(nntp.Answer{Code: 223, MsgID: "p3@example.test"})
	c2.pending.Resolve(nntp.Answer{Code: 222, MsgID: "p2@example.test", Body: b2})
	c1.pending.Resolve(nntp.Answer{Code: 222, MsgID: "p1@example.test", Body: b1})

	// Client must receive answers strictly in the order asked: #1, #2, #3.
	if st := c.readLine(t); st != "222 0 <p1@example.test>\r\n" {
		t.Fatalf("first answer = %q, want p1", st)
	}
	if !bytes.Equal(c.readMultiline(t), b1) {
		t.Fatal("p1 body mismatch")
	}
	if st := c.readLine(t); st != "222 0 <p2@example.test>\r\n" {
		t.Fatalf("second answer = %q, want p2", st)
	}
	if !bytes.Equal(c.readMultiline(t), b2) {
		t.Fatal("p2 body mismatch")
	}
	if st := c.readLine(t); st != "223 0 <p3@example.test>\r\n" {
		t.Fatalf("third answer = %q, want p3", st)
	}
}

// --- Rule 10: All NNTP commands ---

func TestRule10AllNNTPCommands(t *testing.T) {
	headBody := []byte("Subject: test\r\n.\r\n")
	bodyBytes := testBody("cmd-body")
	articleBytes := append([]byte("Subject: test\r\n\r\n"), bodyBytes...)

	up := newFakeUpstream(func(_ context.Context, r nntp.Request, p *nntp.Pending) {
		switch r.Verb {
		case nntp.STAT:
			p.Resolve(nntp.Answer{Code: 223, MsgID: r.MsgID})
		case nntp.HEAD:
			p.Resolve(nntp.Answer{Code: 221, MsgID: r.MsgID, Body: headBody})
		case nntp.BODY:
			p.Resolve(nntp.Answer{Code: 222, MsgID: r.MsgID, Body: bodyBytes})
		case nntp.ARTICLE:
			p.Resolve(nntp.Answer{Code: 220, MsgID: r.MsgID, Body: articleBytes})
		}
	})

	srv, addr := openTestServer(t, up, Door{Name: "altmount", Listen: "127.0.0.1:0", Side: nntp.AltMountSide, Guards: true})
	configureDefault(srv)

	c := dialNNTP(t, addr)
	if !strings.HasPrefix(c.greeting, "200 ") {
		t.Fatalf("greeting = %q, want 200", c.greeting)
	}

	if got := c.login(t, "alt-user", "alt-pass"); !strings.HasPrefix(got, "281 ") {
		t.Fatalf("AUTHINFO = %q, want 281", got)
	}

	c.send(t, "CAPABILITIES")
	if st := c.readLine(t); !strings.HasPrefix(st, "101 ") {
		t.Fatalf("CAPABILITIES status = %q, want 101", st)
	}
	caps := string(c.readMultiline(t))
	if !strings.Contains(caps, "READER") || !strings.Contains(caps, "AUTHINFO USER") {
		t.Fatalf("unexpected CAPABILITIES body: %q", caps)
	}

	c.send(t, "MODE READER")
	if st := c.readLine(t); !strings.HasPrefix(st, "200 ") {
		t.Fatalf("MODE READER = %q, want 200", st)
	}

	c.send(t, "DATE")
	if st := c.readLine(t); !strings.HasPrefix(st, "111 ") || len(strings.TrimSpace(st)) != 18 {
		t.Fatalf("DATE = %q, want 111 YYYYMMDDHHMMSS", st)
	}

	c.send(t, "GROUP alt.binaries.example")
	if st := c.readLine(t); st != "211 0 0 0 alt.binaries.example\r\n" {
		t.Fatalf("GROUP = %q", st)
	}

	c.send(t, "STAT <a1@example.test>")
	if st := c.readLine(t); st != "223 0 <a1@example.test>\r\n" {
		t.Fatalf("STAT = %q", st)
	}

	c.send(t, "HEAD <a1@example.test>")
	if st := c.readLine(t); st != "221 0 <a1@example.test>\r\n" {
		t.Fatalf("HEAD = %q", st)
	}
	if !bytes.Equal(c.readMultiline(t), headBody) {
		t.Fatal("HEAD body mismatch")
	}

	c.send(t, "BODY <a1@example.test>")
	if st := c.readLine(t); st != "222 0 <a1@example.test>\r\n" {
		t.Fatalf("BODY = %q", st)
	}
	if !bytes.Equal(c.readMultiline(t), bodyBytes) {
		t.Fatal("BODY mismatch")
	}

	c.send(t, "ARTICLE <a1@example.test>")
	if st := c.readLine(t); st != "220 0 <a1@example.test>\r\n" {
		t.Fatalf("ARTICLE = %q", st)
	}
	if !bytes.Equal(c.readMultiline(t), articleBytes) {
		t.Fatal("ARTICLE mismatch")
	}

	c.send(t, "NOOP")
	if st := c.readLine(t); !strings.HasPrefix(st, "500 ") {
		t.Fatalf("unknown cmd = %q, want 500", st)
	}

	c.send(t, "QUIT")
	if st := c.readLine(t); !strings.HasPrefix(st, "205 ") {
		t.Fatalf("QUIT = %q, want 205", st)
	}
	// Connection closes cleanly after QUIT.
	if _, err := c.r.ReadByte(); err != io.EOF {
		t.Fatalf("expected EOF after QUIT, got %v", err)
	}
}

// --- Plain kaiju door (Guards: false) ---

func TestKaijuDoorPlainPassThrough(t *testing.T) {
	// Whatever Copies knows, the kaiju door answers nothing from memory but a first piece, which none of these is.
	reg := copies.NewRegistry()
	reg.Register(copies.Copy{ID: "c1", Pieces: []string{"p1@example.test", "p2@example.test"}})
	reg.Set("c1", func(s *copies.State) { s.Verified = true; s.Refused = true; s.Playing = true })
	reg.Hold("p1@example.test", testBody("held-ignored"))
	reg.MarkMissing("p2@example.test")

	liveBody := testBody("live-from-provider")
	up := newFakeUpstream(func(ctx context.Context, r nntp.Request, p *nntp.Pending) {
		switch r.MsgID {
		case "p1@example.test":
			p.Resolve(nntp.Answer{Code: 222, MsgID: r.MsgID, Body: liveBody})
		case "p2@example.test":
			p.Resolve(nntp.Answer{Code: 223, MsgID: r.MsgID})
		case "real-430@example.test":
			p.Resolve(nntp.Answer{Code: 430, MsgID: r.MsgID})
		case "drop-me@example.test":
			go func() {
				<-ctx.Done()
				p.Resolve(nntp.Answer{Reason: "cancelled"})
			}()
		}
	})

	srv, addr := openTestServer(t, up, Door{
		Name: "kaiju", Listen: "127.0.0.1:0", Side: nntp.KaijuSide, Guards: false, Copies: reg,
	})
	configureDefault(srv)

	c := dialNNTP(t, addr)
	if got := c.login(t, "kj-user", "kj-pass"); !strings.HasPrefix(got, "281 ") {
		t.Fatalf("kaiju login = %q, want 281", got)
	}

	// BODY ignores Refused and Held; hits upstream at nntp.Check priority and KaijuSide.
	c.send(t, "BODY <p1@example.test>")
	if st := c.readLine(t); st != "222 0 <p1@example.test>\r\n" {
		t.Fatalf("kaiju BODY = %q, want 222", st)
	}
	if !bytes.Equal(c.readMultiline(t), liveBody) {
		t.Fatal("kaiju BODY must return provider bytes, not held")
	}
	call1 := up.waitCall(t)
	if call1.req.Priority != nntp.Check || call1.req.Side != nntp.KaijuSide {
		t.Fatalf("kaiju BODY req = %+v, want Check/KaijuSide", call1.req)
	}

	// STAT ignores Refused, Missing, and Verified; hits upstream.
	c.send(t, "STAT <p2@example.test>")
	if st := c.readLine(t); st != "223 0 <p2@example.test>\r\n" {
		t.Fatalf("kaiju STAT = %q, want 223", st)
	}
	call2 := up.waitCall(t)
	if call2.req.Priority != nntp.Check || call2.req.Side != nntp.KaijuSide {
		t.Fatalf("kaiju STAT req = %+v, want Check/KaijuSide", call2.req)
	}

	// Provider 430 passes through as 430.
	c.send(t, "STAT <real-430@example.test>")
	if st := c.readLine(t); !strings.HasPrefix(st, "430 ") {
		t.Fatalf("kaiju 430 = %q, want 430", st)
	}
	_ = up.waitCall(t)

	// Dropping client connection cancels upstream request immediately (even for BODY with MarkSent).
	cDrop := dialNNTP(t, addr)
	cDrop.login(t, "kj-user", "kj-pass")
	cDrop.send(t, "BODY <drop-me@example.test>")
	dropCall := up.waitCall(t)
	dropCall.pending.MarkSent(9)
	_ = cDrop.conn.Close()
	select {
	case <-dropCall.ctx.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("kaiju door must cancel upstream when client disconnects")
	}
}
