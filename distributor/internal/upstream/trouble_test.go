package upstream

import (
	"context"
	"fmt"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/settings"
)

// --- connections that go silent ---

// silentOn answers nothing on the connections which says are silent, and all others after 100 ms.
func silentOn(which func(conn int) bool) func(*session, ask) string {
	return func(s *session, a ask) string {
		if which(s.conn) {
			<-s.gone
			return ""
		}
		time.Sleep(100 * time.Millisecond)
		return stock(a)
	}
}

func TestAPieceOnASilentConnectionIsAskedAgain(t *testing.T) {
	for silent, want := range map[int]time.Duration{1: 2100 * time.Millisecond, 2: 4100 * time.Millisecond} {
		synctest.Test(t, func(t *testing.T) {
			prov := &provider{t: t, reply: silentOn(func(conn int) bool { return conn <= silent })}
			pool := prov.start(t, 10, settings.Default())
			start := time.Now()
			p := askAll(pool, 1, "p", nntp.BODY, nntp.Playback, alt)[0]
			wantGood(t, p)
			if d := time.Since(start); d != want {
				t.Errorf("%d silent: answered after %v, want %v", silent, d, want)
			}
			if n := prov.timesAsked("p-0"); n != silent+1 {
				t.Errorf("%d silent: asked %d times", silent, n)
			}
			time.Sleep(10 * time.Second)
			if st := pool.Status(); st.Drops != silent || st.Busy != 0 {
				t.Errorf("%d silent: %+v, want them closed", silent, st)
			}
		})
	}
}

func TestAPieceWaitsOnThreeConnectionsAtMost(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t, reply: silentOn(func(int) bool { return true })}
		pool := prov.start(t, 10, settings.Default())
		askAll(pool, 1, "p", nntp.BODY, nntp.Playback, alt)
		time.Sleep(9 * time.Second)
		conns := map[int]bool{}
		for _, a := range prov.asked() {
			conns[a.conn] = true
		}
		if len(prov.asked()) != 3 || len(conns) != 3 {
			t.Errorf("asked %v, want it on 3 connections", prov.asked())
		}
	})
}

// After a pause every connection may be dead, and none says so. What a film asks first is there after one wait. What waits
// on connections that all have work, as after a break in the network, has to wait until those are given up.
func TestDeadConnectionsCostOneWait(t *testing.T) {
	for pieces, most := range map[int]time.Duration{1: 3 * time.Second, 2: 3 * time.Second, 4: 3 * time.Second, 40: silentLimit + time.Second} {
		synctest.Test(t, func(t *testing.T) {
			var died atomic.Bool
			prov := &provider{t: t, reply: silentOn(func(conn int) bool { return died.Load() && conn <= 10 })}
			pool := prov.start(t, 10, settings.Default())
			pool.dial = func(ctx context.Context, pr nntp.Provider) (net.Conn, error) {
				time.Sleep(time.Millisecond) // the provider sees a connection closed before it sees the next one
				return prov.dial(ctx, pr)
			}
			wantGood(t, askAll(pool, 10, "before", nntp.BODY, nntp.Playback, alt)...)
			time.Sleep(20 * time.Second)
			died.Store(true)
			start := time.Now()
			wantGood(t, askAll(pool, pieces, "after", nntp.BODY, nntp.Playback, alt)...)
			if d := time.Since(start); d > most {
				t.Errorf("%d pieces took %v, want %v at most", pieces, d, most)
			}
			if _, peak, _ := prov.counts(); peak > 10 {
				t.Errorf("%d connections on a plan of 10", peak)
			}
		})
	}
}

// Timers stand still while the machine sleeps, so only the clock on the wall tells that the connections are old.
func TestAfterTheMachineSleptNothingIsAskedOnOldConnections(t *testing.T) {
	for _, plan := range []int{1, 2, 10} {
		synctest.Test(t, func(t *testing.T) {
			var slept atomic.Bool
			prov := &provider{t: t, reply: silentOn(func(conn int) bool { return slept.Load() && conn <= plan })}
			pool := prov.start(t, plan, settings.Default())
			wantGood(t, askAll(pool, plan, "before", nntp.BODY, nntp.Playback, alt)...)
			pool.mu.Lock()
			for _, c := range pool.conns {
				c.lastWall.Add(-int64(time.Hour))
			}
			pool.mu.Unlock()
			slept.Store(true)
			start := time.Now()
			wantGood(t, askAll(pool, 1, "after", nntp.BODY, nntp.Playback, alt)...)
			if d := time.Since(start); d > time.Second {
				t.Errorf("plan %d: the first piece took %v", plan, d)
			}
		})
	}
}

