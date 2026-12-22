// Monthly check for outdated and deprecated packages across the app (.) and settings app (ui/):
//   node scripts/package-staleness.mjs [--report-only] [--root <dir>]
// Reads direct dependencies (runtime + dev) from package.json and locked versions from
// package-lock.json, then queries npm registry metadata via `npm view`. Works identically with
// or without node_modules installed. Live registry deprecation checks cover direct packages;
// lockfile deprecation flags also cover transitive packages.
// Exit 0 when all direct packages are up to date within their current major line and no packages
// are deprecated (major updates outside the current major line are reported for visibility).
// Exit 1 on npm/registry errors, missing lockfile entries, deprecated packages, or minor/patch
// updates (unless --report-only, which still exits 1 on npm/registry or lockfile errors).
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const REPO = fileURLToPath(new URL('..', import.meta.url));
const FOLDERS = [
  { dir: '.', label: '. (app)' },
  { dir: 'ui', label: 'ui (settings app)' },
];
const TRIES = 3;
const CONCURRENCY = 8;
const TIMEOUT_MS = Number(process.env.PACKAGE_STALENESS_TIMEOUT_MS ?? 30_000);
const WAIT_MS = Number(process.env.PACKAGE_STALENESS_WAIT_MS ?? 2_000);

const sleep = ms => (ms > 0 ? new Promise(r => setTimeout(r, ms)) : Promise.resolve());

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function parseSemver(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version ?? '').trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

function compareSemver(a, b) {
  return (a.major - b.major) || (a.minor - b.minor) || (a.patch - b.patch);
}

function isCompatibleLine(locked, candidate) {
  if (locked.major === 0) return candidate.major === 0 && candidate.minor === locked.minor;
  return candidate.major === locked.major;
}

function nameFromLockPath(lockPath, info) {
  if (typeof info?.name === 'string' && info.name.trim()) return info.name.trim();
  const idx = lockPath.lastIndexOf('node_modules/');
  return idx === -1 ? lockPath : lockPath.slice(idx + 'node_modules/'.length);
}

function directDependencies(pkgJson) {
  const deps = new Map();
  for (const name of Object.keys(pkgJson.dependencies ?? {})) deps.set(name, 'runtime');
  for (const name of Object.keys(pkgJson.devDependencies ?? {})) {
    if (!deps.has(name)) deps.set(name, 'dev');
  }
  return [...deps.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, kind]) => ({ name, kind }));
}

function plural(n, singular, pluralForm = `${singular}s`) {
  return `${n} ${n === 1 ? singular : pluralForm}`;
}

function formatNpmDetail(r) {
  const stderr = r.stderr.trim();
  if (stderr) return stderr.split('\n').slice(0, 3).join(' | ');
  if (r.killed) return `timed out after ${TIMEOUT_MS}ms`;
  return `exit ${r.status}`;
}

async function runNpm(args, cwd) {
  try {
    const { stdout, stderr } = await execFileAsync('npm', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 1 << 28,
      timeout: TIMEOUT_MS,
    });
    return { status: 0, stdout, stderr, killed: false };
  } catch (err) {
    return {
      status: typeof err.code === 'number' ? err.code : 1,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: typeof err.stderr === 'string' ? err.stderr : String(err.message ?? ''),
      killed: Boolean(err.killed),
    };
  }
}

async function fetchPackageMeta(cwd, name) {
  let lastDetail = 'no answer';
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    const r = await runNpm(['view', name, 'versions', 'dist-tags', '--json'], cwd);
    if (r.status === 0) {
      try {
        const parsed = JSON.parse(r.stdout);
        const latest = parsed?.['dist-tags']?.latest;
        const rawVersions = parsed?.versions;
        const versions = Array.isArray(rawVersions)
          ? rawVersions.filter(v => typeof v === 'string')
          : typeof rawVersions === 'string'
            ? [rawVersions]
            : null;
        if (typeof latest === 'string' && latest.trim() && versions) {
          return { ok: true, versions, latest: latest.trim() };
        }
        lastDetail = 'invalid registry metadata';
      } catch {
        lastDetail = 'invalid JSON from npm view';
      }
    } else {
      lastDetail = formatNpmDetail(r);
    }
    if (attempt < TRIES) await sleep(WAIT_MS);
  }
  return { ok: false, detail: lastDetail };
}

