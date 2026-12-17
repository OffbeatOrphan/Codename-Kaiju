// Fake Distributor (contract: src/distributor/types.ts): it checks nothing, a test says how each copy's check goes.
// `install()` puts it in the place of Codename: Kaiju's own (`distributor`, src/distributor/index.ts) until `remove()`.
// - `plan(prefix, steps)`: how the checks of the copies whose pieces start with `prefix` go. `steps` is called with the
//   check ({ copy, asked, send, open, bad, slow, incomplete, end }) as it starts (`asked`: 2 when the same copy is asked
//   again); without a plan every check opens its gate at once. `end('stopped', why)`: the program stopped under it.
// - `copies`: the copies registered now, by id: { copy, refused, playing }. `checks`: every check, in order.
// - `calls`: what it was asked, in order: 'check <id>', 'refuse <id>', 'playing <id> true', 'forget <id>'.
// - `onRefuse(copy)`: what a refusal does beyond (fake AltMount's refusePieces).
// - `answered(prefix, answers)`: how AltMount's asks for that copy's pieces went (`unanswered`, `late`, `missing`).
// - `notice(n)`: a notice, as its check ahead sends. `down`: while true the program is not up.

/**
 * @param {{ calls?: string[], onRefuse?: (copy: any) => void, onForget?: (copy: any) => void }} [opts]
 */
export function createFakeDistributor({ calls = [], onRefuse, onForget } = {}) {
  const copies = new Map(), checks = [], plans = [], answered = [], listeners = new Set();
  let saved;

  const fake = {
    calls, copies, checks, down: false, restarted: 0,
    crash() { fake.restarted++; },
    plan(prefix, steps) { plans.unshift({ prefix, steps }); },
    answered(prefix, answers) { answered.unshift({ prefix, answers }); },
    notice(n) { for (const listener of [...listeners]) listener(n); },
    /** The checks of the copies whose pieces start with this prefix. */
    checksOf: prefix => checks.filter(c => c.copy.pieces[0]?.startsWith(prefix)),
    listeners,
    install(distributor) {
      saved = { on: distributor, was: { ...distributor } };
      Object.assign(distributor, methods);
    },
    remove() { if (saved) Object.assign(saved.on, saved.was); saved = undefined; },
  };

  const startCheck = copy => {
    let send, gate, ended = false, yes = 0;
    const answers = { send: new Promise(r => { send = r; }), gate: new Promise(r => { gate = r; }) };
    const check = {
      copy, asked: checks.filter(c => c.copy.id === copy.id).length + 1,
      send(ms = 10) { yes = Math.min(300, copy.pieces.length); send({ ok: true, yes, ms }); return check; },
      open(ms = 20) { check.send(); if (!ended) { ended = true; yes = copy.pieces.length; gate({ ok: true, yes, ms }); } return check; },
      end(why, reason, ms = 30) {
        if (ended) return;
        ended = true;
        // The gate refuses a bad copy before it says so.
        if (why === 'bad') refuse(copy.id);
        const verdict = { ok: false, why, reason, yes, ms };
        send(verdict); gate(verdict);
      },
      bad: () => check.end('bad', 'missing_430'),
      slow: () => check.end('slow', 'slow_copy'),
      incomplete: () => check.end('incomplete', 'provider_error'),
    };
    checks.push(check);
    (plans.find(p => copy.pieces[0]?.startsWith(p.prefix))?.steps ?? (c => c.open()))(check);
    return { id: copy.id, ...answers, stop: () => check.end('stopped', 'stopped') };
  };

  const refuse = id => {
    const c = copies.get(id);
    if (!c || c.refused) return;
    c.refused = true;
    onRefuse?.(c.copy);
  };

  const methods = {
    inUse: () => true,
    configure: async () => (fake.down ? 'Distributor is not running' : ''),
    check(copy) {
      calls.push(`check ${copy.id}`);
      copies.set(copy.id, { copy, refused: false, playing: false });
      return startCheck(copy);
    },
    health: async () => (fake.down ? null : { configured: true, open: 1, loginError: '' }),
    generation: () => fake.restarted,
    async refuse(id) { calls.push(`refuse ${id}`); refuse(id); },
    async playing(id, playing) {
      calls.push(`playing ${id} ${playing}`);
      if (copies.has(id)) copies.get(id).playing = playing;
    },
    async forget(id) {
      calls.push(`forget ${id}`);
      const c = copies.get(id);
      copies.delete(id);
      if (c) onForget?.(c.copy);
    },
    async answers(id) {
      const copy = copies.get(id)?.copy;
      if (fake.down || !copy) return null;
      return { unanswered: false, late: false, missing: false, ...answered.find(a => copy.pieces[0]?.startsWith(a.prefix))?.answers };
    },
    // The fake news server is asked as it is without the Distributor.
    ownDoor: real => real,
    onNotice(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  return fake;
}
