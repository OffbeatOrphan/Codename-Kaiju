package fakeprovider

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// pipeListener is an in-memory net.Listener backed by net.Pipe so timing tests
// run inside testing/synctest with deterministic fake time.
type pipeListener struct {
	ch     chan net.Conn
	closed chan struct{}
	once   sync.Once
}

func newPipeListener() *pipeListener {
	return &pipeListener{ch: make(chan net.Conn), closed: make(chan struct{})}
}

func (p *pipeListener) Dial() (net.Conn, error) {
	c1, c2 := net.Pipe()
	select {
	case p.ch <- c2:
		return c1, nil
	case <-p.closed:
		_ = c1.Close()
		_ = c2.Close()
		return nil, net.ErrClosed
	}
}

func (p *pipeListener) Accept() (net.Conn, error) {
	select {
	case c := <-p.ch:
		return c, nil
	case <-p.closed:
		return nil, net.ErrClosed
	}
}

func (p *pipeListener) Close() error {
	p.once.Do(func() { close(p.closed) })
	return nil
}

func (p *pipeListener) Addr() net.Addr { return pipeAddr{} }

type pipeAddr struct{}

func (pipeAddr) Network() string { return "pipe" }
func (pipeAddr) String() string  { return "pipe:0" }

func readLine(t *testing.T, br *bufio.Reader) string {
	t.Helper()
	line, err := br.ReadString('\n')
	if err != nil {
		t.Fatalf("read line: %v", err)
	}
	return strings.TrimRight(line, "\r\n")
}

func readDotBlock(t *testing.T, br *bufio.Reader) []byte {
	t.Helper()
	var buf bytes.Buffer
	for {
		line, err := br.ReadBytes('\n')
		if err != nil {
			t.Fatalf("read dot block: %v", err)
		}
		buf.Write(line)
		if bytes.Equal(line, []byte(".\r\n")) {
			return buf.Bytes()
		}
	}
}

func dialAndAuth(t *testing.T, dial func() (net.Conn, error), user, pass string) (net.Conn, *bufio.Reader) {
	t.Helper()
	c, err := dial()
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	br := bufio.NewReader(c)
	if g := readLine(t, br); !strings.HasPrefix(g, "200 ") {
		t.Fatalf("greeting: got %q", g)
	}
	if user != "" {
		if _, err := fmt.Fprintf(c, "AUTHINFO USER %s\r\nAUTHINFO PASS %s\r\n", user, pass); err != nil {
			t.Fatalf("write auth: %v", err)
		}
		if r := readLine(t, br); !strings.HasPrefix(r, "381 ") {
			t.Fatalf("auth user: got %q", r)
		}
		if r := readLine(t, br); !strings.HasPrefix(r, "281 ") {
			t.Fatalf("auth pass: got %q", r)
		}
	}
	return c, br
}

func TestYEncRoundTripAndDotStuffing(t *testing.T) {
	// Include every byte 0..255 plus a long run of 0x04 (which encodes to '.' in yEnc
	// and therefore lands at column 0 of lines, exercising NNTP dot-stuffing).
	data := make([]byte, 0, 1024)
	for i := range 256 {
		data = append(data, byte(i))
	}
	for range 300 {
		data = append(data, 0x04) // 0x04 + 42 == 0x2e == '.'
	}
	for range 128 {
		data = append(data, 0x00, 0x0A, 0x0D, byte((0x3D-42)&0xff), byte((0x09-42)&0xff), byte((0x20-42)&0xff))
	}

	body := YEnc(data, "sample film.mkv", 2, 1000, 5000)
	if !bytes.HasSuffix(body, []byte("\r\n.\r\n")) {
		t.Fatalf("expected dot-terminated body")
	}
	// Verify leading dot was actually dot-stuffed on at least one data line.
	if !bytes.Contains(body, []byte("\r\n..")) {
		t.Fatalf("expected dot-stuffed line in body")
	}

	got, meta, err := DecodeYEnc(body)
	if err != nil {
		t.Fatalf("DecodeYEnc: %v", err)
	}
	if !bytes.Equal(got, data) {
		t.Fatalf("decoded bytes differ: got %d bytes, want %d", len(got), len(data))
	}
	if meta.Name != "sample film.mkv" || meta.Part != 2 || meta.Size != 5000 {
		t.Fatalf("meta mismatch: %+v", meta)
	}
	if meta.Begin != 1001 || meta.End != 1000+int64(len(data)) {
		t.Fatalf("ypart range mismatch: %+v", meta)
	}
	if !meta.HasCRC {
		t.Fatal("expected CRC32 in trailer")
	}

	// Single-part yEnc without part number.
	single := YEnc([]byte("hello"), "one.bin", 0, 0, 5)
	gotSingle, metaSingle, err := DecodeYEnc(single)
	if err != nil {
		t.Fatalf("DecodeYEnc single: %v", err)
	}
	if string(gotSingle) != "hello" || metaSingle.Name != "one.bin" || !metaSingle.HasCRC {
		t.Fatalf("single mismatch: %q %+v", gotSingle, metaSingle)
	}

	// Corrupting a byte must fail CRC verification.
	corrupt := bytes.Replace(single, []byte("hello"), []byte("jello"), 1)
	if bytes.Equal(corrupt, single) {
		// Find a data byte inside the encoded body and flip it.
		idx := bytes.Index(single, []byte("\r\n")) + 2
		corrupt = append([]byte(nil), single...)
		corrupt[idx] ^= 0x01
	}
	if _, _, err := DecodeYEnc(corrupt); err == nil {
		t.Fatal("expected CRC error on corrupted yEnc body")
	}
}