async function fetchDeprecated(cwd, spec) {
  let lastDetail = 'no answer';
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    const r = await runNpm(['view', spec, 'deprecated', '--json'], cwd);
    if (r.status === 0) {
      const text = r.stdout.trim();
      if (text === '') return { ok: true, message: null };
      try {
        const parsed = JSON.parse(text);
        if (typeof parsed === 'string') return { ok: true, message: parsed.trim() || null };
        lastDetail = 'unexpected deprecated reply from npm view';
      } catch {
        lastDetail = 'invalid JSON from npm view';
      }
    } else {
      lastDetail = formatNpmDetail(r);
    }
    if (attempt < TRIES) await sleep(WAIT_MS);
  }
  return { ok: false, detail: lastDetail };
}

async function mapConcurrent(items, limit, fn) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function classifyPackage(name, kind, lockedVersion, versions, latest) {
  const lockedSemver = parseSemver(lockedVersion);
  const latestSemver = parseSemver(latest);
  let minorPatch = null;
  let major = null;

  if (lockedSemver) {
    let bestInLine = null;
    for (const v of versions) {
      const parsed = parseSemver(v);
      if (!parsed) continue;
      if (compareSemver(parsed, lockedSemver) <= 0) continue;
      if (!isCompatibleLine(lockedSemver, parsed)) continue;
      if (latestSemver && compareSemver(parsed, latestSemver) > 0) continue;
      if (!bestInLine || compareSemver(parsed, bestInLine.parsed) > 0) {
        bestInLine = { version: v, parsed };
      }
    }
    if (bestInLine) {
      minorPatch = { name, current: lockedVersion, target: bestInLine.version, latest, kind };
    }
    if (latestSemver && compareSemver(latestSemver, lockedSemver) > 0 && !isCompatibleLine(lockedSemver, latestSemver)) {
      major = { name, current: lockedVersion, latest, kind };
    }
  } else if (latest && latest !== lockedVersion) {
    minorPatch = { name, current: lockedVersion, target: latest, latest, kind };
  }

  return { minorPatch, major };
}

function collectLockfileDeprecations(directNames, lock) {
  const found = new Map();
  for (const [lockPath, info] of Object.entries(lock.packages ?? {})) {
    if (!lockPath || !info || typeof info.deprecated !== 'string') continue;
    const message = info.deprecated.trim();
    if (!message) continue;
    const name = nameFromLockPath(lockPath, info);
    const version = info.version ?? 'unknown';
    const isDirect = lockPath === `node_modules/${name}` && directNames.has(name);
    const key = `${name}@${version}`;
    if (!found.has(key) || isDirect) {
      found.set(key, {
        name,
        version,
        message,
        scope: isDirect ? 'direct' : 'transitive',
        source: 'lockfile',
      });
    }
  }
  return found;
}

async function checkFolder(rootDir, folder) {
  const cwd = join(rootDir, folder.dir);
  const pkgJson = readJson(join(cwd, 'package.json'));
  const lock = readJson(join(cwd, 'package-lock.json'));
  if (!pkgJson || !lock) {
    return { folder, error: `FAIL ${folder.label}: could not read package.json or package-lock.json` };
  }

  const direct = directDependencies(pkgJson);
  const directNames = new Set(direct.map(d => d.name));
  const specs = [];
  for (const dep of direct) {
    const version = lock.packages?.[`node_modules/${dep.name}`]?.version;
    if (!version) {
      return { folder, error: `FAIL ${folder.label}: ${dep.name} is missing from package-lock.json` };
    }
    specs.push({ ...dep, version, spec: `${dep.name}@${version}` });
  }

  const queried = await mapConcurrent(specs, CONCURRENCY, async item => {
    const [meta, dep] = await Promise.all([
      fetchPackageMeta(cwd, item.name),
      fetchDeprecated(cwd, item.spec),
    ]);
    return { item, meta, dep };
  });

  const failedMeta = queried.find(q => !q.meta.ok);
  if (failedMeta) {
    return {
      folder,
      error: `FAIL ${folder.label}: npm gave no answer for ${failedMeta.item.name} (${failedMeta.meta.detail})`,
    };
  }
  const failedDep = queried.find(q => !q.dep.ok);
  if (failedDep) {
    return {
      folder,
      error: `FAIL ${folder.label}: npm gave no answer for deprecated status of ${failedDep.item.spec} (${failedDep.dep.detail})`,
    };
  }

  const minorPatch = [];
  const major = [];
  const deprecatedMap = collectLockfileDeprecations(directNames, lock);

  for (const { item, meta, dep } of queried) {
    const classified = classifyPackage(item.name, item.kind, item.version, meta.versions, meta.latest);
    if (classified.minorPatch) minorPatch.push(classified.minorPatch);
    if (classified.major) major.push(classified.major);
    if (dep.message) {
      deprecatedMap.set(item.spec, {
        name: item.name,
        version: item.version,
        message: dep.message,
        scope: 'direct',
        source: 'registry',
      });
    }
  }

  minorPatch.sort((a, b) => a.name.localeCompare(b.name));
  major.sort((a, b) => a.name.localeCompare(b.name));
  const deprecated = [...deprecatedMap.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );

  return { folder, error: null, minorPatch, major, deprecated };
}

