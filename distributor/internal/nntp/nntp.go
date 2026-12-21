// Package nntp holds the words every part of the Distributor shares: a request for a piece, its answer, and the pool
// that gets one from the provider. Message-IDs are written without their angle brackets everywhere in this program.
package nntp

import (
	"context"
	"sync"
	"time"
)

// Priority orders the work on the one shared pool: a lower number goes first.
type Priority int

const (
	Playback   Priority = iota // a playing film's pieces
	Prepare                    // what AltMount reads to prepare a copy, and the first pieces Codename: Kaiju hands it
	Check                      // Codename: Kaiju's own checks
	CheckAhead                 // the rest of a playing film, on spare connections only
)

// Side is whose share of the plan a request counts against.
type Side int

const (
	KaijuSide Side = iota
	AltMountSide
)

// Verb is what is asked of the provider.
type Verb string

const (
	STAT    Verb = "STAT"
	HEAD    Verb = "HEAD"
	BODY    Verb = "BODY"
	ARTICLE Verb = "ARTICLE"
)

// Request is one question to the provider about one piece.
type Request struct {
	Verb     Verb
	MsgID    string
	Priority Priority
	Side     Side
	// CopyID optionally attributes the request to an opaque copy ID for live connection-split telemetry.
	CopyID string
	// NotOn, when not 0, is a provider connection this request may not go out on (a late piece asked again).
	NotOn int64
}

// Answer is what the provider said. Code is its NNTP code, or 0 when there was none (Reason says why: "timeout",
// "disconnect", "cancelled", "login", "closed").
type Answer struct {
	Code   int
	MsgID  string
	Conn   int64
	Reason string
	// Body is the answer's lines as they came, dot-stuffed, ending in ".\r\n"; nil for STAT and for a refusal. It is
	// shared by everyone who waited for it: never write to it.
	Body []byte
}

// Present: the provider has the piece.
func (a Answer) Present() bool { return a.Code >= 220 && a.Code <= 223 }

// Missing: the provider said it does not have the piece (430, and only 430). Nothing else ever counts as missing.
func (a Answer) Missing() bool { return a.Code == 430 }

// Pending is a request under way. The pool fills it in; who asked reads it.
type Pending struct {
	mu       sync.Mutex
	conn     int64
	activity time.Time
	sent     chan struct{}
	done     chan struct{}
	answer   Answer
}

// NewPending is a request not sent yet.
func NewPending() *Pending {
	return &Pending{sent: make(chan struct{}), done: make(chan struct{})}
}

// MarkSent: the request went out on this provider connection (again, after a dropped one).
func (p *Pending) MarkSent(conn int64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.conn, p.activity = conn, time.Now()
	select {
	case <-p.sent:
	default:
		close(p.sent)
	}
}

// Progress: bytes of its answer came.
func (p *Pending) Progress() {
	p.mu.Lock()
	p.activity = time.Now()
	p.mu.Unlock()
}

// Resolve ends the request; a second Resolve does nothing.
func (p *Pending) Resolve(a Answer) {
	p.mu.Lock()
	defer p.mu.Unlock()
	select {
	case <-p.done:
	default:
		p.answer = a
		close(p.done)
	}
}

// Sent is closed once the request is on the wire. Done is closed once Answer may be read.
func (p *Pending) Sent() <-chan struct{} { return p.sent }
func (p *Pending) Done() <-chan struct{} { return p.done }

// Answer is the provider's answer; read it only after Done.
func (p *Pending) Answer() Answer { return p.answer }

// Conn is the provider connection it went out on (0 before that). LastActivity is when it went out or last got bytes.
func (p *Pending) Conn() int64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.conn
}
func (p *Pending) LastActivity() time.Time {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.activity
}

// Provider is the Usenet server and login. Its String never shows the login.
type Provider struct {
	Host      string `json:"host"`
	Port      int    `json:"port"`
	TLS       bool   `json:"tls"`
	VerifyTLS bool   `json:"verify_tls"`
	Username  string `json:"username"`
	Password  string `json:"password"`
}

func (p Provider) String() string   { return "provider (details hidden)" }
func (p Provider) GoString() string { return p.String() }

// PoolStatus is what the pool holds now.
type PoolStatus struct {
	Plan     int `json:"plan"`
	Open     int `json:"open"`
	Busy     int `json:"busy"`
	Peak     int `json:"peak"`
	Waiting  int `json:"waiting"`
	Playback int `json:"playback"`
	Prepare  int `json:"prepare"`
	Check    int `json:"check"`
	Drops    int `json:"drops"`
	// LoginError is the provider's last refusal of the login in plain words, "" when the last login worked.
	LoginError string `json:"login_error,omitempty"`
}

// Upstream is the one pool of provider connections.
type Upstream interface {
	// Submit asks at once and never blocks. Ending ctx gives the request up: it resolves with Reason "cancelled", and an
	// answer already on its way is read and thrown away, so the connection stays in step.
	Submit(ctx context.Context, r Request) *Pending
	Status() PoolStatus
}

// Wait is Submit's answer, or a "cancelled" one when ctx ends first.
func Wait(ctx context.Context, p *Pending) Answer {
	select {
	case <-p.Done():
		return p.Answer()
	case <-ctx.Done():
		select {
		case <-p.Done():
			return p.Answer()
		default:
			return Answer{Reason: "cancelled"}
		}
	}
}
