package upstream

import (
	"bufio"
	"log/slog"
	"net"
	"strings"
	"testing"
	"time"

	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/settings"
)

// benchProvider answers as fast as it can.
func benchProvider(b *testing.B, withTLS bool) nntp.Provider {
	body := "222 0 <p>\r\n" + strings.Repeat("..yenc line "+strings.Repeat("x", 116)+"\r\n", 5_600) + ".\r\n" // about 730 kB
	prov := &provider{t: b}
	return prov.listenWith(withTLS, func(nc net.Conn, _ string) {
		defer nc.Close()
		in, out := bufio.NewReader(nc), bufio.NewWriterSize(nc, 64*1024)
		_, _ = out.WriteString("200 hi\r\n")
		for out.Flush() == nil {
			line, err := in.ReadSlice('\n')
			if err != nil {
				return
			}
			switch {
			case line[0] == 'B':
				_, _ = out.WriteString(body)
			case line[0] == 'S':
				_, _ = out.WriteString("223 0 <p>\r\n")
			case line[0] == 'Q':
				return
			case strings.HasPrefix(string(line), "AUTHINFO USER"):
				_, _ = out.WriteString("381 go on\r\n")
			default:
				_, _ = out.WriteString("281 welcome\r\n")
			}
		}
	})
}

// benchmark keeps as many requests under way as fill a plan of 100. The provider runs in the same process, so the
// processor time is for both ends.
func benchmark(b *testing.B, verb nntp.Verb, under int, withTLS bool) {
	pool := New(slog.New(slog.DiscardHandler))
	defer pool.Close()
	pool.Configure(benchProvider(b, withTLS), 100, settings.Default())
	ask := func() *nntp.Pending {
		return pool.Submit(bg, nntp.Request{Verb: verb, MsgID: "p", Side: alt})
	}
	var asked []*nntp.Pending
	for range under {
		asked = append(asked, ask())
	}
	for _, p := range asked { // the logins are not what is measured
		b.SetBytes(int64(len(answerOf(p).Body)))
	}
	b.ReportAllocs()
	b.ResetTimer()
	start := time.Now()
	window := make(chan *nntp.Pending, under)
	go func() {
		defer close(window)
		for range b.N {
			window <- ask()
		}
	}()
	for p := range window {
		if a := answerOf(p); !a.Present() {
			b.Fatalf("%+v", a)
		}
	}
	b.ReportMetric(float64(b.N)/time.Since(start).Seconds(), "answers/s")
}

func BenchmarkBODY(b *testing.B)    { benchmark(b, nntp.BODY, 200, false) }
func BenchmarkBODYTLS(b *testing.B) { benchmark(b, nntp.BODY, 200, true) }
func BenchmarkSTAT(b *testing.B)    { benchmark(b, nntp.STAT, 1500, false) }
