"""Tests that hold the workflows to their safety rules: every job a pull request starts runs only in the owner's repo,
never in a fork's; every action from elsewhere runs by a full commit, every Go and Cargo tool by an exact version, and no npm
install runs a package's own scripts. Package flaws also scans the published image once a day, and Package
staleness runs once a month. The publishing workflow's own: test_publishversion.py.

    python3 -I -m unittest discover -s release -p 'test_workflows.py'
"""
import os
import re
import unittest

WORKFLOWS = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '.github', 'workflows')


def read(name):
    with open(os.path.join(WORKFLOWS, name)) as f:
        return f.read()


def jobs(text):
    """Each job's lines, from its id to the next job's."""
    return [job for job in re.split(r'^(?=  [\w-]+:\n)', text[re.search(r'^jobs:\n', text, re.M).end():], flags=re.M) if job.strip()]


def npm_installs(text):
    """Every npm install command in a workflow (`npm ci`, `npm install`, `npm i`, also after `--prefix <dir>` or
    `--prefix=<dir>`), up to the end of its line or the next command; comment lines are no commands."""
    text = re.sub(r'(?m)^\s*#.*$', '', text)
    return [m.strip() for m in re.findall(r'\bnpm (?:--prefix[= ]\S+ )?(?:ci|install|i)\b[^\n&;|]*', text)]


def permissions(text):
    """What a workflow grants: {'': the top-level grant, job id: the job's own}, each {scope: access}, or the bare value of
    an inline form (`{}`, `read-all`, `write-all`) as {'*': value}. A job that sets none is left out."""
    def grant(inline, block):
        if inline.strip():
            value = re.sub(r'\s+#.*', '', inline).strip()
            return {} if value == '{}' else {'*': value}
        pairs = (re.sub(r'\s+#.*', '', line).strip().split(':', 1) for line in block.splitlines() if line.strip())
        return {k.strip(): v.strip() for k, v in pairs}
    out = {}
    top = re.search(r'(?m)^permissions:(.*)\n((?:  .*\n)*)', text)
    if top:
        out[''] = grant(top[1], top[2])
    for job in jobs(text):
        own = re.search(r'(?m)^    permissions:(.*)\n((?:      .*\n)*)', job)
        if own:
            out[re.match(r'  ([\w-]+):', job)[1]] = grant(own[1], own[2])
    return out


