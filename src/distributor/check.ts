import { errorOf, jsonObject, openSocketStream, type OpenStream } from './ipc.js';
import type { CheckVerdict, CopyCheck, ShortOf } from './types.js';

export interface RunningCheck extends CopyCheck {
  /** End it as `stopped`, for this reason. */
  end(reason: string): void;
}

interface CheckDeps {
  id: string;
  /** The body of POST /v1/copies. */
  body: unknown;
  /** The control socket, once the Distributor takes checks. */
  socket: Promise<string>;
  /** Takes the logins and hosts out of a reason. */
  redact: (text: string) => string;
  /** `send`: enough pieces are there. `bad`: the provider misses one. `over`: nothing more comes, after either. */
  on: (event: 'send' | 'bad' | 'over') => void;
}

/** Runs one copy's check and settles its two promises, whatever happens. */
export function runCheck({ id, body, socket, redact, on }: CheckDeps): RunningCheck {
  const startedAt = Date.now();
  let yes = 0;
  let over = false;
  let stream: OpenStream | undefined;
  let settleSend!: (v: CheckVerdict) => void;
  let settleGate!: (v: CheckVerdict) => void;
  const send = new Promise<CheckVerdict>(resolve => { settleSend = resolve; });
  const gate = new Promise<CheckVerdict>(resolve => { settleGate = resolve; });

  // Settling a promise again does nothing: `send` keeps its first answer.
  const finish = (verdict: CheckVerdict): void => {
    if (over) return;
    over = true;
    stream?.close();
    settleSend(verdict);
    settleGate(verdict);
    on('over');
  };
  const short = (why: ShortOf, reason: string, ms = Date.now() - startedAt): void =>
    finish({ ok: false, why, reason: redact(reason), yes, ms });

  const onLine = (line: string): void => {
    const ev = jsonObject(line);
    if (!ev) return;
    if (typeof ev.yes === 'number') yes = ev.yes;
    const ms = typeof ev.ms === 'number' ? ev.ms : Date.now() - startedAt;
    switch (ev.type) {
      case 'send':
        on('send');
        settleSend({ ok: true, yes, ms });
        break;
      case 'gate':
        on('send'); // it needs more than send does
        finish({ ok: true, yes, ms });
        break;
      case 'bad':
        on('bad');
      // falls through
      case 'slow':
      case 'incomplete':
        short(ev.type, typeof ev.reason === 'string' && ev.reason ? ev.reason : ev.type, ms);
    }
  };

  socket.then(path => {
    if (over) return;
    stream = openSocketStream(path, 'POST', '/v1/copies', body, {
      onLine,
      onEnd(refusal) {
        // 409: the Distributor has no config yet, which says nothing of the copy.
        if (refusal && refusal.status !== 409) short('incomplete', errorOf(refusal));
        else short('stopped', 'distributor_stopped');
      },
    });
  }, () => short('stopped', 'distributor_stopped'));

  const end = (reason: string): void => short('stopped', reason);
  return { id, send, gate, end, stop: () => end('stopped') };
}
