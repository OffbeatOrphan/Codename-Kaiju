package gate_test

import (
	"context"
	"slices"
	"testing"
	"testing/synctest"
	"time"

	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/copies"
	"kaiju/distributor/internal/gate"
	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/settings"
)

func newGate(up nntp.Upstream, change func(*settings.Settings)) *gate.Gate {
	set := settings.Default()
	if change != nil {
		change(&set)
	}
	g := gate.New(up, nil)
	g.Configure(set)
	return g
}

func register(id string, pieces []string, firsts ...string) *copies.Registry {
	reg := copies.NewRegistry()
	reg.Register(copies.Copy{ID: id, Pieces: pieces, FirstPieces: firsts, Episodes: 1})
	return reg
}

// run is a Check under way inside a synctest bubble.
type run struct {
	events []api.Event
	done   chan struct{}
}

func start(g *gate.Gate, reg *copies.Registry, id string) *run {
	r := &run{done: make(chan struct{})}
	go func() {
		defer close(r.done)
		g.Check(context.Background(), reg, id, func(ev api.Event) { r.events = append(r.events, ev) })
	}()
	return r
}

func (r *run) types() []string {
	<-r.done
	out := []string{}
	for _, ev := range r.events {
		out = append(out, ev.Type)
	}
	return out
}

func wantTypes(t *testing.T, r *run, want ...string) {
	t.Helper()
	if got := r.types(); !slices.Equal(got, want) {
		t.Fatalf("events %+v, want %v", r.events, want)
	}
}

// after answers an ask once so much time went by on the wire.
func after(d time.Duration, conn int64, ask *recordedAsk, ans nntp.Answer) {
	ask.pending.MarkSent(conn)
	time.AfterFunc(d, func() { ask.resolve(ans) })
}

// --- The late retry ---

func TestAnAnswerThatIsNeitherYesNor430WaitsForTheOtherAsk(t *testing.T) {
	for _, tc := range []struct {
		name          string
		first, second nntp.Answer
		want          []string
	}{
		{"retry 502, first yes", nntp.Answer{Code: 223}, nntp.Answer{Code: 502}, []string{api.EventSend, api.EventGate}},
		{"retry 400, first 430", nntp.Answer{Code: 430}, nntp.Answer{Code: 400}, []string{api.EventBad}},
		{"both 502", nntp.Answer{Code: 502}, nntp.Answer{Code: 502}, []string{api.EventIncomplete}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				up := newFakeUpstream(func(ask *recordedAsk) {
					if ask.req.NotOn == 0 {
						after(700*time.Millisecond, 1, ask, tc.first)
					} else {
						after(50*time.Millisecond, 2, ask, tc.second)
					}
				})
				r := start(newGate(up, nil), register("c", makePieces("c", 1)), "c")
				wantTypes(t, r, tc.want...)
				if ms := r.events[0].MS; ms != 700 {
					t.Fatalf("settled after %d ms, want when the first ask was answered (700)", ms)
				}
			})
		})
	}
}

func TestTheLateRetryOfEveryPhaseGoesOutLikeTheFirstAsk(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		pieces := makePieces("c", 800)
		up := newFakeUpstream(nil)
		late := map[string]bool{}
		sent, ahead := 0, false
		up.handler = func(ask *recordedAsk) {
			sent++
			// One piece of the first 300, one of the rest, and one checked ahead are silent at first.
			if ask.req.NotOn == 0 && (sent == 10 || sent == 400 || ahead && len(late) == 2) {
				late[ask.req.MsgID] = true
				ask.pending.MarkSent(7)
				return
			}
			after(time.Millisecond, 1, ask, okAnswer(ask.req))
		}
		reg := register("c", pieces)
		g := newGate(up, nil)
		r := start(g, reg, "c")
		wantTypes(t, r, api.EventSend, api.EventGate)
		if ms := r.events[1].MS; ms > 2000 {
			t.Fatalf("the gate opened after %d ms: a late piece was waited for", ms)
		}
		ahead = true
		g.Ahead(context.Background(), reg, "c", func(n api.Notice) { t.Errorf("notice %+v", n) })

		asks := map[string][]nntp.Request{}
		for _, a := range up.snapshotAsks() {
			asks[a.req.MsgID] = append(asks[a.req.MsgID], a.req)
		}
		if len(late) != 3 {
			t.Fatalf("%d pieces were late, want 3", len(late))
		}
		for m := range late {
			if len(asks[m]) != 2 {
				t.Fatalf("a late piece was asked %d times, want 2", len(asks[m]))
			}
			want := asks[m][0]
			want.NotOn = 7
			if asks[m][1] != want {
				t.Fatalf("retry %+v, want %+v", asks[m][1], want)
			}
		}
	})
}

