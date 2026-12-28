// Container smoke-verification script (scripts/verify-container.sh):
// Exercises the script's CLI contract using a stand-in `docker` executable on PATH (no real Docker daemon required)
// and executes the captured in-container POSIX sh check script directly against controlled temporary root directories.
//
// Real `docker` CLI behaviour modeled by the stand-in (from `docker run/inspect/stop/logs/rm --help` and CI runs):
// - `docker run -d --rm` automatically deletes the container as soon as it exits, so a subsequent `docker logs` fails
//   with "No such container"; omitting `--rm` keeps the exited container available for `docker logs` and `docker inspect`
//   until `docker rm -f` removes it.
// - `docker inspect -f '{{.State.Running}}'` prints `true` while running and `false` once exited (or fails if removed).
// - `docker inspect -f '{{.State.ExitCode}}'` prints the container's numeric exit code after stop/exit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = join(REPO, 'scripts/verify-container.sh');

const REQUIRED_ASSETS = [
  'icon-512.png',
  'favicon.ico',
  'sw.js',
  'nzb_failure_video.mp4',
  'open_title_again_video.mp4',
];

interface FakeDockerOptions {
  imageUser?: string;
  inspectFail?: boolean;
  healthBody?: string;
  rootBody?: string;
  rootRequestFails?: boolean;
  containerCrashes?: boolean;
  stopExitCode?: number;
  startupCheck?: string;
}

function runWithFakeDocker(args: string[], opts: FakeDockerOptions = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'ck-verify-container-test-'));
  const binDir = join(tmp, 'bin');
  const logFile = join(tmp, 'docker.log');
  const inspectFile = join(tmp, 'inspect.sh');
  const stateDir = join(tmp, 'state');
  const dockerPath = join(binDir, 'docker');
  const fakeScript = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${logFile}"
cmd="$1"
shift
case "$cmd" in
  build)
    exit 0
    ;;
  run)
    if [[ " $* " == *" --entrypoint sh "* ]]; then
      printf '%s\\n' "\${!#}" > "${inspectFile}"
      if [[ "\${FAKE_INSPECT_FAIL:-0}" = "1" ]]; then
        echo "FAIL: simulated static check failure" >&2
        exit 1
      fi
      exit 0
    fi
    # Model real docker: --rm auto-deletes a container as soon as it exits.
    if [[ " $* " == *" --rm "* ]]; then
      touch "${stateDir}/has_rm"
    fi
    touch "${stateDir}/exists"
    if [[ "\${FAKE_CRASH:-0}" = "1" ]]; then
      if [[ -f "${stateDir}/has_rm" ]]; then
        rm -f "${stateDir}/exists"
      fi
    else
      touch "${stateDir}/running"
    fi
    echo "fake-container-id"
    exit 0
    ;;
  inspect)
    if [[ "$*" == *"{{.Config.User}}"* ]]; then
      printf '%s\\n' "\${FAKE_IMAGE_USER}"
      exit 0
    fi
    if [[ ! -f "${stateDir}/exists" ]]; then
      echo "Error: No such object" >&2
      exit 1
    fi
    if [[ "$*" == *"{{.State.Running}}"* ]]; then
      if [[ -f "${stateDir}/running" ]]; then
        echo "true"
      else
        echo "false"
      fi
      exit 0
    fi
    if [[ "$*" == *"{{.State.ExitCode}}"* ]]; then
      echo "\${FAKE_STOP_EXIT_CODE:-0}"
      exit 0
    fi
    exit 0
    ;;
  exec)
    if [[ "$*" == *"/app/config/startup-check.json"* ]]; then
      printf '%s\\n' "\${FAKE_STARTUP_CHECK}"
      exit 0
    fi
    if [[ "$*" == *"http://127.0.0.1:1337/health"* ]]; then
      printf '%s\\n' "\${FAKE_HEALTH_BODY}"
      exit 0
    fi
    if [[ "$*" == *"http://127.0.0.1:1337/"* ]]; then
      if [[ "\${FAKE_ROOT_FAIL:-0}" = "1" ]]; then
        echo "wget: server returned error: HTTP/1.1 500 Internal Server Error" >&2
        exit 1
      fi
      printf '%s\\n' "\${FAKE_ROOT_BODY}"
      exit 0
    fi
    exit 0
    ;;
  logs)
    if [[ ! -f "${stateDir}/exists" ]]; then
      echo "Error response from daemon: No such container" >&2
      exit 1
    fi
    echo "fake container logs"
    exit 0
    ;;
  stop)
    rm -f "${stateDir}/running"
    if [[ -f "${stateDir}/has_rm" ]]; then
      rm -f "${stateDir}/exists"
    fi
    exit 0
    ;;
  rm)
    rm -f "${stateDir}/running" "${stateDir}/exists"
    exit 0
    ;;
  image)
    exit 0
    ;;
  *)
    echo "unexpected docker subcommand: $cmd" >&2
    exit 2
    ;;
