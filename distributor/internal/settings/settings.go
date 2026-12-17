// Package settings holds the Distributor's and the gate's numbers: one place, with the values the tests ended on.
package settings

import (
	"encoding/json"
	"fmt"
	"time"
)

// Seconds is a length of time written in JSON as a number of seconds.
type Seconds float64

// D is the length as a time.Duration.
func (s Seconds) D() time.Duration { return time.Duration(float64(s) * float64(time.Second)) }

// Settings are the numbers that may be tuned. Codename: Kaiju sends them whole; a field it leaves out keeps its default.
type Settings struct {
	// KaijuSharePct and AltMountSharePct split the plan when both sides want more than there is. An idle share is lent.
	KaijuSharePct    int `json:"kaiju_share_pct"`
	AltMountSharePct int `json:"altmount_share_pct"`
	// PieceInflight is how many BODY requests wait on one provider connection; StatInflight, how many STAT.
	PieceInflight int `json:"piece_inflight"`
	StatInflight  int `json:"stat_inflight"`

	// SendThreshold pieces answered "yes" send a copy to AltMount; GateThreshold open the gate (per episode of a whole-season pack).
	SendThreshold int `json:"send_threshold"`
	GateThreshold int `json:"gate_threshold"`
	// SlowCopy is how long a copy may take to reach SendThreshold before it gives way (not dead).
	SlowCopy Seconds `json:"slow_copy_sec"`
	// GateWait is how long the gate may stay shut after AltMount is ready. Codename: Kaiju keeps this clock.
	GateWait Seconds `json:"gate_wait_sec"`
	// RetryLate: a STAT on the wire this long is asked again on another connection, the first answer wins.
	RetryLate Seconds `json:"retry_late_sec"`
	// SilentProvider: with no byte from the provider this long, AltMount is answered 436, and what waits on that connection
	// may be asked on another too.
	SilentProvider Seconds `json:"silent_provider_sec"`

	// QuietZoneMS: no first byte of an answer goes out within this many ms of AltMount's 2 s attempt limit.
	QuietZoneMS int `json:"quiet_zone_ms"`
	// CheckAhead keeps checking the rest of the film while it plays; BigHolePieces missing in a row are a big hole.
	CheckAhead    bool `json:"check_ahead"`
	BigHolePieces int  `json:"big_hole_pieces"`
}

// Default is the set of values the tests ended on.
func Default() Settings {
	return Settings{
		KaijuSharePct: 60, AltMountSharePct: 40,
		PieceInflight: 4, StatInflight: 10,
		SendThreshold: 300, GateThreshold: 750,
		SlowCopy: 4.5, GateWait: 2, RetryLate: 0.5, SilentProvider: 2,
		QuietZoneMS: 120,
		CheckAhead:  true, BigHolePieces: 5,
	}
}

// UnmarshalJSON starts from the defaults, so a field left out keeps its default.
func (s *Settings) UnmarshalJSON(b []byte) error {
	type plain Settings
	p := plain(Default())
	if err := json.Unmarshal(b, &p); err != nil {
		return err
	}
	*s = Settings(p)
	return s.Validate()
}

// Validate says what is out of range.
func (s Settings) Validate() error {
	in := func(name string, v, lo, hi float64) error {
		if v < lo || v > hi {
			return fmt.Errorf("%s must be in %g..%g, got %g", name, lo, hi, v)
		}
		return nil
	}
	for _, err := range []error{
		in("kaiju_share_pct", float64(s.KaijuSharePct), 1, 99),
		in("altmount_share_pct", float64(s.AltMountSharePct), 1, float64(100-s.KaijuSharePct)),
		in("piece_inflight", float64(s.PieceInflight), 1, 20),
		in("stat_inflight", float64(s.StatInflight), 1, 100),
		in("gate_threshold", float64(s.GateThreshold), 300, 2000),
		in("send_threshold", float64(s.SendThreshold), 100, float64(s.GateThreshold)),
		in("slow_copy_sec", float64(s.SlowCopy), 1, 10),
		in("gate_wait_sec", float64(s.GateWait), 1, 10),
		in("retry_late_sec", float64(s.RetryLate), 0.1, 10),
		in("silent_provider_sec", float64(s.SilentProvider), 0.2, 30),
		in("quiet_zone_ms", float64(s.QuietZoneMS), 0, 500),
		in("big_hole_pieces", float64(s.BigHolePieces), 1, 100),
	} {
		if err != nil {
			return err
		}
	}
	return nil
}

// Split is each side's share of a plan of this many connections: at least 1 each, never over the plan together.
func (s Settings) Split(plan int) (kaiju, altmount int) {
	kaiju = max(1, plan*s.KaijuSharePct/100)
	altmount = max(1, plan*s.AltMountSharePct/100)
	if kaiju+altmount > plan {
		kaiju = max(1, plan-altmount)
	}
	return kaiju, altmount
}
