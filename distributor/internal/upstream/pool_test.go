package upstream

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/settings"
)

var bg = context.Background()

const (
	kaiju = nntp.KaijuSide
	alt   = nntp.AltMountSide
)

// askAll submits one request for each of n pieces called name-0, name-1 and so on.
func askAll(pool *Pool, n int, name string, verb nntp.Verb, prio nntp.Priority, side nntp.Side) []*nntp.Pending {
	var asked []*nntp.Pending
	for i := range n {
		asked = append(asked, pool.Submit(bg, nntp.Request{Verb: verb, MsgID: fmt.Sprintf("%s-%d", name, i), Priority: prio, Side: side}))
	}
	return asked
}

// askAlways keeps n requests waiting until the context ends.
func askAlways(ctx context.Context, pool *Pool, n int, name string, verb nntp.Verb, prio nntp.Priority, side nntp.Side) {
	for i := range n {
		go func() {
			for j := 0; ctx.Err() == nil; j++ {
				id := fmt.Sprintf("%s-%d-%d", name, i, j)
				<-pool.Submit(ctx, nntp.Request{Verb: verb, MsgID: id, Priority: prio, Side: side}).Done()
			}
		}()
	}
}

func with(piece, stat int) settings.Settings {
	s := settings.Default()
	s.PieceInflight, s.StatInflight = piece, stat
	return s
}

// --- the answers ---

func TestAnswersAreExact(t *testing.T) {
	r := rand.New(rand.NewPCG(1, 2))
	noise := make([]byte, 800_000)
	for i := range noise {
		noise[i] = byte(r.IntN(256))
	}
	binary := strings.ReplaceAll(string(noise), "\r\n.", "\r\n..") + "\r\n.\r\n"
	pieces := map[string]string{
		"empty":  ".\r\n",
		"dots":   "..\r\n...\r\n..a\r\n.\r\n",
		"lines":  strings.Repeat("..dot first\r\nplain\r\n", 40_000) + ".\r\n",
		"binary": binary,
		"dotted": strings.Repeat("..\r\n", readBufSize/4-3) + ".\r\n",
	}
	for _, withTLS := range []bool{false, true} {
		t.Run(fmt.Sprintf("tls=%v", withTLS), func(t *testing.T) {
			prov := &provider{t: t, reply: func(_ *session, a ask) string {
				switch a.verb {
				case "STAT":
					return stock(a)
				case "HEAD":
					return "221 0 <" + a.id + ">\r\nSubject: x\r\n.\r\n"
				case "ARTICLE":
					return "220 0 <" + a.id + ">\r\nSubject: x\r\n\r\n" + pieces[a.id]
				}
				return "222 0 <" + a.id + ">\r\n" + pieces[a.id]
			}}
			pool := New(slog.New(slog.DiscardHandler))
			defer pool.Close()
			pool.Configure(prov.listen(withTLS), 4, settings.Default())
			type want struct {
				p    *nntp.Pending
				code int
				body string
			}
			var wanted []want
			for range 10 {
				for id, piece := range pieces {
					req := nntp.Request{MsgID: id, Side: alt}
					for verb, w := range map[nntp.Verb]want{
						nntp.STAT: {code: 223}, nntp.HEAD: {code: 221, body: "Subject: x\r\n.\r\n"},
						nntp.BODY: {code: 222, body: piece}, nntp.ARTICLE: {code: 220, body: "Subject: x\r\n\r\n" + piece},
					} {
						req.Verb = verb
						w.p = pool.Submit(bg, req)
						wanted = append(wanted, w)
					}
				}
			}
			for _, w := range wanted {
				a := answerOf(w.p)
				if a.Code != w.code || string(a.Body) != w.body || !a.Present() || a.Conn != w.p.Conn() {
					t.Errorf("%s: code %d (want %d), reason %q, %d bytes (want %d), connection %d (went out on %d)",
						a.MsgID, a.Code, w.code, a.Reason, len(a.Body), len(w.body), a.Conn, w.p.Conn())
				}
			}
			if _, peak, _ := prov.counts(); peak > 4 {
				t.Errorf("%d connections on a plan of 4", peak)
			}
		})
	}
}

func TestOnly430IsMissing(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t, reply: func(_ *session, a ask) string {
			if code, ok := strings.CutPrefix(a.id, "code-"); ok {
				return code + " no, whatever for\r\n"
			}
			return stock(a)
		}}
		pool := prov.start(t, 1, settings.Default())
		want := 1
		for _, code := range []int{400, 423, 430, 480, 481, 482, 502, 503} {
			before := askAll(pool, 2, "before", nntp.BODY, nntp.Check, kaiju)
			a := answerOf(pool.Submit(bg, nntp.Request{Verb: nntp.BODY, MsgID: fmt.Sprintf("code-%d", code), Priority: nntp.Check}))
			if a.Code != code || a.Missing() != (code == 430) || a.Present() || a.Body != nil {
				t.Errorf("%d came as %+v", code, a)
			}
			wantGood(t, before...)
			wantGood(t, askAll(pool, 2, "after", nntp.BODY, nntp.Check, kaiju)...)
			// After these the provider serves nothing more on a connection, and the piece had 3 tries.
			if code != 423 && code != 430 && code != 503 {
				want += 3
			}
			if _, _, opened := prov.counts(); opened != want {
				t.Errorf("%d connections opened after the %d, want %d", opened, code, want)
			}
		}
		if st := pool.Status(); st.Drops != 0 {
			t.Errorf("%d drops", st.Drops)
		}
	})
}

func TestMessageIDWithALineEndNeverGoesOut(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t}
		pool := prov.start(t, 1, settings.Default())
		a := answerOf(pool.Submit(bg, nntp.Request{Verb: nntp.STAT, MsgID: "a>\r\nSTAT <b"}))
		if a.Present() || a.Missing() || a.Code == 0 || len(prov.asked()) != 0 {
			t.Errorf("answered %+v, provider asked %v", a, prov.asked())
		}
	})
}

// --- the plan ---

// loadedPool asks for hundreds of pieces of every sort while logins are tested, the provider is changed and the plan
// shrinks. rest is what the provider does before each answer.
func loadedPool(t *testing.T, prov *provider, pool *Pool, first, second nntp.Provider, plan int) {
	var asked []*nntp.Pending
	var tests sync.WaitGroup
	ask := func(round string) {
		for side, name := range map[nntp.Side]string{kaiju: "kaiju", alt: "alt"} {
			asked = append(asked, askAll(pool, 60, name+round+"-play", nntp.BODY, nntp.Playback, side)...)
			asked = append(asked, askAll(pool, 60, name+round+"-prepare", nntp.BODY, nntp.Prepare, side)...)
			asked = append(asked, askAll(pool, 200, name+round+"-check", nntp.STAT, nntp.Check, side)...)
		}
		asked = append(asked, askAll(pool, 100, "ahead"+round, nntp.STAT, nntp.CheckAhead, kaiju)...)
		for range 3 {
			tests.Go(func() {
				if code, err := pool.LoginTest(bg, first); code != 281 || err != nil {
					t.Errorf("login test: %d, %v", code, err)
				}
			})
		}
	}
	pool.Configure(first, plan, settings.Default())
	ask("1")
	<-asked[100].Done()
	ask("2")
	pool.Configure(second, plan, settings.Default())
	ask("3")
	wantGood(t, asked...)
	tests.Wait()
	if _, peak, _ := prov.counts(); peak > plan {
		t.Errorf("%d connections on a plan of %d", peak, plan)
	}
	if st := pool.Status(); st.Peak > plan || st.Drops != 0 || st.Waiting != 0 {
		t.Errorf("status %+v", st)
	}
}

