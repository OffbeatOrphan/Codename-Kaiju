// Package fakeprovider is a Usenet (NNTP or NNTPS) server for tests: articles by Message-ID, faults per Message-ID,
// and its own counts of connections and asks, so a test measures at the provider and not in the program under test.
package fakeprovider

import (
	"bufio"
	"cmp"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"kaiju/distributor/internal/nntp"
)

// Options is what the provider is like.
type Options struct {
	Listen   string // host:port; "127.0.0.1:0" when empty
	TLS      bool   // NNTPS with a certificate made on the fly
	Username string // the login it wants; none when both are empty
	Password string
	// MaxConnections is the provider's connection limit (0: none). One more is refused with "502 too many connections",
	// and still counts at the peak, as an attempt over the limit is one.
	MaxConnections     int
	AnswerDelay        time.Duration // how long every article answer takes, from when its command came in
	BytesPerSecPerConn int64         // 0: no limit
	BytesPerSecTotal   int64         // 0: no limit
	ArticlesDir        string        // a folder of articles, each file named by its Message-ID
}

// Ask is one article command the provider read.
type Ask struct {
	Time  time.Time // when it came in, though it may wait behind others on its connection
	Conn  int64     // the provider's number for the connection, from 1
	Verb  string
	MsgID string
	// Code, FirstByteAt and DoneAt are set once the whole answer is out; a connection closed before that leaves them zero.
	Code        int
	FirstByteAt time.Time
	DoneAt      time.Time
}

// Stats is a copy of the provider's counts.
type Stats struct {
	LiveConnections    int
	PeakConnections    int
	TotalConnections   int
	RefusedConnections int
	ByVerb             map[string]int            // asks per verb, AUTHINFO PASS included
	ByMsgID            map[string]map[string]int // asks per Message-ID, then per verb
	BytesSent          int64
	Asks               []Ask
}

// Count is how often verb was asked for msgid.
func (s Stats) Count(verb, msgid string) int { return s.ByMsgID[msgid][verb] }

type faultEntry struct {
	fault Fault
	uses  int
}

// Server is a running provider. All its methods may be called from anywhere at once.
type Server struct {
	ln          net.Listener
	tlsMode     bool
	rootPool    *x509.CertPool
	articlesDir string

	closed   chan struct{}
	closeOne sync.Once
	wg       sync.WaitGroup

	connSeq   atomic.Int64
	bytesSent atomic.Int64

	rateMu        sync.Mutex
	totalNextTime time.Time

	mu                 sync.Mutex
	username           string
	password           string
	maxConnections     int
	answerDelay        time.Duration
	bytesPerSecPerConn int64
	bytesPerSecTotal   int64
	articles           map[string][]byte
	faults             map[string]*faultEntry
	conns              map[int64]*connState
	live, peak, total  int
	refused            int
	byVerb             map[string]int
	byMsgID            map[string]map[string]int
	asks               []*Ask
	changed            chan struct{} // closed and replaced on every change of the counts
}

// Start serves a provider for the length of the test.
func Start(t testing.TB, opts Options) *Server {
	t.Helper()
	ln, err := net.Listen("tcp", cmp.Or(opts.Listen, "127.0.0.1:0"))
	if err != nil {
		t.Fatalf("fakeprovider: %v", err)
	}
	s, err := Serve(ln, opts)
	if err != nil {
		ln.Close()
		t.Fatalf("fakeprovider: %v", err)
	}
	t.Cleanup(s.Close)
	return s
}

// Serve serves a provider on ln until Close.
func Serve(ln net.Listener, opts Options) (*Server, error) {
	if opts.ArticlesDir != "" {
		info, err := os.Stat(opts.ArticlesDir)
		if err != nil {
			return nil, err
		}
		if !info.IsDir() {
			return nil, fmt.Errorf("%s is not a folder", opts.ArticlesDir)
		}
	}
	s := &Server{
		tlsMode:            opts.TLS,
		articlesDir:        opts.ArticlesDir,
		closed:             make(chan struct{}),
		username:           opts.Username,
		password:           opts.Password,
		maxConnections:     opts.MaxConnections,
		answerDelay:        opts.AnswerDelay,
		bytesPerSecPerConn: opts.BytesPerSecPerConn,
		bytesPerSecTotal:   opts.BytesPerSecTotal,
		articles:           map[string][]byte{},
		faults:             map[string]*faultEntry{},
		conns:              map[int64]*connState{},
		byVerb:             map[string]int{},
		byMsgID:            map[string]map[string]int{},
		changed:            make(chan struct{}),
	}
	if opts.TLS {
		cfg, pool, err := selfSigned()
		if err != nil {
			return nil, err
		}
		ln = tls.NewListener(ln, cfg)
		s.rootPool = pool
	}
	s.ln = ln
	s.wg.Add(1)
	go s.acceptLoop()
	return s, nil
}

