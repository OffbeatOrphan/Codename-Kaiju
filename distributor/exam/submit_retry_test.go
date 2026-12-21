package exam

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const (
	race500Body         = `{"error":{"code":"INTERNAL_SERVER_ERROR","details":"","message":"NZB processing failed"},"success":false}`
	truncatedRAR500Body = `{"error":{"code":"INTERNAL_SERVER_ERROR","details":"","message":"RAR archive \"Film.part001.rar\" is truncated"},"success":false}`
	validation500Body   = `{"error":{"code":"INTERNAL_SERVER_ERROR","details":"","message":"no files were successfully processed (all files failed validation)"},"success":false}`
	readyStreamBody     = `{"streams":[{"url":"http://127.0.0.1:8080/api/files/stream?path=%2Fcomplete%2Fcodename-kaiju%2FFilm%2FFilm.mkv&download_key=abc"}],"_queue_item_id":42,"_queue_status":"streamable","_cached":false}`
)

func readUploadedNZB(t *testing.T, r *http.Request) (filename string, payload string) {
	t.Helper()
	if err := r.ParseMultipartForm(1 << 20); err != nil {
		t.Fatalf("ParseMultipartForm: %v", err)
	}
	f, fh, err := r.FormFile("file")
	if err != nil {
		t.Fatalf("FormFile(file): %v", err)
	}
	defer f.Close()
	raw, err := io.ReadAll(f)
	if err != nil {
		t.Fatalf("ReadAll(file): %v", err)
	}
	return fh.Filename, string(raw)
}

func TestSubmitNZBRetryOnUploadRace(t *testing.T) {
	t.Run("retries once on HTTP 500 NZB processing failed with intact multipart body and total Elapsed", func(t *testing.T) {
		const nzbPayload = "<nzb><file>payload</file></nzb>"
		var attempts atomic.Int32
		type upload struct {
			filename string
			payload  string
		}
		var mu sync.Mutex
		var uploads []upload

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/api/nzb/streams" {
				t.Errorf("unexpected path %s", r.URL.Path)
			}
			name, body := readUploadedNZB(t, r)
			mu.Lock()
			uploads = append(uploads, upload{filename: name, payload: body})
			mu.Unlock()

			w.Header().Set("Content-Type", "application/json")
			if attempts.Add(1) == 1 {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(race500Body))
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(readyStreamBody))
		}))
		defer srv.Close()

		am := &AltMount{BaseURL: srv.URL, apiKey: "test-key", http: srv.Client()}
		res, err := am.SubmitNZB(context.Background(), []byte(nzbPayload), "Film.2026.nzb", 10, 0, 0)
		if err != nil {
			t.Fatalf("SubmitNZB failed: %v", err)
		}
		if got := attempts.Load(); got != 2 {
			t.Fatalf("attempts = %d, want 2", got)
		}
		if len(uploads) != 2 {
			t.Fatalf("uploads = %d, want 2", len(uploads))
		}
		for i, up := range uploads {
			if up.filename != "Film.2026.nzb" || up.payload != nzbPayload {
				t.Fatalf("attempt %d uploaded (%q, %q), want (%q, %q)", i+1, up.filename, up.payload, "Film.2026.nzb", nzbPayload)
			}
		}
		if res.StatusCode != http.StatusOK || res.QueueID != "42" || res.VideoPath != "/complete/codename-kaiju/Film/Film.mkv" {
			t.Fatalf("unexpected SubmitResult: %+v", res)
		}
		if res.Elapsed < uploadRaceRetryDelay {
			t.Fatalf("SubmitResult.Elapsed = %v, want >= %v (attempt 1 + retry delay)", res.Elapsed, uploadRaceRetryDelay)
		}
	})

	t.Run("returns 500 after one retry when both attempts fail with NZB processing failed", func(t *testing.T) {
		var attempts atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			attempts.Add(1)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(race500Body))
		}))
		defer srv.Close()

		am := &AltMount{BaseURL: srv.URL, apiKey: "test-key", http: srv.Client()}
		res, err := am.SubmitNZB(context.Background(), []byte("<nzb/>"), "Film.2026.nzb", 10, 0, 0)
		if err != nil {
			t.Fatalf("SubmitNZB returned transport error: %v", err)
		}
		if got := attempts.Load(); got != 2 {
			t.Fatalf("attempts = %d, want 2", got)
		}
		if res.StatusCode != http.StatusInternalServerError {
			t.Fatalf("StatusCode = %d, want 500", res.StatusCode)
		}
	})

	t.Run("does not retry HTTP 500 with truncated RAR error", func(t *testing.T) {
		var attempts atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			attempts.Add(1)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(truncatedRAR500Body))
		}))
		defer srv.Close()

		am := &AltMount{BaseURL: srv.URL, apiKey: "test-key", http: srv.Client()}
		res, err := am.SubmitNZB(context.Background(), []byte("<nzb/>"), "Film.2026.nzb", 10, 0, 0)
		if err != nil {
			t.Fatalf("SubmitNZB returned transport error: %v", err)
		}
		if got := attempts.Load(); got != 1 {
			t.Fatalf("attempts = %d, want 1", got)
		}
		if res.StatusCode != http.StatusInternalServerError {
			t.Fatalf("StatusCode = %d, want 500", res.StatusCode)
		}
	})

	t.Run("does not retry HTTP 500 with validation failure", func(t *testing.T) {
		var attempts atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			attempts.Add(1)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(validation500Body))
		}))
		defer srv.Close()

		am := &AltMount{BaseURL: srv.URL, apiKey: "test-key", http: srv.Client()}
		res, err := am.SubmitNZB(context.Background(), []byte("<nzb/>"), "Film.2026.nzb", 10, 0, 0)
		if err != nil {
			t.Fatalf("SubmitNZB returned transport error: %v", err)
		}
		if got := attempts.Load(); got != 1 {
			t.Fatalf("attempts = %d, want 1", got)
		}
		if res.StatusCode != http.StatusInternalServerError {
			t.Fatalf("StatusCode = %d, want 500", res.StatusCode)
		}
	})

	t.Run("stops during retry delay when context is cancelled", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		var attempts atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			attempts.Add(1)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(race500Body))
			time.AfterFunc(20*time.Millisecond, cancel)
		}))
		defer srv.Close()

		am := &AltMount{BaseURL: srv.URL, apiKey: "test-key", http: srv.Client()}
		_, err := am.SubmitNZB(ctx, []byte("<nzb/>"), "Film.2026.nzb", 10, 0, 0)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
		if got := attempts.Load(); got != 1 {
			t.Fatalf("attempts = %d, want 1", got)
		}
	})
}
