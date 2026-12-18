# The Distributor and its gate

One Go program in Codename: Kaiju's container. It is the only thing that talks to the Usenet provider: AltMount and
Codename: Kaiju both reach the provider through it, over one shared pool of connections that never goes over the plan,
a playing film first. It also checks a copy's pieces (the gate). Choosing copies, cleaning up NZBs and dead marks stay
in Codename: Kaiju (TypeScript). It uses the Go standard library only.

```
AltMount ──NNTP :1190──▶ server (altmount door) ─┐
Codename: Kaiju's own checks ──NNTP 127.0.0.1:1191──▶ server (kaiju door) ─┼─▶ upstream pool ──TLS──▶ provider
Codename: Kaiju ──HTTP, unix socket──▶ control ──▶ gate ───┘
```

## The parts

| Folder | What it does | Made by |
|---|---|---|
| `internal/settings`, `nntp`, `copies`, `api` | The shared words: numbers, requests, copies, messages | the base (change only with the lead) |
| `internal/upstream` | The pool to the provider | `upstream.New(log *slog.Logger) *Pool` |
| `internal/server` | The NNTP doors and AltMount v0.4.0's guards | `server.New(up nntp.Upstream, log *slog.Logger) *Server` |
| `internal/gate` | The check of a copy, its first pieces, checking ahead | `gate.New(up nntp.Upstream, log *slog.Logger) *Gate` |
| `internal/control` | The HTTP socket | `control.New(d control.Deps) http.Handler` |
| `cmd/kaiju-distributor` | Starts them, stops with Codename: Kaiju | flags only |
| `internal/fakeprovider` | A Usenet server with faults, for tests | `fakeprovider.Start(t, ...)` |

### The exact shapes

```go
// upstream
func New(log *slog.Logger) *Pool            // holds no connection and answers Reason "closed" until Configure
func (p *Pool) Configure(pr nntp.Provider, plan int, s settings.Settings)  // live: new connections use it, old ones retire once their work is done
func (p *Pool) LoginTest(ctx context.Context, pr nntp.Provider) (code int, err error)  // counted inside the plan
func (p *Pool) Submit(...) ; Status() ; Close()

// server
type Door struct {
    Name string                 // "altmount" | "kaiju"
    Listen string               // host:port
    Side nntp.Side
    Guards bool                 // true for altmount: the rules below; false for kaiju: an honest pass-through at nntp.Check priority that shares first pieces
    Copies *copies.Registry     // this backend's copies; for kaiju, those whose first pieces it shares
}
func New(up nntp.Upstream, log *slog.Logger) *Server
func (s *Server) Configure(set settings.Settings, logins map[string]api.Login)   // live; before it every login is refused with 481
func (s *Server) Open(d Door) (net.Addr, error)
func (s *Server) Close()

// gate
func New(up nntp.Upstream, log *slog.Logger) *Gate
func (g *Gate) Configure(set settings.Settings)                                  // live; a check under way keeps its numbers
func (g *Gate) Check(ctx context.Context, reg *copies.Registry, id string, emit func(api.Event))  // returns after its end event
func (g *Gate) Ahead(ctx context.Context, reg *copies.Registry, id string, notice func(api.Notice)) // returns when ctx ends or all is checked

// control
type Deps struct {
    Pool interface { nntp.Upstream; Configure(nntp.Provider, int, settings.Settings); LoginTest(context.Context, nntp.Provider) (int, error) }
    Server interface { Configure(settings.Settings, map[string]api.Login) }
    Gate interface { Configure(settings.Settings); Check(...); Ahead(...) }   // as above
    Copies map[string]*copies.Registry   // by backend name; "altmount" is the only one with copies today
    Log *slog.Logger
}
```

More than one backend must stay possible: nothing assumes there is only one.

## The rules toward the provider

1. Never more connections than the plan, the login test and retiring ones counted. A plan of 1 works: everyone shares it.
2. Order: playback, prepare, check, check ahead. Check ahead uses only what nobody else wants and steps back at once.
   Within one priority, first come first served.