func TestTCPPipeliningCommandsAuthAndLimits(t *testing.T) {
	srv := Start(t, Options{
		Username:       "alice",
		Password:       "secret",
		MaxConnections: 2,
	})

	payload := bytes.Repeat([]byte("abcdefgh"), 1024)
	srv.AddArticle("p1@test", YEnc(payload, "movie.mkv", 1, 0, int64(len(payload))))

	// Unauthenticated connection: article asks get 480; bad password gets 481.
	c1, err := net.Dial("tcp", srv.Addr())
	if err != nil {
		t.Fatalf("dial c1: %v", err)
	}
	br1 := bufio.NewReader(c1)
	if g := readLine(t, br1); !strings.HasPrefix(g, "200 ") {
		t.Fatalf("greeting: %q", g)
	}
	_, _ = io.WriteString(c1, "STAT <p1@test>\r\nAUTHINFO USER alice\r\nAUTHINFO PASS wrong\r\nAUTHINFO USER alice\r\nAUTHINFO PASS secret\r\nCAPABILITIES\r\nMODE READER\r\nDATE\r\nGROUP alt.test\r\nSTAT <p1@test>\r\nHEAD <p1@test>\r\nBODY <p1@test>\r\nARTICLE <p1@test>\r\nSTAT <nope@test>\r\nBOGUS\r\n")

	expectPrefix := func(br *bufio.Reader, want string) {
		t.Helper()
		if got := readLine(t, br); !strings.HasPrefix(got, want) {
			t.Fatalf("got %q, want prefix %q", got, want)
		}
	}
	expectPrefix(br1, "480 ")
	expectPrefix(br1, "381 ")
	expectPrefix(br1, "481 ")
	expectPrefix(br1, "381 ")
	expectPrefix(br1, "281 ")
	expectPrefix(br1, "101 ")
	_ = readDotBlock(t, br1)
	expectPrefix(br1, "200 ")
	expectPrefix(br1, "111 ")
	expectPrefix(br1, "211 ")
	expectPrefix(br1, "223 ")
	expectPrefix(br1, "221 ")
	_ = readDotBlock(t, br1)
	expectPrefix(br1, "222 ")
	bodyBlock := readDotBlock(t, br1)
	decoded, _, err := DecodeYEnc(bodyBlock)
	if err != nil || !bytes.Equal(decoded, payload) {
		t.Fatalf("BODY decode failed: err=%v len=%d", err, len(decoded))
	}
	expectPrefix(br1, "220 ")
	artBlock := readDotBlock(t, br1)
	if !bytes.Contains(artBlock, []byte("Message-ID: <p1@test>\r\n")) {
		t.Fatalf("ARTICLE missing header")
	}
	expectPrefix(br1, "430 ")
	expectPrefix(br1, "500 ")

	// Open second connection (within limit 2) and third connection (must be refused with 502).
	c2, br2 := dialAndAuth(t, func() (net.Conn, error) { return net.Dial("tcp", srv.Addr()) }, "alice", "secret")
	c3, err := net.Dial("tcp", srv.Addr())
	if err != nil {
		t.Fatalf("dial c3: %v", err)
	}
	br3 := bufio.NewReader(c3)
	if r := readLine(t, br3); !strings.HasPrefix(r, "502 ") {
		t.Fatalf("3rd conn: got %q, want 502", r)
	}
	_ = c3.Close()

	// Wait for refused connection to finish closing.
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	live := func(n int) func(Stats) bool { return func(s Stats) bool { return s.LiveConnections == n } }
	if err := srv.Wait(ctx, live(2)); err != nil {
		t.Fatalf("Wait for 2 live: %v", err)
	}

	// Dynamic SetLogin and SetMaxConnections.
	srv.SetLogin("bob", "newpass")
	srv.SetMaxConnections(3)
	c4, _ := dialAndAuth(t, func() (net.Conn, error) { return net.Dial("tcp", srv.Addr()) }, "bob", "newpass")

	_, _ = io.WriteString(c1, "QUIT\r\n")
	expectPrefix(br1, "205 ")
	_, _ = io.WriteString(c2, "QUIT\r\n")
	expectPrefix(br2, "205 ")
	_ = c1.Close()
	_ = c2.Close()
	_ = c4.Close()

	if err := srv.Wait(ctx, live(0)); err != nil {
		t.Fatalf("Wait for 0 live: %v", err)
	}

	st := srv.Stats()
	if st.LiveConnections != 0 || st.PeakConnections != 3 || st.RefusedConnections != 1 {
		t.Fatalf("unexpected connection stats: %+v", st)
	}
	if st.Count("STAT", "p1@test") != 2 || st.Count("BODY", "p1@test") != 1 || st.Count("STAT", "nope@test") != 1 {
		t.Fatalf("unexpected per-msgid counts: %+v", st.ByMsgID)
	}
	if st.ByVerb["STAT"] != 3 || st.ByVerb["BODY"] != 1 || st.ByVerb["HEAD"] != 1 || st.ByVerb["ARTICLE"] != 1 {
		t.Fatalf("unexpected by-verb counts: %+v", st.ByVerb)
	}
	if len(st.Asks) != 6 {
		t.Fatalf("expected 6 asks, got %d", len(st.Asks))
	}
	for _, a := range st.Asks {
		if a.Conn == 0 || a.Time.IsZero() || a.Code == 0 || a.DoneAt.IsZero() {
			t.Fatalf("incomplete ask record: %+v", a)
		}
	}

	srv.ResetStats()
	if st2 := srv.Stats(); st2.TotalConnections != 0 || len(st2.Asks) != 0 || st2.PeakConnections != 0 {
		t.Fatalf("ResetStats did not clear: %+v", st2)
	}
}

