package upstream

import (
	"bufio"
	"bytes"
	"net"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"kaiju/distributor/internal/nntp"
)

// kind is what may share a connection's pipeline: STATs with STATs, and everything that brings a piece with its like.
type kind int

const (
	kindStat kind = iota
	kindPiece
	kinds
)

// request is one Submit on its way through the pool.
type request struct {
	nntp.Request
	kind    kind
	seq     uint64
	pending *nntp.Pending
	stop    func() bool // ends the watch on the caller's context

	// Guarded by the pool's lock.
	queued bool
	done   bool      // answered, or its asker has gone: what still comes for it is thrown away
	on     []*conn   // those it waits on: more than one when it was asked again because they went silent
	extra  []*conn   // those of them it was asked again on
	tries  int       // connections that ended, or refused to serve, with it unanswered
	since  time.Time // in the queue since
}

func (r *request) resolve(a nntp.Answer) {
	a.MsgID = r.MsgID
	r.pending.Resolve(a)
	if r.stop != nil {
		r.stop()
	}
}

// conn is one connection to the provider, logged in. One goroutine writes to it and another reads from it.
type conn struct {
	pool *Pool
	id   int64
	nc   net.Conn
	br   *bufio.Reader

	// Guarded by the pool's lock.
	inflight  []*request // in the order asked, which is the order of the answers
	urgency   [nntp.CheckAhead + 1]int
	kind      kind
	side      nntp.Side
	retiring  bool // takes no new work, and says QUIT once it has none
	quitting  bool
	closed    bool
	proven    bool      // it gave a good answer: the login really works
	late      bool      // within one run of the scheduler: silent for too long to be given more
	overdue   bool      // within one run of the scheduler: silent for so long that what waits on it is asked again
	held      bool      // within one run of the scheduler: no refill, somebody else waits for it
	idleSince time.Time // when its last answer was through
	busySince time.Time // when it last got work while it had none

	opened   time.Time
	lastByte atomic.Int64 // how long after opened the provider last sent something, in nanoseconds
	lastWall atomic.Int64 // the same by the clock on the wall, which goes on while the machine sleeps, in Unix nanoseconds
	unread   atomic.Int64 // requests written and not answered yet

	// What the writer has to do. Taken after the pool's lock, never before it.
	writeMu   sync.Mutex
	toWrite   []*request
	quitIn    time.Duration // say QUIT, and give the provider so long to hang up; 0: not yet
	stopWrite bool
	wake      chan struct{}
	written   chan struct{} // closed when the writer has ended
}

func newConn(p *Pool, id int64, nc net.Conn, br *bufio.Reader) *conn {
	now := time.Now()
	c := &conn{
		pool: p, id: id, nc: nc, br: br,
		opened: now, idleSince: now,
		wake:    make(chan struct{}, 1),
		written: make(chan struct{}),
	}
	c.lastWall.Store(now.UnixNano())
	return c
}

func (c *conn) usable() bool { return !c.retiring && !c.closed }

// hear notes that the provider sent something.
func (c *conn) hear() {
	now := time.Now()
	if now.Sub(c.heard()) >= shortSilence {
		c.pool.spokeAgain(c, now)
	}
	c.lastByte.Store(int64(now.Sub(c.opened)))
	c.lastWall.Store(now.UnixNano())
}

func (c *conn) heard() time.Time { return c.opened.Add(time.Duration(c.lastByte.Load())) }

// silentSince is when the connection that has work last gave a sign of life, or got the work if that was later.
func (c *conn) silentSince() time.Time {
	return latest(c.heard(), c.busySince)
}

