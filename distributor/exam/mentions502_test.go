//go:build exam

package exam

import "testing"

func TestMentions502(t *testing.T) {
	for line, want := range map[string]bool{
		`level=INFO msg="RAR analysis completed" duration_s=0.001120502 files_in_archive=3`: false,
		`level=INFO msg="done" duration_s=0.502 files=3`:                                    false,
		`level=INFO msg="read" bytes=1502 files=3`:                                          false,
		`level=DEBUG msg="not sent" path=/complete/Film.2026.kj-d8dea502 error="none"`:      false,
		`502 Too Many Connections`:                                                          true,
		`nntp: 502 access denied`:                                                           true,
		`level=ERROR error="all failed\n502 service unavailable"`:                           true,
		`dial failed (502: limit)`:                                                          true,
		`err="code=502"`:                                                                    true,
		`answered with code 502`:                                                            true,
		`status 502`:                                                                        true,
		`too many connections`:                                                              true,
	} {
		if got := mentions502(line); got != want {
			t.Errorf("mentions502(%q) = %v, want %v", line, got, want)
		}
	}
}