3. Each side may use the whole pool while the other is idle, and gets its share back (`settings.Split`) as soon as it
   asks: idle connections of the borrower go over at once, busy ones after their current answer. Playback may take
   everything but one connection. On a plan of 4 or more one connection also stays with the playing side's Prepare
   whenever that has work, so a second film still opens.
4. Requests are pipelined: `piece_inflight` BODY or `stat_inflight` STAT on one connection, never mixed on one
   connection at once; a check-ahead request never shares a pipeline with another kind.
   A new connection is opened before a busy one's pipeline is filled, while the plan allows.
5. A dropped connection is not the piece's fault: what waited on it goes out again on another, 3 tries in all, then
   Reason "disconnect". An answer that names another piece means the connection is out of step: it is dropped too.
6. Only a 430 answer means missing. 400, 480, 481, 482, 502 and the like never do. After one of those five the connection
   is replaced, and the piece is asked again on another, 3 tries in all; then the asker gets that code.
7. A login is tried alone until one has worked: after a start, a new provider or login, and a failed login. (One that
   waits for its first answer for over 1 s was not refused: then 2 may be tried, then 4, and so on.) It has worked
   once a piece got its first good answer (a 2xx or 430) over it. Refused ("too many connections" included), or ended
   before that answer, it has failed: it is tried again with a growing wait and shown in `Status().LoginError`.
8. No log line, error or status holds a login, a password, a host or a Message-ID with its release.
9. A connection that has work is closed for an error, a refusal, or 12 s without a byte, and for nothing else: what looks
   dead may be slow, and closing it throws its work away and costs a login. A slow provider can take over 10 s to look an
   old piece up. AltMount gives a piece up after 15 s, so 12 s leave time to ask it once more.
10. A connection with no byte for `silent_provider_sec` while something waits on it is overdue (for STATs, it gets no new
    work from `retry_late_sec` on). It gets no new work until it speaks again, and what waits on it is asked on another
    connection too, an extra ask. The first good answer goes to everyone who waits, the others are read and thrown away.
    - Of a provider that is only slow, extra asks help nobody and take connections from other pieces. So when an answer
      took longer than these limits in the last 30 s, a connection is overdue 1 s after the longest such time.
    - At most a fifth of the plan is on extra asks at once, so there are none on a plan under 5, and one at most until a
      login has worked. They go out after every first ask of the same priority, playback's before the others'. Check ahead
      has none.
    - The tries of rule 5 count extra asks too: a piece is asked on 3 connections in all, whatever happens.
11. Connections without work may have died in a pause without a sign:
    - An extra ask never takes one not heard from for 10 s. It takes a new one, and when the plan is full the one unheard
      longest is closed to make room.
    - One not heard from for over a minute, by the clock on the wall, gets no work and is closed: the machine slept. That
      holds on every plan.

## The rules toward AltMount v0.4.0 (the `altmount` door)

Its NNTP client gives an attempt 2 s, then asks the same piece again on another connection.

1. Never answer 502: AltMount would drop the server for 30 s. Never stay silent past `silent_provider_sec`: answer
   `436 temporary failure, try again later`. A body that keeps coming is not silence. A 436 that would fall in the quiet
   zone (rule 4) goes out just before it instead.
   - The BODY of a verified copy's own piece never gets this 436. AltMount does not ask again after one when it reads a
     part's size: it goes on with the size in the NZB, which is wrong, and the copy fails or plays wrong. So when the body is
     not here just before the quiet zone, its status line goes out alone (rule 6 says why that may be promised), and the
     body when it comes. AltMount then waits 8 s for the next byte. When none comes in 7.5 s, or the provider has no body to
     give, the connection stays silent until AltMount closes it, and is closed after 9 s at the latest. Closed sooner, it
     would stay in AltMount's pool as if it were good, and pieces of the next copies would fail on it.
   - A line AltMount gave up and asked again since gets 436 at once, so it holds nothing back. Nobody hears it.
   - The copy remembers it when AltMount was left without an answer (`unanswered`: a 436, a body that did not come after
     its status line, or one that no longer can) or got one after its 2 s (`late`; a STAT's 436 counts as this), unless it
     plays. A line may wait behind a promised body, or its connection may end, so the clock decides: a piece whose 2 s
     passed counts as unanswered until it is answered, and for good 8 s after its second ask. `GET /v1/copies/{id}` says
     so, and whether the provider said 430 for one of its own pieces (`missing`). Codename: Kaiju marks no copy dead
     that AltMount failed after either, unless `missing`, and plays none as ready that was left `unanswered`.
2. 430 goes out only for the provider's own 430 (or one remembered), or a refused copy.
3. The status line (`222 0 <id>\r\n`) goes out in a write of its own, before the body.
4. Quiet zone: no answer's first byte goes out within `quiet_zone_ms` of 2 s after the request came, whatever the answer
   and wherever it came from (the provider, memory, a held piece). One that would is held until just past it; only the
   436 of rule 1 goes before it.
5. The same piece asked again while the first ask is still on its way to the provider waits for the same answer: one
   request to the pool (which asks again itself when a connection is silent), at the more urgent priority of the two. A body that came but was not written out, for whatever reason,
   is kept 30 s for AltMount's next ask, then dropped from memory.
6. A STAT of a verified copy's own piece is answered 223 at once, without asking. Never for an extra (past a file's end),
   nor for a piece known missing: those get the truth.
