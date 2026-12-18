// Command kaiju-distributor runs the Distributor's NNTP doors, upstream pool, gate, and unix control socket.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"kaiju/distributor/internal/control"
	"kaiju/distributor/internal/copies"
	"kaiju/distributor/internal/gate"
	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/server"
	"kaiju/distributor/internal/upstream"
)

const shutdownHTTPTimeout = 1500 * time.Millisecond

func main() {
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}

func run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	logger := slog.New(slog.NewTextHandler(stderr, nil))

	fs := flag.NewFlagSet("kaiju-distributor", flag.ContinueOnError)
	fs.SetOutput(stderr)
	socketPath := fs.String("socket", "", "unix control socket path")
	altmountAddr := fs.String("altmount", ":1190", "altmount NNTP door listen address")
	kaijuAddr := fs.String("kaiju", "127.0.0.1:1191", "kaiju NNTP door listen address")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() != 0 {
		logger.Error("unexpected positional arguments")
		return 2
	}
	if strings.TrimSpace(*socketPath) == "" {
		logger.Error("missing required -socket flag")
		return 2
	}

	altmountCopies := copies.NewRegistry()
	pool := upstream.New(logger)
	srv := server.New(pool, logger)
	g := gate.New(pool, logger)

	cleanup := func() {
		srv.Close()
		pool.Close()
	}

	if _, err := srv.Open(server.Door{
		Name:   "altmount",
		Listen: *altmountAddr,
		Side:   nntp.AltMountSide,
		Guards: true,
		Copies: altmountCopies,
	}); err != nil {
		logger.Error("failed to open altmount door", "err", err)
		cleanup()
		return 1
	}

	if _, err := srv.Open(server.Door{
		Name:   "kaiju",
		Listen: *kaijuAddr,
		Side:   nntp.KaijuSide,
		Guards: false,
		Copies: altmountCopies,
	}); err != nil {
		logger.Error("failed to open kaiju door", "err", err)
		cleanup()
		return 1
	}

	unixLn, err := listenUnix0600(*socketPath)
	if err != nil {
		logger.Error("failed to open control socket", "err", err)
		cleanup()
		return 1
	}
	defer func() { _ = os.Remove(*socketPath) }()

	handler := control.New(control.Deps{
		Pool:   pool,
		Server: srv,
		Gate:   g,
		Copies: map[string]*copies.Registry{"altmount": altmountCopies},
		Log:    logger,
	})

	reqCtx, cancelReqs := context.WithCancel(context.Background())
	defer cancelReqs()

	httpSrv := &http.Server{
		Handler:     handler,
		BaseContext: func(net.Listener) context.Context { return reqCtx },
		ErrorLog:    slog.NewLogLogger(logger.Handler(), slog.LevelError),
	}

	// Install signal handlers before printing ready so an immediate SIGTERM is caught cleanly.
	sigCh := make(chan os.Signal, 2)
	// They stay until the process ends: a late second signal must not change the exit code.
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)

	stdinClosed := make(chan struct{})
	go func() {
		buf := make([]byte, 256)
		for {
			if _, err := stdin.Read(buf); err != nil {
				close(stdinClosed)
				return
			}
		}
	}()

	serveErr := make(chan error, 1)
	go func() { serveErr <- httpSrv.Serve(unixLn) }()

	exitCode := 0
	logger.Info("distributor ready")
	if _, err := fmt.Fprintln(stdout, "ready"); err != nil {
		logger.Error("failed to write ready line", "err", err)
		exitCode = 1
	} else {
		select {
		case sig := <-sigCh:
			logger.Info("stopping on signal", "signal", sig.String())
		case <-stdinClosed:
			logger.Info("stopping on stdin close")
		case err := <-serveErr:
			logger.Error("control server stopped unexpectedly", "err", err)
			exitCode = 1
		}
	}

	cancelReqs()
	_ = handler.(io.Closer).Close()
	shutCtx, cancel := context.WithTimeout(context.Background(), shutdownHTTPTimeout)
	defer cancel()
	if err := httpSrv.Shutdown(shutCtx); err != nil {
		_ = httpSrv.Close()
	}
	cleanup()
	logger.Info("distributor stopped")
	return exitCode
}

func listenUnix0600(path string) (net.Listener, error) {
	if fi, err := os.Lstat(path); err == nil {
		if fi.Mode()&os.ModeSocket == 0 {
			return nil, errors.New("socket path exists and is not a socket")
		}
		if err := os.Remove(path); err != nil {
			return nil, err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}

	// Restrict umask around bind so the socket inode is created with mode 0600 atomically.
	oldMask := syscall.Umask(0o177)
	ln, err := net.Listen("unix", path)
	syscall.Umask(oldMask)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, 0o600); err != nil {
		_ = ln.Close()
		_ = os.Remove(path)
		return nil, err
	}
	return ln, nil
}
