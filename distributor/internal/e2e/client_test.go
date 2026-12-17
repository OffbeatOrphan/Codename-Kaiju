//go:build e2e

package e2e

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"net"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/fakeprovider"
)

const (
	altmountAttempt = 2 * time.Second // how long AltMount's client waits for the next bytes of an answer
	maxTries        = 10
)

// conn is one NNTP connection.
type conn struct {
	raw      net.Conn
	r        *bufio.Reader
	patience time.Duration // how long a read may go without a byte
}

func (c *conn) Read(b []byte) (int, error) {
	_ = c.raw.SetReadDeadline(time.Now().Add(c.patience))
	return c.raw.Read(b)
}

// dial opens a connection and reads the greeting.
func dial(ctx context.Context, addr string) (*conn, error) {
	var d net.Dialer
	raw, err := d.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, err
	}
	c := &conn{raw: raw, patience: 30 * time.Second}
	c.r = bufio.NewReaderSize(c, 64*1024)
	if code, err := c.status(); err != nil || code != 200 {
		raw.Close()
		return nil, fmt.Errorf("greeting %d: %w", code, err)
	}
	return c, nil
}

// dialLogin is dial with the login done too.
func dialLogin(ctx context.Context, addr string, login api.Login) (*conn, error) {
	c, err := dial(ctx, addr)
	if err != nil {
		return nil, err
	}
	user, err1 := c.ask("AUTHINFO USER " + login.Username)
	pass, err2 := c.ask("AUTHINFO PASS " + login.Password)
	if err := errors.Join(err1, err2); err != nil || user != 381 || pass != 281 {
		c.raw.Close()
		return nil, fmt.Errorf("login answered %d, %d: %w", user, pass, err)
	}
	return c, nil
}

// ask sends one line and reads the status of its answer.
func (c *conn) ask(line string) (int, error) {
	if _, err := fmt.Fprintf(c.raw, "%s\r\n", line); err != nil {
		return 0, err
	}
	return c.status()
}

func (c *conn) status() (int, error) {
	line, err := c.r.ReadString('\n')
	if err != nil {
		return 0, err
	}
	if len(line) < 3 {
		return 0, fmt.Errorf("status line %q", line)
	}
	return strconv.Atoi(line[:3])
}

// body is the rest of an answer, its end included, as it came.
func (c *conn) body() ([]byte, error) {
	b := make([]byte, 0, 64*1024)
	for {
		line, err := c.r.ReadSlice('\n')
		b = append(b, line...)
		if err != nil {
			return nil, err
		}
		if string(line) == ".\r\n" {
			return b, nil
		}
	}
}

// client asks a door the way AltMount's does: a set number of connections, several asks on each at once, and a piece
// that gets no byte for 2 s, or a temporary failure, asked again on another connection.
type client struct {
	addr            string
	login           api.Login
	conns, inflight int
	attempt         time.Duration
}

type answer struct {
	code  int // the last try's; 0 when it got none
	body  []byte
	tries int
	took  time.Duration // from its first ask to the end of its answer
}

type job struct {
	i, tries int
	since    time.Time
}