func TestTLSOnTheFly(t *testing.T) {
	srv := Start(t, Options{TLS: true, Username: "u", Password: "p"})

	data := []byte("tls article bytes")
	srv.AddArticle("tls1@test", YEnc(data, "tls.bin", 1, 0, int64(len(data))))

	// Verified TLS using server's generated certificate pool.
	c, br := dialAndAuth(t, func() (net.Conn, error) {
		return tls.Dial("tcp", srv.Addr(), srv.ClientTLSConfig())
	}, "u", "p")
	defer c.Close()

	_, _ = io.WriteString(c, "BODY <tls1@test>\r\nQUIT\r\n")
	if r := readLine(t, br); !strings.HasPrefix(r, "222 ") {
		t.Fatalf("BODY status: %q", r)
	}
	got, _, err := DecodeYEnc(readDotBlock(t, br))
	if err != nil || !bytes.Equal(got, data) {
		t.Fatalf("TLS decode: err=%v got=%q", err, got)
	}
	if r := readLine(t, br); !strings.HasPrefix(r, "205 ") {
		t.Fatalf("QUIT: %q", r)
	}

	// Provider() helper reports TLS enabled and matching address/credentials.
	pr := srv.Provider()
	if !pr.TLS || net.JoinHostPort(pr.Host, strconv.Itoa(pr.Port)) != srv.Addr() || pr.Username != "u" || pr.Password != "p" {
		t.Fatalf("Provider() mismatch: %#v", []any{pr.TLS, pr.Host, pr.Port, pr.Username, pr.Password})
	}

	// A plain client is not served.
	plain, err := net.Dial("tcp", srv.Addr())
	if err != nil {
		t.Fatal(err)
	}
	defer plain.Close()
	_ = plain.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.WriteString(plain, "AUTHINFO USER u\r\n"); err != nil {
		t.Fatal(err)
	}
	if line, err := bufio.NewReader(plain).ReadString('\n'); err == nil && strings.HasPrefix(line, "200 ") {
		t.Fatalf("plain TCP got a greeting from the TLS provider: %q", line)
	}
}

