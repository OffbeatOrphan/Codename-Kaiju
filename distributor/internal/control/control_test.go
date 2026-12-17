package control_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/control"
	"kaiju/distributor/internal/copies"
	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/settings"
)

type fakePool struct {
	mu          sync.Mutex
	status      nntp.PoolStatus
	configCalls int
	lastProv    nntp.Provider
	lastPlan    int
	lastSet     settings.Settings
	loginFn     func(context.Context, nntp.Provider) (int, error)
}

func (f *fakePool) Submit(ctx context.Context, r nntp.Request) *nntp.Pending {
	p := nntp.NewPending()
	p.Resolve(nntp.Answer{Reason: "closed"})
	return p
}

func (f *fakePool) Status() nntp.PoolStatus {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.status
}

func (f *fakePool) Configure(pr nntp.Provider, plan int, s settings.Settings) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.configCalls++
	f.lastProv = pr
	f.lastPlan = plan
	f.lastSet = s
}

func (f *fakePool) LoginTest(ctx context.Context, pr nntp.Provider) (int, error) {
	f.mu.Lock()
	fn := f.loginFn
	f.mu.Unlock()
	if fn != nil {
		return fn(ctx, pr)
	}
	return 281, nil
}

type fakeServer struct {
	mu          sync.Mutex
	configCalls int
	lastSet     settings.Settings
	lastLogins  map[string]api.Login
}

func (f *fakeServer) Configure(set settings.Settings, logins map[string]api.Login) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.configCalls++
	f.lastSet = set
	f.lastLogins = logins
}

type fakeGate struct {
	mu          sync.Mutex
	configCalls int
	lastSet     settings.Settings
	checkFn     func(ctx context.Context, reg *copies.Registry, id string, emit func(api.Event))
	aheadFn     func(ctx context.Context, reg *copies.Registry, id string, notice func(api.Notice))
}

func (f *fakeGate) Configure(set settings.Settings) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.configCalls++
	f.lastSet = set
}

func (f *fakeGate) Check(ctx context.Context, reg *copies.Registry, id string, emit func(api.Event)) {
	f.mu.Lock()
	fn := f.checkFn
	f.mu.Unlock()
	if fn != nil {
		fn(ctx, reg, id, emit)
	}
}

func (f *fakeGate) Ahead(ctx context.Context, reg *copies.Registry, id string, notice func(api.Notice)) {
	f.mu.Lock()
	fn := f.aheadFn
	f.mu.Unlock()
	if fn != nil {
		fn(ctx, reg, id, notice)
	}
}

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type testHarness struct {
	pool   *fakePool
	server *fakeServer
	gate   *fakeGate
	regs   map[string]*copies.Registry
	logs   *syncBuffer
	h      http.Handler
	ts     *httptest.Server
}

func newHarness(t *testing.T, backends ...string) *testHarness {
	t.Helper()
	if len(backends) == 0 {
		backends = []string{"altmount"}
	}
	regs := make(map[string]*copies.Registry, len(backends))
	for _, b := range backends {
		regs[b] = copies.NewRegistry()
	}
	logBuf := &syncBuffer{}
	p := &fakePool{status: nntp.PoolStatus{Plan: 20, Open: 3, Busy: 1}}
	s := &fakeServer{}
	g := &fakeGate{}
	h := control.New(control.Deps{
		Pool:   p,
		Server: s,
		Gate:   g,
		Copies: regs,
		Log:    slog.New(slog.NewTextHandler(logBuf, nil)),
	})
	ts := httptest.NewServer(h)
	t.Cleanup(func() {
		_ = h.(io.Closer).Close()
		ts.Close()
	})
	return &testHarness{
		pool:   p,
		server: s,
		gate:   g,
		regs:   regs,
		logs:   logBuf,
		h:      h,
		ts:     ts,
	}
}

func validConfigJSON() string {
	return `{
		"provider": {
			"host": "news.secret-provider.example",
			"port": 563,
			"tls": true,
			"verify_tls": true,
			"username": "secret-user-123",
			"password": "secret-pass-456"
		},
		"plan_connections": 20,
		"settings": {
			"send_threshold": 250
		},
		"backends": {
			"altmount": {"username": "am-user", "password": "am-secret-pass"},
			"kaiju": {"username": "kj-user", "password": "kj-secret-pass"}
		}
	}`
}

