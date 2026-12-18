// The names Add gives a new Device profile: a fixed list of 25 hand-picked kaiju names, one picked at random among those
// no profile of the user has (case doesn't matter), and when all 25 are taken, a monster-film sequel of one ("Return of
// Shimagon"), never a number; past those 100, none: the user types one. The real server path (POST /api/profiles with no
// name, the suggestion before saving) is INT-DEVICE-PROFILES-001.
import test from 'node:test';
import assert from 'node:assert/strict';
import { KAIJU_NAMES, pickKaijuName } from '../../src/config/profileNames.ts';

/** The owner's list, in their order. */
const OWNERS_LIST = ['Shimagon', 'Funagon', 'Kirigon', 'Buchira', 'Hoshira', 'Inkora', 'Kemora', 'Yamirax', 'Kurerax',
  'Sunarax', 'Terulon', 'Nemulon', 'Utalon', 'Sawagar', 'Numagar', 'Tokagar', 'Akadax', 'Hebidax', 'Mizudax', 'Gorotor',
  'Mushitor', 'Hanetor', 'Kazemos', 'Otomos', 'Soramos'];

/** A stand-in for Math.random that always gives `x`. */
const always = (x: number) => () => x;

test('the list is the owner\'s 25 names, in their order, each unique', () => {
  assert.deepEqual([...KAIJU_NAMES], OWNERS_LIST);
  assert.equal(new Set(KAIJU_NAMES.map((n) => n.toLowerCase())).size, 25);
});

test('a user with only the default gets a name from the list, picked at random', () => {
  assert.equal(pickKaijuName(['King of the Kaiju'], always(0)), 'Shimagon');
  assert.equal(pickKaijuName(['King of the Kaiju'], always(0.999)), 'Soramos');
  assert.equal(pickKaijuName(['King of the Kaiju'], always(0.5)), 'Utalon');
});

test('a name a profile has is never given, whatever its case', () => {
  const used = ['King of the Kaiju', ...OWNERS_LIST.filter((n) => n !== 'Otomos').map((n) => n.toUpperCase())];
  for (const x of [0, 0.5, 0.999]) assert.equal(pickKaijuName(used, always(x)), 'Otomos');
});

test('with all 25 in use, a sequel of one is given, with no number in it; past the 100 sequels, the user is asked to type a name', () => {
  assert.equal(pickKaijuName(OWNERS_LIST, always(0)), 'Return of Shimagon');
  assert.equal(pickKaijuName(OWNERS_LIST, always(0.999)), 'Child of Soramos');
  const used = [...OWNERS_LIST];
  for (let i = 0; i < 100; i++) {
    const name = pickKaijuName(used, Math.random);
    assert.match(name, /^(Return|Revenge|Rise|Child) of [A-Z][a-z]+$/);
    assert.ok(!used.some((u) => u.toLowerCase() === name.toLowerCase()), `${name} was already in use`);
    used.push(name);
  }
  assert.throws(() => pickKaijuName(used, Math.random), { message: 'Every kaiju name is in use: type a name for the profile.' });
});
