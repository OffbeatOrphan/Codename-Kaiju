package gate

import (
	"context"
	"sync"
	"time"

	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/copies"
	"kaiju/distributor/internal/nntp"
)

const (
	aheadAtOnce = 4
	// A piece that got neither yes nor 430 is asked again after a wait that doubles from the first to the longest.
	firstAgain   = time.Second
	longestAgain = 30 * time.Second
)

// known is what check ahead knows of one piece.
type known byte

const (
	open   known = iota // not answered yet
	unsure              // silent, or answered neither yes nor 430: passed over, and asked until it is
	there
	missing // 430
)

// Ahead asks the pieces of a playing copy that were not asked yet, in file order at CheckAhead priority, until every one
// is there or missing, or ctx ends. A run of missing pieces is noticed as a "hole" at its first, and as a "big_hole"
// when it reaches BigHolePieces. Only a piece that is there ends a run. The copy is never refused.
func (g *Gate) Ahead(ctx context.Context, reg *copies.Registry, id string, notice func(api.Notice)) {
	set := g.settings()
	cp, _, ok := reg.Get(id)
	if !ok || !set.CheckAhead || ctx.Err() != nil {
		return
	}
	pieces := dedup(cp.Pieces)
	know := make([]known, len(pieces))
	left := 0
	checked := g.snapshotChecked(reg, id)
	for i, m := range pieces {
		if _, yes := checked[m]; yes {
			know[i] = there
		} else if reg.Piece(m).Missing {
			know[i] = missing
		} else {
			left++
		}
	}

	ctx, cancel := context.WithCancel(ctx)
	var wg sync.WaitGroup
	defer wg.Wait()
	defer cancel()
	type news struct {
		i   int
		ans *nntp.Answer // nil: its wait is over, ask it again
	}
	events := make(chan news)
	tell := func(n news) {
		select {
		case events <- n:
		case <-ctx.Done():
		}
	}

	late := set.RetryLate.D()
	atOnce := min(aheadAtOnce, set.StatInflight)
	var due []int                   // the pieces to ask again now
	tries := map[int]int{}          // of the pieces that got no answer
	askedAt := map[int]time.Time{}  // of the asks out for the first time
	var next, out, looked, gone int // the first piece never asked, the asks out, the pieces looked at in file order, missing in all

	// look notices a missing piece: the run it is in is counted over the pieces looked at, across those still unsure.
	look := func(i int) {
		gone++
		first, run := i, 1
		for k := i - 1; k >= 0 && know[k] != there && run <= set.BigHolePieces; k-- {
			if know[k] == missing {
				first = k
				run++
			}
		}
		for k := i + 1; k < looked && know[k] != there && run <= set.BigHolePieces; k++ {
			if know[k] == missing {
				run++
			}
		}
		n := api.Notice{Copy: id, Missing: gone, At: first, Of: len(pieces)}
		if run == 1 {
			n.Type = "hole"
			notice(n)
		}
		if run == set.BigHolePieces {
			n.Type = "big_hole"
			notice(n)
		}
	}

	for {
		for out < atOnce && (len(due) > 0 || next < len(pieces)) {
			i := next
			if len(due) > 0 {
				i, due = due[0], due[1:]
			} else {
				next++
				if know[i] != open {
					continue
				}
				askedAt[i] = time.Now()
			}
			out++
			wait := g.stat(ctx, id, pieces[i], nntp.CheckAhead, late)
			wg.Go(func() {
				ans := wait()
				tell(news{i, &ans})
			})
		}
		for ; looked < next && know[looked] != open; looked++ {
			if know[looked] == missing {
				look(looked)
			}
		}
		if left == 0 || ctx.Err() != nil {
			return
		}

		var silent <-chan time.Time // the first piece not looked at holds the others back this long, no longer
		if looked < next {
			silent = time.After(time.Until(askedAt[looked].Add(late)))
		}
		select {
		case <-ctx.Done():
			return
		case <-silent:
			know[looked] = unsure
		case n := <-events:
			if n.ans == nil {
				due = append(due, n.i)
				continue
			}
			out--
			delete(askedAt, n.i)
			switch {
			case n.ans.Present():
				left--
				know[n.i] = there
				g.markChecked(reg, id, pieces[n.i])
				reg.MarkPiece(id, pieces[n.i], copies.PieceAhead)
			case n.ans.Missing():
				left--
				know[n.i] = missing
				reg.MarkMissing(pieces[n.i])
				if n.i < looked {
					look(n.i)
				}
			default:
				know[n.i] = unsure
				wait := min(firstAgain<<tries[n.i], longestAgain)
				tries[n.i] = min(tries[n.i]+1, 10)
				wg.Go(func() {
					select {
					case <-time.After(wait):
						tell(news{i: n.i})
					case <-ctx.Done():
					}
				})
			}
		}
	}
}