func (th *testHarness) putConfig(t *testing.T, body string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodPut, th.ts.URL+"/v1/config", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	resp, err := th.ts.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

func decodeAPIError(t *testing.T, resp *http.Response) api.Error {
	t.Helper()
	defer resp.Body.Close()
	var e api.Error
	if err := json.NewDecoder(resp.Body).Decode(&e); err != nil {
		t.Fatalf("expected JSON api.Error, decode failed: %v", err)
	}
	if e.Error == "" {
		t.Fatal("expected non-empty error message")
	}
	return e
}

func TestHealthBeforeAndAfterConfigAndLogRedaction(t *testing.T) {
	th := newHarness(t)

	resp, err := th.ts.Client().Get(th.ts.URL + "/v1/health")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("health status = %d, want 200", resp.StatusCode)
	}
	var before api.Health
	if err := json.NewDecoder(resp.Body).Decode(&before); err != nil {
		t.Fatal(err)
	}
	if before.Configured || before.Playing || before.Copies != 0 || before.Pool.Plan != 20 || before.Pool.Open != 3 {
		t.Fatalf("unexpected health before config: %+v", before)
	}

	cfgResp := th.putConfig(t, validConfigJSON())
	var told api.Configured
	if err := json.NewDecoder(cfgResp.Body).Decode(&told); err != nil {
		t.Fatal(err)
	}
	cfgResp.Body.Close()
	if cfgResp.StatusCode != http.StatusOK || told.AltMountConnections != 8 {
		t.Fatalf("PUT /v1/config = %d %+v, want 200 and 8 of the 20 connections", cfgResp.StatusCode, told)
	}

	if th.pool.configCalls != 1 || th.server.configCalls != 1 || th.gate.configCalls != 1 {
		t.Fatalf("configure calls = (%d, %d, %d), want (1, 1, 1)", th.pool.configCalls, th.server.configCalls, th.gate.configCalls)
	}
	if th.pool.lastPlan != 20 || th.pool.lastSet.SendThreshold != 250 || th.pool.lastSet.GateThreshold != settings.Default().GateThreshold {
		t.Fatalf("pool got plan=%d set=%+v", th.pool.lastPlan, th.pool.lastSet)
	}
	if th.server.lastLogins["altmount"].Username != "am-user" || th.server.lastLogins["kaiju"].Password != "kj-secret-pass" {
		t.Fatalf("server got wrong logins")
	}

	resp2, err := th.ts.Client().Get(th.ts.URL + "/v1/health")
	if err != nil {
		t.Fatal(err)
	}
	defer resp2.Body.Close()
	var after api.Health
	if err := json.NewDecoder(resp2.Body).Decode(&after); err != nil {
		t.Fatal(err)
	}
	if !after.Configured {
		t.Fatalf("expected configured=true, got %+v", after)
	}

	logs := th.logs.String()
	for _, secret := range []string{"news.secret-provider.example", "secret-user-123", "secret-pass-456", "am-user", "am-secret-pass", "kj-user", "kj-secret-pass"} {
		if strings.Contains(logs, secret) {
			t.Fatalf("log leaked sensitive string %q: %s", secret, logs)
		}
	}
}

func TestConfigWholeOrNothingValidation(t *testing.T) {
	th := newHarness(t)

	badCases := []struct {
		name string
		body string
	}{
		{"empty", ""},
		{"malformed JSON", "{not-json"},
		{"trailing JSON", validConfigJSON() + ` {"extra":1}`},
		{"missing host", `{"provider":{"host":"","port":563},"plan_connections":10}`},
		{"port zero", `{"provider":{"host":"h","port":0},"plan_connections":10}`},
		{"port too high", `{"provider":{"host":"h","port":70000},"plan_connections":10}`},
		{"no plan", `{"provider":{"host":"h","port":563},"plan_connections":0}`},
		{"plan wrong type", `{"provider":{"host":"h","port":563},"plan_connections":"ten"}`},
		{"bad send_threshold", `{"provider":{"host":"h","port":563},"plan_connections":10,"settings":{"send_threshold":50}}`},
		{"shares over 100", `{"provider":{"host":"h","port":563},"plan_connections":10,"settings":{"kaiju_share_pct":70,"altmount_share_pct":40}}`},
		{"empty backend name", `{"provider":{"host":"h","port":563},"plan_connections":10,"backends":{"":{"username":"u","password":"p"}}}`},
	}

	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			resp := th.putConfig(t, tc.body)
			if resp.StatusCode != http.StatusBadRequest {
				resp.Body.Close()
				t.Fatalf("status = %d, want 400", resp.StatusCode)
			}
			_ = decodeAPIError(t, resp)
			if th.pool.configCalls != 0 || th.server.configCalls != 0 || th.gate.configCalls != 0 {
				t.Fatalf("invalid config partially applied: calls=(%d,%d,%d)", th.pool.configCalls, th.server.configCalls, th.gate.configCalls)
			}
		})
	}

	// Apply a valid config (with omitted settings to verify defaults apply), then send an invalid update.
	okResp := th.putConfig(t, `{"provider":{"host":"h","port":563},"plan_connections":12}`)
	okResp.Body.Close()
	if okResp.StatusCode != http.StatusOK {
		t.Fatalf("valid config without settings status = %d, want 200", okResp.StatusCode)
	}
	if th.pool.lastSet != settings.Default() {
		t.Fatalf("expected default settings, got %+v", th.pool.lastSet)
	}

	badUpdate := th.putConfig(t, `{"provider":{"host":"h","port":563},"plan_connections":12,"settings":{"quiet_zone_ms":9999}}`)
	if badUpdate.StatusCode != http.StatusBadRequest {
		badUpdate.Body.Close()
		t.Fatalf("bad update status = %d, want 400", badUpdate.StatusCode)
	}
	_ = decodeAPIError(t, badUpdate)
	if th.pool.configCalls != 1 || th.server.configCalls != 1 || th.gate.configCalls != 1 {
		t.Fatalf("failed update altered config: calls=(%d,%d,%d)", th.pool.configCalls, th.server.configCalls, th.gate.configCalls)
	}
}

func TestUnknownRouteAndMethodNotAllowedReturnJSONError(t *testing.T) {
	th := newHarness(t)

	resp, err := th.ts.Client().Get(th.ts.URL + "/v1/does-not-exist")
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusNotFound {
		resp.Body.Close()
		t.Fatalf("status = %d, want 404", resp.StatusCode)
	}
	_ = decodeAPIError(t, resp)

	resp2, err := th.ts.Client().Get(th.ts.URL + "/v1/config")
	if err != nil {
		t.Fatal(err)
	}
	if resp2.StatusCode != http.StatusMethodNotAllowed {
		resp2.Body.Close()
		t.Fatalf("status = %d, want 405", resp2.StatusCode)
	}
	if resp2.Header.Get("Allow") == "" {
		t.Fatal("expected Allow header on 405")
	}
	_ = decodeAPIError(t, resp2)
}

