package exam

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"time"

	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/settings"
)

const (
	examPlan     = 12
	providerUser = "exam-provider"
	providerPass = "exam-provider-pass"
	altmountUser = "exam-altmount"
	altmountPass = "exam-altmount-pass"
	kaijuUser    = "exam-kaiju"
	kaijuPass    = "exam-kaiju-pass"
)

func makeConfig(provHost string, provPort int, set settings.Settings) api.Config {
	return api.Config{
		Provider: nntp.Provider{
			Host:     provHost,
			Port:     provPort,
			Username: providerUser,
			Password: providerPass,
		},
		Plan:     examPlan,
		Settings: set,
		Backends: map[string]api.Login{
			"altmount": {Username: altmountUser, Password: altmountPass},
			"kaiju":    {Username: kaijuUser, Password: kaijuPass},
		},
	}
}

// DistributorProc runs cmd/kaiju-distributor and talks to its control API over a Unix socket.
type DistributorProc struct {
	AltMountPort int

	*process
	client *http.Client
}

// StartDistributor launches kaiju-distributor with its altmount door bound to altmountHost (the Docker bridge gateway).
func StartDistributor(ctx context.Context, bin, socketPath, altmountHost string) (*DistributorProc, error) {
	return startDistributorAt(ctx, bin, socketPath, func() (*net.TCPAddr, error) { return freeTCPAddr(altmountHost) })
}

// portTaken is what the Distributor says when another program has its altmount door's port.
var portTaken = regexp.MustCompile(`failed to open altmount door.*address already in use`)

// startDistributorAt starts it with its altmount door where pick says. That port can be taken before it listens: then,
// and for no other early end, it picks again.
func startDistributorAt(ctx context.Context, bin, socketPath string, pick func() (*net.TCPAddr, error)) (*DistributorProc, error) {
	var last error
	for range 10 {
		door, err := pick()
		if err != nil {
			return nil, fmt.Errorf("pick the altmount door's port: %w", err)
		}
		d, err := startDistributorOnce(ctx, bin, socketPath, door)
		if err == nil || !portTaken.MatchString(err.Error()) {
			return d, err
		}
		last = err
	}
	return nil, fmt.Errorf("every port picked was taken: %w", last)
}

// startDistributorOnce gives the kaiju door any port: nothing in the exam uses that door.
func startDistributorOnce(ctx context.Context, bin, socketPath string, door *net.TCPAddr) (*DistributorProc, error) {
	proc, err := startProcess(bin, "-socket", socketPath, "-altmount", door.String(), "-kaiju", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("start kaiju-distributor: %w", err)
	}

	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", socketPath)
		},
	}

	d := &DistributorProc{
		AltMountPort: door.Port,
		process:      proc,
		client:       &http.Client{Transport: transport},
	}

	readyCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := d.waitReady(readyCtx); err != nil {
		d.Stop()
		return nil, fmt.Errorf("kaiju-distributor not ready: %w", err)
	}
	return d, nil
}

func (d *DistributorProc) waitReady(ctx context.Context) error {
	tick := time.NewTicker(25 * time.Millisecond)
	defer tick.Stop()
	for {
		checkCtx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
		_, err := d.Health(checkCtx)
		cancel()
		if err == nil {
			return nil
		}
		select {
		case <-d.done:
			return d.exited()
		case <-ctx.Done():
			return fmt.Errorf("%w (last health: %v; output: %s)", ctx.Err(), err, d.output.String())
		case <-tick.C:
		}
	}
}

// Configure sends PUT /v1/config with the full provider, plan, settings, and backend logins, and gives what AltMount is
// to be told.
func (d *DistributorProc) Configure(ctx context.Context, cfg api.Config) (api.Configured, error) {
	var told api.Configured
	reqCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	raw, err := json.Marshal(cfg)
	if err != nil {
		return told, err
	}
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPut, "http://distributor/v1/config", bytes.NewReader(raw))
	if err != nil {
		return told, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := d.client.Do(req)
	if err != nil {
		return told, err
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return told, fmt.Errorf("PUT /v1/config: status %d: %s", resp.StatusCode, string(body))
	}
	return told, json.Unmarshal(body, &told)
}

