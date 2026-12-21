//go:build e2e

package e2e

import (
	"context"
	"errors"
	"net"
	"net/http"
	"strconv"
	"syscall"
	"testing"
	"time"

	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/fakeprovider"
	"kaiju/distributor/internal/nntp"
)

// Connections the provider drops in the middle of a film, before an answer or halfway through a body, cost no byte, and
// AltMount is told nothing of them. Nobody runs out of patience here, so a second try could only come from a drop.
func TestDroppedConnections(t *testing.T) {
	ctx := deadline(t)
	const plan = 10
	f := newFilm("drops", 400, 64*1024)
	srv := startProvider(t, fakeprovider.Options{TLS: true, MaxConnections: plan}, f)
	p := startProgram(t, ctx)
	set := patient()
	set.SilentProvider = 30
	p.configure(srv.Provider(), plan, set)
	p.opensGate(copyOf(f, 0))
	p.playing(f.name, true)
	var dropped []int
	for i := 20; i < len(f.ids); i += 40 {
		fault := fakeprovider.Fault{Times: 1, CloseMidBody: -1}
		if i%80 == 20 {
			fault = fakeprovider.Fault{Times: 1, CloseBeforeAnswer: true}
		}
		srv.SetFault(f.ids[i], fault)
		dropped = append(dropped, i)
	}
	altmount := p.client()
	altmount.attempt = time.Minute
	answers, err := altmount.read(ctx, f, places(0, len(f.ids)))
	if err != nil {
		t.Fatal(err)
	}
	st := srv.Stats()
	for _, i := range dropped {
		if answers[i].tries != 1 {
			t.Errorf("AltMount had to ask piece %d %d times for a dropped connection", i, answers[i].tries)
		}
		if n := st.Count("BODY", f.ids[i]); n < 2 {
			t.Errorf("piece %d was asked %d times, want it asked again after the drop", i, n)
		}
	}
	if st.PeakConnections > plan || st.RefusedConnections != 0 {
		t.Errorf("%d connections at once, %d refused, at a plan of %d", st.PeakConnections, st.RefusedConnections, plan)
	}
	if h := p.health(); h.Pool.Drops == 0 {
		t.Error("health counts no dropped connection")
	}
}

// Another login and a smaller plan, then a bigger one, in the middle of a film: it plays on with every byte right, the
// new numbers hold at the provider, and from then on only the new login is used.
func TestConfigChangeWhilePlaying(t *testing.T) {
	ctx := deadline(t)
	f := newFilm("change", 300, 32*1024)
	srv := startProvider(t, fakeprovider.Options{AnswerDelay: 10 * time.Millisecond}, f)
	p := startProgram(t, ctx)
	p.configure(srv.Provider(), 20, patient())
	p.opensGate(copyOf(f, 0))
	p.playing(f.name, true)
	stop := p.keepReading(f)
	if err := srv.Wait(ctx, func(s fakeprovider.Stats) bool { return s.LiveConnections > 6 }); err != nil {
		t.Fatal("the film never used more than 6 connections of 20")
	}

	srv.SetLogin(secretMark+"-second", secretMark+"-second-pw")
	old := int64(srv.Stats().TotalConnections)
	p.configure(srv.Provider(), 6, patient())
	if err := srv.Wait(ctx, func(s fakeprovider.Stats) bool {
		last := len(s.Asks) - 1
		return s.LiveConnections <= 6 && s.Asks[last].Conn > old
	}); err != nil {
		t.Fatalf("%d connections are still open at a plan of 6", srv.Stats().LiveConnections)
	}
	srv.ResetStats()
	p.readAll(f)
	st := srv.Stats()
	if st.PeakConnections > 6 {
		t.Errorf("%d connections at once at the new plan of 6", st.PeakConnections)
	}
	for _, a := range st.Asks {
		if a.Conn <= old || a.Code == 480 {
			t.Fatalf("a piece was still asked over a connection of the old login (answer %d)", a.Code)
		}
	}

	p.configure(srv.Provider(), 30, patient())
	if err := srv.Wait(ctx, func(s fakeprovider.Stats) bool { return s.LiveConnections > 6 }); err != nil {
		t.Error("the bigger plan is not used")
	}
	if err := stop(); err != nil {
		t.Error(err)
	}
	if n := srv.Stats().PeakConnections; n > 30 {
		t.Errorf("%d connections at once at a plan of 30", n)
	}
	if h := p.health(); h.Pool.Plan != 30 || h.Pool.LoginError != "" {
		t.Errorf("health after the change: %+v", h.Pool)
	}
}

