"""Tests for the publishing workflow's script: `publishversion.py tag|draft|publish`.

Driven as the workflow calls it (`main` with the workflow's env), with a fake GitHub standing in for `gh` (Releases)
and `docker buildx imagetools` (the registry), at the commands the script sends, on a small made-up repo. Every
fingerprint and commit here is made up. The Release page's two lines are run
as the owner's terminal runs them: the download against the draft's files, then the Installer's program with the
stand-in computer of `installer/test_install.py`.
    python3 -I -m unittest discover -s release -p 'test_publishversion.py'
"""
import contextlib
import hashlib
import io
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import publishversion

REPO = 'OffbeatOrphan/Codename-Kaiju'
IMAGE = 'ghcr.io/offbeatorphan/codename-kaiju'
DIGEST = 'sha256:' + 'a' * 64
OTHER_DIGEST = 'sha256:' + 'b' * 64
AM = 'ghcr.io/kipsilabs/altmount@sha256:' + 'e' * 64  # as the Version files up to 0.8.0 name AltMount's image
HERE = os.path.dirname(os.path.abspath(__file__))
INSTALLER = os.path.normpath(os.path.join(HERE, '..', 'installer'))  # the Installer's program and its tests
sys.path.insert(0, INSTALLER)
import codename_kaiju  # noqa: E402  the Installer's program, as the Release's lines run it
import test_install  # noqa: E402  its stand-in computer
import test_signature  # noqa: E402  throwaway keys for the owner's signature

with open(os.path.join(INSTALLER, 'codename_kaiju.py')) as _f:
    PROGRAM = _f.read()  # the repo's own program: the made-up checkout carries it as the tagged commit's
KEYS = [test_signature.ThrowawayKey().public for _ in range(2)]  # in the made-up checkout, as the owner's main and spare
# The Release page's two lines, as the owner copies them: each downloads that Version's program from its own Release
# with Python (already on Ubuntu, and all the program needs), then runs it with sudo, and with -I, so root imports nothing
# from the terminal's folder.
LINE = ('python3 -I -c "import urllib.request; urllib.request.urlretrieve(\'https://github.com/OffbeatOrphan/Codename-Kaiju/releases/'
        'download/{tag}/codename_kaiju.py\', \'codename_kaiju.py\')" && sudo python3 -I codename_kaiju.py {command}')

NOTES = '### What is new\n\n- The play starts sooner.\n'  # a Version's written notes

# The development compose file's lines the Version's compose file is made from (a cut-down docker-compose.yml)
DEV_COMPOSE = """# Codename: Kaiju: `docker compose up -d`, then open http://<this machine>:1337.
# Settings live in ./config; keep the folder when you upgrade.
# This is the development copy, built from this folder: project codename-kaiju-dev, image codename-kaiju:dev, so it is never taken for
# the everyday Codename: Kaiju (project codename-kaiju), whose compose file comes with a Version.
name: codename-kaiju-dev

services:
  codename-kaiju:
    build: .
    image: codename-kaiju:dev
    ports: ["${CODENAME_KAIJU_PORT:-1337}:1337"]
    volumes: ["./config:/app/config"]
# dev-block: begin
    depends_on:
      config-owner: { condition: service_completed_successfully }
# dev-block: end
    restart: unless-stopped

# dev-block: begin
  config-owner:
    build: .
    image: codename-kaiju:dev
    user: "0:0"
# dev-block: end
"""


def done(code=0, out='', err=''):
    return subprocess.CompletedProcess([], code, out, err)