func TestPlanIsNeverPassed(t *testing.T) {
	for _, plan := range []int{1, 2, 7, 40} {
		t.Run(fmt.Sprint(plan), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				prov := &provider{t: t, reply: func(_ *session, a ask) string {
					time.Sleep(rand.N(20 * time.Millisecond))
					return stock(a)
				}}
				prov.password = func(int) string {
					time.Sleep(rand.N(300 * time.Millisecond))
					return "281 welcome\r\n"
				}
				pool := prov.pool(t)
				other := home
				other.Host = "news2.example"
				loadedPool(t, prov, pool, home, other, plan)
				if _, peak, _ := prov.counts(); peak != plan {
					t.Errorf("the load used %d connections, the plan has %d", peak, plan)
				}
			})
		})
	}
}

func TestPlanIsNeverPassedOverTheNetwork(t *testing.T) {
	prov := &provider{t: t}
	pool := New(slog.New(slog.DiscardHandler))
	defer pool.Close()
	loadedPool(t, prov, pool, prov.listen(false), prov.listen(true), 6)
}

func TestSmallerPlanHoldsWithLoginsUnderWay(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := &gate{}
		prov := &provider{t: t, reply: g.reply}
		prov.password = func(conn int) string {
			if conn > 4 {
				time.Sleep(time.Second)
			}
			return "281 welcome\r\n"
		}
		pool := prov.start(t, 10, settings.Default())
		asked := askAll(pool, 10, "p", nntp.BODY, nntp.Prepare, alt)
		synctest.Wait()
		if st := pool.Status(); st.Busy != 4 {
			t.Fatalf("status %+v, want 4 working and 6 logging in", st)
		}
		pool.Configure(home, 3, settings.Default())
		time.Sleep(1500 * time.Millisecond)
		synctest.Wait()
		if live, _, _ := prov.counts(); live != 4 {
			t.Errorf("%d connections, want the 4 with work", live)
		}
		g.letGo("p-0", "p-1", "p-2", "p-3")
		synctest.Wait()
		if live, _, _ := prov.counts(); live != 3 {
			t.Errorf("%d connections on a plan of 3", live)
		}
		g.letGo("p-4", "p-5", "p-6", "p-7", "p-8", "p-9")
		wantGood(t, asked...)
		pool.Configure(home, 1, settings.Default())
		synctest.Wait()
		if live, _, _ := prov.counts(); live != 1 {
			t.Errorf("%d idle connections on a plan of 1", live)
		}
	})
}

func TestChangedProviderLetsPiecesFinish(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := &gate{}
		prov := &provider{t: t, reply: g.reply}
		pool := prov.start(t, 4, with(2, 10))
		old := askAll(pool, 6, "old", nntp.BODY, nntp.Playback, alt) // two of them behind others
		synctest.Wait()
		next := home
		next.Host = "news2.example"
		pool.Configure(next, 4, with(2, 10))
		fresh := askAll(pool, 4, "new", nntp.BODY, nntp.Playback, alt)
		synctest.Wait()
		if prov.timesAsked("new-0") != 0 {
			t.Error("a new connection was opened beside a full plan of old ones")
		}
		g.letGo("new-0", "new-1", "new-2", "new-3", "old-0", "old-1", "old-2", "old-3", "old-4", "old-5")
		wantGood(t, append(old, fresh...)...)
		for _, a := range prov.asked() {
			if want := map[bool]string{true: home.Host, false: next.Host}[strings.HasPrefix(a.id, "old")]; a.host != want {
				t.Errorf("%s was asked of %s", a.id, a.host)
			}
		}
		if _, peak, _ := prov.counts(); peak > 4 || pool.Status().Drops != 0 {
			t.Errorf("peak %d, status %+v", peak, pool.Status())
		}
	})
}

func TestChangedProviderEndsLoginsAtTheOldOne(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t}
		pool := prov.pool(t)
		pool.dial = func(ctx context.Context, pr nntp.Provider) (net.Conn, error) {
			if pr.Host == home.Host {
				<-ctx.Done()
				return nil, ctx.Err()
			}
			return prov.dial(ctx, pr)
		}
		pool.Configure(home, 2, settings.Default())
		asked := askAll(pool, 5, "p", nntp.BODY, nntp.Prepare, alt)
		next := home
		next.Host = "news2.example"
		start := time.Now()
		pool.Configure(next, 2, settings.Default())
		wantGood(t, asked...)
		if d := time.Since(start); d != 0 {
			t.Errorf("the new provider was only asked after %v", d)
		}
	})
}

// --- who goes first ---

func TestOrderOfPriorities(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := &gate{}
		prov := &provider{t: t, reply: g.reply}
		pool := prov.start(t, 1, with(1, 1))
		first := askAll(pool, 1, "first", nntp.BODY, nntp.Check, kaiju)
		synctest.Wait()
		var asked []*nntp.Pending
		for _, w := range []struct {
			name string
			prio nntp.Priority
		}{{"ahead", nntp.CheckAhead}, {"check", nntp.Check}, {"prepare", nntp.Prepare}, {"playback", nntp.Playback}} {
			g.letGo(w.name+"-0", w.name+"-1")
			asked = append(asked, askAll(pool, 2, w.name, nntp.BODY, w.prio, kaiju)...)
		}
		g.letGo("first-0")
		wantGood(t, append(asked, first...)...)
		var order []string
		for _, a := range prov.asked() {
			order = append(order, a.id)
		}
		want := []string{"first-0", "playback-0", "playback-1", "prepare-0", "prepare-1", "check-0", "check-1", "ahead-0", "ahead-1"}
		if !slices.Equal(order, want) {
			t.Errorf("asked in the order %v", order)
		}
	})
}

// A side's own more urgent pieces must get a connection while a steady stream of STATs could keep every pipeline full.
func TestUrgentWorkIsNotShutOutByFullPipelines(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t, reply: slow(10 * time.Millisecond)}
		pool := prov.start(t, 4, settings.Default())
		ctx, stop := context.WithCancel(bg)
		defer stop()
		askAlways(ctx, pool, 100, "check", nntp.STAT, nntp.Check, kaiju)
		time.Sleep(time.Second)
		start := time.Now()
		wantGood(t, askAll(pool, 3, "prepare", nntp.BODY, nntp.Prepare, kaiju)...)
		// A pipeline of 10 takes 100 ms to run dry.
		if d := time.Since(start); d > 200*time.Millisecond {
			t.Errorf("more urgent pieces waited %v", d)
		}
	})
}

