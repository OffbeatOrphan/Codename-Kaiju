// Package exam runs the Distributor between a fake provider and the real AltMount. Only the exam itself needs Docker, and
// the build tag "exam"; the rest is checked with the quick tests.
package exam

import (
	"bytes"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"sync"
	"time"
)

// process is a program of ours under way. Its standard input stays open until Stop: the Distributor ends when it closes.
type process struct {
	cmd    *exec.Cmd
	stdin  io.Closer
	output lockedBuffer
	done   chan struct{} // closed once it exited
	err    error         // how; read it after done
}

func startProcess(bin string, args ...string) (*process, error) {
	p := &process{cmd: exec.Command(bin, args...), done: make(chan struct{})}
	p.cmd.Stdout, p.cmd.Stderr = &p.output, &p.output
	stdin, err := p.cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	p.stdin = stdin
	if err := p.cmd.Start(); err != nil {
		return nil, err
	}
	go func() {
		p.err = p.cmd.Wait()
		close(p.done)
	}()
	return p, nil
}

// exited is why a program that should be running is not.
func (p *process) exited() error {
	return fmt.Errorf("exited early (%v): %s", p.err, p.output.String())
}

// Stop closes its standard input, as Codename: Kaiju does when it goes, and interrupts it for the fake provider, which
// does not read it. What that does not end is killed.
func (p *process) Stop() {
	_ = p.stdin.Close()
	_ = p.cmd.Process.Signal(os.Interrupt)
	select {
	case <-p.done:
	case <-time.After(stopWait):
		_ = p.cmd.Process.Kill()
		<-p.done
	}
}

const stopWait = 5 * time.Second

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// freeTCPAddr is an address nobody listens on. It is let go again, so another program can still take it before ours
// listens there: who uses it must pick another then.
func freeTCPAddr(host string) (*net.TCPAddr, error) {
	ln, err := net.Listen("tcp", net.JoinHostPort(host, "0"))
	if err != nil {
		return nil, err
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr), nil
}