// At the start nothing is known of the provider, and the very first connection may be the silent one.
func TestAStartWithASilentConnection(t *testing.T) {
	for plan, most := range map[int]time.Duration{2: silentLimit + time.Second, 10: 3 * time.Second} {
		synctest.Test(t, func(t *testing.T) {
			prov := &provider{t: t, reply: silentOn(func(conn int) bool { return conn == 1 })}
			pool := prov.pool(t)
			pool.Configure(home, plan, settings.Default())
			start := time.Now()
			wantGood(t, askAll(pool, 1, "first", nntp.BODY, nntp.Playback, alt)...)
			if d := time.Since(start); d > most {
				t.Errorf("plan %d: the first piece took %v", plan, d)
			}
			wantGood(t, askAll(pool, 5*plan, "film", nntp.BODY, nntp.Playback, alt)...)
			time.Sleep(silentLimit)
			if _, _, opened := prov.counts(); opened > plan+1 {
				t.Errorf("plan %d: %d logins", plan, opened)
			}
		})
	}
}

// A film's only piece waits on a silent connection while checks fill all others.
func TestChecksMakeWayForAnExtraAsk(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var silent atomic.Int64
		prov := &provider{t: t}
		prov.reply = func(s *session, a ask) string {
			if strings.HasPrefix(a.id, "film") {
				silent.CompareAndSwap(0, int64(s.conn))
			}
			if int64(s.conn) == silent.Load() {
				<-s.gone
				return ""
			}
			time.Sleep(20 * time.Millisecond)
			return stock(a)
		}
		pool := prov.start(t, 10, settings.Default())
		ctx, stop := context.WithCancel(bg)
		defer stop()
		askAlways(ctx, pool, 300, "check", nntp.STAT, nntp.Check, kaiju)
		time.Sleep(time.Second)
		start := time.Now()
		wantGood(t, askAll(pool, 1, "film", nntp.BODY, nntp.Playback, alt)...)
		if d := time.Since(start); d > 3*time.Second {
			t.Errorf("the film's piece took %v", d)
		}
	})
}

func TestExtraAsksAreFew(t *testing.T) {
	for _, plan := range []int{1, 4, 5, 10, 50} {
		synctest.Test(t, func(t *testing.T) {
			prov := &provider{t: t, reply: silentOn(func(int) bool { return true })}
			pool := prov.start(t, plan, settings.Default())
			pieces := max(1, plan/2)
			asked := askAll(pool, pieces, "p", nntp.BODY, nntp.Playback, alt)
			time.Sleep(silentLimit - time.Second)
			if extra := len(prov.asked()) - pieces; extra != plan/5 {
				t.Errorf("plan %d: %d extra asks at once, want %d", plan, extra, plan/5)
			}
			for _, p := range asked {
				if a := answerOf(p); a.Reason != "disconnect" && a.Reason != "timeout" {
					t.Errorf("plan %d: %+v", plan, a)
				}
			}
			for i := range pieces {
				if n := prov.timesAsked(fmt.Sprintf("p-%d", i)); n > 3 {
					t.Errorf("plan %d: piece %d was asked %d times", plan, i, n)
				}
			}
		})
	}
}

func TestASlowProviderKeepsItsConnections(t *testing.T) {
	for _, plan := range []int{2, 4, 10} {
		for _, d := range []time.Duration{3 * time.Second, 8 * time.Second, 10500 * time.Millisecond} {
			synctest.Test(t, func(t *testing.T) {
				prov := &provider{t: t, reply: slow(d)}
				pool := prov.start(t, plan, settings.Default())
				for round := range 3 {
					start := time.Now()
					wantGood(t, askAll(pool, plan, fmt.Sprint("p", round), nntp.BODY, nntp.Playback, alt)...)
					if round == 0 && time.Since(start) != d {
						t.Errorf("plan %d: pieces of %v took %v", plan, d, time.Since(start))
					}
				}
				if _, _, opened := prov.counts(); opened != plan || pool.Status().Drops != 0 {
					t.Errorf("plan %d, pieces of %v: %d logins, %+v", plan, d, opened, pool.Status())
				}
			})
		}
	}
}