func TestLoginTestBeforeConfigAndErrorSanitization(t *testing.T) {
	th := newHarness(t)

	// Succeeds even before PUT /v1/config.
	body := `{"host":"news.hidden.example","port":563,"tls":true,"username":"u-secret","password":"p-secret"}`
	resp, err := th.ts.Client().Post(th.ts.URL+"/v1/login-test", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	var res api.LoginTest
	if err := json.NewDecoder(resp.Body).Decode(&res); err != nil {
		t.Fatal(err)
	}
	if !res.OK || res.Code != 281 {
		t.Fatalf("unexpected login-test result: %+v", res)
	}

	// Failure errors never leak host, username, or password.
	errCases := []struct {
		name string
		code int
		err  error
	}{
		{"dns", 0, &net.OpError{Op: "dial", Net: "tcp", Err: &net.DNSError{Err: "no such host", Name: "news.hidden.example"}}},
		{"operr", 0, &net.OpError{Op: "dial", Net: "tcp", Addr: &net.TCPAddr{IP: net.ParseIP("198.51.100.9"), Port: 563}, Err: syscall.ECONNREFUSED}},
		{"auth", 481, errors.New("481 rejected u-secret with p-secret on news.hidden.example")},
	}
	for _, tc := range errCases {
		t.Run(tc.name, func(t *testing.T) {
			th.pool.mu.Lock()
			th.pool.loginFn = func(context.Context, nntp.Provider) (int, error) {
				return tc.code, tc.err
			}
			th.pool.mu.Unlock()

			r, err := th.ts.Client().Post(th.ts.URL+"/v1/login-test", "application/json", strings.NewReader(body))
			if err != nil {
				t.Fatal(err)
			}
			defer r.Body.Close()
			if r.StatusCode != http.StatusOK {
				t.Fatalf("status = %d, want 200", r.StatusCode)
			}
			var got api.LoginTest
			if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
				t.Fatal(err)
			}
			if got.OK || got.Code != tc.code || got.Message == "" {
				t.Fatalf("unexpected result: %+v", got)
			}
			for _, leak := range []string{"news.hidden.example", "198.51.100.9", "u-secret", "p-secret"} {
				if strings.Contains(got.Message, leak) {
					t.Fatalf("login-test message leaked %q: %q", leak, got.Message)
				}
			}
		})
	}

	// Invalid provider rejected with 400.
	badResp, err := th.ts.Client().Post(th.ts.URL+"/v1/login-test", "application/json", strings.NewReader(`{"host":"","port":563}`))
	if err != nil {
		t.Fatal(err)
	}
	if badResp.StatusCode != http.StatusBadRequest {
		badResp.Body.Close()
		t.Fatalf("status = %d, want 400", badResp.StatusCode)
	}
	_ = decodeAPIError(t, badResp)
}

func TestCopiesRequiresConfigFirst(t *testing.T) {
	th := newHarness(t)
	var called atomic.Bool
	th.gate.checkFn = func(context.Context, *copies.Registry, string, func(api.Event)) {
		called.Store(true)
	}

	resp, err := th.ts.Client().Post(th.ts.URL+"/v1/copies", "application/json", strings.NewReader(`{"id":"c1","backend":"altmount","pieces":["m1"]}`))
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusConflict {
		resp.Body.Close()
		t.Fatalf("status = %d, want 409", resp.StatusCode)
	}
	_ = decodeAPIError(t, resp)
	if called.Load() {
		t.Fatal("Gate.Check must not run before config")
	}
	if _, _, ok := th.regs["altmount"].Get("c1"); ok {
		t.Fatal("copy must not be registered before config")
	}
}

func TestCopiesStreamsAndFlushesEvents(t *testing.T) {
	th := newHarness(t)
	th.putConfig(t, validConfigJSON()).Body.Close()

	releaseGate := make(chan struct{})
	th.gate.checkFn = func(ctx context.Context, reg *copies.Registry, id string, emit func(api.Event)) {
		emit(api.Event{Type: api.EventSend, Yes: 1, Asked: 1, MS: 12})
		select {
		case <-releaseGate:
		case <-ctx.Done():
			return
		}
		emit(api.Event{Type: api.EventGate, Yes: 2, Asked: 2, MS: 25})
	}

	reqBody := `{"id":"film-1","backend":"altmount","pieces":["p1","p2"],"extras":["e1"],"first_pieces":["p1"]}`
	resp, err := th.ts.Client().Post(th.ts.URL+"/v1/copies", "application/json", strings.NewReader(reqBody))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	scanner := bufio.NewScanner(resp.Body)
	// First event MUST arrive before releaseGate is closed, proving immediate flush.
	if !scanner.Scan() {
		t.Fatalf("expected first event line, err=%v", scanner.Err())
	}
	var ev1 api.Event
	if err := json.Unmarshal(scanner.Bytes(), &ev1); err != nil {
		t.Fatal(err)
	}
	if ev1.Type != api.EventSend || ev1.Yes != 1 || ev1.MS != 12 {
		t.Fatalf("unexpected first event: %+v", ev1)
	}

	// Verify copy registered with default Episodes=1 and all fields intact.
	c, _, ok := th.regs["altmount"].Get("film-1")
	if !ok || c.Episodes != 1 || len(c.Pieces) != 2 || len(c.Extras) != 1 || len(c.FirstPieces) != 1 {
		t.Fatalf("unexpected registered copy: ok=%v copy=%+v", ok, c)
	}

	close(releaseGate)

	if !scanner.Scan() {
		t.Fatalf("expected second event line, err=%v", scanner.Err())
	}
	var ev2 api.Event
	if err := json.Unmarshal(scanner.Bytes(), &ev2); err != nil {
		t.Fatal(err)
	}
	if ev2.Type != api.EventGate || ev2.Yes != 2 {
		t.Fatalf("unexpected second event: %+v", ev2)
	}
	if scanner.Scan() {
		t.Fatalf("unexpected trailing line: %s", scanner.Text())
	}

	// Copy remains registered after check ends; health reports copies=1.
	hResp, err := th.ts.Client().Get(th.ts.URL + "/v1/health")
	if err != nil {
		t.Fatal(err)
	}
	defer hResp.Body.Close()
	var health api.Health
	if err := json.NewDecoder(hResp.Body).Decode(&health); err != nil {
		t.Fatal(err)
	}
	if health.Copies != 1 {
		t.Fatalf("health.Copies = %d, want 1", health.Copies)
	}
}

