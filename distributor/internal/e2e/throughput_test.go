//go:build e2e

package e2e

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"kaiju/distributor/internal/fakeprovider"
)

// processorSeconds is the processor time the program has used, all its threads together.
func (p *program) processorSeconds() float64 {
	p.t.Helper()
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", p.cmd.Process.Pid))
	if err != nil {
		p.t.Skipf("no processor time on this system: %v", err)
	}
	// The fields after the program's name in brackets: utime and stime are the 14th and 15th of all, in 1/100 s.
	fields := strings.Fields(string(raw[bytes.LastIndexByte(raw, ')')+1:]))
	user, err1 := strconv.ParseFloat(fields[11], 64)
	system, err2 := strconv.ParseFloat(fields[12], 64)
	if err1 != nil || err2 != nil {
		p.t.Fatalf("processor time: %v, %v", err1, err2)
	}
	return (user + system) / 100
}

// TestThroughput prints how fast a playing film goes through the program at 100 connections with TLS, and what that
// costs. The provider and the reader run on the same machine and take their part of it.
func TestThroughput(t *testing.T) {
	ctx := deadline(t)
	const (
		plan  = 100
		size  = 700 * 1024
		total = 4 << 30
	)
	// More pieces than the whole run ever asks, so no piece is asked twice while its earlier ask is still on the way and
	// served from that one answer. Their bytes repeat, to save memory.
	f := newFilm("fast", 8000, size)
	articles := make([][]byte, 50)
	for i := range articles {
		articles[i] = f.article(i)
	}
	srv := startProvider(t, fakeprovider.Options{TLS: true, MaxConnections: plan})
	for i, id := range f.ids {
		srv.AddArticle(id, articles[i%len(articles)])
	}
	p := startProgram(t, ctx)
	set := patient()
	set.SilentProvider = 30 // far more is asked at once than a slow machine answers in 2 s
	p.configure(srv.Provider(), plan, set)
	p.opensGate(copyOf(f))
	p.playing(f.name, true)

	const inflight = 10
	var next, got atomic.Int64
	sent := srv.Stats().BytesSent
	cpu, start := p.processorSeconds(), time.Now()
	var wg sync.WaitGroup
	for range p.altmountConns {
		wg.Go(func() {
			c, err := dialLogin(ctx, p.altmount, altmountLogin)
			if err != nil {
				t.Error(err)
				return
			}
			defer c.raw.Close()
			buf := make([]byte, 2*size)
			var waiting []int
			for {
				for len(waiting) < inflight && got.Load() < total {
					i := int(next.Add(1)-1) % len(f.ids)
					if _, err := fmt.Fprintf(c.raw, "BODY <%s>\r\n", f.ids[i]); err != nil {
						t.Error(err)
						return
					}
					waiting = append(waiting, i)
				}
				if len(waiting) == 0 {
					return
				}
				want := articles[waiting[0]%len(articles)]
				waiting = waiting[1:]
				if code, err := c.status(); err != nil || code != 222 {
					t.Errorf("answered %d (%v)", code, err)
					return
				}
				if _, err := io.ReadFull(c.r, buf[:len(want)]); err != nil || !bytes.Equal(buf[:len(want)], want) {
					t.Errorf("a piece came out wrong (%v)", err)
					return
				}
				got.Add(int64(len(want)))
			}
		})
	}
	wg.Wait()
	took, cpu := time.Since(start), p.processorSeconds()-cpu
	st := srv.Stats()
	if st.PeakConnections > plan || st.RefusedConnections != 0 {
		t.Errorf("%d connections at once, %d refused, at a plan of %d", st.PeakConnections, st.RefusedConnections, plan)
	}
	if n := st.BytesSent - sent; n < got.Load() {
		t.Errorf("the provider sent %d bytes of the %d read", n, got.Load())
	}
	gb := float64(got.Load()) / 1e9
	t.Logf("%.0f MB/s over %d connections; %.2f processor seconds a GB", gb*1000/took.Seconds(), st.PeakConnections, cpu/gb)
}