func TestFaultsPerMsgIDCountedAndAlways(t *testing.T) {
	srv := Start(t, Options{})

	data := bytes.Repeat([]byte("0123456789"), 200)
	for _, id := range []string{"f430", "fbody430", "f502", "fclose0", "fmid"} {
		srv.AddArticle(id, YEnc(data, id+".bin", 1, 0, int64(len(data))))
	}

	srv.SetFault("f430", Fault{Code: 430, Times: 1})
	srv.SetFault("fbody430", Fault{BodyMissing: true, Times: 1})
	srv.SetFault("f502", Fault{Code: 502, Times: 2})
	srv.SetFault("fclose0", Fault{CloseBeforeAnswer: true, Times: 1})
	srv.SetFault("fmid", Fault{CloseMidBody: 64, Times: 1})

	dial := func() (net.Conn, error) { return net.Dial("tcp", srv.Addr()) }
	c, br := dialAndAuth(t, dial, "", "")

	// 430 once, then 223.
	_, _ = io.WriteString(c, "STAT <f430>\r\nSTAT <f430>\r\n")
	if r := readLine(t, br); !strings.HasPrefix(r, "430 ") {
		t.Fatalf("f430 #1: %q", r)
	}
	if r := readLine(t, br); !strings.HasPrefix(r, "223 ") {
		t.Fatalf("f430 #2: %q", r)
	}

	// BodyMissing: STAT says 223 and does NOT consume the Times=1 fault; first BODY gets 430; second BODY succeeds.
	_, _ = io.WriteString(c, "STAT <fbody430>\r\nBODY <fbody430>\r\nBODY <fbody430>\r\n")
	if r := readLine(t, br); !strings.HasPrefix(r, "223 ") {
		t.Fatalf("fbody430 STAT: %q", r)
	}
	if r := readLine(t, br); !strings.HasPrefix(r, "430 ") {
		t.Fatalf("fbody430 BODY #1: %q", r)
	}
	if r := readLine(t, br); !strings.HasPrefix(r, "222 ") {
		t.Fatalf("fbody430 BODY #2: %q", r)
	}
	if got, _, err := DecodeYEnc(readDotBlock(t, br)); err != nil || !bytes.Equal(got, data) {
		t.Fatalf("fbody430 BODY #2 decode: %v", err)
	}

	// 502 twice, then 223.
	_, _ = io.WriteString(c, "STAT <f502>\r\nSTAT <f502>\r\nSTAT <f502>\r\n")
	if r := readLine(t, br); !strings.HasPrefix(r, "502 ") {
		t.Fatalf("f502 #1: %q", r)
	}
	if r := readLine(t, br); !strings.HasPrefix(r, "502 ") {
		t.Fatalf("f502 #2: %q", r)
	}
	if r := readLine(t, br); !strings.HasPrefix(r, "223 ") {
		t.Fatalf("f502 #3: %q", r)
	}

	// CloseBeforeAnswer drops the connection without sending any bytes.
	_, _ = io.WriteString(c, "STAT <fclose0>\r\n")
	if line, err := br.ReadString('\n'); err == nil {
		t.Fatalf("expected EOF on fclose0, got %q", line)
	}
	_ = c.Close()

	// Next connection sees fclose0 succeed (Times=1 exhausted).
	c, br = dialAndAuth(t, dial, "", "")
	_, _ = io.WriteString(c, "STAT <fclose0>\r\n")
	if r := readLine(t, br); !strings.HasPrefix(r, "223 ") {
		t.Fatalf("fclose0 retry: %q", r)
	}

	// CloseMidBody sends status line + 64 bytes, then EOF before terminator.
	_, _ = io.WriteString(c, "BODY <fmid>\r\n")
	if r := readLine(t, br); !strings.HasPrefix(r, "222 ") {
		t.Fatalf("fmid status: %q", r)
	}
	partial, err := io.ReadAll(br)
	if err != nil {
		t.Fatalf("read partial: %v", err)
	}
	if len(partial) != 64 || bytes.HasSuffix(partial, []byte(".\r\n")) {
		t.Fatalf("unexpected mid-body partial: len=%d", len(partial))
	}
	_ = c.Close()

	// Retry on fresh connection gets the full body.
	c, br = dialAndAuth(t, dial, "", "")
	defer c.Close()
	_, _ = io.WriteString(c, "BODY <fmid>\r\n")
	if r := readLine(t, br); !strings.HasPrefix(r, "222 ") {
		t.Fatalf("fmid retry status: %q", r)
	}
	if got, _, err := DecodeYEnc(readDotBlock(t, br)); err != nil || !bytes.Equal(got, data) {
		t.Fatalf("fmid retry decode: %v", err)
	}

	// CloseMidBody < 0 sends status + half the body, then EOF.
	srv.SetFault("fmid", Fault{CloseMidBody: -1, Times: 1})
	_, _ = io.WriteString(c, "BODY <fmid>\r\n")
	if r := readLine(t, br); !strings.HasPrefix(r, "222 ") {
		t.Fatalf("fmid half status: %q", r)
	}
	half, err := io.ReadAll(br)
	if err != nil {
		t.Fatalf("read half: %v", err)
	}
	if len(half) < 500 || bytes.HasSuffix(half, []byte(".\r\n")) {
		t.Fatalf("unexpected half-body partial: len=%d", len(half))
	}
	_ = c.Close()

	// ClearFaults + RemoveArticle.
	c, br = dialAndAuth(t, dial, "", "")
	defer c.Close()
	srv.SetFault("f430", Fault{Code: 430})
	for i := range 2 {
		_, _ = io.WriteString(c, "STAT <f430>\r\n")
		if r := readLine(t, br); !strings.HasPrefix(r, "430 ") {
			t.Fatalf("always 430 try %d: %q", i, r)
		}
	}
	srv.ClearFaults()
	_, _ = io.WriteString(c, "STAT <f430>\r\n")
	if r := readLine(t, br); !strings.HasPrefix(r, "223 ") {
		t.Fatalf("after ClearFaults: %q", r)
	}
	srv.RemoveArticle("f430")
	_, _ = io.WriteString(c, "STAT <f430>\r\n")
	if r := readLine(t, br); !strings.HasPrefix(r, "430 ") {
		t.Fatalf("after RemoveArticle: %q", r)
	}
}

