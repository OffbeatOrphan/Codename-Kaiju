"""Tests for the update itself, done by the new Version's Kaiju Version Helper,
and for going back by itself when it fails, on test_hand_over.py's stand-in computer: a request from Codename: Kaiju, A's
helper handing over, B's (this repo's program) doing the update and the real rescue program looking every minute. Docker is a stand-in that holds containers and images; its
Codename: Kaiju answers with its Version's number and writes the start-up check as Codename: Kaiju does.
    python3 -I -m unittest discover -s installer -p 'test_update.py'
"""
import contextlib
import functools
import hashlib
import http.server
import io
import json
import os
import shutil
import threading
import time
import unittest
from unittest import mock

import codename_kaiju
import test_hand_over
from test_hand_over import A, HELPERS, OTHER_UNIT, UNIT, helper
from test_install import snapshot, stored, tree, version_compose
from test_rescue import full_disk
from test_signature import rescue_program

B = helper(then='# the helper of 0.1.2')
COMPOSE, VERSION_FILE, SIGNATURE = 'docker-compose.yml', 'codename-kaiju-version.json', 'codename-kaiju-version.json.sig'
GOOD = {'altmount': 'reached', 'provider': 'logged in'}


# The made-up Versions that run AltMount in a container of its own, as every one up to 0.8.0: A (0.1.1) stands for 0.8.0, and
# B (0.1.2), which is one container, for 0.9.0. So every update here, and every way back from one, is that step.
WITH_ALTMOUNT = ('0.1.0', '0.1.1')


def images(number):
    """A made-up Version's images: (Codename: Kaiju's,), and AltMount's after it when it has one."""
    def made_up(name):
        return hashlib.sha256(f'{name} {number}'.encode()).hexdigest()
    return (f"ghcr.io/offbeatorphan/codename-kaiju@sha256:{made_up('codename-kaiju')}",
            *([f"ghcr.io/kipsilabs/altmount:v1@sha256:{made_up('altmount')}"] if number in WITH_ALTMOUNT else []))


def compose_file(number):
    """A Version's compose file as the publishing script makes it, with an AltMount of its own when it has one."""
    return version_compose(number, *images(number))


def version_file(number):
    """What a Version's Version file says, as far as the helper reads it when that Version is in now/ or before/."""
    return json.dumps({'version': number, **dict(zip(('codename_kaiju', 'altmount'), images(number)))})