func TestSidesLendAndTakeBack(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t, reply: slow(50 * time.Millisecond)}
		pool := prov.start(t, 10, settings.Default()) // 6 for Codename: Kaiju, 4 for AltMount
		split := func(when string, wantKaiju, wantAlt int) {
			t.Helper()
			synctest.Wait()
			if k, a := len(prov.pipelines("kaiju")), len(prov.pipelines("alt")); k != wantKaiju || a != wantAlt {
				t.Errorf("%s: %d connections for Codename: Kaiju and %d for AltMount, want %d and %d", when, k, a, wantKaiju, wantAlt)
			}
		}
		altCtx, altStop := context.WithCancel(bg)
		defer altStop()
		askAlways(altCtx, pool, 60, "alt", nntp.BODY, nntp.Prepare, alt)
		time.Sleep(time.Second + time.Millisecond)
		split("AltMount alone", 0, 10)

		// Less urgent as they are, Codename: Kaiju's checks get their share once the pipelines of 4 have run dry.
		kaijuCtx, kaijuStop := context.WithCancel(bg)
		defer kaijuStop()
		askAlways(kaijuCtx, pool, 200, "kaiju", nntp.STAT, nntp.Check, kaiju)
		time.Sleep(250 * time.Millisecond)
		split("both", 6, 4)
		time.Sleep(5 * time.Second)
		split("both, later", 6, 4)

		altStop()
		time.Sleep(time.Second)
		split("Codename: Kaiju alone", 10, 0)

		kaijuStop()
		time.Sleep(time.Second)
		split("nobody", 0, 0)
		_, _, before := prov.counts()
		again := askAll(pool, 10, "alt-again", nntp.BODY, nntp.Prepare, alt)
		split("Codename: Kaiju's idle connections", 0, 10)
		wantGood(t, again...)
		if _, _, opened := prov.counts(); opened != before {
			t.Errorf("%d connections were opened for work the idle ones could take", opened-before)
		}
	})
}

func TestPlaybackMayTakeAllButOne(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t, reply: slow(50 * time.Millisecond)}
		pool := prov.start(t, 10, settings.Default())
		ctx, stop := context.WithCancel(bg)
		defer stop()
		askAlways(ctx, pool, 200, "kaiju", nntp.STAT, nntp.Check, kaiju)
		time.Sleep(time.Second)
		playCtx, stopPlaying := context.WithCancel(bg)
		defer stopPlaying()
		askAlways(playCtx, pool, 60, "alt-film", nntp.BODY, nntp.Playback, alt)
		askAlways(playCtx, pool, 60, "alt-prepare", nntp.BODY, nntp.Prepare, alt)
		time.Sleep(time.Second)
		synctest.Wait()
		if k, film := len(prov.pipelines("kaiju")), len(prov.pipelines("alt-film")); k != 1 || film != 8 {
			t.Errorf("%d connections for Codename: Kaiju and %d for the film, want 1 and 8", k, film)
		}
		if st := pool.Status(); st.Playback != 8 || st.Prepare != 1 || st.Check != 1 || st.Busy != 10 {
			t.Errorf("status %+v", st)
		}
	})
}

func TestFilmTakesNoMoreThanItNeeds(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t, reply: slow(50 * time.Millisecond)}
		pool := prov.start(t, 10, settings.Default())
		ctx, stop := context.WithCancel(bg)
		defer stop()
		askAlways(ctx, pool, 60, "alt-prepare", nntp.BODY, nntp.Prepare, alt)
		askAlways(ctx, pool, 2, "alt-film", nntp.BODY, nntp.Playback, alt)
		askAlways(ctx, pool, 200, "kaiju", nntp.STAT, nntp.Check, kaiju)
		time.Sleep(2 * time.Second)
		synctest.Wait()
		if k := len(prov.pipelines("kaiju")); k != 6 {
			t.Errorf("%d connections for Codename: Kaiju, want its share of 6: a film does not lend its place to other work", k)
		}
	})
}

func TestPlanOfOneIsShared(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t, reply: slow(20 * time.Millisecond)}
		pool := prov.start(t, 1, settings.Default())
		ctx, stop := context.WithCancel(bg)
		defer stop()
		askAlways(ctx, pool, 40, "kaiju", nntp.STAT, nntp.Check, kaiju)
		askAlways(ctx, pool, 40, "alt", nntp.BODY, nntp.Prepare, alt)
		time.Sleep(10 * time.Second)
		count := map[string]int{}
		for _, a := range prov.asked() {
			name, _, _ := strings.Cut(a.id, "-")
			count[name]++
		}
		// By turns, a pipeline of 10 STATs and one of 4 pieces.
		if k, a := count["kaiju"], count["alt"]; k < 200 || a < 100 {
			t.Errorf("asked %d for Codename: Kaiju and %d for AltMount", k, a)
		}
		if code, err := pool.LoginTest(ctx, home); code != 281 || err != nil {
			t.Errorf("login test: %d, %v", code, err)
		}
		start := time.Now()
		wantGood(t, askAll(pool, 1, "film", nntp.BODY, nntp.Playback, alt)...)
		if d := time.Since(start); d > 300*time.Millisecond {
			t.Errorf("a film's piece waited %v for the one connection", d)
		}
		// As long as the film wants the connection, it has it.
		askAlways(ctx, pool, 8, "film", nntp.BODY, nntp.Playback, alt)
		time.Sleep(time.Second)
		before := len(prov.asked())
		time.Sleep(2 * time.Second)
		for _, a := range prov.asked()[before:] {
			if strings.HasPrefix(a.id, "kaiju") {
				t.Fatalf("%s was asked while a film waited", a.id)
			}
		}
		if _, peak, _ := prov.counts(); peak != 1 {
			t.Errorf("%d connections on a plan of 1", peak)
		}
	})
}

func TestCheckAheadUsesOnlyWhatIsSpare(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := &gate{}
		prov := &provider{t: t, reply: g.reply}
		pool := prov.start(t, 5, with(4, 3))
		ahead := askAll(pool, 30, "ahead", nntp.STAT, nntp.CheckAhead, kaiju)
		synctest.Wait()
		if got := prov.pipelines("ahead"); !slices.Equal(got, []int{3, 3, 3, 3}) {
			t.Errorf("check ahead has %v on its connections, want 3 on each of 4: one stays free", got)
		}
		film := askAll(pool, 2, "film", nntp.BODY, nntp.Playback, alt)
		synctest.Wait()
		if got := prov.pipelines("film"); !slices.Equal(got, []int{1}) {
			t.Errorf("the film has %v, want the free connection at once and the other piece waiting", got)
		}
		g.letGo(prov.heads("ahead")...)
		synctest.Wait()
		if prov.timesAsked("ahead-12") != 0 {
			t.Error("check ahead got more work while the film waited")
		}
		for i := range 12 {
			g.letGo(fmt.Sprintf("ahead-%d", i))
		}
		synctest.Wait()
		if got := prov.pipelines("film"); !slices.Equal(got, []int{1, 1}) {
			t.Errorf("the film has %v, want a connection for each piece", got)
		}
		if got := prov.pipelines("ahead"); !slices.Equal(got, []int{3, 3}) {
			t.Errorf("check ahead has %v, want two connections beside the film's two", got)
		}
		g.letGo("film-0", "film-1")
		for i := 12; i < 30; i++ {
			g.letGo(fmt.Sprintf("ahead-%d", i))
		}
		wantGood(t, film...)
		wantGood(t, ahead...)
	})
}

// --- pipelines ---

func TestPipelines(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := &gate{}
		prov := &provider{t: t, reply: g.reply}
		pool := prov.start(t, 3, settings.Default())
		pieces := askAll(pool, 2, "piece", nntp.BODY, nntp.Prepare, kaiju)
		synctest.Wait()
		if got := prov.pipelines("piece"); !slices.Equal(got, []int{1, 1}) {
			t.Errorf("pieces on the connections: %v, want one on each of two", got)
		}
		pieces = append(pieces, askAll(pool, 20, "more", nntp.BODY, nntp.Prepare, kaiju)...)
		synctest.Wait()
		if got := prov.pipelines(""); !slices.Equal(got, []int{4, 4, 4}) {
			t.Errorf("pieces on the connections: %v, want 4 on each", got)
		}
		stats := askAll(pool, 100, "stat", nntp.STAT, nntp.Prepare, kaiju)
		for i := range 20 {
			g.letGo(fmt.Sprintf("more-%d", i))
		}
		g.letGo("piece-0", "piece-1")
		wantGood(t, pieces...)
		synctest.Wait()
		if got := prov.pipelines("stat"); !slices.Equal(got, []int{10, 10, 10}) {
			t.Errorf("STATs on the connections: %v, want 10 on each", got)
		}
		for i := range 100 {
			g.letGo(fmt.Sprintf("stat-%d", i))
		}
		wantGood(t, stats...)
	})
}

