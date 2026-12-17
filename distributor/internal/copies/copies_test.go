package copies

import "testing"

func TestAPieceIsItsCopysUntilForgotten(t *testing.T) {
	r := NewRegistry()
	r.Register(Copy{ID: "a", Pieces: []string{"1", "2"}, Extras: []string{"9"}})
	r.Set("a", func(s *State) { s.Verified = true })
	r.Hold("1", []byte("x"))
	r.MarkMissing("2")
	if p := r.Piece("1"); p.CopyID != "a" || !p.State.Verified || string(p.Held) != "x" {
		t.Fatalf("piece 1: %+v", p)
	}
	if p := r.Piece("9"); !p.Extra {
		t.Fatalf("an extra is told apart: %+v", p)
	}
	r.Forget("a")
	if p := r.Piece("1"); p.CopyID != "" || p.Held != nil {
		t.Fatalf("forgotten: %+v", p)
	}
	if p := r.Piece("2"); p.Missing {
		t.Fatal("a forgotten copy's missing piece is forgotten")
	}
}

func TestASharedPieceStaysWithTheLaterCopy(t *testing.T) {
	r := NewRegistry()
	r.Register(Copy{ID: "a", Pieces: []string{"1"}})
	r.Register(Copy{ID: "b", Pieces: []string{"1"}})
	r.Forget("a")
	if p := r.Piece("1"); p.CopyID != "b" {
		t.Fatalf("got %+v", p)
	}
}

func TestNothingIsKeptOfAPieceNoCopyHolds(t *testing.T) {
	r := NewRegistry()
	r.Hold("z", []byte("x"))
	r.MarkMissing("z")
	if p := r.Piece("z"); p.Held != nil || p.Missing {
		t.Fatalf("got %+v", p)
	}
}

func TestARefusalWakesWhoWaits(t *testing.T) {
	r := NewRegistry()
	r.Register(Copy{ID: "a"})
	c := r.Refusals()
	r.Set("a", func(s *State) { s.Verified = true })
	select {
	case <-c:
		t.Fatal("woken by something else than a refusal")
	default:
	}
	r.Set("a", func(s *State) { s.Refused = true })
	<-c
	r.Set("a", func(s *State) { s.Refused = true })
	select {
	case <-r.Refusals():
		t.Fatal("a copy already refused is no new refusal")
	default:
	}
}
