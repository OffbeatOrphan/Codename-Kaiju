package gate_test

import (
	"context"
	"fmt"
	"slices"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/copies"
	"kaiju/distributor/internal/gate"
	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/settings"
)

type recordedAsk struct {
	req     nntp.Request
	pending *nntp.Pending
	ctx     context.Context
	resolve func(nntp.Answer)
}

type fakeUpstream struct {
	mu         sync.Mutex
	handler    func(ask *recordedAsk)
	asks       []*recordedAsk
	liveSTAT   int
	peakSTAT   int
	liveBODY   int
	peakBODY   int
	liveAhead  int
	peakAhead  int
	liveByCopy map[string]int
	peakByCopy map[string]int
	ownerOf    func(msgid string) string
	plan       int
}

func newFakeUpstream(handler func(ask *recordedAsk)) *fakeUpstream {
	return &fakeUpstream{
		handler:    handler,
		liveByCopy: make(map[string]int),
		peakByCopy: make(map[string]int),
	}
}

func (u *fakeUpstream) bumpLiveLocked(req nntp.Request, delta int) {
	switch req.Verb {
	case nntp.STAT:
		if req.Priority == nntp.CheckAhead {
			u.liveAhead += delta
			if u.liveAhead > u.peakAhead {
				u.peakAhead = u.liveAhead
			}
		} else {
			u.liveSTAT += delta
			if u.liveSTAT > u.peakSTAT {
				u.peakSTAT = u.liveSTAT
			}
		}
	case nntp.BODY:
		u.liveBODY += delta
		if u.liveBODY > u.peakBODY {
			u.peakBODY = u.liveBODY
		}
	}
	if u.ownerOf != nil {
		if cid := u.ownerOf(req.MsgID); cid != "" {
			u.liveByCopy[cid] += delta
			if u.liveByCopy[cid] > u.peakByCopy[cid] {
				u.peakByCopy[cid] = u.liveByCopy[cid]
			}
		}
	}
}

func (u *fakeUpstream) Submit(ctx context.Context, req nntp.Request) *nntp.Pending {
	p := nntp.NewPending()
	ask := &recordedAsk{req: req, pending: p, ctx: ctx}

	var once sync.Once
	finish := func(ans nntp.Answer) {
		once.Do(func() {
			u.mu.Lock()
			u.bumpLiveLocked(req, -1)
			u.mu.Unlock()
			p.Resolve(ans)
		})
	}

	u.mu.Lock()
	u.bumpLiveLocked(req, +1)
	stop := context.AfterFunc(ctx, func() {
		finish(nntp.Answer{Reason: "cancelled"})
	})
	ask.resolve = func(ans nntp.Answer) {
		stop()
		finish(ans)
	}
	u.asks = append(u.asks, ask)
	h := u.handler
	u.mu.Unlock()

	if h != nil {
		h(ask)
	}
	return p
}

func (u *fakeUpstream) Status() nntp.PoolStatus { return nntp.PoolStatus{Plan: u.plan} }

func (u *fakeUpstream) snapshotAsks() []*recordedAsk {
	u.mu.Lock()
	defer u.mu.Unlock()
	out := make([]*recordedAsk, len(u.asks))
	copy(out, u.asks)
	return out
}

func makePieces(prefix string, n int) []string {
	out := make([]string, n)
	for i := range n {
		out[i] = fmt.Sprintf("%s-%05d@example.invalid", prefix, i)
	}
	return out
}

func okAnswer(req nntp.Request) nntp.Answer {
	if req.Verb == nntp.BODY {
		return nntp.Answer{Code: 222, MsgID: req.MsgID, Conn: 1, Body: []byte("body-" + req.MsgID + "\r\n.\r\n")}
	}
	return nntp.Answer{Code: 223, MsgID: req.MsgID, Conn: 1}
}

func TestSpreadSampleFirstLastAndThresholds(t *testing.T) {
	pieces := makePieces("film", 2000)
	reg := copies.NewRegistry()
	reg.Register(copies.Copy{ID: "c1", Pieces: pieces, FirstPieces: []string{pieces[0]}, Episodes: 1})

	var statsAtSend []string
	var up *fakeUpstream
	up = newFakeUpstream(func(ask *recordedAsk) {
		ask.pending.MarkSent(1)
		ask.resolve(okAnswer(ask.req))
	})

	g := gate.New(up, nil)
	var events []api.Event
	g.Check(context.Background(), reg, "c1", func(ev api.Event) {
		events = append(events, ev)
		if ev.Type == api.EventSend {
			_, st, _ := reg.Get("c1")
			if !st.Verified {
				t.Errorf("copy not marked Verified before send event")
			}
			for _, a := range up.snapshotAsks() {
				if a.req.Verb == nntp.STAT {
					statsAtSend = append(statsAtSend, a.req.MsgID)
				}
				if a.req.Verb == nntp.BODY {
					t.Errorf("unexpected BODY before send: %s", a.req.MsgID)
				}
			}
		}
	})

	if len(events) != 2 || events[0].Type != api.EventSend || events[1].Type != api.EventGate {
		t.Fatalf("events = %+v, want [send, gate]", events)
	}
	if events[0].Yes != 300 || events[0].Asked != 300 {
		t.Fatalf("send event = %+v, want Yes=300 Asked=300", events[0])
	}
	if events[1].Yes != 750 || events[1].Asked != 750 {
		t.Fatalf("gate event = %+v, want Yes=750 Asked=750", events[1])
	}

	// Verify send sample: 300 unique pieces including first and last, spread across all 10 deciles.
	if len(statsAtSend) != 300 {
		t.Fatalf("stats before send = %d, want 300", len(statsAtSend))
	}
	idxOf := make(map[string]int, len(pieces))
	for i, m := range pieces {
		idxOf[m] = i
	}
	if !slices.Contains(statsAtSend, pieces[0]) || !slices.Contains(statsAtSend, pieces[len(pieces)-1]) {
		t.Fatalf("send sample must include first and last piece")
	}
	sendDeciles := make([]int, 10)
	for _, m := range statsAtSend {
		sendDeciles[idxOf[m]/200]++
	}
	for d, c := range sendDeciles {
		if c < 25 || c > 35 {
			t.Errorf("send decile %d got %d pieces, want ~30", d, c)
		}
	}

	// Verify gate sample: 750 unique STATs including first and last, spread across all 10 deciles.
	seen := make(map[string]bool)
	gateDeciles := make([]int, 10)
	for _, a := range up.snapshotAsks() {
		if a.req.Side != nntp.KaijuSide {
			t.Errorf("ask %s used side %v, want KaijuSide", a.req.MsgID, a.req.Side)
		}
		if a.req.Verb == nntp.STAT {
			if a.req.Priority != nntp.Check {
				t.Errorf("STAT priority = %v, want Check", a.req.Priority)
			}
			if seen[a.req.MsgID] {
				t.Errorf("piece %s asked twice", a.req.MsgID)
			}
			seen[a.req.MsgID] = true
			gateDeciles[idxOf[a.req.MsgID]/200]++
		}
	}
	if len(seen) != 750 {
		t.Fatalf("unique STATs = %d, want 750", len(seen))
	}
	if !seen[pieces[0]] || !seen[pieces[len(pieces)-1]] {
		t.Fatalf("gate sample must include first and last piece")
	}
	for d, c := range gateDeciles {
		if c < 70 || c > 80 {
			t.Errorf("gate decile %d got %d pieces, want ~75", d, c)
		}
	}
}