// --- How many asks wait at once ---

func TestAWholeSeasonPackFillsTheShareOfThePlan(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		up := newFakeUpstream(func(ask *recordedAsk) { after(50*time.Millisecond, 1, ask, okAnswer(ask.req)) })
		up.plan = 60
		reg := copies.NewRegistry()
		reg.Register(copies.Copy{ID: "pack", Pieces: makePieces("pack", 8000), Episodes: 8})
		r := start(newGate(up, nil), reg, "pack")
		wantTypes(t, r, api.EventSend, api.EventGate)
		if end := r.events[1]; end.Yes != 6000 || end.MS > 1100 {
			t.Fatalf("gate %+v, want 6000 pieces in about a second", end)
		}
		if up.peakSTAT != 360 {
			t.Fatalf("%d asks waited at once, want 60 %% of 60 connections x 10", up.peakSTAT)
		}
	})
}

func TestChecksUnderWayShareTheAsksEvenly(t *testing.T) {
	for _, tc := range []struct{ plan, all int }{{0, 40}, {1, 40}, {5, 40}, {20, 120}} {
		synctest.Test(t, func(t *testing.T) {
			up := newFakeUpstream(func(ask *recordedAsk) { after(10*time.Millisecond, 1, ask, okAnswer(ask.req)) })
			up.plan = tc.plan
			up.ownerOf = func(m string) string { return m[:1] }
			g := newGate(up, func(s *settings.Settings) { s.GateThreshold = 2000 })
			waiting := func() (all int, each map[string]int) {
				synctest.Wait()
				up.mu.Lock()
				defer up.mu.Unlock()
				each = map[string]int{}
				for id, n := range up.liveByCopy {
					if n > 0 {
						each[id] = n
					}
				}
				return up.liveSTAT, each
			}
			a := start(g, register("a", makePieces("a", 2000)), "a")
			if all, _ := waiting(); all != tc.all {
				t.Fatalf("plan %d: %d asks wait for one check, want %d", tc.plan, all, tc.all)
			}
			b := start(g, register("b", makePieces("b", 400)), "b")
			time.Sleep(25 * time.Millisecond)
			if all, each := waiting(); all != tc.all || each["a"] != tc.all/2 || each["b"] != tc.all/2 {
				t.Fatalf("plan %d: %v wait for two checks, want %d each", tc.plan, each, tc.all/2)
			}
			<-b.done
			time.Sleep(25 * time.Millisecond)
			if all, each := waiting(); all != tc.all || each["a"] != tc.all {
				t.Fatalf("plan %d: %v wait once the other check ended, want %d", tc.plan, each, tc.all)
			}
			<-a.done
		})
	}
}

// --- The copy changes under its check ---