func TestFaultTimingSilenceSplitAndRateLimits(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		pl := newPipeListener()
		srv, err := Serve(pl, Options{
			AnswerDelay: 100 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("Serve: %v", err)
		}
		defer srv.Close()

		data := bytes.Repeat([]byte("Z"), 8000)
		srv.AddArticle("norm", YEnc(data, "a.bin", 1, 0, int64(len(data))))
		srv.AddArticle("late", YEnc(data, "b.bin", 1, 0, int64(len(data))))
		srv.AddArticle("sil", YEnc(data, "c.bin", 1, 0, int64(len(data))))
		srv.AddArticle("split", YEnc(data, "e.bin", 1, 0, int64(len(data))))
		srv.AddArticle("split_sep", YEnc(data, "f.bin", 1, 0, int64(len(data))))

		srv.SetFault("late", Fault{Delay: 2 * time.Second, Times: 1})
		srv.SetFault("sil", Fault{Silent: true})
		srv.SetFault("split", Fault{
			Times: 1,
			Split: &SplitChunk{At: 500, FirstDelay: 2 * time.Second, RestDelay: 500 * time.Millisecond},
		})
		srv.SetFault("split_sep", Fault{
			Times: 1,
			Split: &SplitChunk{At: 300, FirstDelay: 1 * time.Second, RestDelay: 200 * time.Millisecond, StatusSeparate: true},
		})

		c, br := dialAndAuth(t, pl.Dial, "", "")

		// Default AnswerDelay (100ms).
		t0 := time.Now()
		_, _ = io.WriteString(c, "STAT <norm>\r\n")
		if r := readLine(t, br); !strings.HasPrefix(r, "223 ") {
			t.Fatalf("norm: %q", r)
		}
		if d := time.Since(t0); d != 100*time.Millisecond {
			t.Fatalf("AnswerDelay: got %v, want 100ms", d)
		}

		// Per-article Delay (2s once, then 100ms).
		t0 = time.Now()
		_, _ = io.WriteString(c, "STAT <late>\r\n")
		if r := readLine(t, br); !strings.HasPrefix(r, "223 ") {
			t.Fatalf("late #1: %q", r)
		}
		if d := time.Since(t0); d != 2*time.Second {
			t.Fatalf("late delay: got %v, want 2s", d)
		}
		t0 = time.Now()
		_, _ = io.WriteString(c, "STAT <late>\r\n")
		if r := readLine(t, br); !strings.HasPrefix(r, "223 ") {
			t.Fatalf("late #2: %q", r)
		}
		if d := time.Since(t0); d != 100*time.Millisecond {
			t.Fatalf("late #2 delay: got %v, want 100ms", d)
		}

		// Commands sent together take that time together, not one after another.
		t0 = time.Now()
		_, _ = io.WriteString(c, "STAT <norm>\r\nSTAT <nope>\r\nSTAT <norm>\r\n")
		for _, want := range []string{"223 ", "430 ", "223 "} {
			if r := readLine(t, br); !strings.HasPrefix(r, want) {
				t.Fatalf("pipelined: got %q, want %q", r, want)
			}
		}
		if d := time.Since(t0); d != 100*time.Millisecond {
			t.Fatalf("three pipelined asks took %v, want 100ms", d)
		}

		// SplitChunk: status + 500 bytes at 2s, rest 500ms later.
		t0 = time.Now()
		_, _ = io.WriteString(c, "BODY <split>\r\n")
		firstBuf := make([]byte, 4096)
		n, err := c.Read(firstBuf)
		if err != nil {
			t.Fatalf("read first chunk: %v", err)
		}
		tFirst := time.Since(t0)
		firstChunk := firstBuf[:n]
		if !bytes.HasPrefix(firstChunk, []byte("222 ")) {
			t.Fatalf("split first chunk missing 222: %q", firstChunk[:min(20, len(firstChunk))])
		}
		idx := bytes.Index(firstChunk, []byte("\r\n")) + 2
		if len(firstChunk)-idx != 500 {
			t.Fatalf("split first chunk body len = %d, want 500", len(firstChunk)-idx)
		}
		if tFirst != 2*time.Second {
			t.Fatalf("split first chunk arrived at %v, want 2s", tFirst)
		}
		// Read the remainder using a fresh bufio.Reader starting after firstChunk.
		var rest bytes.Buffer
		rest.Write(firstChunk[idx:])
		for !bytes.HasSuffix(rest.Bytes(), []byte("\r\n.\r\n")) {
			m, err := c.Read(firstBuf)
			if err != nil {
				t.Fatalf("read rest: %v", err)
			}
			rest.Write(firstBuf[:m])
		}
		if d := time.Since(t0); d != 2500*time.Millisecond {
			t.Fatalf("split total elapsed %v, want 2.5s", d)
		}
		if got, _, err := DecodeYEnc(rest.Bytes()); err != nil || !bytes.Equal(got, data) {
			t.Fatalf("split decode: %v", err)
		}

		// SplitChunk with StatusSeparate: status at 100ms, first 300 bytes at 1s, rest 200ms later.
		t0 = time.Now()
		_, _ = io.WriteString(c, "BODY <split_sep>\r\n")
		n, err = c.Read(firstBuf)
		if err != nil {
			t.Fatalf("read sep status: %v", err)
		}
		if string(firstBuf[:n]) != "222 0 <split_sep>\r\n" || time.Since(t0) != 100*time.Millisecond {
			t.Fatalf("sep status: %q at %v", firstBuf[:n], time.Since(t0))
		}
		n, err = c.Read(firstBuf)
		if err != nil {
			t.Fatalf("read sep first chunk: %v", err)
		}
		if n != 300 || time.Since(t0) != 1*time.Second {
			t.Fatalf("sep first chunk: len=%d at %v", n, time.Since(t0))
		}
		var restSep bytes.Buffer
		restSep.Write(firstBuf[:n])
		for !bytes.HasSuffix(restSep.Bytes(), []byte("\r\n.\r\n")) {
			m, err := c.Read(firstBuf)
			if err != nil {
				t.Fatalf("read sep rest: %v", err)
			}
			restSep.Write(firstBuf[:m])
		}
		if d := time.Since(t0); d != 1200*time.Millisecond {
			t.Fatalf("sep total elapsed %v, want 1.2s", d)
		}
		if got, _, err := DecodeYEnc(restSep.Bytes()); err != nil || !bytes.Equal(got, data) {
			t.Fatalf("sep decode: %v", err)
		}

		// Forever silence: what is asked behind it is counted though it is never answered, and once the client closes
		// its connection is gone at once, however much still waited on it.
		srv.ResetStats()
		_, _ = io.WriteString(c, "STAT <sil>\r\n"+strings.Repeat("STAT <norm>\r\n", 200))
		synctest.Wait()
		if st := srv.Stats(); st.LiveConnections != 1 || st.Count("STAT", "norm") != 200 || !st.Asks[200].DoneAt.IsZero() {
			t.Fatalf("during the silence: %d live, %d asked behind it", st.LiveConnections, st.Count("STAT", "norm"))
		}
		_ = c.Close()
		synctest.Wait()
		if srv.Stats().LiveConnections != 0 {
			t.Fatalf("expected 0 live conns after client close, got %d", srv.Stats().LiveConnections)
		}
	})
}

