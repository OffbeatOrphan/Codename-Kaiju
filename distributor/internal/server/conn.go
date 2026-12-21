package server

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"net"
	"strings"
	"time"

	"kaiju/distributor/internal/copies"
	"kaiju/distributor/internal/nntp"
	"kaiju/distributor/internal/settings"
)

var (
	replyGreeting     = []byte("200 Codename: Kaiju Distributor ready\r\n")
	replyBye          = []byte("205 bye\r\n")
	replyUserOK       = []byte("381 password required\r\n")
	replyAuthOK       = []byte("281 authentication accepted\r\n")
	replyAuthFailed   = []byte("481 authentication failed\r\n")
	replyModeReader   = []byte("200 reader mode\r\n")
	replyCapabilities = []byte("101 capabilities\r\nVERSION 2\r\nREADER\r\nAUTHINFO USER\r\n.\r\n")
	replyMissing430   = []byte("430 no such article\r\n")
	replyNoLogin480   = []byte("480 authentication required\r\n")
	replyTempFail436  = []byte("436 temporary failure, try again later\r\n")
	replyUnknownCmd   = []byte("500 command not recognized\r\n")
	replySyntaxErr    = []byte("501 syntax error\r\n")
)

// reply is one answer: its first line, written on its own, and the lines after it. body may be shared: never written to.
type reply struct {
	status []byte
	body   []byte
}

// slot is one command's place in the order of answers: rep is known at once, or it waits for the provider.
type slot struct {
	readAt  time.Time
	verb    nntp.Verb
	msgid   string
	rep     reply
	ask     *ask          // a guarded door's
	pending *nntp.Pending // the plain door's
	attempt *attempt      // a guarded door's BODY of a copy's piece
}

func (s *Server) serveConn(conn net.Conn, ds *doorState) {
	ctx, cancel := context.WithCancel(s.ctx)
	hangUp := func() {
		cancel()
		_ = conn.Close()
	}
	defer hangUp()

	if _, err := conn.Write(replyGreeting); err != nil {
		return
	}

	slots := make(chan slot, pipelineBuffer)
	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		ds.writeLoop(ctx, hangUp, conn, slots)
	}()
	if quit := s.readLoop(ctx, conn, ds, slots); !quit {
		hangUp() // at once: a client that only stopped sending could hold the writer
	}
	close(slots)
	<-writerDone
}

// readLoop turns each line into a slot, in order. It ends when the client is gone, or true at its QUIT.
func (s *Server) readLoop(ctx context.Context, conn net.Conn, ds *doorState, slots chan<- slot) (quit bool) {
	br := bufio.NewReaderSize(conn, 8192)
	var user string
	var hasUser, loggedIn bool
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			return false
		}
		sl := slot{readAt: time.Now()}
		cmd, rest := splitFirstWord(strings.TrimRight(line, "\r\n"))
		cmd = strings.ToUpper(cmd)
		arg, pass := splitFirstWord(rest)

		switch cmd {
		case "":
			continue

		case "QUIT":
			sl.rep.status = replyBye
			quit = true

		case "AUTHINFO":
			switch strings.ToUpper(arg) {
			case "USER":
				user, hasUser = pass, true
				sl.rep.status = replyUserOK
			case "PASS":
				loggedIn = hasUser && s.checkLogin(ds.door.Name, user, pass)
				user, hasUser = "", false
				sl.rep.status = replyAuthFailed
				if loggedIn {
					sl.rep.status = replyAuthOK
				}
			default:
				sl.rep.status = replyUnknownCmd
			}

		case "CAPABILITIES":
			sl.rep.status = replyCapabilities

		case "MODE":
			sl.rep.status = replyUnknownCmd
			if strings.EqualFold(arg, "READER") {
				sl.rep.status = replyModeReader
			}

		case "DATE":
			sl.rep.status = fmt.Appendf(nil, "111 %s\r\n", sl.readAt.UTC().Format("20060102150405"))

		case "GROUP", "STAT", "HEAD", "BODY", "ARTICLE":
			msgid := strings.Trim(arg, "<>")
			switch {
			case !loggedIn:
				sl.rep.status = replyNoLogin480
			case msgid == "":
				sl.rep.status = replySyntaxErr
			case cmd == "GROUP":
				sl.rep.status = fmt.Appendf(nil, "211 0 0 0 %s\r\n", arg)
			default:
				sl.verb, sl.msgid = nntp.Verb(cmd), msgid
				ds.ask(ctx, &sl)
			}

		default:
			sl.rep.status = replyUnknownCmd
		}

		slots <- sl // the writer takes them all, also once the client is gone
		if quit {
			return true
		}
	}
}