function formatFolderLines(result) {
  const lines = [`${result.folder.label}:`];
  if (result.minorPatch.length === 0) {
    lines.push('  Minor/patch updates: none (up to date within current major lines).');
  } else {
    lines.push(`  Minor/patch updates (${result.minorPatch.length}):`);
    for (const u of result.minorPatch) {
      const note = u.latest !== u.target ? `${u.kind}, latest ${u.latest}` : u.kind;
      lines.push(`    - ${u.name}: ${u.current} -> ${u.target} (${note})`);
    }
  }

  if (result.deprecated.length === 0) {
    lines.push('  Deprecated packages (direct live registry + lockfile transitive): none.');
  } else {
    lines.push(`  Deprecated packages (${result.deprecated.length}, direct live registry + lockfile transitive):`);
    for (const d of result.deprecated) {
      lines.push(`    - ${d.name}@${d.version} (${d.scope}, ${d.source}): ${d.message}`);
    }
  }

  if (result.major.length === 0) {
    lines.push('  Major updates (outside current major line): none.');
  } else {
    lines.push(`  Major updates (outside current major line, ${result.major.length}):`);
    for (const u of result.major) {
      lines.push(`    - ${u.name}: ${u.current} -> latest ${u.latest} (${u.kind})`);
    }
  }
  return lines;
}

function parseArgs(argv) {
  let rootDir = REPO;
  let reportOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--report-only') {
      reportOnly = true;
    } else if (arg === '--root') {
      if (i + 1 >= argv.length) throw new Error('Missing directory after --root');
      rootDir = resolve(argv[++i]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { rootDir, reportOnly };
}

async function main() {
  const { rootDir, reportOnly } = parseArgs(process.argv.slice(2));
  console.log('Package staleness check');
  console.log('');

  let hasError = false;
  let totalMinorPatch = 0;
  let totalDeprecated = 0;
  let totalMajor = 0;

  for (const folder of FOLDERS) {
    const result = await checkFolder(rootDir, folder);
    if (result.error) {
      console.error(result.error);
      hasError = true;
      continue;
    }
    totalMinorPatch += result.minorPatch.length;
    totalDeprecated += result.deprecated.length;
    totalMajor += result.major.length;
    for (const line of formatFolderLines(result)) console.log(line);
    console.log('');
  }

  if (hasError) {
    process.exitCode = 1;
    return;
  }

  console.log(
    `Summary: ${plural(totalMinorPatch, 'minor/patch update')}, ${totalDeprecated} deprecated, ${plural(totalMajor, 'major update')} available.`,
  );
  if (totalMinorPatch > 0 || totalDeprecated > 0) {
    console.log('Action needed: review minor/patch updates and deprecated packages above.');
    process.exitCode = reportOnly ? 0 : 1;
  } else {
    console.log('All direct packages are up to date within their current major lines and none are deprecated.');
    process.exitCode = 0;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(`FAIL: ${err.message}`);
    process.exitCode = 1;
  });
}