class WorkflowTest(unittest.TestCase):
    def test_every_job_a_pull_request_starts_runs_only_in_the_owners_repo(self):
        for name in sorted(os.listdir(WORKFLOWS)):
            text = read(name)
            if not re.search(r'^  pull_request:', text, re.M):
                continue
            for job in jobs(text):
                with self.subTest(f'{name}: {job.splitlines()[0].strip()}'):
                    self.assertRegex(job, r"(?m)^    if: (?:always\(\) && )?github\.repository_owner == 'OffbeatOrphan'$")

    def test_every_action_from_elsewhere_runs_by_a_full_commit_with_its_tag_beside_it(self):
        """A tag can be moved upstream to other code; a commit cannot. The comment says which Version the commit is."""
        seen = 0
        for name in sorted(os.listdir(WORKFLOWS)):
            for line in re.findall(r'(?m)^\s+(?:- )?uses: (.+)$', read(name)):
                if line.startswith('./'):
                    continue  # this repo's own, pinned by the commit that runs
                seen += 1
                with self.subTest(f'{name}: {line}'):
                    self.assertRegex(line, r'^[\w.-]+/[\w.-]+(?:/[\w./-]+)?@[0-9a-f]{40} # v\d+\.\d+\.\d+$')
        self.assertGreater(seen, 20)

    def test_every_go_tool_runs_by_an_exact_version(self):
        seen = 0
        for name in sorted(os.listdir(WORKFLOWS)):
            for tool in re.findall(r'\bgo run (\S+)', read(name)):
                seen += 1
                with self.subTest(f'{name}: {tool}'):
                    self.assertRegex(tool, r'^[\w./-]+@v\d+\.\d+\.\d+$')
        self.assertGreater(seen, 0)

    def test_every_cargo_tool_is_installed_by_an_exact_version_with_its_own_lock_file(self):
        seen = 0
        for name in sorted(os.listdir(WORKFLOWS)):
            for command in re.findall(r'\bcargo install [^\n&;|]*', read(name)):
                seen += 1
                with self.subTest(f'{name}: {command}'):
                    self.assertRegex(command.strip(), r'^cargo install --locked --version \d+\.\d+\.\d+ [\w-]+$')
        self.assertGreater(seen, 0)

    def test_package_flaws_checks_the_rust_program(self):
        steps = re.split(r'(?m)^(?=      - )', jobs(read('package-flaws.yml'))[0])
        audits = [s for s in steps if '&& cargo audit\n' in s]
        self.assertEqual(len(audits), 1, steps)
        self.assertIn('\n        if: always()\n        working-directory: distributor\n', audits[0])

    def test_no_workflow_reads_the_go_module_that_is_gone(self):
        for name in sorted(os.listdir(WORKFLOWS)):
            with self.subTest(name):
                self.assertNotRegex(read(name), r'go\.mod|govulncheck|distributor/rust/')

    def test_no_npm_install_runs_a_packages_own_scripts(self):
        """`npm ci`, also as `npm ci --prefix ui` or `npm --prefix ui ci`, always with --ignore-scripts."""
        seen = 0
        for name in sorted(os.listdir(WORKFLOWS)):
            for command in npm_installs(read(name)):
                seen += 1
                with self.subTest(f'{name}: {command}'):
                    self.assertIn('--ignore-scripts', command.split())
        self.assertGreaterEqual(seen, 5)

    def test_the_npm_install_reader_sees_each_form(self):
        text = ('run: npm ci --no-audit\n  run: |\n    npm --prefix ui ci --x && npm run build\n    npm ci --prefix ui; ls\n'
                '    npm install left-pad\n    npm i --save-dev x | tee\n    npm --prefix=ui install\n    npm --prefix=ui i\n'
                '    npm init -y && npm run install-all && npm info x\n    # npm install runs nothing here\n')
        self.assertEqual(npm_installs(text), ['npm ci --no-audit', 'npm --prefix ui ci --x', 'npm ci --prefix ui',
                                              'npm install left-pad', 'npm i --save-dev x', 'npm --prefix=ui install',
                                              'npm --prefix=ui i'])

    def test_each_workflow_grants_only_what_it_needs(self):
        """The whole map: a new workflow, or a write access anywhere, is a change to this list. Only the chore issue,
        the draft Release and the image write anything."""
        read_only = {'': {'contents': 'read'}}
        expected = {
            'a4-isolated.yml': read_only,
            'ci.yml': read_only,
            'clean-copy-proof.yml': read_only,
            'distributor.yml': read_only,
            'integration-isolated.yml': read_only,
            'measure-brain-reads.yml': read_only,
            'package-flaws.yml': read_only,
            'package-staleness.yml': read_only,
            'publish-version.yml': {'': {}, 'draft': {'contents': 'write', 'packages': 'write'},
                                    'publish': {'contents': 'read', 'packages': 'write'}},
        }
        optional = {'clean-copy-proof.yml', 'measure-brain-reads.yml'}
        present = {name: permissions(read(name)) for name in sorted(os.listdir(WORKFLOWS))}
        self.assertEqual(present, {name: perms for name, perms in expected.items()
                                   if name not in optional or name in present})

    def test_the_permissions_reader_sees_each_form(self):
        text = ('permissions:\n  contents: read  # why\n  issues: write\n\njobs:\n  a:\n    permissions: {}\n'
                '  b:\n    permissions: write-all\n  c:\n    permissions:\n      packages: write\n    steps: []\n  d:\n    x: y\n')
        self.assertEqual(permissions(text), {'': {'contents': 'read', 'issues': 'write'}, 'a': {}, 'b': {'*': 'write-all'},
                                             'c': {'packages': 'write'}})

    def test_package_flaws_scans_the_published_image_once_a_day_and_never_on_a_pull_request(self):
        """The image people install, named by the newest published Release's Version file, is scanned with Grype: red on
        a high or critical flaw an update can cure. Pull requests keep only the package checks."""
        text = read('package-flaws.yml')
        self.assertRegex(text, r"(?m)^  schedule:\n    - cron: '\d+ \d+ \* \* \*'$")
        steps = [s for s in re.split(r'(?m)^(?=      - )', jobs(text)[0]) if 'grype' in s]
        self.assertEqual(len(steps), 1, steps)
        step = steps[0]
        self.assertRegex(step, r"(?m)^        if: always\(\) && github\.event_name != 'pull_request'$")
        self.assertIn('gh release download --repo OffbeatOrphan/Codename-Kaiju --pattern codename-kaiju-version.json', step)
        self.assertIn('\n          set -euo pipefail\n', step)
        # only Codename: Kaiju's, by fingerprint, matched on the whole value (grep would pass one good line of several)
        self.assertIn('\n          [[ "$image" =~ ^ghcr\\.io/offbeatorphan/codename-kaiju@sha256:[0-9a-f]{64}$ ]]\n', step)
        self.assertNotIn('grep', step)
        self.assertRegex(step, r'go run github\.com/anchore/grype/cmd/grype@v\d+\.\d+\.\d+ "registry:\$image" --fail-on high --only-fixed')
        self.assertIn('GH_TOKEN: ${{ github.token }}', step)
        self.assertEqual(re.findall(r'(?m)^    name: (.+)$', text), ['Package flaws'])  # .github/required-checks.txt names it

    def test_package_staleness_runs_once_a_month_and_never_on_a_pull_request(self):
        text = read('package-staleness.yml')
        self.assertEqual(re.search(r'(?m)^on:\n((?:  .*\n)*)', text)[1],
                         "  schedule:\n    - cron: '0 9 1 * *'\n  workflow_dispatch:\n")
        self.assertRegex(text, r'(?m)^permissions:\n  contents: read\n')
        self.assertIn('run: node scripts/package-staleness.mjs\n', text)
        self.assertTrue(os.path.isfile(os.path.join(WORKFLOWS, '..', '..', 'scripts', 'package-staleness.mjs')))
        self.assertRegex(jobs(text)[0], r"(?m)^    if: github\.repository_owner == 'OffbeatOrphan'$")

    def test_the_job_reader_sees_each_job(self):
        text = 'on:\n  pull_request:\njobs:\n  a:\n    if: x\n    steps: []\n  b-c:\n    runs-on: y\n'
        self.assertEqual(jobs(text), ['  a:\n    if: x\n    steps: []\n', '  b-c:\n    runs-on: y\n'])


if __name__ == '__main__':
    unittest.main()