func selfSigned() (*tls.Config, *x509.CertPool, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 62))
	if err != nil {
		return nil, nil, err
	}
	now := time.Now()
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: "localhost"},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1"), net.ParseIP("::1")},
		DNSNames:     []string{"localhost"},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return nil, nil, err
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, nil, err
	}
	pool := x509.NewCertPool()
	pool.AddCert(leaf)
	cert := tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf}
	return &tls.Config{Certificates: []tls.Certificate{cert}}, pool, nil
}

// Addr is the provider's host:port.
func (s *Server) Addr() string { return s.ln.Addr().String() }

// Provider is how the program under test reaches this provider, with the login it wants now.
func (s *Server) Provider() nntp.Provider {
	host, port, _ := net.SplitHostPort(s.Addr())
	p, _ := strconv.Atoi(port)
	s.mu.Lock()
	defer s.mu.Unlock()
	return nntp.Provider{Host: host, Port: p, TLS: s.tlsMode, Username: s.username, Password: s.password}
}

// ClientTLSConfig trusts this provider's certificate; nil without TLS.
func (s *Server) ClientTLSConfig() *tls.Config {
	if s.rootPool == nil {
		return nil
	}
	return &tls.Config{RootCAs: s.rootPool}
}

// Close stops the provider: its listener and every connection, and waits for them to end.
func (s *Server) Close() {
	s.closeOne.Do(func() {
		close(s.closed)
		_ = s.ln.Close()
		s.mu.Lock()
		for _, cs := range s.conns {
			_ = cs.conn.Close()
		}
		s.mu.Unlock()
		s.wg.Wait()
	})
}

// AddArticle keeps an article body under msgid (angle brackets or not). A body ending in "\r\n.\r\n", as YEnc makes
// them, is kept as it is; any other is dot-stuffed first.
func (s *Server) AddArticle(msgid string, body []byte) {
	body = ensureDotStuffed(body)
	s.mu.Lock()
	s.articles[stripBrackets(msgid)] = body
	s.mu.Unlock()
}

// RemoveArticle forgets an article: it is answered 430 from now on.
func (s *Server) RemoveArticle(msgid string) {
	s.mu.Lock()
	delete(s.articles, stripBrackets(msgid))
	s.mu.Unlock()
}

// SetFault puts f in place for msgid, its uses counted from 0.
func (s *Server) SetFault(msgid string, f Fault) {
	s.mu.Lock()
	s.faults[stripBrackets(msgid)] = &faultEntry{fault: f}
	s.mu.Unlock()
}

// ClearFaults removes every fault.
func (s *Server) ClearFaults() {
	s.mu.Lock()
	clear(s.faults)
	s.mu.Unlock()
}

// SetLogin changes the login the provider wants from the next AUTHINFO on.
func (s *Server) SetLogin(username, password string) {
	s.mu.Lock()
	s.username, s.password = username, password
	s.mu.Unlock()
}

// SetMaxConnections changes the connection limit for connections that come from now on.
func (s *Server) SetMaxConnections(n int) {
	s.mu.Lock()
	s.maxConnections = n
	s.mu.Unlock()
}

// Stats is a copy of the counts now.
func (s *Server) Stats() Stats {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.statsLocked()
}

func (s *Server) statsLocked() Stats {
	byVerb := make(map[string]int, len(s.byVerb))
	for k, v := range s.byVerb {
		byVerb[k] = v
	}
	byMsgID := make(map[string]map[string]int, len(s.byMsgID))
	for id, m := range s.byMsgID {
		cp := make(map[string]int, len(m))
		for k, v := range m {
			cp[k] = v
		}
		byMsgID[id] = cp
	}
	asks := make([]Ask, len(s.asks))
	for i, a := range s.asks {
		asks[i] = *a
	}
	return Stats{
		LiveConnections:    s.live,
		PeakConnections:    s.peak,
		TotalConnections:   s.total,
		RefusedConnections: s.refused,
		ByVerb:             byVerb,
		ByMsgID:            byMsgID,
		BytesSent:          s.bytesSent.Load(),
		Asks:               asks,
	}
}