// The check sends hundreds of STATs at once, and must not wait for a hundred logins to get going.
func TestSTATsDoNotWaitForLogins(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := &gate{}
		prov := &provider{t: t, reply: g.reply}
		prov.password = func(conn int) string {
			if conn > 2 {
				time.Sleep(5 * time.Second)
			}
			return "281 welcome\r\n"
		}
		pool := prov.start(t, 20, settings.Default())
		asked := askAll(pool, 60, "stat", nntp.STAT, nntp.Check, kaiju)
		synctest.Wait()
		if got := prov.pipelines("stat"); !slices.Equal(got, []int{10, 10}) {
			t.Errorf("STATs on the connections: %v, want 10 on both that are there", got)
		}
		if _, _, opened := prov.counts(); opened != 20 {
			t.Errorf("%d logins begun, want all 20 of the plan", opened)
		}
		for i := range 60 {
			g.letGo(fmt.Sprintf("stat-%d", i))
		}
		wantGood(t, asked...)
	})
}

func TestNotOnTheSameConnection(t *testing.T) {
	for _, plan := range []int{1, 2} {
		t.Run(fmt.Sprint(plan), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				prov := &provider{t: t}
				pool := prov.start(t, plan, settings.Default())
				first := answerOf(askAll(pool, 1, "p", nntp.STAT, nntp.Check, kaiju)[0])
				start := time.Now()
				again := pool.Submit(bg, nntp.Request{Verb: nntp.STAT, MsgID: "p-0", Priority: nntp.Check, NotOn: first.Conn})
				wantGood(t, again)
				if again.Conn() == first.Conn || time.Since(start) != 0 {
					t.Errorf("asked again on connection %d, first on %d, after %v", again.Conn(), first.Conn, time.Since(start))
				}
				if _, peak, _ := prov.counts(); peak > plan || pool.Status().Drops != 0 {
					t.Errorf("peak %d, status %+v", peak, pool.Status())
				}
			})
		})
	}
}

// --- dropped, silent and idle connections ---

func TestDroppedConnectionIsNotThePiecesFault(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t}
		prov.reply = func(s *session, a ask) string {
			if a.id == "p-0" && s.conn == 1 || a.id == "cursed-0" {
				_, _ = s.nc.Write([]byte("222 0 <" + a.id + ">\r\nhalf of a line"))
				s.hangUp()
				return ""
			}
			return stock(a)
		}
		pool := prov.start(t, 1, settings.Default())
		wantGood(t, askAll(pool, 4, "p", nntp.BODY, nntp.Prepare, alt)...)
		if st := pool.Status(); st.Drops != 1 {
			t.Errorf("%d drops, want 1", st.Drops)
		}
		a := answerOf(askAll(pool, 1, "cursed", nntp.BODY, nntp.Prepare, alt)[0])
		if a.Code != 0 || a.Reason != "disconnect" || a.Missing() || prov.timesAsked("cursed-0") != 3 {
			t.Errorf("%+v after %d tries", a, prov.timesAsked("cursed-0"))
		}
	})
}

func TestNonsenseInsteadOfAnAnswerDropsTheConnection(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t, reply: func(s *session, a ask) string {
			if s.conn == 1 {
				return "what?\r\n"
			}
			return stock(a)
		}}
		pool := prov.start(t, 1, settings.Default())
		wantGood(t, askAll(pool, 5, "p", nntp.STAT, nntp.Check, kaiju)...)
	})
}

func TestSilentConnectionIsDropped(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t, reply: func(s *session, a ask) string {
			if s.conn == 1 && a.id != "hello-0" {
				<-s.gone
				return ""
			}
			return stock(a)
		}}
		pool := prov.start(t, 1, settings.Default())
		wantGood(t, askAll(pool, 1, "hello", nntp.STAT, nntp.Check, kaiju)...)
		start := time.Now()
		asked := askAll(pool, 1, "p", nntp.STAT, nntp.Check, kaiju)
		// Another request behind it is no sign of life.
		time.Sleep(7 * time.Second)
		asked = append(asked, askAll(pool, 1, "q", nntp.STAT, nntp.Check, kaiju)...)
		wantGood(t, asked...)
		if d := time.Since(start); d != silentLimit {
			t.Errorf("dropped after %v", d)
		}
		if st := pool.Status(); st.Drops != 1 {
			t.Errorf("%d drops", st.Drops)
		}
	})
}

func TestSlowBodyIsNotSilent(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t, reply: func(s *session, a ask) string {
			_, _ = s.nc.Write([]byte("222 0 <p-0>\r\n.."))
			for range 5 {
				time.Sleep(8 * time.Second)
				_, _ = s.nc.Write([]byte("x"))
			}
			return "\r\n.\r\n"
		}}
		pool := prov.start(t, 1, settings.Default())
		p := askAll(pool, 1, "p", nntp.BODY, nntp.Prepare, alt)[0]
		time.Sleep(28 * time.Second)
		synctest.Wait()
		if d := time.Since(p.LastActivity()); d != 4*time.Second {
			t.Errorf("last activity %v ago, want 4 s", d)
		}
		if a := answerOf(p); string(a.Body) != "..xxxxx\r\n.\r\n" {
			t.Errorf("%+v", a)
		}
	})
}

func TestIdleConnections(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t}
		pool := prov.start(t, 3, settings.Default())
		wantGood(t, askAll(pool, 3, "p", nntp.BODY, nntp.Prepare, alt)...)
		synctest.Wait()
		_, _, before := prov.counts()
		time.Sleep(59 * time.Second)
		wantGood(t, askAll(pool, 1, "late", nntp.BODY, nntp.Prepare, alt)...)
		time.Sleep(2 * time.Second)
		synctest.Wait()
		if live, _, opened := prov.counts(); live != 1 || opened != before {
			t.Errorf("%d connections, want only the one used in the last 60 s (%d opened, then %d)", live, before, opened)
		}
		time.Sleep(time.Minute)
		synctest.Wait()
		if live, _, _ := prov.counts(); live != 0 {
			t.Errorf("%d connections, all idle for more than 60 s", live)
		}

		// The provider may hang up first, with or without a word.
		for _, word := range []string{"", "400 idle too long\r\n"} {
			wantGood(t, askAll(pool, 2, "q", nntp.BODY, nntp.Prepare, alt)...)
			synctest.Wait()
			prov.mu.Lock()
			idle := slices.Clone(prov.sessions)
			prov.mu.Unlock()
			for _, s := range idle {
				if word != "" {
					_, _ = s.nc.Write([]byte(word)) // and it waits for the client to hang up
				} else {
					s.hangUp()
				}
			}
			synctest.Wait()
			if st := pool.Status(); st.Open != 0 || st.Drops != 0 {
				t.Errorf("after %q: %+v", word, st)
			}
		}
		wantGood(t, askAll(pool, 2, "r", nntp.BODY, nntp.Prepare, alt)...)
	})
}

// --- giving up ---