func TestFewerPiecesThanSendThreshold(t *testing.T) {
	pieces := makePieces("short", 120)
	firsts := []string{pieces[0], pieces[60]}
	reg := copies.NewRegistry()
	reg.Register(copies.Copy{ID: "short", Pieces: pieces, FirstPieces: firsts, Episodes: 1})

	up := newFakeUpstream(func(ask *recordedAsk) {
		ask.pending.MarkSent(1)
		ask.resolve(okAnswer(ask.req))
	})
	g := gate.New(up, nil)

	var events []api.Event
	g.Check(context.Background(), reg, "short", func(ev api.Event) {
		events = append(events, ev)
	})

	if len(events) != 2 || events[0].Type != api.EventSend || events[1].Type != api.EventGate {
		t.Fatalf("events = %+v, want [send, gate]", events)
	}
	if events[0].Yes != 120 || events[0].Asked != 120 {
		t.Fatalf("send = %+v, want Yes=120 Asked=120", events[0])
	}
	if events[1].Yes != 120 || events[1].Asked != 120 {
		t.Fatalf("gate = %+v, want Yes=120 Asked=120", events[1])
	}
	for _, f := range firsts {
		if p := reg.Piece(f); p.Held == nil {
			t.Errorf("first piece %s not held", f)
		}
	}
}

func TestExactly300And750Pieces(t *testing.T) {
	for _, tc := range []struct {
		name         string
		total        int
		wantSend     int
		wantGate     int
		wantTailSTAT int
	}{
		{name: "exactly_300", total: 300, wantSend: 300, wantGate: 300, wantTailSTAT: 0},
		{name: "exactly_750", total: 750, wantSend: 300, wantGate: 750, wantTailSTAT: 450},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pieces := makePieces(tc.name, tc.total)
			reg := copies.NewRegistry()
			reg.Register(copies.Copy{ID: tc.name, Pieces: pieces, Episodes: 1})

			up := newFakeUpstream(func(ask *recordedAsk) {
				ask.pending.MarkSent(1)
				ask.resolve(okAnswer(ask.req))
			})
			g := gate.New(up, nil)

			var events []api.Event
			var statsAtSend int
			g.Check(context.Background(), reg, tc.name, func(ev api.Event) {
				events = append(events, ev)
				if ev.Type == api.EventSend {
					statsAtSend = len(up.snapshotAsks())
				}
			})

			if len(events) != 2 || events[0].Type != api.EventSend || events[1].Type != api.EventGate {
				t.Fatalf("events = %+v, want [send, gate]", events)
			}
			if events[0].Yes != tc.wantSend || events[0].Asked != tc.wantSend {
				t.Fatalf("send = %+v, want %d", events[0], tc.wantSend)
			}
			if events[1].Yes != tc.wantGate || events[1].Asked != tc.wantGate {
				t.Fatalf("gate = %+v, want %d", events[1], tc.wantGate)
			}
			totalSTATs := len(up.snapshotAsks())
			if gotTail := totalSTATs - statsAtSend; gotTail != tc.wantTailSTAT {
				t.Fatalf("tail STATs = %d, want %d", gotTail, tc.wantTailSTAT)
			}
		})
	}
}

func TestWholeSeasonPackOf8Episodes(t *testing.T) {
	t.Run("full_8_episodes_6000_gate", func(t *testing.T) {
		pieces := makePieces("pack8", 8000)
		reg := copies.NewRegistry()
		reg.Register(copies.Copy{ID: "pack8", Pieces: pieces, Episodes: 8})

		up := newFakeUpstream(func(ask *recordedAsk) {
			ask.pending.MarkSent(1)
			ask.resolve(okAnswer(ask.req))
		})
		g := gate.New(up, nil)

		var events []api.Event
		g.Check(context.Background(), reg, "pack8", func(ev api.Event) {
			events = append(events, ev)
		})

		if len(events) != 2 || events[0].Type != api.EventSend || events[1].Type != api.EventGate {
			t.Fatalf("events = %+v, want [send, gate]", events)
		}
		if events[0].Yes != 300 || events[0].Asked != 300 {
			t.Fatalf("send = %+v, want Yes=300 Asked=300", events[0])
		}
		if events[1].Yes != 6000 || events[1].Asked != 6000 {
			t.Fatalf("gate = %+v, want Yes=6000 Asked=6000", events[1])
		}
		asks := up.snapshotAsks()
		if len(asks) != 6000 {
			t.Fatalf("total STAT asks = %d, want 6000", len(asks))
		}
		seen := make(map[string]bool, 6000)
		for _, a := range asks {
			seen[a.req.MsgID] = true
		}
		if !seen[pieces[0]] || !seen[pieces[len(pieces)-1]] || len(seen) != 6000 {
			t.Fatalf("expected 6000 unique pieces including first and last, got %d", len(seen))
		}
	})

	t.Run("8_episodes_capped_at_total_pieces", func(t *testing.T) {
		pieces := makePieces("pack8small", 1800)
		reg := copies.NewRegistry()
		reg.Register(copies.Copy{ID: "pack8small", Pieces: pieces, Episodes: 8})

		up := newFakeUpstream(func(ask *recordedAsk) {
			ask.pending.MarkSent(1)
			ask.resolve(okAnswer(ask.req))
		})
		g := gate.New(up, nil)

		var events []api.Event
		g.Check(context.Background(), reg, "pack8small", func(ev api.Event) {
			events = append(events, ev)
		})

		if len(events) != 2 || events[1].Type != api.EventGate || events[1].Yes != 1800 || events[1].Asked != 1800 {
			t.Fatalf("events = %+v, want send then gate at 1800", events)
		}
	})
}

func TestDuplicateMessageIDListedTwiceIsAskedOnce(t *testing.T) {
	base := makePieces("dup", 10)
	pieces := append(slices.Clone(base), base...)
	firsts := []string{base[0], base[0], base[5], base[5]}

	reg := copies.NewRegistry()
	reg.Register(copies.Copy{ID: "dup", Pieces: pieces, FirstPieces: firsts, Episodes: 1})

	up := newFakeUpstream(func(ask *recordedAsk) {
		ask.pending.MarkSent(1)
		ask.resolve(okAnswer(ask.req))
	})
	g := gate.New(up, nil)

	var events []api.Event
	g.Check(context.Background(), reg, "dup", func(ev api.Event) {
		events = append(events, ev)
	})

	if len(events) != 2 || events[0].Yes != 10 || events[0].Asked != 10 || events[1].Yes != 10 || events[1].Asked != 10 {
		t.Fatalf("events = %+v, want Yes=10 Asked=10", events)
	}
	statCounts := map[string]int{}
	bodyCounts := map[string]int{}
	for _, a := range up.snapshotAsks() {
		if a.req.Verb == nntp.STAT {
			statCounts[a.req.MsgID]++
		} else if a.req.Verb == nntp.BODY {
			bodyCounts[a.req.MsgID]++
		}
	}
	if len(statCounts) != 10 {
		t.Fatalf("unique STATs = %d, want 10", len(statCounts))
	}
	for mid, c := range statCounts {
		if c != 1 {
			t.Errorf("STAT %s asked %d times, want 1", mid, c)
		}
	}
	if len(bodyCounts) != 2 {
		t.Fatalf("unique BODYs = %d, want 2", len(bodyCounts))
	}
	for mid, c := range bodyCounts {
		if c != 1 {
			t.Errorf("BODY %s asked %d times, want 1", mid, c)
		}
	}
}