7. A held first piece is answered from what is held.
8. A request is `Playback` when its copy plays, else `Prepare`. A piece no copy holds: `Prepare`.
9. AltMount may pipeline; answers go out in the order asked.
10. It speaks: greeting 200, AUTHINFO USER/PASS, CAPABILITIES, MODE READER, DATE, GROUP, STAT, HEAD, BODY, ARTICLE, QUIT.
    On both doors GROUP, STAT, HEAD, BODY and ARTICLE without a login are answered 480.

## The gate

- It spreads `gate_threshold` pieces (times the episodes of a whole-season pack, or all there are) evenly over the copy's
  pieces, the first and the last among them, and asks `send_threshold` of them first, spread the same way.
- `send` goes out at exactly `send_threshold` yes (or all, when there are fewer), and marks the copy verified. Not there
  in `slow_copy_sec`: `slow`.
- Then the rest is asked, and every first piece with it, which `yes` and `asked` do not count.
- `gate` needs all of these there. It does not wait for a first piece's bytes: a set of 400 to 500 parts has up to 500 MB
  of them, and AltMount is ready after it has read what it needs, long before all would be here.
- Until the check ends first pieces are fetched too, at `Prepare` priority, 8 at a time, and held for AltMount. The 430 of
  one of them counts like any other; one that fails otherwise AltMount asks for itself.
- A first piece is downloaded once for the gate and Unscramble together: a BODY at the `kaiju` door is answered
  from what is held, or by the download under way, else by the provider, and then held for AltMount until its copy is
  forgotten. Read before its copy is registered, it waits for that one minute, 256 MB of them at most (so does any
  other body read of a piece no copy holds). A 430 or a body without data is not remembered there: Unscramble's next ask
  reaches the provider. A registered copy's other pieces, and every STAT, pass straight through that door.
- A 430 anywhere: the copy is refused, then `bad`. Any other failure: `incomplete`, never `bad`.
- A STAT on the wire longer than `retry_late_sec` is asked again on another connection; the first yes or 430 wins, and any
  other answer waits for the other ask. The time counts from when it went out, not while it waits its turn.
- Several copies checked at once take turns: none starves the others. Together they keep enough asks waiting to fill
  Codename: Kaiju's share of the plan (its connections x `stat_inflight`), shared evenly among the checks under way, so a
  copy checked alone goes as fast as the share allows.
- Check ahead: once the copy plays, every piece not asked yet is asked in file order at `CheckAhead` priority. A piece
  that got no answer is asked again and never ends a run of missing ones; one silent piece holds back no other's notice.
- A new reader of the notices hears the last big hole of every copy that plays first: it may have been told to nobody.
- A copy refused, forgotten or registered anew while it is checked: its check ends without another event.

## Tests

`go test ./...` in this folder is quick and needs no network, and `go test -race -tags e2e ./...` runs the whole-program
tests (with `go vet -tags e2e ./...`). GitHub runs both with the race detector, and the real AltMount v0.4.0 against the
fake provider (`.github/workflows/distributor.yml`). Test time with `testing/synctest` where it fits.
