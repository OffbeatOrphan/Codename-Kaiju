//go:build e2e

package e2e

import (
	"net/http"
	"testing"
	"time"

	"kaiju/distributor/internal/fakeprovider"
)

// unscramble is Codename: Kaiju at its own door, reading first pieces as Unscramble does: one ask at a time on each of 12
// connections.
func (p *program) unscramble() *client {
	return &client{addr: p.kaiju, login: kaijuLogin, conns: 12, inflight: 1, attempt: altmountAttempt}
}

// setOf is a set of 60 parts of 5 pieces, and the places of the parts' first pieces.
func setOf(name string) (f *film, firsts []int) {
	f = newFilm(name, 300, 16*1024)
	for i := 0; i < len(f.ids); i += 5 {
		firsts = append(firsts, i)
	}
	return f, firsts
}

// bodies is how often the provider was asked for the bodies of these places.
func bodies(srv *fakeprovider.Server, f *film, which []int) (n int) {
	st := srv.Stats()
	for _, i := range which {
		n += st.Count("BODY", f.ids[i])
	}
	return n
}

// What Unscramble reads of a copy is AltMount's too, until the copy is forgotten.
func TestWhatUnscrambleReadIsNotDownloadedAgain(t *testing.T) {
	ctx := deadline(t)
	const plan = 20
	f, firsts := setOf("scrambled")
	srv := startProvider(t, fakeprovider.Options{MaxConnections: plan, AnswerDelay: 20 * time.Millisecond}, f)
	p := startProgram(t, ctx)
	p.configure(srv.Provider(), plan, patient())
	p.opensGate(copyOf(f, firsts...))

	if _, err := p.unscramble().read(ctx, f, firsts); err != nil {
		t.Fatal(err)
	}
	read := bodies(srv, f, firsts)
	if most := len(firsts) + 8; read > most { // the 8 the gate had under way when it opened
		t.Errorf("%d downloads for %d first pieces, want %d at most", read, len(firsts), most)
	}
	if _, err := p.client().read(ctx, f, firsts); err != nil {
		t.Fatal(err)
	}
	if again := bodies(srv, f, firsts) - read; again != 0 {
		t.Errorf("AltMount's import downloaded %d first pieces again", again)
	}
	p.call("DELETE", "/v1/copies/"+f.name, nil, http.StatusNoContent, nil)
	if _, err := p.client().read(ctx, f, firsts); err != nil {
		t.Fatal(err)
	}
	if again := bodies(srv, f, firsts) - read; again < len(firsts) {
		t.Errorf("%d of %d first pieces left memory with their copy", again, len(firsts))
	}
}

// The same when the copy is registered only after Unscramble read it, and when it is registered again.
func TestWhatUnscrambleReadServesACopyRegisteredLater(t *testing.T) {
	ctx := deadline(t)
	const plan = 20
	f, firsts := setOf("later")
	srv := startProvider(t, fakeprovider.Options{MaxConnections: plan}, f)
	p := startProgram(t, ctx)
	p.configure(srv.Provider(), plan, patient())
	if _, err := p.unscramble().read(ctx, f, firsts); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		p.opensGate(copyOf(f, firsts...))
		if _, err := p.client().read(ctx, f, firsts); err != nil {
			t.Fatal(err)
		}
	}
	if n := bodies(srv, f, firsts); n != len(firsts) {
		t.Errorf("%d downloads for %d first pieces, want each once", n, len(firsts))
	}
}

// Unscramble asks a piece the provider says is missing again, and that ask reaches the provider: a 430 can last a moment.
func TestAMissingFirstPieceIsAskedAgain(t *testing.T) {
	ctx := deadline(t)
	const plan = 20
	f, firsts := setOf("moment")
	srv := startProvider(t, fakeprovider.Options{MaxConnections: plan}, f)
	p := startProgram(t, ctx)
	p.configure(srv.Provider(), plan, patient())
	id := f.ids[firsts[7]]
	srv.SetFault(id, fakeprovider.Fault{Times: 2, BodyMissing: true})
	c, err := dialLogin(ctx, p.kaiju, kaijuLogin)
	if err != nil {
		t.Fatal(err)
	}
	defer c.raw.Close()
	for i, want := range []int{430, 430, 222} {
		code, err := c.ask("BODY <" + id + ">")
		if err != nil || code != want {
			t.Fatalf("ask %d was answered %d (%v), want %d", i+1, code, err, want)
		}
	}
	if _, err := c.body(); err != nil {
		t.Fatal(err)
	}
	p.opensGate(copyOf(f, firsts...)) // only now: the gate itself would refuse the copy for the 430
	if code := p.code("BODY <" + id + ">"); code != 222 {
		t.Errorf("AltMount was answered %d for a piece that is there", code)
	}
}