// ask gets a slot its answer: from memory, or from the provider.
func (d *doorState) ask(ctx context.Context, sl *slot) {
	if !d.door.Guards {
		req := nntp.Request{Verb: sl.verb, MsgID: sl.msgid, Priority: nntp.Check, Side: d.door.Side}
		if sl.verb != nntp.BODY || d.door.Copies == nil {
			sl.pending = d.srv.up.Submit(ctx, req)
			return
		}
		p := nntp.NewPending()
		sl.pending = p
		d.srv.wg.Go(func() { p.Resolve(d.door.Copies.Body(ctx, d.srv.up, req)) })
		return
	}
	if sl.verb == nntp.BODY {
		d.watch(sl)
	}
	p := d.piece(sl.msgid)
	switch {
	case p.State.Refused || p.Missing:
		sl.rep.status = replyMissing430
	case sl.verb == nntp.STAT && vouched(p):
		sl.rep.status = statusLine(nntp.STAT, sl.msgid)
	case sl.verb == nntp.BODY && p.Held != nil:
		sl.rep = reply{status: statusLine(nntp.BODY, sl.msgid), body: p.Held}
	case p.State.Playing:
		if sl.verb == nntp.BODY && d.door.Copies != nil {
			d.door.Copies.MarkPiece(p.CopyID, sl.msgid, copies.PieceRead)
		}
		sl.ask = d.join(sl.verb, sl.msgid, nntp.Playback, sl.readAt)
	default:
		sl.ask = d.join(sl.verb, sl.msgid, nntp.Prepare, sl.readAt)
	}
}

// writeLoop answers the slots in order. Once the client is gone it only gives up what is left of them.
func (d *doorState) writeLoop(ctx context.Context, hangUp func(), conn net.Conn, slots <-chan slot) {
	for sl := range slots {
		rep, how := d.reply(ctx, sl)
		d.note(sl, rep, how)
		if how == written && sl.ask != nil && rep.body == nil {
			d.taking(sl.ask)
		}
		wrote := how == gone || write(conn, rep) == nil
		if wrote && how != gone {
			d.answered(sl) // a promised body has a limit of its own (rest)
		}
		if wrote && how == begun {
			statusAt := time.Now()
			var body []byte
			if body, how = d.rest(ctx, sl); body != nil {
				_, err := conn.Write(body)
				wrote = err == nil
			} else if how != gone {
				if how != refused {
					d.unanswered(sl)
				}
				if sl.ask != nil {
					d.leave(sl.ask, how)
					sl.ask = nil
				}
				d.waitSilent(ctx, hangUp, slots, statusAt.Add(silentAfterStatus))
			}
		}
		if !wrote {
			how = gone
			hangUp()
		}
		if sl.ask != nil {
			d.leave(sl.ask, how)
		}
	}
}

// waitSilent keeps a connection whose promised body will not come silent until the client closes it, or the time is up. It
// takes the slots meanwhile: with their buffer full, readLoop would not see the client go.
func (d *doorState) waitSilent(ctx context.Context, hangUp func(), slots <-chan slot, until time.Time) {
	timer := time.NewTimer(time.Until(until))
	defer timer.Stop()
	for {
		select {
		case sl, ok := <-slots:
			if !ok {
				slots = nil
				continue
			}
			d.note(sl, reply{}, gone)
			if sl.ask != nil {
				d.leave(sl.ask, gone)
			}
		case <-ctx.Done():
			return
		case <-timer.C:
			hangUp()
			return
		}
	}
}

