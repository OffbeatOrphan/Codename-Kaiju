//go:build e2e

package e2e

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/fakeprovider"
	"kaiju/distributor/internal/settings"
)

// Check ahead reports a hole at its first missing piece and a big hole at BigHolePieces in a row, never refuses the
// copy, remembers what was missing, and neither holds back notices nor breaks a run on a silent piece.
func TestCheckAheadNotices(t *testing.T) {
	ctx := deadline(t)
	f := newFilm("ahead", 2500, 500)
	srv := startProvider(t, fakeprovider.Options{}, f)
	p := startProgram(t, ctx)
	set := patient()
	set.SendThreshold, set.GateThreshold = 100, 300
	set.BigHolePieces = 5
	set.RetryLate = 0.2
	p.configure(srv.Provider(), 10, set)
	p.opensGate(copyOf(f, 0))

	// Find unchecked pieces after the gate: a present piece, an isolated missing piece, and a gap of BigHolePieces+1
	// consecutive unchecked pieces (with a silent piece in the middle of the run).
	checked := srv.Stats().ByMsgID
	present, isolated, runStart := -1, -1, -1
	runSpan := set.BigHolePieces + 1
	for i := 1; i < len(f.ids); i++ {
		if len(checked[f.ids[i]]) > 0 {
			continue
		}
		if present < 0 {
			present = i
			continue
		}
		if isolated < 0 && i > present+1 {
			isolated = i
			continue
		}
		if isolated >= 0 && runStart < 0 && i > isolated+1 && i+runSpan <= len(f.ids) {
			ok := true
			for k := range runSpan {
				if len(checked[f.ids[i+k]]) > 0 {
					ok = false
					break
				}
			}
			if ok {
				runStart = i
				break
			}
		}
	}
	if present < 0 || isolated < 0 || runStart < 0 {
		t.Fatalf("did not find unchecked gaps: present=%d isolated=%d run=%d", present, isolated, runStart)
	}

	srv.RemoveArticle(f.ids[isolated])
	silentIdx := runStart + 2
	for k := range runSpan {
		if runStart+k == silentIdx {
			srv.SetFault(f.ids[silentIdx], fakeprovider.Fault{Silent: true})
		} else {
			srv.RemoveArticle(f.ids[runStart+k])
		}
	}

	noticeCtx, stopNotices := context.WithCancel(ctx)
	defer stopNotices()
	resp, err := p.send(noticeCtx, "GET", "/v1/notices", nil)
	if err != nil {
		t.Fatalf("GET /v1/notices: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		t.Fatalf("GET /v1/notices answered %d", resp.StatusCode)
	}
	notices := make(chan api.Notice, 32)
	go func() {
		defer close(notices)
		defer resp.Body.Close()
		for dec := json.NewDecoder(resp.Body); ; {
			var n api.Notice
			if dec.Decode(&n) != nil {
				return
			}
			notices <- n
		}
	}()

	p.playing(f.name, true)
	defer p.playing(f.name, false)

	var gotIsolated, gotRunHole, gotBigHole bool
	for !(gotIsolated && gotRunHole && gotBigHole) {
		select {
		case n, ok := <-notices:
			if !ok {
				t.Fatalf("notices closed early (isolated=%v runHole=%v bigHole=%v)", gotIsolated, gotRunHole, gotBigHole)
			}
			if n.Copy != f.name || n.Of != len(f.ids) {
				t.Errorf("unexpected notice metadata: %+v", n)
			}
			switch {
			case n.Type == "hole" && n.At == isolated:
				gotIsolated = true
			case n.Type == "hole" && n.At == runStart:
				gotRunHole = true
			case n.Type == "big_hole" && n.At == runStart:
				if n.Missing < 1+set.BigHolePieces {
					t.Errorf("big_hole missing=%d, want at least %d", n.Missing, 1+set.BigHolePieces)
				}
				gotBigHole = true
			}
		case <-ctx.Done():
			t.Fatalf("timed out waiting for notices (isolated=%v runHole=%v bigHole=%v)", gotIsolated, gotRunHole, gotBigHole)
		}
	}

	// The copy is not refused: present pieces still play, while a piece check-ahead found missing answers 430 from memory.
	if _, err := p.client().read(ctx, f, []int{present}); err != nil {
		t.Fatalf("present piece after check-ahead holes: %v", err)
	}
	before := srv.Stats().Count("BODY", f.ids[isolated])
	if code := p.code("BODY <" + f.ids[isolated] + ">"); code != 430 {
		t.Errorf("missing piece answered %d, want 430", code)
	}
	if after := srv.Stats().Count("BODY", f.ids[isolated]); after != before {
		t.Errorf("provider asked %d times for a piece check-ahead already found missing", after-before)
	}
}

// A STAT on the wire longer than retry_late_sec is asked again on another connection, and the first answer wins.
func TestLateStatRetriedOnAnotherConnection(t *testing.T) {
	ctx := deadline(t)
	f := newFilm("retrylate", 350, 500)
	srv := startProvider(t, fakeprovider.Options{}, f)
	const late = 0
	srv.SetFault(f.ids[late], fakeprovider.Fault{Delay: 5 * time.Second, Times: 1})
	p := startProgram(t, ctx)
	set := patient()
	set.RetryLate = 0.2
	set.SlowCopy = 3
	p.configure(srv.Provider(), 10, set)

	start := time.Now()
	p.opensGate(copyOf(f, 0))
	if took := time.Since(start); took >= 3*time.Second {
		t.Errorf("gate took %v, expected retry_late_sec to avoid waiting 5 s", took)
	}

	conns := map[int64]bool{}
	for _, a := range srv.Stats().Asks {
		if a.Verb == "STAT" && a.MsgID == f.ids[late] {
			conns[a.Conn] = true
		}
	}
	if len(conns) < 2 {
		t.Errorf("late piece %d saw STAT on %d distinct connections, want at least 2", late, len(conns))
	}
}

// Refusing or forgetting a copy while its check runs ends the check without emitting another event.
func TestCancelCheckOnRefuseOrDelete(t *testing.T) {
	ctx := deadline(t)
	for _, tc := range []struct {
		name   string
		method string
		suffix string
	}{
		{"refuse", "POST", "/refuse"},
		{"delete", "DELETE", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFilm("cancel"+tc.name, 400, 500)
			srv := startProvider(t, fakeprovider.Options{}, f)
			for _, id := range f.ids {
				srv.SetFault(id, fakeprovider.Fault{Delay: 5 * time.Second})
			}
			p := startProgram(t, ctx)
			p.configure(srv.Provider(), 10, patient())
			ck := p.check(copyOf(f, 0))
			if err := srv.Wait(ctx, func(s fakeprovider.Stats) bool { return s.ByVerb["STAT"] > 0 }); err != nil {
				t.Fatal(err)
			}
			p.call(tc.method, "/v1/copies/"+f.name+tc.suffix, nil, http.StatusNoContent, nil)
			if types, last := ck.ends(); types != "" {
				t.Errorf("after %s during check: got events %q (%+v), want none", tc.name, types, last)
			}
		})
	}
}

// A body that keeps coming is not silence, even when it takes much longer than silent_provider_sec.
func TestStreamingBodyIsNotSilence(t *testing.T) {
	for _, tc := range []struct {
		name   string
		silent settings.Seconds
	}{
		{"half", 0.5},
		{"short", 0.2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := deadline(t)
			f := newFilm("stream"+tc.name, 2, 192*1024)
			srv := startProvider(t, fakeprovider.Options{BytesPerSecPerConn: 64 * 1024}, f)
			p := startProgram(t, ctx)
			set := patient()
			set.SilentProvider = tc.silent
			p.configure(srv.Provider(), 10, set)
			c := p.client()
			c.attempt = 10 * time.Second
			answers, err := c.read(ctx, f, []int{0})
			if err != nil {
				t.Fatal(err)
			}
			if answers[0].tries != 1 {
				t.Errorf("streaming piece took %d tries, want 1 (no spurious 436)", answers[0].tries)
			}
		})
	}
}