class FakeGitHub:
    """GitHub's Releases (through `gh`) and the registry (through `docker buildx imagetools`), as they answer.

    `releases`: dicts {id, tag_name, name, draft, prerelease, body, assets: {name: text}}; `registry`: {image tag: digest}.
    Its `imagetools create` copies the image as it is only with `--prefer-index=false`, as buildx does (v0.39's help: the
    default wraps a single image in a new index, so the new tag would name another fingerprint).
    Every command is kept in `calls`; one it does not know fails the test (a build is one: a publish builds nothing)."""

    def __init__(self, releases=(), registry=None):
        self.releases = [dict(r) for r in releases]
        self.registry = dict(registry or {})
        self.calls = []
        self.next_id = 1000

    def __call__(self, argv):
        argv = list(argv)
        self.calls.append(argv)
        if argv[:2] == ['gh', 'api']:
            return self.api(argv[2:])
        if argv[:3] == ['gh', 'release', 'create']:
            return self.create(argv[3:])
        if argv[:3] == ['gh', 'release', 'download']:
            return self.download(argv[3:])
        if argv[:4] == ['docker', 'buildx', 'imagetools', 'inspect']:
            return self.inspect(argv[4:])
        if argv[:4] == ['docker', 'buildx', 'imagetools', 'create']:
            return self.retag(argv[4:])
        raise AssertionError(f'a command the fake GitHub does not know: {argv}')

    def api(self, args):
        method = args[args.index('-X') + 1] if '-X' in args else 'GET'
        path = [a for a in args if a.startswith('repos/')][0]
        if method == 'GET' and path == f'repos/{REPO}/releases':
            assert '--paginate' in args and '--slurp' in args, args
            public = [{k: r[k] for k in ('id', 'tag_name', 'name', 'draft', 'prerelease')} for r in self.releases]
            return done(out=json.dumps([public[:2], public[2:]]))  # two pages
        if method == 'DELETE' and path.startswith(f'repos/{REPO}/releases/'):
            rid = int(path.rsplit('/', 1)[1])
            self.releases = [r for r in self.releases if r['id'] != rid]
            return done()
        raise AssertionError(f'a gh api call the fake GitHub does not know: {args}')

    def create(self, args):
        tag, files, i = None, [], 0
        opts = {}
        while i < len(args):
            a = args[i]
            if a in ('--title', '--notes-file', '--target', '-R', '--repo'):
                opts[a] = args[i + 1]
                i += 2
                continue
            if a.startswith('-'):
                opts[a] = True
            elif tag is None:
                tag = a
            else:
                files.append(a)
            i += 1
        assert opts.get('--draft'), f'a Release made not as a draft: {args}'
        assert opts.get('--verify-tag'), f'a Release made without --verify-tag: {args}'
        with open(opts['--notes-file']) as f:
            body = f.read()
        assets = {}
        for path in files:
            with open(path) as f:
                assets[os.path.basename(path)] = f.read()
        self.next_id += 1
        self.releases.append({'id': self.next_id, 'tag_name': tag, 'name': opts.get('--title'), 'draft': True,
                              'prerelease': bool(opts.get('--prerelease')), 'body': body, 'assets': assets})
        return done(out=f'https://github.com/{REPO}/releases/tag/untagged-{self.next_id}\n')

    def download(self, args):
        tag = args[0]
        pattern = args[args.index('--pattern') + 1]
        assert args[args.index('--output') + 1] == '-', args
        found = [r for r in self.releases if r['tag_name'] == tag]
        if not found:
            return done(1, err='release not found\n')
        if pattern not in found[-1]['assets']:
            return done(1, err='no assets match the file pattern\n')
        return done(out=found[-1]['assets'][pattern])

    def inspect(self, args):
        ref = [a for a in args if not a.startswith('-') and not a.startswith('{')][0]
        image, _, tag = ref.rpartition(':')
        assert image == IMAGE, ref
        if tag not in self.registry:
            return done(1, err=f'ERROR: {ref}: not found\n')
        return done(out=json.dumps({'mediaType': 'application/vnd.oci.image.manifest.v1+json',
                                    'digest': self.registry[tag], 'size': 1234}) + '\n')

    def retag(self, args):
        new = args[args.index('--tag') + 1]
        source = [a for a in args if '@sha256:' in a][0]
        image, _, digest = source.partition('@')
        assert image == IMAGE and new.startswith(IMAGE + ':'), args
        assert digest in self.registry.values(), f'no image with {digest} in the registry'
        if '--prefer-index=false' not in args:  # buildx's default: a new image index around it, a new fingerprint
            digest = 'sha256:' + hashlib.sha256(digest.encode()).hexdigest()
        self.registry[new.split(':', 2)[-1]] = digest
        return done()

    def drafts(self, tag):
        return [r for r in self.releases if r['tag_name'] == tag and r['draft']]


def install_lines(notes):
    """The lines in the notes' Install section, as the Release page shows them in their own code boxes."""
    section = re.search(r'(?ms)^### Install\n(.*?)(?=^### |\Z)', notes)
    return re.findall(r'(?m)^```sh\n(.*)\n```$', section.group(1)) if section else []


def release(rid, tag, draft=False, prerelease=False, assets=None):
    return {'id': rid, 'tag_name': tag, 'name': tag, 'draft': draft, 'prerelease': prerelease, 'body': '',
            'assets': assets or {}}


class Repo:
    """A made-up checkout of Codename: Kaiju, with package.json, the development compose file, the two programs and the written notes."""

    def __init__(self, number='0.1.0'):
        self.root = tempfile.mkdtemp(prefix='publishversion-')
        self.git('init', '-q', '-b', 'main')
        self.git('config', 'user.email', 'dev@example.invalid')
        self.git('config', 'user.name', 'Dev')
        self.write('package.json', json.dumps({'name': 'codename-kaiju', 'version': number}, indent=2))
        self.write('docker-compose.yml', DEV_COMPOSE)
        os.makedirs(os.path.join(self.root, 'installer'))
        self.write('installer/codename_kaiju.py', PROGRAM)
        self.write('installer/rescue.py', test_signature.rescue_program(*KEYS))
        os.makedirs(os.path.join(self.root, 'release', 'notes'))
        self.write(f'release/notes/{number}.md', NOTES)
        self.git('add', '-A')
        self.git('commit', '-q', '-m', 'start')

    def write(self, name, text):
        with open(os.path.join(self.root, name), 'w') as f:
            f.write(text)

    def git(self, *args):
        return subprocess.run(['git', '-C', self.root, *args], check=True, capture_output=True, text=True).stdout.strip()

    def head(self):
        return self.git('rev-parse', 'HEAD')

    def close(self):
        shutil.rmtree(self.root, ignore_errors=True)


class PublishCase(unittest.TestCase):
    def setUp(self):
        self.repo = Repo()
        self.addCleanup(self.repo.close)
        self.out_dir = tempfile.mkdtemp(prefix='publishversion-out-')
        self.addCleanup(shutil.rmtree, self.out_dir, True)

    def run_step(self, step, tag, github, actor='OffbeatOrphan', event='push', repo=REPO):
        """The script's step as the workflow runs it: (exit code, what it printed, its step outputs)."""
        output = os.path.join(self.out_dir, 'github_output')
        open(output, 'w').close()
        env = {'GITHUB_REPOSITORY': repo, 'GITHUB_REPOSITORY_OWNER': 'OffbeatOrphan', 'GITHUB_ACTOR': actor,
               'GITHUB_TRIGGERING_ACTOR': actor, 'GITHUB_EVENT_NAME': event, 'GITHUB_REF_NAME': tag,
               'GITHUB_REF': 'refs/tags/' + tag, 'GITHUB_SHA': self.repo.head(), 'GITHUB_OUTPUT': output,
               'RUNNER_TEMP': self.out_dir}
        printed = io.StringIO()
        with contextlib.redirect_stdout(printed), contextlib.redirect_stderr(printed):
            code = publishversion.main([step, '--root', self.repo.root], env=env, command=github)
        with open(output) as f:
            outputs = dict(line.split('=', 1) for line in f.read().splitlines() if '=' in line)
        return code, printed.getvalue(), outputs


