// Package control serves the Distributor's HTTP control API over its unix socket.
package control

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"

	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/copies"
	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/settings"
)

const (
	// 32 MB accommodates season-pack piece lists while capping unbounded bodies.
	maxBodyBytes = 32 << 20
	// Per-subscriber notice buffer so bursts do not drop while slow readers cannot stall others.
	noticeBufSize = 64
)

// Deps are the parts the control socket drives.
type Deps struct {
	Pool interface {
		nntp.Upstream
		Configure(nntp.Provider, int, settings.Settings)
		LoginTest(context.Context, nntp.Provider) (int, error)
	}
	Server interface {
		Configure(settings.Settings, map[string]api.Login)
	}
	Gate interface {
		Configure(settings.Settings)
		Check(ctx context.Context, reg *copies.Registry, id string, emit func(api.Event))
		Ahead(ctx context.Context, reg *copies.Registry, id string, notice func(api.Notice))
	}
	Copies map[string]*copies.Registry
	Log    *slog.Logger
}

type copyKey struct {
	backend string
	id      string
}

// checkRun is a check under way: done is closed once it ended.
type checkRun struct {
	cancel context.CancelFunc
	done   chan struct{}
}

type handler struct {
	Deps
	backendNames []string
	mux          *http.ServeMux
	hub          *noticeHub

	baseCtx    context.Context
	baseCancel context.CancelFunc

	cfgMu sync.Mutex

	stateMu     sync.Mutex
	closed      bool
	configured  bool
	curSettings settings.Settings
	tracked     map[copyKey]struct{}
	checks      map[copyKey]*checkRun
	ahead       map[copyKey]context.CancelFunc
	wg          sync.WaitGroup
}

// New returns the HTTP handler for the Distributor's control socket. It is an io.Closer as well: Close ends the checks
// ahead and every open answer, and waits for the checks ahead.
func New(d Deps) http.Handler {
	baseCtx, baseCancel := context.WithCancel(context.Background())
	h := &handler{
		Deps:         d,
		backendNames: slices.Sorted(maps.Keys(d.Copies)),
		mux:          http.NewServeMux(),
		hub:          newNoticeHub(),
		baseCtx:      baseCtx,
		baseCancel:   baseCancel,
		curSettings:  settings.Default(),
		tracked:      make(map[copyKey]struct{}),
		checks:       make(map[copyKey]*checkRun),
		ahead:        make(map[copyKey]context.CancelFunc),
	}

	h.mux.HandleFunc("PUT /v1/config", h.handleConfig)
	h.mux.HandleFunc("GET /v1/health", h.handleHealth)
	h.mux.HandleFunc("GET /v1/live", h.handleLive)
	h.mux.HandleFunc("POST /v1/login-test", h.handleLoginTest)
	h.mux.HandleFunc("POST /v1/copies", h.handleCopies)
	h.mux.HandleFunc("POST /v1/copies/{id}/refuse", h.handleRefuse)
	h.mux.HandleFunc("POST /v1/copies/{id}/playing", h.handlePlaying)
	h.mux.HandleFunc("GET /v1/copies/{id}", h.handleCopy)
	h.mux.HandleFunc("DELETE /v1/copies/{id}", h.handleDelete)
	h.mux.HandleFunc("GET /v1/notices", h.handleNotices)

	return h
}

func (h *handler) Close() error {
	h.stateMu.Lock()
	h.closed = true // no check ahead starts from here on
	h.stateMu.Unlock()
	h.baseCancel()
	h.wg.Wait()
	return nil
}