func TestCopiesCancelEndsCheckAndLeavesCopyRegistered(t *testing.T) {
	th := newHarness(t)
	th.putConfig(t, validConfigJSON()).Body.Close()

	started := make(chan struct{})
	cancelled := make(chan struct{})
	th.gate.checkFn = func(ctx context.Context, reg *copies.Registry, id string, emit func(api.Event)) {
		close(started)
		<-ctx.Done()
		close(cancelled)
	}

	reqCtx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, th.ts.URL+"/v1/copies",
		strings.NewReader(`{"id":"film-cancel","backend":"altmount","pieces":["p1"],"episodes":4}`))
	if err != nil {
		t.Fatal(err)
	}
	doneReq := make(chan struct{})
	go func() {
		defer close(doneReq)
		resp, err := th.ts.Client().Do(req)
		if err == nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
		}
	}()

	<-started
	cancel()
	<-cancelled
	<-doneReq

	c, _, ok := th.regs["altmount"].Get("film-cancel")
	if !ok || c.Episodes != 4 {
		t.Fatalf("copy should remain registered after cancel: ok=%v copy=%+v", ok, c)
	}
}

func TestCopiesValidation(t *testing.T) {
	th := newHarness(t)
	th.putConfig(t, validConfigJSON()).Body.Close()

	badBodies := []struct {
		name string
		body string
	}{
		{"empty id", `{"id":"","backend":"altmount","pieces":["p1"]}`},
		{"empty backend", `{"id":"c1","backend":"","pieces":["p1"]}`},
		{"unknown backend", `{"id":"c1","backend":"nope","pieces":["p1"]}`},
		{"no pieces", `{"id":"c1","backend":"altmount","pieces":[]}`},
		{"empty piece", `{"id":"c1","backend":"altmount","pieces":["p1",""]}`},
		{"negative episodes", `{"id":"c1","backend":"altmount","pieces":["p1"],"episodes":-2}`},
	}
	for _, tc := range badBodies {
		t.Run(tc.name, func(t *testing.T) {
			resp, err := th.ts.Client().Post(th.ts.URL+"/v1/copies", "application/json", strings.NewReader(tc.body))
			if err != nil {
				t.Fatal(err)
			}
			if resp.StatusCode != http.StatusBadRequest {
				resp.Body.Close()
				t.Fatalf("status = %d, want 400", resp.StatusCode)
			}
			_ = decodeAPIError(t, resp)
		})
	}
}

