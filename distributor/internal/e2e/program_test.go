//go:build e2e

// Package e2e tests the whole program: built, run as a process between a fake provider and a client like AltMount's,
// and driven over its socket as Codename: Kaiju does.
package e2e

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/fakeprovider"
	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/settings"
)

// Everything that must never be seen in a log or an answer of the program holds this mark: the logins and Message-IDs.
const secretMark = "zqsecret"

var (
	providerLogin = api.Login{Username: secretMark + "-provider", Password: secretMark + "-provider-pw"}
	altmountLogin = api.Login{Username: secretMark + "-altmount", Password: secretMark + "-altmount-pw"}
	kaijuLogin    = api.Login{Username: secretMark + "-kaiju", Password: secretMark + "-kaiju-pw"}
)

// deadline is the test's own end, far past what it needs on a slow machine.
func deadline(t testing.TB) context.Context {
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

// film is a made-up film: the bytes of each piece follow from its seed and place.
type film struct {
	name string
	ids  []string
	size int // of a piece
	seed uint64
}

func newFilm(name string, pieces, size int) *film {
	f := &film{name: name, size: size}
	for _, b := range []byte(name) {
		f.seed = f.seed*31 + uint64(b)
	}
	for i := range pieces {
		f.ids = append(f.ids, fmt.Sprintf("%s.%d@%s.invalid", name, i, secretMark))
	}
	return f
}

func (f *film) piece(i int) []byte {
	var seed [32]byte
	binary.LittleEndian.PutUint64(seed[:], f.seed)
	binary.LittleEndian.PutUint64(seed[8:], uint64(i))
	b := make([]byte, f.size)
	_, _ = rand.NewChaCha8(seed).Read(b)
	return b
}

func (f *film) article(i int) []byte {
	return fakeprovider.YEnc(f.piece(i), f.name+".mkv", i+1, int64(i)*int64(f.size), int64(len(f.ids))*int64(f.size))
}

func (f *film) addTo(srv *fakeprovider.Server) {
	for i, id := range f.ids {
		srv.AddArticle(id, f.article(i))
	}
}

func (f *film) check(i int, body []byte) error {
	got, meta, err := fakeprovider.DecodeYEnc(body)
	if err != nil {
		return fmt.Errorf("piece %d of %s: %w", i, f.name, err)
	}
	if meta.Part != i+1 || !bytes.Equal(got, f.piece(i)) {
		return fmt.Errorf("piece %d of %s has other bytes (part %d)", i, f.name, meta.Part)
	}
	return nil
}

// places are the numbers from..to-1.
func places(from, to int) []int {
	var out []int
	for i := from; i < to; i++ {
		out = append(out, i)
	}
	return out
}

// copyOf registers f for AltMount with these places as its first pieces.
func copyOf(f *film, first ...int) api.CopyCheck {
	c := api.CopyCheck{ID: f.name, Backend: "altmount", Pieces: f.ids}
	for _, i := range first {
		c.FirstPieces = append(c.FirstPieces, f.ids[i])
	}
	return c
}

func startProvider(t testing.TB, opts fakeprovider.Options, films ...*film) *fakeprovider.Server {
	t.Helper()
	opts.Username, opts.Password = providerLogin.Username, providerLogin.Password
	srv := fakeprovider.Start(t, opts)
	for _, f := range films {
		f.addTo(srv)
	}
	return srv
}

// binDir holds the program, built once by the first test that runs it.
var binDir string

var build = sync.OnceValues(func() (string, error) {
	var err error
	if binDir, err = os.MkdirTemp("", "kd-bin"); err != nil {
		return "", err
	}
	bin := filepath.Join(binDir, "kaiju-distributor")
	if out, err := exec.Command("go", "build", "-o", bin, "kaiju/distributor/cmd/kaiju-distributor").CombinedOutput(); err != nil {
		return "", fmt.Errorf("%w\n%s", err, out)
	}
	return bin, nil
})

func TestMain(m *testing.M) {
	code := m.Run()
	if binDir != "" {
		os.RemoveAll(binDir)
	}
	os.Exit(code)
}

type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// program is a running kaiju-distributor.
type program struct {
	t               testing.TB
	ctx             context.Context
	socket          string
	altmount, kaiju string // the doors
	cmd             *exec.Cmd
	stdin           io.Closer // open for as long as the program is to run
	log             *lockedBuffer
	http            *http.Client
	exited          chan struct{} // closed at its end, with exit set
	exit            error
	killed          bool
	altmountConns   int    // what the last configure said AltMount may open
	providerAddr    string // never to be seen in its log
}

// pickedAddrs holds every address freeAddr gave: a test can count on one long before anything listens there, so it is
// given to nobody else.
var pickedAddrs sync.Map

// freeAddr is an address nobody listens on, never the same one twice. Its port is below those the kernel gives out by
// itself, or a connection of this very test could take it before the program does.
func freeAddr(t testing.TB) string {
	t.Helper()
	for range 100 {
		addr := fmt.Sprintf("127.0.0.1:%d", 15000+rand.N(15000))
		if ln, err := net.Listen("tcp", addr); err == nil {
			_ = ln.Close()
			if _, again := pickedAddrs.LoadOrStore(addr, true); !again {
				return addr
			}
		}
	}
	t.Fatal("no free port")
	return ""
}

func startProgram(t testing.TB, ctx context.Context) *program {
	t.Helper()
	return startProgramAt(t, ctx, func() string { return freeAddr(t) })
}

// startProgramAt starts the program with its doors where pick says, AltMount's first. An address can be taken between
// its pick and the program's start: then it picks two others.
func startProgramAt(t testing.TB, ctx context.Context, pick func() string) *program {
	t.Helper()
	dir, err := os.MkdirTemp("", "kd") // a socket's path must be short
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	var p *program
	for range 10 {
		p = &program{t: t, ctx: ctx, socket: filepath.Join(dir, "s"), altmount: pick(), kaiju: pick()}
		if p.start() {
			return p
		}
	}
	t.Fatalf("a door's port was taken at every start; the last log:\n%s", p.log)
	return nil
}

// startAgain is a new process in the place of one that died: the same socket and doors, and nothing else of it.
func (p *program) startAgain() *program {
	p.t.Helper()
	next := &program{t: p.t, ctx: p.ctx, socket: p.socket, altmount: p.altmount, kaiju: p.kaiju}
	if !next.start() {
		p.t.Fatalf("a door's port was taken before the restart; the log:\n%s", next.log)
	}
	return next
}

// portTaken is in the log of a program that ended because another had a door's port.
var portTaken = regexp.MustCompile(`failed to open \w+ door.*address already in use`)

// start returns true once the program said it is ready, and false when it ended because a door's port was taken.
func (p *program) start() bool {
	p.t.Helper()
	bin, err := build()
	if err != nil {
		p.t.Fatalf("build the program: %v", err)
	}
	p.cmd = exec.Command(bin, "-socket", p.socket, "-altmount", p.altmount, "-kaiju", p.kaiju)
	p.log = &lockedBuffer{}
	p.cmd.Stderr = p.log
	if p.stdin, err = p.cmd.StdinPipe(); err != nil {
		p.t.Fatal(err)
	}
	out, err := p.cmd.StdoutPipe()
	if err != nil {
		p.t.Fatal(err)
	}
	if err := p.cmd.Start(); err != nil {
		p.t.Fatal(err)
	}
	p.exited = make(chan struct{})
	ready := make(chan string, 1)
	go func() {
		r := bufio.NewReader(out)
		line, _ := r.ReadString('\n')
		ready <- line
		_, _ = io.Copy(io.Discard, r)
		p.exit = p.cmd.Wait()
		close(p.exited)
	}()
	p.http = &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", p.socket)
		},
	}}
	var line string
	select {
	case line = <-ready:
	case <-p.ctx.Done():
	}
	if line == "" { // it closed its output, so it is ending: its log is whole once it has
		select {
		case <-p.exited:
			if p.cmd.ProcessState.ExitCode() == 1 && portTaken.MatchString(p.log.String()) {
				return false
			}
		case <-p.ctx.Done():
		}
	}
	p.t.Cleanup(p.stop) // only now: to stop, an end for a taken port is a failure
	if line != "ready\n" {
		p.t.Fatalf("the program said %q, want ready; its log:\n%s", line, p.log)
	}
	return true
}

