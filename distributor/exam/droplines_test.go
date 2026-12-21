package exam

import "testing"

// The lines of a drop are AltMount v0.4.0's own.
func TestDropLines(t *testing.T) {
	for line, want := range map[string]bool{
		// The STAT was under way when the BODY's 502 made it drop the server: no 502 is said.
		`{"level":"WARN","msg":"Retrying inconclusive fast-fail STATs","attempt":2,"remaining":1,"error":"nntp: all providers exhausted"}`:     true,
		`time=2026-12-20T16:09:08.643Z level=WARN msg="Retrying inconclusive fast-fail STATs" attempt=2 error="nntp: all providers exhausted"`: true,
		// Every request after the drop.
		`{"level":"WARN","msg":"Import stopped because verification was inconclusive","error":"1 segment(s) remained unverified after 3 attempts: nntp: no main providers"}`: true,
		`time=2026-12-20T16:09:08.744Z level=WARN msg="Retrying inconclusive fast-fail STATs" attempt=3 error="nntp: no main providers"`:                                     true,
		// It took the STAT's 502 first.
		`{"level":"WARN","msg":"Retrying inconclusive fast-fail STATs","error":"nntp: all providers exhausted: 172.18.0.1:4000+probe: nntp: 502 service unavailable"}`: true,

		// A request that failed while the server stayed.
		`{"level":"WARN","msg":"read failed","error":"nntp: all providers exhausted: 172.18.0.1:4000+exam: nntp: connection died"}`: false,
		`{"level":"INFO","msg":"Added NZB file to queue","component":"importer-service","queue_id":1}`:                              false,
	} {
		if got := len(dropLines([]string{line})) == 1; got != want {
			t.Errorf("dropLines(%s) = %v, want %v", line, got, want)
		}
	}
}