func TestBodySizeLimit32MB(t *testing.T) {
	th := newHarness(t)
	th.putConfig(t, validConfigJSON()).Body.Close()

	// A >16 MB body (under 32 MB) must be accepted.
	var big bytes.Buffer
	const pieceCount = 200
	pad := strings.Repeat("x", 100000)
	big.Grow(21 << 20)
	big.WriteString(`{"id":"season-pack","backend":"altmount","pieces":[`)
	for i := range pieceCount {
		if i > 0 {
			big.WriteByte(',')
		}
		fmt.Fprintf(&big, `"piece-%04d-%s"`, i, pad)
	}
	big.WriteString(`]}`)
	if big.Len() < 16<<20 || big.Len() > 32<<20 {
		t.Fatalf("unexpected big body size: %d", big.Len())
	}

	th.gate.checkFn = func(ctx context.Context, reg *copies.Registry, id string, emit func(api.Event)) {
		emit(api.Event{Type: api.EventGate, Yes: 1, Asked: 1})
	}
	resp, err := th.ts.Client().Post(th.ts.URL+"/v1/copies", "application/json", bytes.NewReader(big.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("large under-32MB body status = %d, want 200", resp.StatusCode)
	}

	// Over 32 MB with unknown Content-Length (chunked) must be refused with 413.
	overLimit := io.MultiReader(
		strings.NewReader(`{"id":"too-big","backend":"altmount","pieces":["`),
		io.LimitReader(chunkReader{chunk: bytes.Repeat([]byte{'a'}, 32<<10)}, 32<<20),
		strings.NewReader(`"]}`),
	)
	req, err := http.NewRequest(http.MethodPost, th.ts.URL+"/v1/copies", overLimit)
	if err != nil {
		t.Fatal(err)
	}
	req.ContentLength = -1
	respOver, err := th.ts.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if respOver.StatusCode != http.StatusRequestEntityTooLarge {
		respOver.Body.Close()
		t.Fatalf("over-32MB status = %d, want 413", respOver.StatusCode)
	}
	_ = decodeAPIError(t, respOver)
}

type chunkReader struct {
	chunk []byte
}

func (r chunkReader) Read(p []byte) (int, error) {
	return copy(p, r.chunk), nil
}

func TestPlayingAheadLifecycleAndRefuseDelete(t *testing.T) {
	th := newHarness(t)
	th.putConfig(t, validConfigJSON()).Body.Close()

	register := func(id string) {
		t.Helper()
		resp, err := th.ts.Client().Post(th.ts.URL+"/v1/copies", "application/json",
			strings.NewReader(fmt.Sprintf(`{"id":%q,"backend":"altmount","pieces":["%s-1"]}`, id, id)))
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("register %s status = %d", id, resp.StatusCode)
		}
	}

	postPlaying := func(id string, body string) *http.Response {
		t.Helper()
		resp, err := th.ts.Client().Post(th.ts.URL+"/v1/copies/"+id+"/playing", "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	var aheadStarts atomic.Int32
	startedCh := make(chan struct{}, 4)
	cancelledCh := make(chan struct{}, 4)
	th.gate.aheadFn = func(ctx context.Context, reg *copies.Registry, id string, notice func(api.Notice)) {
		aheadStarts.Add(1)
		startedCh <- struct{}{}
		<-ctx.Done()
		cancelledCh <- struct{}{}
	}

	// 1) playing=true starts Ahead once no matter how many times called; playing=false ends it.
	register("c1")
	for range 3 {
		r := postPlaying("c1", `{"playing":true}`)
		r.Body.Close()
		if r.StatusCode != http.StatusNoContent {
			t.Fatalf("playing true status = %d, want 204", r.StatusCode)
		}
	}
	<-startedCh
	if aheadStarts.Load() != 1 {
		t.Fatalf("Ahead called %d times, want 1", aheadStarts.Load())
	}
	if _, st, _ := th.regs["altmount"].Get("c1"); !st.Playing {
		t.Fatal("expected copy Playing=true")
	}

	r := postPlaying("c1", `{"playing":false}`)
	r.Body.Close()
	if r.StatusCode != http.StatusNoContent {
		t.Fatalf("playing false status = %d, want 204", r.StatusCode)
	}
	<-cancelledCh
	if _, st, _ := th.regs["altmount"].Get("c1"); st.Playing {
		t.Fatal("expected copy Playing=false")
	}

	// 2) Refusal ends Ahead and marks copy refused & not playing.
	r = postPlaying("c1", `{"playing":true}`)
	r.Body.Close()
	<-startedCh
	refResp, err := th.ts.Client().Post(th.ts.URL+"/v1/copies/c1/refuse", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	refResp.Body.Close()
	if refResp.StatusCode != http.StatusNoContent {
		t.Fatalf("refuse status = %d, want 204", refResp.StatusCode)
	}
	<-cancelledCh
	if _, st, _ := th.regs["altmount"].Get("c1"); !st.Refused || st.Playing {
		t.Fatalf("after refuse state = %+v, want Refused=true Playing=false", st)
	}

	// 3) DELETE ends Ahead and forgets copy.
	register("c2")
	r = postPlaying("c2", `{"playing":true}`)
	r.Body.Close()
	<-startedCh
	delReq, _ := http.NewRequest(http.MethodDelete, th.ts.URL+"/v1/copies/c2", nil)
	delResp, err := th.ts.Client().Do(delReq)
	if err != nil {
		t.Fatal(err)
	}
	delResp.Body.Close()
	if delResp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete status = %d, want 204", delResp.StatusCode)
	}
	<-cancelledCh
	if _, _, ok := th.regs["altmount"].Get("c2"); ok {
		t.Fatal("copy c2 should be forgotten after DELETE")
	}

	// 4) Even if Ahead returns immediately on its own, repeated playing=true does not restart it.
	var quickCalls atomic.Int32
	quickDone := make(chan struct{}, 2)
	th.gate.mu.Lock()
	th.gate.aheadFn = func(ctx context.Context, reg *copies.Registry, id string, notice func(api.Notice)) {
		quickCalls.Add(1)
		quickDone <- struct{}{}
	}
	th.gate.mu.Unlock()

	register("c3")
	r = postPlaying("c3", `{"playing":true}`)
	r.Body.Close()
	<-quickDone
	r = postPlaying("c3", `{"playing":true}`)
	r.Body.Close()
	if quickCalls.Load() != 1 {
		t.Fatalf("quick Ahead called %d times, want 1", quickCalls.Load())
	}

	// 5) With settings.check_ahead=false, playing=true does not start Ahead.
	cfgOff := `{"provider":{"host":"h","port":563},"plan_connections":10,"settings":{"check_ahead":false}}`
	th.putConfig(t, cfgOff).Body.Close()
	register("c4")
	r = postPlaying("c4", `{"playing":true}`)
	r.Body.Close()
	if quickCalls.Load() != 1 {
		t.Fatalf("Ahead ran when check_ahead=false: calls=%d", quickCalls.Load())
	}

	// 6) 404 for unknown copies and 400 for missing playing field.
	for _, call := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/v1/copies/missing/refuse", ""},
		{http.MethodPost, "/v1/copies/missing/playing", `{"playing":true}`},
		{http.MethodDelete, "/v1/copies/missing", ""},
	} {
		req, _ := http.NewRequest(call.method, th.ts.URL+call.path, strings.NewReader(call.body))
		resp, err := th.ts.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != http.StatusNotFound {
			resp.Body.Close()
			t.Fatalf("%s %s status = %d, want 404", call.method, call.path, resp.StatusCode)
		}
		_ = decodeAPIError(t, resp)
	}
	badPlay := postPlaying("c4", `{}`)
	if badPlay.StatusCode != http.StatusBadRequest {
		badPlay.Body.Close()
		t.Fatalf("missing playing field status = %d, want 400", badPlay.StatusCode)
	}
	_ = decodeAPIError(t, badPlay)
}

type blockingResponseWriter struct {
	header      http.Header
	headersSent chan struct{}
	firstWrite  chan struct{}
	unblock     chan struct{}
	onceHeader  sync.Once
	onceWrite   sync.Once
}

func (b *blockingResponseWriter) Header() http.Header { return b.header }

func (b *blockingResponseWriter) WriteHeader(int) {
	b.onceHeader.Do(func() { close(b.headersSent) })
}

func (b *blockingResponseWriter) Write(p []byte) (int, error) {
	b.onceWrite.Do(func() { close(b.firstWrite) })
	<-b.unblock
	return len(p), nil
}

func (b *blockingResponseWriter) Flush() {}

func TestANewReaderHearsTheBigHoleOfACopyThatPlays(t *testing.T) {
	th := newHarness(t)
	th.putConfig(t, validConfigJSON()).Body.Close()
	told := make(chan struct{})
	th.gate.aheadFn = func(ctx context.Context, _ *copies.Registry, id string, notice func(api.Notice)) {
		notice(api.Notice{Type: "hole", Copy: id, Missing: 1, At: 3, Of: 100})
		notice(api.Notice{Type: "big_hole", Copy: id, Missing: 5, At: 3, Of: 100})
		told <- struct{}{}
		<-ctx.Done()
	}
	post := func(path, body string) {
		t.Helper()
		resp, err := th.ts.Client().Post(th.ts.URL+path, "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
	}
	for _, id := range []string{"stopped", "plays"} {
		post("/v1/copies", `{"id":"`+id+`","backend":"altmount","pieces":["p1"]}`)
		post("/v1/copies/"+id+"/playing", `{"playing":true}`)
		<-told // while nobody listens
	}
	post("/v1/copies/stopped/playing", `{"playing":false}`)

	for range 2 { // every new reader
		resp, err := th.ts.Client().Get(th.ts.URL + "/v1/notices")
		if err != nil {
			t.Fatal(err)
		}
		first := make(chan string, 1)
		go func() {
			line, _ := bufio.NewReader(resp.Body).ReadString('\n')
			first <- line
		}()
		select {
		case line := <-first:
			if !strings.Contains(line, `"big_hole"`) || !strings.Contains(line, `"plays"`) {
				t.Errorf("a new reader heard %q first", line)
			}
		case <-time.After(5 * time.Second):
			t.Error("a new reader heard nothing")
		}
		resp.Body.Close()
	}
}

func TestNoticesFanOutAndSlowReaderIsolation(t *testing.T) {
	th := newHarness(t)
	th.putConfig(t, validConfigJSON()).Body.Close()

	// Subscribe two real HTTP fast readers first.
	ctx1, cancel1 := context.WithCancel(context.Background())
	defer cancel1()
	req1, _ := http.NewRequestWithContext(ctx1, http.MethodGet, th.ts.URL+"/v1/notices", nil)
	resp1, err := th.ts.Client().Do(req1)
	if err != nil {
		t.Fatal(err)
	}
	defer resp1.Body.Close()

	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()
	req2, _ := http.NewRequestWithContext(ctx2, http.MethodGet, th.ts.URL+"/v1/notices", nil)
	resp2, err := th.ts.Client().Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	defer resp2.Body.Close()

	// Subscribe one slow reader that blocks permanently on its first Write until unblocked.
	slowCtx, slowCancel := context.WithCancel(context.Background())
	defer slowCancel()
	slowWriter := &blockingResponseWriter{
		header:      make(http.Header),
		headersSent: make(chan struct{}),
		firstWrite:  make(chan struct{}),
		unblock:     make(chan struct{}),
	}
	slowDone := make(chan struct{})
	go func() {
		defer close(slowDone)
		req := httptest.NewRequestWithContext(slowCtx, http.MethodGet, "/v1/notices", nil)
		th.h.ServeHTTP(slowWriter, req)
	}()
	<-slowWriter.headersSent

	const totalNotices = 100 // exceeds per-subscriber buffer (64)
	got1Ch := make(chan api.Notice, totalNotices)
	got2Ch := make(chan api.Notice, totalNotices)
	var readWG sync.WaitGroup
	readInto := func(r io.Reader, dst chan<- api.Notice) {
		defer readWG.Done()
		sc := bufio.NewScanner(r)
		for range totalNotices {
			if !sc.Scan() {
				return
			}
			var n api.Notice
			if err := json.Unmarshal(sc.Bytes(), &n); err != nil {
				return
			}
			dst <- n
		}
	}
	readWG.Add(2)
	go readInto(resp1.Body, got1Ch)
	go readInto(resp2.Body, got2Ch)

	emitDone := make(chan struct{})
	nextBatch := make(chan struct{}, 1)
	th.gate.aheadFn = func(ctx context.Context, reg *copies.Registry, id string, notice func(api.Notice)) {
		// Emit the first notice to park the slow reader in Write, then overflow its buffer.
		notice(api.Notice{Type: "hole", Copy: id, Missing: 1, At: 1, Of: 1000})
		select {
		case <-nextBatch:
		case <-ctx.Done():
			return
		}
		for i := 2; i <= totalNotices; i++ {
			notice(api.Notice{Type: "hole", Copy: id, Missing: i, At: i, Of: 1000})
			if i%32 == 0 {
				select {
				case <-nextBatch:
				case <-ctx.Done():
					return
				}
			}
		}
		close(emitDone)
		<-ctx.Done()
	}

	regResp, err := th.ts.Client().Post(th.ts.URL+"/v1/copies", "application/json",
		strings.NewReader(`{"id":"c-notice","backend":"altmount","pieces":["p1"]}`))
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, regResp.Body)
	regResp.Body.Close()
	if regResp.StatusCode != http.StatusOK {
		t.Fatalf("register status = %d, want 200", regResp.StatusCode)
	}

	playResp, err := th.ts.Client().Post(th.ts.URL+"/v1/copies/c-notice/playing", "application/json",
		strings.NewReader(`{"playing":true}`))
	if err != nil {
		t.Fatal(err)
	}
	playResp.Body.Close()
	if playResp.StatusCode != http.StatusNoContent {
		t.Fatalf("playing status = %d, want 204", playResp.StatusCode)
	}

	// Wait until the slow reader is blocked in Write on notice #1, and both fast readers got notice #1.
	<-slowWriter.firstWrite
	var got1, got2 []api.Notice
	got1 = append(got1, <-got1Ch)
	got2 = append(got2, <-got2Ch)
	nextBatch <- struct{}{}

	for i := 2; i <= totalNotices; i++ {
		got1 = append(got1, <-got1Ch)
		got2 = append(got2, <-got2Ch)
		if i%32 == 0 {
			nextBatch <- struct{}{}
		}
	}
	<-emitDone
	readWG.Wait()

	for idx, list := range [][]api.Notice{got1, got2} {
		if len(list) != totalNotices || list[0].Missing != 1 || list[totalNotices-1].Missing != totalNotices {
			t.Fatalf("reader %d got wrong notices: len=%d first=%+v last=%+v", idx+1, len(list), list[0], list[len(list)-1])
		}
	}

	// Cleanly release the slow reader and stop Ahead.
	slowCancel()
	close(slowWriter.unblock)
	<-slowDone
}

func TestMultipleBackends(t *testing.T) {
	th := newHarness(t, "altmount", "secondary")
	th.putConfig(t, validConfigJSON()).Body.Close()

	for _, pair := range [][2]string{{"altmount", "c-am"}, {"secondary", "c-sec"}} {
		resp, err := th.ts.Client().Post(th.ts.URL+"/v1/copies", "application/json",
			strings.NewReader(fmt.Sprintf(`{"id":%q,"backend":%q,"pieces":["p-%s"]}`, pair[1], pair[0], pair[1])))
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("register %v status = %d", pair, resp.StatusCode)
		}
	}

	playResp, err := th.ts.Client().Post(th.ts.URL+"/v1/copies/c-sec/playing", "application/json", strings.NewReader(`{"playing":true}`))
	if err != nil {
		t.Fatal(err)
	}
	playResp.Body.Close()

	hResp, err := th.ts.Client().Get(th.ts.URL + "/v1/health")
	if err != nil {
		t.Fatal(err)
	}
	defer hResp.Body.Close()
	var health api.Health
	if err := json.NewDecoder(hResp.Body).Decode(&health); err != nil {
		t.Fatal(err)
	}
	if health.Copies != 2 || !health.Playing {
		t.Fatalf("health = %+v, want Copies=2 Playing=true", health)
	}

	delReq, _ := http.NewRequest(http.MethodDelete, th.ts.URL+"/v1/copies/c-sec", nil)
	delResp, err := th.ts.Client().Do(delReq)
	if err != nil {
		t.Fatal(err)
	}
	delResp.Body.Close()

	hResp2, err := th.ts.Client().Get(th.ts.URL + "/v1/health")
	if err != nil {
		t.Fatal(err)
	}
	defer hResp2.Body.Close()
	var health2 api.Health
	if err := json.NewDecoder(hResp2.Body).Decode(&health2); err != nil {
		t.Fatal(err)
	}
	if health2.Copies != 1 || health2.Playing {
		t.Fatalf("health after delete = %+v, want Copies=1 Playing=false", health2)
	}
}