// stop ends the program as Codename: Kaiju's own end does, by closing its standard input, and reads its log for secrets.
func (p *program) stop() {
	p.http.CloseIdleConnections()
	if !p.killed {
		p.stdin.Close()
		select {
		case <-p.exited:
			if p.exit != nil {
				p.t.Errorf("the program ended with %v; its log:\n%s", p.exit, p.log)
			}
		case <-time.After(30 * time.Second):
			p.t.Errorf("the program still ran 30 s after its standard input closed")
			p.kill()
		}
	}
	log := p.log.String()
	for _, secret := range []string{secretMark, p.providerAddr} {
		if secret != "" && strings.Contains(log, secret) {
			p.t.Errorf("the program's log holds a login, a Message-ID or the provider's address:\n%s", log)
		}
	}
}

// kill ends the program at once, as a crash does.
func (p *program) kill() {
	p.killed = true
	_ = p.cmd.Process.Kill()
	<-p.exited
}

// send makes one call to the socket; the caller closes the answer's body.
func (p *program) send(ctx context.Context, method, path string, body any) (*http.Response, error) {
	var raw io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		raw = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://distributor"+path, raw)
	if err != nil {
		return nil, err
	}
	return p.http.Do(req)
}

// call is send for a call answered at once: it wants that status, and reads the answer into out when there is one.
func (p *program) call(method, path string, body any, status int, out any) {
	p.t.Helper()
	resp, err := p.send(p.ctx, method, path, body)
	if err != nil {
		p.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		p.t.Fatalf("%s %s: %v", method, path, err)
	}
	if strings.Contains(string(raw), secretMark) {
		p.t.Errorf("%s %s: the answer holds a login or a Message-ID: %s", method, path, raw)
	}
	if resp.StatusCode != status {
		p.t.Fatalf("%s %s was answered %d %s, want %d", method, path, resp.StatusCode, raw, status)
	}
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			p.t.Fatalf("%s %s: %v in %s", method, path, err, raw)
		}
	}
}

