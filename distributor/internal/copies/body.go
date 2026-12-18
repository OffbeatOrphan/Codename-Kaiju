package copies

import (
	"context"
	"slices"
	"time"

	"kaiju/distributor/internal/nntp"
)

const (
	// A body read while no copy holds its piece is kept this long for a copy registered after it, the newest looseMost
	// bytes of them: the first pieces of a set of 300 parts and more.
	looseFor  = time.Minute
	looseMost = 256 << 20
	// emptyBody is an answer without data: its end alone.
	emptyBody = ".\r\n"
)

// reading is a body under way from the provider, for everyone who waits for it.
type reading struct {
	waiters int // Registry.mu guards it
	cancel  context.CancelFunc
	done    chan struct{}
	answer  nntp.Answer // once done
}

// loose is a body no registered copy holds.
type loose struct {
	msgid string
	body  []byte
	at    time.Time
}

// Body reads a piece's body for Codename: Kaiju itself (the gate, Unscramble), so that a first piece is downloaded once:
// it is given from what is held, or by the download under way, else asked of up, and then held for the backend. A piece
// of a copy that is not one of its first is only asked for. A 430, or a body without data, goes to who waited for it and
// is not remembered here: who asks again asks the provider.
func (r *Registry) Body(ctx context.Context, up nntp.Upstream, req nntp.Request) nntp.Answer {
	req.Verb = nntp.BODY
	for {
		r.mu.Lock()
		if r.owner[req.MsgID] != "" && !r.first[req.MsgID] {
			r.mu.Unlock()
			return nntp.Wait(ctx, up.Submit(ctx, req))
		}
		if body := r.bodyLocked(req.MsgID); body != nil {
			r.mu.Unlock()
			return nntp.Answer{Code: 222, MsgID: req.MsgID, Body: body}
		}
		rd, joined := r.readings[req.MsgID]
		if !joined {
			rd = &reading{done: make(chan struct{})}
			r.readings[req.MsgID] = rd
		}
		rd.waiters++
		owned := r.owner[req.MsgID] != ""
		if joined {
			r.mu.Unlock()
		} else {
			var of context.Context
			of, rd.cancel = context.WithCancel(context.Background())
			r.mu.Unlock()
			p := up.Submit(of, req) // before Body can return: nothing is asked after its caller is done
			go r.follow(of, rd, p, req.MsgID, owned)
		}

		select {
		case <-rd.done:
		case <-ctx.Done():
			r.leave(req.MsgID, rd)
			return nntp.Answer{Reason: "cancelled"}
		}
		if ans := rd.answer; !joined || ans.Missing() || ans.Present() && ans.Body != nil {
			return ans
		}
		// The other's download failed, which says nothing of the piece: ask for it.
	}
}

// follow sees a download through, which goes on for as long as someone waits for it, and keeps what came. owned: a copy
// held the piece when it was asked for.
func (r *Registry) follow(ctx context.Context, rd *reading, p *nntp.Pending, msgid string, owned bool) {
	defer rd.cancel()
	ans := nntp.Wait(ctx, p)
	r.mu.Lock()
	if r.readings[msgid] == rd {
		delete(r.readings, msgid)
	}
	if ans.Present() && len(ans.Body) > len(emptyBody) {
		switch {
		case r.first[msgid]:
			r.held[msgid] = ans.Body
		case !owned && r.owner[msgid] == "":
			r.keepLooseLocked(msgid, ans.Body)
		}
	}
	r.mu.Unlock()
	rd.answer = ans
	close(rd.done)
}

func (r *Registry) leave(msgid string, rd *reading) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if rd.waiters--; rd.waiters > 0 {
		return
	}
	if r.readings[msgid] == rd {
		delete(r.readings, msgid) // given up: the next to ask starts anew
	}
	rd.cancel()
}

// bodyLocked is a piece's body in memory, or nil.
func (r *Registry) bodyLocked(msgid string) []byte {
	if body := r.held[msgid]; body != nil {
		return body
	}
	for _, l := range r.loose {
		if l.msgid == msgid {
			return l.body
		}
	}
	return nil
}

func (r *Registry) keepLooseLocked(msgid string, body []byte) {
	r.loose = append(r.loose, loose{msgid: msgid, body: body, at: time.Now()})
	total := 0
	for _, l := range r.loose {
		total += len(l.body)
	}
	for total > looseMost {
		total -= len(r.loose[0].body)
		r.loose = slices.Delete(r.loose, 0, 1)
	}
	time.AfterFunc(looseFor, func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.loose = slices.DeleteFunc(r.loose, func(l loose) bool { return time.Since(l.at) >= looseFor })
	})
}

// takeLooseLocked gives a copy just registered the bodies read of its pieces before.
func (r *Registry) takeLooseLocked(id string) {
	r.loose = slices.DeleteFunc(r.loose, func(l loose) bool {
		if r.owner[l.msgid] != id {
			return false
		}
		if r.first[l.msgid] {
			r.held[l.msgid] = l.body
		}
		return true
	})
}