func TestAltMountIsToldItsShareOfThePlanTwoAtLeast(t *testing.T) {
	th := newHarness(t)
	for _, tc := range []struct {
		plan, altmountPct, want int
	}{{1, 40, 2}, {2, 40, 2}, {5, 40, 2}, {12, 40, 4}, {60, 40, 24}, {60, 20, 12}} {
		resp := th.putConfig(t, fmt.Sprintf(
			`{"provider":{"host":"h","port":563},"plan_connections":%d,"settings":{"altmount_share_pct":%d}}`, tc.plan, tc.altmountPct))
		var got api.Configured
		err := json.NewDecoder(resp.Body).Decode(&got)
		resp.Body.Close()
		if err != nil || resp.StatusCode != http.StatusOK || got.AltMountConnections != tc.want {
			t.Fatalf("plan %d: %d %+v %v, want %d", tc.plan, resp.StatusCode, got, err, tc.want)
		}
		if th.pool.lastPlan != tc.plan {
			t.Fatalf("the pool got plan %d, want %d", th.pool.lastPlan, tc.plan)
		}
	}
}

// post sends a JSON body and reads the whole answer.
func (th *testHarness) post(t *testing.T, path, body string) (int, string) {
	t.Helper()
	resp, err := th.ts.Client().Post(th.ts.URL+path, "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	answer, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, string(answer)
}

func TestARestoredCopyStandsAsItDidAndIsNotChecked(t *testing.T) {
	th := newHarness(t)
	th.gate.checkFn = func(context.Context, *copies.Registry, string, func(api.Event)) {
		t.Error("a restored copy must not be checked")
	}
	ahead := make(chan string, 4)
	th.gate.aheadFn = func(ctx context.Context, _ *copies.Registry, id string, _ func(api.Notice)) {
		ahead <- id
		<-ctx.Done()
	}
	const body = `{"id":%q,"backend":"altmount","pieces":["%s-1"],"extras":["%s-x"],"restore":{%s}}`
	if code, _ := th.post(t, "/v1/copies", fmt.Sprintf(body, "a", "a", "a", "")); code != http.StatusConflict {
		t.Fatalf("restore before a config = %d, want 409", code)
	}
	th.putConfig(t, validConfigJSON()).Body.Close()

	for _, tc := range []struct {
		id, standing string
		want         copies.State
	}{
		{"plain", ``, copies.State{}},
		{"verified", `"verified":true`, copies.State{Verified: true}},
		{"refused", `"verified":true,"refused":true,"playing":true`, copies.State{Verified: true, Refused: true}},
		{"playing", `"verified":true,"playing":true`, copies.State{Verified: true, Playing: true}},
	} {
		code, answer := th.post(t, "/v1/copies", fmt.Sprintf(body, tc.id, tc.id, tc.id, tc.standing))
		if code != http.StatusNoContent || answer != "" {
			t.Fatalf("restore %s = %d %q, want 204", tc.id, code, answer)
		}
		c, got, ok := th.regs["altmount"].Get(tc.id)
		if !ok || got != tc.want || len(c.Pieces) != 1 || len(c.Extras) != 1 {
			t.Fatalf("%s: %+v %+v, want %+v", tc.id, c, got, tc.want)
		}
	}
	// Only the playing one is checked ahead; saying it plays again starts no second one.
	if id := <-ahead; id != "playing" {
		t.Fatalf("check ahead of %q", id)
	}
	if code, _ := th.post(t, "/v1/copies/playing/playing", `{"playing":true}`); code != http.StatusNoContent {
		t.Fatalf("playing = %d", code)
	}
	_ = th.h.(io.Closer).Close()
	if len(ahead) != 0 {
		t.Fatalf("check ahead of %q as well", <-ahead)
	}
}

func TestACopyRegisteredAnewEndsItsOldCheckFirst(t *testing.T) {
	th := newHarness(t)
	th.putConfig(t, validConfigJSON()).Body.Close()
	reg := th.regs["altmount"]
	started := make(chan struct{}, 8)
	var under atomic.Int32
	th.gate.checkFn = func(ctx context.Context, _ *copies.Registry, id string, emit func(api.Event)) {
		if under.Add(1) != 1 {
			t.Error("two checks of one copy at once")
		}
		defer under.Add(-1)
		c, _, _ := reg.Get(id)
		started <- struct{}{}
		if c.Pieces[0] != "new" {
			<-ctx.Done()
			// Slow to end: the copy must still be the old one.
			for range 1000 {
				runtime.Gosched()
			}
			if c, _, _ := reg.Get(id); c.Pieces[0] != "old" {
				t.Error("the new copy was registered under the old check")
			}
			emit(api.Event{Type: api.EventSend})
			return
		}
		emit(api.Event{Type: api.EventGate})
	}
	old := make(chan string)
	go func() {
		_, answer := th.post(t, "/v1/copies", `{"id":"c","backend":"altmount","pieces":["old"]}`)
		old <- answer
	}()
	<-started
	var wg sync.WaitGroup
	for range 4 { // and several at once still take turns
		wg.Go(func() {
			if _, answer := th.post(t, "/v1/copies", `{"id":"c","backend":"altmount","pieces":["new"]}`); answer != "" && !strings.Contains(answer, "gate") {
				t.Errorf("the new check answered %q", answer)
			}
		})
	}
	wg.Wait()
	if answer := <-old; answer != "" {
		t.Fatalf("the old check still said %q", answer)
	}

	// A restored copy takes the place of one under check in the same way.
	for len(started) > 0 {
		<-started
	}
	go func() {
		_, answer := th.post(t, "/v1/copies", `{"id":"c","backend":"altmount","pieces":["old"]}`)
		old <- answer
	}()
	<-started
	if code, _ := th.post(t, "/v1/copies", `{"id":"c","backend":"altmount","pieces":["new"],"restore":{"verified":true}}`); code != http.StatusNoContent {
		t.Fatalf("restore = %d, want 204", code)
	}
	<-old
}

func TestRefuseAndDeleteEndACopysCheck(t *testing.T) {
	for _, call := range []struct{ method, path string }{{http.MethodPost, "/v1/copies/c/refuse"}, {http.MethodDelete, "/v1/copies/c"}} {
		th := newHarness(t)
		th.putConfig(t, validConfigJSON()).Body.Close()
		started := make(chan struct{})
		th.gate.checkFn = func(ctx context.Context, _ *copies.Registry, _ string, emit func(api.Event)) {
			close(started)
			<-ctx.Done()
			emit(api.Event{Type: api.EventGate})
		}
		answer := make(chan string)
		go func() {
			_, a := th.post(t, "/v1/copies", `{"id":"c","backend":"altmount","pieces":["p"]}`)
			answer <- a
		}()
		<-started
		req, _ := http.NewRequest(call.method, th.ts.URL+call.path, nil)
		resp, err := th.ts.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if a := <-answer; a != "" {
			t.Fatalf("%s: the check still said %q", call.path, a)
		}
	}
}

func TestACopysAnswers(t *testing.T) {
	th := newHarness(t)
	th.putConfig(t, validConfigJSON()).Body.Close()
	get := func(id string) (int, api.Answered) {
		t.Helper()
		rec := httptest.NewRecorder()
		th.h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/copies/"+id, nil))
		var said api.Answered
		_ = json.Unmarshal(rec.Body.Bytes(), &said)
		return rec.Code, said
	}
	if code, _ := get("a"); code != http.StatusNotFound {
		t.Fatalf("an unknown copy = %d, want 404", code)
	}
	reg := th.regs["altmount"]
	reg.Register(copies.Copy{ID: "a", Pieces: []string{"a-1", "a-2"}, Extras: []string{"a-x"}})
	reg.MarkMissing("a-x") // past a file's end: nothing the copy lacks
	for _, step := range []struct {
		do   func()
		want api.Answered
	}{
		{func() {}, api.Answered{}},
		{func() { reg.Late("a-1") }, api.Answered{Late: true}},
		{func() { reg.Unanswered("a-1") }, api.Answered{Late: true, Unanswered: true}},
		{func() { reg.MarkMissing("a-2") }, api.Answered{Late: true, Unanswered: true, Missing: true}},
	} {
		step.do()
		if code, said := get("a"); code != http.StatusOK || said != step.want {
			t.Fatalf("got %d %+v, want %+v", code, said, step.want)
		}
	}
}