func TestNothingIsAskedBehindASilentConnection(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var silent atomic.Bool
		prov := &provider{t: t, reply: func(s *session, a ask) string {
			if silent.Load() && s.conn <= 2 {
				<-s.gone
				return ""
			}
			time.Sleep(40 * time.Millisecond)
			return stock(a)
		}}
		pool := prov.start(t, 4, settings.Default())
		wantGood(t, askAll(pool, 40, "before", nntp.STAT, nntp.Check, kaiju)...)
		silent.Store(true)
		askAll(pool, 4, "lone", nntp.STAT, nntp.Check, kaiju) // one on each, so the silent have the shortest pipelines
		time.Sleep(600 * time.Millisecond)                    // retry_late_sec is 0.5 s
		before := len(prov.asked())
		wantGood(t, askAll(pool, 16, "check", nntp.STAT, nntp.Check, kaiju)...)
		for _, a := range prov.asked()[before:] {
			if a.conn <= 2 {
				t.Errorf("%s was asked behind a silent connection", a.id)
			}
		}
	})
}

// The first piece asked may be one the provider takes long over: that must not hold up every other.
func TestASilentFirstLoginDoesNotKeepTheOthersWaiting(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t, reply: silentOn(func(conn int) bool { return conn == 1 })}
		pool := prov.pool(t)
		set := settings.Default()
		set.SilentProvider = 8
		pool.Configure(home, 10, set)
		askAll(pool, 1, "first", nntp.BODY, nntp.Playback, alt)
		time.Sleep(provingLimit)
		askAll(pool, 20, "p", nntp.BODY, nntp.Playback, alt)
		time.Sleep(150 * time.Millisecond)
		if _, _, opened := prov.counts(); opened != 10 {
			t.Errorf("%d connections opened, want the whole plan", opened)
		}
	})
}

// --- connections that refuse to serve ---

func TestALoginThatLeadsNowhereIsTriedAgainWithPauses(t *testing.T) {
	for name, want := range map[string]string{
		"":                                "the login worked, but the provider answers nothing after it",
		"400 Too many connections\r\n":    "too many connections are open on this account",
		"480 Authentication required\r\n": "the provider requires a login",
		"502 no\r\n":                      "the provider refuses this account: the login is wrong, or the account is closed or used up",
	} {
		t.Run(strings.TrimSpace(name), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var refuses atomic.Bool
				refuses.Store(true)
				prov := &provider{t: t, reply: func(_ *session, a ask) string {
					if refuses.Load() {
						return name
					}
					time.Sleep(100 * time.Millisecond)
					return stock(a)
				}}
				pool := prov.pool(t)
				pool.Configure(home, 50, settings.Default())
				ctx, stop := context.WithCancel(bg)
				defer stop()
				askAlways(ctx, pool, 40, "film", nntp.BODY, nntp.Playback, alt)
				time.Sleep(time.Minute)
				if _, _, opened := prov.counts(); opened > 10 {
					t.Errorf("%d logins in a minute", opened)
				}
				if got := pool.Status().LoginError; got != want {
					t.Errorf("login error %q, want %q", got, want)
				}
				refuses.Store(false)
				time.Sleep(lastPause + time.Second)
				if st := pool.Status(); st.LoginError != "" {
					t.Errorf("after a good answer: %+v", st)
				}
			})
		})
	}
}

func TestOneLoginIsTriedUntilOneWorks(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var wrong atomic.Bool
		prov := &provider{t: t, password: func(int) string {
			time.Sleep(100 * time.Millisecond)
			if wrong.Load() {
				return "481 no\r\n"
			}
			return "281 welcome\r\n"
		}, reply: slow(100 * time.Millisecond)}
		pool := prov.pool(t)
		logins := func(when string, after time.Duration, want int) {
			t.Helper()
			_, _, before := prov.counts()
			time.Sleep(after)
			synctest.Wait()
			if _, _, opened := prov.counts(); opened-before != want {
				t.Errorf("%s: %d logins in %v, want %d", when, opened-before, after, want)
			}
		}
		ctx, stop := context.WithCancel(bg)
		defer stop()
		pool.Configure(home, 50, settings.Default())
		askAlways(ctx, pool, 300, "check", nntp.STAT, nntp.Check, kaiju)
		synctest.Wait()
		logins("at the start", 199*time.Millisecond, 0) // the one begun by asking
		logins("once it was answered", 2*time.Millisecond, 49)

		wrong.Store(true)
		other := home
		other.Host = "news2.example"
		pool.Configure(other, 50, settings.Default())
		logins("a wrong password", 10*time.Second, 6)
	})
}

func TestAnAnswerOverTheOldLoginDoesNotVouchForTheNewOne(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prov := &provider{t: t, reply: slow(100 * time.Millisecond)}
		prov.password = func(conn int) string {
			if conn > 1 {
				return "481 no\r\n"
			}
			return "281 welcome\r\n"
		}
		pool := prov.pool(t)
		pool.Configure(home, 20, settings.Default())
		old := askAll(pool, 1, "old", nntp.BODY, nntp.Playback, alt)
		synctest.Wait()
		other := home
		other.Host = "news2.example"
		pool.Configure(other, 20, settings.Default())
		askAll(pool, 200, "new", nntp.STAT, nntp.Check, kaiju)
		wantGood(t, old...)
		time.Sleep(time.Second)
		if _, _, opened := prov.counts(); opened > 5 {
			t.Errorf("%d logins in a second with a wrong password", opened-1)
		}
	})
}