func TestCancelledRequests(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := &gate{}
		prov := &provider{t: t, reply: g.reply}
		pool := prov.start(t, 1, with(2, 2))
		ctx, cancel := context.WithCancel(bg)
		var given []*nntp.Pending
		for _, id := range []string{"a", "b", "c"} { // two go out, one waits
			given = append(given, pool.Submit(ctx, nntp.Request{Verb: nntp.BODY, MsgID: id, Priority: nntp.Prepare}))
		}
		wanted := pool.Submit(bg, nntp.Request{Verb: nntp.BODY, MsgID: "d", Priority: nntp.Prepare})
		synctest.Wait()
		cancel()
		synctest.Wait()
		for _, p := range given {
			if !isDone(p) || p.Answer().Reason != "cancelled" || p.Answer().Code != 0 {
				t.Errorf("%+v (answered %v)", p.Answer(), isDone(p))
			}
		}
		g.letGo("a", "b", "c", "d")
		wantGood(t, wanted)
		if n := prov.timesAsked("c"); n != 0 {
			t.Error("a request given up in the queue still went out")
		}
		if _, _, opened := prov.counts(); opened != 1 || pool.Status().Drops != 0 {
			t.Errorf("%d connections opened, %+v", opened, pool.Status())
		}
		if a := answerOf(pool.Submit(ctx, nntp.Request{Verb: nntp.BODY, MsgID: "e"})); a.Reason != "cancelled" {
			t.Errorf("asked with an ended context: %+v", a)
		}
	})
}

func TestCancelledRequestIsNotAskedAgainAfterADrop(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := &gate{}
		prov := &provider{t: t, reply: g.reply}
		pool := prov.start(t, 1, settings.Default())
		ctx, cancel := context.WithCancel(bg)
		pool.Submit(ctx, nntp.Request{Verb: nntp.BODY, MsgID: "given-up"})
		wanted := pool.Submit(bg, nntp.Request{Verb: nntp.BODY, MsgID: "wanted"})
		synctest.Wait()
		cancel()
		synctest.Wait()
		prov.mu.Lock()
		s := prov.sessions[0]
		prov.mu.Unlock()
		s.hangUp()
		g.letGo("wanted")
		wantGood(t, wanted)
		if a, b := prov.timesAsked("given-up"), prov.timesAsked("wanted"); a != 1 || b != 2 {
			t.Errorf("the one given up was asked %d times, the other %d times", a, b)
		}
	})
}

func TestOthersGoOnWhenWhatTheyWaitedForIsCancelled(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := &gate{}
		prov := &provider{t: t, reply: g.reply}
		pool := prov.start(t, 1, settings.Default())
		askAll(pool, 1, "alt", nntp.STAT, nntp.Prepare, alt)
		synctest.Wait()
		ctx, cancel := context.WithCancel(bg)
		pool.Submit(ctx, nntp.Request{Verb: nntp.BODY, MsgID: "kaiju", Priority: nntp.Prepare, Side: kaiju})
		askAll(pool, 1, "alt-later", nntp.STAT, nntp.Prepare, alt)
		synctest.Wait()
		if prov.timesAsked("alt-later-0") != 0 {
			t.Error("AltMount kept the one connection though Codename: Kaiju waited for its turn")
		}
		cancel()
		synctest.Wait()
		if prov.timesAsked("alt-later-0") != 1 {
			t.Error("nothing went out after the request in its way was given up")
		}
	})
}

func TestCloseEndsEverything(t *testing.T) {
	// The bubble itself fails when a goroutine of the pool is left.
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t, reply: func(s *session, _ ask) string { <-s.gone; return "" }}
		prov.password = func(conn int) string {
			if conn > 2 {
				time.Sleep(time.Hour)
			}
			return "281 welcome\r\n"
		}
		pool := prov.pool(t)
		if a := answerOf(askAll(pool, 1, "early", nntp.STAT, nntp.Check, kaiju)[0]); a.Reason != "closed" {
			t.Errorf("before Configure: %+v", a)
		}
		pool.Configure(home, 4, with(1, 1))
		pastFirstLogin(pool)
		asked := askAll(pool, 10, "p", nntp.BODY, nntp.Prepare, alt)
		var tested error
		testEnded := make(chan struct{})
		go func() { defer close(testEnded); _, tested = pool.LoginTest(bg, home) }()
		synctest.Wait()
		pool.Close()
		for _, p := range asked {
			if !isDone(p) || p.Answer().Reason != "closed" {
				t.Errorf("%+v (answered %v)", p.Answer(), isDone(p))
			}
		}
		<-testEnded
		if tested == nil {
			t.Error("a login test ended well on a closed pool")
		}
		if a := answerOf(askAll(pool, 1, "late", nntp.STAT, nntp.Check, kaiju)[0]); a.Reason != "closed" {
			t.Errorf("after Close: %+v", a)
		}
		pool.Close()
	})
}

// --- logins ---

func TestRefusedLoginIsTriedAgainWithGrowingPauses(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var refuse atomic.Bool
		refuse.Store(true)
		prov := &provider{t: t}
		prov.password = func(int) string {
			if refuse.Load() {
				return "502 Too many connections for " + testUser + "\r\n"
			}
			return "281 welcome\r\n"
		}
		pool := prov.start(t, 5, settings.Default())
		start := time.Now()
		for _, p := range askAll(pool, 5, "p", nntp.BODY, nntp.Prepare, alt) {
			if a := answerOf(p); a.Reason != "login" || a.Code != 0 {
				t.Errorf("%+v", a)
			}
		}
		if d := time.Since(start); d != 30*time.Second {
			t.Errorf("gave up after %v", d)
		}
		prov.mu.Lock()
		tries := slices.Clone(prov.openedAt)
		prov.mu.Unlock()
		// Those begun at once count as one.
		for len(tries) > 1 && tries[1].Equal(start) {
			tries = tries[1:]
		}
		if len(tries) != 7 {
			t.Fatalf("%d rounds of logins in 30 s, want 7", len(tries))
		}
		pause := 250 * time.Millisecond
		for i := 1; i < len(tries); i++ {
			if got := tries[i].Sub(tries[i-1]); got != pause {
				t.Errorf("round %d came after %v, want %v", i, got, pause)
			}
			pause *= 2
		}
		if got := pool.Status().LoginError; got != "too many connections are open on this account" {
			t.Errorf("login error %q", got)
		}

		refuse.Store(false)
		wantGood(t, askAll(pool, 5, "q", nntp.BODY, nntp.Prepare, alt)...)
		if got := pool.Status().LoginError; got != "" {
			t.Errorf("login error %q after a good login", got)
		}
	})
}

func TestProviderThatIsDown(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t}
		var down, hangs atomic.Bool
		down.Store(true)
		pool := prov.pool(t)
		pool.dial = func(ctx context.Context, pr nntp.Provider) (net.Conn, error) {
			if hangs.Load() {
				<-ctx.Done()
				return nil, ctx.Err()
			}
			if down.Load() {
				return nil, errors.New("no route to " + pr.Host)
			}
			return prov.dial(ctx, pr)
		}
		pool.Configure(home, 3, settings.Default())
		start := time.Now()
		asked := askAll(pool, 20, "p", nntp.STAT, nntp.Check, kaiju)
		if d := time.Since(start); d != 0 {
			t.Errorf("asking took %v", d)
		}
		time.Sleep(10 * time.Second)
		late := askAll(pool, 1, "late", nntp.STAT, nntp.Check, kaiju)
		for _, p := range asked {
			if a := answerOf(p); a.Reason != "timeout" || a.Code != 0 {
				t.Errorf("%+v", a)
			}
		}
		if d := time.Since(start); d != 30*time.Second {
			t.Errorf("gave up after %v", d)
		}
		down.Store(false)
		wantGood(t, late...)

		time.Sleep(2 * time.Minute)
		hangs.Store(true)
		start = time.Now()
		if _, err := pool.LoginTest(bg, home); err == nil || time.Since(start) != 10*time.Second {
			t.Errorf("a login that hangs ended after %v: %v", time.Since(start), err)
		}
	})
}

