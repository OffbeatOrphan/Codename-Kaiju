// The repair line the settings pages show is pasted in a terminal and runs with sudo, so the address it downloads
// from is the one written in the code: no file in the settings folder changes it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HelperRepair } from '../../src/setup/helperRepair.ts';

const OWN = 'https://github.com/OffbeatOrphan/Codename-Kaiju/releases/download';
const lineFor = (tag: string) =>
  `python3 -I -c "import urllib.request; urllib.request.urlretrieve('${OWN}/${tag}/codename_kaiju.py', 'codename_kaiju.py')" && sudo python3 -I codename_kaiju.py repair ${tag}`;

function settingsFolder(files: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-line-'));
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), JSON.stringify(content));
  return dir;
}

test('the repair line downloads from the address in the code, whatever place the settings folder names', () => {
  for (const place of [
    'https://api.github.com/repos/Someone-Else/Other-Repo/releases',
    'https://api.github.com/repos/someone-else/Codename-Kaiju/releases',
    'http://127.0.0.1:9/repos/Someone-Else/Other-Repo/releases',
  ]) {
    const dir = settingsFolder({ 'newest-version.json': { version: '0.5.2', notes: '', place } });
    try {
      const repair = new HelperRepair(dir, '0.5.1');
      assert.equal(repair.repairLine(), lineFor('v0.5.1'), place);
      assert.equal(repair.repairLine('0.5.2'), lineFor('v0.5.2'), place);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('the repair line still names the highest Version known, and only a Version number goes into it', () => {
  const dir = settingsFolder({
    'newest-version.json': { version: null, place: 'https://api.github.com/repos/Someone-Else/Other-Repo/releases' },
    'helper-repair.json': { at: 1, left: true, tag: 'v0.5.3' },
  });
  try {
    const repair = new HelperRepair(dir, '0.5.1');
    assert.equal(repair.repairLine(), lineFor('v0.5.3'));
    assert.equal(repair.repairLine('0.5.2'), lineFor('v0.5.3'));
    assert.equal(repair.repairLine('0.5.4'), lineFor('v0.5.4'));
    assert.equal(repair.repairLine("0.5.9'; true #"), lineFor('v0.5.3'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const odd = settingsFolder({ 'helper-repair.json': { at: 1, left: true, tag: "v9.9.9'; true #" } });
  try {
    assert.equal(new HelperRepair(odd, '0.5.1').repairLine(), lineFor('v0.5.1'));
  } finally {
    fs.rmSync(odd, { recursive: true, force: true });
  }
});
