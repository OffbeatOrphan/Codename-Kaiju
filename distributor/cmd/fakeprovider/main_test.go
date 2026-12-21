package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kaiju/distributor/internal/fakeprovider"
)

// The test binary is the program too, so the tests run it as its caller does.
func TestMain(m *testing.M) {
	switch os.Getenv("FAKEPROVIDER_TEST_RUN") {
	case "program":
		main()
		return
	case "other line": // a program that says something else first, and runs on
		fmt.Fprintln(os.Stderr, "hello from port 1")
		time.Sleep(time.Minute)
		return
	}
	os.Exit(m.Run())
}

const (
	latePiece = "p1.late@exam.invalid"
	dropPiece = "p2.drop@exam.invalid"
	goodPiece = "p3.good@exam.invalid"
	// examFaults is -faults word for word as the exam with the real AltMount passes it (distributor/exam/provider.go).
	examFaults = `{"per_article_delay_sec":{"` + latePiece + `":0.4},"disconnect_mid_body":{"` + dropPiece + `":32768}}`
)

// examStats is what that exam reads from GET /stats.
type examStats struct {
	PeakConnections int            `json:"peak_connections"`
	TotalStats      int            `json:"total_stats"`
	TotalBodies     int            `json:"total_bodies"`
	BodyCounts      map[string]int `json:"body_counts"`
}

type provider struct {
	addr, stats string
	cmd         *exec.Cmd
	exited      chan error
}

// startAsExam starts the program with the exam's flags and reads from it where it listens, as the exam does.
func startAsExam(t *testing.T, films, faults string) *provider {
	t.Helper()
	p, err := start("program", films, faults)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = p.cmd.Process.Kill() })
	return p
}

// start runs the test binary as what TestMain knows by that name.
func start(as, films, faults string) (*provider, error) {
	p := &provider{exited: make(chan error, 1)}
	p.cmd = exec.Command(os.Args[0], "-listen", "127.0.0.1:0", "-films", films, "-user", "viewer", "-pass", "pw123",
		"-stats", "127.0.0.1:0", "-faults", faults)
	p.cmd.Env = append(os.Environ(), "FAKEPROVIDER_TEST_RUN="+as)
	out, err := p.cmd.StderrPipe()
	if err != nil {
		return nil, err
	}
	if err := p.cmd.Start(); err != nil {
		return nil, err
	}
	r := bufio.NewReader(out)
	line, _ := r.ReadString('\n')
	if n, err := fmt.Sscanf(line, "listening on %s stats on %s\n", &p.addr, &p.stats); n != 2 {
		_ = p.cmd.Process.Kill() // or the rest comes only once it ends by itself
		rest, _ := io.ReadAll(r)
		_ = p.cmd.Wait()
		return nil, fmt.Errorf("it said %q (%v), want where it listens: %s", line, err, rest)
	}
	p.addr = strings.TrimSuffix(p.addr, ",")
	go func() {
		_, _ = io.Copy(io.Discard, r)
		p.exited <- p.cmd.Wait()
	}()
	return p, nil
}

// A program that says something else and runs on fails the test at once, with what it said.
func TestAnotherFirstLineIsSaidAtOnce(t *testing.T) {
	asked := time.Now()
	_, err := start("other line", t.TempDir(), examFaults)
	if err == nil || !strings.Contains(err.Error(), "hello from port 1") {
		t.Errorf("got %v, want the line it said", err)
	}
	if took := time.Since(asked); took > 30*time.Second {
		t.Errorf("that took %v, as long as the program ran", took)
	}
}

type client struct {
	t *testing.T
	net.Conn
	r *bufio.Reader
}

func (p *provider) dial(t *testing.T) *client {
	t.Helper()
	raw, err := net.Dial("tcp", p.addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { raw.Close() })
	c := &client{t: t, Conn: raw, r: bufio.NewReader(raw)}
	c.want("200 ")
	c.ask("AUTHINFO USER viewer", "381 ")
	c.ask("AUTHINFO PASS pw123", "281 ")
	return c
}

func (c *client) want(prefix string) {
	c.t.Helper()
	if line, err := c.r.ReadString('\n'); err != nil || !strings.HasPrefix(line, prefix) {
		c.t.Fatalf("got %q (%v), want %q", line, err, prefix)
	}
}

func (c *client) ask(line, want string) {
	c.t.Helper()
	fmt.Fprintf(c, "%s\r\n", line)
	c.want(want)
}

// body is the rest of a BODY answer, with the error that ended it too early.
func (c *client) body() ([]byte, error) {
	var b []byte
	for {
		line, err := c.r.ReadBytes('\n')
		b = append(b, line...)
		if err != nil || string(line) == ".\r\n" {
			return b, err
		}
	}
}

