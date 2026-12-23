// Where the tests find the real compiled Rust program (`kaiju-distributor`, the Yamata Reactor).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

/** The program: the one KAIJU_REACTOR_BIN (or KAIJU_DISTRIBUTOR_BIN) names and no other, else one built here or in the image. */
export function findReactorBinary(env = process.env, root = REPO_ROOT) {
  const named = env.KAIJU_REACTOR_BIN?.trim() || env.KAIJU_DISTRIBUTOR_BIN?.trim();
  const candidates = named ? [named] : [
    // The Rust program's folder, and where it was before it took the Go program's place.
    ...['distributor', 'distributor/rust'].flatMap(dir => ['debug', 'release'].map(kind => path.join(root, dir, `target/${kind}/kaiju-distributor`))),
    '/app/yamata-reactor/kaiju-distributor',
    '/app/kaiju-distributor',
  ];
  for (const bin of candidates) {
    if (fs.statSync(bin, { throwIfNoEntry: false })?.isFile()) return bin;
  }
  throw new Error(
    `Compiled kaiju-distributor binary not found. Checked:\n  ${candidates.join('\n  ')}\n` +
    'Build it with: PATH="$HOME/.cargo/bin:$PATH" cargo build --manifest-path distributor/Cargo.toml --bin kaiju-distributor',
  );
}

/**
 * For a unit test that needs the program: where it is, and node:test's `skip`. The unit tests also run where nothing built it
 * (GitHub's `Small tests: app`): there the test is skipped and says so. Where KAIJU_REACTOR_BIN names one, as GitHub's
 * `Distributor test` does, a missing program is a failure.
 */
export function reactorForUnitTest(env = process.env, root = REPO_ROOT) {
  try {
    return { bin: findReactorBinary(env, root), skip: false };
  } catch (e) {
    if (env.KAIJU_REACTOR_BIN?.trim() || env.KAIJU_DISTRIBUTOR_BIN?.trim()) throw e;
    return { bin: '', skip: 'the Rust program is not built here; GitHub\'s "Distributor test" runs this test with it' };
  }
}