func TestRateLimitsPerConnAndTotal(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		pl := newPipeListener()
		// 100 KB/s per conn, 150 KB/s total across all connections.
		srv, err := Serve(pl, Options{
			BytesPerSecPerConn: 100_000,
			BytesPerSecTotal:   150_000,
		})
		if err != nil {
			t.Fatalf("Serve: %v", err)
		}
		defer srv.Close()

		// ~100 KB article (each wire body ~102 KB).
		payload := bytes.Repeat([]byte("A"), 100_000)
		srv.AddArticle("r1", YEnc(payload, "r1.bin", 1, 0, int64(len(payload))))
		srv.AddArticle("r2", YEnc(payload, "r2.bin", 1, 0, int64(len(payload))))

		fetch := func(id string) time.Duration {
			c, br := dialAndAuth(t, pl.Dial, "", "")
			defer c.Close()
			t0 := time.Now()
			_, _ = fmt.Fprintf(c, "BODY <%s>\r\n", id)
			if r := readLine(t, br); !strings.HasPrefix(r, "222 ") {
				t.Errorf("BODY %s: %q", id, r)
			}
			_ = readDotBlock(t, br)
			return time.Since(t0)
		}

		// Single connection is bounded by per-conn 100 KB/s (~1.0s for ~102 KB).
		d1 := fetch("r1")
		if d1 < 900*time.Millisecond || d1 > 1200*time.Millisecond {
			t.Fatalf("single conn duration = %v, want ~1.0s", d1)
		}

		// Two connections in parallel transfer ~204 KB; bounded by total 150 KB/s (~1.36s,
		// slower than per-conn ~1.0s).
		t0 := time.Now()
		var wg sync.WaitGroup
		wg.Add(2)
		go func() { defer wg.Done(); fetch("r1") }()
		go func() { defer wg.Done(); fetch("r2") }()
		wg.Wait()
		d2 := time.Since(t0)
		if d2 < 1250*time.Millisecond || d2 > 1600*time.Millisecond {
			t.Fatalf("two conns total duration = %v, want ~1.36s", d2)
		}
	})
}