func TestSlowCopyGivesWayAfterSlowCopySec(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		pieces := makePieces("slow", 500)
		reg := copies.NewRegistry()
		reg.Register(copies.Copy{ID: "slow", Pieces: pieces, Episodes: 1})

		var answered int
		up := newFakeUpstream(func(ask *recordedAsk) {
			// Answer the first 12 immediately; leave all remaining asks silent (queued, not sent).
			if answered < 12 {
				answered++
				ask.pending.MarkSent(1)
				ask.resolve(okAnswer(ask.req))
			}
		})

		set := settings.Default()
		set.StatInflight = 10 // window = 40
		set.SlowCopy = 4.5
		g := gate.New(up, nil)
		g.Configure(set)

		var (
			mu     sync.Mutex
			events []api.Event
			done   = make(chan struct{})
		)
		go func() {
			defer close(done)
			g.Check(context.Background(), reg, "slow", func(ev api.Event) {
				mu.Lock()
				events = append(events, ev)
				mu.Unlock()
			})
		}()

		time.Sleep(4500*time.Millisecond - time.Millisecond)
		synctest.Wait()
		mu.Lock()
		gotBefore := len(events)
		mu.Unlock()
		if gotBefore != 0 {
			t.Fatalf("emitted %d events before slow_copy_sec elapsed", gotBefore)
		}

		time.Sleep(time.Millisecond)
		synctest.Wait()
		<-done

		if len(events) != 1 || events[0].Type != api.EventSlow {
			t.Fatalf("events = %+v, want single slow event", events)
		}
		ev := events[0]
		if ev.Yes != 12 || ev.Asked != 52 || ev.MS != 4500 {
			t.Fatalf("slow event = %+v, want Yes=12 Asked=52 MS=4500", ev)
		}
		_, st, _ := reg.Get("slow")
		if st.Verified || st.Refused {
			t.Fatalf("slow copy state = %+v, want Verified=false Refused=false", st)
		}
		// Every still-pending ask must be cancelled.
		cancelled := 0
		for _, a := range up.snapshotAsks()[12:] {
			if a.ctx.Err() == nil {
				t.Errorf("ask %s not cancelled after slow", a.req.MsgID)
			} else {
				cancelled++
			}
		}
		if cancelled != 40 {
			t.Fatalf("cancelled = %d, want 40", cancelled)
		}
	})
}

func TestFirstPiecesFetchedAtPrepare8AtATimeAndHeldBeforeGate(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		pieces := makePieces("vols", 400)
		firsts := make([]string, 20)
		for i := range 20 {
			firsts[i] = pieces[i*20]
		}
		reg := copies.NewRegistry()
		reg.Register(copies.Copy{ID: "vols", Pieces: pieces, FirstPieces: firsts, Episodes: 1})

		var (
			mu          sync.Mutex
			heldBodies  []*recordedAsk
			bodyStarted = make(chan struct{}, 20)
		)
		up := newFakeUpstream(func(ask *recordedAsk) {
			ask.pending.MarkSent(1)
			if ask.req.Verb == nntp.STAT {
				ask.resolve(okAnswer(ask.req))
				return
			}
			if ask.req.Priority != nntp.Prepare || ask.req.Side != nntp.KaijuSide {
				t.Errorf("first piece BODY request = %+v, want Prepare + KaijuSide", ask.req)
			}
			mu.Lock()
			heldBodies = append(heldBodies, ask)
			mu.Unlock()
			bodyStarted <- struct{}{}
		})

		set := settings.Default()
		set.SendThreshold = 300
		set.GateThreshold = 400
		g := gate.New(up, nil)
		g.Configure(set)

		var (
			evMu   sync.Mutex
			events []api.Event
			done   = make(chan struct{})
		)
		go func() {
			defer close(done)
			g.Check(context.Background(), reg, "vols", func(ev api.Event) {
				if ev.Type == api.EventGate {
					for _, f := range firsts {
						want := "body-" + f + "\r\n.\r\n"
						if got := string(reg.Piece(f).Held); got != want {
							t.Errorf("first piece %s held = %q, want %q before gate", f, got, want)
						}
					}
				}
				evMu.Lock()
				events = append(events, ev)
				evMu.Unlock()
			})
		}()

		synctest.Wait()

		// All 400 STATs are done, and exactly 8 BODYs should be in flight; gate must NOT have fired yet.
		evMu.Lock()
		if len(events) != 1 || events[0].Type != api.EventSend {
			t.Fatalf("events while BODYs pending = %+v, want [send] only", events)
		}
		evMu.Unlock()

		mu.Lock()
		if len(heldBodies) != 8 {
			t.Fatalf("concurrent BODYs = %d, want 8", len(heldBodies))
		}
		mu.Unlock()

		// Resolve BODYs in waves; verify peak never exceeds 8 and gate waits until the 20th is held.
		resolved := 0
		for resolved < 20 {
			mu.Lock()
			var batch []*recordedAsk
			if resolved < len(heldBodies) {
				batch = append(batch, heldBodies[resolved:]...)
			}
			mu.Unlock()
			if len(batch) == 0 {
				<-bodyStarted
				synctest.Wait()
				continue
			}
			// Keep the very last one held momentarily to assert gate waits for all 20.
			for _, a := range batch {
				if resolved == 19 {
					synctest.Wait()
					evMu.Lock()
					if len(events) != 1 {
						t.Fatalf("gate fired before last first piece held: %+v", events)
					}
					evMu.Unlock()
				}
				a.resolve(okAnswer(a.req))
				resolved++
				synctest.Wait()
			}
		}

		<-done

		up.mu.Lock()
		peakBody := up.peakBODY
		up.mu.Unlock()
		if peakBody != 8 {
			t.Fatalf("peak concurrent BODYs = %d, want 8", peakBody)
		}
		if len(events) != 2 || events[1].Type != api.EventGate || events[1].Yes != 400 || events[1].Asked != 400 {
			t.Fatalf("events = %+v, want [send, gate(400/400)]", events)
		}
	})
}

func Test430AsLastAnswer(t *testing.T) {
	t.Run("phase1_last_of_300", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			pieces := makePieces("last300", 500)
			reg := copies.NewRegistry()
			reg.Register(copies.Copy{ID: "last300", Pieces: pieces, Episodes: 1})

			var (
				mu      sync.Mutex
				count   int
				lastAsk *recordedAsk
			)
			up := newFakeUpstream(func(ask *recordedAsk) {
				ask.pending.MarkSent(1)
				mu.Lock()
				count++
				n := count
				if n == 300 {
					lastAsk = ask
					mu.Unlock()
					return
				}
				mu.Unlock()
				ask.resolve(okAnswer(ask.req))
			})
			g := gate.New(up, nil)

			var (
				events []api.Event
				done   = make(chan struct{})
			)
			go func() {
				defer close(done)
				g.Check(context.Background(), reg, "last300", func(ev api.Event) {
					events = append(events, ev)
					if ev.Type == api.EventBad {
						_, st, _ := reg.Get("last300")
						if !st.Refused {
							t.Errorf("copy not refused before bad event")
						}
						if st.Verified {
							t.Errorf("copy should not be verified on phase 1 bad")
						}
					}
				})
			}()

			// Wait until all 299 other answers are processed and only the 300th ask remains.
			synctest.Wait()
			mu.Lock()
			target := lastAsk
			mu.Unlock()
			if target == nil {
				t.Fatalf("300th ask was not submitted")
			}

			target.resolve(nntp.Answer{Code: 430, MsgID: target.req.MsgID, Conn: 1})
			<-done

			if len(events) != 1 || events[0].Type != api.EventBad {
				t.Fatalf("events = %+v, want single bad event", events)
			}
			if events[0].Yes != 299 || events[0].Asked != 300 {
				t.Fatalf("bad event = %+v, want Yes=299 Asked=300", events[0])
			}
			if !reg.Piece(target.req.MsgID).Missing {
				t.Errorf("430 piece not marked missing")
			}
		})
	})

	t.Run("phase2_last_of_750", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			pieces := makePieces("last750", 900)
			reg := copies.NewRegistry()
			reg.Register(copies.Copy{ID: "last750", Pieces: pieces, Episodes: 1})

			var (
				mu      sync.Mutex
				count   int
				lastAsk *recordedAsk
			)
			up := newFakeUpstream(func(ask *recordedAsk) {
				ask.pending.MarkSent(1)
				mu.Lock()
				count++
				n := count
				if n == 750 {
					lastAsk = ask
					mu.Unlock()
					return
				}
				mu.Unlock()
				ask.resolve(okAnswer(ask.req))
			})
			g := gate.New(up, nil)

			var (
				events []api.Event
				done   = make(chan struct{})
			)
			go func() {
				defer close(done)
				g.Check(context.Background(), reg, "last750", func(ev api.Event) {
					events = append(events, ev)
					if ev.Type == api.EventBad {
						_, st, _ := reg.Get("last750")
						if !st.Refused {
							t.Errorf("copy not refused before bad event")
						}
					}
				})
			}()

			// Wait until send fired and all 749 other answers are processed.
			synctest.Wait()
			mu.Lock()
			target := lastAsk
			mu.Unlock()
			if target == nil {
				t.Fatalf("750th ask was not submitted")
			}

			target.resolve(nntp.Answer{Code: 430, MsgID: target.req.MsgID, Conn: 1})
			<-done

			if len(events) != 2 || events[0].Type != api.EventSend || events[1].Type != api.EventBad {
				t.Fatalf("events = %+v, want [send, bad]", events)
			}
			if events[1].Yes != 749 || events[1].Asked != 750 {
				t.Fatalf("bad event = %+v, want Yes=749 Asked=750", events[1])
			}
			if !reg.Piece(target.req.MsgID).Missing {
				t.Errorf("430 piece not marked missing")
			}
		})
	})
}