func TestACopyRefusedOrForgottenDuringItsCheckGetsNoMoreEvents(t *testing.T) {
	for name, change := range map[string]func(*copies.Registry){
		"refused":   func(reg *copies.Registry) { reg.Set("c", func(s *copies.State) { s.Refused = true }) },
		"forgotten": func(reg *copies.Registry) { reg.Forget("c") },
	} {
		for _, at := range []int{10, 300, 301, 749} {
			t.Run(name, func(t *testing.T) {
				synctest.Test(t, func(t *testing.T) {
					reg := register("c", makePieces("c", 750))
					asked := 0
					up := newFakeUpstream(nil)
					up.handler = func(ask *recordedAsk) {
						if asked++; asked == at {
							change(reg)
						}
						after(time.Millisecond, 1, ask, okAnswer(ask.req))
					}
					want := []string{}
					if at > 300 {
						want = append(want, api.EventSend)
					}
					wantTypes(t, start(newGate(up, nil), reg, "c"), want...)
					if _, st, _ := reg.Get("c"); st.Verified && at <= 300 {
						t.Fatal("marked verified all the same")
					}
					if asked > at+40 {
						t.Fatalf("%d pieces asked after the copy was %s", asked-at, name)
					}
				})
			})
		}
	}
	t.Run("forgotten, and then a 502", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			reg := register("c", makePieces("c", 750))
			up := newFakeUpstream(nil)
			r := start(newGate(up, nil), reg, "c")
			synctest.Wait()
			reg.Forget("c")
			up.snapshotAsks()[5].resolve(nntp.Answer{Code: 502})
			wantTypes(t, r)
		})
	})
	t.Run("refused by someone else, and then a 430", func(t *testing.T) {
		for range 20 { // whichever the check sees first
			synctest.Test(t, func(t *testing.T) {
				reg := register("c", makePieces("c", 750))
				n := 0
				up := newFakeUpstream(func(ask *recordedAsk) {
					switch n++; n {
					case 1:
						ask.resolve(nntp.Answer{Code: 430})
					case 40:
						time.Sleep(time.Second)
						reg.Set("c", func(s *copies.State) { s.Refused = true })
					}
				})
				wantTypes(t, start(newGate(up, nil), reg, "c"))
			})
		}
	})
	t.Run("refused while nothing is answered", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			reg := register("c", makePieces("c", 750))
			up := newFakeUpstream(nil)
			r := start(newGate(up, nil), reg, "c")
			synctest.Wait()
			begin := time.Now()
			reg.Set("c", func(s *copies.State) { s.Refused = true })
			wantTypes(t, r)
			if dt := time.Since(begin); dt != 0 {
				t.Fatalf("the check went on for %v", dt)
			}
			for _, a := range up.snapshotAsks() {
				if a.ctx.Err() == nil {
					t.Fatal("an ask was not given up")
				}
			}
		})
	})
	t.Run("refused when the last yes ties with the slow clock", func(t *testing.T) {
		for range 20 {
			synctest.Test(t, func(t *testing.T) {
				reg := register("c", makePieces("c", 10))
				n := 0
				up := newFakeUpstream(func(ask *recordedAsk) {
					n++
					if n < 10 {
						after(0, 1, ask, okAnswer(ask.req))
						return
					}
					time.Sleep(5 * time.Second)
					reg.Set("c", func(s *copies.State) { s.Refused = true })
					ask.resolve(okAnswer(ask.req))
				})
				wantTypes(t, start(newGate(up, nil), reg, "c"))
				if _, st, _ := reg.Get("c"); st.Verified {
					t.Fatal("marked verified after refusal")
				}
			})
		}
	})
}

// The bytes of a first piece may take as long as they like, or never come: that it is there opens the gate.
func TestTheGateOpensWhileAFirstPieceIsStillFetched(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		pieces := makePieces("late", 400)
		reg := register("late", pieces, pieces[0], "outside@example.invalid")
		asked := map[string]bool{}
		up := newFakeUpstream(func(ask *recordedAsk) {
			if ask.req.Verb == nntp.STAT {
				asked[ask.req.MsgID] = true
				after(time.Millisecond, 1, ask, okAnswer(ask.req))
			}
		})
		r := start(newGate(up, nil), reg, "late")
		wantTypes(t, r, api.EventSend, api.EventGate)
		if !asked["outside@example.invalid"] {
			t.Error("a first piece outside the sample was not asked for")
		}
		for _, a := range up.snapshotAsks() {
			if a.req.Verb == nntp.BODY && a.ctx.Err() == nil {
				t.Errorf("%s is still fetched after the gate opened", a.req.MsgID)
			}
		}
	})
}

// --- Answers waiting when the end comes ---

// The check is held up at its last ask while the others are answered, and looks at all that happened at once.
func TestAnswersThatWaitWhenTheEndComesCount(t *testing.T) {
	const pieces = 30
	yes, no, odd := nntp.Answer{Code: 223}, nntp.Answer{Code: 430}, nntp.Answer{Code: 502}
	for _, tc := range []struct {
		name      string
		one, rest nntp.Answer
		until     time.Duration
		want      []string
		yes       int
	}{
		{"a 430, past the slow clock", no, yes, 5 * time.Second, []string{api.EventBad}, pieces - 1},
		{"every yes, past the slow clock", yes, yes, 5 * time.Second, []string{api.EventSend, api.EventGate}, pieces},
		{"a 430 among 502s", no, odd, time.Second, []string{api.EventBad}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for range 50 { // whichever the check sees first
				synctest.Test(t, func(t *testing.T) {
					n := 0
					up := newFakeUpstream(func(ask *recordedAsk) {
						n++
						switch n {
						case 17:
							after(0, 1, ask, tc.one)
						case pieces:
							time.Sleep(tc.until)
							ask.resolve(tc.rest)
						default:
							after(0, 1, ask, tc.rest)
						}
					})
					r := start(newGate(up, nil), register("c", makePieces("c", pieces)), "c")
					wantTypes(t, r, tc.want...)
					if got := r.events[len(r.events)-1].Yes; got != tc.yes {
						t.Fatalf("yes = %d, want %d", got, tc.yes)
					}
				})
			}
		})
	}
}
