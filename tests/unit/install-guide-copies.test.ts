// The install guide's words on copies: a copy or backup of the app's folder holds all the logins (security work, part T3).
// Run: node --import tsx --test tests/unit/install-guide-copies.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('the install guide says a copy or backup of the folder holds all the logins', () => {
  const guide = fs.readFileSync(new URL('../../INSTALLATION.md', import.meta.url), 'utf8');
  assert.match(guide, /A copy or backup of `~\/codename-kaiju`[^.]*holds all the logins/);
});
