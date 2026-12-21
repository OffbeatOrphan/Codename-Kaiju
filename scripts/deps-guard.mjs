// Stops a test run on the wrong Node, or on packages that are not the ones package-lock.json names:
//   node scripts/deps-guard.mjs [folder ...]   the folders whose packages are compared: "." (the default), "ui"
// The right Node is the one the Dockerfile builds on. package.json's test commands run this first. It only reads: exit 0
// and no word when all is well, else exit 1 with what is wrong and the command that puts it right.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const SHOWN = 5;

const readJson = path => {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
};

function wrongNode() {
  const wanted = /^FROM (?:--platform=\S+ )?node:(\d+)/m.exec(readFileSync(join(REPO, 'Dockerfile'), 'utf8'))?.[1];
  if (!wanted) return ['The Dockerfile names no Node version (a line such as "FROM node:24-alpine"), so this one cannot be checked.'];
  if (process.versions.node.split('.')[0] === wanted) return [];
  return [`This is Node ${process.versions.node}, but the tests need Node ${wanted}, the version the Dockerfile builds on.`,
    `Switch to Node ${wanted} (with nvm: \`nvm install ${wanted}\`), then run \`npm ci\`.`];
}

function stalePackages(folder) {
  const locked = readJson(join(REPO, folder, 'package-lock.json'))?.packages;
  if (!locked) return [`${join(folder, 'package-lock.json')} cannot be read.`];
  const wrong = [];
  for (const [path, { version, link, optional, devOptional }] of Object.entries(locked)) {
    if (!path || link) continue; // the project itself, or a link to a folder of ours
    const installed = readJson(join(REPO, folder, path, 'package.json'))?.version;
    if (installed === version) continue;
    if (!installed && (optional || devOptional)) continue; // npm leaves out those made for another kind of computer
    wrong.push(`${path}: ${installed ? `${installed} is installed` : 'not installed'}, package-lock.json has ${version}`);
  }
  // npm's own list of what it installed: one the lockfile no longer has is left over from an older install.
  const installed = readJson(join(REPO, folder, 'node_modules/.package-lock.json'))?.packages ?? {};
  for (const [path, { version }] of Object.entries(installed)) {
    if (!locked[path]) wrong.push(`${path}: ${version} is installed, package-lock.json does not have it`);
  }
  if (!wrong.length) return [];
  return [`The packages in ${join(folder, 'node_modules')} do not match package-lock.json (${wrong.length} differ):`,
    ...wrong.slice(0, SHOWN).map(line => `  ${line.replace('node_modules/', '')}`),
    ...(wrong.length > SHOWN ? [`  and ${wrong.length - SHOWN} more`] : []),
    `Run \`${folder === '.' ? 'npm ci' : `npm --prefix ${folder} ci`}\`, then start the tests again.`];
}

const folders = process.argv.length > 2 ? process.argv.slice(2) : ['.'];
const nodeProblem = wrongNode();
// On the wrong Node the packages are not looked at: they are installed again after the switch anyway.
const problems = nodeProblem.length ? nodeProblem : folders.flatMap(stalePackages);
if (problems.length) {
  console.error(['The tests did not start.', ...problems].join('\n'));
  process.exit(1);
}
