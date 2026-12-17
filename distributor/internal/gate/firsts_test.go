package gate_test

import (
	"context"
	"testing"
	"testing/synctest"
	"time"

	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/copies"
	"kaiju/distributor/internal/gate"
	"kaiju/distributor/internal/nntp"
)

// A set of many parts has a first piece for each part, hundreds of MB in all. The gate asks whether they are there and does
// not wait until all are fetched, or it stays shut for seconds after everything is proved.
func TestManyFirstPiecesDoNotHoldTheGateShut(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		up := newFakeUpstream(func(ask *recordedAsk) {
			go func() {
				d := 50 * time.Millisecond
				if ask.req.Verb == nntp.BODY {
					d = 200 * time.Millisecond
				}
				time.Sleep(d)
				ask.resolve(okAnswer(ask.req))
			}()
		})
		up.plan = 50
		reg := copies.NewRegistry()
		ps := makePieces("many", 8000)
		reg.Register(copies.Copy{ID: "many", Pieces: ps, FirstPieces: ps[:800]})
		g := gate.New(up, nil)
		start := time.Now()
		var opened time.Duration
		g.Check(context.Background(), reg, "many", func(e api.Event) {
			if e.Type == api.EventGate {
				opened = time.Since(start)
			}
		})
		time.Sleep(time.Second) // what was cancelled ends too
		if opened == 0 || opened > 2500*time.Millisecond {
			t.Errorf("the gate opened after %v, want 2.5 s at most", opened)
		}
	})
}