func TestAConnectionThatServesNothingMoreIsReplaced(t *testing.T) {
	for _, code := range []int{400, 480, 481, 482, 502} {
		synctest.Test(t, func(t *testing.T) {
			refuses := func(s *session) bool { return s.conn == 1 }
			badAsked := make(chan struct{})
			var sawBad sync.Once
			prov := &provider{t: t}
			prov.reply = func(s *session, a ask) string {
				if !strings.HasPrefix(a.id, "hello") {
					if refuses(s) {
						sawBad.Do(func() { close(badAsked) })
						return fmt.Sprintf("%d no\r\n", code)
					}
					// Hold good connections back until the refusing connection gets at least one piece.
					select {
					case <-badAsked:
					case <-s.gone:
						return ""
					}
				}
				return stock(a)
			}
			pool := prov.start(t, 3, settings.Default())
			wantGood(t, askAll(pool, 3, "hello", nntp.BODY, nntp.Playback, alt)...)
			before := len(prov.asked())
			wantGood(t, askAll(pool, 30, "film", nntp.BODY, nntp.Playback, alt)...)
			onBad := 0
			for _, a := range prov.asked()[before:] {
				if a.conn == 1 {
					onBad++
				}
			}
			if onBad == 0 || onBad > settings.Default().PieceInflight {
				t.Errorf("%d: %d pieces went to the connection that refuses, want what it had in its pipeline at first", code, onBad)
			}

			// When every connection says so, the answer is that code after 3 tries, and no piece counts as missing.
			refuses = func(*session) bool { return true }
			a := answerOf(askAll(pool, 1, "nowhere", nntp.BODY, nntp.Playback, alt)[0])
			if a.Code != code || a.Missing() || prov.timesAsked("nowhere-0") != 3 {
				t.Errorf("%+v after %d tries, want %d after 3", a, prov.timesAsked("nowhere-0"), code)
			}
		})
	}
}

func TestAnAnswerToAnotherPieceIsNotTaken(t *testing.T) {
	for _, verb := range []nntp.Verb{nntp.STAT, nntp.BODY} {
		synctest.Test(t, func(t *testing.T) {
			prov := &provider{t: t, reply: func(s *session, a ask) string {
				if s.conn == 1 && a.id == "p-1" {
					a.id = "p-0" // out of step from here on
				}
				return stock(a)
			}}
			pool := prov.start(t, 1, settings.Default())
			asked := askAll(pool, 4, "p", verb, nntp.Prepare, alt)
			wantGood(t, asked...)
			if _, _, opened := prov.counts(); opened != 2 || asked[1].Conn() == 1 {
				t.Errorf("%s: %d connections opened, p-1 answered on %d", verb, opened, asked[1].Conn())
			}
		})
	}
}

// --- a film and what prepares beside it ---

func TestPreparingGoesOnBesideAFilm(t *testing.T) {
	for _, plan := range []int{4, 10, 50} {
		synctest.Test(t, func(t *testing.T) {
			prov := &provider{t: t, reply: slow(100 * time.Millisecond)}
			pool := prov.start(t, plan, settings.Default())
			ctx, stop := context.WithCancel(bg)
			defer stop()
			askAlways(ctx, pool, 6*plan, "film", nntp.BODY, nntp.Playback, alt)
			askAlways(ctx, pool, 100, "check", nntp.STAT, nntp.Check, kaiju)
			time.Sleep(time.Second)
			for round := range 5 { // one piece after the other, as a second film is opened
				start := time.Now()
				wantGood(t, askAll(pool, 1, fmt.Sprint("second", round), nntp.BODY, nntp.Prepare, alt)...)
				if d := time.Since(start); d > time.Second {
					t.Errorf("plan %d: a piece to prepare waited %v", plan, d)
				}
			}
			askAlways(ctx, pool, 40, "second", nntp.BODY, nntp.Prepare, alt)
			time.Sleep(2 * time.Second)
			synctest.Wait()
			if film, second := len(prov.pipelines("film")), len(prov.pipelines("second")); second != 1 || film < plan-2 {
				t.Errorf("plan %d: %d connections for the film and %d to prepare, want %d and 1", plan, film, second, plan-2)
			}
		})
	}
}
