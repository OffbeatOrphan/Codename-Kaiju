package fakeprovider

import (
	"fmt"
	"time"
)

// SplitChunk splits a BODY or ARTICLE answer at byte At of its dot-stuffed lines.
type SplitChunk struct {
	At         int
	FirstDelay time.Duration // when the first chunk goes out, from when the command came in
	RestDelay  time.Duration // how long after the first chunk the rest follows
	// StatusSeparate sends the status line alone at the usual time, then the first chunk at FirstDelay.
	StatusSeparate bool
}

// Fault is what goes wrong for one Message-ID: for its first Times asks, or for every ask when Times is 0. A fault of
// a body (BodyMissing, CloseMidBody, Split) fires on BODY and ARTICLE only, and STAT does not use it up.
type Fault struct {
	Times             int
	Code              int           // answer this code instead (430, 502, 436 ...), for every article verb
	BodyMissing       bool          // 430 on BODY and ARTICLE while STAT says 223
	Delay             time.Duration // answer this late, in place of Options.AnswerDelay
	Silent            bool          // say nothing, until the client goes away
	CloseBeforeAnswer bool          // close the connection instead of answering
	CloseMidBody      int           // send the status line and this many bytes of the body (-1: half), then close
	Split             *SplitChunk
}

func (f Fault) appliesTo(verb string) bool {
	if f.BodyMissing || f.CloseMidBody != 0 || f.Split != nil {
		return verb == "BODY" || verb == "ARTICLE"
	}
	return true
}

func (f Fault) statusLine() string {
	msg := "fault"
	switch f.Code {
	case 430:
		msg = "no such article"
	case 436:
		msg = "temporary failure, try again later"
	case 502:
		msg = "service unavailable"
	}
	return fmt.Sprintf("%d %s\r\n", f.Code, msg)
}
