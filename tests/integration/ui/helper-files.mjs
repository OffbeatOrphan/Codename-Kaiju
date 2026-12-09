// The Kaiju Version Helper's files as the Updater's browser suites write them: what it
// tells Codename: Kaiju, and how it takes a request. Codename: Kaiju's clock runs ahead by what `ahead()` adds, so an hour passes at
// once; its looks at the update (every 5 seconds) come every 50 ms.
import fs from 'node:fs';

const iso = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000', '');

export function helperFiles(root) {
  const config = root + '/config', clock = root + '/../tmp/clock-ahead', at = (name) => `${config}/${name}`;
  let jump = 0;
  fs.writeFileSync(clock, '0');
  /** Written whole or not at all, as the helper writes it. */
  const put = (name, value) => {
    fs.writeFileSync(at(`.${name}.test`), typeof value === 'string' ? value : JSON.stringify(value));
    fs.renameSync(at(`.${name}.test`), at(name));
  };
  /** A file whose time counts, dated by Codename: Kaiju's clock. */
  const renew = (name, age = 0) => {
    const t = (Date.now() + jump) / 1000 - age;
    fs.writeFileSync(at(name), '');
    fs.utimesSync(at(name), t, t);
  };
  return {
    config, put, renew,
    env: { APP_CLOCK: clock, NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(`
      import fs from 'node:fs';
      const every = globalThis.setInterval, now = Date.now;
      const ahead = () => Number(fs.readFileSync(process.env.APP_CLOCK, 'utf8'));
      Date.now = () => now() + ahead();
      globalThis.setInterval = (f, ms, ...a) => every(f, ms === 5000 ? 50 : ms, ...a);`) },
    /** Codename: Kaiju's clock goes `seconds` further. */
    ahead(seconds) {
      jump += seconds * 1000;
      fs.writeFileSync(clock + '.new', String(jump));
      fs.renameSync(clock + '.new', clock);
    },
    found: (version, more = {}) => put('newest-version.json', { version, notes: 'Made-up notes.', lookedAt: '2026-12-06T10:00:00Z', place: 'https://api.github.com/repos/OffbeatOrphan/Codename-Kaiju/releases', ...more }),
    /** What is in the request file; null without one. */
    request: () => (fs.existsSync(at('update-request')) ? fs.readFileSync(at('update-request'), 'utf8') : null),
    /** Takes the request as the helper does: the file goes, and its time is the click's. */
    take() {
      const clickedAt = iso(fs.statSync(at('update-request')).mtimeMs), words = fs.readFileSync(at('update-request'), 'utf8');
      fs.rmSync(at('update-request'));
      return { clickedAt, again: words.startsWith('update again') };
    },
    /** The result file; `taken` is what take() gave. */
    tell: (taken, state, from, to, failed = '') => put('update-result.json', { state, from, to, failed, ...taken, at: iso(Date.now()) }),
    has: (name) => fs.existsSync(at(name)),
    remove: (...names) => { for (const n of names) fs.rmSync(at(n), { recursive: true, force: true }); },
  };
}

export const until = async (what, ok, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (await ok()) return;
  throw new Error(`timed out waiting for ${what}`);
};
