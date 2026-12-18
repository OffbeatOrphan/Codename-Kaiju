package upstream

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/settings"
)

// slowCase: a film read as fast as it comes, one piece for each connection of the plan at once, 40 times over, or 60 when
// only one piece in ten is slow. Beside it, perhaps, as many STATs as fill the plan.
type slowCase struct {
	checks bool
	every  int // one piece in so many is slow, STATs too; the others take 0.2 s
	slow   time.Duration
}

var slowPlans = []int{2, 5, 10, 20, 50}

// withoutExtraAsks is how many seconds the pool took on each of slowPlans when it asked every piece once only and opened
// all its connections at once: the longest of many runs, as beside checks the order of things differs from run to run.
var withoutExtraAsks = map[slowCase][5]float64{
	{false, 1, 200 * time.Millisecond}:    {8.1, 8.1, 8.1, 8.1, 8.1},
	{false, 1, 2500 * time.Millisecond}:   {100.1, 100.1, 100.1, 100.1, 100.1},
	{false, 1, 5000 * time.Millisecond}:   {200.1, 200.1, 200.1, 200.1, 200.1},
	{false, 1, 7000 * time.Millisecond}:   {280.1, 280.1, 280.1, 280.1, 280.1},
	{false, 1, 10500 * time.Millisecond}:  {420.1, 420.1, 420.1, 420.1, 420.1},
	{false, 10, 2500 * time.Millisecond}:  {28.1, 27.5, 28.3, 28.7, 28.8},
	{false, 10, 5000 * time.Millisecond}:  {45.5, 44.3, 45.7, 46.3, 46.5},
	{false, 10, 7000 * time.Millisecond}:  {59.5, 57.7, 59.5, 60.3, 60.5},
	{false, 10, 10500 * time.Millisecond}: {84, 82.2, 83.8, 84.6, 84.9},
	{true, 1, 200 * time.Millisecond}:     {16.1, 18.5, 15.3, 13.3, 16.7},
	{true, 1, 2500 * time.Millisecond}:    {200.1, 232.6, 190.1, 167.6, 217.6},
	{true, 1, 5000 * time.Millisecond}:    {400.1, 460.1, 385.1, 335.1, 435.1},
	{true, 1, 7000 * time.Millisecond}:    {560.1, 644.1, 525.1, 455.1, 616.1},
	{true, 1, 10500 * time.Millisecond}:   {840.1, 966.1, 777.1, 703.6, 903.1},
	{true, 10, 2500 * time.Millisecond}:   {54, 52.8, 44.6, 38, 36.1},
	{true, 10, 5000 * time.Millisecond}:   {86.5, 87.1, 69.7, 61.1, 58.1},
	{true, 10, 7000 * time.Millisecond}:   {112.5, 111.7, 93.1, 77.5, 75.7},
	{true, 10, 10500 * time.Millisecond}:  {158, 146.1, 123.1, 107.8, 104.1},
}

// slowRun plays a case, and says how long it took and what the provider saw.
func slowRun(t *testing.T, c slowCase, plan int) (took time.Duration, pieces, asks, logins int, st nntp.PoolStatus) {
	prov := &provider{t: t, password: func(int) string {
		time.Sleep(100 * time.Millisecond)
		return "281 welcome\r\n"
	}, reply: func(_ *session, a ask) string {
		n := 0
		_, _ = fmt.Sscanf(a.id, "film-%d", &n)
		_, _ = fmt.Sscanf(a.id, "check-%d", &n)
		if n*7919%101%c.every == 0 {
			time.Sleep(c.slow)
		} else {
			time.Sleep(200 * time.Millisecond)
		}
		return stock(a)
	}}
	pool := prov.pool(t)
	pool.Configure(home, plan, settings.Default())
	ctx, stop := context.WithCancel(bg)
	defer stop()
	var mu sync.Mutex
	if c.checks {
		next := 0
		for range 10 * plan {
			go func() {
				for ctx.Err() == nil {
					mu.Lock()
					id := fmt.Sprintf("check-%d", next)
					next++
					mu.Unlock()
					<-pool.Submit(ctx, nntp.Request{Verb: nntp.STAT, MsgID: id, Priority: nntp.Check, Side: kaiju}).Done()
				}
			}()
		}
	}
	pieces = 40 * plan
	if c.every > 1 {
		pieces = 60 * plan
	}
	start, next := time.Now(), 0
	var film sync.WaitGroup
	for range plan {
		film.Go(func() {
			for {
				mu.Lock()
				i := next
				next++
				mu.Unlock()
				if i >= pieces {
					return
				}
				wantGood(t, pool.Submit(bg, nntp.Request{Verb: nntp.BODY, MsgID: fmt.Sprintf("film-%d", i), Priority: nntp.Playback, Side: alt}))
			}
		})
	}
	film.Wait()
	took = time.Since(start)
	_, _, logins = prov.counts()
	for _, a := range prov.asked() {
		if a.verb == "BODY" {
			asks++
		}
	}
	return took, pieces, asks, logins, pool.Status()
}

// A provider that is slow but alive is served as well as without any extra ask, and loses no connection.
func TestASlowProviderIsServedAsWellAsWithoutExtraAsks(t *testing.T) {
	for c, base := range withoutExtraAsks {
		for i, plan := range slowPlans {
			t.Run(fmt.Sprintf("checks %v, one in %d takes %v, plan %d", c.checks, c.every, c.slow, plan), func(t *testing.T) {
				t.Parallel()
				synctest.Test(t, func(t *testing.T) {
					took, pieces, asks, logins, st := slowRun(t, c, plan)
					// Beside checks, goroutine order varies from run to run (especially under -race), so allow wider headroom there.
					limit := 1.1
					if c.checks {
						limit = 1.25
					}
					if took.Seconds() > limit*base[i] {
						t.Errorf("took %.1f s, want %.1f or a little more", took.Seconds(), base[i])
					}
					if asks > pieces+pieces/20 || logins > plan || st.Drops > 0 {
						t.Errorf("%d asks for %d pieces, %d logins, %d drops", asks, pieces, logins, st.Drops)
					}
				})
			})
		}
	}
}