func TestArticlesDir(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "films")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	data := []byte("a piece of a made film")
	stuffed := YEnc(data, "f1.bin", 1, 0, int64(len(data)))
	if err := os.WriteFile(filepath.Join(dir, "a1@film"), stuffed, 0o644); err != nil {
		t.Fatal(err)
	}
	// A file may also hold the body before dot-stuffing.
	if err := os.WriteFile(filepath.Join(dir, "a2@film"), unstuff(stuffed), 0o644); err != nil {
		t.Fatal(err)
	}
	// A Message-ID never reaches outside the folder.
	if err := os.WriteFile(filepath.Join(root, "outside"), stuffed, 0o644); err != nil {
		t.Fatal(err)
	}

	srv := Start(t, Options{ArticlesDir: dir})
	srv.SetFault("a1@film", Fault{BodyMissing: true, Times: 1})
	c, br := dialAndAuth(t, func() (net.Conn, error) { return net.Dial("tcp", srv.Addr()) }, "", "")
	defer c.Close()

	_, _ = io.WriteString(c, "STAT <../outside>\r\nSTAT <a1@film>\r\nBODY <a1@film>\r\nBODY <a1@film>\r\nBODY <a2@film>\r\n")
	for _, want := range []string{"430 ", "223 ", "430 ", "222 "} {
		if r := readLine(t, br); !strings.HasPrefix(r, want) {
			t.Fatalf("got %q, want %q", r, want)
		}
	}
	if got, _, err := DecodeYEnc(readDotBlock(t, br)); err != nil || !bytes.Equal(got, data) {
		t.Fatalf("a1 decode: %v", err)
	}
	if r := readLine(t, br); !strings.HasPrefix(r, "222 ") {
		t.Fatalf("a2 BODY: %q", r)
	}
	if got, _, err := DecodeYEnc(readDotBlock(t, br)); err != nil || !bytes.Equal(got, data) {
		t.Fatalf("a2 decode: %v", err)
	}

	if _, err := Serve(newPipeListener(), Options{ArticlesDir: filepath.Join(dir, "a1@film")}); err == nil {
		t.Fatal("a file was taken for a folder of articles")
	}
}

