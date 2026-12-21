//go:build e2e

package e2e

import (
	"net"
	"testing"
	"time"

	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/fakeprovider"
)

// Both doors ask for their own login before they give anything.
func TestDoorsAskForTheirLogin(t *testing.T) {
	ctx := deadline(t)
	f := newFilm("doors", 3, 1000)
	srv := startProvider(t, fakeprovider.Options{}, f)
	p := startProgram(t, ctx)
	p.configure(srv.Provider(), 10, patient())
	for name, door := range map[string]struct {
		addr         string
		login, other api.Login
	}{
		"altmount": {p.altmount, altmountLogin, kaijuLogin},
		"kaiju":    {p.kaiju, kaijuLogin, altmountLogin},
	} {
		t.Run(name, func(t *testing.T) {
			c, err := dial(ctx, door.addr)
			if err != nil {
				t.Fatal(err)
			}
			defer c.raw.Close()
			want := func(line string, code int) {
				t.Helper()
				if got, err := c.ask(line); err != nil || got != code {
					t.Fatalf("%.4s... was answered %d (%v), want %d", line, got, err, code)
				}
			}
			locked := func() {
				t.Helper()
				want("GROUP alt.binaries.test", 480)
				for _, verb := range []string{"STAT", "HEAD", "BODY", "ARTICLE"} {
					want(verb+" <"+f.ids[0]+">", 480)
				}
			}
			locked()
			want("AUTHINFO USER "+door.other.Username, 381)
			want("AUTHINFO PASS "+door.other.Password, 481)
			locked()
			if n := len(srv.Stats().ByMsgID); n != 0 {
				t.Fatalf("the provider was asked for %d pieces without a login", n)
			}
			want("AUTHINFO USER "+door.login.Username, 381)
			want("AUTHINFO PASS "+door.login.Password, 281)
			want("STAT <"+f.ids[0]+">", 223)
			want("STAT <nowhere@"+secretMark+".invalid>", 430)
			want("BODY <"+f.ids[1]+">", 222)
			body, err := c.body()
			if err == nil {
				err = f.check(1, body)
			}
			if err != nil {
				t.Fatal(err)
			}
			srv.ResetStats()
		})
	}
}

// No answer begins around 2 s after its request came, when AltMount gives an attempt up. The zone is as wide as it may
// be here, 1.5 to 2.5 s, so a slow machine does not decide the test.
func TestQuietZone(t *testing.T) {
	ctx := deadline(t)
	f := newFilm("quiet", 3, 8192)
	srv := startProvider(t, fakeprovider.Options{}, f)
	p := startProgram(t, ctx)
	set := patient()
	set.QuietZoneMS = 500
	// took is how long the door takes for a piece, and its answer. The clock starts before the door can have the request.
	took := func(i int) (time.Duration, int, []byte) {
		t.Helper()
		c, err := dialLogin(ctx, p.altmount, altmountLogin)
		if err != nil {
			t.Fatal(err)
		}
		defer c.raw.Close()
		asked := time.Now()
		code, err := c.ask("BODY <" + f.ids[i] + ">")
		if err != nil {
			t.Fatal(err)
		}
		d := time.Since(asked)
		var body []byte
		if code == 222 {
			body, err = c.body()
			if err != nil {
				t.Fatal(err)
			}
		}
		return d, code, body
	}

	// The 436 of a silent provider is due at 2 s, so it goes out before the zone: AltMount still hears it.
	srv.SetFault(f.ids[0], fakeprovider.Fault{Silent: true})
	set.SilentProvider = 2
	p.configure(srv.Provider(), 10, set)
	if d, code, _ := took(0); code != 436 || d >= altmountAttempt || d < time.Second {
		t.Errorf("a silent provider: %d after %v, want 436 a little before 1.5 s", code, d)
	}

	// A piece that comes at 1.8 s is held until the zone is over.
	srv.SetFault(f.ids[1], fakeprovider.Fault{Delay: 1800 * time.Millisecond})
	set.SilentProvider = 10
	p.configure(srv.Provider(), 10, set)
	if d, code, body := took(1); code != 222 || d < 2500*time.Millisecond {
		t.Errorf("a piece in the quiet zone: %d after %v, want 222 at 2.5 s or later", code, d)
	} else if err := f.check(1, body); err != nil {
		t.Errorf("a piece in the quiet zone came out wrong: %v", err)
	}

	// A split first chunk arriving inside the quiet zone is also held until the zone is over, and its bytes stay right.
	srv.SetFault(f.ids[2], fakeprovider.Fault{
		Times: 1,
		Split: &fakeprovider.SplitChunk{At: 4096, FirstDelay: 1800 * time.Millisecond, RestDelay: 100 * time.Millisecond},
	})
	if d, code, body := took(2); code != 222 || d < 2500*time.Millisecond {
		t.Errorf("a split piece in the quiet zone: %d after %v, want 222 at 2.5 s or later", code, d)
	} else if err := f.check(2, body); err != nil {
		t.Errorf("a split piece in the quiet zone came out wrong: %v", err)
	}
}

// A port that another program took makes the tests pick another, not fail: a door's, and that of a provider still down.
func TestTakenPortPicksAnother(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	taken := ln.Addr().String()
	for i, door := range []string{"altmount", "kaiju"} {
		t.Run(door, func(t *testing.T) {
			picks := 0
			p := startProgramAt(t, deadline(t), func() string {
				picks++
				if picks == i+1 {
					return taken
				}
				return freeAddr(t)
			})
			if picks < 4 || p.altmount == taken || p.kaiju == taken {
				t.Errorf("%d addresses picked, the doors at %s and %s; want both picked again, and none at %s", picks, p.altmount, p.kaiju, taken)
			}
			p.health()
		})
	}
	t.Run("provider", func(t *testing.T) {
		go func() {
			for {
				c, err := ln.Accept()
				if err != nil {
					return
				}
				c.Close()
			}
		}()
		if providerComesUp(t, deadline(t), taken) {
			t.Errorf("a provider came up at %s, which is taken", taken)
		}
	})
}