func TestFirstFailureEndsAtOnceRefusesBeforeBadAndCancelsRemaining(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		pieces := makePieces("ff", 500)
		reg := copies.NewRegistry()
		reg.Register(copies.Copy{ID: "ff", Pieces: pieces, Episodes: 1})

		var (
			mu   sync.Mutex
			asks []*recordedAsk
		)
		up := newFakeUpstream(func(ask *recordedAsk) {
			mu.Lock()
			idx := len(asks)
			asks = append(asks, ask)
			mu.Unlock()
			ask.pending.MarkSent(1)
			if idx < 5 {
				ask.resolve(okAnswer(ask.req))
			}
			// Index 5..39 stay open until we trigger 430 on index 5.
		})
		g := gate.New(up, nil)

		var (
			events []api.Event
			done   = make(chan struct{})
		)
		go func() {
			defer close(done)
			g.Check(context.Background(), reg, "ff", func(ev api.Event) {
				if ev.Type == api.EventBad {
					_, st, _ := reg.Get("ff")
					if !st.Refused {
						t.Errorf("copy must be refused before bad goes out")
					}
					// All remaining in-flight asks must already be cancelled.
					mu.Lock()
					for i := 6; i < len(asks); i++ {
						if asks[i].ctx.Err() == nil {
							t.Errorf("in-flight ask %d not cancelled before bad", i)
						}
					}
					mu.Unlock()
				}
				events = append(events, ev)
			})
		}()

		synctest.Wait()
		mu.Lock()
		if len(asks) != 45 {
			t.Fatalf("asks submitted = %d, want 45 (5 done + 40 window)", len(asks))
		}
		target := asks[5]
		mu.Unlock()

		target.resolve(nntp.Answer{Code: 430, MsgID: target.req.MsgID, Conn: 1})
		<-done

		if len(events) != 1 || events[0].Type != api.EventBad || events[0].Yes != 5 || events[0].Asked != 45 {
			t.Fatalf("events = %+v, want [bad(Yes=5 Asked=45)]", events)
		}
	})
}

func Test430OnFirstPieceAfterSend(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		pieces := makePieces("fp430", 500)
		firsts := []string{pieces[0], pieces[100], pieces[200]}
		reg := copies.NewRegistry()
		reg.Register(copies.Copy{ID: "fp430", Pieces: pieces, FirstPieces: firsts, Episodes: 1})

		var (
			mu       sync.Mutex
			tailAsks []*recordedAsk
			bodyAsks []*recordedAsk
			sendSeen bool
		)
		up := newFakeUpstream(func(ask *recordedAsk) {
			ask.pending.MarkSent(1)
			mu.Lock()
			inPhase2 := sendSeen
			mu.Unlock()
			if !inPhase2 {
				ask.resolve(okAnswer(ask.req))
				return
			}
			mu.Lock()
			if ask.req.Verb == nntp.BODY {
				bodyAsks = append(bodyAsks, ask)
			} else {
				tailAsks = append(tailAsks, ask)
				if len(tailAsks) <= 10 {
					mu.Unlock()
					ask.resolve(okAnswer(ask.req))
					return
				}
			}
			mu.Unlock()
		})
		g := gate.New(up, nil)

		var (
			events []api.Event
			done   = make(chan struct{})
		)
		go func() {
			defer close(done)
			g.Check(context.Background(), reg, "fp430", func(ev api.Event) {
				events = append(events, ev)
				if ev.Type == api.EventSend {
					mu.Lock()
					sendSeen = true
					mu.Unlock()
				}
				if ev.Type == api.EventBad {
					_, st, _ := reg.Get("fp430")
					if !st.Refused {
						t.Errorf("copy not refused before bad on first_piece_430")
					}
				}
			})
		}()

		synctest.Wait()
		mu.Lock()
		if len(bodyAsks) != 3 {
			t.Fatalf("body asks = %d, want 3", len(bodyAsks))
		}
		badFirst := bodyAsks[1]
		mu.Unlock()

		badFirst.resolve(nntp.Answer{Code: 430, MsgID: badFirst.req.MsgID, Conn: 1})
		<-done

		if len(events) != 2 || events[0].Type != api.EventSend || events[1].Type != api.EventBad {
			t.Fatalf("events = %+v, want [send, bad]", events)
		}
		if events[1].Reason != "first_piece_430" {
			t.Fatalf("reason = %q, want first_piece_430", events[1].Reason)
		}
		if events[1].Yes != 310 {
			t.Fatalf("Yes = %d, want 310", events[1].Yes)
		}
		if !reg.Piece(badFirst.req.MsgID).Missing {
			t.Errorf("first piece 430 not marked missing")
		}
		// Remaining tail STATs and other BODYs must be cancelled.
		mu.Lock()
		for i := 10; i < len(tailAsks); i++ {
			if tailAsks[i].ctx.Err() == nil {
				t.Errorf("tail STAT %d not cancelled", i)
			}
		}
		for i, a := range bodyAsks {
			if i != 1 && a.ctx.Err() == nil {
				t.Errorf("other BODY %d not cancelled", i)
			}
		}
		mu.Unlock()
	})
}

func Test502AndOtherFailuresGiveIncompleteNeverBad(t *testing.T) {
	cases := []struct {
		name      string
		failAt    string // "phase1_stat", "phase2_stat", "phase2_body", "phase1_disconnect"
		ans       nntp.Answer
		wantTypes []string
	}{
		{
			name:      "phase1_502",
			failAt:    "phase1_stat",
			ans:       nntp.Answer{Code: 502, Conn: 1},
			wantTypes: []string{api.EventIncomplete},
		},
		{
			name:      "phase2_tail_502",
			failAt:    "phase2_stat",
			ans:       nntp.Answer{Code: 502, Conn: 1},
			wantTypes: []string{api.EventSend, api.EventIncomplete},
		},
		{
			name:      "phase2_first_piece_502",
			failAt:    "phase2_body",
			ans:       nntp.Answer{Code: 502, Conn: 1},
			wantTypes: []string{api.EventSend, api.EventIncomplete},
		},
		{
			name:      "phase1_disconnect_code0",
			failAt:    "phase1_disconnect",
			ans:       nntp.Answer{Code: 0, Reason: "disconnect"},
			wantTypes: []string{api.EventIncomplete},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			pieces := makePieces(tc.name, 400)
			reg := copies.NewRegistry()
			reg.Register(copies.Copy{ID: tc.name, Pieces: pieces, FirstPieces: []string{pieces[0]}, Episodes: 1})

			var statCount int
			up := newFakeUpstream(func(ask *recordedAsk) {
				ask.pending.MarkSent(1)
				if ask.req.Verb == nntp.STAT {
					statCount++
					if (tc.failAt == "phase1_stat" || tc.failAt == "phase1_disconnect") && statCount == 20 {
						ans := tc.ans
						ans.MsgID = ask.req.MsgID
						ask.resolve(ans)
						return
					}
					if tc.failAt == "phase2_stat" && statCount == 320 {
						ans := tc.ans
						ans.MsgID = ask.req.MsgID
						ask.resolve(ans)
						return
					}
				}
				if ask.req.Verb == nntp.BODY && tc.failAt == "phase2_body" {
					ans := tc.ans
					ans.MsgID = ask.req.MsgID
					ask.resolve(ans)
					return
				}
				ask.resolve(okAnswer(ask.req))
			})
			g := gate.New(up, nil)

			var events []api.Event
			g.Check(context.Background(), reg, tc.name, func(ev api.Event) {
				events = append(events, ev)
			})

			gotTypes := make([]string, len(events))
			for i, ev := range events {
				gotTypes[i] = ev.Type
			}
			if !slices.Equal(gotTypes, tc.wantTypes) {
				t.Fatalf("events = %+v, want types %v", events, tc.wantTypes)
			}
			_, st, _ := reg.Get(tc.name)
			if st.Refused {
				t.Fatalf("non-430 failure must never refuse the copy")
			}
		})
	}
}