func TestLoginTest(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t, reply: slow(10 * time.Millisecond)}
		pool := prov.pool(t)
		wrong := home
		wrong.Password = "wrong"
		if code, err := pool.LoginTest(bg, wrong); code != 481 || err == nil || err.Error() != "the username or password is wrong" {
			t.Errorf("wrong password, no provider set yet: %d, %v", code, err)
		}

		pool.Configure(home, 0, settings.Default())
		if _, err := pool.LoginTest(bg, home); err == nil {
			t.Error("a login on a plan without connections")
		}

		// A full pool under steady load still lets it in.
		pool.Configure(home, 3, settings.Default())
		ctx, stop := context.WithCancel(bg)
		defer stop()
		askAlways(ctx, pool, 100, "check", nntp.STAT, nntp.Check, kaiju)
		time.Sleep(time.Second)
		start := time.Now()
		if code, err := pool.LoginTest(bg, home); code != 281 || err != nil {
			t.Errorf("%d, %v", code, err)
		}
		if d := time.Since(start); d > time.Second {
			t.Errorf("took %v", d)
		}
		if _, peak, _ := prov.counts(); peak != 3 {
			t.Errorf("%d connections on a plan of 3", peak)
		}

		given, giveUp := context.WithCancel(bg)
		giveUp()
		if _, err := pool.LoginTest(given, home); err == nil {
			t.Error("a login test given up ended well")
		}
		time.Sleep(time.Second)
		synctest.Wait()
		if live, _, _ := prov.counts(); live != 3 {
			t.Errorf("%d connections work after the tests, want all 3", live)
		}
	})
}

func TestCertificateIsCheckedWhenAsked(t *testing.T) {
	prov := &provider{t: t}
	pr := prov.listen(true)
	pool := New(slog.New(slog.DiscardHandler))
	defer pool.Close()
	if code, err := pool.LoginTest(bg, pr); code != 281 || err != nil {
		t.Errorf("without the check: %d, %v", code, err)
	}
	pr.VerifyTLS = true
	if _, err := pool.LoginTest(bg, pr); err == nil || err.Error() != "the provider's certificate could not be verified" {
		t.Errorf("with the check: %v", err)
	}
}

func TestNothingPrivateIsSaid(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var log bytes.Buffer
		var said []string
		var step atomic.Int32
		prov := &provider{t: t}
		prov.password = func(int) string {
			return []string{"481 no " + testUser + " " + testPass, "502 no " + testUser, "400 no", "499 " + testUser, "281 ok"}[min(step.Load(), 4)] + "\r\n"
		}
		prov.reply = func(s *session, a ask) string { s.hangUp(); return "" }
		pool := prov.pool(t)
		pool.log = slog.New(slog.NewTextHandler(&log, nil))
		pool.dial = func(ctx context.Context, pr nntp.Provider) (net.Conn, error) {
			if step.Load() == 5 {
				return nil, &net.DNSError{Err: "no such host", Name: pr.Host, Server: "10.9.8.7"}
			}
			return prov.dial(ctx, pr)
		}
		for ; step.Load() < 6; step.Add(1) {
			pool.Configure(home, 1, settings.Default())
			if _, err := pool.LoginTest(bg, home); err != nil {
				said = append(said, err.Error())
			}
			a := answerOf(askAll(pool, 1, "secret-piece", nntp.BODY, nntp.Prepare, alt)[0])
			said = append(said, a.Reason, fmt.Sprintf("%+v", pool.Status()))
		}
		pool.Close()
		said = append(said, log.String())
		if !strings.Contains(log.String(), "dropped") || !strings.Contains(log.String(), "no connection") {
			t.Errorf("the log misses what happened: %s", log.String())
		}
		for _, text := range said {
			for _, private := range []string{testUser, testPass, home.Host, "10.9.8.7", "secret-piece"} {
				if strings.Contains(text, private) {
					t.Errorf("%q tells %q", text, private)
				}
			}
		}
	})
}

// --- strict review regressions & edge cases ---

func TestPlaybackTakesIdleConnectionAheadOfCheckWithBusyPrepare(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := &gate{}
		prov := &provider{t: t, reply: g.reply}
		pool := prov.start(t, 10, with(1, 1)) // 6 for Codename: Kaiju, 4 for AltMount
		prep := askAll(pool, 4, "alt-prep", nntp.BODY, nntp.Prepare, alt)
		checks := askAll(pool, 6, "kaiju", nntp.STAT, nntp.Check, kaiju)
		synctest.Wait()

		// Both sides now wait: Codename: Kaiju for more checks, AltMount for playback while its own share is busy on prepare.
		queuedChecks := askAll(pool, 5, "kaiju-wait", nntp.STAT, nntp.Check, kaiju)
		film := askAll(pool, 1, "film", nntp.BODY, nntp.Playback, alt)
		synctest.Wait()

		// One of Codename: Kaiju's connections finishes: playback must take it ahead of Codename: Kaiju's queued checks.
		g.letGo("kaiju-0")
		synctest.Wait()
		if prov.timesAsked("film-0") != 1 || prov.timesAsked("kaiju-wait-0") != 0 {
			t.Errorf("film asked %d times, queued check asked %d times (want 1 and 0)",
				prov.timesAsked("film-0"), prov.timesAsked("kaiju-wait-0"))
		}

		g.letGo("film-0")
		for i := range 4 {
			g.letGo(fmt.Sprintf("alt-prep-%d", i))
		}
		for i := 1; i < 6; i++ {
			g.letGo(fmt.Sprintf("kaiju-%d", i))
		}
		for i := range 5 {
			g.letGo(fmt.Sprintf("kaiju-wait-%d", i))
		}
		wantGood(t, append(append(append(prep, checks...), queuedChecks...), film...)...)
	})
}

func TestPipelinedPlaybackDoesNotGivePrepareKaijusShare(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := &gate{}
		prov := &provider{t: t, reply: g.reply}
		pool := prov.start(t, 2, with(4, 1))
		// Pack 8 playback pieces onto 2 connections (4 each).
		film := askAll(pool, 8, "film", nntp.BODY, nntp.Playback, alt)
		synctest.Wait()
		if got := prov.pipelines("film"); !slices.Equal(got, []int{4, 4}) {
			t.Fatalf("film pipelines %v, want [4 4]", got)
		}

		// Queue both sides while plan=2 is full, then grow the plan to 10 (Codename: Kaiju 6, AltMount 4): those 8 pipelined
		// pieces use 2 connections, so AltMount's prepare may only take 2 more and Codename: Kaiju must get its full share of 6.
		prep := askAll(pool, 10, "alt-prep", nntp.BODY, nntp.Prepare, alt)
		checks := askAll(pool, 10, "kaiju", nntp.STAT, nntp.Check, kaiju)
		synctest.Wait()
		pool.Configure(home, 10, with(4, 1))
		synctest.Wait()
		if k := len(prov.pipelines("kaiju")); k != 6 {
			t.Errorf("%d connections for Codename: Kaiju, want 6 (alt-prep has %d)", k, len(prov.pipelines("alt-prep")))
		}

		for i := range 8 {
			g.letGo(fmt.Sprintf("film-%d", i))
		}
		for i := range 10 {
			g.letGo(fmt.Sprintf("alt-prep-%d", i))
			g.letGo(fmt.Sprintf("kaiju-%d", i))
		}
		wantGood(t, append(append(film, prep...), checks...)...)
	})
}