// A provider that is down at the start kills no copy, and is used as soon as it is there.
func TestProviderDownAtTheStart(t *testing.T) {
	ctx := deadline(t)
	for range 10 {
		if providerComesUp(t, ctx, freeAddr(t)) {
			return
		}
	}
	t.Fatal("the provider's port was taken every time")
}

// providerComesUp plays it with the provider at addr. It returns false when another program took that port while the
// provider was down: the config names it, so only a new start can use another.
func providerComesUp(t *testing.T, ctx context.Context, addr string) bool {
	t.Helper()
	host, port, _ := net.SplitHostPort(addr)
	number, _ := strconv.Atoi(port)
	p := startProgram(t, ctx)
	set := patient()
	set.SlowCopy = 2
	p.configure(nntp.Provider{Host: host, Port: number, Username: providerLogin.Username, Password: providerLogin.Password}, 10, set)
	f := newFilm("down", 400, 4096)
	if types, last := p.check(copyOf(f, 0)).ends(); types != "slow" && types != "incomplete" {
		t.Fatalf("events %q, the last %+v; want the copy to give way", types, last)
	}
	if code := p.code("BODY <" + f.ids[5] + ">"); code != 436 {
		t.Errorf("a piece was answered %d with the provider down, want 436", code)
	}

	ln, err := net.Listen("tcp", addr)
	if errors.Is(err, syscall.EADDRINUSE) {
		return false
	}
	if err != nil {
		t.Fatal(err)
	}
	srv, err := fakeprovider.Serve(ln, fakeprovider.Options{Username: providerLogin.Username, Password: providerLogin.Password})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(srv.Close)
	f.addTo(srv)
	for {
		types, last := p.check(copyOf(f, 0)).ends()
		if types == "send gate" {
			break
		}
		if ctx.Err() != nil || last.Type == api.EventBad {
			t.Fatalf("the provider is back and the copy still ends %+v", last)
		}
	}
	p.readAll(f)
	return true
}

// A provider that refuses the login kills no copy either, and says so in the health; a login test tells the right one.
func TestRefusedLogin(t *testing.T) {
	ctx := deadline(t)
	f := newFilm("login", 400, 500)
	srv := startProvider(t, fakeprovider.Options{}, f)
	p := startProgram(t, ctx)
	wrong := srv.Provider()
	wrong.Password = secretMark + "-old-pw"
	set := patient()
	set.SlowCopy = 2
	p.configure(wrong, 10, set)
	if types, last := p.check(copyOf(f, 0)).ends(); types != "slow" && types != "incomplete" {
		t.Fatalf("events %q, the last %+v; want the copy to give way", types, last)
	}
	if h := p.health(); h.Pool.LoginError == "" {
		t.Error("health says nothing of the refused login")
	}

	var test api.LoginTest
	p.call("POST", "/v1/login-test", wrong, http.StatusOK, &test)
	if test.OK || test.Code != 481 || test.Message == "" {
		t.Errorf("test of the wrong login: %+v", test)
	}
	test = api.LoginTest{}
	p.call("POST", "/v1/login-test", srv.Provider(), http.StatusOK, &test)
	if !test.OK {
		t.Errorf("test of the right login: %+v", test)
	}

	p.configure(srv.Provider(), 10, patient())
	p.opensGate(copyOf(f, 0))
	if h := p.health(); h.Pool.LoginError != "" {
		t.Errorf("health still says %q after a good login", h.Pool.LoginError)
	}
}