// Wait wakes on asks as well as on connections, and a refused connection counts at the peak.
func TestWaitAndRefusedAtPeak(t *testing.T) {
	srv := Start(t, Options{MaxConnections: 1})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	asked := make(chan error, 1)
	go func() {
		asked <- srv.Wait(ctx, func(s Stats) bool { return s.Count("STAT", "w@test") == 2 })
	}()
	c, br := dialAndAuth(t, func() (net.Conn, error) { return net.Dial("tcp", srv.Addr()) }, "", "")
	defer c.Close()
	_, _ = io.WriteString(c, "STAT <w@test>\r\nSTAT <w@test>\r\n")
	readLine(t, br)
	readLine(t, br)
	if err := <-asked; err != nil {
		t.Fatalf("Wait for two asks: %v", err)
	}

	extra, err := net.Dial("tcp", srv.Addr())
	if err != nil {
		t.Fatal(err)
	}
	if r := readLine(t, bufio.NewReader(extra)); r != "502 too many connections" {
		t.Fatalf("over the limit: %q", r)
	}
	extra.Close()
	if err := srv.Wait(ctx, func(s Stats) bool { return s.LiveConnections == 1 }); err != nil {
		t.Fatal(err)
	}
	if st := srv.Stats(); st.PeakConnections != 2 || st.RefusedConnections != 1 || st.TotalConnections != 2 {
		t.Fatalf("peak %d, refused %d, total %d; want 2, 1, 2", st.PeakConnections, st.RefusedConnections, st.TotalConnections)
	}

	short, stop := context.WithCancel(ctx)
	stop()
	if err := srv.Wait(short, func(Stats) bool { return false }); err != context.Canceled {
		t.Fatalf("Wait after its context ended: %v", err)
	}
}

// A client that closes a connection and then opens another never holds two, however late the first one's end is read.
func TestClosedBeforeTheNextIsNotCountedTwice(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("only Linux tells it")
	}
	for _, withTLS := range []bool{false, true} {
		srv := Start(t, Options{TLS: withTLS, MaxConnections: 1})
		for range 200 {
			c, err := net.Dial("tcp", srv.Addr())
			if err != nil {
				t.Fatal(err)
			}
			if withTLS {
				c = tls.Client(c, &tls.Config{RootCAs: srv.rootPool, ServerName: "127.0.0.1"})
			}
			if r := readLine(t, bufio.NewReader(c)); !strings.HasPrefix(r, "200 ") {
				t.Fatalf("TLS %v: the only connection was answered %q", withTLS, r)
			}
			c.Close()
		}
		if peak := srv.Stats().PeakConnections; peak != 1 {
			t.Fatalf("TLS %v: peak %d, want 1", withTLS, peak)
		}
	}
}

// What still waits for its answer when the provider drops a connection does not keep the connection open.
func TestDropWithManyWaiting(t *testing.T) {
	srv := Start(t, Options{})
	srv.SetFault("gone", Fault{CloseBeforeAnswer: true})
	c, br := dialAndAuth(t, func() (net.Conn, error) { return net.Dial("tcp", srv.Addr()) }, "", "")
	defer c.Close()
	_, _ = io.WriteString(c, "STAT <gone>\r\n"+strings.Repeat("STAT <x>\r\n", 2*maxWaitingCommands))
	if line, err := br.ReadString('\n'); err == nil {
		t.Fatalf("got %q from a dropped connection", line)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Wait(ctx, func(s Stats) bool { return s.LiveConnections == 0 }); err != nil {
		t.Fatal("the dropped connection still counts as live")
	}
	srv.Close() // returns only once nothing of the connection is left
}