func TestReclaimingShareHoldsPrepareBeforePlayback(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := &gate{}
		prov := &provider{t: t, reply: g.reply}
		pool := prov.start(t, 10, with(4, 10)) // 6 for Codename: Kaiju, 4 for AltMount
		// AltMount borrows all 10: 1 playback STAT connection (depth 1) and 9 prepare BODY connections (depth 2 each).
		film0 := askAll(pool, 1, "film", nntp.STAT, nntp.Playback, alt)
		prep := askAll(pool, 18, "alt-prep", nntp.BODY, nntp.Prepare, alt)
		synctest.Wait()

		// Codename: Kaiju asks for its share of 6: the pool must hold 6 prepare connections, not the shallower playback connection.
		checks := askAll(pool, 6, "kaiju", nntp.STAT, nntp.Check, kaiju)
		synctest.Wait()
		film1 := askAll(pool, 1, "film-more", nntp.STAT, nntp.Playback, alt)
		synctest.Wait()
		if prov.timesAsked("film-more-0") != 1 {
			t.Error("playback connection was held while prepare connections were available to give back to Codename: Kaiju")
		}

		g.letGo("film-0", "film-more-0")
		for i := range 18 {
			g.letGo(fmt.Sprintf("alt-prep-%d", i))
		}
		for i := range 6 {
			g.letGo(fmt.Sprintf("kaiju-%d", i))
		}
		wantGood(t, append(append(append(film0, film1...), prep...), checks...)...)
	})
}

func TestCancelNeverReturnsPresentWithNilBody(t *testing.T) {
	prov := &provider{t: t}
	pool := New(slog.New(slog.DiscardHandler))
	defer pool.Close()
	pool.Configure(prov.listen(false), 2, with(4, 4))

	for i := range 200 {
		ctx, cancel := context.WithCancel(bg)
		id := fmt.Sprintf("race-%d", i)
		p := pool.Submit(ctx, nntp.Request{Verb: nntp.BODY, MsgID: id, Priority: nntp.Prepare, Side: alt})
		follow := pool.Submit(bg, nntp.Request{Verb: nntp.BODY, MsgID: fmt.Sprintf("after-%d", i), Priority: nntp.Prepare, Side: alt})
		cancel()
		a := answerOf(p)
		switch {
		case a.Reason == "cancelled" && a.Code == 0 && a.Body == nil:
		case a.Code == 222 && string(a.Body) == pieceOf(id):
		default:
			t.Fatalf("after cancel: got corrupt answer %+v", a)
		}
		wantGood(t, follow)
	}
	if st := pool.Status(); st.Drops != 0 {
		t.Errorf("%d drops", st.Drops)
	}
}

func TestRefusedSubmitWithCancelledContextIsDeterministic(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(bg)
		cancel()
		prov := &provider{t: t}
		pool := prov.pool(t)

		if a := answerOf(pool.Submit(ctx, nntp.Request{Verb: nntp.STAT, MsgID: "a"})); a.Reason != "closed" {
			t.Errorf("unconfigured with cancelled ctx: %+v, want closed", a)
		}
		pool.Configure(home, 1, settings.Default())
		if a := answerOf(pool.Submit(bg, nntp.Request{Verb: nntp.STAT, MsgID: "a\r\nb"})); a.Code != 501 {
			t.Errorf("bad msgid: %+v, want 501", a)
		}
		pool.Close()
		if a := answerOf(pool.Submit(ctx, nntp.Request{Verb: nntp.STAT, MsgID: "a"})); a.Reason != "closed" {
			t.Errorf("closed with cancelled ctx: %+v, want closed", a)
		}
	})
}

func TestUnsolicitedIdleLineBeforeWriteDoesNotAnswerOrDrop(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t}
		pool := prov.start(t, 1, settings.Default())
		wantGood(t, askAll(pool, 1, "warm", nntp.STAT, nntp.Check, kaiju)...)
		synctest.Wait()

		// Directly verify head() rejects an unsolicited line arriving before inflight[0] has been written to c.
		pool.mu.Lock()
		c := pool.conns[0]
		unwritten := &request{Request: nntp.Request{Verb: nntp.BODY, MsgID: "fresh"}, kind: kindPiece, pending: nntp.NewPending()}
		c.inflight = append(c.inflight, unwritten)
		pool.mu.Unlock()
		if r, _, goOn := c.head(); r != nil || goOn {
			t.Fatalf("head() accepted unsolicited line before write: r=%v, goOn=%v", r, goOn)
		}
		// Restore clean state before letting the connection close naturally.
		pool.mu.Lock()
		c.inflight = nil
		pool.mu.Unlock()
		_ = c.nc.Close()
		synctest.Wait()
		if st := pool.Status(); st.Drops != 0 {
			t.Errorf("%d drops, want 0", st.Drops)
		}
	})

	// End-to-end: provider sends an unsolicited 400 idle goodbye and hangs up while a request is submitted.
	prov := &provider{t: t}
	pool := New(slog.New(slog.DiscardHandler))
	defer pool.Close()
	pool.Configure(prov.listen(false), 1, settings.Default())
	for i := range 20 {
		wantGood(t, askAll(pool, 1, fmt.Sprintf("warm-%d", i), nntp.STAT, nntp.Check, kaiju)...)
		prov.mu.Lock()
		sessions := slices.Clone(prov.sessions)
		prov.mu.Unlock()
		for _, s := range sessions {
			_, _ = s.nc.Write([]byte("400 idle too long\r\n"))
			s.hangUp()
		}
		a := answerOf(pool.Submit(bg, nntp.Request{Verb: nntp.BODY, MsgID: fmt.Sprintf("after-%d", i), Priority: nntp.Prepare, Side: alt}))
		if !a.Present() && a.Code != 400 {
			t.Fatalf("round %d: unexpected answer %+v", i, a)
		}
	}
}

func TestCheckAheadDoesNotSharePipelineWithCheck(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := &gate{}
		prov := &provider{t: t, reply: g.reply}
		pool := prov.start(t, 3, with(4, 10))
		// provider.read fails the test if any ahead-* piece ever shares a pipeline with a non-ahead piece.
		ahead := askAll(pool, 6, "ahead", nntp.STAT, nntp.CheckAhead, kaiju)
		synctest.Wait()
		checks := askAll(pool, 12, "check", nntp.STAT, nntp.Check, kaiju)
		synctest.Wait()
		for i := range 6 {
			g.letGo(fmt.Sprintf("ahead-%d", i))
		}
		for i := range 12 {
			g.letGo(fmt.Sprintf("check-%d", i))
		}
		wantGood(t, append(checks, ahead...)...)
	})
}

func TestCheckAheadNotOnDoesNotHangOnASmallPlan(t *testing.T) {
	for _, plan := range []int{1, 2, 3} {
		synctest.Test(t, func(t *testing.T) {
			prov := &provider{t: t}
			pool := prov.start(t, plan, settings.Default())
			first := answerOf(askAll(pool, 1, "ahead", nntp.STAT, nntp.CheckAhead, kaiju)[0])
			start := time.Now()
			again := pool.Submit(bg, nntp.Request{Verb: nntp.STAT, MsgID: "ahead-again", Priority: nntp.CheckAhead, Side: kaiju, NotOn: first.Conn})
			wantGood(t, again)
			if again.Conn() == first.Conn || time.Since(start) != 0 {
				t.Errorf("plan %d: asked again on conn %d (first %d) after %v", plan, again.Conn(), first.Conn, time.Since(start))
			}
		})
	}
}