func TestLatePieceBothWaysAndCode0Waits(t *testing.T) {
	t.Run("queued_time_does_not_start_retry_clock", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			pieces := makePieces("lateq", 1)
			reg := copies.NewRegistry()
			reg.Register(copies.Copy{ID: "lateq", Pieces: pieces, Episodes: 1})

			up := newFakeUpstream(nil)
			set := settings.Default()
			set.RetryLate = 0.5
			set.SlowCopy = 5.0
			g := gate.New(up, nil)
			g.Configure(set)

			done := make(chan struct{})
			go func() {
				defer close(done)
				g.Check(context.Background(), reg, "lateq", func(api.Event) {})
			}()

			synctest.Wait()
			// Wait 1.5s while still queued (MarkSent NOT called): no retry may be sent.
			time.Sleep(1500 * time.Millisecond)
			synctest.Wait()
			asks := up.snapshotAsks()
			if len(asks) != 1 {
				t.Fatalf("asks while queued = %d, want 1", len(asks))
			}

			// Now mark sent on conn 7; wait 499ms: still no retry.
			asks[0].pending.MarkSent(7)
			time.Sleep(499 * time.Millisecond)
			synctest.Wait()
			if len(up.snapshotAsks()) != 1 {
				t.Fatalf("retry fired before retry_late_sec on wire")
			}

			// 1ms more reaches 500ms on wire: retry must be sent with NotOn=7.
			time.Sleep(time.Millisecond)
			synctest.Wait()
			asks = up.snapshotAsks()
			if len(asks) != 2 {
				t.Fatalf("asks after 500ms on wire = %d, want 2", len(asks))
			}
			if asks[1].req.NotOn != 7 {
				t.Fatalf("retry NotOn = %d, want 7", asks[1].req.NotOn)
			}

			asks[1].resolve(nntp.Answer{Code: 223, MsgID: pieces[0], Conn: 8})
			<-done
		})
	})

	t.Run("second_wins_cancels_first", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			pieces := makePieces("late2", 1)
			reg := copies.NewRegistry()
			reg.Register(copies.Copy{ID: "late2", Pieces: pieces, Episodes: 1})

			up := newFakeUpstream(func(ask *recordedAsk) {
				if ask.req.NotOn == 0 {
					ask.pending.MarkSent(11)
				} else {
					ask.pending.MarkSent(12)
				}
			})
			set := settings.Default()
			set.RetryLate = 0.5
			g := gate.New(up, nil)
			g.Configure(set)

			var events []api.Event
			done := make(chan struct{})
			go func() {
				defer close(done)
				g.Check(context.Background(), reg, "late2", func(ev api.Event) {
					events = append(events, ev)
				})
			}()

			time.Sleep(500 * time.Millisecond)
			synctest.Wait()
			asks := up.snapshotAsks()
			if len(asks) != 2 || asks[1].req.NotOn != 11 {
				t.Fatalf("expected 2 asks with NotOn=11, got %d", len(asks))
			}

			asks[1].resolve(nntp.Answer{Code: 223, MsgID: pieces[0], Conn: 12})
			<-done

			if asks[0].ctx.Err() == nil {
				t.Errorf("first ask was not cancelled when second won")
			}
			if len(events) != 2 || events[1].Type != api.EventGate || events[1].Yes != 1 || events[1].Asked != 1 {
				t.Fatalf("events = %+v, want [send, gate(1/1)]", events)
			}
		})
	})

	t.Run("first_wins_cancels_second", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			pieces := makePieces("late1", 1)
			reg := copies.NewRegistry()
			reg.Register(copies.Copy{ID: "late1", Pieces: pieces, Episodes: 1})

			up := newFakeUpstream(func(ask *recordedAsk) {
				if ask.req.NotOn == 0 {
					ask.pending.MarkSent(21)
				} else {
					ask.pending.MarkSent(22)
				}
			})
			set := settings.Default()
			set.RetryLate = 0.5
			g := gate.New(up, nil)
			g.Configure(set)

			var events []api.Event
			done := make(chan struct{})
			go func() {
				defer close(done)
				g.Check(context.Background(), reg, "late1", func(ev api.Event) {
					events = append(events, ev)
				})
			}()

			time.Sleep(500 * time.Millisecond)
			synctest.Wait()
			asks := up.snapshotAsks()
			if len(asks) != 2 || asks[1].req.NotOn != 21 {
				t.Fatalf("expected 2 asks with NotOn=21, got %d", len(asks))
			}

			asks[0].resolve(nntp.Answer{Code: 223, MsgID: pieces[0], Conn: 21})
			<-done

			if asks[1].ctx.Err() == nil {
				t.Errorf("second ask was not cancelled when first won")
			}
			if len(events) != 2 || events[1].Type != api.EventGate || events[1].Yes != 1 || events[1].Asked != 1 {
				t.Fatalf("events = %+v, want [send, gate(1/1)]", events)
			}
		})
	})

	for _, firstToDrop := range []int{0, 1} {
		name := fmt.Sprintf("code0_on_ask_%d_waits_for_other", firstToDrop)
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				pieces := makePieces(name, 1)
				reg := copies.NewRegistry()
				reg.Register(copies.Copy{ID: name, Pieces: pieces, Episodes: 1})

				up := newFakeUpstream(func(ask *recordedAsk) {
					if ask.req.NotOn == 0 {
						ask.pending.MarkSent(31)
					} else {
						ask.pending.MarkSent(32)
					}
				})
				set := settings.Default()
				set.RetryLate = 0.5
				g := gate.New(up, nil)
				g.Configure(set)

				var (
					mu     sync.Mutex
					events []api.Event
					done   = make(chan struct{})
				)
				go func() {
					defer close(done)
					g.Check(context.Background(), reg, name, func(ev api.Event) {
						mu.Lock()
						events = append(events, ev)
						mu.Unlock()
					})
				}()

				time.Sleep(500 * time.Millisecond)
				synctest.Wait()
				asks := up.snapshotAsks()
				if len(asks) != 2 {
					t.Fatalf("asks = %d, want 2", len(asks))
				}

				other := 1 - firstToDrop
				asks[firstToDrop].resolve(nntp.Answer{Code: 0, Reason: "disconnect"})
				synctest.Wait()

				// Must NOT have failed or cancelled the other ask.
				mu.Lock()
				if len(events) != 0 {
					t.Fatalf("unexpected early event after Code 0: %+v", events)
				}
				mu.Unlock()
				if asks[other].ctx.Err() != nil {
					t.Fatalf("other ask cancelled when first got Code 0")
				}

				time.Sleep(100 * time.Millisecond)
				asks[other].resolve(nntp.Answer{Code: 223, MsgID: pieces[0], Conn: 32})
				<-done

				if len(events) != 2 || events[1].Type != api.EventGate || events[1].MS != 600 {
					t.Fatalf("events = %+v, want [send, gate(MS=600)]", events)
				}
			})
		})
	}
}

