// The Playback page is built apart from the server and holds its own copy of the slow-click time's numbers. That the
// page's words and field use that copy: playback-entry-style-browser.test.ts, step 2b.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SLOW_CLICK } from '../../src/play/timeoutDefaults.ts';
import { SLOW_CLICK as ON_THE_PAGE } from '../../ui/src/app/pages/playback/slowClick.ts';

test('the Playback page has the server\'s default and longest slow-click time', () => {
  assert.deepEqual(ON_THE_PAGE, SLOW_CLICK);
});
