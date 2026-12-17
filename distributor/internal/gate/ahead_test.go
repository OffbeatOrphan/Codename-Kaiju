package gate_test

import (
	"context"
	"slices"
	"testing"
	"testing/synctest"
	"time"

	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/copies"
	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/settings"
)

// ahead runs check ahead to its end and gives its notices with the time each came.
func ahead(up *fakeUpstream, reg *copies.Registry, id string) (notices []api.Notice, at []time.Duration) {
	begin := time.Now()
	newGate(up, nil).Ahead(context.Background(), reg, id, func(n api.Notice) {
		notices = append(notices, n)
		at = append(at, time.Since(begin))
	})
	return notices, at
}

func TestAheadAsksAPieceWithoutAnAnswerAgain(t *testing.T) {
	for _, none := range []nntp.Answer{{Reason: "timeout"}, {Code: 502}, {Code: 400}} {
		synctest.Test(t, func(t *testing.T) {
			pieces := makePieces("c", 50)
			asked := map[string]int{}
			up := newFakeUpstream(nil)
			up.handler = func(ask *recordedAsk) {
				asked[ask.req.MsgID]++
				if asked[ask.req.MsgID] < 4 {
					after(time.Millisecond, 1, ask, none)
					return
				}
				after(time.Millisecond, 1, ask, okAnswer(ask.req))
			}
			begin := time.Now()
			if got, _ := ahead(up, register("c", pieces), "c"); len(got) != 0 {
				t.Fatalf("notices %+v", got)
			}
			for _, p := range pieces {
				if asked[p] != 4 {
					t.Fatalf("a piece was asked %d times, want until its yes (4)", asked[p])
				}
			}
			// 1, 2 and 4 s: not in a tight circle, and not one piece after the other.
			if dt := time.Since(begin); dt < 7*time.Second || dt > 8*time.Second {
				t.Fatalf("took %v, want about 7 s", dt)
			}
		})
	}
}

func TestAPieceWithoutAnAnswerDoesNotEndARun(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		pieces := makePieces("c", 30)
		first := true
		up := newFakeUpstream(func(ask *recordedAsk) {
			switch i := slices.Index(pieces, ask.req.MsgID); {
			case i == 14 && first:
				first = false
				after(time.Millisecond, 1, ask, nntp.Answer{Reason: "timeout"})
			case i >= 10 && i < 18:
				after(time.Millisecond, 1, ask, nntp.Answer{Code: 430})
			default:
				after(time.Millisecond, 1, ask, okAnswer(ask.req))
			}
		})
		want := []api.Notice{
			{Type: "hole", Copy: "c", Missing: 1, At: 10, Of: 30},
			{Type: "big_hole", Copy: "c", Missing: 5, At: 10, Of: 30},
		}
		if got, _ := ahead(up, register("c", pieces), "c"); !slices.Equal(got, want) {
			t.Fatalf("notices %+v, want %+v", got, want)
		}
	})
}

// A run whose last piece is known late is still a big hole, and one missing piece known late is still a hole.
func TestAPieceKnownLateIsNoticed(t *testing.T) {
	for missing, want := range map[int][]string{5: {"hole", "big_hole"}, 1: {"hole"}} {
		synctest.Test(t, func(t *testing.T) {
			pieces := makePieces("c", 30)
			up := newFakeUpstream(func(ask *recordedAsk) {
				switch i := slices.Index(pieces, ask.req.MsgID); {
				case i == 10:
					after(20*time.Second, 1, ask, nntp.Answer{Code: 430})
				case i > 10 && i < 10+missing:
					after(time.Millisecond, 1, ask, nntp.Answer{Code: 430})
				default:
					after(time.Millisecond, 1, ask, okAnswer(ask.req))
				}
			})
			got, at := ahead(up, register("c", pieces), "c")
			types := []string{}
			for _, n := range got {
				types = append(types, n.Type)
			}
			if !slices.Equal(types, want) {
				t.Fatalf("%d missing: notices %+v, want %v", missing, got, want)
			}
			if last := got[len(got)-1]; last.Missing != missing || last.At != 10 || at[len(at)-1] < 20*time.Second {
				t.Fatalf("%d missing: last notice %+v at %v", missing, last, at)
			}
		})
	}
}

