// The known flaws in the packages Codename: Kaiju ships with and is built with (.github/workflows/package-flaws.yml):
//   node scripts/package-flaws.mjs [reasons.json]   asks npm about both lock files: the app's and the settings app's (ui/)
// Exit 1 on a high or critical flaw that is not written down with its reason in scripts/unreachable-flaws.json, and when
// npm gives no answer. The first cure is an update (npm audit fix). A flaw is written down only when the code that has it
// can't run in Codename: Kaiju, with how that was checked; then give its folder ("." or "ui"), package, advisory and reason.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const FOLDERS = ['.', 'ui'];
const FAILS = new Set(['high', 'critical']);
const TRIES = 3;
const WAIT_MS = Number(process.env.PACKAGE_FLAWS_WAIT_MS ?? 10_000);

const reasons = JSON.parse(readFileSync(process.argv[2] ?? join(REPO, 'scripts/unreachable-flaws.json'), 'utf8'));

/** npm's answer for a folder's lock file, or null. npm exits 1 for a flaw and for no answer alike: the reply tells which. */
function audit(folder) {
  for (let i = 1; i <= TRIES; i++) {
    const r = spawnSync('npm', ['audit', '--json', '--package-lock-only'], { cwd: join(REPO, folder), encoding: 'utf8', maxBuffer: 1 << 28 });
    try {
      const { vulnerabilities } = JSON.parse(r.stdout);
      if (vulnerabilities) return vulnerabilities;
    } catch { /* not a reply: ask again */ }
    if (i < TRIES) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WAIT_MS);
  }
  return null;
}

let failed = false;
for (const folder of FOLDERS) {
  const packages = audit(folder);
  if (!packages) {
    console.error(`FAIL ${folder}: npm gave no answer about its packages`);
    failed = true;
    continue;
  }
  // A package flagged only for using a flagged one names that one as text; the flaw itself is listed with its own package.
  const flaws = Object.values(packages).flatMap(p => p.via.filter(v => typeof v === 'object'));
  for (const { name, url, severity, title } of flaws) {
    const advisory = url.split('/').pop();
    const known = reasons.find(r => r.folder === folder && r.package === name && r.advisory === advisory && r.reason?.trim());
    const fails = FAILS.has(severity) && !known;
    failed ||= fails;
    console.log(`${fails ? 'FAIL' : 'ok  '} ${folder}: ${name} ${advisory} (${severity}) ${title}${known ? `\n     Can't be reached: ${known.reason}` : ''}`);
  }
  console.log(`${folder}: ${flaws.length} known flaw${flaws.length === 1 ? '' : 's'}`);
}
process.exitCode = failed ? 1 : 0;