class TagTest(PublishCase):
    """`tag`, the step before the build: it refuses a tag that must not make a Version, else says what to build."""

    def test_a_tag_of_the_wrong_form_is_refused(self):
        for tag in ('v0.1', 'v0.1.0-rc1', '0.1.0', 'vnext', 'v0.1.0-test', 'v0.1.0-test.x', 'v0.1.0-test.1-candidate'):
            code, said, outputs = self.run_step('tag', tag, FakeGitHub())
            self.assertEqual(code, 1, tag)
            self.assertIn(f'{tag} is not a Version tag', said)
            self.assertIn('vX.Y.Z or vX.Y.Z-test.N', said)
            self.assertEqual(outputs, {}, tag)

    def test_a_tag_with_another_number_than_the_package_is_refused(self):
        for tag in ('v0.2.0', 'v0.1.1-test.1', 'v1.0.0'):
            code, said, outputs = self.run_step('tag', tag, FakeGitHub())
            self.assertEqual(code, 1, tag)
            self.assertIn("Codename: Kaiju's own number (package.json) is 0.1.0", said)
            self.assertEqual(outputs, {}, tag)

    def test_a_number_with_a_published_release_is_refused(self):
        """A number is spent once published: a Release of it, published, refuses the tag (a Test Version's too)."""
        for tag, releases in (('v0.1.0', [release(1, 'v0.1.0')]),
                              ('v0.1.0-test.1', [release(1, 'v0.1.0-test.1', prerelease=True)]),
                              ('v0.1.0', [release(1, 'v0.0.9'), release(2, 'v0.1.0-test.1', prerelease=True),
                                          release(3, 'v0.1.0')])):
            code, said, outputs = self.run_step('tag', tag, FakeGitHub(releases))
            self.assertEqual(code, 1, tag)
            self.assertIn(f'Version {tag[1:]} is already published, and a published number is never built again', said)
            self.assertEqual(outputs, {}, tag)

    def test_a_tag_without_the_owners_two_keys_is_refused(self):
        """A Version whose rescue program lacks them would leave its computers taking no update ever again."""
        rsa = test_signature.ThrowawayKey('RSA').public
        for keys in ((), KEYS[:1], (KEYS[0], KEYS[0]), (KEYS[0], ''), (KEYS[0], KEYS[1][:-4]), (KEYS[0], 'é'), (KEYS[0], rsa),
                     (*KEYS, 'x')):
            self.repo.write('installer/rescue.py', test_signature.rescue_program(*keys))
            code, said, outputs = self.run_step('tag', 'v0.1.0', FakeGitHub())
            self.assertEqual(code, 1, keys)
            self.assertIn("the owner's main and spare key are not both in installer/rescue.py", said)
            self.assertEqual(outputs, {}, keys)
        os.remove(os.path.join(self.repo.root, 'installer', 'rescue.py'))
        code, said, outputs = self.run_step('tag', 'v0.1.0', FakeGitHub())
        self.assertEqual((code, outputs), (1, {}), said)
        self.assertIn('installer/rescue.py', said)

    def test_a_tag_without_written_notes_is_refused(self):
        """Before the build: the notes are never made from the commits."""
        path = os.path.join(self.repo.root, 'release', 'notes', '0.1.0.md')
        for text in (' \n', None):
            os.remove(path) if text is None else self.repo.write('release/notes/0.1.0.md', text)
            for tag in ('v0.1.0', 'v0.1.0-test.1'):
                for step in ('tag', 'draft'):
                    github = FakeGitHub([release(7, tag, draft=True)], {tag[1:] + '-candidate': DIGEST})
                    code, said, outputs = self.run_step(step, tag, github)
                    self.assertEqual((code, outputs), (1, {}), said)
                    self.assertIn('release/notes/0.1.0.md', said)
                    self.assertEqual([r['id'] for r in github.releases], [7])

    def test_notes_with_only_one_of_the_two_line_places_are_refused(self):
        """A place for the install line without one for the removal line, or the other way round, would leave a line out
        of the Release page: refused before the build."""
        for place in ('<!-- install line -->', '<!-- removal line -->'):
            self.repo.write('release/notes/0.1.0.md', f'### Install\n\nCopy this:\n\n{place}\n')
            for step in ('tag', 'draft'):
                github = FakeGitHub([release(7, 'v0.1.0', draft=True)], {'0.1.0-candidate': DIGEST})
                code, said, outputs = self.run_step(step, 'v0.1.0', github)
                self.assertEqual((code, outputs), (1, {}), said)
                self.assertIn('install line', said)
                self.assertIn('removal line', said)

    def test_drafts_and_other_numbers_do_not_refuse_a_tag(self):
        releases = [release(1, 'v0.1.0', draft=True), release(2, 'v0.1.0-test.1', prerelease=True),
                    release(3, 'v0.0.9')]
        code, said, _ = self.run_step('tag', 'v0.1.0', FakeGitHub(releases))
        self.assertEqual(code, 0, said)

    def test_anyone_but_the_owner_is_refused(self):
        """A second line behind GitHub's tag rule: the workflow runs only for the repo's owner, a re-run's too."""
        for actor, triggering in (('someone-else', 'someone-else'), ('OffbeatOrphan', 'someone-else')):
            github = FakeGitHub()
            output = os.path.join(self.out_dir, 'github_output')
            open(output, 'w').close()
            env = {'GITHUB_REPOSITORY': REPO, 'GITHUB_REPOSITORY_OWNER': 'OffbeatOrphan', 'GITHUB_ACTOR': actor,
                   'GITHUB_TRIGGERING_ACTOR': triggering, 'GITHUB_REF_NAME': 'v0.1.0', 'GITHUB_SHA': self.repo.head(),
                   'GITHUB_OUTPUT': output}
            for step in ('tag', 'draft', 'publish'):
                printed = io.StringIO()
                with contextlib.redirect_stdout(printed), contextlib.redirect_stderr(printed):
                    code = publishversion.main([step, '--root', self.repo.root], env=env, command=github)
                self.assertEqual(code, 1, (actor, triggering, step))
                self.assertIn('Only the owner publishes a Version', printed.getvalue())
            self.assertEqual(github.calls, [])
            with open(output) as f:
                self.assertEqual(f.read(), '')

    def test_another_repo_makes_no_version(self):
        """A repo that holds a copy of the workflow, with a Version tag in it, builds and publishes nothing."""
        for step in ('tag', 'draft', 'publish'):
            github = FakeGitHub()
            code, said, outputs = self.run_step(step, 'v0.1.0', github, repo='OffbeatOrphan/another')
            self.assertEqual(code, 1, step)
            self.assertIn(f'A Version is made only in {REPO}', said)
            self.assertEqual((github.calls, outputs), ([], {}), step)

    def test_a_version_tag_says_what_to_build(self):
        code, said, outputs = self.run_step('tag', 'v0.1.0', FakeGitHub())
        self.assertEqual(code, 0, said)
        self.assertEqual(outputs, {'number': '0.1.0', 'candidate': IMAGE + ':0.1.0-candidate'})

    def test_a_test_tag_builds_its_own_number(self):
        code, said, outputs = self.run_step('tag', 'v0.1.0-test.2', FakeGitHub())
        self.assertEqual(code, 0, said)
        self.assertEqual(outputs, {'number': '0.1.0-test.2', 'candidate': IMAGE + ':0.1.0-test.2-candidate'})