esac
`;
  try {
    mkdirSync(binDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(dockerPath, fakeScript, 'utf8');
    chmodSync(dockerPath, 0o755);

    const r = spawnSync('bash', [SCRIPT, ...args], {
      cwd: REPO,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        TMPDIR: tmp,
        FAKE_IMAGE_USER: opts.imageUser ?? 'node',
        FAKE_INSPECT_FAIL: opts.inspectFail ? '1' : '0',
        FAKE_CRASH: opts.containerCrashes ? '1' : '0',
        FAKE_ROOT_FAIL: opts.rootRequestFails ? '1' : '0',
        FAKE_STOP_EXIT_CODE: String(opts.stopExitCode ?? 0),
        VERIFY_STARTUP_TRIES: '1',
        FAKE_STARTUP_CHECK: opts.startupCheck ?? '{"version":"0.9.5","reactor":"reached","provider":"not set up"}',
        FAKE_HEALTH_BODY: opts.healthBody ?? '{"status":"ok","indexers":0,"version":"0.6.0"}',
        FAKE_ROOT_BODY: opts.rootBody ?? '<!doctype html><html lang="en"><body>Codename: Kaiju</body></html>',
      },
    });
    const calls = existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean) : [];
    const inspectBody = existsSync(inspectFile) ? readFileSync(inspectFile, 'utf8') : '';
    return { status: r.status, out: r.stdout, err: r.stderr, calls, inspectBody };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function runInnerCheck(inspectBody: string, mutate?: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'ck-inner-check-'));
  try {
    const appDir = join(root, 'app');
    const usrLocal = join(root, 'usr', 'local');
    const safeBin = join(root, 'safe-bin');
    mkdirSync(join(appDir, 'dist'), { recursive: true });
    mkdirSync(join(appDir, 'ui', 'dist'), { recursive: true });
    mkdirSync(join(usrLocal, 'bin'), { recursive: true });
    mkdirSync(join(usrLocal, 'lib', 'node_modules'), { recursive: true });
    mkdirSync(safeBin, { recursive: true });

    writeFileSync(join(appDir, 'dist', 'server.js'), '// built\n');
    writeFileSync(join(appDir, 'ui', 'dist', 'index.html'), '<!doctype html>\n');
    for (const asset of REQUIRED_ASSETS) {
      writeFileSync(join(appDir, 'ui', 'dist', asset), 'asset\n');
    }

    // The Yamata Reactor as it ends without its socket option (distributor/crates/reactor/src/main.rs).
    writeFileSync(join(appDir, 'kaiju-distributor'), '#!/bin/sh\necho "ERROR -socket is required" >&2\nexit 1\n');
    chmodSync(join(appDir, 'kaiju-distributor'), 0o755);

    // Minimal PATH with real `find` plus fake `node` and BusyBox-style `wget` (--version exits 1, --help exits 0).
    writeFileSync(join(safeBin, 'node'), '#!/bin/sh\necho v24.0.0\n');
    chmodSync(join(safeBin, 'node'), 0o755);
    writeFileSync(join(safeBin, 'wget'), '#!/bin/sh\nif [ "${1:-}" = "--version" ]; then exit 1; fi\necho "BusyBox wget"\n');
    chmodSync(join(safeBin, 'wget'), 0o755);
    writeFileSync(join(safeBin, 'find'), '#!/bin/sh\nexec /usr/bin/find "$@"\n');
    chmodSync(join(safeBin, 'find'), 0o755);

    if (mutate) mutate(root);

    return spawnSync('/bin/sh', ['-ceu', inspectBody], {
      encoding: 'utf8',
      env: {
        PATH: `${usrLocal}/bin:${safeBin}`,
        VERIFY_APP_ROOT: appDir,
        VERIFY_USR_LOCAL: usrLocal,
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('verify-container.sh builds ephemeral image, verifies contents and endpoints, checks clean exit, and cleans up', () => {
  const res = runWithFakeDocker([]);
  assert.equal(res.status, 0, `${res.out}\n${res.err}`);

  const buildCall = res.calls.find(c => c.startsWith('build '));
  assert.ok(buildCall, `expected docker build call:\n${res.calls.join('\n')}`);
  assert.match(buildCall, /-f .*Dockerfile -t codename-kaiju-verify:/);

  const syntax = spawnSync('sh', ['-n'], { input: res.inspectBody, encoding: 'utf8' });
  assert.equal(syntax.status, 0, `inner container sh script must be valid POSIX sh:\n${syntax.stderr}`);

  const runBoot = res.calls.find(c => c.startsWith('run -d '));
  assert.ok(runBoot, `expected detached docker run -d:\n${res.calls.join('\n')}`);
  assert.ok(!runBoot.includes(' --rm '), 'detached container must not pass --rm so crash logs and exit code remain inspectable');
  assert.match(runBoot, /--cap-drop=ALL/);
  assert.match(runBoot, /--security-opt=no-new-privileges:true/);
  assert.match(runBoot, /--read-only\b/);
  assert.match(runBoot, /--tmpfs \/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777\b/);
  assert.match(runBoot, /--pids-limit=2048\b/);
  assert.doesNotMatch(runBoot, /(?:--memory|\s-m\s)/);
  assert.match(runBoot, /-v .*codename-kaiju-config-.*:\/app\/config/);

  assert.ok(res.calls.some(c => c.includes('http://127.0.0.1:1337/health')), 'must check /health');
  assert.ok(res.calls.some(c => c.includes('http://127.0.0.1:1337/')), 'must check /');
  assert.ok(res.calls.some(c => c.startsWith('stop ')), 'must stop container cleanly');
  assert.ok(res.calls.some(c => c.includes('{{.State.ExitCode}}')), 'must verify container exit code after stop');
  assert.ok(res.calls.some(c => c.startsWith('rm -f ')), 'must remove stopped container on exit');
  assert.ok(res.calls.some(c => c.startsWith('image rm ')), 'must remove ephemeral built image on exit');
});

test('verify-container.sh uses a caller-provided image tag without building or deleting it', () => {
  const res = runWithFakeDocker(['codename-kaiju:custom-tag']);
  assert.equal(res.status, 0, `${res.out}\n${res.err}`);
  assert.ok(!res.calls.some(c => c.startsWith('build ')), 'must not build when tag is given');
  assert.ok(!res.calls.some(c => c.startsWith('image rm ')), 'must not delete caller-provided image');
  assert.ok(res.calls.some(c => c.startsWith('rm -f ')), 'must still remove stopped container');
  assert.ok(res.calls.some(c => c.includes('codename-kaiju:custom-tag')), 'must inspect and run caller image');
});

test('verify-container.sh aborts before boot and removes ephemeral image when static inspection fails', () => {
  const res = runWithFakeDocker([], { inspectFail: true });
  assert.notEqual(res.status, 0, 'static inspection failure must fail');
  assert.ok(!res.calls.some(c => c.startsWith('run -d ')), 'must not boot container after static check fails');
  assert.ok(res.calls.some(c => c.startsWith('image rm ')), 'must still clean up ephemeral built image');
});

test('verify-container.sh rejects an image whose default Config.User is empty or root', () => {
  for (const imageUser of ['', 'root', '0', '0:0']) {
    const res = runWithFakeDocker([], { imageUser });
    assert.notEqual(res.status, 0, `Config.User=${JSON.stringify(imageUser)} must fail`);
    assert.match(res.err, /non-root USER/);
    assert.ok(!res.calls.some(c => c.startsWith('run -d ')), 'must not boot root-default image');
    assert.ok(res.calls.some(c => c.startsWith('image rm ')), 'must clean up ephemeral built image');
  }
});

test('verify-container.sh dumps container logs before removing container when startup crashes', () => {
  const res = runWithFakeDocker([], { containerCrashes: true });
  assert.notEqual(res.status, 0, 'crashed container must fail');
  const logsIdx = res.calls.findIndex(c => c.startsWith('logs '));
  const rmIdx = res.calls.findIndex(c => c.startsWith('rm -f '));
  assert.ok(logsIdx !== -1, 'must dump container logs on startup crash');
  assert.ok(rmIdx !== -1 && logsIdx < rmIdx, 'must dump logs before removing container');
  assert.match(res.err, /fake container logs/, 'container logs must actually be readable (not deleted by --rm)');
  assert.ok(res.calls.some(c => c.startsWith('image rm ')), 'must still clean up ephemeral built image');
});

test('verify-container.sh fails on unhealthy /health JSON and dumps logs before cleanup', () => {
  const res = runWithFakeDocker([], { healthBody: '{"status":"degraded"}' });
  assert.notEqual(res.status, 0, 'unhealthy /health must fail');
  assert.match(res.err, /fake container logs/);
  assert.ok(res.calls.some(c => c.startsWith('rm -f ')));
  assert.ok(res.calls.some(c => c.startsWith('image rm ')));
});

test('verify-container.sh fails when the start-up check does not say the Backend was reached, and dumps logs', () => {
  for (const startupCheck of [
    '{"reactor":"not reached","reactorDetail":"Codename: Kaiju could not reach the Yamata Reactor."}',
    '{"reactor":"not reached","altmount":"reached"}', '{"altmount":"not reached"}', '{"provider":"not set up"}', 'cut off {', '',
  ]) {
    const res = runWithFakeDocker([], { startupCheck });
    assert.notEqual(res.status, 0, `"${startupCheck}" must fail`);
    assert.match(res.err, /the Yamata Reactor was not reached/);
    assert.match(res.err, /fake container logs/);
    assert.ok(res.calls.some(c => c.startsWith('rm -f ')));
  }
});

test('verify-container.sh takes the word an image of 0.9.4 has for the Yamata Reactor', () => {
  const res = runWithFakeDocker([], { startupCheck: '{"version":"0.9.4","altmount":"reached","provider":"not set up"}' });
  assert.equal(res.status, 0, res.err);
});

test('verify-container.sh dumps logs when GET / fails or returns non-HTML', () => {
  for (const opts of [{ rootRequestFails: true }, { rootBody: 'not html at all' }] as const) {
    const res = runWithFakeDocker([], opts);
    assert.notEqual(res.status, 0);
    const logsIdx = res.calls.findIndex(c => c.startsWith('logs '));
    const rmIdx = res.calls.findIndex(c => c.startsWith('rm -f '));
    assert.ok(logsIdx !== -1 && rmIdx !== -1 && logsIdx < rmIdx, 'must dump logs before removing container');
    assert.match(res.err, /fake container logs/);
    assert.ok(res.calls.some(c => c.startsWith('image rm ')));
  }
});

test('verify-container.sh fails when container does not exit cleanly after docker stop', () => {
  const res = runWithFakeDocker([], { stopExitCode: 137 });
  assert.notEqual(res.status, 0, 'SIGKILL exit code 137 must fail clean-shutdown check');
  assert.match(res.err, /fake container logs/);
  assert.ok(res.calls.some(c => c.startsWith('rm -f ')));
  assert.ok(res.calls.some(c => c.startsWith('image rm ')));
});

test('in-container static check passes on clean fake root and fails on every forbidden/missing artifact', () => {
  const captured = runWithFakeDocker([]);
  assert.equal(captured.status, 0, captured.err);
  const inner = captured.inspectBody;
  assert.ok(inner.length > 0, 'must capture inner static check script');

  const clean = runInnerCheck(inner);
  assert.equal(clean.status, 0, `clean fake root must pass:\n${clean.stdout}\n${clean.stderr}`);

  for (const bin of ['npm', 'npx', 'corepack', 'yarn', 'yarnpkg']) {
    const r = runInnerCheck(inner, (root) => {
      const p = join(root, 'usr', 'local', 'bin', bin);
      writeFileSync(p, '#!/bin/sh\nexit 0\n');
      chmodSync(p, 0o755);
    });
    assert.notEqual(r.status, 0, `must fail when forbidden binary ${bin} is present`);
  }

  for (const dir of ['npm', 'corepack']) {
    const r = runInnerCheck(inner, (root) => {
      mkdirSync(join(root, 'usr', 'local', 'lib', 'node_modules', dir), { recursive: true });
    });
    assert.notEqual(r.status, 0, `must fail when /usr/local/lib/node_modules/${dir} is present`);
  }

  for (const mapPath of ['app/dist/server.js.map', 'app/ui/dist/assets/index.js.map']) {
    const r = runInnerCheck(inner, (root) => {
      const full = join(root, mapPath);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, '{}\n');
    });
    assert.notEqual(r.status, 0, `must fail when source map ${mapPath} is present`);
  }

  const missing = runInnerCheck(inner, root => rmSync(join(root, 'app/kaiju-distributor')));
  assert.notEqual(missing.status, 0, 'must fail when /app/kaiju-distributor is missing');
  const broken = runInnerCheck(inner, root => writeFileSync(join(root, 'app/kaiju-distributor'), '#!/no/such/loader\n'));
  assert.notEqual(broken.status, 0, 'must fail when the Yamata Reactor cannot start in the image');
  assert.match(broken.stderr, /Yamata Reactor does not run/);

  const withSvg = runInnerCheck(inner, (root) => {
    writeFileSync(join(root, 'app', 'ui', 'dist', 'icon.svg'), '<svg/>\n');
  });
  assert.notEqual(withSvg.status, 0, 'must fail when /app/ui/dist/icon.svg is present');

  for (const asset of REQUIRED_ASSETS) {
    const r = runInnerCheck(inner, (root) => {
      rmSync(join(root, 'app', 'ui', 'dist', asset));
    });
    assert.notEqual(r.status, 0, `must fail when required UI asset ${asset} is missing`);
  }
});