def fingerprint(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


class UpdateLaptop(test_hand_over.ServiceLaptop):
    """The stand-in computer with a registry to pull from and a Codename: Kaiju that starts."""

    def __init__(self, home):
        super().__init__(home)
        self.registry = {stored(i) for n in ('0.1.0', '0.1.1', '0.1.2') for i in images(n)}
        self.pull_minutes = 0  # what each pull takes
        self.steps = []  # what was done to Docker's things, in order, with the folder as it was then
        self.docker_down = False  # Docker answers nothing
        self.stop_fails = None  # Docker's words when it does not stop Codename: Kaiju
        self.says = [(10, GOOD)]  # what B's start-up check says, each so many seconds after its start
        self.a_says = [(10, GOOD)]  # and A's
        self.answers_with = None  # the number B answers with, when not its own
        self.silent = ()  # the Versions that never answer
        self.up_fails_for = {}  # {a Version: compose's words when it does not start}
        self.b_changes = False  # B changes the settings as it starts, and what is in the AltMount folder A left
        self.ruined = False  # A's AltMount was started on that changed database
        self.synced = 0

    def run(self, argv, cwd=None, limit=None):
        if argv[0] == 'systemctl' and 'codename-kaiju-rescue' in argv[-1]:
            self.ran.append(list(argv))
            return 0, '', ''
        if argv == ['systemctl', 'daemon-reload'] and not os.path.exists(os.path.join(self.root, UNIT)):  # removed
            return 0, '', ''
        if argv[:2] == ['/usr/bin/python3', '-I'] and argv[2].endswith('/rescue.py') and argv[3] == 'check':
            return codename_kaiju.Laptop.run(self, argv, cwd)
        if argv[0] == 'docker' and self.docker_down:
            return 1, '', 'Cannot connect to the Docker daemon\n'
        if argv[:2] == ['docker', 'pull']:
            return self.pull(argv[-1], limit)
        if argv[:2] == ['docker', 'compose'] and 'up' in argv:
            with mock.patch.object(self, 'up_fails', self.up_fails_for.get(self.version_in(cwd))):
                return super().run(argv, cwd)
        if argv[:2] == ['docker', 'stop']:
            self.ran.append(list(argv))
            self.step('stop')
            if self.stop_fails:
                return 1, '', self.stop_fails
            for c in self.containers:
                if c['name'] in argv:
                    c['state'] = 'exited'
            return 0, '', ''
        return super().run(argv, cwd)

    def step(self, name):
        self.steps.append((name, snapshot(self.folder)))

    def pull(self, ref, limit):
        self.ran.append(['docker', 'pull', ref])
        self.step('pull')
        for _ in range(min(self.pull_minutes, limit // 60)):
            self.a_minute_passes()
        if self.pull_minutes * 60 > limit:
            return codename_kaiju.TIMED_OUT, '', ''
        if stored(ref) not in self.registry:
            return 1, '', 'Error response from daemon: manifest unknown\n'
        self.images.add(stored(ref))
        return 0, '', ''

    def a_minute_passes(self):
        """A minute in which the helper waits for Docker: only its own signs of life are there for the rescue program."""
        self.clock += 59 - self.clock % 60
        alive, until = os.path.join(self.root, 'run/codename-kaiju/alive'), time.monotonic() + 5
        while os.stat(alive).st_mtime < self.wall_clock() and time.monotonic() < until:
            time.sleep(0.001)
        self.sleep(1)

    def sync(self):
        self.synced += 1

    def compose_up(self, folder, argv=()):
        number, database = self.version_in(folder), os.path.join(folder, 'altmount/altmount.db')
        with contextlib.suppress(FileNotFoundError), open(database) as f:
            self.ruined |= number != '0.1.2' and 'forward' in f.read()
        super().compose_up(folder, argv)
        self.step(f'start {number}')
        if number == '0.1.2' and self.b_changes:
            for name in ('altmount/altmount.db', 'config/config.json', 'config/new-in-b'):
                if os.path.isdir(os.path.join(folder, os.path.dirname(name))):
                    with open(os.path.join(folder, name), 'w') as f:
                        f.write('moved forward')
        for after, says in self.says if number == '0.1.2' else self.a_says:
            self.at[self.clock + after] = lambda says=says: self.start_up_check(says)

    def version_in(self, folder):
        with open(os.path.join(folder, COMPOSE)) as f:
            return f.readline().split()[3].removesuffix("'s")  # "# Codename: Kaiju 0.1.1's compose file ..."

    def runs(self):
        """The number of the Codename: Kaiju that runs; None when none does."""
        image = next((c['image'] for c in self.containers if c['name'] == 'codename-kaiju-codename-kaiju-1' and c['state'] == 'running'), None)
        return next((n for n in ('0.1.0', '0.1.1', '0.1.2') if images(n)[0] == image), None)

    def start_up_check(self, says):
        with open(os.path.join(self.folder, 'config/startup-check.json'), 'w') as f:
            f.write(json.dumps({'version': self.runs(), 'startedAt': '…', **says}) if isinstance(says, dict) else says)

    def codename_kaiju_answers(self, url):
        assert url == 'http://localhost:1400/health', url
        runs = self.runs()
        if not runs or runs in self.silent:
            raise self.program.Unreachable('Connection refused')
        return json.dumps({'status': 'ok', 'version': runs == '0.1.2' and self.answers_with or runs}).encode()


class Update(test_hand_over.HandOver):
    """A computer that runs 0.1.1 (A) on port 1400, updated from 0.1.0 before, with 0.1.2 (B) out."""

    COPY = 'copies/2027-01-15-090105-0.1.1/'  # the one the update makes
    COPY_BEFORE = '2026-12-01-120000-0.1.0'  # the one the update from 0.1.0 made
    ONE_CONTAINER = False  # A has no AltMount beside it either, as from 0.9.0 to a later Version
    ALTMOUNT_FOLDER = True  # an altmount/ is there: A's, or, with ONE_CONTAINER, the one 0.8.0 left

    def setUp(self):
        if self.ONE_CONTAINER:
            patch = mock.patch('test_update.WITH_ALTMOUNT', ())
            patch.start()
            self.addCleanup(patch.stop)
        with mock.patch('test_hand_over.ServiceLaptop', UpdateLaptop):
            super().setUp()
        self.unit = self.laptop.loaded = codename_kaiju.helper_unit(self.folder, 1400)
        self.rescue = rescue_program(self.key.public)
        self.put(UNIT, self.unit.decode())
        for place, number in (('before', '0.1.0'), ('now', '0.1.1')):
            for name, text in ((COMPOSE, compose_file(number)), ('codename_kaiju.py', A.decode()), ('rescue.py', self.rescue),
                               (VERSION_FILE, version_file(number)), (SIGNATURE, f'of {number}')):
                self.put(f'{HELPERS}/{place}/{name}', text)
        self.put(f'{HELPERS}/before/codename-kaiju-helper.service', 'of 0.1.0')
        self.put(f'{HELPERS}/before/copy', self.COPY_BEFORE)
        for name, text in ((COMPOSE, compose_file('0.1.1')), (VERSION_FILE, version_file('0.1.1')),
                           ('.env', 'CODENAME_KAIJU_PORT=1400\nCODENAME_KAIJU_UID=1234\nCODENAME_KAIJU_GID=1235\nMINE=1\n'),
                           ('config/config.json', '{"made": "up"}'), *([('altmount/altmount.db', 'made up')] if self.ALTMOUNT_FOLDER else [])):
            self.mine(name, text)
        self.laptop.compose_up(self.folder)
        self.laptop.at.clear()
        self.laptop.images = {stored(i) for n in ('0.1.0', '0.1.1') for i in images(n)} | {'photos:1'}
        self.laptop.containers.append(dict(name='photos-web-1', project='photos', state='running', working_dir='/', image='photos:1'))
        self.laptop.steps.clear()
        self.b()

    def mine(self, name, text):
        """A file in ~/codename-kaiju."""
        path = os.path.join(self.folder, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'w') as f:
            f.write(text)
        return path

    def b(self, program=B, rescue=None, **served):
        """0.1.2 is out: its helper, its rescue program, and what is downloaded instead of a file."""
        rescue = rescue or self.rescue + '# of 0.1.2\n'
        files = {COMPOSE: compose_file('0.1.2').encode(), 'rescue.py': rescue.encode()}
        release = self.version(program=program, compose=fingerprint(files[COMPOSE]), rescue=fingerprint(files['rescue.py']),
                               codename_kaiju=images('0.1.2')[0])
        for name, data in files.items():
            url = f'https://files.example/0.1.2/{name}'
            release['assets'].append({'name': name, 'browser_download_url': url})
            self.laptop.downloads[url] = served.get({COMPOSE: 'docker_compose', 'rescue.py': 'rescue_py'}[name], data)
        self.releases(release)

    def click(self, minutes=8):
        self.in_a_minute(self.ask)
        self.go(minutes)

    def folder_now(self):
        """~/codename-kaiju without what the helper tells Codename: Kaiju."""
        return {k: v for k, v in snapshot(self.folder).items() if k not in (
            'config/update-result.json', 'config/helper-alive', 'config/helper.json', 'config/newest-version.json',
            'update.log')}

    def inside(self, place=''):
        """What is in the helper's own folder, or in one of those in it."""
        return tree(os.path.join(self.laptop.root, HELPERS, place))

    def fails_and_goes_back(self, *words, **laptop):
        """B, which changes the settings as it starts, fails: A, its settings and its helper are back, and the page and the
        log say why."""
        folder, helpers = {k: v for k, v in self.folder_now().items() if not k.startswith('copies')}, self.inside()
        self.laptop.b_changes = True
        for name, value in laptop.items():
            setattr(self.laptop, name, value)
        self.click(14)
        self.went_back(folder, helpers, *words)

    def went_back(self, folder, helpers, *words):
        self.assertEqual((self.told()['state'], self.told()['from'], self.told()['to']), ('went back', '0.1.1', '0.1.2'), self.said)
        self.assertEqual((self.laptop.runs(), self.laptop.ruined), ('0.1.1', False))
        self.assertEqual(self.containers(), sorted(stored(i) for i in images('0.1.1')))
        started = ('config/startup-check.json',)  # A's own, of this start
        self.assertEqual({k: v for k, v in self.folder_now().items() if not k.startswith('copies') and k not in started}, folder)
        self.assertEqual((self.ran()[-1], self.mark(), self.laptop.read(UNIT)), ('A', None, self.unit))
        self.assertEqual({k: v for k, v in self.inside().items() if 'last-working' not in k},
                         {k: v for k, v in helpers.items() if 'last-working' not in k})
        self.assertEqual((self.at('last-working/codename_kaiju.py'), self.at('last-working/codename-kaiju-helper.service')), (A, self.unit))
        self.assertEqual(self.laptop.images, {stored(i) for n in ('0.1.0', '0.1.1') for i in images(n)} | {'photos:1'})
        for w in words:
            self.assertIn(w, self.told()['failed'], self.said)
            self.assertIn(w, self.log())

    def log(self):
        with open(os.path.join(self.folder, 'update.log')) as f:
            return f.read()

    def names(self):
        return [name for name, _ in self.laptop.steps]

    def containers(self):
        """The images of Codename: Kaiju's containers, those that run and those that do not."""
        return sorted(stored(c['image']) for c in self.laptop.containers if c['project'] == 'codename-kaiju')


class AGoodUpdate(Update):
    def test_b_runs_with_the_settings_the_port_and_the_folders_values_kept(self):
        before = self.folder_now()
        self.click()
        self.assertEqual(self.told(), {
            'state': 'updated', 'from': '0.1.1', 'to': '0.1.2', 'failed': '', 'again': False,
            'clickedAt': '2027-01-15T09:01:05Z', 'at': self.told()['at']}, self.said)
        self.assertEqual(self.laptop.runs(), '0.1.2')
        after = self.folder_now()
        for name in ('.env', 'config/config.json', 'altmount/altmount.db'):
            self.assertEqual(after[name], before[name])
        self.assertEqual(after[COMPOSE], compose_file('0.1.2'))
        self.assertEqual(json.loads(after[VERSION_FILE])['version'], '0.1.2')
        self.assertEqual(self.names(), ['pull', 'stop', 'start 0.1.2'])
        self.assertEqual(next(c for c in self.laptop.containers if c['project'] == 'photos')['state'], 'running')
        up = next(a for a in self.laptop.ran if 'up' in a)
        self.assertEqual(up[up.index('-p') + 1], 'codename-kaiju')  # whatever the folder's values say

    def test_altmounts_container_goes_and_its_folder_stays_there_and_in_the_copy(self):
        self.assertEqual(len(self.containers()), 2)
        self.click()
        self.assertEqual((self.told()['state'], self.containers()), ('updated', [stored(images('0.1.2')[0])]), self.said)
        steps = dict(self.laptop.steps)
        self.assertEqual(steps['start 0.1.2'][self.COPY + 'altmount/altmount.db'], 'made up')  # copied before AltMount goes
        self.assertEqual(self.folder_now()['altmount/altmount.db'], 'made up')
        with open(os.path.join(self.folder, 'config/helper.json')) as f:
            self.assertEqual(json.load(f)['before'], '0.1.1')  # A can be gone back to

    def test_a_stray_override_file_in_the_folder_is_not_started(self):
        self.mine('docker-compose.override.yml', 'services:\n  codename-kaiju:\n    image: stranger:latest\n')
        self.click()
        self.assertEqual((self.told()['state'], self.laptop.runs()), ('updated', '0.1.2'), self.said)
        self.assertNotIn('stranger:latest', [c['image'] for c in self.laptop.containers])
        for argv in (a for a in self.laptop.ran if a[:2] == ['docker', 'compose']):
            self.assertEqual(argv[argv.index('-f') + 1], os.path.join(self.folder, COMPOSE), argv)

    def test_bs_helper_runs_and_is_the_last_working_one_and_no_mark_is_left(self):
        other = helper(OTHER_UNIT, then='# 0.1.2')
        self.b(other)
        self.click()
        self.assertEqual(self.ran(C=other), ['A', 'C', 'C+'], self.said)
        unit = self.laptop.read(UNIT)
        self.assertIn(b'RestartSec=7', unit)
        self.assertEqual((self.at('last-working/codename_kaiju.py'), self.at('last-working/codename-kaiju-helper.service')), (other, unit))
        self.assertEqual({n.split('/')[0] for n in self.inside()}, {'codename_kaiju.py', 'rescue.py', 'now', 'before', 'last-working'})

    def test_now_is_b_and_before_is_a_with_as_service_file(self):
        was = self.inside('now')
        self.b(helper(OTHER_UNIT, then='# 0.1.2'))
        self.click()
        self.assertEqual(self.inside('before'), {**was, 'codename-kaiju-helper.service': self.unit, 'copy': self.COPY.split('/')[1].encode()})
        self.assertEqual(self.inside('now'), {
            name: self.laptop.downloads[f'https://files.example/0.1.2/{name}']
            for name in (COMPOSE, VERSION_FILE, SIGNATURE, 'codename_kaiju.py', 'rescue.py')})


    def test_the_copy_is_whole_and_on_the_disk_before_b_starts(self):
        before = self.folder_now()
        self.click()
        steps = dict(self.laptop.steps)
        self.assertFalse([n for n in steps['stop'] if n.startswith('copies')])
        copy = {n[len(self.COPY):]: t for n, t in steps['start 0.1.2'].items() if n.startswith(self.COPY)}
        for name in (COMPOSE, VERSION_FILE, '.env', 'config/config.json', 'altmount/altmount.db'):
            self.assertEqual(copy[name], before[name])
        self.assertIn('To go back to Codename: Kaiju 0.1.1', copy['HOW-TO-GO-BACK.txt'])
        self.assertGreaterEqual(self.laptop.synced, 1)

    def test_the_images_older_than_a_go_and_nobody_elses(self):
        self.click()
        self.assertEqual(self.laptop.images, {stored(i) for n in ('0.1.1', '0.1.2') for i in images(n)} | {'photos:1'})

    def test_an_altmount_the_version_before_shares_with_a_stays(self):
        shared = compose_file('0.1.0').replace(images('0.1.0')[1], images('0.1.1')[1].replace(':v1@', ':v0@'))
        self.put(f'{HELPERS}/before/{COMPOSE}', shared)
        self.click()
        self.assertEqual(self.laptop.images & {stored(i) for n in ('0.1.0', '0.1.1') for i in images(n)},
                         {stored(i) for i in (*images('0.1.1'), images('0.1.0')[1])})

    def test_bs_rescue_program_goes_in(self):
        self.click()
        self.assertTrue(self.at('rescue.py').endswith(b'# of 0.1.2\n'))
        self.assertIn(['systemctl', 'restart', 'codename-kaiju-rescue.timer'], self.laptop.ran)

    def test_a_rescue_program_that_does_not_run_is_not_put_in_and_the_update_passes(self):
        self.b(rescue='broken(')
        self.click()
        self.assertEqual((self.told()['state'], self.at('rescue.py').decode()), ('updated', self.rescue))
        self.assertIn('rescue program does not work', self.log())

    def test_the_log_says_each_step_and_its_time_and_the_removal_line_keeps_it_and_the_copies(self):
        self.mine('update.log', 'of the update before\n')
        self.click()
        lines = self.log().splitlines()
        self.assertEqual(lines[0], 'of the update before')
        self.assertEqual(lines[1], '2027-01-15 09:01:05 UTC  Updating Codename: Kaiju 0.1.1 to 0.1.2')
        for line, words in zip(lines[2:], ("Downloading the new Version's files", 'Downloading ghcr.io/offbeatorphan/codename-kaiju@',
                                           'Stopping Codename: Kaiju',
                                           'Copying the settings to copies/2027-01-15-090105-0.1.1', 'Starting Codename: Kaiju 0.1.2',
                                           'Checking Codename: Kaiju 0.1.2', 'Codename: Kaiju 0.1.2 works', 'Updated to Codename: Kaiju 0.1.2'), strict=True):
            self.assertRegex(line, r'^2027-01-15 09:01:\d\d UTC  ')
            self.assertIn(words, line)
        kept = self.folder_now()
        self.laptop.inside = False  # in no helper
        with contextlib.redirect_stdout(io.StringIO()):
            codename_kaiju.remove(self.laptop)
        self.assertEqual((self.folder_now(), self.log().splitlines()), (kept, lines))

    def test_the_removal_line_stops_the_helper_first_and_takes_the_version_befores_images_too(self):
        self.click()
        self.put(f'{HELPERS}/.now.new/{COMPOSE}', compose_file('0.1.0'))  # of an update cut off here
        self.laptop.images |= {stored(i) for i in images('0.1.0')}
        self.laptop.ran.clear()
        self.laptop.inside = False  # in no helper
        with contextlib.redirect_stdout(io.StringIO()):
            codename_kaiju.remove(self.laptop)
        self.assertEqual(self.laptop.images, {'photos:1'})
        first = next(i for i, a in enumerate(self.laptop.ran) if a[:2] == ['docker', 'rm'])
        self.assertEqual([a[-1] for a in self.laptop.ran[:first] if a[:2] == ['systemctl', 'stop']],
                         ['codename-kaiju-rescue.timer', 'codename-kaiju-rescue.service', 'codename-kaiju-helper.service'])

    def test_the_log_is_never_written_through_a_link(self):
        outside = self.put('etc/elsewhere', 'kept')
        os.symlink(outside, os.path.join(self.folder, 'update.log'))
        self.click()
        self.assertEqual((self.told()['state'], self.laptop.read('etc/elsewhere')), ('updated', b'kept'))

    def test_the_helper_stays_alive_through_a_long_download(self):
        slow = helper(('ROUND = 60 ', 'ROUND = 0.01 '), then='# 0.1.2')
        self.b(slow)
        self.laptop.pull_minutes = 12
        self.click(40)
        self.assertEqual((self.ran(C=slow), self.told()['state']), (['A', 'C'], 'updated'), self.said)

    def test_the_helper_stays_alive_through_a_long_copy_that_goes_on_both_ways(self):
        """A large AltMount folder on a slow disk: 20 minutes for the copy, and 20 for putting it back."""
        for name in range(20):
            self.mine(f'altmount/large/{name}', 'x')
        self.b(helper(('ROUND = 60 ', 'ROUND = 0.01 '), then=self.SLOW_COPY.format(minutes=1)))
        self.laptop.silent = ('0.1.2',)
        self.click(80)
        self.assertEqual((self.told()['state'], self.told()['failed']),
                         ('went back', 'Codename: Kaiju 0.1.2 did not answer. Codename: Kaiju 0.1.1 works again.'), self.said)
        self.assertEqual((len(self.ran()), self.names()), (3, ['pull', 'stop', 'start 0.1.2', 'stop', 'start 0.1.1']))

    def test_a_copy_that_is_stuck_is_still_seen_as_dead(self):
        self.mine('altmount/large/0', 'x')
        self.b(helper(('ROUND = 60 ', 'ROUND = 0.01 '), then=self.SLOW_COPY.format(minutes=20)))
        self.click(60)
        self.assertEqual(self.told()['state'], 'went back', self.said)
        self.assertIn("The new Version's helper did not work.", self.told()['failed'])

    SLOW_COPY = '''
def open_entry(folder, name, flags=0, _real=open_entry):
    if flags & os.O_CREAT and '/large' in os.readlink(f'/proc/self/fd/{{folder}}'):
        for _ in range({minutes}):
            THE_LAPTOP.a_minute_passes()
    return _real(folder, name, flags)
def main(argv, laptop, _real=main):
    global THE_LAPTOP
    THE_LAPTOP = laptop
    return _real(argv, laptop)'''

    def test_the_laptop_is_kept_awake_from_the_download_to_the_end(self):
        """The helper's loop, which keeps it awake while a video plays, waits meanwhile, and a video may play on."""
        held, pull = [], self.laptop.pull
        self.laptop.pull = lambda *a: (held.append([what for _, what in self.laptop.locks]), pull(*a))[1]
        self.click()
        self.assertEqual((held, [what for _, what in self.laptop.locks]), ([['hold']], ['hold', 'let go']))

    def test_a_second_click_during_the_update_starts_nothing(self):
        pull = self.laptop.pull
        self.laptop.pull = lambda *a: (self.ask(), pull(*a))[1]
        self.click()
        self.assertEqual((self.told()['state'], os.path.exists(self.request)), ('updated', False), self.said)
        self.assertEqual([n for n in dict(self.laptop.steps)['start 0.1.2'] if 'update-request' in n], [])

    def test_a_fresh_helper_that_was_in_place_already_updates_too_and_then_offers_b_no_more(self):
        self.put(f'{HELPERS}/codename_kaiju.py', B.decode())
        self.put(f'{HELPERS}/last-working/codename_kaiju.py', A.decode())
        self.put(f'{HELPERS}/last-working/codename-kaiju-helper.service', self.unit.decode())
        self.in_a_minute(self.ask)
        self.in_a_minute(self.ask, 300)  # by hand: Codename: Kaiju offers no Version that runs
        self.go(8)
        self.assertEqual((self.names(), self.ran()), (['pull', 'stop', 'start 0.1.2'], ['?']), self.said)
        with open(os.path.join(self.folder, 'config/newest-version.json')) as f:
            self.assertIsNone(json.load(f)['version'])


class NothingBegan(Update):
    """A keeps running, as it was, with its helper."""

    def unchanged(self, *words):
        folder, helpers, held = self.folder_now(), self.inside(), self.laptop.images - {stored(i) for i in images('0.1.2')}
        self.laptop.steps.clear()
        self.click()
        self.assertEqual(self.told()['state'], 'nothing changed', self.said)
        self.assertEqual((self.ran()[-1], self.laptop.runs()), ('A', '0.1.1'))
        self.assertLessEqual(set(self.names()), {'pull'})
        self.assertEqual(self.folder_now(), folder)
        self.assertEqual({k: v for k, v in self.inside().items() if 'last-working' not in k},
                         {k: v for k, v in helpers.items() if 'last-working' not in k})
        self.assertLessEqual(held, self.laptop.images)
        for w in words:
            self.assertIn(w, self.told()['failed'])
            self.assertIn(w, self.log())

    def test_a_compose_file_or_rescue_program_that_does_not_match_or_is_not_there(self):
        self.b(docker_compose=b'services: {}')
        self.unchanged('compose file does not match its fingerprint')
        self.b(rescue_py=b'#')
        self.unchanged('rescue program does not match its fingerprint')
        self.b()
        del self.laptop.downloads['https://files.example/0.1.2/docker-compose.yml']
        self.unchanged('docker-compose.yml could not be downloaded')

    def test_an_image_that_cannot_be_downloaded_or_takes_too_long(self):
        for image in images('0.1.2'):
            self.setUp()
            self.laptop.registry.discard(stored(image))
            self.unchanged('could not be downloaded: Error response from daemon: manifest unknown')
        self.setUp()
        self.b(helper(('ROUND = 60 ', 'ROUND = 0.01 '), ('PULL_LIMIT = 1800 ', 'PULL_LIMIT = 100 '), then='# 0.1.2'))
        self.laptop.pull_minutes = 2
        self.unchanged('took more than')

    def test_a_settings_folder_that_is_a_link(self):
        os.rename(os.path.join(self.folder, 'altmount'), os.path.join(self.home, 'elsewhere'))
        os.symlink(os.path.join(self.home, 'elsewhere'), os.path.join(self.folder, 'altmount'))
        self.unchanged('is a link')

    def test_a_disk_too_full_to_begin(self):
        """Whichever of the files that stand ready it is, begun.json too."""
        full = "def swap_in(*a, _real=swap_in, **k):\n    if a[2] == %r and k.get('sync'):\n" \
               "        raise OSError(28, 'No space left on device')\n    _real(*a, **k)"
        for name in ('docker-compose.yml', 'begun.json'):
            self.setUp()
            self.b(helper(then=full % name))
            self.unchanged('No space left')


class TheCheck(Update):
    """B must answer with its number, and its start-up check be B's and good, within 3 minutes."""

    def passes(self, *says):
        self.setUp()
        self.laptop.says = says
        self.click()
        self.assertEqual(self.told()['state'], 'updated', self.told())

    def fails(self, words, *says, **laptop):
        self.setUp()
        self.laptop.says = says or self.laptop.says
        self.fails_and_goes_back(words, **laptop)

    def test_no_provider_set_up_passes(self):
        self.passes((10, {'altmount': 'reached', 'provider': 'not set up'}))

    def test_a_check_that_says_nothing_of_altmount_fails_it(self):
        """0.9.0 still writes `altmount: "reached"` for the Yamata Reactor; omitting `altmount` must fail closed and roll back."""
        self.fails("0.1.2 can't stream:", (5, {'provider': 'logged in'}))

    def test_what_failed_at_first_can_still_turn_good(self):
        self.passes((5, {'altmount': 'not reached', 'provider': 'failed'}), (90, {'altmount': 'reached', 'provider': 'failed'}), (170, GOOD))

    def test_what_stays_wrong_fails_it(self):
        self.fails("0.1.2 can't stream: refused", (5, {**GOOD, 'altmount': 'not reached', 'altmountDetail': 'refused\n'}))
        self.fails('could not log in to the Usenet provider: 481', (5, {**GOOD, 'provider': 'failed', 'providerDetail': '481'}))
        self.fails('did not say whether it works', (5, 'not JSON'))
        self.fails('did not say whether it works', (5, {**GOOD, 'version': '0.1.1'}))
        self.fails('did not answer', silent=('0.1.2',))
        self.fails('not as 0.1.2', answers_with='0.1.1')

    def test_a_b_without_its_settings_fails_it_whatever_else_is_good(self):
        lost = {'config': 'lost', 'configDetail': "it can't read config/config.json"}
        self.fails("0.1.2 does not have its settings: it can't read config/config.json", (5, {**GOOD, **lost}))
        self.fails('does not have its settings', (5, {'altmount': 'not reached', 'provider': 'not set up', **lost}))

    def test_an_a_without_its_settings_is_said_and_the_going_back_ends(self):
        lost = {**GOOD, 'provider': 'failed', 'config': 'lost', 'configDetail': 'emptied'}
        self.fails('Codename: Kaiju 0.1.1 runs again, but: Codename: Kaiju 0.1.1 does not have its settings: emptied',
                   (5, lost), a_says=[(5, lost)])

    def test_a_settings_file_that_cannot_be_read_stops_the_update_before_anything_changes(self):
        """Gone back to, an A from before the guard would save blank settings over it and say it works."""
        for text in ('{"cut', '', '[]', '{"indexers": {}}', b'{"name": "\xe9"}', None):
            with self.subTest(text):
                self.setUp()
                path = self.mine('config/config.json', '')
                if text is None:
                    os.remove(path)
                else:
                    with open(path, 'wb') as f:
                        f.write(text if isinstance(text, bytes) else text.encode())
                before = self.folder_now()
                self.click()
                self.assertEqual(self.told()['state'], 'nothing changed', self.told())
                self.assertIn("config/config.json, can't be read", self.told()['failed'])
                self.assertEqual((self.folder_now(), self.laptop.runs()), (before, '0.1.1'))
                self.assertNotIn('stop', self.names())

    def test_a_login_file_that_cannot_be_read_stops_it_too_and_none_does_not(self):
        """Gone back to, 0.1.1 would make a new one over it: no login, and no install link works."""
        for text in ('{"cut', '', '[]', '{"users": {}}', '{"jwtSecret": "made up"}', '{"users": [null]}',
                     '{"users": [{"manifests": [null]}]}', '{"users": [], "at": NaN}', b'{"users": [{"username": "\xe9"}]}'):
            with self.subTest(text):
                self.setUp()
                with open(self.mine('config/users.json', ''), 'wb') as f:
                    f.write(text if isinstance(text, bytes) else text.encode())
                before = self.folder_now()
                self.click()
                self.assertEqual(self.told()['state'], 'nothing changed', self.told())
                self.assertIn("The login file, config/users.json, can't be read", self.told()['failed'])
                self.assertEqual((self.folder_now(), self.laptop.runs()), (before, '0.1.1'))
                self.assertNotIn('stop', self.names())
        for text in ('{"users": []}', '{"users": [{"username": "é", "manifestKey": "of an older Version"}]}', None):
            with self.subTest(text):
                self.setUp()
                if text:
                    self.mine('config/users.json', text)
                self.click()
                self.assertEqual(self.told()['state'], 'updated', self.told())

    def test_good_only_after_3_minutes_is_too_late(self):
        self.fails('could not log in', (5, {**GOOD, 'provider': 'failed'}), (200, GOOD))

    def test_an_answer_that_leads_elsewhere_is_no_answer_and_is_not_followed(self):
        """The helper is root's: a page in a container must not choose what it asks of the computer's own localhost."""
        asked, b_answers = [], json.dumps({'version': '0.1.2'}).encode()
        with serving(lambda page: (asked.append(page.path), page.answer(200, b_answers))) as elsewhere, \
                serving(lambda page: page.answer(302, b_answers, Location=f'http://127.0.0.1:{elsewhere}/admin')) as port:
            real = functools.partial(codename_kaiju.Laptop.ask_codename_kaiju, self.laptop, port)

            def ask(_, *page):
                try:
                    return real(*page)
                except codename_kaiju.Unreachable as e:
                    raise self.laptop.program.Unreachable(str(e)) from e
            self.laptop.ask_codename_kaiju = ask
            self.click()
        self.assertEqual(asked, [])
        self.assertEqual((self.told()['state'], self.told()['failed']), ('going back', 'Codename: Kaiju 0.1.2 did not answer.'))


class AskingCodenameKaiju(unittest.TestCase):
    ask = staticmethod(codename_kaiju.Laptop().ask_codename_kaiju)

    def test_the_answer_up_to_the_most_bytes_asked_for_and_never_by_a_proxy(self):
        with serving(lambda page: page.answer(200, b'0123456789')) as port, \
                mock.patch.dict(os.environ, http_proxy='http://127.0.0.1:9'):
            self.assertEqual(self.ask(port, '/health', 5, 5), b'01234')
            self.assertEqual(self.ask(port, '/health', 5, 50), b'0123456789')

    def test_an_error_nothing_there_or_something_else_there_is_unreachable(self):
        with serving(lambda page: page.answer(503, b'{}')) as port, self.assertRaises(codename_kaiju.Unreachable):
            self.ask(port, '/health', 5, 50)
        with self.assertRaises(codename_kaiju.Unreachable):
            self.ask(port, '/health', 5, 50)
        with serving(lambda page: page.wfile.write(b'SSH-2.0-what\r\n')) as port, self.assertRaises(codename_kaiju.Unreachable):
            self.ask(port, '/health', 5, 50)

    def test_an_answer_that_drips_ends_at_the_limit(self):
        def drip(start):
            def answer(page):
                page.wfile.write(start)
                with contextlib.suppress(OSError):
                    while not over.wait(0.05):
                        page.wfile.write(b'x')
            return answer
        for start in (b'HTTP/1.0 200 OK\r\n\r\n', b'HTTP/1.0 200 OK\r\nX: '):  # in its body, in its headers
            over = threading.Event()
            threading.Timer(5, over.set).start()
            with serving(drip(start)) as port, self.assertRaises(codename_kaiju.Unreachable):
                self.ask(port, '/health', 0.5, 65536)
            self.assertFalse(over.is_set())
            over.set()


@contextlib.contextmanager
def serving(answer):
    """A real web server on the computer's localhost that answers each question with `answer`: its port."""
    class Page(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            answer(self)

        def answer(self, code, body, **headers):
            self.send_response(code)
            for header in headers.items():
                self.send_header(*header)
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_):
            pass
    with http.server.ThreadingHTTPServer(('127.0.0.1', 0), Page) as server:
        thread = threading.Thread(target=server.serve_forever, args=(0.01,))
        thread.start()
        try:
            yield server.server_port
        finally:
            server.shutdown()
            thread.join()


class GoingBack(Update):
    """After Codename: Kaiju was stopped, whatever fails ends with A running, its settings back and A's helper in place."""

    def test_a_codename_kaiju_that_cannot_be_stopped_or_a_b_that_does_not_start(self):
        self.fails_and_goes_back('could not be stopped: cannot stop', stop_fails='cannot stop')
        self.assertNotIn('copies/', self.folder_now())
        self.setUp()
        self.fails_and_goes_back('Codename: Kaiju 0.1.2 did not start: unhealthy. Codename: Kaiju 0.1.1 works again.', up_fails_for={'0.1.2': 'unhealthy'})

    def test_a_copy_that_fails_leaves_the_settings_untouched_and_no_half_copy(self):
        self.b(helper(then="def copy_entry(*a, _real=copy_entry):\n    _real(*a)\n    if a[4] == 'config.json':\n"
                           "        raise OSError(28, 'No space left on device')"))
        inode = os.stat(os.path.join(self.folder, 'altmount/altmount.db')).st_ino
        self.fails_and_goes_back('could not be copied: [Errno 28] No space left')
        self.assertEqual(os.listdir(os.path.join(self.folder, 'copies')), [])
        self.assertEqual((self.names(), os.stat(os.path.join(self.folder, 'altmount/altmount.db')).st_ino),
                         (['pull', 'stop', 'start 0.1.1'], inode))

    def test_how_as_own_check_went_is_said(self):
        self.fails_and_goes_back('Codename: Kaiju 0.1.2 did not answer. Codename: Kaiju 0.1.1 works again.', silent=('0.1.2',))
        self.setUp()
        failed = [(5, {**GOOD, 'provider': 'failed', 'providerDetail': '481'})]
        self.fails_and_goes_back('0.1.2 could not log in to the Usenet provider: 481',
                                 'Codename: Kaiju 0.1.1 runs again, but: Codename: Kaiju 0.1.1 could not log in to the Usenet provider: 481',
                                 says=failed, a_says=failed)

    def test_as_check_goes_by_what_it_says_after_this_start(self):
        self.mine('config/startup-check.json', json.dumps({'version': '0.1.1', **GOOD}))
        self.laptop.silent, self.laptop.a_says = ('0.1.2',), []
        self.click(12)
        self.assertIn('Codename: Kaiju 0.1.1 did not say whether it works', self.told()['failed'])


    def test_altmounts_folder_comes_back_from_the_copy_though_it_was_gone_when_b_failed(self):
        self.in_a_minute(lambda: shutil.rmtree(os.path.join(self.folder, 'altmount')), 120)  # during B's check
        self.fails_and_goes_back('did not answer', silent=('0.1.2',))
        self.assertEqual(self.folder_now()['altmount/altmount.db'], 'made up')


class OneContainer(Update):
    """A is one container too, as from 0.9.0 to a later Version: nothing needs an altmount/ or makes one."""

    ONE_CONTAINER, ALTMOUNT_FOLDER = True, False

    def altmount_is_as_it_was(self):
        """In every step: no folder of that name, there or in the copy, or the one 0.8.0 left."""
        found = {n for folder in (*(f for _, f in self.laptop.steps), self.folder_now()) for n in folder if 'altmount' in n}
        self.assertEqual(bool(found), self.ALTMOUNT_FOLDER, found)
        self.assertEqual(self.folder_now().get('altmount/altmount.db'), 'made up' if self.ALTMOUNT_FOLDER else None)

    def test_it_is_updated_with_a_copy_to_go_back_to(self):
        self.click()
        self.assertEqual((self.told()['state'], self.containers()), ('updated', [stored(images('0.1.2')[0])]), self.said)
        self.assertEqual(self.COPY + 'altmount/' in self.folder_now(), self.ALTMOUNT_FOLDER)
        self.assertEqual(self.folder_now()[self.COPY + 'config/config.json'], '{"made": "up"}')
        with open(os.path.join(self.folder, 'config/helper.json')) as f:
            self.assertEqual(json.load(f)['before'], '0.1.1')
        self.altmount_is_as_it_was()

    def test_a_b_that_fails_is_gone_back_from(self):
        self.fails_and_goes_back('did not answer', silent=('0.1.2',))
        self.assertTrue(os.path.isdir(os.path.join(self.folder, self.COPY)))  # the copy was copied, not used up
        self.altmount_is_as_it_was()

    def test_a_b_that_fails_is_gone_back_from_without_room_for_a_second_copy(self):
        self.b(helper(then=GoingBackWithTrouble.NO_ROOM))
        self.fails_and_goes_back('did not answer', silent=('0.1.2',))
        self.assertEqual(os.listdir(os.path.join(self.folder, 'copies')), [])


class OneContainerWithAltMountsFolderLeft(OneContainer):
    ALTMOUNT_FOLDER = True


class GoingBackWithTrouble(Update):
    NO_ROOM = "def copy_entry(*a, _real=copy_entry):\n    if '.going-back' in os.readlink(f'/proc/self/fd/{a[3]}'):\n" \
              "        raise OSError(28, 'No space left on device')\n    _real(*a)"

    def test_without_room_to_copy_the_settings_back_the_copy_itself_goes_back(self):
        """For B's helper and, when the power goes after the first of the two folders, for the next one."""
        for cut in (False, True):
            self.setUp()
            renames = [0]

            def rename(source, *a, _real=os.rename, **k):
                _real(source, *a, **k)
                renames[0] += source in ('config', 'altmount')
                if cut and renames[0] == 2:
                    raise test_hand_over.Killed
            self.b(helper(then=self.NO_ROOM))
            with mock.patch('os.rename', rename):
                self.fails_and_goes_back('did not answer', silent=('0.1.2',))
            self.assertEqual(os.listdir(os.path.join(self.folder, 'copies')), [])

    def test_files_of_codename_kaijus_that_the_helper_cannot_use_do_not_stop_it(self):
        """Deeply nested ones, which Python up to 3.13 reads but cannot write out again; or a folder in a file's place."""
        nested = '{"a": ' + '[' * 2000 + ']' * 2000 + '}'
        with mock.patch('json.encoder.c_make_encoder', None):  # as those Pythons write with an indent
            self.mine('config/helper.json', nested)
            self.fails_and_goes_back('0.1.1 works again', silent=('0.1.2',))
            self.setUp()
            self.mine('config/update-result.json', nested.replace('a', 'clickedAt').replace('{', '{"state": "updating", "to": "0.1.1", '))
            self.go(2)
            self.assertEqual((self.told()['state'], len(self.ran())), ('updated', 1), self.said)
        for name in ('helper.json', 'startup-check.json'):
            with self.subTest(name):
                self.setUp()
                self.laptop.start_up_check = lambda *_: None
                os.makedirs(os.path.join(self.folder, 'config', name))
                self.click(16)
                self.assertEqual((self.told()['state'], self.laptop.runs(), self.ran()[-1], self.mark()), ('went back', '0.1.1', 'A', None), self.said)

    def test_a_copy_cut_off_halfway_goes_and_the_settings_stay(self):
        self.b(helper(then="def copy_entry(*a, _real=copy_entry):\n    _real(*a)\n    if a[4] == 'config.json':\n"
                           "        while True:\n            a[0].sleep(60)"))
        self.fails_and_goes_back("The new Version's helper did not work.")
        self.assertEqual(os.listdir(os.path.join(self.folder, 'copies')), [])

    def test_copies_that_is_a_link_is_never_followed_and_a_starts_again(self):
        elsewhere = os.path.join(self.home, 'elsewhere')
        os.makedirs(elsewhere)
        os.symlink(elsewhere, os.path.join(self.folder, 'copies'))
        self.fails_and_goes_back('could not be copied')
        self.assertEqual(os.listdir(elsewhere), [])

    def test_while_docker_does_not_answer_it_is_tried_every_minute_and_the_log_stays_short(self):
        """As after a power cut, when Docker starts late."""
        def down():
            self.laptop.docker_down = True
        self.in_a_minute(down, 100)  # during B's check
        self.in_a_minute(lambda: setattr(self.laptop, 'docker_down', False), 3600)
        self.laptop.silent, self.laptop.b_changes = ('0.1.2',), True
        folder, helpers = self.folder_now(), self.inside()
        self.click(80)
        self.went_back(folder, helpers, 'Codename: Kaiju 0.1.2 did not answer. Codename: Kaiju 0.1.1 works again.')
        self.assertLess(len(self.log().splitlines()), 25, self.log())

    def test_docker_that_does_not_answer_is_never_taken_for_a_stopped_codename_kaiju(self):
        stop = self.laptop.docker_ps
        self.laptop.docker_ps = lambda argv: (1, '', 'Cannot connect') if '-a' not in argv else stop(argv)
        self.in_a_minute(lambda: setattr(self.laptop, 'docker_ps', stop), 300)
        self.click(12)
        self.assertNotIn('start 0.1.2', self.names())
        self.assertEqual((self.told()['state'], [n for n in self.folder_now() if n.startswith('copies/')]), ('went back', []))

    def test_an_a_that_answers_late_is_waited_for_and_its_settings_are_put_back_only_once(self):
        """What A, or its user, changes meanwhile stays."""
        self.laptop.silent = ('0.1.1', '0.1.2')
        self.in_a_minute(lambda: self.mine('config/config.json', 'changed since'), 1200)
        self.in_a_minute(lambda: setattr(self.laptop, 'silent', ()), 1500)
        self.click(40)
        self.assertEqual((self.told()['state'], self.laptop.runs(), self.ran()[-1], self.mark()), ('went back', '0.1.1', 'A', None))
        self.assertEqual((self.folder_now()['config/config.json'], self.names().count('stop')), ('changed since', 2))

    def test_what_the_copied_settings_hold_of_a_request_or_a_fetched_helper_goes(self):
        """Left between the stop's look and the copy, or never taken."""
        self.b(helper(then="def make_copy(laptop, owner, *a, _real=make_copy):\n    os.makedirs(f'{owner.folder}/config/new-helper/x')\n"
                           "    with open(f'{owner.folder}/config/update-request', 'w') as f:\n        f.write('update to 0.1.2')\n"
                           "    return _real(laptop, owner, *a)"))
        self.fails_and_goes_back(silent=('0.1.2',))
        start = dict(self.laptop.steps)['start 0.1.1']
        self.assertEqual([n for n in start if n.startswith(('config/new-helper', 'config/update-request'))], [])
        self.assertEqual(json.loads(start['config/update-result.json'])['state'], 'going back')

    def test_a_pass_that_could_not_be_written_whole_is_taken_back_first(self):
        """begun.json can say `passed` though writing it failed: cut off in the going back, B must not count as passed."""
        self.b(helper(then="""
def write_as_root(laptop, place, name, data, _real=write_as_root):
    _real(laptop, place, name, data)
    if name == BEGUN and b'passed' in data:
        raise OSError(5, 'Input/output error')
def put(self, *a, _real=Update.put_settings_back):
    _real(self, *a)
    sys.exit(1)
Update.put_settings_back = put"""))
        self.fails_and_goes_back('Input/output error')

    def test_a_begun_update_whose_hand_over_mark_is_gone_or_is_a_repairs_goes_back_too(self):
        """By the helper that finds it, which stays; a repair's mark is left to the rescue program."""
        for why in (None, 'repair'):
            self.setUp()
            self.b(helper(then=f"""
def other(self, why):
    with open(os.path.join(self.laptop.root, '{HELPERS}/codename_kaiju.py'), 'wb') as f:
        f.write(self.laptop.a)
    with open(os.path.join(self.laptop.root, '{HELPERS}/hand-over.json'), 'w') as f:
        json.dump(dict(why='repair', helper=''), f)
    if {why!r} is None:
        os.remove(f.name)
    sys.exit(1)
Update.go_back = other"""))
            self.laptop.a = A
            self.fails_and_goes_back('The update was cut off. Codename: Kaiju 0.1.1 works again.', silent=('0.1.2',))
            self.assertEqual((self.told()['clickedAt'], self.told()['again']), ('2027-01-15T09:01:05Z', False))

    def test_a_going_back_whose_last_word_could_not_be_written_is_told_at_the_next_start(self):
        with open(self.result, 'w') as f:
            json.dump({'state': 'going back', 'from': '0.1.1', 'to': '0.1.2', 'failed': 'it was silent', 'again': True,
                       'clickedAt': '2027-01-15T09:01:05Z'}, f)
        self.go(2)
        self.assertEqual({k: self.told()[k] for k in ('state', 'failed', 'again', 'clickedAt')}, {
            'state': 'went back', 'failed': 'it was silent', 'again': True, 'clickedAt': '2027-01-15T09:01:05Z'})

    def test_on_a_disk_too_full_for_the_copy_or_any_other_file_a_starts_again(self):
        """For whichever helper: it stays full."""
        full = full_disk(self.laptop)
        self.addCleanup(full.__exit__, None, None, None)
        self.laptop.fill = full.__enter__
        self.b(helper(then="def make_copy(laptop, *_):\n    laptop.fill()\n    raise OSError(28, 'No space left on device')"))
        self.click()
        self.assertEqual((self.names(), self.laptop.runs()), (['pull', 'stop', 'start 0.1.1'], '0.1.1'), self.said)
        self.assertEqual((self.ran(), self.mark(), self.told()['state']), (['A', '?', 'A'], None, 'went back'))
        self.assertIn('No space left', self.told()['failed'])

    def test_on_a_disk_that_is_full_once_bs_files_are_in_as_files_still_come_back(self):
        """Putting the settings back makes room only as long as nothing else takes it."""
        full = full_disk(self.laptop)
        self.addCleanup(full.__exit__, None, None, None)
        self.laptop.silent = ('0.1.2',)
        self.in_a_minute(full.__enter__, 120)  # during B's check
        self.click(14)
        self.assertEqual((self.laptop.runs(), self.ran()[-1], self.told()['state']), ('0.1.1', 'A', 'went back'), self.said)
        folder = self.folder_now()
        self.assertEqual((folder[COMPOSE], folder[VERSION_FILE]), (compose_file('0.1.1'), version_file('0.1.1')))
        self.assertEqual([n for n in folder if n.endswith('.yml.old') or n.endswith('.json.old')], [])

    def test_on_a_disk_without_room_for_roots_files_a_runs_again(self):
        """Not even begun.json or the mark can be written again."""
        self.b(helper(then="""
def other(self, why, _real=Update.go_back):
    global write_as_root
    def write_as_root(laptop, place, name, data, _write=write_as_root):
        if name != 'alive':
            raise OSError(28, 'No space left on device')
        _write(laptop, place, name, data)
    return _real(self, why)
Update.go_back = other"""))
        self.fails_and_goes_back('did not answer', silent=('0.1.2',))

    def test_the_second_try_by_a_fresh_helper_that_fails_goes_back_too(self):
        self.put(f'{HELPERS}/codename_kaiju.py', B.decode())  # as the rescue program leaves it
        self.put(f'{HELPERS}/last-working/codename_kaiju.py', A.decode())
        self.put(f'{HELPERS}/last-working/codename-kaiju-helper.service', self.unit.decode())
        helpers = {**self.inside(), 'codename_kaiju.py': A}
        folder, self.laptop.silent, self.laptop.b_changes = self.folder_now(), ('0.1.2',), True
        self.in_a_minute(lambda: self.ask('update again to 0.1.2\n'))
        self.go(12)
        self.went_back(folder, helpers, 'did not answer')
        self.assertIs(self.told()['again'], True)


class OneMoreTry(Update):
    def test_after_a_going_back_codename_kaiju_leaves_a_fresh_helper_and_the_update_works(self):
        new = os.path.join(self.folder, 'config/new-helper')

        def again():
            self.assertEqual((self.told()['state'], self.laptop.runs()), ('went back', '0.1.1'))
            self.laptop.silent = ()
            os.makedirs(new)
            for name in ('codename_kaiju.py', VERSION_FILE, SIGNATURE):
                with open(os.path.join(new, name), 'wb') as f:
                    f.write(self.laptop.downloads[f'https://files.example/0.1.2/{name}'])
            self.ask('update again to 0.1.2\n')
        self.laptop.silent = ('0.1.2',)
        self.in_a_minute(again, 600)
        self.click(20)
        self.assertEqual((self.told()['state'], self.told()['again'], self.laptop.runs()), ('updated', True, '0.1.2'), self.said)
        self.assertEqual((self.ran(C=B), self.mark(), os.path.exists(new)), (['A', 'C', 'A', 'C'], None, False))
        self.assertEqual(self.at('last-working/codename_kaiju.py'), B)


class CopiesKept(Update):
    """Of the copies updates made the last 3 stay, and the one Go back puts back. The install's
    are never removed or counted."""

    def copy(self, name, updates=True):
        self.mine(f'copies/{name}/config/config.json', '{}')
        if updates:
            self.mine(f'copies/{name}/MADE-BY-AN-UPDATE.txt', '')

    def copies(self):
        return sorted(os.listdir(os.path.join(self.folder, 'copies')))

    def test_the_last_3_and_every_copy_the_install_made(self):
        for day in (1, 2, 3, 4):
            self.copy(f'2026-12-0{day}-120000-0.0.9')
        for day in (1, 2, 3, 4, 5):
            self.copy(f'2026-11-0{day}-120000-0.1.0', updates=False)
        self.mine('copies/mine/notes.txt', 'mine')
        self.click()
        self.assertEqual(self.copies(), [*(f'2026-11-0{d}-120000-0.1.0' for d in (1, 2, 3, 4, 5)), '2026-12-03-120000-0.0.9',
                                         '2026-12-04-120000-0.0.9', self.COPY.split('/')[1], 'mine'])

    def test_the_copy_go_back_puts_back_stays_after_failed_updates(self):
        self.copy(self.COPY_BEFORE)
        self.copy('2026-12-02-120000-0.1.0')
        for day in (3, 4, 5):
            self.copy(f'2026-12-0{day}-120000-0.1.1')  # of updates to B that failed
        self.laptop.silent = ('0.1.2',)
        self.click()
        self.assertEqual(self.copies(), [self.COPY_BEFORE, '2026-12-04-120000-0.1.1', '2026-12-05-120000-0.1.1',
                                         self.COPY.split('/')[1]])

    def test_the_new_copy_stays_when_the_clock_was_ahead_before(self):
        for day in (1, 2, 3, 4):
            self.copy(f'2030-12-0{day}-120000-0.1.1')
        self.click()
        self.assertIn(self.COPY.split('/')[1], self.copies())

    def test_old_copies_that_cannot_be_removed_do_not_fail_the_update(self):
        self.b(helper(then="def made(*_, _real=users_folder):\n    if _[-1] == 'copies' and os.listdir(f'{_[1].folder}/copies'):\n"
                           "        raise OSError('broken')\n    return _real(*_)\nusers_folder = made"))
        os.makedirs(os.path.join(self.folder, 'copies'))
        self.click()
        self.assertEqual(self.told()['state'], 'updated')

    def test_a_link_among_them_is_never_followed(self):
        elsewhere = os.path.join(self.home, 'elsewhere')
        os.makedirs(elsewhere)
        with open(os.path.join(elsewhere, 'MADE-BY-AN-UPDATE.txt'), 'w'):
            pass
        for day in (1, 2, 3, 4):
            self.copy(f'2026-12-0{day}-120000-0.1.1')
        os.symlink(elsewhere, os.path.join(self.folder, 'copies/2026-11-01-120000-0.1.1'))
        self.click()
        self.assertEqual((os.listdir(elsewhere), self.told()['state']), (['MADE-BY-AN-UPDATE.txt'], 'updated'))


class CutOff(Update):
    def test_wherever_the_power_goes_a_or_b_runs_with_the_settings_and_a_working_helper(self):
        """After each of root's files that an update writes, for a B that works and one that does not."""
        for silent in ((), ('0.1.2',)):
            ends = []
            for count in range(1, 40):
                with self.subTest(silent=silent, after_file=count):
                    self.setUp()
                    folder, helpers = self.folder_now(), self.inside()
                    self.laptop.silent, self.laptop.b_changes, self.laptop.power_cut_after = silent, True, count
                    self.click(9)
                    state = self.told()['state']
                    ends.append(state)
                    if state == 'went back':
                        self.went_back(folder, helpers)
                    self.assertEqual((self.laptop.runs(), self.laptop.ruined), ('0.1.2' if state == 'updated' else '0.1.1', False))
                    self.assertEqual((self.mark(), 'begun.json' in self.inside()), (None, False), self.said)
                    if self.laptop.power_cut_after:  # no more files than that
                        break
            self.assertEqual((set(ends), ends[-1]), ({'nothing changed', 'went back', *([] if silent else ['updated'])},
                                                     'went back' if silent else 'updated'))


class CutOffLater(Update):
    """B's helper cut off in the middle of one part of an update."""

    def cut(self, count, then, part):
        """B's helper with `then` done before the `count`th thing that `part` of its update changes on the disk."""
        self.laptop.left, self.laptop.cut = count, then
        return helper(then=f"""# 0.1.2
def counted_part(self, *a, _real=Update.{part}):
    def counted(real):
        def call(*a, **k):
            self.laptop.left -= 1
            if not self.laptop.left:
                self.laptop.cut()
            return real(*a, **k)
        return call
    import types
    global os, shutil
    os = types.SimpleNamespace(**{{**vars(os), **{{n: counted(getattr(os, n)) for n in ('rename', 'replace', 'remove', 'mkdir')}}}})
    shutil = types.SimpleNamespace(**{{**vars(shutil), 'rmtree': counted(shutil.rmtree)}})
    return _real(self, *a)
Update.{part} = counted_part
""")

    def power_cut(self):
        self.laptop.loaded = self.laptop.read(UNIT)
        raise test_hand_over.Killed


class CutOffGoingBack(CutOffLater):
    """Wherever the power goes while A is put back, or B's helper stops, hangs or makes a mistake, A ends up running."""

    def test_wherever_the_power_goes(self):
        for count in range(1, 60):
            with self.subTest(before=count):
                self.setUp()
                self.b(self.cut(count, self.power_cut, 'go_back'))
                self.fails_and_goes_back(silent=('0.1.2',))
                self.assertEqual(self.folder_now()[self.COPY + 'config/config.json'], '{"made": "up"}')
                if self.laptop.left > 0:
                    break
        self.assertGreater(count, 15)

    def test_wherever_bs_helper_stops_hangs_or_makes_a_mistake(self):
        ways = {'hangs': 'while True:\n        self.laptop.sleep(60)', 'stops': 'sys.exit(1)', 'is wrong': 'raise RuntimeError("a mistake")'}
        for part in ('stop', 'copy', 'put_in_place', 'check', 'go_back', 'put_settings_back', 'start_again'):
            for way, does in ways.items():
                for real in ('', '_real(self, *a)\n    '):  # before that part, and after it
                    with self.subTest(part=part, way=way, after=bool(real)):
                        self.setUp()
                        self.b(helper(then=f'# 0.1.2\ndef broken(self, *a, _real=Update.{part}):\n    {real}{does}\nUpdate.{part} = broken'))
                        self.fails_and_goes_back(silent=('0.1.2',))


class CutOffAfterThePass(CutOffLater):
    """B passed its check: wherever the power goes after that, or B's helper dies, B stays and the update is finished."""

    def finished(self, helpers):
        self.assertEqual((self.told()['state'], self.laptop.runs(), self.ran()[-1]), ('updated', '0.1.2', helpers), self.said)
        self.assertEqual([json.loads(self.at(f'{p}/{VERSION_FILE}'))['version'] for p in ('now', 'before')], ['0.1.2', '0.1.1'])
        self.assertEqual({n.split('/')[0] for n in self.inside()}, {'codename_kaiju.py', 'rescue.py', 'now', 'before', 'last-working'})
        self.assertIn('before/codename-kaiju-helper.service', self.inside())
        self.assertNotIn(stored(images('0.1.0')[0]), self.laptop.images)

    def test_wherever_the_power_goes(self):
        for count in range(1, 40):
            with self.subTest(before=count):
                self.setUp()
                program = self.cut(count, self.power_cut, 'finish')
                self.b(program)
                self.click(3)
                self.finished('?')
                self.assertEqual(self.at('last-working/codename_kaiju.py'), program)
                if self.laptop.left > 0:
                    break
        self.assertGreater(count, 8)

    def test_when_bs_helper_dies_there_as_one_finishes_it(self):
        dies = helper(then="def die(self):\n    while True:\n        self.laptop.sleep(60)\nUpdate.finish = die")
        self.b(dies)
        self.click(12)
        self.finished('A')
        self.assertEqual((self.at('codename_kaiju.py'), self.at('last-working/codename_kaiju.py')), (A, A))

    def test_an_error_there_never_says_nothing_changed_and_it_is_tried_again_every_minute(self):
        self.b(helper(then="def swap_folder(laptop, name, _real=swap_folder):\n    if laptop.clock < 3900:\n"
                           "        raise OSError('read-only')\n    _real(laptop, name)"))
        seen = []
        self.in_a_minute(lambda: seen.append((self.told()['state'], json.loads(self.at('begun.json'))['passed'])), 280)
        self.click()
        self.assertEqual(seen, [('updating', True)])
        self.finished('?')

    def test_a_result_that_could_not_be_written_is_mended_at_the_next_start(self):
        self.click()
        with open(self.result, 'w') as f:
            json.dump({'state': 'updating', 'from': '0.1.1', 'to': '0.1.2'}, f)
        self.go(2)
        self.assertEqual(self.told()['state'], 'updated')


if __name__ == '__main__':
    unittest.main()
