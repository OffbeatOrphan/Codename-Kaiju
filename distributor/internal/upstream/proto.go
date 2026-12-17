package upstream

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"slices"
	"strconv"
	"time"

	"kaiju/distributor/internal/nntp"
)

const (
	readBufSize  = 128 * 1024
	loginTimeout = 10 * time.Second
	// quitTimeout is how long the provider has to hang up after QUIT. The place in the plan is held meanwhile: freed
	// before the provider has counted the connection out, it would make the next login one too many.
	quitTimeout = 2 * time.Second
	// suspectQuitTimeout is the same for a connection that has probably died: one that lives hangs up well within it.
	suspectQuitTimeout = 500 * time.Millisecond
)

var blockEnd = []byte("\r\n.\r\n")

func dial(ctx context.Context, pr nntp.Provider) (net.Conn, error) {
	addr := net.JoinHostPort(pr.Host, strconv.Itoa(pr.Port))
	if !pr.TLS {
		return new(net.Dialer).DialContext(ctx, "tcp", addr)
	}
	d := tls.Dialer{Config: &tls.Config{ServerName: pr.Host, InsecureSkipVerify: !pr.VerifyTLS}}
	return d.DialContext(ctx, "tcp", addr)
}

// loginError says in plain words why there is no connection. The app shows it to its user, so it never holds the login,
// the host or the provider's own line.
type loginError struct {
	words   string
	code    int
	refused bool // the provider answered, and said no
}

func (e *loginError) Error() string { return e.words }

// login makes one connection, ready for requests, in loginTimeout at most. code is the provider's answer to the login.
func (p *Pool) login(ctx context.Context, pr nntp.Provider) (_ net.Conn, _ *bufio.Reader, code int, failed *loginError) {
	ctx, cancel := context.WithTimeout(ctx, loginTimeout)
	defer cancel()
	nc, err := p.dial(ctx, pr)
	if err != nil {
		return nil, nil, 0, unreachable(ctx, err)
	}
	interrupted := make(chan struct{})
	unwatch := context.AfterFunc(ctx, func() {
		_ = nc.SetDeadline(time.Unix(1, 0))
		close(interrupted)
	})
	br := bufio.NewReaderSize(nc, readBufSize)
	code, failed = authenticate(ctx, nc, br, pr)
	loggedIn := failed == nil
	if !unwatch() {
		<-interrupted
		if failed == nil {
			failed = unreachable(ctx, ctx.Err())
		}
	}
	if failed == nil {
		return nc, br, code, nil
	}
	// The provider counts a connection it accepted, refused, or saw given up halfway until it has closed it.
	if loggedIn || failed.refused || errors.Is(ctx.Err(), context.Canceled) {
		p.quit(nc, br)
	}
	_ = nc.Close()
	return nil, nil, failed.code, failed
}

func authenticate(ctx context.Context, nc net.Conn, br *bufio.Reader, pr nntp.Provider) (int, *loginError) {
	ask := func(command string) (line []byte, code int, failed *loginError) {
		if command != "" {
			if _, err := nc.Write([]byte(command + "\r\n")); err != nil {
				return nil, 0, unreachable(ctx, err)
			}
		}
		line, err := readLine(br)
		if err != nil {
			return nil, 0, unreachable(ctx, err)
		}
		code, _ = parseCode(line)
		return line, code, nil
	}

	line, code, failed := ask("")
	if failed != nil {
		return 0, failed
	}
	if code != 200 && code != 201 {
		return 0, refusal(line, code)
	}
	if pr.Username == "" {
		greet := code
		if line, code, failed = ask("STAT <login-test@invalid>"); failed != nil {
			return 0, failed
		}
		if code != 223 && code != 430 {
			return 0, refusal(line, code)
		}
		return greet, nil
	}
	if line, code, failed = ask("AUTHINFO USER " + pr.Username); failed != nil {
		return 0, failed
	}
	if code == 381 {
		if line, code, failed = ask("AUTHINFO PASS " + pr.Password); failed != nil {
			return 0, failed
		}
	}
	if code != 281 {
		return 0, refusal(line, code)
	}
	return code, nil
}