func TestCancelCheckGivesUpAsksAndEmitsNothingMore(t *testing.T) {
	t.Run("cancel_during_phase1", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			pieces := makePieces("can1", 100)
			reg := copies.NewRegistry()
			reg.Register(copies.Copy{ID: "can1", Pieces: pieces, Episodes: 1})

			up := newFakeUpstream(nil) // never resolves
			g := gate.New(up, nil)

			ctx, cancel := context.WithCancel(context.Background())
			var events []api.Event
			done := make(chan struct{})
			go func() {
				defer close(done)
				g.Check(ctx, reg, "can1", func(ev api.Event) {
					events = append(events, ev)
				})
			}()

			synctest.Wait()
			cancel()
			<-done

			if len(events) != 0 {
				t.Fatalf("events = %+v, want none after cancel", events)
			}
			for _, a := range up.snapshotAsks() {
				if a.ctx.Err() == nil {
					t.Errorf("ask %s not cancelled", a.req.MsgID)
				}
			}
		})
	})

	t.Run("cancel_during_phase2", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			pieces := makePieces("can2", 500)
			reg := copies.NewRegistry()
			reg.Register(copies.Copy{ID: "can2", Pieces: pieces, FirstPieces: []string{pieces[0]}, Episodes: 1})

			var (
				mu       sync.Mutex
				sendSeen bool
			)
			up := newFakeUpstream(func(ask *recordedAsk) {
				mu.Lock()
				inPhase2 := sendSeen
				mu.Unlock()
				if !inPhase2 {
					ask.pending.MarkSent(1)
					ask.resolve(okAnswer(ask.req))
				}
			})
			g := gate.New(up, nil)

			ctx, cancel := context.WithCancel(context.Background())
			var events []api.Event
			done := make(chan struct{})
			go func() {
				defer close(done)
				g.Check(ctx, reg, "can2", func(ev api.Event) {
					events = append(events, ev)
					if ev.Type == api.EventSend {
						mu.Lock()
						sendSeen = true
						mu.Unlock()
					}
				})
			}()

			synctest.Wait()
			cancel()
			<-done

			if len(events) != 1 || events[0].Type != api.EventSend {
				t.Fatalf("events = %+v, want only [send]", events)
			}
			for _, a := range up.snapshotAsks()[300:] {
				if a.ctx.Err() == nil {
					t.Errorf("phase 2 ask %s not cancelled", a.req.MsgID)
				}
			}
		})
	})

	t.Run("cancel_inside_send_emit", func(t *testing.T) {
		pieces := makePieces("canSend", 500)
		reg := copies.NewRegistry()
		reg.Register(copies.Copy{ID: "canSend", Pieces: pieces, FirstPieces: []string{pieces[0]}, Episodes: 1})

		up := newFakeUpstream(func(ask *recordedAsk) {
			ask.pending.MarkSent(1)
			ask.resolve(okAnswer(ask.req))
		})
		g := gate.New(up, nil)

		ctx, cancel := context.WithCancel(context.Background())
		var events []api.Event
		g.Check(ctx, reg, "canSend", func(ev api.Event) {
			events = append(events, ev)
			if ev.Type == api.EventSend {
				cancel()
			}
		})

		if len(events) != 1 || events[0].Type != api.EventSend {
			t.Fatalf("events = %+v, want only [send]", events)
		}
		if len(up.snapshotAsks()) != 300 {
			t.Fatalf("asks = %d, want 300 (zero phase 2 asks after cancel in send emit)", len(up.snapshotAsks()))
		}
	})
}

func TestFairnessBetweenConcurrentCopies(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		reg := copies.NewRegistry()
		copyOf := make(map[string]string)
		copyIDs := []string{"copyA", "copyB", "copyC"}
		for _, cid := range copyIDs {
			ps := makePieces(cid, 300)
			for _, m := range ps {
				copyOf[m] = cid
			}
			reg.Register(copies.Copy{ID: cid, Pieces: ps, Episodes: 1})
		}

		// A FIFO queue that serves requests one by one on a fixed cadence, like a shared provider pool.
		var (
			qMu   sync.Mutex
			queue []*recordedAsk
		)
		up := newFakeUpstream(func(ask *recordedAsk) {
			qMu.Lock()
			queue = append(queue, ask)
			qMu.Unlock()
		})
		up.ownerOf = func(msgid string) string { return copyOf[msgid] }

		set := settings.Default()
		set.StatInflight = 5    // 4 * 5 = 20 waiting in all, for all three together
		set.SendThreshold = 150 // and the rest after "send", which must take turns as well
		set.GateThreshold = 300
		set.SlowCopy = 10
		set.RetryLate = 10
		g := gate.New(up, nil)
		g.Configure(set)

		var wg sync.WaitGroup
		results := make(map[string][]api.Event)
		var resMu sync.Mutex
		for _, cid := range copyIDs {
			wg.Add(1)
			go func(id string) {
				defer wg.Done()
				var evs []api.Event
				g.Check(context.Background(), reg, id, func(ev api.Event) {
					evs = append(evs, ev)
				})
				resMu.Lock()
				results[id] = evs
				resMu.Unlock()
			}(cid)
		}

		synctest.Wait()

		// Drain FIFO queue in steps; check interleaving after the first 120 answers.
		servedByCopy := map[string]int{}
		servedTotal := 0
		for {
			qMu.Lock()
			if len(queue) == 0 {
				qMu.Unlock()
				break
			}
			ask := queue[0]
			queue = queue[1:]
			qMu.Unlock()

			ask.pending.MarkSent(1)
			ask.resolve(okAnswer(ask.req))
			servedByCopy[copyOf[ask.req.MsgID]]++
			servedTotal++
			synctest.Wait()

			// A check that started alone gives the others their part as its answers come.
			up.mu.Lock()
			if servedTotal >= 60 && up.liveSTAT > 20 {
				t.Errorf("%d asks wait after %d answers, want 20 at most for all three", up.liveSTAT, servedTotal)
			}
			up.mu.Unlock()

			if servedTotal == 120 {
				for _, cid := range copyIDs {
					if servedByCopy[cid] < 20 {
						t.Errorf("copy %s starved at 120 total answers: got only %d (all=%v)", cid, servedByCopy[cid], servedByCopy)
					}
				}
			}
		}

		wg.Wait()

		for _, cid := range copyIDs {
			evs := results[cid]
			if len(evs) != 2 || evs[1].Type != api.EventGate || evs[1].Yes != 300 {
				t.Fatalf("copy %s events = %+v, want [send, gate(300)]", cid, evs)
			}
		}
	})
}

