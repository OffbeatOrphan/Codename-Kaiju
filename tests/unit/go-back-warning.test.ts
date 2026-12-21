// Going back to a Version before 0.5.0 can reopen settings without a sign-in, because Versions before 0.5.0 allowed
// running with no login and Go back puts that copy of the settings back.
// Run: node --import tsx --test tests/unit/go-back-warning.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isBeforeMandatoryLogin,
  goBackNoLoginWarning,
  goBackLoses,
  NO_LOGIN_GO_BACK_WARNING,
} from '../../ui/src/app/version/goBackWarning.ts';

test('Versions strictly below 0.5.0 warn that going back can reopen settings with no login', () => {
  for (const version of ['0.0.0', '0.1.1', '0.3.0', '0.4.0', '0.4.9', '0.5.0-test.1']) {
    assert.equal(isBeforeMandatoryLogin(version), true, version);
    assert.equal(goBackNoLoginWarning(version), NO_LOGIN_GO_BACK_WARNING, version);
  }
});

test('0.5.0 and newer Versions do not trigger the pre-0.5.0 no-login warning', () => {
  for (const version of ['0.5.0', '0.5.1', '0.5.1-test.1', '0.6.0', '0.10.0', '1.0.0']) {
    assert.equal(isBeforeMandatoryLogin(version), false, version);
    assert.equal(goBackNoLoginWarning(version), null, version);
  }
});

test('invalid or empty version values do not trigger the no-login warning', () => {
  for (const version of ['', ' ', 'invalid', 'v0.4.0', '0.4', '0.4.0\n', '-0.4.0', '0.4.0-beta.1', null, undefined, 4]) {
    assert.equal(isBeforeMandatoryLogin(version), false, String(version));
    assert.equal(goBackNoLoginWarning(version), null, String(version));
  }
});

test('goBackLoses includes the no-login warning only for targets below 0.5.0 and composes extra notices cleanly', () => {
  assert.equal(
    goBackLoses('0.5.1', '0.4.0'),
    `Settings changed since the update to 0.5.1 are lost. ${NO_LOGIN_GO_BACK_WARNING}`,
  );
  assert.equal(
    goBackLoses('0.5.1', '0.5.0'),
    'Settings changed since the update to 0.5.1 are lost.',
  );
  assert.equal(
    goBackLoses('0.5.1', '0.4.0', 'Install links go back too.'),
    `Settings changed since the update to 0.5.1 are lost. Install links go back too. ${NO_LOGIN_GO_BACK_WARNING}`,
  );
  assert.equal(
    goBackLoses('0.5.1', '0.5.0', 'Install links go back too.'),
    'Settings changed since the update to 0.5.1 are lost. Install links go back too.',
  );
});