// Health calls GET /v1/health.
func (d *DistributorProc) Health(ctx context.Context) (api.Health, error) {
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, "http://distributor/v1/health", nil)
	if err != nil {
		return api.Health{}, err
	}
	resp, err := d.client.Do(req)
	if err != nil {
		return api.Health{}, err
	}
	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		return api.Health{}, err
	}
	if resp.StatusCode != http.StatusOK {
		return api.Health{}, fmt.Errorf("GET /v1/health: status %d: %s", resp.StatusCode, string(body))
	}
	var h api.Health
	if err := json.Unmarshal(body, &h); err != nil {
		return api.Health{}, fmt.Errorf("decode health: %w", err)
	}
	return h, nil
}

// CheckStream reads newline-delimited api.Event messages from POST /v1/copies.
type CheckStream struct {
	body    io.ReadCloser
	scanner *bufio.Scanner
}

// Next returns the next event, or io.EOF when the stream finishes.
func (s *CheckStream) Next() (api.Event, error) {
	for s.scanner.Scan() {
		line := bytes.TrimSpace(s.scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		var ev api.Event
		if err := json.Unmarshal(line, &ev); err != nil {
			return api.Event{}, fmt.Errorf("decode event %q: %w", string(line), err)
		}
		return ev, nil
	}
	if err := s.scanner.Err(); err != nil {
		return api.Event{}, err
	}
	return api.Event{}, io.EOF
}

// Close closes the underlying HTTP response body.
func (s *CheckStream) Close() error {
	return s.body.Close()
}

// StartCheck opens POST /v1/copies and returns a live event stream bounded by ctx.
func (d *DistributorProc) StartCheck(ctx context.Context, cc api.CopyCheck) (*CheckStream, error) {
	raw, err := json.Marshal(cc)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://distributor/v1/copies", bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := d.client.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return nil, fmt.Errorf("POST /v1/copies: status %d: %s", resp.StatusCode, string(body))
	}
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	return &CheckStream{body: resp.Body, scanner: sc}, nil
}

// SetPlaying calls POST /v1/copies/{id}/playing.
func (d *DistributorProc) SetPlaying(ctx context.Context, copyID string, playing bool) error {
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	raw, err := json.Marshal(api.Playing{Playing: playing})
	if err != nil {
		return err
	}
	endpoint := "http://distributor/v1/copies/" + url.PathEscape(copyID) + "/playing"
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := d.client.Do(req)
	if err != nil {
		return err
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("POST /v1/copies/%s/playing: status %d: %s", copyID, resp.StatusCode, string(body))
	}
	return nil
}

// Answered calls GET /v1/copies/{id}.
func (d *DistributorProc) Answered(ctx context.Context, copyID string) (api.Answered, error) {
	var said api.Answered
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://distributor/v1/copies/"+url.PathEscape(copyID), nil)
	if err != nil {
		return said, err
	}
	resp, err := d.client.Do(req)
	if err != nil {
		return said, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return said, fmt.Errorf("GET /v1/copies/%s: status %d", copyID, resp.StatusCode)
	}
	return said, json.NewDecoder(resp.Body).Decode(&said)
}

// Forget calls DELETE /v1/copies/{id}.
func (d *DistributorProc) Forget(ctx context.Context, copyID string) error {
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	endpoint := "http://distributor/v1/copies/" + url.PathEscape(copyID)
	req, err := http.NewRequestWithContext(reqCtx, http.MethodDelete, endpoint, nil)
	if err != nil {
		return err
	}
	resp, err := d.client.Do(req)
	if err != nil {
		return err
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent && resp.StatusCode != http.StatusNotFound {
		return fmt.Errorf("DELETE /v1/copies/%s: status %d: %s", copyID, resp.StatusCode, string(body))
	}
	return nil
}

// Output returns combined stdout/stderr from kaiju-distributor.
func (d *DistributorProc) Output() string {
	return d.output.String()
}