class DraftTest(PublishCase):
    """`draft`, after the image is pushed under its candidate tag: a hidden draft Release of the Version."""

    def draft(self, tag='v0.1.0', releases=(), registry=None):
        number = tag[1:]
        github = FakeGitHub(releases, registry if registry is not None else {number + '-candidate': DIGEST})
        code, said, _ = self.run_step('draft', tag, github)
        self.assertEqual(code, 0, said)
        drafts = github.drafts(tag)
        self.assertEqual(len(drafts), 1, github.releases)
        return drafts[0], github

    def test_a_version_tag_makes_a_draft(self):
        made, _ = self.draft('v0.1.0')
        self.assertEqual(made['name'], 'Codename: Kaiju 0.1.0')
        self.assertFalse(made['prerelease'])
        self.assertEqual(sorted(made['assets']), ['codename-kaiju-version.json', 'codename_kaiju.py', 'docker-compose.yml',
                                                  'rescue.py'])

    def test_a_test_tag_makes_a_pre_release_draft(self):
        made, _ = self.draft('v0.1.0-test.1')
        self.assertTrue(made['prerelease'])
        self.assertEqual(made['name'], 'Codename: Kaiju 0.1.0-test.1 (Test Version)')

    def test_the_version_file_holds_number_commit_and_the_images_fingerprint_and_no_other_image(self):
        """The candidate's fingerprint as the registry gives it back. A Version is one container since 0.9.0."""
        made, _ = self.draft('v0.1.0-test.1', registry={'0.1.0-test.1-candidate': DIGEST, '0.1.0-candidate': OTHER_DIGEST})
        v = json.loads(made['assets']['codename-kaiju-version.json'])
        self.assertEqual({k: x for k, x in v.items() if k not in ('compose', 'helper', 'rescue', 'place')},
                         {'version': '0.1.0-test.1', 'commit': self.repo.head(), 'codename_kaiju': f'{IMAGE}@{DIGEST}'})

    def test_the_version_file_names_every_file_of_the_release_by_fingerprint_and_where_to_look_for_versions(self):
        """The fingerprints are of the files as they are on the draft, byte for byte."""
        made, _ = self.draft('v0.1.0')
        v = json.loads(made['assets']['codename-kaiju-version.json'])
        for part, name in (('compose', 'docker-compose.yml'), ('helper', 'codename_kaiju.py'), ('rescue', 'rescue.py')):
            self.assertEqual(v[part], 'sha256:' + hashlib.sha256(made['assets'][name].encode()).hexdigest(), part)
        self.assertEqual(made['assets']['rescue.py'], test_signature.rescue_program(*KEYS))  # the tagged commit's
        self.assertEqual(v['place'], 'https://api.github.com/repos/OffbeatOrphan/Codename-Kaiju/releases')

    def test_a_commit_without_one_of_the_two_programs_makes_no_draft(self):
        for name in ('codename_kaiju.py', 'rescue.py'):
            with self.subTest(name=name):
                os.rename(os.path.join(self.repo.root, 'installer', name), os.path.join(self.repo.root, name))
                github = FakeGitHub([release(7, 'v0.1.0', draft=True)], {'0.1.0-candidate': DIGEST})
                code, said, _ = self.run_step('draft', 'v0.1.0', github)
                os.rename(os.path.join(self.repo.root, name), os.path.join(self.repo.root, 'installer', name))
                self.assertEqual(code, 1)
                self.assertIn(f'the tagged commit has no installer/{name}', said)
                self.assertEqual([r['id'] for r in github.releases], [7])

    def test_the_compose_file_is_project_codename_kaiju_with_its_one_image_by_fingerprint(self):
        made, _ = self.draft('v0.1.0')
        compose = made['assets']['docker-compose.yml']
        lines = compose.splitlines()
        self.assertIn('name: codename-kaiju', lines)
        self.assertNotIn('codename-kaiju-dev', compose)
        self.assertNotIn('build:', compose)
        self.assertNotIn('codename-kaiju:dev', compose)
        self.assertNotIn('development copy', compose)
        images = [line.strip() for line in lines if line.strip().startswith('image:')]
        self.assertEqual(images, [f'image: {IMAGE}@{DIGEST}'])
        self.assertNotRegex(compose, '(?i)altmount')
        self.assertIn('    volumes: ["./config:/app/config"]', lines)  # the rest kept as it is
        self.assertIn('Codename: Kaiju 0.1.0', lines[0])

    def test_what_only_the_development_copy_runs_is_left_out_of_a_versions_compose_file(self):
        """The one-off container that gives the development copy's folder to its user never reaches an installed copy."""
        compose = self.draft('v0.1.0')[0]['assets']['docker-compose.yml']
        self.assertNotRegex(compose, r'config-owner|dev-block|user: "0:0"')
        self.assertNotIn('depends_on', compose)  # nothing is left for it to name
        self.assertIn('    restart: unless-stopped\n', compose)  # the line after the cut ones stays

    def test_the_repos_own_compose_file_makes_one(self):
        """The real docker-compose.yml: a change the script cannot follow fails here, not when a Version is made."""
        with open(os.path.join(HERE, '..', 'docker-compose.yml')) as f:
            development = f.read()
        self.repo.write('docker-compose.yml', development)
        made, _ = self.draft('v0.1.0')
        compose = made['assets']['docker-compose.yml']
        self.assertIn('\nname: codename-kaiju\n', compose)
        self.assertNotRegex(compose, r'(?m)^\s+build:')
        images = re.findall(r'(?m)^\s+image: (\S+)$', compose)
        self.assertEqual(images[0], f'{IMAGE}@{DIGEST}')
        self.assertEqual([i for i in images if '@sha256:' not in i], [])
        self.assertNotRegex(compose, r'(?m)^ +depends_on: *\n(?! {6}\S)')  # Compose refuses one with nothing in it
        # no development comment reaches a user: the dev line's marker, test files, issue numbers
        self.assertNotRegex(compose, r'# dev:|dev-block|config-owner|tests?/|\.test\.|#\d{3}')
        self.assertNotRegex(compose, r'(?m)^\s+user: "?0')  # no installed container runs as root by this file
        self.assertEqual(compose.count('cap_drop: [ALL]'), len(images))  # each keeps only the powers it lists
        self.assertIn("# Codename: Kaiju's files belong to the folder's user too", compose)  # the user's comments stay

    def test_the_notes_are_the_written_text_and_nothing_of_the_commits(self):
        """The Version's name, the text of release/notes, then the Installer's two lines."""
        self.repo.git('commit', '-q', '--allow-empty', '-m', 'Merge pull request #12 from someone/fix-12\n\nA private title')
        for tag, name in (('v0.1.0', 'Codename: Kaiju 0.1.0'), ('v0.1.0-test.1', 'Codename: Kaiju 0.1.0-test.1 (Test Version)')):
            notes = self.draft(tag)[0]['body']
            self.assertTrue(notes.startswith(f'## {name}\n\n### What is new\n\n- The play starts sooner.\n\n### Install\n\n'), notes)
            for word in ('#12', 'private title', 'DRAFT', 'ull request'):
                self.assertNotIn(word, notes)
            self.assertIn('To remove Codename: Kaiju, copy this line. It keeps `~/codename-kaiju` with your settings, so', notes)
            self.assertEqual(install_lines(notes), [LINE.format(tag=tag, command=f'install {tag}'), LINE.format(tag=tag, command='remove')])

    def test_each_line_goes_where_the_notes_put_its_place(self):
        """The written notes may say where each line goes (`<!-- install line -->`, `<!-- removal line -->`): each is
        put there in its own code box, and no Install section is added at the end."""
        self.repo.write('release/notes/0.1.0.md', '### Install\n\nCopy this:\n\n<!-- install line -->\n\n'
                                                  '### Removing it\n\nCopy this:\n\n<!-- removal line -->\n\n### Credits\n\nThanks.\n')
        for tag in ('v0.1.0', 'v0.1.0-test.1'):
            notes = self.draft(tag)[0]['body']
            install = notes.index('```sh\n' + LINE.format(tag=tag, command=f'install {tag}') + '\n```')
            remove = notes.index('```sh\n' + LINE.format(tag=tag, command='remove') + '\n```')
            self.assertLess(notes.index('### Install'), install)
            self.assertLess(install, notes.index('### Removing it'))
            self.assertLess(notes.index('### Removing it'), remove)
            self.assertLess(remove, notes.index('### Credits'))
            self.assertEqual(notes.count('### Install'), 1)
            self.assertEqual(notes.count('```sh'), 2)
            self.assertNotIn('<!-- install line -->', notes)
            self.assertNotIn('<!-- removal line -->', notes)
            self.assertNotRegex(notes, r'#\d{3}')  # no issue number reaches a user

    def test_the_repos_own_notes_of_0_2_0_put_each_line_in_its_section(self):
        """The real release/notes/0.2.0.md, as the tag of 0.2.0 and of its Test Version read it: the install line in its
        Install section and the removal line in Removing it; a line left out fails here, not on the owner's Release page."""
        with open(os.path.join(HERE, 'notes', '0.2.0.md'), encoding='utf-8') as f:
            written = f.read()
        self.repo.write('package.json', json.dumps({'name': 'codename-kaiju', 'version': '0.2.0'}))
        self.repo.write('release/notes/0.2.0.md', written)
        self.repo.git('add', '-A')
        self.repo.git('commit', '-q', '-m', '0.2.0')
        for tag, name in (('v0.2.0', 'Codename: Kaiju 0.2.0'), ('v0.2.0-test.1', 'Codename: Kaiju 0.2.0-test.1 (Test Version)')):
            notes = self.draft(tag)[0]['body']
            self.assertTrue(notes.startswith(f'## {name}\n\n'), notes[:300])
            self.assertEqual(re.findall(r'(?m)^```sh\n(.*)\n```$', notes),
                             [LINE.format(tag=tag, command=f'install {tag}'), LINE.format(tag=tag, command='remove')])
            install = re.search(r'(?ms)^### Install\n(.*?)(?=^### |\Z)', notes).group(1)
            removing = re.search(r'(?ms)^### Removing it\n(.*?)(?=^### |\Z)', notes).group(1)
            self.assertIn(LINE.format(tag=tag, command=f'install {tag}'), install)
            self.assertIn(LINE.format(tag=tag, command='remove'), removing)

    def test_a_version_tag_carries_the_tagged_commits_program_and_both_lines(self):
        made, _ = self.draft('v0.1.0')
        self.assertEqual(made['assets']['codename_kaiju.py'], PROGRAM)
        self.assertEqual(install_lines(made['body']), [
            'python3 -I -c "import urllib.request; urllib.request.urlretrieve(\'https://github.com/OffbeatOrphan/Codename-Kaiju/'
            'releases/download/v0.1.0/codename_kaiju.py\', \'codename_kaiju.py\')" && sudo python3 -I codename_kaiju.py install v0.1.0',
            'python3 -I -c "import urllib.request; urllib.request.urlretrieve(\'https://github.com/OffbeatOrphan/Codename-Kaiju/'
            'releases/download/v0.1.0/codename_kaiju.py\', \'codename_kaiju.py\')" && sudo python3 -I codename_kaiju.py remove'])

    def test_a_test_versions_lines_carry_its_test_tag(self):
        made, _ = self.draft('v0.1.0-test.2')
        self.assertEqual(install_lines(made['body']), [LINE.format(tag='v0.1.0-test.2', command='install v0.1.0-test.2'),
                                                       LINE.format(tag='v0.1.0-test.2', command='remove')])
        self.assertEqual(made['assets']['codename_kaiju.py'], PROGRAM)

    def test_tagging_the_same_number_again_replaces_the_lines_and_the_program_with_the_new_commits(self):
        made, _ = self.draft('v0.1.0-test.1')
        newer = PROGRAM + '\n# a fix of the Installer, merged after the first tag\n'
        self.repo.write('installer/codename_kaiju.py', newer)
        self.repo.git('commit', '-q', '-am', 'fix the Installer')
        again, github = self.draft('v0.1.0-test.1', [dict(made, id=7)])  # the first tag's draft, still on GitHub
        self.assertNotEqual(again['id'], 7)
        self.assertEqual([r['id'] for r in github.releases], [again['id']])
        self.assertEqual(again['assets']['codename_kaiju.py'], newer)
        self.assertEqual(install_lines(again['body']), [LINE.format(tag='v0.1.0-test.1', command='install v0.1.0-test.1'),
                                                        LINE.format(tag='v0.1.0-test.1', command='remove')])
        self.assertEqual(again['body'].count('sudo python3 -I codename_kaiju.py'), 2)

    def test_the_lines_install_and_remove_this_version_from_its_own_release(self):
        """The owner's terminal: the line's download, run against the draft's files, then the program it fetched, run on
        the stand-in computer, finds everything it downloads on the same Release and installs; the second line removes."""
        with open(os.path.join(HERE, '..', 'docker-compose.yml')) as f:
            self.repo.write('docker-compose.yml', f.read())
        self.repo.git('commit', '-q', '-am', 'the real compose file')
        tag = 'v0.1.0-test.1'
        made, _ = self.draft(tag)
        release_files = {f'https://github.com/{REPO}/releases/download/{tag}/{name}': text.encode()
                         for name, text in made['assets'].items()}
        install, remove = install_lines(made['body'])
        home = tempfile.mkdtemp(prefix='publishversion-home-')
        self.addCleanup(shutil.rmtree, home, True)
        laptop = test_install.FakeLaptop(home)
        self.addCleanup(shutil.rmtree, laptop.root, True)
        laptop.downloads = dict(release_files)
        for line, command in ((install, ['install', tag]), (remove, ['remove'])):
            words = shlex.split(line)
            self.assertEqual(words[:3] + words[4:], ['python3', '-I', '-c', '&&', 'sudo', 'python3', '-I', 'codename_kaiju.py', *command])
            terminal = tempfile.mkdtemp(prefix='publishversion-terminal-')
            self.addCleanup(shutil.rmtree, terminal, True)

            def fetch(url, name):
                with open(os.path.join(terminal, name), 'wb') as f:
                    f.write(release_files[url])
            with mock.patch('urllib.request.urlretrieve', fetch):
                exec(words[3], {})
            with open(os.path.join(terminal, 'codename_kaiju.py')) as f:
                self.assertEqual(f.read(), PROGRAM)  # the Installer's program is this one: `codename_kaiju` below
            said = io.StringIO()
            with contextlib.redirect_stdout(said), contextlib.redirect_stderr(said):
                code = codename_kaiju.main(words[9:], laptop)
            self.assertEqual(code, 0, said.getvalue())
            if command[0] == 'install':
                with open(os.path.join(home, 'codename-kaiju', 'docker-compose.yml')) as f:
                    self.assertEqual(f.read(), made['assets']['docker-compose.yml'])
        self.assertEqual(sorted(os.listdir(os.path.join(home, 'codename-kaiju'))),
                         ['.env', 'codename-kaiju-version.json', 'config', 'docker-compose.yml'])

    def test_tagging_the_same_number_again_replaces_the_draft(self):
        old = release(7, 'v0.1.0', draft=True, assets={'codename-kaiju-version.json': '{"version": "0.1.0"}'})
        twin = release(8, 'v0.1.0', draft=True)
        kept = [release(1, 'v0.0.9'), release(2, 'v0.1.0-test.1', draft=True, prerelease=True)]
        made, github = self.draft('v0.1.0', [old, twin] + kept)
        self.assertNotIn(made['id'], (7, 8))
        self.assertEqual(sorted(r['id'] for r in github.releases), [1, 2, made['id']])
        deletes = [c for c in github.calls if '-X' in c]
        self.assertEqual(sorted(c[-1] for c in deletes), [f'repos/{REPO}/releases/7', f'repos/{REPO}/releases/8'])

    def test_a_published_number_is_refused_and_nothing_is_made(self):
        github = FakeGitHub([release(1, 'v0.1.0')], {'0.1.0-candidate': DIGEST})
        code, said, _ = self.run_step('draft', 'v0.1.0', github)
        self.assertEqual(code, 1)
        self.assertIn('already published', said)
        self.assertEqual([r['id'] for r in github.releases], [1])

    def test_a_candidate_missing_from_the_registry_makes_no_draft(self):
        github = FakeGitHub([release(7, 'v0.1.0', draft=True)], {})
        code, said, _ = self.run_step('draft', 'v0.1.0', github)
        self.assertEqual(code, 1)
        self.assertIn(f'{IMAGE}:0.1.0-candidate', said)
        self.assertEqual([r['id'] for r in github.releases], [7])  # the old draft stays