// refusal reads the provider's "no". Providers send "too many connections" with almost any code, so its words decide.
func refusal(line []byte, code int) *loginError {
	if code < 400 {
		return &loginError{words: "the server does not answer like a Usenet server", code: code}
	}
	e := &loginError{code: code, refused: true}
	line = bytes.ToLower(line)
	says := func(s string) bool { return bytes.Contains(line, []byte(s)) }
	switch {
	case says("too many") || says("simultaneous") || says("connection") && (says("limit") || says("max")):
		e.words = "too many connections are open on this account"
	case code == 480:
		e.words = "the provider requires a login"
	case code == 481:
		e.words = "the username or password is wrong"
	case code == 502:
		e.words = "the provider refuses this account: the login is wrong, or the account is closed or used up"
	case code == 400:
		e.words = "the provider is not available right now"
	default:
		e.words = fmt.Sprintf("the provider refused the login (code %d)", code)
	}
	return e
}

func unreachable(ctx context.Context, err error) *loginError {
	var cert *tls.CertificateVerificationError
	var record tls.RecordHeaderError
	var timeout net.Error
	words := "the provider cannot be reached"
	switch {
	case errors.Is(ctx.Err(), context.Canceled):
		words = "cancelled"
	case ctx.Err() != nil || errors.As(err, &timeout) && timeout.Timeout():
		words = "the provider did not answer in time"
	case errors.As(err, &cert):
		words = "the provider's certificate could not be verified"
	case errors.As(err, &record):
		words = "the provider does not speak TLS on this port"
	case errors.Is(err, io.EOF):
		words = "the provider closed the connection"
	}
	return &loginError{words: words}
}

// quit says goodbye on a connection without work, and waits until the provider has hung up or the pool is closed.
func (p *Pool) quit(nc net.Conn, br *bufio.Reader) {
	if p.ctx.Err() != nil {
		_ = nc.Close()
		return
	}
	stopped := make(chan struct{})
	unwatch := context.AfterFunc(p.ctx, func() {
		_ = nc.Close()
		close(stopped)
	})
	defer func() {
		if !unwatch() {
			<-stopped
		}
	}()
	_ = nc.SetDeadline(time.Now().Add(quitTimeout))
	_, _ = nc.Write([]byte("QUIT\r\n"))
	_, _ = io.Copy(io.Discard, br)
	_ = nc.Close()
}

// readLine is the next line, good until the next read. Of one longer than the buffer it is only the end.
func readLine(br *bufio.Reader) ([]byte, error) {
	for {
		line, err := br.ReadSlice('\n')
		if !errors.Is(err, bufio.ErrBufferFull) {
			return line, err
		}
	}
}

func parseCode(line []byte) (int, bool) {
	if len(line) < 4 || line[3] > ' ' {
		return 0, false
	}
	code, err := strconv.ParseUint(string(line[:3]), 10, 16)
	return int(code), err == nil && code >= 100
}

// readBlock reads a dot-stuffed block up to and with its closing ".\r\n", a whole buffer at a time, into one slice of
// about size bytes (more when it turns out longer). Without keep it only reads past the block.
func readBlock(br *bufio.Reader, size int, keep bool, progress func()) ([]byte, error) {
	var out []byte
	// The end may lie across two buffers, so the last bytes before this one are looked at with it. The block starts after
	// a line's end, which makes an empty block's ".\r\n" an end like any other.
	var seam [8]byte
	tail := copy(seam[:], "\r\n")
	for {
		if _, err := br.Peek(1); err != nil {
			return nil, err
		}
		chunk, _ := br.Peek(br.Buffered())
		progress()

		n := len(chunk)
		joined := tail + copy(seam[tail:], chunk[:min(4, n)])
		i, last := bytes.Index(seam[:joined], blockEnd), true
		if i >= 0 {
			n = i + len(blockEnd) - tail
		} else if i = bytes.Index(chunk, blockEnd); i >= 0 {
			n = i + len(blockEnd)
		} else {
			last = false
		}

		if keep {
			if out == nil {
				if last {
					size = n
				}
				out = make([]byte, 0, max(size, n))
			}
			out = append(out, chunk[:n]...)
		}
		if !last {
			if n >= 4 {
				tail = copy(seam[:], chunk[n-4:])
			} else {
				from := max(0, joined-4)
				tail = copy(seam[:], seam[from:joined])
			}
		}
		_, _ = br.Discard(n)
		if last {
			// A short block must not keep a long one's memory for as long as somebody holds it.
			if cap(out)-len(out) > len(out)/4 {
				out = slices.Clone(out)
			}
			return out, nil
		}
	}
}