func (p *provider) readStats(t *testing.T) examStats {
	t.Helper()
	resp, err := http.Get("http://" + p.stats + "/stats")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var st examStats
	if err := json.NewDecoder(resp.Body).Decode(&st); err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /stats: %s, %v", resp.Status, err)
	}
	return st
}

func madeFilms(t *testing.T) (dir string, piece []byte) {
	t.Helper()
	dir = t.TempDir()
	piece = bytes.Repeat([]byte("a piece of a made film. "), 4096)
	article := fakeprovider.YEnc(piece, "film.mkv", 1, 0, int64(len(piece)))
	for _, id := range []string{latePiece, dropPiece, goodPiece} {
		if err := os.WriteFile(filepath.Join(dir, id), article, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir, piece
}

// The exam's flags, faults and counts, with the faults in the flag and in a file.
func TestAsTheExamRunsIt(t *testing.T) {
	films, piece := madeFilms(t)
	file := filepath.Join(t.TempDir(), "faults.json")
	if err := os.WriteFile(file, []byte(examFaults), 0o644); err != nil {
		t.Fatal(err)
	}
	for name, faults := range map[string]string{"inline": examFaults, "file": file} {
		t.Run(name, func(t *testing.T) {
			p := startAsExam(t, films, faults)
			c := p.dial(t)
			good := func(id string) {
				t.Helper()
				c.ask("BODY <"+id+">", "222 ")
				raw, err := c.body()
				if err != nil {
					t.Fatalf("%s: %v", id, err)
				}
				if got, _, err := fakeprovider.DecodeYEnc(raw); err != nil || !bytes.Equal(got, piece) {
					t.Fatalf("%s came out wrong: %v", id, err)
				}
			}

			c.ask("STAT <"+goodPiece+">", "223 ")
			c.ask("STAT <nowhere@exam.invalid>", "430 ")
			good(goodPiece)
			for range 2 { // late every time
				asked := time.Now()
				good(latePiece)
				if took := time.Since(asked); took < 400*time.Millisecond {
					t.Fatalf("the late piece took %v, want 0.4 s at least", took)
				}
			}

			// The connection is dropped once, with exactly that much of the body out, and the next ask is answered.
			c.ask("BODY <"+dropPiece+">", "222 ")
			if part, err := c.body(); len(part) != 32768 || !errors.Is(err, io.EOF) {
				t.Fatalf("%d bytes came before %v, want 32768 before the end", len(part), err)
			}
			c = p.dial(t)
			good(dropPiece)

			st := p.readStats(t)
			if st.PeakConnections != 1 || st.TotalStats != 2 || st.TotalBodies != 5 {
				t.Errorf("peak %d, STATs %d, BODYs %d; want 1, 2, 5", st.PeakConnections, st.TotalStats, st.TotalBodies)
			}
			if len(st.BodyCounts) != 3 || st.BodyCounts[dropPiece] != 2 || st.BodyCounts[latePiece] != 2 {
				t.Errorf("body_counts %v", st.BodyCounts)
			}

			if err := p.cmd.Process.Signal(os.Interrupt); err != nil {
				t.Fatal(err)
			}
			if err := <-p.exited; err != nil {
				t.Errorf("stopped with %v, want a clean end", err)
			}
		})
	}
}

// What cannot be done as asked stops it, rather than run a test without its fault.
func TestRefusesWhatItCannotDo(t *testing.T) {
	films, _ := madeFilms(t)
	// Its context has ended already, so one that does start stops again without an error.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	start := func(args ...string) error {
		return run(ctx, append([]string{"-listen", "127.0.0.1:0"}, args...), io.Discard)
	}
	if err := start("-films", films, "-faults", examFaults, "-stats", "127.0.0.1:0"); err != nil {
		t.Fatalf("good flags: %v", err)
	}
	for name, args := range map[string][]string{
		"no films":        {},
		"films not there": {"-films", filepath.Join(films, "nothing")},
		"unknown fault":   {"-films", films, "-faults", `{"per_article_delay":{"a@b":1}}`},
		"no delay":        {"-films", films, "-faults", `{"per_article_delay_sec":{"a@b":0}}`},
		"two faults":      {"-films", films, "-faults", `{"per_article_delay_sec":{"a@b":1},"disconnect_mid_body":{"a@b":9}}`},
		"no such file":    {"-films", films, "-faults", filepath.Join(films, "none.json")},
	} {
		if err := start(args...); err == nil {
			t.Errorf("%s: it started", name)
		}
	}
}
