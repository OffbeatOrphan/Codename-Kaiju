package exam

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kaiju/distributor/internal/settings"
)

func builtDistributor(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "kaiju-distributor")
	if out, err := exec.Command("go", "build", "-o", bin, "../cmd/kaiju-distributor").CombinedOutput(); err != nil {
		t.Fatalf("build: %v\n%s", err, out)
	}
	return bin
}

// Another program can take the door's port before the Distributor listens. Only that makes it pick another.
func TestATakenPortPicksAnother(t *testing.T) {
	bin := builtDistributor(t)
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	taken := ln.Addr().(*net.TCPAddr)
	picks := 0
	takenFirst := func() (*net.TCPAddr, error) {
		picks++
		if picks == 1 {
			return taken, nil
		}
		return freeTCPAddr("127.0.0.1")
	}

	d, err := startDistributorAt(ctx, bin, filepath.Join(t.TempDir(), "s"), takenFirst)
	if err != nil {
		t.Fatal(err)
	}
	defer d.Stop()
	if picks != 2 || d.AltMountPort == taken.Port {
		t.Errorf("%d picks, the door on port %d; want 2, and not the taken %d", picks, d.AltMountPort, taken.Port)
	}

	// A file in the socket's place ends it as early, with the same exit code.
	noSocket := filepath.Join(t.TempDir(), "s")
	if err := os.WriteFile(noSocket, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	picks = 1
	_, err = startDistributorAt(ctx, bin, noSocket, takenFirst)
	if picks != 2 || err == nil || !strings.Contains(err.Error(), "failed to open control socket") {
		t.Errorf("%d more picks and %v; want 1, and what the program said", picks-1, err)
	}
}

func TestTheDistributorRunsUntilStopped(t *testing.T) {
	dir := t.TempDir()
	bin := builtDistributor(t)
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	d, err := StartDistributor(ctx, bin, filepath.Join(dir, "s"), "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	defer d.Stop()
	told, err := d.Configure(ctx, makeConfig("127.0.0.1", 1, settings.Default()))
	if err != nil || told.AltMountConnections != 4 {
		t.Fatalf("configure: %+v %v, want 4 of the %d connections", told, err, examPlan)
	}
	d.Stop()
	d.Stop() // a second time does nothing
	if d.err != nil {
		t.Fatalf("it ended with %v: %s", d.err, d.output.String())
	}
}

// This test's own program knows none of the flags, and exits.
func TestAProgramThatExitsEarlyIsSaidAtOnce(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	ended := make(chan error, 2)
	go func() {
		_, err := StartDistributor(ctx, os.Args[0], filepath.Join(t.TempDir(), "s"), "127.0.0.1")
		ended <- err
	}()
	go func() {
		_, err := StartFakeProvider(ctx, os.Args[0], t.TempDir(), "u", "p", nil)
		ended <- err
	}()
	for range 2 {
		select {
		case err := <-ended:
			if err == nil || !strings.Contains(err.Error(), "exited early") {
				t.Fatalf("got %v, want that it exited early", err)
			}
		case <-ctx.Done():
			t.Fatal("still waiting for a program that is gone")
		}
	}
}

// Half of the fake provider's line would give half a port.
func TestTheFakeProvidersLineIsReadWhole(t *testing.T) {
	fp := &FakeProvider{process: &process{done: make(chan struct{})}}
	_, _ = fp.output.Write([]byte("listening on 127.0.0.1:41234, stats on 127.0.0.1:4"))
	short, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if err := fp.waitListening(short); err == nil {
		t.Errorf("took half a line for an address: %s", fp.StatsAddr)
	}
	_, _ = fp.output.Write([]byte("5678\n"))
	whole, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := fp.waitListening(whole); err != nil || fp.Port != 41234 || fp.StatsAddr != "127.0.0.1:45678" {
		t.Errorf("port %d, stats on %s (%v); want 41234 and 127.0.0.1:45678", fp.Port, fp.StatsAddr, err)
	}
}

// AltMount v0.4.0 takes stream_inflight_requests only in a save that changes another field of the provider too.
func TestAltMountIsMadeToTakeStreamInflight(t *testing.T) {
	var saved []map[string]any
	last := map[string]any{}
	taken := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		answer := map[string]any{}
		switch r.Method + " " + r.URL.Path {
		case "POST /api/providers":
			_ = json.NewDecoder(r.Body).Decode(&last)
			answer["id"] = "p1"
		case "PATCH /api/config/providers":
			var body struct{ Providers []map[string]any }
			_ = json.NewDecoder(r.Body).Decode(&body)
			taken = taken || body.Providers[0]["inflight_requests"] != last["inflight_requests"]
			last = body.Providers[0]
			saved = append(saved, last)
		case "GET /api/config":
			answer["providers"] = []any{map[string]any{"port": 1190}}
			answer["stremio"] = map[string]any{"enabled": true}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": answer})
	}))
	defer srv.Close()
	am := &AltMount{BaseURL: srv.URL, http: srv.Client()}
	if err := am.Configure(context.Background(), "192.0.2.1", 1190, "u", "p", 4); err != nil {
		t.Fatal(err)
	}
	if !taken {
		t.Fatalf("stream_inflight_requests was not taken: no save changed another field with it: %v", saved)
	}
	if len(saved) != 1 {
		t.Fatalf("the list was written %d times, want once: %v", len(saved), saved)
	}
	if last["inflight_requests"] != 10.0 || last["stream_inflight_requests"] != 10.0 || last["max_connections"] != 4.0 {
		t.Fatalf("AltMount is left with %v", last)
	}
}
