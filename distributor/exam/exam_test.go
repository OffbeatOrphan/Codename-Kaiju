//go:build exam

package exam

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"kaiju/distributor/exam/films"
	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/settings"
)

func buildBinaries(t *testing.T) (distBin, provBin string) {
	t.Helper()
	distBin = os.Getenv("DISTRIBUTOR_BIN")
	provBin = os.Getenv("FAKEPROVIDER_BIN")
	binDir := t.TempDir()
	modRoot := filepath.Clean("..")

	if distBin == "" {
		distBin = filepath.Join(binDir, "kaiju-distributor")
		cmd := exec.Command("go", "build", "-o", distBin, "./cmd/kaiju-distributor")
		cmd.Dir = modRoot
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("build kaiju-distributor: %v\n%s", err, string(out))
		}
	}
	if provBin == "" {
		provBin = filepath.Join(binDir, "fakeprovider")
		cmd := exec.Command("go", "build", "-o", provBin, "./cmd/fakeprovider")
		cmd.Dir = modRoot
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("build fakeprovider: %v\n%s", err, string(out))
		}
	}
	return distBin, provBin
}

func mustBuildRelease(t *testing.T, spec films.Spec) *films.Release {
	t.Helper()
	rel, err := films.Build(spec)
	if err != nil {
		t.Fatalf("build release %s (%s): %v", spec.Name, spec.Kind, err)
	}
	return rel
}

func checkProviderPlan(t *testing.T, ctx context.Context, name string, fp *FakeProvider) ProviderStats {
	t.Helper()
	st, err := fp.Stats(ctx)
	if err != nil {
		t.Errorf("%s fakeprovider stats failed: %v", name, err)
		return ProviderStats{}
	}
	if st.PeakConnections <= 0 {
		t.Errorf("%s fakeprovider saw 0 peak connections; exam did not reach provider", name)
	}
	if st.PeakConnections > examPlan {
		t.Errorf("%s fakeprovider peak connections %d exceeded plan %d", name, st.PeakConnections, examPlan)
	}
	return st
}

