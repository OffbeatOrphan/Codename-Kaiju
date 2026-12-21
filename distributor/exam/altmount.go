package exam

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/textproto"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"kaiju/distributor/exam/films"
)

// AltMount runs the pinned AltMount container on a Docker --internal network with no route out.
type AltMount struct {
	Image         string
	NetworkName   string
	ContainerName string
	HostGateway   string
	BaseURL       string

	configDir   string
	username    string
	password    string
	jwt         string
	apiKey      string
	downloadKey string
	providerID  string
	http        *http.Client
}

// SubmitResult is AltMount's response to POST /api/nzb/streams.
type SubmitResult struct {
	StatusCode int
	QueueID    string
	VideoPath  string
	RawBody    string
	Elapsed    time.Duration
}

// StreamResult is one ranged HTTP read from AltMount's /api/files/stream endpoint.
type StreamResult struct {
	StatusCode int
	Data       []byte
	Elapsed    time.Duration
}

func randHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func runDocker(ctx context.Context, args ...string) (string, string, error) {
	cmd := exec.CommandContext(ctx, "docker", args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	return strings.TrimSpace(stdout.String()), strings.TrimSpace(stderr.String()), err
}

// StartAltMount creates an isolated --internal Docker network, starts pinned AltMount, and bootstraps auth.
func StartAltMount(ctx context.Context, image string) (*AltMount, error) {
	suffix := randHex(4)
	cfgDir, err := os.MkdirTemp("", "kaiju-exam-am-*")
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(cfgDir, 0o777); err != nil {
		_ = os.RemoveAll(cfgDir)
		return nil, err
	}

	am := &AltMount{
		Image:         image,
		NetworkName:   "kaiju-exam-" + suffix + "-net",
		ContainerName: "kaiju-exam-" + suffix + "-am",
		configDir:     cfgDir,
		username:      "exam",
		password:      "exampassword123",
		http:          &http.Client{},
	}

	cleanupOnErr := func(err error) (*AltMount, error) {
		am.Stop()
		return nil, err
	}

	// Create an --internal network so AltMount has zero internet egress.
	if _, stderr, err := runDocker(ctx, "network", "create", "--internal", am.NetworkName); err != nil {
		return cleanupOnErr(fmt.Errorf("docker network create: %w: %s", err, stderr))
	}
	gw, stderr, err := runDocker(ctx, "network", "inspect", am.NetworkName, "--format", "{{(index .IPAM.Config 0).Gateway}}")
	if err != nil || gw == "" {
		return cleanupOnErr(fmt.Errorf("inspect network gateway: %w: %s", err, stderr))
	}
	am.HostGateway = gw

	internalFlag, _, err := runDocker(ctx, "network", "inspect", am.NetworkName, "--format", "{{.Internal}}")
	if err != nil || internalFlag != "true" {
		return cleanupOnErr(fmt.Errorf("expected internal Docker network, got %q (%v)", internalFlag, err))
	}

	secretBytes := make([]byte, 48)
	_, _ = rand.Read(secretBytes)
	jwtSecret := base64.RawURLEncoding.EncodeToString(secretBytes)

	if _, stderr, err := runDocker(ctx,
		"run", "-d",
		"--name", am.ContainerName,
		"--network", am.NetworkName,
		"-e", "JWT_SECRET="+jwtSecret,
		"-e", "COOKIE_DOMAIN=localhost",
		"-e", fmt.Sprintf("PUID=%d", os.Getuid()),
		"-e", fmt.Sprintf("PGID=%d", os.Getgid()),
		"-e", "PORT=8080",
		"-v", am.configDir+":/config",
		am.Image,
	); err != nil {
		return cleanupOnErr(fmt.Errorf("docker run altmount: %w: %s", err, stderr))
	}

	ip, stderr, err := runDocker(ctx, "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", am.ContainerName)
	if err != nil || ip == "" {
		return cleanupOnErr(fmt.Errorf("inspect altmount IP: %w: %s", err, stderr))
	}
	am.BaseURL = "http://" + ip + ":8080"

	if err := am.waitLive(ctx); err != nil {
		logs, logErr, _ := runDocker(context.Background(), "logs", "--tail", "80", am.ContainerName)
		return cleanupOnErr(fmt.Errorf("altmount did not become live: %w\nstdout: %s\nstderr: %s", err, logs, logErr))
	}

	if err := am.verifyNoDefaultRoute(ctx); err != nil {
		return cleanupOnErr(err)
	}

	if err := am.bootstrap(ctx); err != nil {
		return cleanupOnErr(err)
	}
	return am, nil
}

func (am *AltMount) waitLive(ctx context.Context) error {
	deadlineCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	var lastErr error
	for {
		reqCtx, reqCancel := context.WithTimeout(deadlineCtx, 2*time.Second)
		st, _, _, err := am.doJSON(reqCtx, http.MethodGet, "/live", nil, false)
		reqCancel()
		if err == nil && st == http.StatusOK {
			return nil
		}
		if err != nil {
			lastErr = err
		} else {
			lastErr = fmt.Errorf("HTTP %d", st)
		}
		select {
		case <-deadlineCtx.Done():
			return fmt.Errorf("%w (last: %v)", deadlineCtx.Err(), lastErr)
		case <-tick.C:
		}
	}
}

func (am *AltMount) verifyNoDefaultRoute(ctx context.Context) error {
	out, stderr, err := runDocker(ctx, "exec", am.ContainerName, "cat", "/proc/net/route")
	if err != nil {
		return fmt.Errorf("check container routes: %w: %s", err, stderr)
	}
	lines := strings.Split(out, "\n")
	for _, ln := range lines[1:] {
		fields := strings.Fields(ln)
		if len(fields) >= 2 && fields[1] == "00000000" {
			return fmt.Errorf("altmount container unexpectedly has a default route: %s", ln)
		}
	}
	return nil
}

var jwtCookieRE = regexp.MustCompile(`(?:^|[;,]\s*)JWT=([^;]+)`)

func (am *AltMount) bootstrap(ctx context.Context) error {
	st, body, _, err := am.doJSON(ctx, http.MethodPost, "/api/auth/register", map[string]string{
		"username": am.username,
		"password": am.password,
	}, false)
	if err != nil || (st != http.StatusOK && st != http.StatusCreated) {
		return fmt.Errorf("altmount register (%d, %v): %s", st, err, string(body))
	}
	var reg struct {
		Data struct {
			User struct {
				APIKey string `json:"api_key"`
			} `json:"user"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &reg); err != nil || reg.Data.User.APIKey == "" {
		return fmt.Errorf("parse register response: %v (%s)", err, string(body))
	}
	am.apiKey = reg.Data.User.APIKey
	sum := sha256.Sum256([]byte(am.apiKey))
	am.downloadKey = hex.EncodeToString(sum[:])

	st, body, hdr, err := am.doJSON(ctx, http.MethodPost, "/api/auth/login", map[string]string{
		"username": am.username,
		"password": am.password,
	}, false)
	if err != nil || st != http.StatusOK {
		return fmt.Errorf("altmount login (%d, %v): %s", st, err, string(body))
	}
	for _, c := range hdr.Values("Set-Cookie") {
		if m := jwtCookieRE.FindStringSubmatch(c); len(m) == 2 {
			am.jwt = m[1]
			break
		}
	}
	if am.jwt == "" {
		return fmt.Errorf("altmount login returned no JWT cookie")
	}
	return nil
}

func (am *AltMount) doJSON(ctx context.Context, method, path string, payload any, withJWT bool) (int, []byte, http.Header, error) {
	reqCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	var bodyReader io.Reader
	if payload != nil {
		raw, err := json.Marshal(payload)
		if err != nil {
			return 0, nil, nil, err
		}
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(reqCtx, method, am.BaseURL+path, bodyReader)
	if err != nil {
		return 0, nil, nil, err
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if withJWT && am.jwt != "" {
		req.Header.Set("Cookie", "JWT="+am.jwt)
	}
	resp, err := am.http.Do(req)
	if err != nil {
		return 0, nil, nil, err
	}
	data, readErr := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	return resp.StatusCode, data, resp.Header, readErr
}

func (am *AltMount) patchSection(ctx context.Context, section string, payload map[string]any) error {
	st, body, _, err := am.doJSON(ctx, http.MethodPatch, "/api/config/"+section, payload, true)
	if err != nil {
		return fmt.Errorf("PATCH /api/config/%s: %w", section, err)
	}
	if st < 200 || st >= 300 {
		return fmt.Errorf("PATCH /api/config/%s: status %d: %s", section, st, string(body))
	}
	var env struct {
		Success *bool `json:"success"`
	}
	if json.Unmarshal(body, &env) == nil && env.Success != nil && !*env.Success {
		return fmt.Errorf("PATCH /api/config/%s rejected: %s", section, string(body))
	}
	return nil
}

// Configure sets AltMount's settings and points its only NNTP provider at the Distributor's door, with the calls the app's
// altmountSetup.ts makes, in its order: the settings, the provider by POST, or by PUT when there is one already
// (providerID), then the whole list by PATCH.
func (am *AltMount) Configure(ctx context.Context, providerHost string, providerPort int, user, pass string, maxConns int) error {
	if maxConns < 2 {
		maxConns = 2
	}
	sections := map[string]map[string]any{
		"import": {
			"max_processor_workers":             4,
			"queue_processing_interval_seconds": 1,
			"stream_headroom_connections":       0,
			"max_download_prefetch":             10,
			"failed_item_retention_hours":       1,
			"segment_sample_percentage":         1,
		},
		"streaming": {
			"max_prefetch":         60,
			"read_timeout_seconds": 120,
		},
		"segment_cache": {
			"enabled":      false,
			"memory_mb":    256,
			"max_size_gb":  10,
			"expiry_hours": 24,
		},
		"health": {
			"enabled":                                false,
			"acceptable_missing_segments_percentage": 0.0,
		},
		"par2_repair": {
			"enabled": false,
		},
		"stremio": {
			"enabled":       true,
			"nzb_ttl_hours": 1,
		},
		"sabnzbd": {
			"delete_guard_max_folders": 50,
		},
		"log": {
			"level": "debug",
		},
	}
	for name, body := range sections {
		if err := am.patchSection(ctx, name, map[string]any{name: body}); err != nil {
			return err
		}
	}
	if err := am.patchSection(ctx, "system", map[string]any{"memory_limit_mb": 0}); err != nil {
		return err
	}

	prov := map[string]any{
		"host":                     providerHost,
		"port":                     providerPort,
		"username":                 user,
		"password":                 pass,
		"max_connections":          maxConns,
		"min_connections_alive":    0,  // means 2 in AltMount v0.4.0
		"inflight_requests":        11, // the PATCH below says 10
		"stat_inflight_requests":   100,
		"stream_inflight_requests": 10,
		"tls":                      false,
		"insecure_tls":             false,
		"enabled":                  true,
		"is_backup_provider":       false,
		"quota_bytes":              0,
		"max_article_age_days":     0,
	}

	// v0.4.0 takes a password only here: in the PATCH it keeps the one it has for the id. It takes stream_inflight_requests
	// only in the PATCH, and only together with another field of the provider: so inflight_requests changes with it.
	if err := am.writeProvider(ctx, prov); err != nil {
		return err
	}
	prov["id"] = am.providerID
	prov["inflight_requests"] = 10
	if err := am.patchSection(ctx, "providers", map[string]any{"providers": []any{prov}}); err != nil {
		return err
	}

	// Read back to verify the provider and key settings took effect.
	st, body, _, err := am.doJSON(ctx, http.MethodGet, "/api/config", nil, true)
	if err != nil || st != http.StatusOK {
		return fmt.Errorf("read-back GET /api/config (%d, %v): %s", st, err, string(body))
	}
	var cfgResp struct {
		Data struct {
			Providers []struct {
				Host           string `json:"host"`
				Port           int    `json:"port"`
				MaxConnections int    `json:"max_connections"`
			} `json:"providers"`
			Stremio struct {
				Enabled bool `json:"enabled"`
			} `json:"stremio"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &cfgResp); err != nil {
		return fmt.Errorf("decode read-back config: %w", err)
	}
	if len(cfgResp.Data.Providers) != 1 || cfgResp.Data.Providers[0].Port != providerPort {
		return fmt.Errorf("altmount provider read-back mismatch: %+v", cfgResp.Data.Providers)
	}
	if !cfgResp.Data.Stremio.Enabled {
		return fmt.Errorf("altmount stremio did not remain enabled")
	}
	return nil
}

// writeProvider gives AltMount this provider in the place of the one it has (providerID), or as a new one.
func (am *AltMount) writeProvider(ctx context.Context, prov map[string]any) error {
	method, path := http.MethodPost, "/api/providers"
	if am.providerID != "" {
		method, path = http.MethodPut, path+"/"+url.PathEscape(am.providerID)
	}
	st, body, _, err := am.doJSON(ctx, method, path, prov, true)
	if err != nil || (st != http.StatusOK && st != http.StatusCreated) {
		return fmt.Errorf("%s %s (%d, %v): %s", method, path, st, err, string(body))
	}
	var resp struct {
		Data struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &resp); err != nil || resp.Data.ID == "" {
		return fmt.Errorf("parse provider id: %v (%s)", err, string(body))
	}
	am.providerID = resp.Data.ID
	return nil
}

const uploadRaceRetryDelay = 100 * time.Millisecond

// isUploadRace500 matches pinned AltMount v0.4.0's AddToQueue/ensurePersistentNzb race response:
// HTTP 500 with error.message == "NZB processing failed" (distinct from genuine import errors
// whose error.message carries the specific reason, such as truncated RAR archives).
func isUploadRace500(status int, raw string) bool {
	if status != http.StatusInternalServerError {
		return false
	}
	var env struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	return json.Unmarshal([]byte(raw), &env) == nil && env.Error.Message == "NZB processing failed"
}

// SubmitNZB uploads an NZB via POST /api/nzb/streams and returns the resolved video path.
// On AltMount v0.4.0's AddToQueue/ensurePersistentNzb race (HTTP 500 "NZB processing failed"),
// it pauses briefly and retries the upload once.
func (am *AltMount) SubmitNZB(ctx context.Context, nzb []byte, uploadName string, timeoutSec, season, episode int) (SubmitResult, error) {
	start := time.Now()
	res, err := am.submitNZBOnce(ctx, nzb, uploadName, timeoutSec, season, episode)
	if err != nil || !isUploadRace500(res.StatusCode, res.RawBody) {
		return res, err
	}
	timer := time.NewTimer(uploadRaceRetryDelay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		res.Elapsed = time.Since(start)
		return res, ctx.Err()
	case <-timer.C:
	}
	res, err = am.submitNZBOnce(ctx, nzb, uploadName, timeoutSec, season, episode)
	res.Elapsed = time.Since(start)
	return res, err
}

func (am *AltMount) submitNZBOnce(ctx context.Context, nzb []byte, uploadName string, timeoutSec, season, episode int) (SubmitResult, error) {
	if !strings.HasSuffix(uploadName, ".nzb") {
		uploadName += ".nzb"
	}
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	_ = mw.WriteField("category", "codename-kaiju")
	_ = mw.WriteField("timeout", strconv.Itoa(timeoutSec))
	if season > 0 {
		_ = mw.WriteField("season", strconv.Itoa(season))
	}
	if episode > 0 {
		_ = mw.WriteField("episode", strconv.Itoa(episode))
	}
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="file"; filename="%s"`, uploadName))
	h.Set("Content-Type", "application/x-nzb")
	fw, err := mw.CreatePart(h)
	if err != nil {
		return SubmitResult{}, err
	}
	if _, err := fw.Write(nzb); err != nil {
		return SubmitResult{}, err
	}
	if err := mw.Close(); err != nil {
		return SubmitResult{}, err
	}

	reqCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSec+15)*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, am.BaseURL+"/api/nzb/streams", &body)
	if err != nil {
		return SubmitResult{}, err
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("X-Api-Key", am.apiKey)

	start := time.Now()
	resp, err := am.http.Do(req)
	if err != nil {
		return SubmitResult{Elapsed: time.Since(start)}, err
	}
	raw, readErr := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	elapsed := time.Since(start)
	if readErr != nil {
		return SubmitResult{StatusCode: resp.StatusCode, Elapsed: elapsed}, readErr
	}

	res := SubmitResult{
		StatusCode: resp.StatusCode,
		RawBody:    string(raw),
		Elapsed:    elapsed,
	}
	var parsed struct {
		QueueID any `json:"_queue_item_id"`
		Streams []struct {
			URL string `json:"url"`
		} `json:"streams"`
	}
	if json.Unmarshal(raw, &parsed) == nil {
		if parsed.QueueID != nil {
			res.QueueID = fmt.Sprintf("%v", parsed.QueueID)
		}
		for _, s := range parsed.Streams {
			if u, err := url.Parse(s.URL); err == nil {
				if p := u.Query().Get("path"); p != "" {
					res.VideoPath = p
					break
				}
			}
		}
	}
	return res, nil
}

// StreamRange reads bytes [start, end] inclusive from AltMount's /api/files/stream endpoint with a 15 s deadline.
func (am *AltMount) StreamRange(ctx context.Context, mediaPath string, start, end int64) (StreamResult, error) {
	reqCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	q := url.Values{}
	q.Set("path", mediaPath)
	q.Set("download_key", am.downloadKey)
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, am.BaseURL+"/api/files/stream?"+q.Encode(), nil)
	if err != nil {
		return StreamResult{}, err
	}
	req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", start, end))

	t0 := time.Now()
	resp, err := am.http.Do(req)
	if err != nil {
		return StreamResult{Elapsed: time.Since(t0)}, err
	}
	defer resp.Body.Close()

	data, readErr := io.ReadAll(resp.Body)
	return StreamResult{
		StatusCode: resp.StatusCode,
		Data:       data,
		Elapsed:    time.Since(t0),
	}, readErr
}

// CleanupQueue cancels (if needed) and removes a queue item and its WebDAV files.
func (am *AltMount) CleanupQueue(ctx context.Context, queueID string) {
	if queueID == "" {
		return
	}
	st, body, _, err := am.doJSON(ctx, http.MethodGet, "/api/queue/"+queueID, nil, true)
	var storagePath string
	if err == nil && st == http.StatusOK {
		var item struct {
			Data struct {
				Status      string `json:"status"`
				StoragePath string `json:"storage_path"`
			} `json:"data"`
		}
		if json.Unmarshal(body, &item) == nil {
			storagePath = item.Data.StoragePath
			if item.Data.Status == "processing" {
				_, _, _, _ = am.doJSON(ctx, http.MethodPost, "/api/queue/"+queueID+"/cancel", nil, true)
			}
		}
	}
	_, _, _, _ = am.doJSON(ctx, http.MethodDelete, "/api/queue/"+queueID, nil, true)
	if storagePath != "" {
		clean := strings.TrimPrefix(storagePath, "/")
		segs := strings.Split(clean, "/")
		for i, s := range segs {
			segs[i] = url.PathEscape(s)
		}
		_, _, _, _ = am.doJSON(ctx, http.MethodDelete, "/webdav/"+strings.Join(segs, "/"), nil, true)
	}
}

// Logs reads AltMount's structured log file (falling back to docker exec) and fails if no log source can be read.
func (am *AltMount) Logs(ctx context.Context) ([]string, error) {
	var lines []string
	var readFileErr, execErr error
	gotFile := false

	logPath := filepath.Join(am.configDir, "altmount.log")
	if raw, err := os.ReadFile(logPath); err == nil {
		gotFile = true
		for _, ln := range strings.Split(string(raw), "\n") {
			if s := strings.TrimSpace(ln); s != "" {
				lines = append(lines, s)
			}
		}
	} else {
		readFileErr = err
		out, _, err := runDocker(ctx, "exec", am.ContainerName, "cat", "/config/altmount.log")
		if err == nil {
			gotFile = true
			for _, ln := range strings.Split(out, "\n") {
				if s := strings.TrimSpace(ln); s != "" {
					lines = append(lines, s)
				}
			}
		} else {
			execErr = err
		}
	}

	stdout, stderr, dockerErr := runDocker(ctx, "logs", am.ContainerName)
	if dockerErr == nil {
		for _, block := range []string{stdout, stderr} {
			for _, ln := range strings.Split(block, "\n") {
				if s := strings.TrimSpace(ln); s != "" {
					lines = append(lines, s)
				}
			}
		}
	}
	if !gotFile && dockerErr != nil {
		return nil, fmt.Errorf("read altmount logs failed (file=%v, exec=%v, docker logs=%v)", readFileErr, execErr, dockerErr)
	}
	return lines, nil
}

type slogEntry struct {
	level string
	msg   string
	err   string
	raw   string
}

func parseSlogLine(ln string) (slogEntry, bool) {
	idx := strings.IndexByte(ln, '{')
	if idx < 0 {
		return slogEntry{raw: ln}, false
	}
	var m map[string]any
	if json.Unmarshal([]byte(ln[idx:]), &m) != nil {
		return slogEntry{raw: ln}, false
	}
	str := func(k string) string {
		if v, ok := m[k]; ok {
			return fmt.Sprintf("%v", v)
		}
		return ""
	}
	errText := strings.TrimSpace(strings.Join([]string{str("error"), str("err"), str("reason")}, " "))
	return slogEntry{
		level: strings.ToUpper(str("level")),
		msg:   str("msg"),
		err:   errText,
		raw:   ln,
	}, true
}

// own502 finds 502 as a number of its own (in lower-cased text), not as the end of a longer one such as a duration
// (0.001120502) or of a release's tag (kj-d8dea502). A line break written out (\n) may stand before it.
var own502 = regexp.MustCompile(`(^|[^0-9a-z.]|\\[nrt])502[ :]`)

func mentions502(s string) bool {
	lower := strings.ToLower(s)
	return own502.MatchString(lower) ||
		strings.Contains(lower, "code=502") ||
		strings.Contains(lower, "code 502") ||
		strings.Contains(lower, "status 502") ||
		strings.Contains(lower, "too many connections")
}

func isProviderDropMsg(msg string) bool {
	lower := strings.ToLower(msg)
	hasProv := strings.Contains(lower, "provider") || strings.Contains(lower, "server") || strings.Contains(lower, "pool")
	hasDrop := strings.Contains(lower, "drop") ||
		strings.Contains(lower, "disabl") ||
		strings.Contains(lower, "unavail") ||
		strings.Contains(lower, "cooldown") ||
		strings.Contains(lower, "backoff") ||
		strings.Contains(lower, "back off") ||
		strings.Contains(lower, "blacklist") ||
		strings.Contains(lower, "502")
	return hasProv && hasDrop
}

// providerGone finds what AltMount v0.4.0 says once its only server is dropped: "no main providers" to every request until
// it takes the server back 30 s later, and a bare "all providers exhausted" to one that was under way at the drop. With a
// reason after it ("all providers exhausted: ...") a request failed, which is no drop by itself.
// The bare one can also mean, very rarely, a request given up at the very moment its answer came, with the server still
// there: what to think of if the exam's last step fails on such a line with no "no main providers" near it.
var providerGone = regexp.MustCompile(`no main providers|all providers exhausted($|[^:])`)

func saysProviderGone(s string) bool {
	return providerGone.MatchString(strings.ToLower(s))
}

// dropLines are the lines that say AltMount dropped its server or was answered 502. The exam's last step and its positive
// control both read the log with it. The control passes only on a line of saysProviderGone, so it proves that a real drop is
// noticed by that one. It does not prove the other two, isProviderDropMsg and mentions502, which only make the last step
// stricter.
func dropLines(lines []string) []string {
	var hits []string
	for _, ln := range lines {
		ev, ok := parseSlogLine(ln)
		if !ok {
			ev = slogEntry{err: ln}
		}
		if isProviderDropMsg(ev.msg) || mentions502(ev.msg) || mentions502(ev.err) ||
			saysProviderGone(ev.msg) || saysProviderGone(ev.err) {
			hits = append(hits, ln)
		}
	}
	return hits
}

// ProbeDropLog is the positive control: it points the real pinned AltMount at a stub that answers 502, and returns the
// log lines that tell of the drop. AltMount asks for the film's piece twice at once (STAT and BODY) and drops the server at
// the first 502, so the log holds the 502 itself only when it takes the STAT's first. That the server is gone it says every
// time, and that is what must be found.
func ProbeDropLog(ctx context.Context, image string) ([]string, error) {
	probeAM, err := StartAltMount(ctx, image)
	if err != nil {
		return nil, fmt.Errorf("start 502 probe AltMount: %w", err)
	}
	defer probeAM.Stop()

	ln, err := net.Listen("tcp", net.JoinHostPort(probeAM.HostGateway, "0"))
	if err != nil {
		return nil, fmt.Errorf("listen 502 stub: %w", err)
	}
	defer ln.Close()
	stubPort := ln.Addr().(*net.TCPAddr).Port

	var sent502 atomic.Int64
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go serve502Stub(conn, &sent502)
		}
	}()

	if err := probeAM.Configure(ctx, probeAM.HostGateway, stubPort, "probe", "probe", 2); err != nil {
		return nil, fmt.Errorf("configure 502 probe AltMount: %w", err)
	}
	before, err := probeAM.Logs(ctx)
	if err != nil {
		return nil, fmt.Errorf("read probe logs before 502: %w", err)
	}
	if hits := dropLines(before); len(hits) > 0 {
		return nil, fmt.Errorf("AltMount's log says its server was dropped before any 502:\n%s", strings.Join(hits, "\n"))
	}

	rel, err := films.Build(films.Spec{
		Kind: films.KindPlainMKV, Name: "Probe.Drop.2026.1080p",
		Seed: 9901, MediaSize: 4096, PieceSize: 4096,
	})
	if err != nil {
		return nil, err
	}
	_, _ = probeAM.SubmitNZB(ctx, rel.NZB, "probe-502.nzb", 5, 0, 0)

	if sent502.Load() == 0 {
		return nil, fmt.Errorf("502 positive control never received a STAT/BODY request from AltMount")
	}

	deadline := time.Now().Add(2 * time.Second)
	for {
		after, err := probeAM.Logs(ctx)
		if err != nil {
			return nil, fmt.Errorf("read probe logs after 502: %w", err)
		}
		hits := dropLines(after)
		if slices.ContainsFunc(hits, saysProviderGone) {
			return hits, nil
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("502 positive control saw %d 502 replies, but AltMount's log never said its server is gone (%d lines of a drop or a 502):\n%s",
				sent502.Load(), len(hits), strings.Join(after, "\n"))
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(50 * time.Millisecond):
		}
	}
}

func serve502Stub(conn net.Conn, sent502 *atomic.Int64) {
	defer conn.Close()
	_, _ = conn.Write([]byte("200 stub ready\r\n"))
	sc := bufio.NewScanner(conn)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		switch strings.ToUpper(fields[0]) {
		case "AUTHINFO":
			if len(fields) >= 2 && strings.ToUpper(fields[1]) == "USER" {
				_, _ = conn.Write([]byte("381 pass required\r\n"))
			} else {
				_, _ = conn.Write([]byte("281 ok\r\n"))
			}
		case "CAPABILITIES":
			_, _ = conn.Write([]byte("101 caps\r\nVERSION 2\r\nREADER\r\nAUTHINFO USER\r\n.\r\n"))
		case "MODE":
			_, _ = conn.Write([]byte("200 ok\r\n"))
		case "DATE":
			_, _ = conn.Write([]byte("111 20260101000000\r\n"))
		case "GROUP":
			_, _ = conn.Write([]byte("211 0 0 0 exam\r\n"))
		case "QUIT":
			_, _ = conn.Write([]byte("205 bye\r\n"))
			return
		case "STAT", "HEAD", "BODY", "ARTICLE":
			sent502.Add(1)
			_, _ = conn.Write([]byte("502 service unavailable\r\n"))
		default:
			_, _ = conn.Write([]byte("500 unknown\r\n"))
		}
	}
}

// AssertNeverDroppedServer fails if AltMount's log says that it dropped its server or was answered 502, or if the log
// cannot be read or has fewer than 20 lines.
func (am *AltMount) AssertNeverDroppedServer(ctx context.Context) error {
	lines, err := am.Logs(ctx)
	if err != nil {
		return err
	}
	if len(lines) < 20 {
		return fmt.Errorf("altmount log too short (%d lines < 20); log may not have been read", len(lines))
	}

	// Verify the provider pool endpoint is still responsive.
	st, body, _, err := am.doJSON(ctx, http.MethodGet, "/api/system/pool/metrics", nil, true)
	if err != nil || st != http.StatusOK {
		return fmt.Errorf("GET /api/system/pool/metrics failed (%d, %v): %s", st, err, string(body))
	}

	if hits := dropLines(lines); len(hits) > 0 {
		limit := min(len(hits), 10)
		return fmt.Errorf("altmount log indicates server drop or 502 (%d matches):\n%s",
			len(hits), strings.Join(hits[:limit], "\n"))
	}
	return nil
}

// Stop tears down the container, network, and temporary config directory.
func (am *AltMount) Stop() {
	bg := context.Background()
	_, _, _ = runDocker(bg, "rm", "-f", am.ContainerName)
	_, _, _ = runDocker(bg, "network", "rm", am.NetworkName)
	if am.configDir != "" {
		_ = os.RemoveAll(am.configDir)
		am.configDir = ""
	}
}
