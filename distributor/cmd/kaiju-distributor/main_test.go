package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"kaiju/distributor/internal/api"
)

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

var binPath string

func TestMain(m *testing.M) {
	tmp, err := os.MkdirTemp("", "kaiju-distributor-test-*")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	binPath = filepath.Join(tmp, "kaiju-distributor")
	cmd := exec.Command("go", "build", "-o", binPath, ".")
	if out, err := cmd.CombinedOutput(); err != nil {
		fmt.Fprintf(os.Stderr, "build failed: %v\n%s", err, out)
		_ = os.RemoveAll(tmp)
		os.Exit(1)
	}
	code := m.Run()
	_ = os.RemoveAll(tmp)
	os.Exit(code)
}

func unixHTTPClient(sockPath string) *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "unix", sockPath)
			},
		},
	}
}

type startedProcess struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout *bufio.Reader
	stderr *syncBuffer
	waited bool
}

func startDistributor(t *testing.T, sockPath string) *startedProcess {
	return startDistributorAt(t, sockPath, "127.0.0.1:0")
}

func startDistributorAt(t *testing.T, sockPath, altmountAddr string) *startedProcess {
	t.Helper()
	cmd := exec.Command(binPath,
		"-socket", sockPath,
		"-altmount", altmountAddr,
		"-kaiju", "127.0.0.1:0",
	)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stderr := &syncBuffer{}
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}

	p := &startedProcess{
		cmd:    cmd,
		stdin:  stdin,
		stdout: bufio.NewReader(stdoutPipe),
		stderr: stderr,
	}
	t.Cleanup(func() {
		_ = p.stdin.Close()
		if !p.waited && p.cmd.Process != nil {
			_ = p.cmd.Process.Kill()
			_, _ = io.Copy(io.Discard, p.stdout)
			_ = p.cmd.Wait()
		}
	})

	lineCh := make(chan string, 1)
	errCh := make(chan error, 1)
	go func() {
		line, err := p.stdout.ReadString('\n')
		if err != nil {
			errCh <- err
			return
		}
		lineCh <- line
	}()

	select {
	case line := <-lineCh:
		if line != "ready\n" {
			t.Fatalf("first stdout line = %q, want %q (stderr=%s)", line, "ready\n", stderr.String())
		}
	case err := <-errCh:
		t.Fatalf("failed reading ready line: %v (stderr=%s)", err, stderr.String())
	case <-time.After(30 * time.Second):
		t.Fatalf("timed out waiting for ready line (stderr=%s)", stderr.String())
	}

	return p
}

func waitCleanExit(t *testing.T, p *startedProcess) {
	t.Helper()
	type exitResult struct {
		extraOut []byte
		err      error
	}
	doneCh := make(chan exitResult, 1)
	go func() {
		// Drain stdout pipe completely before Wait as required by os/exec.
		rest, _ := io.ReadAll(p.stdout)
		err := p.cmd.Wait()
		doneCh <- exitResult{extraOut: rest, err: err}
	}()

	select {
	case res := <-doneCh:
		p.waited = true
		if res.err != nil {
			t.Fatalf("expected exit 0, got %v (stderr=%s)", res.err, p.stderr.String())
		}
		if len(res.extraOut) != 0 {
			t.Fatalf("unexpected extra stdout after ready: %q", string(res.extraOut))
		}
	case <-time.After(30 * time.Second): // a hang, however busy this machine is
		t.Fatalf("process did not exit (stderr=%s)", p.stderr.String())
	}
}

func assertSocketMode0600(t *testing.T, sockPath string) {
	t.Helper()
	fi, err := os.Lstat(sockPath)
	if err != nil {
		t.Fatalf("stat socket: %v", err)
	}
	if fi.Mode()&os.ModeSocket == 0 {
		t.Fatalf("expected socket mode, got %v", fi.Mode())
	}
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("socket perm = %04o, want 0600", fi.Mode().Perm())
	}
}

func assertSocketRemoved(t *testing.T, sockPath string) {
	t.Helper()
	if _, err := os.Lstat(sockPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("socket still exists or unexpected stat error: %v", err)
	}
}

