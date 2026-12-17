package gate

import (
	"context"
	"testing"

	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/copies"
	"kaiju/distributor/internal/nntp"
)

type yes struct{}

func (yes) Submit(_ context.Context, r nntp.Request) *nntp.Pending {
	p := nntp.NewPending()
	p.Resolve(nntp.Answer{Code: 223, MsgID: r.MsgID})
	return p
}
func (yes) Status() nntp.PoolStatus { return nntp.PoolStatus{} }

func TestNothingIsKeptOfAForgottenCopy(t *testing.T) {
	reg := copies.NewRegistry()
	g := New(yes{}, nil)
	for _, id := range []string{"a", "b"} {
		reg.Register(copies.Copy{ID: id, Pieces: []string{id + "1", id + "2"}})
		g.Check(context.Background(), reg, id, func(api.Event) {})
		reg.Forget(id)
	}
	reg.Register(copies.Copy{ID: "c", Pieces: []string{"c1"}})
	g.Check(context.Background(), reg, "c", func(api.Event) {})
	if len(g.checked) != 1 {
		t.Fatalf("pieces of %d copies remembered, want the one registered", len(g.checked))
	}
}
