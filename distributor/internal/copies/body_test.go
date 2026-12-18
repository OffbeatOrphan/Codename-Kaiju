package copies

import (
	"context"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"kaiju/distributor/internal/nntp"
)

// slowUp answers each ask after a second with the next of its answers, the last one for good; one given up is cancelled.
type slowUp struct {
	mu      sync.Mutex
	asks    int
	gone    int // given up
	answers []nntp.Answer
}

func (u *slowUp) Submit(ctx context.Context, r nntp.Request) *nntp.Pending {
	p := nntp.NewPending()
	u.mu.Lock()
	ans := u.answers[min(u.asks, len(u.answers)-1)]
	u.asks++
	u.mu.Unlock()
	go func() {
		select {
		case <-time.After(time.Second):
			p.Resolve(ans)
		case <-ctx.Done():
			u.mu.Lock()
			u.gone++
			u.mu.Unlock()
			p.Resolve(nntp.Answer{Reason: "cancelled"})
		}
	}()
	return p
}
func (u *slowUp) Status() nntp.PoolStatus { return nntp.PoolStatus{} }

var (
	here = nntp.Answer{Code: 222, Body: []byte("x\r\n.\r\n")}
	lost = nntp.Answer{Code: 430}
	down = nntp.Answer{Reason: "disconnect"}
	ask1 = nntp.Request{MsgID: "1", Priority: nntp.Check}
)

// inBubble runs f with a registry that has copy "a" of the pieces 1 and 2, 1 its first.
func inBubble(t *testing.T, answers []nntp.Answer, f func(t *testing.T, r *Registry, up *slowUp)) {
	synctest.Test(t, func(t *testing.T) {
		r := NewRegistry()
		r.Register(Copy{ID: "a", Pieces: []string{"1", "2"}, FirstPieces: []string{"1"}})
		f(t, r, &slowUp{answers: answers})
	})
}

func TestTwoWhoWantAFirstPieceShareOneDownload(t *testing.T) {
	inBubble(t, []nntp.Answer{here}, func(t *testing.T, r *Registry, up *slowUp) {
		gate, leave := context.WithCancel(t.Context())
		go r.Body(gate, up, ask1)
		synctest.Wait()
		got := make(chan nntp.Answer, 1)
		go func() { got <- r.Body(t.Context(), up, ask1) }()
		synctest.Wait()
		leave() // the gate opened: who still waits has the download all the same
		if a := <-got; string(a.Body) != string(here.Body) || up.asks != 1 || up.gone != 0 {
			t.Fatalf("%+v after %d asks, %d given up", a, up.asks, up.gone)
		}
		if a := r.Body(t.Context(), up, ask1); a.Body == nil || up.asks != 1 || r.Piece("1").Held == nil {
			t.Fatal("it is held, and not asked for again")
		}
	})
}

func TestADownloadNobodyWaitsForIsGivenUp(t *testing.T) {
	inBubble(t, []nntp.Answer{here}, func(t *testing.T, r *Registry, up *slowUp) {
		ctx, leave := context.WithTimeout(t.Context(), time.Second/2)
		defer leave()
		if a := r.Body(ctx, up, ask1); a.Reason != "cancelled" {
			t.Fatalf("got %+v", a)
		}
		synctest.Wait()
		if up.gone != 1 || r.Piece("1").Held != nil {
			t.Fatal("the download went on")
		}
		if a := r.Body(t.Context(), up, ask1); a.Body == nil {
			t.Fatalf("the next ask got %+v", a)
		}
	})
}

// both has two askers at once and gives their answers.
func both(t *testing.T, r *Registry, up *slowUp) (one, other nntp.Answer) {
	got := make(chan nntp.Answer, 2)
	for range 2 {
		go func() { got <- r.Body(t.Context(), up, ask1) }()
		synctest.Wait()
	}
	return <-got, <-got
}

func TestAFailedDownloadSaysNothingToWhoJoinedIt(t *testing.T) {
	inBubble(t, []nntp.Answer{down, here}, func(t *testing.T, r *Registry, up *slowUp) {
		one, other := both(t, r, up)
		if one.Reason != "disconnect" || other.Body == nil || up.asks != 2 {
			t.Fatalf("%+v and %+v after %d asks", one, other, up.asks)
		}
	})
}

