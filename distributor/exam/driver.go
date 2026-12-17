package exam

import (
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/hex"
	"fmt"
	"io"
	"math/rand/v2"
	"sort"
	"strings"
	"testing"
	"time"

	"kaiju/distributor/exam/films"
	"kaiju/distributor/internal/api"
)

// Driver plays Codename: Kaiju's small role around the Distributor and AltMount:
// send the copy's pieces to the socket, upload the NZB at send, open the film after gate.
type Driver struct {
	Distributor *DistributorProc
	AltMount    *AltMount
}

// PrepareOptions controls optional episode selection and timeouts for Driver.Prepare.
type PrepareOptions struct {
	CopyID     string
	Season     int
	Episode    int
	TimeoutSec int
}

// PrepareResult summarizes one copy's trip through the gate and AltMount.
type PrepareResult struct {
	CopyID                  string
	Outcome                 string // gate | bad | slow | incomplete
	Reason                  string
	SentToAltMount          bool
	AltMountReady           bool
	AltMountStatus          int
	QueueID                 string
	VideoPath               string
	UploadToReady           time.Duration
	ReleaseAfterRefusal     time.Duration
	UploadDoneBeforeRefusal bool
	Events                  []api.Event
}

// uniqueUploadName replaces underscores and appends a piece-list hash so AltMount v0.4.0 never reuses a different film.
func uniqueUploadName(rel *films.Release, tag string) string {
	clean := strings.ReplaceAll(rel.Name, "_", ".")
	sorted := append([]string(nil), rel.Pieces...)
	sort.Strings(sorted)
	h := sha1.Sum([]byte(tag + "\n" + strings.Join(sorted, "\n")))
	return fmt.Sprintf("%s.kj-%s.nzb", clean, hex.EncodeToString(h[:4]))
}

// Prepare registers rel on the Distributor socket, uploads the NZB to AltMount at "send",
// and returns ready only after "gate" opens and AltMount finishes importing.
func (dr *Driver) Prepare(ctx context.Context, rel *films.Release, opts PrepareOptions) (PrepareResult, error) {
	copyID := opts.CopyID
	if copyID == "" {
		copyID = fmt.Sprintf("%s-%s", rel.Name, randHex(4))
	}
	timeoutSec := opts.TimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = 60
	}
	prepCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSec+20)*time.Second)
	defer cancel()

	stream, err := dr.Distributor.StartCheck(prepCtx, api.CopyCheck{
		ID:          copyID,
		Backend:     "altmount",
		Pieces:      rel.Pieces,
		Extras:      rel.Extras,
		FirstPieces: rel.FirstPieces,
		Episodes:    rel.EpisodeCount,
	})
	if err != nil {
		return PrepareResult{CopyID: copyID}, err
	}
	defer stream.Close()

	res := PrepareResult{CopyID: copyID}
	type uploadOutcome struct {
		sub SubmitResult
		err error
		end time.Time
	}
	var uploadCh chan uploadOutcome
	var uploadStart time.Time

	for {
		ev, err := stream.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return res, fmt.Errorf("read check stream for %s: %w", copyID, err)
		}
		res.Events = append(res.Events, ev)

		switch ev.Type {
		case api.EventSend:
			res.SentToAltMount = true
			uploadStart = time.Now()
			uploadCh = make(chan uploadOutcome, 1)
			uploadName := uniqueUploadName(rel, copyID)
			go func() {
				sub, serr := dr.AltMount.SubmitNZB(prepCtx, rel.NZB, uploadName, timeoutSec, opts.Season, opts.Episode)
				uploadCh <- uploadOutcome{sub: sub, err: serr, end: time.Now()}
			}()

		case api.EventGate:
			gateTime := time.Now()
			res.Outcome = api.EventGate
			if uploadCh == nil {
				return res, fmt.Errorf("gate opened without prior send event for %s", copyID)
			}
			up := <-uploadCh
			if up.err != nil {
				return res, fmt.Errorf("altmount submit failed after gate: %w", up.err)
			}
			res.AltMountStatus = up.sub.StatusCode
			res.QueueID = up.sub.QueueID
			res.VideoPath = up.sub.VideoPath
			res.AltMountReady = up.sub.StatusCode == 200 && up.sub.VideoPath != ""
			readyTime := gateTime
			if up.end.After(readyTime) {
				readyTime = up.end
			}
			res.UploadToReady = readyTime.Sub(uploadStart)
			if !res.AltMountReady {
				return res, fmt.Errorf("altmount did not return playable path (status=%d body=%s)",
					up.sub.StatusCode, up.sub.RawBody)
			}
			return res, nil

		case api.EventBad:
			refusalTime := time.Now()
			res.Outcome = api.EventBad
			res.Reason = ev.Reason
			if uploadCh != nil {
				up := <-uploadCh
				res.UploadDoneBeforeRefusal = !up.end.After(refusalTime)
				res.ReleaseAfterRefusal = up.end.Sub(refusalTime)
				res.AltMountStatus = up.sub.StatusCode
				res.QueueID = up.sub.QueueID
				res.VideoPath = up.sub.VideoPath
				res.AltMountReady = up.sub.StatusCode == 200 && up.sub.VideoPath != ""
			}
			return res, nil

		case api.EventSlow, api.EventIncomplete:
			res.Outcome = ev.Type
			res.Reason = ev.Reason
			if uploadCh != nil {
				up := <-uploadCh
				res.QueueID = up.sub.QueueID
				if res.QueueID != "" {
					dr.AltMount.CleanupQueue(ctx, res.QueueID)
				}
			}
			return res, nil
		}
	}
	return res, fmt.Errorf("check stream for %s ended without terminal event (events=%v)", copyID, res.Events)
}