// patient are the default settings with the longest time for a copy, so a slow machine does not make a copy slow.
func patient() settings.Settings {
	s := settings.Default()
	s.SlowCopy = 10
	return s
}

func (p *program) configure(pr nntp.Provider, plan int, s settings.Settings) {
	p.t.Helper()
	p.providerAddr = net.JoinHostPort(pr.Host, fmt.Sprint(pr.Port))
	var got api.Configured
	p.call("PUT", "/v1/config", api.Config{
		Provider: pr, Plan: plan, Settings: s,
		Backends: map[string]api.Login{"altmount": altmountLogin, "kaiju": kaijuLogin},
	}, http.StatusOK, &got)
	_, share := s.Split(plan)
	if want := max(2, share); got.AltMountConnections != want {
		p.t.Errorf("AltMount is to open %d connections at a plan of %d, want %d", got.AltMountConnections, plan, want)
	}
	p.altmountConns = max(2, share)
}

func (p *program) health() api.Health {
	p.t.Helper()
	var h api.Health
	p.call("GET", "/v1/health", nil, http.StatusOK, &h)
	return h
}

func (p *program) playing(id string, on bool) {
	p.t.Helper()
	p.call("POST", "/v1/copies/"+id+"/playing", api.Playing{Playing: on}, http.StatusNoContent, nil)
}

// client is AltMount at its door, with as many connections as it was told to open.
func (p *program) client() *client {
	return &client{addr: p.altmount, login: altmountLogin, conns: p.altmountConns, inflight: 10, attempt: altmountAttempt}
}

// code asks one line at AltMount's door, on a connection of its own.
func (p *program) code(line string) int {
	p.t.Helper()
	c, err := dialLogin(p.ctx, p.altmount, altmountLogin)
	if err != nil {
		p.t.Fatal(err)
	}
	defer c.raw.Close()
	code, err := c.ask(line)
	if err != nil {
		p.t.Fatalf("%.5s...: %v", line, err)
	}
	return code
}

// check is a copy's check under way: its events come on the channel, closed at the check's end.
type check struct {
	events <-chan api.Event
	stop   context.CancelFunc
}

func (p *program) check(c api.CopyCheck) check {
	p.t.Helper()
	ctx, stop := context.WithCancel(p.ctx)
	resp, err := p.send(ctx, "POST", "/v1/copies", c)
	if err != nil {
		stop()
		p.t.Fatalf("check %s: %v", c.ID, err)
	}
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		stop()
		p.t.Fatalf("check %s was answered %d %s", c.ID, resp.StatusCode, raw)
	}
	events := make(chan api.Event, 16)
	go func() {
		defer close(events)
		defer resp.Body.Close()
		for dec := json.NewDecoder(resp.Body); ; {
			var ev api.Event
			if dec.Decode(&ev) != nil {
				return
			}
			events <- ev
		}
	}()
	return check{events: events, stop: stop}
}

// ends are the types of all events of a check, and the last event.
func (c check) ends() (types string, last api.Event) {
	defer c.stop()
	var all []string
	for ev := range c.events {
		all = append(all, ev.Type)
		last = ev
	}
	return strings.Join(all, " "), last
}

// opensGate checks a copy and wants it through the gate.
func (p *program) opensGate(c api.CopyCheck) {
	p.t.Helper()
	if types, last := p.check(c).ends(); types != "send gate" {
		p.t.Fatalf("check of %s: %q, the last %+v; want send, then gate", c.ID, types, last)
	}
}

// idle waits until the provider has answered everything it was asked.
func (p *program) idle() {
	p.t.Helper()
	for {
		var h api.Health
		p.call("GET", "/v1/health", nil, http.StatusOK, &h)
		if h.Pool.Busy == 0 && h.Pool.Waiting == 0 {
			return
		}
		select {
		case <-time.After(5 * time.Millisecond):
		case <-p.ctx.Done():
			p.t.Fatalf("still at work: %+v", h.Pool)
		}
	}
}

// readAll reads f through AltMount's door and wants every byte right.
func (p *program) readAll(f *film) []answer {
	p.t.Helper()
	answers, err := p.client().read(p.ctx, f, places(0, len(f.ids)))
	if err != nil {
		p.t.Fatal(err)
	}
	return answers
}

// keepReading reads f over and over until stop, which ends with the pass then under way and gives its error.
func (p *program) keepReading(f *film) (stop func() error) {
	quit, ended := make(chan struct{}), make(chan error, 1)
	c := p.client()
	go func() {
		for {
			if _, err := c.read(p.ctx, f, places(0, len(f.ids))); err != nil {
				ended <- err
				return
			}
			select {
			case <-quit:
				ended <- nil
				return
			default:
			}
		}
	}()
	return func() error {
		close(quit)
		return <-ended
	}
}