class PublishTest(PublishCase):
    """`publish`, on the owner's publish of a draft: the Version's own number as a tag on the same image, nothing built."""

    def published(self, tag, version_file, registry):
        assets = {'codename-kaiju-version.json': json.dumps(version_file), 'docker-compose.yml': 'name: codename-kaiju\n'}
        return FakeGitHub([release(5, tag, prerelease='-test.' in tag, assets=assets)], registry)

    def version_file(self, number, digest=DIGEST):
        return {'version': number, 'commit': self.repo.head(), 'codename_kaiju': f'{IMAGE}@{digest}'}

    def test_a_publish_tags_the_same_fingerprint_with_the_number_and_builds_nothing(self):
        github = self.published('v0.1.0', self.version_file('0.1.0'),
                                {'0.1.0-candidate': DIGEST, '0.1.0-test.1-candidate': OTHER_DIGEST})
        code, said, _ = self.run_step('publish', 'v0.1.0', github, event='release')
        self.assertEqual(code, 0, said)
        self.assertEqual(github.registry, {'0.1.0-candidate': DIGEST, '0.1.0-test.1-candidate': OTHER_DIGEST,
                                           '0.1.0': DIGEST})
        self.assertEqual([c[:4] for c in github.calls], [['gh', 'release', 'download', 'v0.1.0'],
                                                         ['docker', 'buildx', 'imagetools', 'create']])
        self.assertNotIn('latest', json.dumps(github.calls))

    def test_a_test_version_is_tagged_with_its_own_number(self):
        github = self.published('v0.1.0-test.1', self.version_file('0.1.0-test.1', OTHER_DIGEST),
                                {'0.1.0-test.1-candidate': OTHER_DIGEST})
        code, said, _ = self.run_step('publish', 'v0.1.0-test.1', github, event='release')
        self.assertEqual(code, 0, said)
        self.assertEqual(github.registry['0.1.0-test.1'], OTHER_DIGEST)

    def test_the_fingerprint_is_the_version_files_not_the_candidate_tags(self):
        """The candidate tag may have moved since (a later tag of the number): the published Release names the image."""
        github = self.published('v0.1.0', self.version_file('0.1.0', DIGEST),
                                {'0.1.0-candidate': OTHER_DIGEST, 'older': DIGEST})
        code, said, _ = self.run_step('publish', 'v0.1.0', github, event='release')
        self.assertEqual(code, 0, said)
        self.assertEqual(github.registry['0.1.0'], DIGEST)

    def test_a_version_file_naming_no_part_and_one_naming_every_part_are_both_accepted(self):
        part = 'sha256:' + 'c' * 64
        for more in ({}, {'compose': part, 'helper': part, 'rescue': part, 'place': 'https://example.invalid/releases'}):
            github = self.published('v0.1.0', {**self.version_file('0.1.0'), **more}, {'0.1.0-candidate': DIGEST})
            code, said, _ = self.run_step('publish', 'v0.1.0', github, event='release')
            self.assertEqual(code, 0, said)
            self.assertEqual(github.registry['0.1.0'], DIGEST)

    def test_a_version_file_of_0_8_0_with_its_altmount_is_still_accepted(self):
        """Versions up to 0.8.0 name AltMount's image too, and are read for as long as they can be gone back to."""
        github = self.published('v0.1.0', {**self.version_file('0.1.0'), 'altmount': AM}, {'0.1.0-candidate': DIGEST})
        code, said, _ = self.run_step('publish', 'v0.1.0', github, event='release')
        self.assertEqual((code, github.registry.get('0.1.0')), (0, DIGEST), said)

    def test_a_release_without_a_usable_version_file_tags_nothing(self):
        for assets, words in (({}, 'holds no codename-kaiju-version.json'),
                              ({'codename-kaiju-version.json': json.dumps(self.version_file('0.1.0-test.1'))},
                               'names Version 0.1.0-test.1'),
                              ({'codename-kaiju-version.json': 'not json'}, 'is not JSON'),
                              ({'codename-kaiju-version.json': json.dumps({**self.version_file('0.1.0'), 'codename_kaiju': 'x:1'})},
                               'its codename_kaiju does not name an image by its fingerprint'),
                              ({'codename-kaiju-version.json': json.dumps({**self.version_file('0.1.0'), 'commit': 'main'})},
                               'its commit is not a commit id'),
                              ({'codename-kaiju-version.json': json.dumps({**self.version_file('0.1.0'), 'rescue': 'x'})},
                               'its rescue is not a fingerprint'),
                              ({'codename-kaiju-version.json': json.dumps({**self.version_file('0.1.0'), 'altmount': 'altmount:v1'})},
                               'its altmount does not name an image by its fingerprint'),
                              ({'codename-kaiju-version.json': json.dumps({**self.version_file('0.1.0'), 'altmount': None})},
                               'its altmount does not name an image by its fingerprint'),
                              ({'codename-kaiju-version.json': json.dumps({**self.version_file('0.1.0'),
                                                                      'codename_kaiju': 'ghcr.io/someone/codename-kaiju@' + DIGEST})},
                               "is not Codename: Kaiju's image in " + IMAGE)):
            github = FakeGitHub([release(5, 'v0.1.0', assets=assets)], {'0.1.0-candidate': DIGEST})
            code, said, _ = self.run_step('publish', 'v0.1.0', github, event='release')
            self.assertEqual(code, 1, assets)
            self.assertIn(words, said)
            self.assertEqual(github.registry, {'0.1.0-candidate': DIGEST})

    def test_a_release_of_no_version_tag_tags_nothing(self):
        github = FakeGitHub([release(5, 'notes-2026', assets={})], {})
        code, said, _ = self.run_step('publish', 'notes-2026', github, event='release')
        self.assertEqual(code, 1)
        self.assertIn('notes-2026 is not a Version tag', said)
        self.assertEqual(github.calls, [])