// ResetStats starts the counts again; the peak starts from the connections open now.
func (s *Server) ResetStats() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.peak, s.total, s.refused = s.live, 0, 0
	s.byVerb = map[string]int{}
	s.byMsgID = map[string]map[string]int{}
	s.bytesSent.Store(0)
	s.asks = nil
	s.notifyLocked()
}

// Wait returns once cond holds for the counts, checked again on every connection and every ask, or ctx's error.
func (s *Server) Wait(ctx context.Context, cond func(Stats) bool) error {
	for {
		s.mu.Lock()
		ok, ch := cond(s.statsLocked()), s.changed
		s.mu.Unlock()
		if ok {
			return nil
		}
		select {
		case <-ch:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (s *Server) notifyLocked() {
	close(s.changed)
	s.changed = make(chan struct{})
}

func (s *Server) acceptLoop() {
	defer s.wg.Done()
	for {
		conn, err := s.ln.Accept()
		if err != nil {
			return
		}
		cs := &connState{id: s.connSeq.Add(1), conn: conn, gone: make(chan struct{})}
		over, ok := s.count(cs)
		if !ok {
			conn.Close()
			return
		}
		s.wg.Add(1)
		go s.handleConn(cs, over)
	}
}

// count adds a connection to the live ones and says whether it is one over the limit; ok is false once the provider is
// closed. Connections are counted in the order they came.
func (s *Server) count(cs *connState) (over, ok bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	// A client that closed one connection before it opened this one holds one, even if that end was not read here yet.
	// The kernel may be a moment behind too, so what looks like one more than ever is looked at again.
	for try := 0; ; try++ {
		for _, other := range s.conns {
			if other.counted && clientClosed(other.conn) {
				s.uncountLocked(other)
			}
		}
		more := s.live >= s.peak || (s.maxConnections > 0 && s.live >= s.maxConnections)
		if !more || try == 20 {
			break
		}
		s.mu.Unlock()
		time.Sleep(time.Millisecond)
		s.mu.Lock()
	}
	select {
	case <-s.closed:
		return false, false
	default:
	}
	s.conns[cs.id] = cs
	cs.counted = true
	s.live++
	s.total++
	s.peak = max(s.peak, s.live)
	over = s.maxConnections > 0 && s.live > s.maxConnections
	if over {
		s.refused++
	}
	s.notifyLocked()
	return over, true
}

type connState struct {
	id          int64
	conn        net.Conn
	counted     bool          // among the live ones; under Server.mu
	gone        chan struct{} // the client closed its side
	user        string
	authed      bool
	nextWriteAt time.Time
}

// command is one line a client sent.
type command struct {
	words []string
	verb  string
	at    time.Time
	ask   *Ask // for STAT, HEAD, BODY and ARTICLE
}

// maxWaitingCommands is how many commands of one connection may wait for their answer: more than any client pipelines.
const maxWaitingCommands = 1024

func (s *Server) handleConn(cs *connState, over bool) {
	defer s.wg.Done()
	raw := cs.conn
	defer raw.Close()
	// Counted out before it is closed: a client that opens another once it sees the end is not counted twice.
	defer func() {
		s.mu.Lock()
		delete(s.conns, cs.id)
		s.uncountLocked(cs)
		s.mu.Unlock()
	}()

	if over {
		_ = s.write(cs, []byte("502 too many connections\r\n"))
		return
	}
	if s.write(cs, []byte("200 fake provider ready\r\n")) != nil {
		return
	}

	// Commands are read apart from the answers, so a client that goes away is seen at once, even during a silence.
	commands := make(chan command, maxWaitingCommands)
	answered := make(chan struct{})
	defer close(answered)
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer close(cs.gone)
		defer close(commands)
		br := bufio.NewReaderSize(raw, 16*1024)
		for {
			line, err := br.ReadString('\n')
			if words := strings.Fields(line); len(words) > 0 {
				select {
				case commands <- s.command(cs, words):
				case <-answered:
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()

	for {
		select {
		case c, ok := <-commands:
			if !ok || !s.dispatch(cs, c) {
				return
			}
		case <-s.closed:
			return
		}
	}
}

func (s *Server) uncountLocked(cs *connState) {
	if cs.counted {
		cs.counted = false
		s.live--
		s.notifyLocked()
	}
}

// command counts an article command as it comes in, before those ahead of it are answered.
func (s *Server) command(cs *connState, words []string) command {
	c := command{words: words, verb: strings.ToUpper(words[0]), at: time.Now()}
	if okCodes[c.verb] == 0 || len(words) < 2 {
		return c
	}
	c.ask = &Ask{Time: c.at, Conn: cs.id, Verb: c.verb, MsgID: stripBrackets(words[1])}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.byVerb[c.verb]++
	m := s.byMsgID[c.ask.MsgID]
	if m == nil {
		m = map[string]int{}
		s.byMsgID[c.ask.MsgID] = m
	}
	m[c.verb]++
	s.asks = append(s.asks, c.ask)
	s.notifyLocked()
	return c
}

func (s *Server) write(cs *connState, data []byte) error {
	n, err := cs.conn.Write(data)
	s.bytesSent.Add(int64(n))
	return err
}

// waitUntil is false when the connection or the provider closed first.
func (s *Server) waitUntil(cs *connState, at time.Time) bool { return s.waitFor(cs, time.Until(at)) }

func (s *Server) waitFor(cs *connState, d time.Duration) bool {
	if d <= 0 {
		return true
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-cs.gone:
	case <-s.closed:
	}
	return false
}

// dispatch answers one command; false ends the connection.
func (s *Server) dispatch(cs *connState, c command) bool {
	parts := c.words
	reply := func(r string) bool { return s.write(cs, []byte(r)) == nil }
	switch c.verb {
	case "AUTHINFO":
		switch {
		case len(parts) < 3:
			return reply("501 syntax error\r\n")
		case strings.EqualFold(parts[1], "USER"):
			cs.user = parts[2]
			return reply("381 password required\r\n")
		case strings.EqualFold(parts[1], "PASS"):
			s.mu.Lock()
			s.byVerb["AUTHINFO"]++
			wantU, wantP := s.username, s.password
			s.notifyLocked()
			s.mu.Unlock()
			cs.authed = (wantU == "" && wantP == "") || (cs.user == wantU && parts[2] == wantP)
			if cs.authed {
				return reply("281 authentication accepted\r\n")
			}
			return reply("481 authentication failed\r\n")
		default:
			return reply("501 syntax error\r\n")
		}
	case "CAPABILITIES":
		return reply("101 capability list\r\nVERSION 2\r\nREADER\r\nAUTHINFO USER\r\n.\r\n")
	case "MODE":
		return reply("200 posting prohibited\r\n")
	case "DATE":
		return reply("111 " + time.Now().UTC().Format("20060102150405") + "\r\n")
	case "GROUP":
		return reply("211 0 0 0 " + strings.Join(parts[1:], " ") + "\r\n")
	case "QUIT":
		reply("205 bye\r\n")
		return false
	case "STAT", "HEAD", "BODY", "ARTICLE":
		if c.ask == nil {
			return reply("501 syntax error\r\n")
		}
		return s.article(cs, c.ask)
	default:
		return reply("500 command not recognized\r\n")
	}
}

func (s *Server) finishAsk(ask *Ask, code int, firstByte time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	ask.Code, ask.FirstByteAt, ask.DoneAt = code, firstByte, time.Now()
	s.notifyLocked()
}

func (s *Server) takeFault(msgid, verb string) (Fault, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e := s.faults[msgid]
	if e == nil || !e.fault.appliesTo(verb) || (e.fault.Times > 0 && e.uses >= e.fault.Times) {
		return Fault{}, false
	}
	e.uses++
	return e.fault, true
}

func (s *Server) lookup(msgid string) ([]byte, bool) {
	s.mu.Lock()
	body, ok := s.articles[msgid]
	s.mu.Unlock()
	if ok || s.articlesDir == "" || msgid == "" || strings.ContainsAny(msgid, `/\`) || msgid == "." || msgid == ".." {
		return body, ok
	}
	data, err := os.ReadFile(filepath.Join(s.articlesDir, msgid))
	if err != nil {
		return nil, false
	}
	return ensureDotStuffed(data), true
}

var okCodes = map[string]int{"STAT": 223, "HEAD": 221, "BODY": 222, "ARTICLE": 220}

// article answers STAT, HEAD, BODY or ARTICLE; false ends the connection.
func (s *Server) article(cs *connState, ask *Ask) bool {
	verb, msgid, t0 := ask.Verb, ask.MsgID, ask.Time
	answer := func(code int, data []byte) bool {
		fb := time.Now()
		if s.write(cs, data) != nil {
			return false
		}
		s.finishAsk(ask, code, fb)
		return true
	}

	s.mu.Lock()
	needAuth := s.username != "" || s.password != ""
	delay := s.answerDelay
	s.mu.Unlock()
	if needAuth && !cs.authed {
		return answer(480, []byte("480 authentication required\r\n"))
	}

	f, faulty := s.takeFault(msgid, verb)
	if faulty && f.Silent {
		select {
		case <-cs.gone:
		case <-s.closed:
		}
		return false
	}
	if faulty && f.Delay > 0 {
		delay = f.Delay
	}
	body := verb == "BODY" || verb == "ARTICLE"
	// A split answer keeps its own clock for the first chunk.
	if !(faulty && f.Split != nil && !f.Split.StatusSeparate && body) && !s.waitUntil(cs, t0.Add(delay)) {
		return false
	}

	switch {
	case faulty && f.CloseBeforeAnswer:
		return false
	case faulty && f.Code != 0:
		return answer(f.Code, []byte(f.statusLine()))
	case faulty && f.BodyMissing:
		return answer(430, []byte("430 no such article\r\n"))
	}
	stored, ok := s.lookup(msgid)
	if !ok {
		return answer(430, []byte("430 no such article\r\n"))
	}

	code := okCodes[verb]
	status := fmt.Appendf(nil, "%d 0 <%s>\r\n", code, msgid)
	headers := fmt.Appendf(nil, "Message-ID: <%s>\r\nFrom: poster <poster@example.invalid>\r\nNewsgroups: alt.binaries.test\r\nSubject: test article\r\n", msgid)
	switch verb {
	case "STAT":
		return answer(code, status)
	case "HEAD":
		return answer(code, append(append(status, headers...), ".\r\n"...))
	}
	payload := stored
	if verb == "ARTICLE" {
		payload = append(append(headers, "\r\n"...), stored...)
	}

	if faulty && f.CloseMidBody != 0 {
		cut := f.CloseMidBody
		if cut < 0 {
			cut = len(payload) / 2
		}
		cut = min(cut, len(payload)-1)
		_ = s.write(cs, append(status, payload[:cut]...))
		return false
	}

	fb := time.Now()
	if faulty && f.Split != nil {
		sp := f.Split
		cut := min(max(0, sp.At), len(payload))
		if sp.StatusSeparate {
			if s.write(cs, status) != nil || !s.waitUntil(cs, t0.Add(sp.FirstDelay)) || s.write(cs, payload[:cut]) != nil {
				return false
			}
		} else {
			if !s.waitUntil(cs, t0.Add(sp.FirstDelay)) {
				return false
			}
			fb = time.Now()
			if s.write(cs, append(status, payload[:cut]...)) != nil {
				return false
			}
		}
		if !s.waitFor(cs, sp.RestDelay) || !s.send(cs, payload[cut:]) {
			return false
		}
	} else {
		// The status line and the body's start go out together, as from a real provider; the rest is not copied.
		cut := min(len(payload), 4096)
		if !s.send(cs, append(status, payload[:cut]...)) || !s.send(cs, payload[cut:]) {
			return false
		}
	}
	s.finishAsk(ask, code, fb)
	return true
}

// send writes data at the provider's speed limits.
func (s *Server) send(cs *connState, data []byte) bool {
	s.mu.Lock()
	perConn, total := s.bytesPerSecPerConn, s.bytesPerSecTotal
	s.mu.Unlock()
	if perConn <= 0 && total <= 0 {
		return s.write(cs, data) == nil
	}

	// Chunks of about 20 ms at the lower limit keep the pace even.
	step := 32 * 1024
	for _, limit := range []int64{perConn, total} {
		if limit > 0 {
			step = min(step, int(limit/50))
		}
	}
	step = max(step, 1024)

	for len(data) > 0 {
		n := min(step, len(data))
		chunk := data[:n]
		data = data[n:]

		now := time.Now()
		var until time.Time
		if perConn > 0 {
			cs.nextWriteAt = later(now, cs.nextWriteAt).Add(time.Duration(int64(n) * int64(time.Second) / perConn))
			until = cs.nextWriteAt
		}
		if total > 0 {
			s.rateMu.Lock()
			s.totalNextTime = later(now, s.totalNextTime).Add(time.Duration(int64(n) * int64(time.Second) / total))
			until = later(until, s.totalNextTime)
			s.rateMu.Unlock()
		}
		if s.write(cs, chunk) != nil || !s.waitUntil(cs, until) {
			return false
		}
	}
	return true
}

func later(a, b time.Time) time.Time {
	if b.After(a) {
		return b
	}
	return a
}

func stripBrackets(s string) string {
	return strings.TrimSuffix(strings.TrimPrefix(s, "<"), ">")
}