func latest(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

// barred: the request may not go out on this connection.
func (c *conn) barred(r *request) bool { return c.id == r.NotOn || slices.Contains(r.on, c) }

// ahead: the connection is on check-ahead work, which never shares a pipeline with anything else.
func (c *conn) ahead() bool { return c.urgency[nntp.CheckAhead] > 0 }

// sendLocked puts a request into the connection's pipeline.
func (c *conn) sendLocked(r *request) {
	if len(c.inflight) == 0 {
		c.kind, c.side = r.kind, r.Side
		c.busySince = time.Now()
	}
	r.on = append(r.on, c)
	c.urgency[r.Priority]++
	c.inflight = append(c.inflight, r)
	c.tellWriter(func() { c.toWrite = append(c.toWrite, r) })
}

// doneLocked takes the answered request out of the pipeline.
func (c *conn) doneLocked() {
	r := c.inflight[0]
	c.urgency[r.Priority]--
	c.inflight = slices.Delete(c.inflight, 0, 1)
	c.leftLocked(r)
	c.idleSince = time.Now()
}

func (c *conn) leftLocked(r *request) {
	same := func(o *conn) bool { return o == c }
	r.on = slices.DeleteFunc(r.on, same)
	if slices.ContainsFunc(r.extra, same) {
		r.extra = slices.DeleteFunc(r.extra, same)
		c.pool.extras--
	}
}

// retireLocked lets the connection finish what it has, then say goodbye. Its place in the plan is free once the
// provider has hung up.
func (c *conn) retireLocked() { c.retireInLocked(quitTimeout) }

// retireInLocked gives the provider so long to hang up after the goodbye.
func (c *conn) retireInLocked(hangUp time.Duration) {
	c.retiring = true
	if len(c.inflight) == 0 && !c.quitting {
		c.quitting = true
		c.tellWriter(func() { c.quitIn = hangUp })
	}
}

func (c *conn) tellWriter(what func()) {
	c.writeMu.Lock()
	what()
	c.writeMu.Unlock()
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

func (c *conn) writeLoop() {
	defer close(c.written)
	var batch []*request
	var buf []byte
	for range c.wake {
		c.writeMu.Lock()
		stop := c.stopWrite
		if !stop {
			batch, c.toWrite = c.toWrite, batch[:0]
		}
		quitIn := c.quitIn
		c.writeMu.Unlock()
		if stop {
			return
		}
		if len(batch) > 0 {
			buf = buf[:0]
			for _, r := range batch {
				buf = append(buf, r.Verb...)
				buf = append(buf, " <"...)
				buf = append(buf, r.MsgID...)
				buf = append(buf, ">\r\n"...)
				r.pending.MarkSent(c.id)
				c.unread.Add(1)
			}
			clear(batch)
			if _, err := c.nc.Write(buf); err != nil {
				_ = c.nc.Close() // the reader sees it and hands the requests back
				return
			}
		}
		if quitIn > 0 {
			_ = c.nc.SetDeadline(time.Now().Add(quitIn))
			_, _ = c.nc.Write([]byte("QUIT\r\n"))
			return
		}
	}
}

func (c *conn) readLoop() {
	defer c.pool.wg.Done()
	c.readAnswers()
	c.pool.mu.Lock()
	c.closed = true
	c.pool.mu.Unlock()
	_ = c.nc.Close()
	c.tellWriter(func() { c.stopWrite = true })
	<-c.written
	c.pool.lost(c)
}

// readAnswers returns when the connection can be used no longer.
func (c *conn) readAnswers() {
	for {
		line, err := readLine(c.br)
		if err != nil {
			return
		}
		c.hear()
		r, keep, goOn := c.head()
		if !goOn {
			return
		}
		if r == nil {
			continue
		}
		code, ok := parseCode(line)
		if !ok {
			return // out of step: no answer that follows can be trusted
		}
		if !belongs(line, r.MsgID) {
			return
		}
		c.unread.Add(-1)
		r.pending.Progress()
		answer := nntp.Answer{Code: code, Conn: c.id}
		if !c.proven && (answer.Present() || answer.Missing()) { // only this goroutine changes it
			c.pool.prove(c)
		}
		var refused *loginError
		if code == 400 || code == 480 || code == 481 || code == 482 || code == 502 {
			refused = refusal(line, code)
		}
		if code == 220 || code == 221 || code == 222 {
			answer.Body, err = readBlock(c.br, int(c.pool.bodySize.Load()), keep, func() {
				c.hear()
				r.pending.Progress()
			})
			if err != nil {
				return
			}
			if n := len(answer.Body); n > readBufSize {
				c.pool.bodySize.Store(int64(n + n/64)) // a film's pieces are all about as long
			}
		}
		if c.pool.answered(c, r, answer, refused) {
			r.resolve(answer)
		}
	}
}

// belongs: the line names this piece, or none. An answer to another piece would go to the wrong asker, and so would
// every later one on the connection.
func belongs(line []byte, msgid string) bool {
	if line[0] != '2' {
		return true
	}
	words := bytes.Fields(line)
	if len(words) < 3 {
		return true
	}
	id, named := bytes.CutPrefix(words[2], []byte("<"))
	return !named || string(bytes.TrimSuffix(id, []byte(">"))) == msgid
}

// head is the request the next answer belongs to, and whether anybody still wants it. Without one (or before the first
// queued request has been written), only the goodbye after QUIT is in order: any other line says that the provider is
// about to hang up, and the connection gets no more work.
func (c *conn) head() (r *request, keep, goOn bool) {
	c.pool.mu.Lock()
	defer c.pool.mu.Unlock()
	if len(c.inflight) > 0 {
		if c.unread.Load() == 0 {
			c.closed = true
			return nil, false, false
		}
		return c.inflight[0], !c.inflight[0].done, true
	}
	if !c.quitting {
		c.closed = true
	}
	return nil, false, c.quitting
}
