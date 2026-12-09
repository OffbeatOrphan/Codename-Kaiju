// The layout check every fake-service shape test uses (fake TVDB, TMDB, AniList, the offline anime lists): a fake's
// reply must have the layout of the real service's captured reply. Only the layout (fields, nesting, types) is
// compared, never values.
import assert from 'node:assert/strict';

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * What every element of a captured array holds: the keys all of them have, each with its first non-null value (the
 * captured TVDB episodes are specials, some with airsBeforeSeason, some without).
 */
function commonElement(items: unknown[]): unknown {
  if (!items.every(isObject)) return items.find(v => v !== null) ?? null;
  const keys = Object.keys(items[0]).filter(k => items.every(i => k in (i as Record<string, unknown>)));
  return Object.fromEntries(keys.map(k => {
    const values = items.map(i => (i as Record<string, unknown>)[k]);
    return [k, values.every(Array.isArray) ? values.flat() : values.find(v => v !== null) ?? null];
  }));
}

/**
 * The fake's reply has the captured reply's layout: the same keys at every level, and the same type for each value,
 * null matching any type (a field the capture or the fake has empty); every element of a fake array has the layout
 * of the captured array's elements.
 */
export function assertLayout(fake: unknown, real: unknown, at = 'body'): void {
  if (fake === null || real === null) return;
  if (Array.isArray(real)) {
    assert.ok(Array.isArray(fake), `${at}: an array in the real reply`);
    if (real.length === 0) return;
    const element = commonElement(real);
    fake.forEach((v, i) => assertLayout(v, element, `${at}[${i}]`));
    return;
  }
  if (isObject(real)) {
    assert.ok(isObject(fake), `${at}: an object in the real reply`);
    assert.deepEqual(Object.keys(fake).sort(), Object.keys(real).sort(), `${at}: the fields of the real reply`);
    for (const k of Object.keys(real)) assertLayout(fake[k], real[k], `${at}.${k}`);
    return;
  }
  assert.equal(typeof fake, typeof real, `${at}: a ${typeof real} in the real reply`);
}

/** A loopback server per handler for a shape test; `closeAll` after the tests. */
export function loopback() {
  const http = import('node:http');
  const servers: import('node:http').Server[] = [];
  return {
    async listen(handler: import('node:http').RequestListener): Promise<string> {
      const s = (await http).createServer(handler);
      await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
      servers.push(s);
      return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
    },
    closeAll() { for (const s of servers) s.close(); },
  };
}
