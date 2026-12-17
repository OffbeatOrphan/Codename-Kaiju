//go:build e2e

package e2e

import (
	"context"
	"fmt"
	"net/http"
	"testing"
	"time"

	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/fakeprovider"
)

// A good copy of 200 MB: sent at 300 pieces, the gate open at 750, AltMount's own STATs and first pieces answered
// without the provider, and then every byte of the film.
func TestGoodCopyPlaysByteForByte(t *testing.T) {
	ctx := deadline(t)
	const plan = 20
	f := newFilm("good", 800, 256*1024)
	srv := startProvider(t, fakeprovider.Options{TLS: true, MaxConnections: plan}, f)
	p := startProgram(t, ctx)
	p.configure(srv.Provider(), plan, patient())

	c := copyOf(f, 0, 400)
	c.Extras = []string{"good.extra@" + secretMark + ".invalid"} // listed past the file's end, and not there
	ck := p.check(c)
	defer ck.stop()
	if ev := <-ck.events; ev.Type != api.EventSend || ev.Yes != 300 {
		t.Fatalf("first event %+v, want send at 300", ev)
	}
	if ev := <-ck.events; ev.Type != api.EventGate || ev.Yes != 750 {
		t.Fatalf("second event %+v, want gate at 750", ev)
	}
	if ev, more := <-ck.events; more {
		t.Fatalf("%+v came after the gate", ev)
	}

	checked := srv.Stats()
	if checked.ByVerb["BODY"] != 2 {
		t.Errorf("%d pieces were fetched for the gate, want the 2 first pieces", checked.ByVerb["BODY"])
	}
	altmount := p.client()
	if err := altmount.fetch(ctx, "STAT", f.ids, func(i int, a answer) error {
		if a.code != 223 {
			return fmt.Errorf("STAT of piece %d was answered %d", i, a.code)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := altmount.read(ctx, f, []int{0, 400}); err != nil {
		t.Fatal(err)
	}
	if st := srv.Stats(); st.ByVerb["STAT"] != checked.ByVerb["STAT"] || st.ByVerb["BODY"] != 2 {
		t.Errorf("the provider was asked again for what was known: %d STATs after %d, %d BODYs",
			st.ByVerb["STAT"], checked.ByVerb["STAT"], st.ByVerb["BODY"])
	}
	if code := p.code("STAT <" + c.Extras[0] + ">"); code != 430 {
		t.Errorf("STAT of a piece past the file's end was answered %d, want the truth, 430", code)
	}

	// Once it plays, the pieces nobody asked for yet are checked ahead.
	p.playing(f.name, true)
	if err := srv.Wait(ctx, func(s fakeprovider.Stats) bool {
		for _, id := range f.ids {
			if len(s.ByMsgID[id]) == 0 {
				return false
			}
		}
		return true
	}); err != nil {
		t.Error("not every piece was checked ahead")
	}
	p.readAll(f)
	if h := p.health(); !h.Configured || !h.Playing || h.Copies != 1 || h.Pool.Plan != plan || h.Pool.Peak > plan {
		t.Errorf("health %+v", h)
	}
	if st := srv.Stats(); st.PeakConnections > plan || st.RefusedConnections != 0 {
		t.Errorf("%d connections at once, %d refused, at a plan of %d", st.PeakConnections, st.RefusedConnections, plan)
	}

	p.call("DELETE", "/v1/copies/"+f.name, nil, http.StatusNoContent, nil)
	p.call("DELETE", "/v1/copies/"+f.name, nil, http.StatusNotFound, nil)
}

// wantsAllRefused: every piece of a dead copy is answered 430 at AltMount's door, and the provider is not asked.
func wantsAllRefused(t *testing.T, p *program, srv *fakeprovider.Server, f *film) {
	t.Helper()
	p.idle() // what the check had asked for when the copy was refused is still counted
	before := srv.Stats().ByVerb["BODY"]
	if err := p.client().fetch(p.ctx, "BODY", f.ids, func(i int, a answer) error {
		if a.code != 430 {
			return fmt.Errorf("piece %d of a refused copy was answered %d, want 430", i, a.code)
		}
		return nil
	}); err != nil {
		t.Error(err)
	}
	if n := srv.Stats().ByVerb["BODY"] - before; n != 0 {
		t.Errorf("the provider was asked for %d pieces of a refused copy", n)
	}
}

func TestDeadCopies(t *testing.T) {
	ctx := deadline(t)
	srv := startProvider(t, fakeprovider.Options{})
	p := startProgram(t, ctx)
	p.configure(srv.Provider(), 10, patient())
	for _, tc := range []struct {
		name    string
		missing int // the piece that is not there
		fault   fakeprovider.Fault
		events  string
		reason  string
	}{
		// The last piece is among the first 300 asked; the second only among the 750.
		{"last", 749, fakeprovider.Fault{Code: 430}, "bad", "missing_430"},
		{"second", 1, fakeprovider.Fault{Code: 430}, "send bad", "missing_430"},
		{"firstbody", 0, fakeprovider.Fault{BodyMissing: true}, "send bad", "first_piece_430"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFilm(tc.name, 750, 500)
			f.addTo(srv)
			srv.SetFault(f.ids[tc.missing], tc.fault)
			if tc.fault.BodyMissing { // another answer keeps the gate shut until the body's is here
				srv.SetFault(f.ids[1], fakeprovider.Fault{Delay: 400 * time.Millisecond})
			}
			types, last := p.check(copyOf(f, 0, 300)).ends()
			if types != tc.events || last.Reason != tc.reason {
				t.Fatalf("events %q, the last %+v; want %q for %s", types, last, tc.events, tc.reason)
			}
			wantsAllRefused(t, p, srv, f)
		})
	}

	// One Codename: Kaiju itself gives up.
	f := newFilm("dropped", 400, 500)
	f.addTo(srv)
	p.opensGate(copyOf(f, 0))
	p.call("POST", "/v1/copies/"+f.name+"/refuse", nil, http.StatusNoContent, nil)
	wantsAllRefused(t, p, srv, f)
}

// A slow copy gives way without being dead: its pieces are still served, and it passes once the provider is quick.
func TestSlowCopyIsNotDead(t *testing.T) {
	ctx := deadline(t)
	f := newFilm("slow", 400, 500)
	srv := startProvider(t, fakeprovider.Options{}, f)
	for _, id := range f.ids {
		srv.SetFault(id, fakeprovider.Fault{Delay: 3 * time.Second})
	}
	p := startProgram(t, ctx)
	set := patient()
	set.SlowCopy = 1
	p.configure(srv.Provider(), 10, set)
	if types, last := p.check(copyOf(f, 0)).ends(); types != "slow" || last.MS < 1000 {
		t.Fatalf("events %q, the last %+v; want slow after 1 s", types, last)
	}
	srv.ClearFaults()
	p.readAll(f)
	p.configure(srv.Provider(), 10, patient())
	p.opensGate(copyOf(f, 0))
}

// Only a 430 means missing: a copy whose pieces the provider answers 502 gives way, and AltMount sees neither a 430 nor
// a 502 for them.
func TestProviderAnswers502(t *testing.T) {
	ctx := deadline(t)
	f := newFilm("failing", 400, 500)
	srv := startProvider(t, fakeprovider.Options{}, f)
	failing := []int{0, 200, 399}
	for _, i := range failing {
		srv.SetFault(f.ids[i], fakeprovider.Fault{Code: 502})
	}
	p := startProgram(t, ctx)
	p.configure(srv.Provider(), 10, patient())
	if types, last := p.check(copyOf(f, 0)).ends(); types != "incomplete" {
		t.Fatalf("events %q, the last %+v; want incomplete", types, last)
	}
	for _, i := range failing {
		if code := p.code("BODY <" + f.ids[i] + ">"); code != 436 {
			t.Errorf("piece %d was answered %d, want 436", i, code)
		}
	}
	srv.ClearFaults()
	p.readAll(f)
	p.opensGate(copyOf(f, 0))
}

// Three copies checked at once while AltMount reads a fourth: each gets through, and the provider never sees a
// connection over the plan.
func TestThreeCopiesWithinThePlan(t *testing.T) {
	for _, plan := range []int{10, 30, 100} {
		t.Run(fmt.Sprint(plan), func(t *testing.T) {
			ctx := deadline(t)
			films := []*film{newFilm("one", 800, 2048), newFilm("two", 800, 2048), newFilm("three", 800, 2048)}
			other := newFilm("other", 200, 64*1024)
			srv := startProvider(t, fakeprovider.Options{TLS: true, MaxConnections: plan, AnswerDelay: 20 * time.Millisecond}, append(films, other)...)
			p := startProgram(t, ctx)
			p.configure(srv.Provider(), plan, patient())
			stop := p.keepReading(other)
			var checks []check
			for _, f := range films {
				checks = append(checks, p.check(copyOf(f, 0, 400)))
			}
			for i, c := range checks {
				if types, last := c.ends(); types != "send gate" {
					t.Errorf("copy %s: %q, the last %+v", films[i].name, types, last)
				}
			}
			if err := stop(); err != nil {
				t.Error(err)
			}
			st := srv.Stats()
			if st.PeakConnections > plan || st.RefusedConnections != 0 {
				t.Errorf("%d connections at once, %d refused, at a plan of %d", st.PeakConnections, st.RefusedConnections, plan)
			}
			t.Logf("plan %d: %d connections at the peak", plan, st.PeakConnections)
		})
	}
}

// A copy checked alone has as many asks out as Codename: Kaiju's share of the plan holds. The provider never answers
// them, so they can only pile up.
func TestCheckFillsItsShare(t *testing.T) {
	f, good := newFilm("wide", 800, 500), newFilm("good", 1, 500)
	srv := startProvider(t, fakeprovider.Options{}, f, good)
	for _, id := range f.ids {
		srv.SetFault(id, fakeprovider.Fault{Silent: true})
	}
	ctx := deadline(t)
	p := startProgram(t, ctx)
	set := patient()
	set.RetryLate, set.SilentProvider = 10, 30 // no piece is asked twice
	const plan = 30
	p.configure(srv.Provider(), plan, set)
	share, _ := set.Split(plan)
	want := share * set.StatInflight
	p.opensGate(copyOf(good)) // logins are opened one by one until one was answered
	srv.ResetStats()

	ck := p.check(copyOf(f))
	waitCtx, ended := context.WithCancel(ctx)
	defer ended()
	go func() {
		ck.ends()
		ended()
	}()
	if err := srv.Wait(waitCtx, func(s fakeprovider.Stats) bool { return len(s.ByMsgID) >= want }); err != nil {
		t.Errorf("%d pieces asked at once, want %d: %d connections of %d asks", len(srv.Stats().ByMsgID), want, share, set.StatInflight)
	}
	if n := srv.Stats().PeakConnections; n > plan {
		t.Errorf("%d connections at a plan of %d", n, plan)
	}
	ck.stop()
}

// While two checks run, and thousands of Codename: Kaiju's own STATs wait at its door, a playing film's pieces do not
// wait behind them: none runs into AltMount's 2 s. In turn with the rest each would wait several times that.
func TestPlaybackGoesBeforeChecks(t *testing.T) {
	ctx := deadline(t)
	set := patient()
	set.SendThreshold, set.GateThreshold = 100, 2000
	playing := newFilm("playing", 80, 64*1024)
	flood := newFilm("flood", 6000, 100)
	checked := []*film{newFilm("packone", 8000, 100), newFilm("packtwo", 8000, 100)}
	srv := startProvider(t, fakeprovider.Options{AnswerDelay: 200 * time.Millisecond}, playing, flood, checked[0], checked[1])
	p := startProgram(t, ctx)
	p.configure(srv.Provider(), 10, set)
	p.opensGate(copyOf(playing, 0))
	p.playing(playing.name, true)

	// Past send a check has no time limit: these two run until the test is over.
	var checks []check
	for _, f := range checked {
		c := copyOf(f)
		c.Episodes = 4
		ck := p.check(c)
		defer ck.stop()
		if ev := <-ck.events; ev.Type != api.EventSend {
			t.Fatalf("%s: %+v, want send", f.name, ev)
		}
		checks = append(checks, ck)
	}
	floodCtx, stopFlood := context.WithCancel(ctx)
	flooded := make(chan struct{})
	go func() {
		defer close(flooded)
		kaiju := &client{addr: p.kaiju, login: kaijuLogin, conns: 24, inflight: 250, attempt: time.Minute}
		_ = kaiju.fetch(floodCtx, "STAT", flood.ids, func(int, answer) error { return nil })
	}()
	defer func() { stopFlood(); <-flooded }()
	if err := srv.Wait(ctx, func(s fakeprovider.Stats) bool { return len(s.ByMsgID[flood.ids[0]]) > 0 }); err != nil {
		t.Fatal(err)
	}

	altmount := p.client()
	altmount.inflight = 1 // so a piece waits for nothing of its own film
	before := srv.Stats()
	answers, err := altmount.read(ctx, playing, places(1, len(playing.ids)))
	if err != nil {
		t.Fatal(err)
	}
	var slowest time.Duration
	for i, a := range answers {
		slowest = max(slowest, a.took)
		if a.tries != 1 || a.took >= altmountAttempt {
			t.Errorf("piece %d took %v and %d tries behind the checks", i+1, a.took, a.tries)
		}
	}
	if asked := srv.Stats().ByVerb["STAT"] - before.ByVerb["STAT"]; asked == 0 {
		t.Error("nothing was checked while the film played, so nothing was tested")
	}
	for i, c := range checks {
		select {
		case ev, more := <-c.events:
			t.Errorf("check %d ended before the film did: %+v (%v)", i, ev, more)
		default:
		}
	}
	t.Logf("the slowest piece took %v, the provider's own 200 ms among it", slowest.Round(time.Millisecond))
}

// A piece the provider answers only after AltMount's 2 s: AltMount has it at its first ask, and the provider is asked once
// more at most, on another connection.
func TestLatePieceComesAtTheFirstAsk(t *testing.T) {
	ctx := deadline(t)
	f := newFilm("late", 40, 4096)
	srv := startProvider(t, fakeprovider.Options{}, f)
	p := startProgram(t, ctx)
	p.configure(srv.Provider(), 10, patient())
	p.opensGate(copyOf(f, 0))
	late := []int{7, 21, 33}
	for _, i := range late {
		srv.SetFault(f.ids[i], fakeprovider.Fault{Delay: 3 * time.Second, Times: 1})
	}
	answers := p.readAll(f)
	for _, i := range late {
		if answers[i].tries != 1 {
			t.Errorf("AltMount asked %d times for late piece %d, want 1", answers[i].tries, i)
		}
		if n := srv.Stats().Count("BODY", f.ids[i]); n < 1 || n > 2 {
			t.Errorf("the provider was asked %d times for late piece %d, want 2 at most", n, i)
		}
	}
}
