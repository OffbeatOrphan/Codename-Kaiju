// "New link" on the Install page, through a real browser and over HTTP: each profile's row has a button that first warns,
// naming that profile, that its Player must add the add-on again; Cancel (or Escape) changes nothing; the button that
// does it replaces the link, shows the new one at once with the install help the page already has, and the old link
// answers nothing afterwards; it is read out, and focus goes to the new link's Copy link. A refusal, or no answer, is said
// in words and is gone when the dialog is opened again. The default profile has the button too. The real server on the UI world, with the
// Installer's helper file written by the test so the links show (as in ui-address-warning).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { chromium } from 'playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES, TMDB_KEY } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-UI-NEW-LINK-001', boundaries: [...UI_WORLD_BOUNDARIES, "The helper's file (config/helper.json) written by the test"], results: [] };
let failed = false;
const check = async (id, fn) => {
  if (failed) return report.results.push({ id, status: 'skipped', reason: 'an earlier step failed; the steps build on each other' });
  try { await fn(); report.results.push({ id, status: 'pass' }); } catch (e) { failed = true; report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) }); }
};

let world, browser;
try {
  world = await createUiWorld({ root, config: { searchConfig: { tmdbApiKey: TMDB_KEY } } });
  fs.writeFileSync(root + '/config/helper.json', JSON.stringify({ address: '192.168.1.20', port: 1338 }));
  const user = await world.setupUser();
  const { manifestKey, token } = user;
  await world.setUpBiome(user);
  const api = async (path, init = {}) => {
    const r = await fetch(world.base + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const bedroom = (await api('/api/profiles', { method: 'POST', body: JSON.stringify({ name: 'Bedroom' }) })).json;
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), token);
  const page = await ctx.newPage();
  const open = async () => {
    await page.goto(`http://localhost:${new URL(world.base).port}/install`);
    await page.locator('main h1').filter({ hasText: 'Install' }).waitFor();
  };
  const row = (name) => page.getByRole('region', { name, exact: true });
  const linkOf = (name) => row(name).getByRole('textbox', { name: `Manifest link for ${name}` }).inputValue();

  await check('every profile\'s row has a New link button, the default\'s too', async () => {
    await open();
    for (const name of ['King of the Kaiju', 'Bedroom']) await row(name).getByRole('button', { name: `New link for ${name}` }).waitFor();
    assert.match(await linkOf('Bedroom'), new RegExp(`/stremio/${bedroom.key}/manifest.json$`));
  });

  await check('the warning comes first and names the profile; Cancel and Escape change nothing', async () => {
    const button = row('Bedroom').getByRole('button', { name: 'New link for Bedroom' });
    await button.click();
    const dialog = page.getByRole('dialog', { name: 'Make a new link for Bedroom?' });
    await dialog.waitFor();
    await dialog.getByText('The player on Bedroom must add the add-on again with the new link.').waitFor();
    await dialog.getByText('a video it is playing stops').waitFor();
    assert.equal((await api('/api/profiles')).json.find((p) => p.name === 'Bedroom').key, bedroom.key, 'nothing changed by opening it');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });
    await button.click();
    await dialog.waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await button.evaluate((b) => document.activeElement === b), true, 'focus goes back to the button');
    assert.equal((await api('/api/profiles')).json.find((p) => p.name === 'Bedroom').key, bedroom.key);
  });

  await check('the new link is shown at once with the install help; the old one answers nothing; the other profile is untouched', async () => {
    const was = await linkOf('King of the Kaiju');
    const copy = row('Bedroom').getByRole('button', { name: 'Copy link' });
    await copy.click();
    await row('Bedroom').getByText(/^(Copied|Selected)/).waitFor();
    // The row's live regions as they are before: only words that come into one already there are read out.
    const live = await row('Bedroom').getByRole('status').elementHandles();
    await row('Bedroom').getByRole('button', { name: 'New link for Bedroom' }).click();
    await page.getByRole('button', { name: 'Make a new link for Bedroom' }).click();
    await row('Bedroom').getByText('New link made. Add it to the player on Bedroom').waitFor();
    await page.getByText('paste the link into the add-on search box, then press Install').first().waitFor();
    const said = await Promise.all(live.map((e) => e.evaluate((n) => (n.isConnected ? n.textContent : 'gone'))));
    assert.ok(said.some((t) => t.startsWith('New link made.')), `read out by a region that was there before: ${JSON.stringify(said)}`);
    assert.ok(!said.some((t) => /Copied|Selected/.test(t)), 'the new link has not been copied yet');
    assert.equal(await copy.evaluate((b) => document.activeElement === b), true, 'focus is on the new link\'s Copy link');
    const now = (await api('/api/profiles')).json.find((p) => p.name === 'Bedroom');
    assert.notEqual(now.key, bedroom.key);
    assert.match(await linkOf('Bedroom'), new RegExp(`/stremio/${now.key}/manifest.json$`), 'the new link is in its box');
    assert.equal(await linkOf('King of the Kaiju'), was);
    assert.equal((await fetch(`${world.base}/stremio/${bedroom.key}/manifest.json`)).status, 404);
    assert.equal((await fetch(`${world.base}/stremio/${now.key}/manifest.json`)).status, 200);
    assert.equal((await fetch(`${world.base}/stremio/${manifestKey}/manifest.json`)).status, 200);
  });

  await check('the default\'s warning says it stays the default; a refusal is said in words and the dialog stays', async () => {
    await row('King of the Kaiju').getByRole('button', { name: 'New link for King of the Kaiju' }).click();
    const dialog = page.getByRole('dialog', { name: 'Make a new link for King of the Kaiju?' });
    await dialog.getByText('stays the default Biome').waitFor();
    await page.route('**/api/profiles/*/new-link', (r) => r.fulfill({ status: 404, json: { error: 'No such Biome.' } }));
    await dialog.getByRole('button', { name: 'Make a new link for King of the Kaiju' }).click();
    await dialog.getByRole('alert').getByText('No such Biome.').waitFor();
    await page.unroute('**/api/profiles/*/new-link');
    // Opened again, it starts afresh: the old refusal is gone.
    const opener = row('King of the Kaiju').getByRole('button', { name: 'New link for King of the Kaiju' });
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });
    await opener.click();
    await dialog.getByText('stays the default Biome').waitFor();
    assert.equal(await dialog.getByText('No such Biome.').count(), 0, 'the old refusal is gone');
    // Codename: Kaiju stopped, or the network is down: what to do, in its own words.
    await page.route('**/api/profiles/*/new-link', (r) => r.abort());
    await dialog.getByRole('button', { name: 'Make a new link for King of the Kaiju' }).click();
    await dialog.getByRole('alert').getByText("Codename: Kaiju didn't answer. Check it is running, then try again.").waitFor();
    await page.unroute('**/api/profiles/*/new-link');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await opener.click();
    await dialog.getByText('stays the default Biome').waitFor();
    assert.equal(await dialog.getByText("didn't answer").count(), 0);
    assert.equal((await fetch(`${world.base}/stremio/${manifestKey}/manifest.json`)).status, 200, 'a refused one changed nothing');
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  await browser?.close();
  await world?.stop().catch(() => {});
}
if (report.status !== 'pass' && world) report.log = world.log().slice(-4000);
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
