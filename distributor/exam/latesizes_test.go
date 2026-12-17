//go:build exam

package exam

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"kaiju/distributor/exam/films"
	"kaiju/distributor/internal/api"
	"kaiju/distributor/internal/settings"
)

// AltMount reads the size of every part of a 7z set from the part's last piece, and asks for that once. A part whose last
// piece comes late still gets its real size; one whose last piece does not come at all is known of.
func TestLastPiecesOfManyParts(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	distBin, provBin := buildBinaries(t)
	image, err := altmountImageFromCompose(repoComposePath())
	if err != nil {
		t.Fatal(err)
	}
	am, err := StartAltMount(ctx, image)
	if err != nil {
		t.Fatalf("start AltMount: %v", err)
	}
	defer am.Stop()

	set := func(name string, seed uint64) (*films.Release, []string) {
		rel := mustBuildRelease(t, films.Spec{Kind: films.Kind7zPassword, Name: name, Seed: seed, MediaSize: 12_000_000,
			NumVolumes: 30, PieceSize: 64_000, Password: "exam-secret-7z"})
		var last []string
		for _, f := range rel.Files[10:16] {
			last = append(last, f.MsgIDs[len(f.MsgIDs)-1])
		}
		return rel, last
	}
	// run prepares the set with these faults at the provider.
	run := func(t *testing.T, rel *films.Release, faults *ProviderFaults) (*Driver, PrepareResult, error) {
		dir := t.TempDir()
		if err := rel.WriteFilms(dir); err != nil {
			t.Fatal(err)
		}
		prov, err := StartFakeProvider(ctx, provBin, dir, providerUser, providerPass, faults)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(prov.Stop)
		dist, err := StartDistributor(ctx, distBin, filepath.Join(t.TempDir(), "s"), am.HostGateway)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(dist.Stop)
		told, err := dist.Configure(ctx, makeConfig(prov.Host, prov.Port, settings.Default()))
		if err != nil {
			t.Fatal(err)
		}
		if err := am.Configure(ctx, am.HostGateway, dist.AltMountPort, altmountUser, altmountPass, told.AltMountConnections); err != nil {
			t.Fatal(err)
		}
		dr := &Driver{Distributor: dist, AltMount: am}
		prep, err := dr.Prepare(ctx, rel, PrepareOptions{})
		return dr, prep, err
	}

	t.Run("late", func(t *testing.T) {
		rel, last := set("Slow.Orchard.2026.1080p", 3001)
		faults := &ProviderFaults{PerArticleDelaySec: map[string]float64{}}
		for _, m := range last {
			faults.PerArticleDelaySec[m] = 3
		}
		dr, prep, err := run(t, rel, faults)
		if err != nil || prep.Outcome != api.EventGate || !prep.AltMountReady {
			t.Fatalf("the set did not open: %v (%+v)", err, prep)
		}
		if said, err := dr.Distributor.Answered(ctx, prep.CopyID); err != nil || said.Unanswered || said.Missing {
			t.Fatalf("its answers: %+v %v", said, err)
		}
		if err := dr.Distributor.SetPlaying(ctx, prep.CopyID, true); err != nil {
			t.Fatal(err)
		}
		if _, err := dr.StreamSequential(ctx, rel.Media[0], prep.VideoPath); err != nil {
			t.Fatal(err)
		}
	})

	// AltMount goes on without the size of a part: a 7z set does not open then, and a plain film opens and is wrong.
	for name, kind := range map[string]films.Kind{"never, a set": films.Kind7zPassword, "never, a plain film": films.KindPlainMKV} {
		t.Run(name, func(t *testing.T) {
			rel, last := set("Silent.Orchard.2026.1080p", 3002)
			if kind == films.KindPlainMKV {
				rel = mustBuildRelease(t, films.Spec{Kind: kind, Name: "Silent.Meadow.2026.1080p", Seed: 3003, MediaSize: 2_000_000, PieceSize: 64_000})
				last = rel.Pieces[len(rel.Pieces)-1:]
			}
			dr, prep, err := run(t, rel, &ProviderFaults{DisconnectEveryBody: map[string]int{last[0]: 1000}})
			if prep.Outcome != api.EventGate || prep.AltMountReady != (kind == films.KindPlainMKV) {
				t.Fatalf("got %v (%+v)", err, prep)
			}
			if said, err := dr.Distributor.Answered(ctx, prep.CopyID); err != nil || !said.Unanswered || said.Missing {
				t.Fatalf("its answers: %+v %v, want unanswered", said, err)
			}
			if prep.AltMountReady {
				if _, err := checkRange(ctx, am, rel.Media[0], prep.VideoPath, 1_000_000, 64_000); err == nil {
					t.Fatal("the film is right: nothing to guard against")
				}
			}
		})
	}
}