func TestA430IsForWhoWaitedAndNotRemembered(t *testing.T) {
	inBubble(t, []nntp.Answer{lost, here}, func(t *testing.T, r *Registry, up *slowUp) {
		one, other := both(t, r, up)
		if !one.Missing() || !other.Missing() || up.asks != 1 || r.Piece("1").Missing {
			t.Fatalf("%+v and %+v after %d asks", one, other, up.asks)
		}
		if a := r.Body(t.Context(), up, ask1); a.Body == nil {
			t.Fatalf("asked again: %+v", a)
		}
	})
}

// A provider can send a body without data for a moment, and Unscramble then asks again (as after a 430).
func TestAnEmptyBodyIsNotHeld(t *testing.T) {
	empty := nntp.Answer{Code: 222, Body: []byte(".\r\n")}
	inBubble(t, []nntp.Answer{empty, here, empty, here}, func(t *testing.T, r *Registry, up *slowUp) {
		for _, m := range []string{"1", "no-copy"} { // of a copy, and of none
			req := nntp.Request{MsgID: m}
			if a := r.Body(t.Context(), up, req); string(a.Body) != string(empty.Body) {
				t.Fatalf("got %+v, want what the provider said", a)
			}
			if a := r.Body(t.Context(), up, req); string(a.Body) != string(here.Body) {
				t.Fatalf("asked again: %+v, want the provider's next answer", a)
			}
		}
	})
}

func TestAPieceThatIsNotAFirstOneIsOnlyPassedOn(t *testing.T) {
	inBubble(t, []nntp.Answer{here}, func(t *testing.T, r *Registry, up *slowUp) {
		r.Body(t.Context(), up, nntp.Request{MsgID: "2"})
		r.Body(t.Context(), up, nntp.Request{MsgID: "2"})
		if up.asks != 2 || r.Piece("2").Held != nil {
			t.Fatalf("%d asks, held %v", up.asks, r.Piece("2").Held != nil)
		}
	})
}

func TestACopyForgottenMeanwhileLeavesNothing(t *testing.T) {
	inBubble(t, []nntp.Answer{here}, func(t *testing.T, r *Registry, up *slowUp) {
		got := make(chan nntp.Answer, 1)
		go func() { got <- r.Body(t.Context(), up, ask1) }()
		synctest.Wait()
		r.Forget("a")
		if a := <-got; a.Body == nil {
			t.Fatalf("got %+v", a)
		}
		if len(r.held)+len(r.loose)+len(r.first)+len(r.readings) != 0 {
			t.Fatal("something of the forgotten copy is kept")
		}
	})
}

func TestAReplacedCopyKeepsItsFirstPieces(t *testing.T) {
	inBubble(t, []nntp.Answer{here}, func(t *testing.T, r *Registry, up *slowUp) {
		r.Body(t.Context(), up, ask1)
		r.Register(Copy{ID: "a", Pieces: []string{"1", "2"}, FirstPieces: []string{"1"}})
		if r.Piece("1").Held == nil {
			t.Fatal("lost")
		}
		r.Forget("a")
		if r.Piece("1").Held != nil {
			t.Fatal("kept after the copy is forgotten")
		}
	})
}

func TestABodyReadBeforeItsCopyWaitsAMinuteForIt(t *testing.T) {
	inBubble(t, []nntp.Answer{here}, func(t *testing.T, r *Registry, up *slowUp) {
		early := nntp.Request{MsgID: "b1"}
		r.Body(t.Context(), up, early)
		r.Register(Copy{ID: "b", Pieces: []string{"b1"}, FirstPieces: []string{"b1"}})
		if r.Piece("b1").Held == nil || len(r.loose) != 0 {
			t.Fatal("the copy registered after it does not have it")
		}
		r.Forget("b")
		r.Body(t.Context(), up, early)
		time.Sleep(looseFor + time.Second)
		synctest.Wait()
		if len(r.loose) != 0 {
			t.Fatal("kept for a copy that never came")
		}
	})
}

func TestBodiesWithoutACopyAreKeptUpToALimit(t *testing.T) {
	inBubble(t, []nntp.Answer{{Code: 222, Body: make([]byte, looseMost/4)}}, func(t *testing.T, r *Registry, up *slowUp) {
		for _, m := range []string{"v", "w", "x", "y", "z"} {
			r.Body(t.Context(), up, nntp.Request{MsgID: m})
		}
		if len(r.loose) != 4 || r.loose[0].msgid != "w" {
			t.Fatalf("%d kept, the oldest %s", len(r.loose), r.loose[0].msgid)
		}
	})
}
