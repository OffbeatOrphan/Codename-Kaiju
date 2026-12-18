// Package copies keeps what the Distributor knows about each copy Codename: Kaiju told it of, apart for each backend: which pieces
// are its own, whether it passed its check, was refused, or plays, and the real pieces held ready for the backend.
package copies

import (
	"slices"
	"sync"
)

// Copy is one copy as Codename: Kaiju registered it.
type Copy struct {
	ID string
	// Pieces are the Message-IDs of the film, in file order. Extras are pieces listed past a file's end: never vouched for.
	Pieces, Extras []string
	// FirstPieces are the first pieces of every volume or file, handed to the backend as real bytes.
	FirstPieces []string
	// Episodes is how many episodes a whole-season pack holds; 1 otherwise.
	Episodes int
}

// State is a copy's standing.
type State struct {
	// Verified: SendThreshold pieces were there, so the backend's own STATs of its pieces are answered "yes".
	Verified bool
	// Refused: every request for its pieces is answered 430.
	Refused bool
	// Playing: its requests go first.
	Playing bool
	// Unanswered: while it did not play, the backend was left without an answer for one of its pieces: it was told to try
	// again later, a body that was promised did not come, or an answer is overdue now (Overdue). What the backend made of
	// the copy then proves nothing of it.
	Unanswered bool
	// Late: an answer for one of its pieces came after the backend's attempt had ended, which asks again itself.
	Late bool
}

type entry struct {
	copy    Copy
	state   State
	overdue map[string]bool // pieces
}

func (e *entry) standing() State {
	s := e.state
	s.Unanswered = s.Unanswered || len(e.overdue) > 0
	return s
}

// Registry is one backend's copies. All its methods may be called from anywhere at once.
type Registry struct {
	mu      sync.RWMutex
	copies  map[string]*entry
	owner   map[string]string // piece -> copy ID
	extra   map[string]bool
	first   map[string]bool // a first piece of the copy that owns it
	missing map[string]bool
	held    map[string][]byte
	refused chan struct{}

	readings map[string]*reading // bodies under way for Codename: Kaiju itself (Body)
	loose    []loose             // bodies read of pieces no copy holds, oldest first
}

func NewRegistry() *Registry {
	return &Registry{copies: map[string]*entry{}, owner: map[string]string{}, extra: map[string]bool{}, first: map[string]bool{}, missing: map[string]bool{},
		held: map[string][]byte{}, refused: make(chan struct{}), readings: map[string]*reading{}}
}

// Register adds a copy, or puts a new one in the place of one with the same ID. A piece two copies share is the later one's.
// The first pieces held of the one before it, or read before there was a copy (Body), are the new one's.
func (r *Registry) Register(c Copy) {
	r.mu.Lock()
	defer r.mu.Unlock()
	before := map[string][]byte{}
	for _, m := range c.FirstPieces {
		if body := r.held[m]; body != nil {
			before[m] = body
		}
	}
	r.forget(c.ID)
	r.copies[c.ID] = &entry{copy: c, overdue: map[string]bool{}}
	for _, m := range c.Pieces {
		r.owner[m] = c.ID
	}
	for _, m := range c.Extras {
		r.owner[m] = c.ID
		r.extra[m] = true
	}
	for _, m := range slices.Concat(c.Pieces, c.Extras) {
		delete(r.first, m)
	}
	for _, m := range c.FirstPieces {
		if r.owner[m] != c.ID {
			continue
		}
		r.first[m] = true
		if body := before[m]; body != nil {
			r.held[m] = body
		}
	}
	r.takeLooseLocked(c.ID)
}

// Forget drops a copy, its held pieces and what was remembered of them.
func (r *Registry) Forget(id string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.forget(id)
}

func (r *Registry) forget(id string) {
	e := r.copies[id]
	if e == nil {
		return
	}
	for _, list := range [][]string{e.copy.Pieces, e.copy.Extras} {
		for _, m := range list {
			if r.owner[m] == id {
				delete(r.owner, m)
				delete(r.extra, m)
				delete(r.first, m)
				delete(r.missing, m)
				delete(r.held, m)
			}
		}
	}
	delete(r.copies, id)
}

// Set changes a copy's standing; false when there is no such copy.
func (r *Registry) Set(id string, change func(*State)) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	e := r.copies[id]
	if e == nil {
		return false
	}
	was := e.state.Refused
	change(&e.state)
	if e.state.Refused && !was {
		close(r.refused)
		r.refused = make(chan struct{})
	}
	return true
}

// Refusals is closed at the next refusal of any copy: look again at what you wait for, and ask for a new one first.
func (r *Registry) Refusals() <-chan struct{} {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.refused
}

// Get is a copy and its standing.
func (r *Registry) Get(id string) (Copy, State, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if e := r.copies[id]; e != nil {
		return e.copy, e.standing(), true
	}
	return Copy{}, State{}, false
}

// Piece is what is known of one piece.
type Piece struct {
	CopyID  string // "" when no copy holds it
	State   State
	Extra   bool   // listed past a file's end
	Missing bool   // the provider said 430 before
	Held    []byte // its real bytes as nntp.Answer.Body, or nil
}

// Piece looks one Message-ID up.
func (r *Registry) Piece(msgid string) Piece {
	r.mu.RLock()
	defer r.mu.RUnlock()
	p := Piece{CopyID: r.owner[msgid], Extra: r.extra[msgid], Missing: r.missing[msgid], Held: r.held[msgid]}
	if e := r.copies[p.CopyID]; e != nil {
		p.State = e.standing()
	}
	return p
}

// MarkMissing remembers the provider's own 430 for a piece of a registered copy, and for no other.
func (r *Registry) MarkMissing(msgid string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.owner[msgid] != "" {
		r.missing[msgid] = true
	}
}

// Unanswered and Late note it of the copy the piece belongs to, unless that plays.
func (r *Registry) Unanswered(msgid string) { r.note(msgid, func(s *State) { s.Unanswered = true }) }
func (r *Registry) Late(msgid string)       { r.note(msgid, func(s *State) { s.Late = true }) }

func (r *Registry) note(msgid string, change func(*State)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if e := r.copies[r.owner[msgid]]; e != nil && !e.state.Playing {
		change(&e.state)
	}
}

// Overdue notes that the backend's attempt for a piece passed without an answer, unless its copy plays. It counts as
// unanswered until the piece is answered.
func (r *Registry) Overdue(msgid string, overdue bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	e := r.copies[r.owner[msgid]]
	switch {
	case e == nil:
	case overdue && !e.state.Playing:
		e.overdue[msgid] = true
	case !overdue:
		delete(e.overdue, msgid)
	}
}

// LacksPiece: the provider said 430 for one of the copy's own pieces.
func (r *Registry) LacksPiece(id string) bool {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for m := range r.missing {
		if r.owner[m] == id && !r.extra[m] {
			return true
		}
	}
	return false
}

// Hold keeps a piece's real bytes (as nntp.Answer.Body) ready for the backend, while its copy is registered; false when
// no copy holds the piece.
func (r *Registry) Hold(msgid string, body []byte) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.owner[msgid] == "" {
		return false
	}
	r.held[msgid] = body
	return true
}

// Playing: some copy plays.
func (r *Registry) Playing() bool {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, e := range r.copies {
		if e.state.Playing {
			return true
		}
	}
	return false
}