func TestConfigureLiveCheckKeepsItsNumbers(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		reg := copies.NewRegistry()
		reg.Register(copies.Copy{ID: "c1", Pieces: makePieces("c1", 500), Episodes: 1})
		reg.Register(copies.Copy{ID: "c2", Pieces: makePieces("c2", 500), Episodes: 1})

		var (
			mu   sync.Mutex
			held []*recordedAsk
			auto bool
		)
		up := newFakeUpstream(func(ask *recordedAsk) {
			mu.Lock()
			if auto {
				mu.Unlock()
				ask.pending.MarkSent(1)
				ask.resolve(okAnswer(ask.req))
				return
			}
			held = append(held, ask)
			mu.Unlock()
		})

		s1 := settings.Default()
		s1.SendThreshold = 100
		s1.GateThreshold = 300
		s1.SlowCopy = 4.0
		g := gate.New(up, nil)
		g.Configure(s1)

		var (
			evMu  sync.Mutex
			evs1  []api.Event
			done1 = make(chan struct{})
		)
		go func() {
			defer close(done1)
			g.Check(context.Background(), reg, "c1", func(ev api.Event) {
				evMu.Lock()
				evs1 = append(evs1, ev)
				evMu.Unlock()
			})
		}()

		synctest.Wait()

		// Reconfigure live while c1 is running.
		s2 := settings.Default()
		s2.SendThreshold = 200
		s2.GateThreshold = 400
		s2.SlowCopy = 1.0
		g.Configure(s2)

		// Advance past s2.SlowCopy (1.0s) but before s1.SlowCopy (4.0s): c1 must still be alive.
		time.Sleep(1500 * time.Millisecond)
		synctest.Wait()
		evMu.Lock()
		gotEarly := len(evs1)
		evMu.Unlock()
		if gotEarly != 0 {
			t.Fatalf("c1 ended early after live Configure: %+v", evs1)
		}

		// Release all asks for c1.
		mu.Lock()
		auto = true
		toRelease := held
		held = nil
		mu.Unlock()
		for _, a := range toRelease {
			a.pending.MarkSent(1)
			a.resolve(okAnswer(a.req))
		}
		<-done1

		if len(evs1) != 2 || evs1[0].Yes != 100 || evs1[1].Yes != 300 {
			t.Fatalf("c1 events = %+v, want send=100 gate=300", evs1)
		}

		// New check c2 must use the new numbers (send=200, gate=400).
		var evs2 []api.Event
		g.Check(context.Background(), reg, "c2", func(ev api.Event) {
			evs2 = append(evs2, ev)
		})
		if len(evs2) != 2 || evs2[0].Yes != 200 || evs2[1].Yes != 400 {
			t.Fatalf("c2 events = %+v, want send=200 gate=400", evs2)
		}
	})
}

func TestAheadSkipsCheckedFileOrderHolesBigHoleMarksMissingNeverRefuses(t *testing.T) {
	t.Run("skips_checked_and_reports_holes_in_file_order", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			// 30 unique pieces; Check asks 10 of them (spread evenly).
			// Ahead must ask ONLY the other 20 in exact file order at CheckAhead priority, keeping few asks waiting.
			pieces := makePieces("play", 30)
			reg := copies.NewRegistry()
			reg.Register(copies.Copy{ID: "play", Pieces: pieces, Episodes: 1})

			set := settings.Default()
			set.SendThreshold = 5
			set.GateThreshold = 10
			set.CheckAhead = true
			set.BigHolePieces = 3

			var (
				mu           sync.Mutex
				inAhead      bool
				missingSet   = map[string]bool{}
				err502Set    = map[string]bool{}
				aheadAsked   []string
				aheadPending []*recordedAsk
			)
			up := newFakeUpstream(func(ask *recordedAsk) {
				ask.pending.MarkSent(1)
				mu.Lock()
				ahead := inAhead
				mu.Unlock()
				if !ahead {
					ask.resolve(okAnswer(ask.req))
					return
				}
				if ask.req.Priority != nntp.CheckAhead || ask.req.Side != nntp.KaijuSide || ask.req.Verb != nntp.STAT {
					t.Errorf("ahead request = %+v, want STAT CheckAhead KaijuSide", ask.req)
				}
				mu.Lock()
				aheadAsked = append(aheadAsked, ask.req.MsgID)
				aheadPending = append(aheadPending, ask)
				mu.Unlock()
			})

			g := gate.New(up, nil)
			g.Configure(set)

			g.Check(context.Background(), reg, "play", func(api.Event) {})
			checkedByGate := map[string]bool{}
			for _, a := range up.snapshotAsks() {
				checkedByGate[a.req.MsgID] = true
			}
			if len(checkedByGate) != 10 {
				t.Fatalf("gate checked %d pieces, want 10", len(checkedByGate))
			}

			// The gate checked the pieces 0, 3, 6, 10, 13, 16, 19, 23, 26 and 29.
			var unaskedIdx []int
			for i, m := range pieces {
				if !checkedByGate[m] {
					unaskedIdx = append(unaskedIdx, i)
				}
			}
			if len(unaskedIdx) != 20 {
				t.Fatalf("unasked = %d, want 20", len(unaskedIdx))
			}

			// Two runs of 2 with the checked piece 3 between them, and one of 3 (BigHolePieces).
			missingIdx := []int{1, 2, 4, 5, 7, 8, 9}
			for _, idx := range missingIdx {
				if checkedByGate[pieces[idx]] {
					t.Fatalf("test assumption violated: index %d was checked by gate", idx)
				}
				missingSet[pieces[idx]] = true
			}
			if !checkedByGate[pieces[3]] {
				t.Fatalf("test assumption violated: index 3 was not checked by gate")
			}
			// Piece 11 is answered 502, beside nothing missing: that is never missing.
			err502Set[pieces[11]] = true

			reg.Set("play", func(s *copies.State) { s.Playing = true })
			mu.Lock()
			inAhead = true
			mu.Unlock()

			var notices []api.Notice
			done := make(chan struct{})
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			go func() {
				defer close(done)
				g.Ahead(ctx, reg, "play", func(n api.Notice) {
					notices = append(notices, n)
				})
			}()

			synctest.Wait()

			// Each batch is answered in reverse order: the notices come in file order all the same.
			for {
				mu.Lock()
				batch := aheadPending
				aheadPending = nil
				mu.Unlock()
				if len(batch) == 0 {
					break
				}
				for i := len(batch) - 1; i >= 0; i-- {
					a := batch[i]
					switch {
					case missingSet[a.req.MsgID]:
						a.resolve(nntp.Answer{Code: 430, MsgID: a.req.MsgID, Conn: 1})
					case err502Set[a.req.MsgID]:
						a.resolve(nntp.Answer{Code: 502, MsgID: a.req.MsgID, Conn: 1})
					default:
						a.resolve(okAnswer(a.req))
					}
				}
				synctest.Wait()
			}
			cancel() // piece 11 would be asked for ever
			<-done

			// Verify few asks waiting (<= 4).
			up.mu.Lock()
			peakAhead := up.peakAhead
			up.mu.Unlock()
			if peakAhead > 4 {
				t.Fatalf("peak CheckAhead in-flight = %d, want <= 4", peakAhead)
			}

			// Verify exact unasked pieces asked in file order.
			wantAsked := make([]string, len(unaskedIdx))
			for i, idx := range unaskedIdx {
				wantAsked[i] = pieces[idx]
			}
			if !slices.Equal(aheadAsked, wantAsked) {
				t.Fatalf("ahead asked order mismatch:\ngot:  %v\nwant: %v", aheadAsked, wantAsked)
			}

			// Verify notices:
			// 1) hole at At=1 (Missing=1) for run [1,2]
			// 2) hole at At=4 (Missing=3) for run [4,5] (broken by checked piece 3 -> NOT a big_hole!)
			// 3) hole at At=7 (Missing=5) for run [7,8,9]
			// 4) big_hole at At=7 (Missing=7) when index 9 makes run length 3 == BigHolePieces
			wantNotices := []api.Notice{
				{Type: "hole", Copy: "play", Missing: 1, At: 1, Of: 30},
				{Type: "hole", Copy: "play", Missing: 3, At: 4, Of: 30},
				{Type: "hole", Copy: "play", Missing: 5, At: 7, Of: 30},
				{Type: "big_hole", Copy: "play", Missing: 7, At: 7, Of: 30},
			}
			if !slices.Equal(notices, wantNotices) {
				t.Fatalf("notices:\ngot:  %+v\nwant: %+v", notices, wantNotices)
			}

			// Verify MarkMissing set for every 430 and NOT for 502.
			for _, idx := range missingIdx {
				if !reg.Piece(pieces[idx]).Missing {
					t.Errorf("piece %d not marked missing", idx)
				}
			}
			if reg.Piece(pieces[11]).Missing {
				t.Errorf("502 piece 11 must not be marked missing")
			}

			// Verify Ahead NEVER refuses a playing copy.
			_, st, _ := reg.Get("play")
			if st.Refused {
				t.Fatalf("Ahead must never refuse a playing copy")
			}
		})
	})

	t.Run("long_run_reports_hole_and_big_hole_once_each", func(t *testing.T) {
		pieces := makePieces("longhole", 12)
		reg := copies.NewRegistry()
		reg.Register(copies.Copy{ID: "longhole", Pieces: pieces, Episodes: 1})

		// Pieces 2..9 (8 in a row) are 430; BigHolePieces = 5.
		missing := map[string]bool{}
		for i := 2; i <= 9; i++ {
			missing[pieces[i]] = true
		}
		up := newFakeUpstream(func(ask *recordedAsk) {
			ask.pending.MarkSent(1)
			if missing[ask.req.MsgID] {
				ask.resolve(nntp.Answer{Code: 430, MsgID: ask.req.MsgID, Conn: 1})
				return
			}
			ask.resolve(okAnswer(ask.req))
		})
		g := gate.New(up, nil)

		var notices []api.Notice
		g.Ahead(context.Background(), reg, "longhole", func(n api.Notice) {
			notices = append(notices, n)
		})

		want := []api.Notice{
			{Type: "hole", Copy: "longhole", Missing: 1, At: 2, Of: 12},
			{Type: "big_hole", Copy: "longhole", Missing: 5, At: 2, Of: 12},
		}
		if !slices.Equal(notices, want) {
			t.Fatalf("notices = %+v, want %+v", notices, want)
		}
	})

	t.Run("disabled_asks_nothing", func(t *testing.T) {
		pieces := makePieces("off", 10)
		reg := copies.NewRegistry()
		reg.Register(copies.Copy{ID: "off", Pieces: pieces, Episodes: 1})

		up := newFakeUpstream(func(ask *recordedAsk) {
			ask.resolve(okAnswer(ask.req))
		})
		set := settings.Default()
		set.CheckAhead = false
		g := gate.New(up, nil)
		g.Configure(set)

		g.Ahead(context.Background(), reg, "off", func(n api.Notice) {
			t.Errorf("unexpected notice when check_ahead disabled: %+v", n)
		})
		if len(up.snapshotAsks()) != 0 {
			t.Fatalf("expected 0 asks when check_ahead disabled, got %d", len(up.snapshotAsks()))
		}
	})

	t.Run("cancel_stops_and_gives_up_asks", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			pieces := makePieces("aheadcan", 20)
			reg := copies.NewRegistry()
			reg.Register(copies.Copy{ID: "aheadcan", Pieces: pieces, Episodes: 1})

			up := newFakeUpstream(nil) // never resolves
			g := gate.New(up, nil)

			ctx, cancel := context.WithCancel(context.Background())
			done := make(chan struct{})
			go func() {
				defer close(done)
				g.Ahead(ctx, reg, "aheadcan", func(n api.Notice) {
					t.Errorf("unexpected notice after cancel: %+v", n)
				})
			}()

			synctest.Wait()
			if len(up.snapshotAsks()) > 4 {
				t.Fatalf("expected <= 4 asks waiting, got %d", len(up.snapshotAsks()))
			}
			cancel()
			<-done

			for _, a := range up.snapshotAsks() {
				if a.ctx.Err() == nil {
					t.Errorf("ahead ask %s not cancelled", a.req.MsgID)
				}
			}
		})
	})

	t.Run("big_hole_pieces_1_reports_both_hole_and_big_hole", func(t *testing.T) {
		pieces := makePieces("bh1", 5)
		reg := copies.NewRegistry()
		reg.Register(copies.Copy{ID: "bh1", Pieces: pieces, Episodes: 1})

		up := newFakeUpstream(func(ask *recordedAsk) {
			if ask.req.MsgID == pieces[2] {
				ask.resolve(nntp.Answer{Code: 430, MsgID: ask.req.MsgID, Conn: 1})
				return
			}
			ask.resolve(okAnswer(ask.req))
		})
		set := settings.Default()
		set.BigHolePieces = 1
		g := gate.New(up, nil)
		g.Configure(set)

		var notices []api.Notice
		g.Ahead(context.Background(), reg, "bh1", func(n api.Notice) {
			notices = append(notices, n)
		})
		want := []api.Notice{
			{Type: "hole", Copy: "bh1", Missing: 1, At: 2, Of: 5},
			{Type: "big_hole", Copy: "bh1", Missing: 1, At: 2, Of: 5},
		}
		if !slices.Equal(notices, want) {
			t.Fatalf("notices = %+v, want %+v", notices, want)
		}
	})

	t.Run("duplicate_piece_in_ahead_asked_once", func(t *testing.T) {
		pieces := []string{"a@example.invalid", "b@example.invalid", "a@example.invalid", "c@example.invalid"}
		reg := copies.NewRegistry()
		reg.Register(copies.Copy{ID: "aheaddup", Pieces: pieces, Episodes: 1})

		up := newFakeUpstream(func(ask *recordedAsk) {
			ask.resolve(okAnswer(ask.req))
		})
		g := gate.New(up, nil)
		g.Ahead(context.Background(), reg, "aheaddup", func(api.Notice) {})

		if got := len(up.snapshotAsks()); got != 3 {
			t.Fatalf("asks = %d, want 3 unique pieces", got)
		}
	})
}