func TestExam(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()

	distBin, provBin := buildBinaries(t)

	image, err := altmountImageFromCompose(repoComposePath())
	if err != nil {
		t.Fatalf("read AltMount image from docker-compose.yml: %v", err)
	}
	t.Logf("pinned AltMount image: %s", image)

	// Positive control: what the last step looks for is what AltMount v0.4.0 logs when a 502 makes it drop its server.
	dropped, err := ProbeDropLog(ctx, image)
	if err != nil {
		t.Fatalf("AltMount 502 log positive control failed: %v", err)
	}
	t.Logf("502 positive control: %d log lines tell of the drop, the first: %s", len(dropped), dropped[0])

	am, err := StartAltMount(ctx, image)
	if err != nil {
		t.Fatalf("start AltMount: %v", err)
	}
	defer am.Stop()

	// Build all non-fault releases up front and populate the main fakeprovider folder.
	// plain_mkv is 16 MB so the printed MB/s measures sustained streaming rather than small-file setup.
	kindReleases := []struct {
		label   string
		rel     *films.Release
		season  int
		episode int
		mediaIx int
	}{
		{
			label: "plain_mkv",
			rel: mustBuildRelease(t, films.Spec{
				Kind: films.KindPlainMKV, Name: "Copper.Sky.2026.1080p",
				Seed: 1001, MediaSize: 16_000_000, PieceSize: 256_000,
			}),
		},
		{
			label: "rar5_even",
			rel: mustBuildRelease(t, films.Spec{
				Kind: films.KindRAR5Even, Name: "Iron.Harbor.2026.1080p",
				Seed: 1002, MediaSize: 2_400_000, NumVolumes: 4, PieceSize: 128_000,
			}),
		},
		{
			label: "rar5_odd",
			rel: mustBuildRelease(t, films.Spec{
				Kind: films.KindRAR5Odd, Name: "Salt.Clock.2026.1080p",
				Seed: 1003, MediaSize: 2_111_117, NumVolumes: 4, PieceSize: 99_991,
			}),
		},
		{
			label: "rar4",
			rel: mustBuildRelease(t, films.Spec{
				Kind: films.KindRAR4, Name: "Velvet.Rail.2026.1080p",
				Seed: 1004, MediaSize: 2_200_000, NumVolumes: 3, PieceSize: 128_000,
			}),
		},
		{
			label: "7z_plain",
			rel: mustBuildRelease(t, films.Spec{
				Kind: films.Kind7zPlain, Name: "Quiet.Kiln.2026.1080p",
				Seed: 1005, MediaSize: 1_600_000, PieceSize: 128_000,
			}),
		},
		{
			label: "7z_password",
			rel: mustBuildRelease(t, films.Spec{
				Kind: films.Kind7zPassword, Name: "Amber.Bridge.2026.1080p",
				Seed: 1006, MediaSize: 1_600_000, PieceSize: 128_000, Password: "exam-secret-7z",
			}),
		},
		{
			label: "rar5_season_pack",
			rel: mustBuildRelease(t, films.Spec{
				Kind: films.KindRAR5SeasonPack, Name: "Glass.Lantern.S01.1080p",
				Seed: 1007, MediaSize: 1_000_000, NumVolumes: 4, PieceSize: 128_000, EpisodeCount: 3,
			}),
			season:  1,
			episode: 2,
			mediaIx: 1,
		},
	}

	extrasRel := mustBuildRelease(t, films.Spec{
		Kind: films.KindRAR5Extras, Name: "Paper.Anchor.2026.1080p",
		Seed: 1010, MediaSize: 2_000_000, NumVolumes: 4, PieceSize: 100_000,
	})

	twoFilmA := mustBuildRelease(t, films.Spec{
		Kind: films.KindPlainMKV, Name: "North.Pier.2026.1080p",
		Seed: 1020, MediaSize: 4_000_000, PieceSize: 128_000,
	})
	twoFilmB := mustBuildRelease(t, films.Spec{
		Kind: films.KindRAR5Even, Name: "South.Pier.2026.1080p",
		Seed: 1021, MediaSize: 4_000_000, NumVolumes: 4, PieceSize: 128_000,
	})
	skipFilm := mustBuildRelease(t, films.Spec{
		Kind: films.KindRAR5Odd, Name: "Cedar.Watch.2026.1080p",
		Seed: 1022, MediaSize: 4_000_000, NumVolumes: 4, PieceSize: 128_000,
	})

	mainFilmsDir := t.TempDir()
	allReleases := []*films.Release{extrasRel, twoFilmA, twoFilmB, skipFilm}
	for _, kr := range kindReleases {
		allReleases = append(allReleases, kr.rel)
	}
	for _, rel := range allReleases {
		if err := rel.WriteFilms(mainFilmsDir); err != nil {
			t.Fatalf("write films for %s: %v", rel.Name, err)
		}
	}

	mainProv, err := StartFakeProvider(ctx, provBin, mainFilmsDir, providerUser, providerPass, nil)
	if err != nil {
		t.Fatalf("start main fakeprovider: %v", err)
	}
	defer mainProv.Stop()

	providerPorts := []int{mainProv.Port}

	sockDir := t.TempDir()
	dist, err := StartDistributor(ctx, distBin, filepath.Join(sockDir, "distributor.sock"), am.HostGateway)
	if err != nil {
		t.Fatalf("start kaiju-distributor: %v", err)
	}
	defer dist.Stop()

	defaultSet := settings.Default()
	told, err := dist.Configure(ctx, makeConfig(mainProv.Host, mainProv.Port, defaultSet))
	if err != nil {
		t.Fatalf("configure distributor: %v", err)
	}
	if err := am.Configure(ctx, am.HostGateway, dist.AltMountPort, altmountUser, altmountPass, told.AltMountConnections); err != nil {
		t.Fatalf("configure AltMount: %v", err)
	}

	dr := &Driver{Distributor: dist, AltMount: am}

	// 1. Each kind of release plays byte-for-byte (start, end, 50 random places, every volume edge).
	t.Run("ReleaseKinds", func(t *testing.T) {
		for i, kr := range kindReleases {
			t.Run(kr.label, func(t *testing.T) {
				prep, err := dr.Prepare(ctx, kr.rel, PrepareOptions{
					Season:  kr.season,
					Episode: kr.episode,
				})
				if err != nil {
					t.Fatalf("prepare %s: %v", kr.label, err)
				}
				if prep.Outcome != api.EventGate || !prep.AltMountReady {
					t.Fatalf("prepare %s did not open gate: %+v", kr.label, prep)
				}
				defer func() {
					_ = dist.SetPlaying(ctx, prep.CopyID, false)
					_ = dist.Forget(ctx, prep.CopyID)
					am.CleanupQueue(ctx, prep.QueueID)
				}()

				if err := dist.SetPlaying(ctx, prep.CopyID, true); err != nil {
					t.Fatalf("set playing: %v", err)
				}
				media := kr.rel.Media[kr.mediaIx]
				dr.VerifyRanges(ctx, t, media, prep.VideoPath, uint64(2000+i))
				mbps, err := dr.StreamSequential(ctx, media, prep.VideoPath)
				if err != nil {
					t.Fatalf("sequential stream %s: %v", kr.label, err)
				}
				t.Logf("%s: upload->ready=%v, stream=%.2f MB/s (size=%d B, volume_edges=%d)",
					kr.label, prep.UploadToReady.Round(time.Millisecond), mbps, media.Size, len(media.VolumeEdges))
			})
		}
	})

	// 2. Pieces listed past a file's end must not stall AltMount and must play byte-for-byte.
	t.Run("ExtrasPastEnd", func(t *testing.T) {
		prep, err := dr.Prepare(ctx, extrasRel, PrepareOptions{TimeoutSec: 15})
		if err != nil {
			t.Fatalf("prepare extras release: %v", err)
		}
		if prep.Outcome != api.EventGate || !prep.AltMountReady {
			t.Fatalf("extras release did not open gate: %+v", prep)
		}
		defer func() {
			_ = dist.SetPlaying(ctx, prep.CopyID, false)
			_ = dist.Forget(ctx, prep.CopyID)
			am.CleanupQueue(ctx, prep.QueueID)
		}()
		if prep.UploadToReady > 5*time.Second {
			t.Fatalf("extras release stalled for %v (>5s), suggesting past-end search", prep.UploadToReady)
		}

		if err := dist.SetPlaying(ctx, prep.CopyID, true); err != nil {
			t.Fatalf("set playing: %v", err)
		}
		media := extrasRel.Media[0]
		dr.VerifyRanges(ctx, t, media, prep.VideoPath, 3001)
		mbps, err := dr.StreamSequential(ctx, media, prep.VideoPath)
		if err != nil {
			t.Fatalf("sequential stream extras release: %v", err)
		}
		t.Logf("extras_past_end: upload->ready=%v, stream=%.2f MB/s (extras=%d)",
			prep.UploadToReady.Round(time.Millisecond), mbps, len(extrasRel.Extras))
	})

	// 3. One missing piece: really sent to AltMount at send, caught by gate (never played),
	// and AltMount lets go within 2 s of refusal regardless of whether ready or 430 arrives first.
	t.Run("MissingPiece", func(t *testing.T) {
		// ~702 pieces (<= gate_threshold 750, > 2*send_threshold 600): index 1 falls strictly between
		// send sample indices 0 and 2/3, so send always succeeds and the post-send gate always hits 430.
		missingRel := mustBuildRelease(t, films.Spec{
			Kind: films.KindRAR5Odd, Name: "Broken.Compass.2026.1080p",
			Seed: 1011, MediaSize: 5_600_000, NumVolumes: 6, PieceSize: 8_000,
			MissingIndices: []int{1},
		})
		allReleases = append(allReleases, missingRel)
		if len(missingRel.Pieces) < 600 || len(missingRel.Pieces) > defaultSet.GateThreshold {
			t.Fatalf("expected 600..%d pieces for missing-piece layout, got %d", defaultSet.GateThreshold, len(missingRel.Pieces))
		}

		missingDir := t.TempDir()
		if err := missingRel.WriteFilms(missingDir); err != nil {
			t.Fatalf("write missing release: %v", err)
		}
		// Delay the missing piece by 0.5 s (typical provider 430 latency) so AltMount has started importing.
		missingProv, err := StartFakeProvider(ctx, provBin, missingDir, providerUser, providerPass, &ProviderFaults{
			PerArticleDelaySec: map[string]float64{missingRel.Missing[0]: 0.5},
		})
		if err != nil {
			t.Fatalf("start missing-piece fakeprovider: %v", err)
		}
		providerPorts = append(providerPorts, missingProv.Port)
		defer func() {
			checkProviderPlan(t, ctx, "missing_piece", missingProv)
			missingProv.Stop()
			_, _ = dist.Configure(ctx, makeConfig(mainProv.Host, mainProv.Port, defaultSet))
		}()

		if _, err := dist.Configure(ctx, makeConfig(missingProv.Host, missingProv.Port, defaultSet)); err != nil {
			t.Fatalf("reconfigure distributor for missing piece: %v", err)
		}

		prep, err := dr.Prepare(ctx, missingRel, PrepareOptions{TimeoutSec: 30})
		if err != nil {
			t.Fatalf("prepare missing-piece release: %v", err)
		}
		defer func() {
			_ = dist.Forget(ctx, prep.CopyID)
			am.CleanupQueue(ctx, prep.QueueID)
		}()

		if prep.Outcome != api.EventBad {
			t.Fatalf("expected bad outcome for missing piece, got %+v", prep)
		}
		if !prep.SentToAltMount {
			t.Fatalf("missing piece was caught before send; AltMount never received the copy (events=%v)", prep.Events)
		}

		switch {
		case !prep.AltMountReady && !prep.UploadDoneBeforeRefusal:
			// Refusal arrived while AltMount was still importing; AltMount must abort within 2 s.
			t.Logf("missing_piece: refused mid-import; AltMount let go in %v (HTTP %d)",
				prep.ReleaseAfterRefusal.Round(time.Millisecond), prep.AltMountStatus)
			if prep.ReleaseAfterRefusal < 0 || prep.ReleaseAfterRefusal > 2*time.Second {
				t.Fatalf("AltMount took %v to let go after refusal (want 0..2s)", prep.ReleaseAfterRefusal)
			}
		case !prep.AltMountReady && prep.UploadDoneBeforeRefusal:
			// AltMount itself hit 430 and failed slightly before the gate's bad event arrived.
			t.Logf("missing_piece: AltMount already rejected copy before bad event (HTTP %d)", prep.AltMountStatus)
		default:
			// AltMount finished importing before the 430 arrived (allowed with 1% sampling + held first pieces).
			// Driver did not open/play it; probe the middle of volume 0 (not in FirstPieces, so uncached)
			// and confirm AltMount lets go of the refused copy within 2 s.
			probeOff := missingRel.Media[0].Size / 12
			probeStart := time.Now()
			sr, serr := am.StreamRange(ctx, prep.VideoPath, probeOff, probeOff+4095)
			probeElapsed := time.Since(probeStart)
			t.Logf("missing_piece: AltMount answered 200 before 430; refused-path probe ended in %v (status=%d bytes=%d err=%v)",
				probeElapsed.Round(time.Millisecond), sr.StatusCode, len(sr.Data), serr)
			if serr == nil && (sr.StatusCode == 200 || sr.StatusCode == 206) && len(sr.Data) > 0 {
				t.Fatalf("refused copy served %d bytes on uncached offset %d", len(sr.Data), probeOff)
			}
			if probeElapsed > 2*time.Second {
				t.Fatalf("AltMount held refused path for %v (>2s)", probeElapsed)
			}
		}
	})

	// 4. Late pieces (delayed past AltMount's 2 s attempt window).
	t.Run("LatePieces", func(t *testing.T) {
		lateRel := mustBuildRelease(t, films.Spec{
			Kind: films.KindPlainMKV, Name: "Late.Tide.2026.1080p",
			Seed: 1030, MediaSize: 2_000_000, PieceSize: 128_000,
		})
		allReleases = append(allReleases, lateRel)
		lateDir := t.TempDir()
		if err := lateRel.WriteFilms(lateDir); err != nil {
			t.Fatalf("write late release: %v", err)
		}
		lateA := lateRel.Pieces[4]
		lateB := lateRel.Pieces[10]
		lateProv, err := StartFakeProvider(ctx, provBin, lateDir, providerUser, providerPass, &ProviderFaults{
			PerArticleDelaySec: map[string]float64{
				lateA: 2.4,
				lateB: 2.4,
			},
		})
		if err != nil {
			t.Fatalf("start late fakeprovider: %v", err)
		}
		providerPorts = append(providerPorts, lateProv.Port)
		defer func() {
			checkProviderPlan(t, ctx, "late_pieces", lateProv)
			lateProv.Stop()
			_, _ = dist.Configure(ctx, makeConfig(mainProv.Host, mainProv.Port, defaultSet))
		}()

		if _, err := dist.Configure(ctx, makeConfig(lateProv.Host, lateProv.Port, defaultSet)); err != nil {
			t.Fatalf("reconfigure distributor for late pieces: %v", err)
		}

		prep, err := dr.Prepare(ctx, lateRel, PrepareOptions{})
		if err != nil {
			t.Fatalf("prepare late release: %v", err)
		}
		if prep.Outcome != api.EventGate || !prep.AltMountReady {
			t.Fatalf("late release did not open gate: %+v", prep)
		}
		defer func() {
			_ = dist.SetPlaying(ctx, prep.CopyID, false)
			_ = dist.Forget(ctx, prep.CopyID)
			am.CleanupQueue(ctx, prep.QueueID)
		}()

		if err := dist.SetPlaying(ctx, prep.CopyID, true); err != nil {
			t.Fatalf("set playing: %v", err)
		}
		media := lateRel.Media[0]
		mbps, err := dr.StreamSequential(ctx, media, prep.VideoPath)
		if err != nil {
			t.Fatalf("sequential stream late release: %v", err)
		}
		dr.VerifyRanges(ctx, t, media, prep.VideoPath, 4001)
		t.Logf("late_pieces: upload->ready=%v, stream=%.2f MB/s",
			prep.UploadToReady.Round(time.Millisecond), mbps)
	})

	// 5. A provider connection dropped in the middle of a film.
	t.Run("DroppedConnectionMidFilm", func(t *testing.T) {
		dropRel := mustBuildRelease(t, films.Spec{
			Kind: films.KindPlainMKV, Name: "Split.Cable.2026.1080p",
			Seed: 1031, MediaSize: 3_000_000, PieceSize: 128_000,
		})
		allReleases = append(allReleases, dropRel)
		dropDir := t.TempDir()
		if err := dropRel.WriteFilms(dropDir); err != nil {
			t.Fatalf("write drop release: %v", err)
		}
		dropPiece := dropRel.Pieces[len(dropRel.Pieces)/2]
		dropProv, err := StartFakeProvider(ctx, provBin, dropDir, providerUser, providerPass, &ProviderFaults{
			DisconnectMidBody: map[string]int{dropPiece: 32_768},
		})
		if err != nil {
			t.Fatalf("start drop fakeprovider: %v", err)
		}
		providerPorts = append(providerPorts, dropProv.Port)
		defer func() {
			checkProviderPlan(t, ctx, "dropped_mid_film", dropProv)
			dropProv.Stop()
			_, _ = dist.Configure(ctx, makeConfig(mainProv.Host, mainProv.Port, defaultSet))
		}()

		if _, err := dist.Configure(ctx, makeConfig(dropProv.Host, dropProv.Port, defaultSet)); err != nil {
			t.Fatalf("reconfigure distributor for mid-film drop: %v", err)
		}

		beforeHealth, err := dist.Health(ctx)
		if err != nil {
			t.Fatalf("read distributor health before drop: %v", err)
		}

		prep, err := dr.Prepare(ctx, dropRel, PrepareOptions{})
		if err != nil {
			t.Fatalf("prepare drop release: %v", err)
		}
		if prep.Outcome != api.EventGate || !prep.AltMountReady {
			t.Fatalf("drop release did not open gate: %+v", prep)
		}
		defer func() {
			_ = dist.SetPlaying(ctx, prep.CopyID, false)
			_ = dist.Forget(ctx, prep.CopyID)
			am.CleanupQueue(ctx, prep.QueueID)
		}()

		if err := dist.SetPlaying(ctx, prep.CopyID, true); err != nil {
			t.Fatalf("set playing: %v", err)
		}
		media := dropRel.Media[0]
		mbps, err := dr.StreamSequential(ctx, media, prep.VideoPath)
		if err != nil {
			t.Fatalf("sequential stream after mid-body drop: %v", err)
		}
		dr.VerifyRanges(ctx, t, media, prep.VideoPath, 5001)

		afterHealth, err := dist.Health(ctx)
		if err != nil {
			t.Fatalf("read distributor health after drop: %v", err)
		}
		if afterHealth.Pool.Drops <= beforeHealth.Pool.Drops {
			t.Fatalf("distributor Pool.Drops did not increase (before=%d, after=%d); drop fault did not fire",
				beforeHealth.Pool.Drops, afterHealth.Pool.Drops)
		}
		st, err := dropProv.Stats(ctx)
		if err != nil {
			t.Fatalf("read drop fakeprovider stats: %v", err)
		}
		if st.BodyCounts[dropPiece] < 2 {
			t.Fatalf("expected >=2 BODY requests on dropped piece, got %d (body_counts len=%d)",
				st.BodyCounts[dropPiece], len(st.BodyCounts))
		}
		t.Logf("dropped_mid_film: upload->ready=%v, stream=%.2f MB/s, drops=%d, piece_bodies=%d",
			prep.UploadToReady.Round(time.Millisecond), mbps,
			afterHealth.Pool.Drops-beforeHealth.Pool.Drops, st.BodyCounts[dropPiece])
	})

	// 6. Two films at once.
	t.Run("TwoFilmsAtOnce", func(t *testing.T) {
		prepA, err := dr.Prepare(ctx, twoFilmA, PrepareOptions{})
		if err != nil || prepA.Outcome != api.EventGate {
			t.Fatalf("prepare film A: %v (%+v)", err, prepA)
		}
		defer func() {
			_ = dist.SetPlaying(ctx, prepA.CopyID, false)
			_ = dist.Forget(ctx, prepA.CopyID)
			am.CleanupQueue(ctx, prepA.QueueID)
		}()

		prepB, err := dr.Prepare(ctx, twoFilmB, PrepareOptions{})
		if err != nil || prepB.Outcome != api.EventGate {
			t.Fatalf("prepare film B: %v (%+v)", err, prepB)
		}
		defer func() {
			_ = dist.SetPlaying(ctx, prepB.CopyID, false)
			_ = dist.Forget(ctx, prepB.CopyID)
			am.CleanupQueue(ctx, prepB.QueueID)
		}()

		if err := dist.SetPlaying(ctx, prepA.CopyID, true); err != nil {
			t.Fatalf("set playing A: %v", err)
		}
		if err := dist.SetPlaying(ctx, prepB.CopyID, true); err != nil {
			t.Fatalf("set playing B: %v", err)
		}

		var wg sync.WaitGroup
		var mbpsA, mbpsB float64
		var errA, errB error
		wg.Add(2)
		go func() {
			defer wg.Done()
			mbpsA, errA = dr.StreamSequential(ctx, twoFilmA.Media[0], prepA.VideoPath)
		}()
		go func() {
			defer wg.Done()
			mbpsB, errB = dr.StreamSequential(ctx, twoFilmB.Media[0], prepB.VideoPath)
		}()
		wg.Wait()
		if errA != nil {
			t.Fatalf("concurrent film A failed: %v", errA)
		}
		if errB != nil {
			t.Fatalf("concurrent film B failed: %v", errB)
		}
		t.Logf("two_films_at_once: A(upload->ready=%v, %.2f MB/s) B(upload->ready=%v, %.2f MB/s)",
			prepA.UploadToReady.Round(time.Millisecond), mbpsA,
			prepB.UploadToReady.Round(time.Millisecond), mbpsB)
	})

	// 7. Skipping around (start, end, every volume edge, and 50 random jumps).
	t.Run("SkippingAround", func(t *testing.T) {
		prep, err := dr.Prepare(ctx, skipFilm, PrepareOptions{})
		if err != nil || prep.Outcome != api.EventGate {
			t.Fatalf("prepare skip film: %v (%+v)", err, prep)
		}
		defer func() {
			_ = dist.SetPlaying(ctx, prep.CopyID, false)
			_ = dist.Forget(ctx, prep.CopyID)
			am.CleanupQueue(ctx, prep.QueueID)
		}()
		if err := dist.SetPlaying(ctx, prep.CopyID, true); err != nil {
			t.Fatalf("set playing: %v", err)
		}

		t0 := time.Now()
		media := skipFilm.Media[0]
		dr.VerifyRanges(ctx, t, media, prep.VideoPath, 7001)
		t.Logf("skipping_around: upload->ready=%v, 50+ random/edge seeks verified in %v",
			prep.UploadToReady.Round(time.Millisecond), time.Since(t0).Round(time.Millisecond))
	})

	// 8. Final invariant: plan never passed at the provider.
	provStats := checkProviderPlan(t, ctx, "main", mainProv)
	health, err := dist.Health(ctx)
	if err != nil {
		t.Fatalf("read distributor health: %v", err)
	}
	if health.Pool.Peak > examPlan {
		t.Fatalf("distributor reported peak connections %d > plan %d", health.Pool.Peak, examPlan)
	}
	t.Logf("provider plan invariant OK: provider_peak=%d, distributor_peak=%d, plan=%d (total_stats=%d, total_bodies=%d)",
		provStats.PeakConnections, health.Pool.Peak, examPlan, provStats.TotalStats, provStats.TotalBodies)

	// 9. Final invariant: AltMount is never seen to drop its server in its log.
	if err := am.AssertNeverDroppedServer(ctx); err != nil {
		t.Fatalf("%v", err)
	}

	// 10. Final invariant: Distributor logs never leak logins, passwords, provider hosts, or piece IDs.
	distOut := dist.Output()
	forbidden := []string{
		providerUser, providerPass,
		altmountUser, altmountPass,
		kaijuUser, kaijuPass,
	}
	for _, port := range providerPorts {
		forbidden = append(forbidden, fmt.Sprintf("127.0.0.1:%d", port))
	}
	for _, tok := range forbidden {
		if strings.Contains(distOut, tok) {
			t.Fatalf("distributor output leaked sensitive value %q", tok)
		}
	}
	for _, rel := range allReleases {
		for _, mid := range rel.Pieces {
			if strings.Contains(distOut, mid) {
				t.Fatalf("distributor output leaked piece Message-ID")
			}
		}
		for _, mid := range rel.Extras {
			if strings.Contains(distOut, mid) {
				t.Fatalf("distributor output leaked extra Message-ID")
			}
		}
	}
}