func TestSilentAndRefusedLogins(t *testing.T) {
	t.Run("silent greeting", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			prov := &provider{t: t}
			prov.greeting = func(int) string {
				time.Sleep(15 * time.Second)
				return "200 late\r\n"
			}
			pool := prov.pool(t)
			start := time.Now()
			if _, err := pool.LoginTest(bg, home); err == nil || time.Since(start) != 10*time.Second {
				t.Errorf("silent greeting ended after %v: %v", time.Since(start), err)
			}
		})
	})

	t.Run("silent password", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			prov := &provider{t: t}
			prov.password = func(int) string {
				time.Sleep(15 * time.Second)
				return "281 late\r\n"
			}
			pool := prov.pool(t)
			start := time.Now()
			if _, err := pool.LoginTest(bg, home); err == nil || time.Since(start) != 10*time.Second {
				t.Errorf("silent password ended after %v: %v", time.Since(start), err)
			}
		})
	})

	t.Run("greeting refusal and anonymous login", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			var refuse atomic.Bool
			refuse.Store(true)
			prov := &provider{t: t}
			prov.greeting = func(int) string {
				if refuse.Load() {
					return "502 Too many connections\r\n"
				}
				return "200 welcome\r\n"
			}
			pool := prov.start(t, 2, settings.Default())
			a := answerOf(askAll(pool, 1, "p", nntp.STAT, nntp.Check, kaiju)[0])
			if a.Reason != "login" || pool.Status().LoginError != "too many connections are open on this account" {
				t.Errorf("greeting refusal: %+v, status %+v", a, pool.Status())
			}

			refuse.Store(false)
			anon := home
			anon.Username, anon.Password = "", ""
			pool.Configure(anon, 1, settings.Default())
			wantGood(t, askAll(pool, 1, "anon", nntp.STAT, nntp.Check, kaiju)...)
		})
	})
}

func TestBlockedWriteDropsAfterSilentLimit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t}
		pool := prov.pool(t)
		var dials atomic.Int32
		pool.dial = func(ctx context.Context, pr nntp.Provider) (net.Conn, error) {
			if dials.Add(1) == 1 {
				client, server := net.Pipe()
				prov.wg.Go(func() {
					defer server.Close()
					in := bufio.NewReader(server)
					_, _ = server.Write([]byte("200 hi\r\n"))
					_, _ = in.ReadString('\n')
					_, _ = server.Write([]byte("381 go on\r\n"))
					_, _ = in.ReadString('\n')
					_, _ = server.Write([]byte("281 welcome\r\n"))
					// Stop reading completely so the client's write blocks until silentLimit closes the socket.
					<-pool.ctx.Done()
				})
				return client, nil
			}
			return prov.dial(ctx, pr)
		}
		pool.Configure(home, 1, settings.Default())
		start := time.Now()
		wantGood(t, askAll(pool, 1, "p", nntp.BODY, nntp.Prepare, alt)...)
		if d := time.Since(start); d != silentLimit+firstPause {
			t.Errorf("blocked write recovered after %v", d)
		}
		if st := pool.Status(); st.Drops != 1 {
			t.Errorf("%d drops, want 1", st.Drops)
		}
	})
}

func TestLoginTestAndCloseEdgeCases(t *testing.T) {
	t.Run("cancelled and zero plan", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			g := &gate{}
			prov := &provider{t: t, reply: g.reply}
			pool := New(nil) // nil logger must not panic
			pool.dial = prov.dial
			defer func() {
				pool.Close()
				prov.wg.Wait()
			}()
			pool.Configure(home, 2, with(1, 1))
			pastFirstLogin(pool)
			busy := askAll(pool, 2, "busy", nntp.BODY, nntp.Prepare, alt)
			synctest.Wait()
			_, _, openedBefore := prov.counts()

			// An already-cancelled LoginTest on a full pool must not retire a working connection.
			cancelled, cancel := context.WithCancel(bg)
			cancel()
			if _, err := pool.LoginTest(cancelled, home); err == nil {
				t.Error("cancelled LoginTest succeeded")
			}
			synctest.Wait()
			if _, _, opened := prov.counts(); opened != openedBefore {
				t.Errorf("cancelled LoginTest retired a connection (%d -> %d)", openedBefore, opened)
			}

			// A waiting LoginTest must not hang when Configure drops the plan to 0.
			waitDone := make(chan error, 1)
			go func() {
				_, err := pool.LoginTest(bg, home)
				waitDone <- err
			}()
			synctest.Wait()
			pool.Configure(home, 0, with(1, 1))
			if err := <-waitDone; err == nil {
				t.Error("LoginTest succeeded after plan dropped to 0")
			}

			g.letGo("busy-0", "busy-1")
			wantGood(t, busy...)
		})
	})

	t.Run("close interrupts blocked quit without leaking goroutines", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			var wg sync.WaitGroup
			inQuit := make(chan struct{})
			pool := New(nil)
			pool.dial = func(ctx context.Context, pr nntp.Provider) (net.Conn, error) {
				client, server := net.Pipe()
				wg.Go(func() {
					defer server.Close()
					in := bufio.NewReader(server)
					_, _ = server.Write([]byte("200 hi\r\n"))
					_, _ = in.ReadString('\n')
					_, _ = server.Write([]byte("381 go on\r\n"))
					_, _ = in.ReadString('\n')
					_, _ = server.Write([]byte("502 Too many connections\r\n"))
					// Read QUIT, then stay open so pool.quit blocks in io.Copy until Close() interrupts it.
					_, _ = in.ReadString('\n')
					close(inQuit)
					<-pool.ctx.Done()
				})
				return client, nil
			}
			pool.Configure(home, 1, settings.Default())
			askAll(pool, 1, "refused", nntp.STAT, nntp.Check, kaiju)
			<-inQuit
			synctest.Wait()
			start := time.Now()
			pool.Close()
			wg.Wait()
			if d := time.Since(start); d != 0 {
				t.Errorf("Close waited %v on a blocked quit", d)
			}
		})
	})
}

func TestLoginTestWithoutUsernameChecksReadAccess(t *testing.T) {
	t.Run("480 when login required", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			prov := &provider{
				t: t,
				reply: func(_ *session, a ask) string {
					if a.verb == "STAT" {
						return "480 Authentication required\r\n"
					}
					return "223 0 <" + a.id + ">\r\n"
				},
			}
			pool := prov.pool(t)
			anon := home
			anon.Username, anon.Password = "", ""
			code, err := pool.LoginTest(bg, anon)
			if err == nil || code != 480 {
				t.Fatalf("LoginTest without username = (%d, %v), want (480, error)", code, err)
			}
		})
	})

	t.Run("ok when server allows anonymous STAT", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			prov := &provider{
				t: t,
				reply: func(_ *session, a ask) string {
					if a.verb == "STAT" {
						return "430 No such article\r\n"
					}
					return "223 0 <" + a.id + ">\r\n"
				},
			}
			pool := prov.pool(t)
			anon := home
			anon.Username, anon.Password = "", ""
			code, err := pool.LoginTest(bg, anon)
			if err != nil || code != 200 {
				t.Fatalf("LoginTest anonymous = (%d, %v), want (200, nil)", code, err)
			}
		})
	})
}
