package upstream

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"log/slog"
	"math/big"
	"net"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/settings"
)

const (
	testUser = "some-user"
	testPass = "some-secret"
)

// provider is a scripted Usenet server, the judge of what really went over the connections. A piece is named for what
// it is: "gone..." gets a 430, and "ahead..." may not share a pipeline with anything else.
type provider struct {
	t testing.TB
	// The script; what is nil goes well.
	greeting func(conn int) string
	password func(conn int) string
	reply    func(s *session, a ask) string // all of the answer; "" when the script closed the connection

	wg       sync.WaitGroup
	mu       sync.Mutex
	sessions []*session // those open now
	opened   int
	peak     int
	asks     []ask
	openedAt []time.Time
}

type ask struct {
	conn int
	host string
	verb string
	id   string
}

type session struct {
	*provider
	nc   net.Conn
	conn int
	host string
	gone chan struct{} // closed when the client hung up

	open []ask // asked and not answered, guarded by provider.mu
}

func (p *provider) serve(nc net.Conn, host string) {
	p.mu.Lock()
	p.opened++
	s := &session{provider: p, nc: nc, conn: p.opened, host: host, gone: make(chan struct{})}
	p.sessions = append(p.sessions, s)
	p.peak = max(p.peak, len(p.sessions))
	p.openedAt = append(p.openedAt, time.Now())
	p.mu.Unlock()

	todo := make(chan ask, 1000)
	p.wg.Go(func() { s.read(todo) })
	s.answer(todo)
	s.hangUp()
}

// hangUp counts the session out before the client can know.
func (s *session) hangUp() {
	s.mu.Lock()
	s.sessions = slices.DeleteFunc(s.sessions, func(o *session) bool { return o == s })
	s.mu.Unlock()
	_ = s.nc.Close()
}

func (s *session) read(todo chan<- ask) {
	defer close(todo)
	defer close(s.gone)
	defer s.hangUp()
	in := bufio.NewScanner(s.nc)
	for in.Scan() {
		verb, rest, _ := strings.Cut(in.Text(), " ")
		a := ask{conn: s.conn, host: s.host, verb: verb, id: strings.Trim(rest, "<>")}
		if verb == "STAT" || verb == "HEAD" || verb == "BODY" || verb == "ARTICLE" {
			s.mu.Lock()
			if len(s.open) > 0 {
				first := s.open[0]
				if (first.verb == "STAT") != (verb == "STAT") {
					s.t.Errorf("%s of %s shares a pipeline with %s of %s", verb, a.id, first.verb, first.id)
				}
				if strings.HasPrefix(first.id, "ahead") != strings.HasPrefix(a.id, "ahead") {
					s.t.Errorf("%s shares a pipeline with %s", a.id, first.id)
				}
			}
			s.open = append(s.open, a)
			s.asks = append(s.asks, a)
			s.mu.Unlock()
		}
		todo <- a
	}
}

func (s *session) answer(todo <-chan ask) {
	say := func(line string) bool { _, err := s.nc.Write([]byte(line)); return err == nil }
	greeting := "200 welcome\r\n"
	if s.greeting != nil {
		greeting = s.greeting(s.conn)
	}
	if !strings.HasPrefix(greeting, "200") {
		s.mu.Lock()
		s.sessions = slices.DeleteFunc(s.sessions, func(o *session) bool { return o == s })
		s.mu.Unlock()
		say(greeting)
		return
	}
	if !say(greeting) {
		return
	}
	for a := range todo {
		switch a.verb {
		case "AUTHINFO":
			reply := "381 go on\r\n"
			if what, word, _ := strings.Cut(a.id, " "); what == "PASS" {
				reply = "281 welcome\r\n"
				if s.password != nil {
					reply = s.password(s.conn)
				} else if word != testPass {
					reply = "481 no such login: " + word + "\r\n"
				}
			}
			if !say(reply) {
				return
			}
		case "QUIT":
			s.mu.Lock()
			s.sessions = slices.DeleteFunc(s.sessions, func(o *session) bool { return o == s })
			s.mu.Unlock()
			say("205 goodbye\r\n")
			return
		default:
			var reply string
			if s.reply != nil {
				reply = s.reply(s, a)
			} else {
				reply = stock(a)
			}
			if reply == "" {
				return
			}
			s.mu.Lock()
			s.open = s.open[1:]
			s.mu.Unlock()
			if !say(reply) {
				return
			}
		}
	}
}

// stock is the answer when nothing is wrong.
func stock(a ask) string {
	switch {
	case strings.HasPrefix(a.id, "gone"):
		return "430 no such article\r\n"
	case a.verb == "STAT":
		return "223 0 <" + a.id + ">\r\n"
	case a.verb == "HEAD":
		return "221 0 <" + a.id + ">\r\n" + pieceOf(a.id)
	case a.verb == "ARTICLE":
		return "220 0 <" + a.id + ">\r\n" + pieceOf(a.id)
	}
	return "222 0 <" + a.id + ">\r\n" + pieceOf(a.id)
}

// pieceOf is a small piece only this id has.
func pieceOf(id string) string { return "..piece\r\n" + id + "\r\n.\r\n" }