func (h *handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	matched, pattern := h.mux.Handler(r)
	if pattern != "" {
		h.mux.ServeHTTP(w, r)
		return
	}
	// Intercept mux-generated 404/405 so every error response uses api.Error JSON.
	rec := &statusSniffer{header: make(http.Header)}
	matched.ServeHTTP(rec, r)
	if allow := rec.header.Get("Allow"); allow != "" {
		w.Header().Set("Allow", allow)
	}
	if rec.status == http.StatusMethodNotAllowed {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	writeError(w, http.StatusNotFound, "not found")
}

type statusSniffer struct {
	header http.Header
	status int
}

func (s *statusSniffer) Header() http.Header         { return s.header }
func (s *statusSniffer) Write(b []byte) (int, error) { return len(b), nil }
func (s *statusSniffer) WriteHeader(code int)        { s.status = code }

func (h *handler) handleConfig(w http.ResponseWriter, r *http.Request) {
	cfg := api.Config{Settings: settings.Default()}
	if status, msg := decodeJSON(w, r, &cfg); status != 0 {
		writeError(w, status, msg)
		return
	}
	if err := validateConfig(cfg); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	h.cfgMu.Lock()
	defer h.cfgMu.Unlock()

	h.Pool.Configure(cfg.Provider, cfg.Plan, cfg.Settings)
	h.Server.Configure(cfg.Settings, cfg.Backends)
	h.Gate.Configure(cfg.Settings)

	h.stateMu.Lock()
	h.configured = true
	h.curSettings = cfg.Settings
	h.stateMu.Unlock()

	h.Log.Info("config applied", "plan", cfg.Plan, "backends", len(cfg.Backends))
	_, altmount := cfg.Settings.Split(cfg.Plan)
	writeJSON(w, http.StatusOK, api.Configured{AltMountConnections: max(2, altmount)})
}

func (h *handler) handleHealth(w http.ResponseWriter, r *http.Request) {
	h.stateMu.Lock()
	configured := h.configured
	copyCount := 0
	for k := range h.tracked {
		if reg := h.Copies[k.backend]; reg != nil {
			if _, _, ok := reg.Get(k.id); ok {
				copyCount++
			}
		}
	}
	h.stateMu.Unlock()

	playing := false
	for _, name := range h.backendNames {
		if h.Copies[name].Playing() {
			playing = true
			break
		}
	}

	writeJSON(w, http.StatusOK, api.Health{
		Configured: configured,
		Pool:       h.Pool.Status(),
		Playing:    playing,
		Copies:     copyCount,
	})
}

func (h *handler) handleLive(w http.ResponseWriter, r *http.Request) {
	st := h.Pool.Status()
	byCopy := map[string]int{}
	other := 0
	if lc, ok := h.Pool.(interface{ LiveConns() (map[string]int, int) }); ok {
		byCopy, other = lc.LiveConns()
	}
	liveCopies := make([]api.LiveCopy, 0)
	for _, name := range h.backendNames {
		if reg := h.Copies[name]; reg != nil {
			liveCopies = append(liveCopies, reg.LiveCopies(name, 160)...)
		}
	}
	writeJSON(w, http.StatusOK, api.LiveSnapshot{
		Plan:   st.Plan,
		Open:   st.Open,
		Busy:   st.Busy,
		ByCopy: byCopy,
		Other:  other,
		Copies: liveCopies,
	})
}

func (h *handler) handleLoginTest(w http.ResponseWriter, r *http.Request) {
	var pr nntp.Provider
	if status, msg := decodeJSON(w, r, &pr); status != 0 {
		writeError(w, status, msg)
		return
	}
	if err := validateProvider(pr); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	code, err := h.Pool.LoginTest(r.Context(), pr)
	if err != nil {
		writeJSON(w, http.StatusOK, api.LoginTest{
			OK:      false,
			Code:    code,
			Message: sanitizeProviderError(err, pr),
		})
		return
	}
	writeJSON(w, http.StatusOK, api.LoginTest{
		OK:   true,
		Code: code,
	})
}

func (h *handler) handleCopies(w http.ResponseWriter, r *http.Request) {
	if r.ContentLength > maxBodyBytes {
		writeError(w, http.StatusRequestEntityTooLarge, "request body exceeds 32 MB limit")
		return
	}

	h.stateMu.Lock()
	configured := h.configured
	h.stateMu.Unlock()
	if !configured {
		writeError(w, http.StatusConflict, "distributor is not configured")
		return
	}

	var req api.CopyCheck
	if status, msg := decodeJSON(w, r, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	reg, episodes, err := h.validateCopyCheck(req)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	checkCtx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stopBase := context.AfterFunc(h.baseCtx, cancel)
	defer stopBase()

	// What still runs for an older copy of this ID ends first: its check would mark the new one verified.
	key := copyKey{backend: req.Backend, id: req.ID}
	defer h.takeCheck(key, cancel)()
	h.stopAhead(key)
	reg.Register(copies.Copy{
		ID:          req.ID,
		Pieces:      req.Pieces,
		Extras:      req.Extras,
		FirstPieces: req.FirstPieces,
		Episodes:    episodes,
	})
	h.stateMu.Lock()
	h.tracked[key] = struct{}{}
	h.stateMu.Unlock()

	if was := req.Restore; was != nil {
		playing := was.Playing && !was.Refused
		reg.Set(req.ID, func(s *copies.State) {
			*s = copies.State{Verified: was.Verified, Refused: was.Refused, Playing: playing}
		})
		if playing {
			h.startAheadOnce(key, reg)
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}

	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	rc := http.NewResponseController(w)
	_ = rc.Flush()

	h.Gate.Check(checkCtx, reg, req.ID, func(ev api.Event) {
		if checkCtx.Err() == nil && writeLine(w, rc, ev) != nil {
			cancel()
		}
	})
}

// takeCheck makes the caller's check the one for this copy, once the one under way has ended; what it gives says that
// the caller's has ended.
func (h *handler) takeCheck(key copyKey, cancel context.CancelFunc) (ended func()) {
	run := &checkRun{cancel: cancel, done: make(chan struct{})}
	for {
		h.stateMu.Lock()
		old := h.checks[key]
		if old == nil {
			h.checks[key] = run
		}
		h.stateMu.Unlock()
		if old == nil {
			break
		}
		old.cancel()
		<-old.done
	}
	return func() {
		h.stateMu.Lock()
		delete(h.checks, key)
		h.stateMu.Unlock()
		close(run.done)
	}
}

func (h *handler) stopCheck(key copyKey) {
	h.stateMu.Lock()
	run := h.checks[key]
	h.stateMu.Unlock()
	if run != nil {
		run.cancel()
	}
}

// writeLine sends one JSON value on a line of its own, at once.
func writeLine(w http.ResponseWriter, rc *http.ResponseController, v any) error {
	line, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if _, err := w.Write(append(line, '\n')); err != nil {
		return err
	}
	return rc.Flush()
}

func (h *handler) handleRefuse(w http.ResponseWriter, r *http.Request) {
	if r.ContentLength > maxBodyBytes {
		writeError(w, http.StatusRequestEntityTooLarge, "request body exceeds 32 MB limit")
		return
	}
	id := r.PathValue("id")
	matches := h.findCopy(id)
	if len(matches) == 0 {
		writeError(w, http.StatusNotFound, "copy not found")
		return
	}
	for _, m := range matches {
		m.reg.Set(id, func(s *copies.State) {
			s.Refused = true
			s.Playing = false
		})
		key := copyKey{backend: m.backend, id: id}
		h.stopCheck(key)
		h.stopAhead(key)
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *handler) handlePlaying(w http.ResponseWriter, r *http.Request) {
	var body struct { // api.Playing, but a field left out is told apart from false
		Playing *bool `json:"playing"`
	}
	if status, msg := decodeJSON(w, r, &body); status != 0 {
		writeError(w, status, msg)
		return
	}
	if body.Playing == nil {
		writeError(w, http.StatusBadRequest, "playing field is required")
		return
	}

	id := r.PathValue("id")
	matches := h.findCopy(id)
	if len(matches) == 0 {
		writeError(w, http.StatusNotFound, "copy not found")
		return
	}

	playing := *body.Playing
	for _, m := range matches {
		key := copyKey{backend: m.backend, id: id}
		if playing {
			var refused bool
			m.reg.Set(id, func(s *copies.State) {
				if s.Refused {
					refused = true
					return
				}
				s.Playing = true
			})
			if !refused {
				h.startAheadOnce(key, m.reg)
			}
		} else {
			m.reg.Set(id, func(s *copies.State) {
				s.Playing = false
			})
			h.stopAhead(key)
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *handler) handleCopy(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	matches := h.findCopy(id)
	if len(matches) == 0 {
		writeError(w, http.StatusNotFound, "copy not found")
		return
	}
	var said api.Answered
	for _, m := range matches {
		_, st, _ := m.reg.Get(id)
		said.Unanswered = said.Unanswered || st.Unanswered
		said.Late = said.Late || st.Late
		said.Missing = said.Missing || m.reg.LacksPiece(id)
	}
	writeJSON(w, http.StatusOK, said)
}

func (h *handler) handleDelete(w http.ResponseWriter, r *http.Request) {
	if r.ContentLength > maxBodyBytes {
		writeError(w, http.StatusRequestEntityTooLarge, "request body exceeds 32 MB limit")
		return
	}
	id := r.PathValue("id")
	matches := h.findCopy(id)
	if len(matches) == 0 {
		writeError(w, http.StatusNotFound, "copy not found")
		return
	}
	for _, m := range matches {
		key := copyKey{backend: m.backend, id: id}
		h.stopCheck(key)
		h.stopAhead(key)
		m.reg.Forget(id)
		h.stateMu.Lock()
		delete(h.tracked, key)
		h.stateMu.Unlock()
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *handler) handleNotices(w http.ResponseWriter, r *http.Request) {
	// Subscribe before flushing response headers so callers never miss notices sent after 200 OK.
	sub := h.hub.subscribe()
	defer h.hub.unsubscribe(sub)

	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	rc := http.NewResponseController(w)
	_ = rc.Flush()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-h.baseCtx.Done():
			return
		case n := <-sub:
			if h.baseCtx.Err() != nil {
				return
			}
			if writeLine(w, rc, n) != nil {
				return
			}
		}
	}
}

type copyMatch struct {
	backend string
	reg     *copies.Registry
}

func (h *handler) findCopy(id string) []copyMatch {
	if id == "" {
		return nil
	}
	var out []copyMatch
	for _, name := range h.backendNames {
		reg := h.Copies[name]
		if _, _, ok := reg.Get(id); ok {
			out = append(out, copyMatch{backend: name, reg: reg})
		}
	}
	return out
}

func (h *handler) startAheadOnce(key copyKey, reg *copies.Registry) {
	h.stateMu.Lock()
	if h.closed || !h.curSettings.CheckAhead {
		h.stateMu.Unlock()
		return
	}
	if _, exists := h.ahead[key]; exists {
		h.stateMu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(h.baseCtx)
	// Keep the entry until playing=false, refuse, or DELETE so repeated playing=true calls start Ahead only once.
	h.ahead[key] = cancel
	h.wg.Add(1)
	h.stateMu.Unlock()

	go func() {
		defer h.wg.Done()
		defer cancel()
		h.Gate.Ahead(ctx, reg, key.id, func(n api.Notice) { h.hub.broadcast(ctx, key, n) })
	}()
}

func (h *handler) stopAhead(key copyKey) {
	h.stateMu.Lock()
	cancel := h.ahead[key]
	delete(h.ahead, key)
	h.stateMu.Unlock()
	if cancel != nil {
		cancel()
		h.hub.forget(key)
	}
}

func validateConfig(cfg api.Config) error {
	if err := validateProvider(cfg.Provider); err != nil {
		return err
	}
	if cfg.Plan < 1 {
		return fmt.Errorf("plan_connections must be at least 1, got %d", cfg.Plan)
	}
	if err := cfg.Settings.Validate(); err != nil {
		return err
	}
	for name := range cfg.Backends {
		if strings.TrimSpace(name) == "" {
			return errors.New("backend name must not be empty")
		}
	}
	return nil
}

func validateProvider(pr nntp.Provider) error {
	if strings.TrimSpace(pr.Host) == "" {
		return errors.New("provider.host is required")
	}
	if pr.Port < 1 || pr.Port > 65535 {
		return fmt.Errorf("provider.port must be in 1..65535, got %d", pr.Port)
	}
	return nil
}

func (h *handler) validateCopyCheck(req api.CopyCheck) (*copies.Registry, int, error) {
	if strings.TrimSpace(req.ID) == "" {
		return nil, 0, errors.New("id is required")
	}
	if strings.TrimSpace(req.Backend) == "" {
		return nil, 0, errors.New("backend is required")
	}
	reg := h.Copies[req.Backend]
	if reg == nil {
		return nil, 0, errors.New("unknown backend")
	}
	if len(req.Pieces) == 0 {
		return nil, 0, errors.New("pieces must not be empty")
	}
	for _, m := range req.Pieces {
		if m == "" {
			return nil, 0, errors.New("pieces must not contain an empty message-id")
		}
	}
	if req.Episodes < 0 {
		return nil, 0, fmt.Errorf("episodes must not be negative, got %d", req.Episodes)
	}
	episodes := req.Episodes
	if episodes == 0 {
		episodes = 1
	}
	return reg, episodes, nil
}

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) (int, string) {
	if r.ContentLength > maxBodyBytes {
		return http.StatusRequestEntityTooLarge, "request body exceeds 32 MB limit"
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return http.StatusRequestEntityTooLarge, "request body exceeds 32 MB limit"
		}
		return http.StatusBadRequest, "failed to read request body"
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	if err := dec.Decode(dst); err != nil {
		return classifyJSONError(err)
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return http.StatusBadRequest, "request body must contain a single JSON value"
	}
	return 0, ""
}

func classifyJSONError(err error) (int, string) {
	var maxErr *http.MaxBytesError
	if errors.As(err, &maxErr) {
		return http.StatusRequestEntityTooLarge, "request body exceeds 32 MB limit"
	}
	if errors.Is(err, io.EOF) {
		return http.StatusBadRequest, "request body must not be empty"
	}
	if errors.Is(err, io.ErrUnexpectedEOF) {
		return http.StatusBadRequest, "malformed JSON: unexpected end of input"
	}
	var syntaxErr *json.SyntaxError
	if errors.As(err, &syntaxErr) {
		return http.StatusBadRequest, fmt.Sprintf("malformed JSON at byte %d", syntaxErr.Offset)
	}
	var typeErr *json.UnmarshalTypeError
	if errors.As(err, &typeErr) {
		if typeErr.Field != "" {
			return http.StatusBadRequest, fmt.Sprintf("invalid value for %s: expected %s", typeErr.Field, typeErr.Type)
		}
		return http.StatusBadRequest, fmt.Sprintf("invalid JSON value: expected %s", typeErr.Type)
	}
	return http.StatusBadRequest, err.Error()
}

// sanitizeProviderError strips hostnames, IP addresses, and credentials from errors returned to callers.
func sanitizeProviderError(err error, pr nntp.Provider) string {
	if errors.Is(err, context.Canceled) {
		return "cancelled"
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "timed out"
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return "host lookup failed"
	}
	var addrErr *net.AddrError
	if errors.As(err, &addrErr) {
		return "invalid address"
	}
	var certErr *tls.CertificateVerificationError
	var hostErr x509.HostnameError
	var authErr x509.UnknownAuthorityError
	if errors.As(err, &certErr) || errors.As(err, &hostErr) || errors.As(err, &authErr) {
		return "TLS verification failed"
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) && opErr.Err != nil {
		msg := fmt.Sprintf("%s failed: %s", opErr.Op, opErr.Err.Error())
		return scrubSecrets(msg, pr)
	}
	return scrubSecrets(err.Error(), pr)
}

func scrubSecrets(s string, pr nntp.Provider) string {
	for _, secret := range []string{pr.Host, pr.Username, pr.Password} {
		if secret != "" {
			s = strings.ReplaceAll(s, secret, "[redacted]")
		}
	}
	return s
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	b = append(b, '\n')
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(b)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, api.Error{Error: msg})
}

// noticeHub tells every open notice stream what is found, and a new one the last big hole of each copy that plays: it
// was told while nobody listened, perhaps, and is never found again.
type noticeHub struct {
	mu       sync.Mutex
	subs     map[chan api.Notice]struct{}
	bigHoles map[copyKey]api.Notice
}

func newNoticeHub() *noticeHub {
	return &noticeHub{subs: make(map[chan api.Notice]struct{}), bigHoles: make(map[copyKey]api.Notice)}
}

func (hub *noticeHub) subscribe() chan api.Notice {
	ch := make(chan api.Notice, noticeBufSize)
	hub.mu.Lock()
	defer hub.mu.Unlock()
	hub.subs[ch] = struct{}{}
	for _, n := range hub.bigHoles {
		offer(ch, n)
	}
	return ch
}

func (hub *noticeHub) unsubscribe(ch chan api.Notice) {
	hub.mu.Lock()
	defer hub.mu.Unlock()
	delete(hub.subs, ch)
}

// broadcast tells what the check ahead that runs until ctx ends found in a copy.
func (hub *noticeHub) broadcast(ctx context.Context, key copyKey, n api.Notice) {
	hub.mu.Lock()
	defer hub.mu.Unlock()
	if n.Type == "big_hole" && ctx.Err() == nil { // once it has ended, forget may have been here already
		hub.bigHoles[key] = n
	}
	for ch := range hub.subs {
		offer(ch, n)
	}
}

func (hub *noticeHub) forget(key copyKey) {
	hub.mu.Lock()
	defer hub.mu.Unlock()
	delete(hub.bigHoles, key)
}

// offer drops the notice when a slow reader's buffer is full rather than blocking the others.
func offer(ch chan api.Notice, n api.Notice) {
	select {
	case ch <- n:
	default:
	}
}
