// Package api is what Codename: Kaiju and the Distributor say to each other: JSON over HTTP on a unix socket only Codename: Kaiju can open.
package api

import (
	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/settings"
)

// Config is the body of PUT /v1/config: the whole of it each time. Nothing of it is ever logged or given back.
type Config struct {
	Provider nntp.Provider     `json:"provider"`
	Plan     int               `json:"plan_connections"`
	Settings settings.Settings `json:"settings"`
	// Backends are the logins the two NNTP doors ask for, by backend name ("altmount", "kaiju").
	Backends map[string]Login `json:"backends"`
}

type Login struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

// Configured is the answer of PUT /v1/config, 200: what AltMount is to be told.
type Configured struct {
	// AltMountConnections is how many connections AltMount opens to its door: its share of the plan, 2 at least.
	AltMountConnections int `json:"altmount_connections"`
}

// Health is the answer of GET /v1/health.
type Health struct {
	Configured bool            `json:"configured"`
	Pool       nntp.PoolStatus `json:"pool"`
	Playing    bool            `json:"playing"`
	Copies     int             `json:"copies"`
}

// LoginTest is the answer of POST /v1/login-test (its body is an nntp.Provider).
type LoginTest struct {
	OK      bool   `json:"ok"`
	Code    int    `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
}

// CopyCheck is the body of POST /v1/copies: register a copy and check it. The answer is one Event a line until the
// check ends; closing the request stops the check and leaves the copy registered.
type CopyCheck struct {
	ID          string   `json:"id"`
	Backend     string   `json:"backend"`
	Pieces      []string `json:"pieces"`
	Extras      []string `json:"extras,omitempty"`
	FirstPieces []string `json:"first_pieces,omitempty"`
	Episodes    int      `json:"episodes,omitempty"`
	// Restore registers the copy as it stood before the Distributor was started again, without checking it: 204.
	Restore *Standing `json:"restore,omitempty"`
}

// Standing is what Codename: Kaiju remembers of a copy for a Distributor that was started again. Playing starts the
// check ahead, as POST /v1/copies/{id}/playing does.
type Standing struct {
	Verified bool `json:"verified,omitempty"`
	Refused  bool `json:"refused,omitempty"`
	Playing  bool `json:"playing,omitempty"`
}

// Event types of a copy's check, in the order they can come: at most one "send", then one that ends it.
const (
	EventSend       = "send"       // SendThreshold pieces are there: hand the copy to AltMount
	EventGate       = "gate"       // the end: GateThreshold pieces and every first piece are there: it may play
	EventBad        = "bad"        // the end: the provider said 430 for a piece: dead. The copy is refused already
	EventSlow       = "slow"       // the end: not at SendThreshold in SlowCopy: gives way, not dead
	EventIncomplete = "incomplete" // the end: the provider could not answer: gives way, not dead
)

// Event is one line of a check's answer.
type Event struct {
	Type   string `json:"type"`
	Yes    int    `json:"yes"`
	Asked  int    `json:"asked"`
	MS     int64  `json:"ms"`
	Reason string `json:"reason,omitempty"` // missing_430, first_piece_430, provider_error, ...
}

// Playing is the body of POST /v1/copies/{id}/playing. While a copy plays it goes first, and the rest of it is checked ahead.
type Playing struct {
	Playing bool `json:"playing"`
}

// Answered is the answer of GET /v1/copies/{id}: how the backend's asks for the copy's pieces went while it did not play.
type Answered struct {
	// Unanswered: it was told to try again later for a piece, or a body that was promised did not come, or an answer is
	// overdue. A copy it failed says nothing of the copy then, and one it has ready may hold wrong sizes.
	Unanswered bool `json:"unanswered"`
	// Late: an answer came after its attempt had ended. It asks again itself, but may give up.
	Late bool `json:"late"`
	// Missing: the provider said 430 for one of the copy's own pieces.
	Missing bool `json:"missing"`
}

// Notice is one line of GET /v1/notices, which stays open: what check-ahead found in a playing copy.
type Notice struct {
	Type    string `json:"type"` // "hole": pieces ahead are missing; "big_hole": settings.BigHolePieces or more in a row
	Copy    string `json:"copy"`
	Missing int    `json:"missing"` // missing in the copy so far
	// At is the place of the hole's first piece among the copy's pieces, Of how many there are.
	At int `json:"at"`
	Of int `json:"of"`
}

// The other calls: POST /v1/copies/{id}/refuse and DELETE /v1/copies/{id}, both without a body, answer 204 (404 for a
// copy not registered). Every error answers {"error": "..."} in plain words, without a login or a host in it.
type Error struct {
	Error string `json:"error"`
}

// LiveSnapshot is the answer of GET /v1/live: connection split and bucketed piece state per copy.
// It never contains Message-IDs, logins, passwords, or provider hosts.
type LiveSnapshot struct {
	Plan   int            `json:"plan"`
	Open   int            `json:"open"`
	Busy   int            `json:"busy"`
	ByCopy map[string]int `json:"by_copy"`
	Other  int            `json:"other"`
	Copies []LiveCopy     `json:"copies"`
}

// LiveCopy is a bucketed summary of one registered copy's pieces.
// Each character in Buckets is: '0' unchecked, '1' checked by gate, '2' checked ahead, '3' read/playing, '4' missing (430).
type LiveCopy struct {
	ID         string `json:"id"`
	Backend    string `json:"backend,omitempty"`
	Playing    bool   `json:"playing"`
	Total      int    `json:"total"`
	Checked    int    `json:"checked"`
	Ahead      int    `json:"ahead"`
	Read       int    `json:"read"`
	Missing    int    `json:"missing"`
	PlayBucket int    `json:"play_bucket"`
	AheadBkt   int    `json:"ahead_bucket"`
	Buckets    string `json:"buckets"`
}