func TestOneSilentPieceHoldsBackNoOthersNotice(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		pieces := makePieces("c", 40)
		silent := 0
		up := newFakeUpstream(func(ask *recordedAsk) {
			switch i := slices.Index(pieces, ask.req.MsgID); {
			case i == 0 && silent < 2: // on both connections, and there the next time
				silent++
				after(30*time.Second, 1, ask, nntp.Answer{Reason: "timeout"})
			case i >= 10 && i <= 20:
				after(time.Millisecond, 1, ask, nntp.Answer{Code: 430})
			default:
				after(time.Millisecond, 1, ask, okAnswer(ask.req))
			}
		})
		got, at := ahead(up, register("c", pieces), "c")
		if len(got) != 2 || got[0].Type != "hole" || got[1].Type != "big_hole" || got[1].At != 10 {
			t.Fatalf("notices %+v", got)
		}
		if at[1] > time.Second {
			t.Fatalf("notices at %v: the silent piece held them back", at)
		}
	})
}

func TestAheadCountsWhatIsKnownToBeMissingWithoutAsking(t *testing.T) {
	pieces := makePieces("c", 20)
	reg := register("c", pieces)
	up := newFakeUpstream(func(ask *recordedAsk) {
		if i := slices.Index(pieces, ask.req.MsgID); i >= 5 && i < 11 {
			ask.resolve(nntp.Answer{Code: 430})
			return
		}
		ask.resolve(okAnswer(ask.req))
	})
	// AltMount was told 430 for these, or a check ahead that was stopped found them.
	reg.MarkMissing(pieces[6])
	reg.MarkMissing(pieces[7])
	want := []api.Notice{
		{Type: "hole", Copy: "c", Missing: 1, At: 5, Of: 20},
		{Type: "big_hole", Copy: "c", Missing: 5, At: 5, Of: 20},
	}
	g := newGate(up, nil)
	for i, asks := range []int{18, 18} { // the second time nothing is left to ask
		var got []api.Notice
		g.Ahead(context.Background(), reg, "c", func(n api.Notice) { got = append(got, n) })
		if !slices.Equal(got, want) {
			t.Fatalf("run %d: notices %+v, want %+v", i+1, got, want)
		}
		if n := len(up.snapshotAsks()); n != asks {
			t.Fatalf("run %d: %d asks in all, want %d", i+1, n, asks)
		}
	}
}

func TestAheadAsksOnlyWhatTheLastCheckDidNot(t *testing.T) {
	pieces := makePieces("c", 800)
	// A first piece that is not in the gate's sample of 300: it was fetched, so it is there.
	first := pieces[1]
	reg := register("c", pieces, first)
	up := newFakeUpstream(func(ask *recordedAsk) { ask.resolve(okAnswer(ask.req)) })
	g := newGate(up, func(s *settings.Settings) { s.GateThreshold = 300 })
	check := func() map[string]bool {
		before := len(up.snapshotAsks())
		g.Check(context.Background(), reg, "c", func(api.Event) {})
		asked := map[string]bool{}
		for _, a := range up.snapshotAsks()[before:] {
			asked[a.req.MsgID] = true
		}
		return asked
	}
	lookAhead := func() int {
		before := len(up.snapshotAsks())
		g.Ahead(context.Background(), reg, "c", func(api.Notice) {})
		for _, a := range up.snapshotAsks()[before:] {
			if a.req.MsgID == first {
				t.Fatal("a first piece that was fetched was asked again")
			}
		}
		return len(up.snapshotAsks()) - before
	}
	asked := check()
	if n := lookAhead(); n != 800-len(asked) {
		t.Fatalf("%d pieces asked ahead, want the %d the check did not", n, 800-len(asked))
	}
	// A new check starts from nothing: what was there before may be gone.
	asked = check()
	if n := lookAhead(); n != 800-len(asked) {
		t.Fatalf("after a second check %d pieces asked ahead, want %d", n, 800-len(asked))
	}
}

func TestForgottenCopyIsClearedFromChecked(t *testing.T) {
	pieces := makePieces("c", 10)
	reg := register("c", pieces)
	up := newFakeUpstream(func(ask *recordedAsk) { ask.resolve(okAnswer(ask.req)) })
	g := newGate(up, nil)

	g.Check(context.Background(), reg, "c", func(api.Event) {})
	reg.Forget("c")

	// Another copy's check prunes forgotten copies from what the gate remembered.
	reg.Register(copies.Copy{ID: "other", Pieces: makePieces("other", 1), Episodes: 1})
	g.Check(context.Background(), reg, "other", func(api.Event) {})

	// Re-registered without a check, the copy has nothing remembered and every piece is asked ahead.
	reg.Register(copies.Copy{ID: "c", Pieces: pieces, Episodes: 1})
	before := len(up.snapshotAsks())
	g.Ahead(context.Background(), reg, "c", func(api.Notice) {})
	if got := len(up.snapshotAsks()) - before; got != len(pieces) {
		t.Fatalf("asked %d pieces after forget and re-register, want %d", got, len(pieces))
	}
}