// A plan of one connection is enough for a check, a film and a login test, and stays one.
func TestPlanOfOne(t *testing.T) {
	ctx := deadline(t)
	f := newFilm("single", 400, 16*1024)
	srv := startProvider(t, fakeprovider.Options{MaxConnections: 1}, f)
	p := startProgram(t, ctx)
	p.configure(srv.Provider(), 1, patient())
	p.opensGate(copyOf(f, 0))
	p.playing(f.name, true)
	p.readAll(f)
	var test api.LoginTest
	p.call("POST", "/v1/login-test", srv.Provider(), http.StatusOK, &test)
	if !test.OK {
		t.Errorf("login test: %+v", test)
	}
	p.readAll(f)
	if st := srv.Stats(); st.PeakConnections != 1 || st.RefusedConnections != 0 {
		t.Errorf("%d connections at once, %d refused, at a plan of 1", st.PeakConnections, st.RefusedConnections)
	}
}

// The program dies in the middle of a film and is started again: with its config and the copies as they stood it serves
// at once, checks nothing again, and the film plays on.
func TestRestartInTheMiddleOfAFilm(t *testing.T) {
	ctx := deadline(t)
	playing, ready, dead := newFilm("plays", 400, 64*1024), newFilm("ready", 400, 500), newFilm("dead", 400, 500)
	srv := startProvider(t, fakeprovider.Options{}, playing, ready, dead)
	p := startProgram(t, ctx)
	p.configure(srv.Provider(), 10, patient())
	p.opensGate(copyOf(playing, 0))
	p.opensGate(copyOf(ready, 0))
	p.playing(playing.name, true)
	if _, err := p.client().read(ctx, playing, places(0, 200)); err != nil {
		t.Fatal(err)
	}
	stop := p.keepReading(playing)
	p.kill()
	_ = stop() // what was under way is lost with it

	p = p.startAgain()
	if h := p.health(); h.Configured || h.Copies != 0 {
		t.Errorf("a new program's health: %+v", h)
	}
	if c, err := dialLogin(ctx, p.altmount, altmountLogin); err == nil {
		c.raw.Close()
		t.Error("the door took a login before any config")
	}
	p.configure(srv.Provider(), 10, patient())
	srv.ResetStats()
	for _, c := range []struct {
		film     *film
		standing api.Standing
	}{
		{playing, api.Standing{Verified: true, Playing: true}},
		{ready, api.Standing{Verified: true}},
		{dead, api.Standing{Refused: true}},
	} {
		restored := copyOf(c.film, 0)
		restored.Restore = &c.standing
		p.call("POST", "/v1/copies", restored, http.StatusNoContent, nil)
	}
	if h := p.health(); h.Copies != 3 || !h.Playing {
		t.Errorf("health after the copies came back: %+v", h)
	}

	if _, err := p.client().read(ctx, playing, places(200, 400)); err != nil {
		t.Fatal(err)
	}
	for _, id := range ready.ids {
		if code := p.code("STAT <" + id + ">"); code != 223 {
			t.Fatalf("STAT in a verified copy was answered %d", code)
		}
	}
	wantsAllRefused(t, p, srv, dead)
	if err := srv.Wait(ctx, func(s fakeprovider.Stats) bool {
		for _, id := range playing.ids[:200] {
			if len(s.ByMsgID[id]) == 0 {
				return false
			}
		}
		return true
	}); err != nil {
		t.Error("the playing film is not checked ahead after the restart")
	}
	st := srv.Stats()
	for _, f := range []*film{ready, dead} {
		for _, id := range f.ids {
			if len(st.ByMsgID[id]) != 0 {
				t.Fatalf("a piece of %s was asked at the provider after the restart", f.name)
			}
		}
	}
}