func TestProcessReadySocketModeAndStdinClose(t *testing.T) {
	sockPath := filepath.Join(t.TempDir(), "ctrl.sock")
	proc := startDistributor(t, sockPath)

	assertSocketMode0600(t, sockPath)

	client := unixHTTPClient(sockPath)
	defer client.CloseIdleConnections()
	resp, err := client.Get("http://unix/v1/health")
	if err != nil {
		t.Fatalf("GET /v1/health over unix socket failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("health status = %d, want 200", resp.StatusCode)
	}
	var h api.Health
	if err := json.NewDecoder(resp.Body).Decode(&h); err != nil {
		t.Fatal(err)
	}
	if h.Configured {
		t.Fatalf("expected configured=false before PUT /v1/config")
	}

	// Closing stdin simulates Codename: Kaiju exiting.
	if err := proc.stdin.Close(); err != nil {
		t.Fatal(err)
	}
	waitCleanExit(t, proc)
	assertSocketRemoved(t, sockPath)

	if !strings.Contains(proc.stderr.String(), "level=INFO") {
		t.Fatalf("expected slog text lines on stderr, got: %q", proc.stderr.String())
	}
}

func TestProcessSIGTERMAndStaleSocketReplacement(t *testing.T) {
	sockPath := filepath.Join(t.TempDir(), "ctrl.sock")

	// Leave a stale unix socket with loose permissions on disk first.
	stale, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	stale.(*net.UnixListener).SetUnlinkOnClose(false)
	if err := os.Chmod(sockPath, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := stale.Close(); err != nil {
		t.Fatal(err)
	}

	proc := startDistributor(t, sockPath)
	assertSocketMode0600(t, sockPath)

	// Hold an open streaming GET /v1/notices request while sending SIGTERM to prove shutdown still completes cleanly.
	client := unixHTTPClient(sockPath)
	defer client.CloseIdleConnections()
	noticesResp, err := client.Get("http://unix/v1/notices")
	if err != nil {
		t.Fatalf("GET /v1/notices failed: %v", err)
	}
	defer noticesResp.Body.Close()
	if noticesResp.StatusCode != http.StatusOK {
		t.Fatalf("notices status = %d, want 200", noticesResp.StatusCode)
	}

	if err := proc.cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	waitCleanExit(t, proc)
	assertSocketRemoved(t, sockPath)
}

func TestProcessSignalledAgainWhileStoppingExitsCleanly(t *testing.T) {
	for range 20 {
		proc := startDistributor(t, filepath.Join(t.TempDir(), "ctrl.sock"))
		stop := make(chan struct{})
		done := make(chan struct{})
		go func() {
			defer close(done)
			for {
				select {
				case <-stop:
					return
				default:
					_ = proc.cmd.Process.Signal(syscall.SIGTERM)
				}
			}
		}()
		waitCleanExit(t, proc)
		close(stop)
		<-done
	}
}

// The parts together: a plan of 1, the door's login, and a copy as it stood before a restart.
func TestProcessConfiguredServesItsDoorAndTakesACopyBack(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	sockPath := filepath.Join(t.TempDir(), "ctrl.sock")
	startDistributorAt(t, sockPath, addr)
	client := unixHTTPClient(sockPath)
	defer client.CloseIdleConnections()
	call := func(method, path, body string) (int, string) {
		t.Helper()
		req, _ := http.NewRequest(method, "http://unix"+path, strings.NewReader(body))
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		answer, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, strings.TrimSpace(string(answer))
	}
	code, answer := call(http.MethodPut, "/v1/config", `{"provider":{"host":"127.0.0.1","port":1},"plan_connections":1,
		"backends":{"altmount":{"username":"u","password":"p"}}}`)
	if code != http.StatusOK || answer != `{"altmount_connections":2}` {
		t.Fatalf("config = %d %s", code, answer)
	}
	if code, answer = call(http.MethodPost, "/v1/copies", `{"id":"c","backend":"altmount","pieces":["own@x"],"restore":{"verified":true}}`); code != http.StatusNoContent {
		t.Fatalf("restore = %d %s", code, answer)
	}

	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	lines := bufio.NewReader(conn)
	want := func(send, code string) {
		t.Helper()
		if send != "" {
			fmt.Fprintf(conn, "%s\r\n", send)
		}
		if line, err := lines.ReadString('\n'); err != nil || !strings.HasPrefix(line, code+" ") {
			t.Fatalf("%q answered %q %v, want %s", send, line, err, code)
		}
	}
	want("", "200")
	want("STAT <own@x>", "480")
	want("AUTHINFO USER u", "381")
	want("AUTHINFO PASS p", "281")
	want("STAT <own@x>", "223") // verified, so at once
	if code, _ = call(http.MethodPost, "/v1/copies/c/refuse", ""); code != http.StatusNoContent {
		t.Fatalf("refuse = %d", code)
	}
	want("STAT <own@x>", "430")
}

func TestProcessMissingSocketFlagExitsNonZero(t *testing.T) {
	cmd := exec.Command(binPath, "-altmount", "127.0.0.1:0", "-kaiju", "127.0.0.1:0")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err == nil {
		t.Fatal("expected non-zero exit when -socket is missing")
	}
	if stdout.Len() != 0 {
		t.Fatalf("expected empty stdout on startup error, got %q", stdout.String())
	}
	if stderr.Len() == 0 {
		t.Fatal("expected error log on stderr")
	}
}