func checkRange(ctx context.Context, am *AltMount, media films.MediaFile, videoPath string, offset, length int64) (StreamResult, error) {
	if offset < 0 {
		offset = 0
	}
	if offset+length > media.Size {
		length = media.Size - offset
	}
	if length <= 0 {
		return StreamResult{}, nil
	}
	sr, err := am.StreamRange(ctx, videoPath, offset, offset+length-1)
	if err != nil {
		return sr, fmt.Errorf("stream [%d:%d): %w", offset, offset+length, err)
	}
	if sr.StatusCode != 200 && sr.StatusCode != 206 {
		return sr, fmt.Errorf("stream [%d:%d): unexpected HTTP %d", offset, offset+length, sr.StatusCode)
	}
	want := films.ExpectedBytes(media.Seed, offset, length)
	if !bytes.Equal(sr.Data, want) {
		return sr, fmt.Errorf("byte mismatch at [%d:%d): got %d bytes, want %d bytes",
			offset, offset+length, len(sr.Data), len(want))
	}
	return sr, nil
}

// VerifyRanges checks the start, the end, every volume edge, and 50 random places against the byte oracle.
func (dr *Driver) VerifyRanges(ctx context.Context, t *testing.T, media films.MediaFile, videoPath string, rngSeed uint64) {
	t.Helper()
	const (
		endWindow    = 64 * 1024
		edgeHalf     = 16 * 1024
		randomWindow = 32 * 1024
	)

	// Start of the film.
	if _, err := checkRange(ctx, dr.AltMount, media, videoPath, 0, min(int64(endWindow), media.Size)); err != nil {
		t.Fatalf("start check failed: %v", err)
	}

	// End of the film.
	endStart := max(int64(0), media.Size-endWindow)
	if _, err := checkRange(ctx, dr.AltMount, media, videoPath, endStart, media.Size-endStart); err != nil {
		t.Fatalf("end check failed: %v", err)
	}

	// Every volume edge, straddling the exact boundary.
	for i, edge := range media.VolumeEdges {
		lo := max(int64(0), edge-edgeHalf)
		hi := min(media.Size, edge+edgeHalf)
		if _, err := checkRange(ctx, dr.AltMount, media, videoPath, lo, hi-lo); err != nil {
			t.Fatalf("volume edge %d (offset %d) failed: %v", i, edge, err)
		}
	}

	// 50 random places across the film.
	rng := rand.New(rand.NewPCG(rngSeed, media.Seed^0x9e3779b97f4a7c15))
	for i := range 50 {
		off := rng.Int64N(media.Size)
		length := min(int64(randomWindow), media.Size-off)
		if _, err := checkRange(ctx, dr.AltMount, media, videoPath, off, length); err != nil {
			t.Fatalf("random place %d (offset %d, len %d) failed: %v", i, off, length, err)
		}
	}
}

// StreamSequential reads the full film sequentially in chunks, verifying every byte and returning throughput in MB/s.
func (dr *Driver) StreamSequential(ctx context.Context, media films.MediaFile, videoPath string) (float64, error) {
	const chunkSize int64 = 256 * 1024
	t0 := time.Now()
	var totalBytes int64
	for off := int64(0); off < media.Size; off += chunkSize {
		n := min(chunkSize, media.Size-off)
		sr, err := checkRange(ctx, dr.AltMount, media, videoPath, off, n)
		if err != nil {
			return 0, err
		}
		totalBytes += int64(len(sr.Data))
	}
	elapsed := time.Since(t0).Seconds()
	if elapsed <= 0 {
		return 0, nil
	}
	return float64(totalBytes) / (1024 * 1024) / elapsed, nil
}
