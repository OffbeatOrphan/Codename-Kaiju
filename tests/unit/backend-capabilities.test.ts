// Pins what the Backend declares it can do. AltMount is the only
// Backend; the Play entry, the Play-time check's way in, is on for it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAltmountBackend, buildAltmountSettings } from '../../src/backends/altmount.js';
import { getActiveBackend } from '../../src/backends/index.js';
import { backendCapabilities } from '../../src/backends/capabilities.js';

test('the Backend is AltMount', () => {
  assert.equal(getActiveBackend().id, 'altmount');
  assert.equal(getActiveBackend().label, 'AltMount');
});

test('AltMount runs the Play entry (the Play-time check)', () => {
  const b = createAltmountBackend(buildAltmountSettings());
  assert.deepEqual({ ...b.capabilities }, { playEntry: true });
  assert.deepEqual({ ...backendCapabilities() }, { ...b.capabilities });
});