func TestLatePieceResentUpdatesClockAndNotOn(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		pieces := makePieces("resent", 1)
		reg := copies.NewRegistry()
		reg.Register(copies.Copy{ID: "resent", Pieces: pieces, Episodes: 1})

		up := newFakeUpstream(nil)
		set := settings.Default()
		set.RetryLate = 0.5
		set.SlowCopy = 5.0
		g := gate.New(up, nil)
		g.Configure(set)

		done := make(chan struct{})
		go func() {
			defer close(done)
			g.Check(context.Background(), reg, "resent", func(api.Event) {})
		}()

		synctest.Wait()
		ask1 := up.snapshotAsks()[0]
		ask1.pending.MarkSent(4)
		time.Sleep(300 * time.Millisecond)
		// Connection 4 dropped and pool re-sent on connection 9.
		ask1.pending.MarkSent(9)

		// At t=500ms (only 200ms since re-send on conn 9), no hedge yet.
		time.Sleep(200 * time.Millisecond)
		synctest.Wait()
		if len(up.snapshotAsks()) != 1 {
			t.Fatalf("hedge fired too early after re-send")
		}

		// At t=800ms (500ms since re-send on conn 9), hedge fires with NotOn=9.
		time.Sleep(300 * time.Millisecond)
		synctest.Wait()
		asks := up.snapshotAsks()
		if len(asks) != 2 || asks[1].req.NotOn != 9 {
			t.Fatalf("expected hedge with NotOn=9, got %d asks", len(asks))
		}

		asks[1].resolve(nntp.Answer{Code: 223, MsgID: pieces[0], Conn: 10})
		<-done
	})
}

func TestCheckUnregisteredCopy(t *testing.T) {
	reg := copies.NewRegistry()
	up := newFakeUpstream(nil)
	g := gate.New(up, nil)

	var events []api.Event
	g.Check(context.Background(), reg, "missing-id", func(ev api.Event) {
		events = append(events, ev)
	})

	if len(events) != 1 || events[0].Type != api.EventIncomplete {
		t.Fatalf("events = %+v, want single incomplete event", events)
	}
	if len(up.snapshotAsks()) != 0 {
		t.Fatalf("expected 0 asks for unregistered copy")
	}
}