// note tells the copy of an answer that says nothing, or that comes after AltMount's attempt ended: before it goes out, so
// that it is known by the time AltMount gives the copy up for it.
func (d *doorState) note(sl slot, rep reply, how outcome) {
	if !d.door.Guards || d.door.Copies == nil || sl.msgid == "" || how == refused {
		return
	}
	late := time.Since(sl.readAt) >= altmountAttemptWindow
	if late {
		d.door.Copies.Late(sl.msgid)
	}
	// AltMount no longer hears the late answer of a line it asked again since.
	if how != gone && bytes.Equal(rep.status, replyTempFail436) && !(late && d.askedAgain(sl)) {
		d.unanswered(sl)
	}
}

// unanswered tells the copy that AltMount was left without an answer for this piece. A STAT it asks again itself.
func (d *doorState) unanswered(sl slot) {
	if d.door.Copies == nil {
		return
	}
	if sl.verb == nntp.STAT {
		d.door.Copies.Late(sl.msgid)
	} else {
		d.door.Copies.Unanswered(sl.msgid)
	}
}

// askedAgain: a later line asks for the same piece.
func (d *doorState) askedAgain(sl slot) bool {
	if sl.ask == nil {
		return false
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	return sl.ask.newest.After(sl.readAt)
}

// write sends the first line in a write of its own (Go sets TCP_NODELAY), then the rest.
func write(conn net.Conn, rep reply) error {
	if _, err := conn.Write(rep.status); err != nil || rep.body == nil {
		return err
	}
	_, err := conn.Write(rep.body)
	return err
}

// reply waits until a slot's answer is known and may go out.
func (d *doorState) reply(ctx context.Context, sl slot) (reply, outcome) {
	if !d.door.Guards {
		if sl.pending != nil {
			sl.rep = mapAnswer(sl.verb, sl.msgid, nntp.Wait(ctx, sl.pending))
		}
		if ctx.Err() != nil {
			return reply{}, gone
		}
		return sl.rep, written
	}
	for {
		rep, how := d.wait(ctx, sl)
		if how == gone || !d.holdQuietZone(ctx, sl.readAt) {
			return rep, how
		}
		// Time passed: the copy may be refused by now, or the answer here.
	}
}

// wait is a guarded slot's answer as soon as there is one: the provider's, 430 once its copy is refused, or 436 at the
// silent limit. For the BODY of a piece that is vouched for it is the status line alone, just before the quiet zone.
func (d *doorState) wait(ctx context.Context, sl slot) (reply, outcome) {
	for {
		refusals := d.refusals() // before the look at the copy, so no refusal slips in between
		if ctx.Err() != nil {
			return reply{}, gone
		}
		if sl.msgid != "" && d.piece(sl.msgid).State.Refused {
			return reply{status: replyMissing430}, refused
		}
		if sl.ask == nil {
			return sl.rep, written
		}

		d.mu.Lock()
		pending, heard := sl.ask.pending, d.lookLocked(sl.ask)
		done := isClosed(pending.Done()) // under the lock: one given up for a more urgent request is no answer
		d.mu.Unlock()
		if done {
			d.markMissing(sl.msgid, pending.Answer()) // before AltMount knows, so its next ask finds it
			return mapAnswer(sl.verb, sl.msgid, pending.Answer()), written
		}
		limit := d.silentLimit(sl.readAt, heard)
		early := sl.verb == nntp.BODY && vouched(d.piece(sl.msgid))
		if early {
			opens, _ := quietZone(d.srv.settings(), sl.readAt)
			limit = opens.Add(-beforeQuietZone)
		}
		left := time.Until(limit)
		if left <= 0 {
			if early && !d.askedAgain(sl) {
				return reply{status: statusLine(nntp.BODY, sl.msgid)}, begun
			}
			return reply{status: replyTempFail436}, toldWait
		}
		if left > resendLook {
			left -= resendLook
		}
		timer := time.NewTimer(left)
		select {
		case <-pending.Done():
		case <-refusals:
		case <-timer.C:
		case <-ctx.Done():
		}
		timer.Stop()
	}
}

// rest waits for the body of a slot whose status line went out, at most bodyAfterStatus. None: it will not come, and how
// says why.
func (d *doorState) rest(ctx context.Context, sl slot) (body []byte, how outcome) {
	timer := time.NewTimer(bodyAfterStatus)
	defer timer.Stop()
	for {
		refusals := d.refusals()
		if ctx.Err() != nil {
			return nil, gone
		}
		if d.piece(sl.msgid).State.Refused {
			return nil, refused
		}
		d.mu.Lock()
		pending := sl.ask.pending
		done := isClosed(pending.Done())
		d.mu.Unlock()
		if done {
			d.markMissing(sl.msgid, pending.Answer())
			return mapAnswer(sl.verb, sl.msgid, pending.Answer()).body, written
		}
		select {
		case <-pending.Done():
		case <-refusals:
		case <-timer.C:
			return nil, toldWait
		case <-ctx.Done():
		}
	}
}

// silentLimit is when a line read at readAt is answered 436, when the provider's last byte came at heard: never in the
// quiet zone, and before it unless bytes are actively arriving with a silence limit too short to pull forward.
func (d *doorState) silentLimit(readAt, heard time.Time) time.Time {
	from := readAt
	if heard.After(from) {
		from = heard
	}
	set := d.srv.settings()
	silent := set.SilentProvider.D()
	limit := from.Add(silent)
	if opens, shuts := quietZone(set, readAt); !limit.Before(opens) && limit.Before(shuts) {
		before := opens.Add(-beforeQuietZone)
		if !heard.After(readAt) || (silent > shuts.Sub(before) && before.Sub(from) >= silent/2) {
			return before
		}
	}
	return limit
}

// quietZone is when no answer to a line read at readAt may start to go out: around the end of AltMount's attempt.
func quietZone(set settings.Settings, readAt time.Time) (opens, shuts time.Time) {
	end := readAt.Add(altmountAttemptWindow)
	half := time.Duration(set.QuietZoneMS) * time.Millisecond
	if half == 0 {
		return end, end
	}
	return end.Add(-half), end.Add(half + afterQuietZone)
}

// holdQuietZone waits until the quiet zone is past when it is open now; false when it is not.
func (d *doorState) holdQuietZone(ctx context.Context, readAt time.Time) bool {
	opens, shuts := quietZone(d.srv.settings(), readAt)
	now := time.Now()
	if now.Before(opens) || !now.Before(shuts) {
		return false
	}
	timer := time.NewTimer(shuts.Sub(now))
	defer timer.Stop()
	select {
	case <-timer.C:
	case <-ctx.Done():
	}
	return true
}

// mapAnswer is what a provider's answer becomes: never a 502, and 430 only for its own 430.
func mapAnswer(verb nntp.Verb, msgid string, ans nntp.Answer) reply {
	switch {
	case !answers(verb, ans):
		return reply{status: replyTempFail436}
	case ans.Missing():
		return reply{status: replyMissing430}
	case verb == nntp.STAT:
		return reply{status: statusLine(verb, msgid)}
	}
	return reply{status: statusLine(verb, msgid), body: ans.Body}
}

func statusLine(verb nntp.Verb, msgid string) []byte {
	code := 222
	switch verb {
	case nntp.ARTICLE:
		code = 220
	case nntp.HEAD:
		code = 221
	case nntp.STAT:
		code = 223
	}
	return fmt.Appendf(nil, "%d 0 <%s>\r\n", code, msgid)
}

// splitFirstWord splits the first whitespace-delimited token and returns it along
// with the remainder after a single run of whitespace (preserving internal spaces).
func splitFirstWord(s string) (word, rest string) {
	s = strings.TrimLeft(s, " \t")
	if s == "" {
		return "", ""
	}
	i := strings.IndexAny(s, " \t")
	if i < 0 {
		return s, ""
	}
	return s[:i], strings.TrimLeft(s[i:], " \t")
}
