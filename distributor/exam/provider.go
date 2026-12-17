package exam

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"time"
)

// ProviderFaults is the JSON passed to fakeprovider's -faults flag.
type ProviderFaults struct {
	PerArticleDelaySec  map[string]float64 `json:"per_article_delay_sec,omitempty"`
	DisconnectMidBody   map[string]int     `json:"disconnect_mid_body,omitempty"`
	DisconnectEveryBody map[string]int     `json:"disconnect_every_body,omitempty"`
}

// ProviderStats is the JSON read from fakeprovider's -stats HTTP endpoint.
type ProviderStats struct {
	PeakConnections int            `json:"peak_connections"`
	TotalStats      int            `json:"total_stats"`
	TotalBodies     int            `json:"total_bodies"`
	BodyCounts      map[string]int `json:"body_counts"`
}

// FakeProvider runs cmd/fakeprovider as an external process and reads its stats endpoint.
type FakeProvider struct {
	Host      string
	Port      int
	StatsAddr string

	*process
	http *http.Client
}

// StartFakeProvider launches the fakeprovider binary bound to 127.0.0.1 so AltMount cannot reach it directly.
func StartFakeProvider(ctx context.Context, bin, filmsDir, user, pass string, faults *ProviderFaults) (*FakeProvider, error) {
	return startFakeProviderOn(ctx, "127.0.0.1", bin, filmsDir, user, pass, faults)
}

func startFakeProviderOn(ctx context.Context, host, bin, filmsDir, user, pass string, faults *ProviderFaults) (*FakeProvider, error) {
	listenAddr, port, err := freeTCPAddr(host)
	if err != nil {
		return nil, fmt.Errorf("pick fakeprovider port: %w", err)
	}
	statsAddr, _, err := freeTCPAddr("127.0.0.1")
	if err != nil {
		return nil, fmt.Errorf("pick fakeprovider stats port: %w", err)
	}

	args := []string{
		"-listen", listenAddr,
		"-films", filmsDir,
		"-user", user,
		"-pass", pass,
		"-stats", statsAddr,
	}
	if faults != nil {
		raw, err := json.Marshal(faults)
		if err != nil {
			return nil, fmt.Errorf("marshal faults: %w", err)
		}
		args = append(args, "-faults", string(raw))
	}

	proc, err := startProcess(bin, args...)
	if err != nil {
		return nil, fmt.Errorf("start fakeprovider: %w", err)
	}

	fp := &FakeProvider{
		Host:      host,
		Port:      port,
		StatsAddr: statsAddr,
		process:   proc,
		http:      &http.Client{Timeout: 5 * time.Second},
	}

	readyCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := waitTCPReady(readyCtx, listenAddr, proc); err != nil {
		fp.Stop()
		return nil, fmt.Errorf("fakeprovider NNTP not ready: %w", err)
	}
	if err := waitTCPReady(readyCtx, statsAddr, proc); err != nil {
		fp.Stop()
		return nil, fmt.Errorf("fakeprovider stats not ready: %w", err)
	}
	return fp, nil
}

func waitTCPReady(ctx context.Context, addr string, p *process) error {
	tick := time.NewTicker(25 * time.Millisecond)
	defer tick.Stop()
	dialer := net.Dialer{Timeout: 200 * time.Millisecond}
	for {
		conn, err := dialer.DialContext(ctx, "tcp", addr)
		if err == nil {
			_ = conn.Close()
			return nil
		}
		select {
		case <-p.done:
			return p.exited()
		case <-ctx.Done():
			return fmt.Errorf("%w (last dial: %v; output: %s)", ctx.Err(), err, p.output.String())
		case <-tick.C:
		}
	}
}

// Stats queries fakeprovider's -stats HTTP endpoint (trying /stats then /).
func (fp *FakeProvider) Stats(ctx context.Context) (ProviderStats, error) {
	reqCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var lastErr error
	for _, path := range []string{"/stats", "/"} {
		req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, "http://"+fp.StatsAddr+path, nil)
		if err != nil {
			return ProviderStats{}, err
		}
		resp, err := fp.http.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		body, readErr := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if readErr != nil {
			return ProviderStats{}, readErr
		}
		if resp.StatusCode == http.StatusNotFound {
			lastErr = fmt.Errorf("GET %s: 404", path)
			continue
		}
		if resp.StatusCode != http.StatusOK {
			return ProviderStats{}, fmt.Errorf("GET %s: status %d: %s", path, resp.StatusCode, string(body))
		}
		var st ProviderStats
		if err := json.Unmarshal(body, &st); err != nil {
			return ProviderStats{}, fmt.Errorf("decode provider stats: %w (%s)", err, string(body))
		}
		return st, nil
	}
	return ProviderStats{}, lastErr
}
