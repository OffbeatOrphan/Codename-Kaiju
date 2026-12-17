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

// olderVersionWrites is the whole of what a Version without the Distributor tells AltMount of the provider.
func olderVersionWrites(p *FakeProvider, user, pass string, connections int) map[string]any {
	return map[string]any{
		"host": p.Host, "port": p.Port, "username": user, "password": pass, "max_connections": connections,
		"tls": false, "insecure_tls": false, "enabled": true, "is_backup_provider": false,
	}
}

// An update from a Version without the Distributor, and back: AltMount has a provider with a host and a login of its own,
// and plays from it; it is given the Distributor's door in its place, and plays through that; then the older Version's
// own write gives it the provider again. Each film is at one of the two providers only, so it plays only with the right login.
func TestChangeOver(t *testing.T) {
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

	film := func(name string, seed uint64) *films.Release {
		return mustBuildRelease(t, films.Spec{Kind: films.KindRAR5Even, Name: name, Seed: seed, MediaSize: 2_400_000, NumVolumes: 4, PieceSize: 128_000})
	}
	before, through, after := film("Harbor.Before.2026.1080p", 2001), film("Harbor.Through.2026.1080p", 2002), film("Harbor.After.2026.1080p", 2003)
	dirs := map[*films.Release]string{before: t.TempDir(), through: t.TempDir()}
	dirs[after] = dirs[before]
	for rel, dir := range dirs {
		if err := rel.WriteFilms(dir); err != nil {
			t.Fatal(err)
		}
	}

	const oldUser, oldPass = "older-user", "older-pass"
	old, err := startFakeProviderOn(ctx, am.HostGateway, provBin, dirs[before], oldUser, oldPass, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Stop()
	direct := func(t *testing.T, rel *films.Release) {
		t.Helper()
		sub, err := am.SubmitNZB(ctx, rel.NZB, uniqueUploadName(rel, "direct"), 60, 0, 0)
		if err != nil || sub.StatusCode != 200 || sub.VideoPath == "" {
			t.Fatalf("AltMount did not open the film: %v (%d) %s", err, sub.StatusCode, sub.RawBody)
		}
		if _, err := (&Driver{AltMount: am}).StreamSequential(ctx, rel.Media[0], sub.VideoPath); err != nil {
			t.Fatal(err)
		}
	}

	if err := am.patchSection(ctx, "stremio", map[string]any{"stremio": map[string]any{"enabled": true}}); err != nil {
		t.Fatal(err)
	}
	if err := am.writeProvider(ctx, olderVersionWrites(old, oldUser, oldPass, 8)); err != nil {
		t.Fatal(err)
	}
	direct(t, before)
	id := am.providerID

	main, err := StartFakeProvider(ctx, provBin, dirs[through], providerUser, providerPass, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer main.Stop()
	dist, err := StartDistributor(ctx, distBin, filepath.Join(t.TempDir(), "s"), am.HostGateway)
	if err != nil {
		t.Fatal(err)
	}
	defer dist.Stop()
	told, err := dist.Configure(ctx, makeConfig(main.Host, main.Port, settings.Default()))
	if err != nil {
		t.Fatal(err)
	}
	if err := am.Configure(ctx, am.HostGateway, dist.AltMountPort, altmountUser, altmountPass, told.AltMountConnections); err != nil {
		t.Fatalf("the change-over: %v", err)
	}
	if am.providerID != id {
		t.Fatalf("the provider is now %s, want %s in its place", am.providerID, id)
	}
	dr := &Driver{Distributor: dist, AltMount: am}
	prep, err := dr.Prepare(ctx, through, PrepareOptions{})
	if err != nil || prep.Outcome != api.EventGate || !prep.AltMountReady {
		t.Fatalf("no film through the Distributor after the change-over: %v (%+v)", err, prep)
	}
	if err := dist.SetPlaying(ctx, prep.CopyID, true); err != nil {
		t.Fatal(err)
	}
	if _, err := dr.StreamSequential(ctx, through.Media[0], prep.VideoPath); err != nil {
		t.Fatal(err)
	}
	checkProviderPlan(t, ctx, "main", main)

	// One connection: what the older Version leaves AltMount of a small plan.
	if err := am.writeProvider(ctx, olderVersionWrites(old, oldUser, oldPass, 1)); err != nil {
		t.Fatalf("the way back: %v", err)
	}
	dist.Stop()
	direct(t, after)
}
