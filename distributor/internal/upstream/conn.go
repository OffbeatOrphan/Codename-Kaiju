package upstream

import (
	"bufio"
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
	queued    bool
	cancelled bool
	tries     int
	since     time.Time // in the queue since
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
	held      bool      // within one run of the scheduler: no refill, somebody else waits for it
	idleSince time.Time // when its last answer was through
	busySince time.Time // when it last got work while it had none

	opened   time.Time
	lastByte atomic.Int64 // how long after opened the provider last sent something, in nanoseconds

	// What the writer has to do. Taken after the pool's lock, never before it.
	writeMu   sync.Mutex
	toWrite   []*request
	sayQuit   bool
	stopWrite bool
	wake      chan struct{}
	written   chan struct{} // closed when the writer has ended
}

func newConn(p *Pool, id int64, nc net.Conn, br *bufio.Reader) *conn {
	now := time.Now()
	return &conn{
		pool: p, id: id, nc: nc, br: br,
		opened: now, idleSince: now,
		wake:    make(chan struct{}, 1),
		written: make(chan struct{}),
	}
}

func (c *conn) usable() bool { return !c.retiring && !c.closed }

// ahead: the connection is on check-ahead work, which never shares a pipeline with anything else.
func (c *conn) ahead() bool { return c.urgency[nntp.CheckAhead] > 0 }

// sendLocked puts a request into the connection's pipeline.
func (c *conn) sendLocked(r *request) {
	if len(c.inflight) == 0 {
		c.kind, c.side = r.kind, r.Side
		c.busySince = time.Now()
	}
	r.tries++
	c.urgency[r.Priority]++
	c.inflight = append(c.inflight, r)
	c.tellWriter(func() { c.toWrite = append(c.toWrite, r) })
}

// doneLocked takes the answered request out of the pipeline.
func (c *conn) doneLocked() {
	c.urgency[c.inflight[0].Priority]--
	c.inflight = slices.Delete(c.inflight, 0, 1)
	c.idleSince = time.Now()
}

// retireLocked lets the connection finish what it has, then say goodbye. Its place in the plan is free once the
// provider has hung up.
func (c *conn) retireLocked() {
	c.retiring = true
	if len(c.inflight) == 0 && !c.quitting {
		c.quitting = true
		c.tellWriter(func() { c.sayQuit = true })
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
		quit := c.sayQuit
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
			}
			clear(batch)
			if _, err := c.nc.Write(buf); err != nil {
				_ = c.nc.Close() // the reader sees it and hands the requests back
				return
			}
		}
		if quit {
			_ = c.nc.SetDeadline(time.Now().Add(quitTimeout))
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
		c.lastByte.Store(int64(time.Since(c.opened)))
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
		r.pending.Progress()
		answer := nntp.Answer{Code: code, Conn: c.id}
		if code == 220 || code == 221 || code == 222 {
			answer.Body, err = readBlock(c.br, int(c.pool.bodySize.Load()), keep, func() {
				c.lastByte.Store(int64(time.Since(c.opened)))
				r.pending.Progress()
			})
			if err != nil {
				return
			}
			if n := len(answer.Body); n > readBufSize {
				c.pool.bodySize.Store(int64(n + n/64)) // a film's pieces are all about as long
			}
		}
		c.pool.answered(c, code)
		if keep {
			r.resolve(answer)
		}
	}
}

// head is the request the next answer belongs to, and whether anybody still wants it. Without one (or before the first
// queued request has been written), only the goodbye after QUIT is in order: any other line says that the provider is
// about to hang up, and the connection gets no more work.
func (c *conn) head() (r *request, keep, goOn bool) {
	c.pool.mu.Lock()
	defer c.pool.mu.Unlock()
	if len(c.inflight) > 0 {
		if c.inflight[0].pending.Conn() != c.id {
			c.closed = true
			return nil, false, false
		}
		return c.inflight[0], !c.inflight[0].cancelled, true
	}
	if !c.quitting {
		c.closed = true
	}
	return nil, false, c.quitting
}