class WorkflowFileTest(unittest.TestCase):
    """`.github/workflows/publish-version.yml`: run only by a Version tag or a Release published, only checkout, build,
    push and this script, and only the permissions it needs (read as text: these tests use no YAML library)."""

    def setUp(self):
        with open(os.path.join(HERE, '..', '.github', 'workflows', 'publish-version.yml')) as f:
            self.text = f.read()

    def block(self, key):
        """The lines of the top-level block `key:` (its indented lines, comments dropped)."""
        m = re.search(rf'(?m)^{key}:\n((?:[ \t]+.*\n|\n)*)', self.text)
        self.assertIsNotNone(m, key)
        return [re.sub(r'\s+#.*', '', line).rstrip() for line in m.group(1).splitlines() if line.strip()]

    def test_it_runs_on_a_version_tag_and_a_release_published_only(self):
        on = self.block('on')
        self.assertEqual([on[0], on[2:]], ['  push:', ['  release:', '    types: [published]']])
        self.assertIn('\nname: Publish a Version\n', self.text)

    def test_its_tag_filter_takes_the_two_version_tag_forms_only(self):
        """GitHub's filter patterns (`[0-9]` a character of the range, `+` one or more of what is before it, `*` any run
        but `/`, `?` one or none; the rest literal), read as GitHub reads them."""
        line = self.block('on')[1]
        self.assertTrue(line.startswith('    tags: ['), line)
        patterns = [p.strip().strip("'\"") for p in line.split('[', 1)[1].rsplit(']', 1)[0].split(',')]

        def regex(pattern):
            out, i = '', 0
            while i < len(pattern):
                c = pattern[i]
                if c == '[':
                    j = pattern.index(']', i)
                    out, i = out + pattern[i:j + 1], j + 1
                    continue
                out += {'*': '[^/]*', '+': '+', '?': '?'}.get(c, re.escape(c))
                i += 1
            return re.compile(out + r'\Z')
        runs = lambda tag: any(regex(p).match(tag) for p in patterns)  # noqa: E731
        for tag in ('v0.1.0', 'v10.20.30', 'v0.1.0-test.1', 'v0.1.0-test.12'):
            self.assertTrue(runs(tag), tag)
        for tag in ('v0.1', 'vnext', 'v0.1.0-rc1', 'v0.1.0-test', 'v0.1.0-test.x', 'v0.1.0-candidate', 'v0.1.0-test.1-x',
                    'voice-test-next', 'v1.2.3.4', '0.1.0'):
            self.assertFalse(runs(tag), tag)

    def job_permissions(self, job):
        """The lines of job `job`'s own `permissions:` block (comments dropped)."""
        m = re.search(rf'(?m)^  {job}:\n(?:    .*\n|\n)*?    permissions:\n((?:      .*\n)*)', self.text)
        self.assertIsNotNone(m, job)
        return [re.sub(r'\s+#.*', '', line).strip() for line in m.group(1).splitlines() if line.strip()]

    def test_it_grants_nothing_but_what_each_job_needs(self):
        """No job gets more than its own steps use: the draft writes the Release and pushes the image; the publish
        reads the Release and tags the image."""
        self.assertIn('\npermissions: {}\n', self.text)
        self.assertEqual(self.job_permissions('draft'), ['contents: write', 'packages: write'])
        self.assertEqual(self.job_permissions('publish'), ['contents: read', 'packages: write'])
        self.assertEqual(self.text.count('permissions:'), 3)

    def test_it_holds_only_checkout_build_push_and_the_script(self):
        uses = re.findall(r'(?m)^\s+(?:- )?uses: (\S+)', self.text)
        self.assertEqual(sorted({u.split('@')[0] for u in uses}),
                         ['actions/checkout', 'docker/build-push-action', 'docker/login-action', 'docker/setup-buildx-action'])
        runs = re.findall(r'(?m)^\s+(?:- )?run: ?(.*)', self.text)
        self.assertEqual(runs, ['python3 release/publishversion.py tag', 'python3 release/publishversion.py draft',
                                'python3 release/publishversion.py publish'])

    def test_it_runs_each_action_by_a_full_commit_with_its_tag_beside_it(self):  # a tag moved upstream runs nothing here
        uses = re.findall(r'(?m)^\s+(?:- )?uses: (.+)$', self.text)
        self.assertTrue(uses)
        for line in uses:
            with self.subTest(line):
                self.assertRegex(line, r'^[\w.-]+/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$')

    def test_it_builds_once_for_amd64_with_the_tags_number_and_pushes_the_candidate(self):
        self.assertEqual(self.text.count('docker/build-push-action'), 1)
        for line in ('platforms: linux/amd64', 'build-args: VERSION=${{ steps.version.outputs.number }}',
                     'tags: ${{ steps.version.outputs.candidate }}', 'org.opencontainers.image.revision=${{ github.sha }}',
                     'org.opencontainers.image.version=${{ steps.version.outputs.number }}', 'push: true'):
            self.assertIn(line, self.text)
        self.assertNotIn(':latest', self.text)  # no latest tag: installs name fingerprints


if __name__ == '__main__':
    unittest.main()