// dial connects the pool without a network, so that a test can run in a synctest bubble.
func (p *provider) dial(_ context.Context, pr nntp.Provider) (net.Conn, error) {
	client, server := net.Pipe()
	p.wg.Go(func() { p.serve(server, pr.Host) })
	return client, nil
}

// listen serves on a real port until the test ends.
func (p *provider) listen(withTLS bool) nntp.Provider { return p.listenWith(withTLS, p.serve) }

func (p *provider) listenWith(withTLS bool, serve func(nc net.Conn, host string)) nntp.Provider {
	p.t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		p.t.Fatal(err)
	}
	addr := ln.Addr().(*net.TCPAddr)
	if withTLS {
		ln = tls.NewListener(ln, &tls.Config{Certificates: []tls.Certificate{selfSigned(p.t)}})
	}
	p.t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			nc, err := ln.Accept()
			if err != nil {
				return
			}
			go serve(nc, "")
		}
	}()
	return nntp.Provider{Host: addr.IP.String(), Port: addr.Port, TLS: withTLS, Username: testUser, Password: testPass}
}

func selfSigned(t testing.TB) tls.Certificate {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	form := &x509.Certificate{SerialNumber: big.NewInt(1), NotAfter: time.Now().Add(time.Hour), IPAddresses: []net.IP{net.IPv4(127, 0, 0, 1)}}
	der, err := x509.CreateCertificate(rand.Reader, form, form, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

func (p *provider) asked() []ask {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.asks)
}

// timesAsked is how often the provider was asked for this piece.
func (p *provider) timesAsked(id string) int {
	n := 0
	for _, a := range p.asked() {
		if a.id == id {
			n++
		}
	}
	return n
}

func (p *provider) counts() (live, peak, opened int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.sessions), p.peak, p.opened
}

// pipelines is how many requests wait on each connection whose work is for pieces of this name, the longest first.
func (p *provider) pipelines(name string) []int {
	p.mu.Lock()
	defer p.mu.Unlock()
	var n []int
	for _, s := range p.sessions {
		if len(s.open) > 0 && strings.HasPrefix(s.open[0].id, name) {
			n = append(n, len(s.open))
		}
	}
	slices.SortFunc(n, func(a, b int) int { return b - a })
	return n
}

// heads are the pieces next to be answered on the connections whose work is for pieces of this name.
func (p *provider) heads(name string) []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	var ids []string
	for _, s := range p.sessions {
		if len(s.open) > 0 && strings.HasPrefix(s.open[0].id, name) {
			ids = append(ids, s.open[0].id)
		}
	}
	return ids
}

// gate holds back answers until the test lets them go.
type gate struct {
	mu   sync.Mutex
	open map[string]chan struct{}
}

func (g *gate) of(id string) chan struct{} {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.open == nil {
		g.open = map[string]chan struct{}{}
	}
	if g.open[id] == nil {
		g.open[id] = make(chan struct{})
	}
	return g.open[id]
}

func (g *gate) letGo(ids ...string) {
	for _, id := range ids {
		select {
		case <-g.of(id):
		default:
			close(g.of(id))
		}
	}
}

// reply answers well, but only once the piece is let go.
func (g *gate) reply(s *session, a ask) string {
	select {
	case <-g.of(a.id):
		return stock(a)
	case <-s.gone:
		return ""
	}
}

// slow answers well after a while.
func slow(d time.Duration) func(*session, ask) string {
	return func(_ *session, a ask) string {
		time.Sleep(d)
		return stock(a)
	}
}

var home = nntp.Provider{Host: "news.example", Port: 119, Username: testUser, Password: testPass}

// start is a pool on this provider, without a network, past its first login.
func (p *provider) start(t *testing.T, plan int, set settings.Settings) *Pool {
	pool := p.pool(t)
	pool.Configure(home, plan, set)
	pastFirstLogin(pool)
	return pool
}

// pastFirstLogin: the pool opens what it needs at once, as after a good answer.
func pastFirstLogin(pool *Pool) {
	pool.mu.Lock()
	defer pool.mu.Unlock()
	pool.works = true
}

// pool is one without its settings yet.
func (p *provider) pool(t *testing.T) *Pool {
	pool := New(slog.New(slog.DiscardHandler))
	pool.dial = p.dial
	t.Cleanup(func() {
		pool.Close()
		p.wg.Wait()
	})
	return pool
}

func isDone(p *nntp.Pending) bool {
	select {
	case <-p.Done():
		return true
	default:
		return false
	}
}

func answerOf(p *nntp.Pending) nntp.Answer {
	<-p.Done()
	return p.Answer()
}

// wantGood waits for the answers and checks that each is the piece's own.
func wantGood(t testing.TB, asked ...*nntp.Pending) {
	t.Helper()
	for _, p := range asked {
		a := answerOf(p)
		if !a.Present() || a.Code != 223 && string(a.Body) != pieceOf(a.MsgID) {
			t.Errorf("%s: code %d, reason %q, body %q", a.MsgID, a.Code, a.Reason, a.Body)
		}
	}
}