// fetch asks verb for every one of ids and gives each its answer, from several goroutines at once. It ends with the
// first error: each's own, ctx's, or a 502, after which AltMount would not use the door for 30 s.
func (c *client) fetch(ctx context.Context, verb string, ids []string, each func(i int, a answer) error) error {
	ctx, fail := context.WithCancelCause(ctx)
	defer fail(nil)
	queue := make(chan job, len(ids)) // a piece is in it once at most
	for i := range ids {
		queue <- job{i: i}
	}
	var left atomic.Int64
	left.Store(int64(len(ids)))
	done := make(chan struct{})
	finish := func(j job, a answer) {
		a.tries, a.took = j.tries, time.Since(j.since)
		if err := each(j.i, a); err != nil {
			fail(err)
		}
		if left.Add(-1) == 0 {
			close(done)
		}
	}
	again := func(code int, jobs ...job) {
		for _, j := range jobs {
			if j.tries >= maxTries {
				finish(j, answer{code: code})
			} else {
				queue <- j
			}
		}
	}

	var wg sync.WaitGroup
	for range c.conns {
		wg.Go(func() {
			var nc *conn
			defer func() {
				if nc != nil {
					nc.raw.Close()
				}
			}()
			for {
				var batch []job
				select {
				case <-done:
					return
				case <-ctx.Done():
					return
				case j := <-queue:
					batch = append(batch, j)
				}
				for len(batch) < c.inflight && len(queue) > 0 {
					select {
					case j := <-queue:
						batch = append(batch, j)
					default:
					}
				}
				for k := range batch {
					if batch[k].tries == 0 {
						batch[k].since = time.Now()
					}
					batch[k].tries++
				}
				if nc == nil {
					var err error
					if nc, err = dialLogin(ctx, c.addr, c.login); err != nil {
						nc = nil
						again(0, batch...)
						continue
					}
					nc.patience = c.attempt
				}
				var lines []byte
				for _, j := range batch {
					lines = fmt.Appendf(lines, "%s <%s>\r\n", verb, ids[j.i])
				}
				_, err := nc.raw.Write(lines)
				for k := 0; err == nil && k < len(batch); k++ {
					a := answer{}
					if a.code, err = nc.status(); err == nil && a.code == 222 {
						a.body, err = nc.body()
					}
					switch {
					case err != nil:
						batch = batch[k:]
					case a.code == 502:
						fail(fmt.Errorf("%s was answered 502", verb))
						return
					case a.code == 430 || a.code < 300:
						finish(batch[k], a)
					default:
						again(a.code, batch[k])
					}
				}
				if err != nil {
					nc.raw.Close()
					nc = nil
					again(0, batch...)
				}
			}
		})
	}
	wg.Wait()
	return context.Cause(ctx)
}

// read reads these pieces of f and compares every byte. It returns the answers, by place in which.
func (c *client) read(ctx context.Context, f *film, which []int) ([]answer, error) {
	ids := make([]string, len(which))
	for k, i := range which {
		ids[k] = f.ids[i]
	}
	answers := make([]answer, len(which))
	err := c.fetch(ctx, "BODY", ids, func(k int, a answer) error {
		if a.code != 222 {
			return fmt.Errorf("piece %d of %s was answered %d after %d tries", which[k], f.name, a.code, a.tries)
		}
		err := f.check(which[k], a.body)
		a.body = nil
		answers[k] = a
		return err
	})
	return answers, err
}

// The client itself, against the provider with no Distributor between them: the tests of the program rest on it.
func TestClientAsksAgainLikeAltMount(t *testing.T) {
	ctx := deadline(t)
	srv := fakeprovider.Start(t, fakeprovider.Options{Username: "someone", Password: "something"})
	f := newFilm("client", 60, 4096)
	f.addTo(srv)
	srv.SetFault(f.ids[2], fakeprovider.Fault{Silent: true, Times: 1})
	srv.SetFault(f.ids[15], fakeprovider.Fault{CloseMidBody: -1, Times: 1})
	srv.SetFault(f.ids[28], fakeprovider.Fault{Code: 436, Times: 1})
	srv.SetFault(f.ids[41], fakeprovider.Fault{Code: 436})
	srv.SetFault(f.ids[55], fakeprovider.Fault{Code: 430})

	c := &client{addr: srv.Addr(), login: api.Login{Username: "someone", Password: "something"}, conns: 3, inflight: 4, attempt: 300 * time.Millisecond}
	answers := make([]answer, len(f.ids))
	if err := c.fetch(ctx, "BODY", f.ids, func(i int, a answer) error {
		answers[i] = a
		if a.code == 222 {
			return f.check(i, a.body)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	for i, want := range map[int]int{2: 222, 15: 222, 28: 222, 41: 436, 55: 430} {
		if answers[i].code != want {
			t.Errorf("piece %d ended with %d, want %d", i, answers[i].code, want)
		}
	}
	if answers[2].tries < 2 || answers[15].tries < 2 || answers[28].tries < 2 || answers[41].tries != maxTries {
		t.Errorf("tries: %d, %d, %d, %d", answers[2].tries, answers[15].tries, answers[28].tries, answers[41].tries)
	}
	if n := srv.Stats().PeakConnections; n > 3 {
		t.Errorf("%d connections, want 3 at most", n)
	}

	srv.SetFault(f.ids[0], fakeprovider.Fault{Code: 502})
	if err := c.fetch(ctx, "STAT", f.ids[:1], func(int, answer) error { return nil }); err == nil {
		t.Error("a 502 went by unseen")
	}
	f.seed++
	srv.ClearFaults()
	if _, err := c.read(ctx, f, []int{0}); err == nil {
		t.Error("wrong bytes went by unseen")
	}
}
