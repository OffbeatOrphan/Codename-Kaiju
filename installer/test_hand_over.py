"""Tests for the hand-over to a new Version's Kaiju Version Helper, on
test_looking.py's stand-in computer with its throwaway keys and its stand-in for GitHub.

The service manager is a stand-in that really runs a helper: the program that is on the disk, by the start line of the
service file it last loaded, again 10 seconds after it stopped. The real rescue program looks every minute. So A's helper
(this repo's program) hands over to a B's, which is the same program with one thing changed.
    python3 -I -m unittest discover -s installer -p 'test_hand_over.py'
"""
import contextlib
import hashlib
import io
import json
import os
import re
import shlex
import shutil
import types
import unittest
from unittest import mock

import codename_kaiju
import rescue
from test_install import PROGRAM, tree
from test_looking import HELPERS, Looking, LookingLaptop
from test_rescue import full_disk

UNIT = 'etc/systemd/system/codename-kaiju-helper.service'
MAIN = "if __name__ == '__main__':"


class Killed(BaseException):
    """The service manager stopped the helper."""


class TimeIsUp(BaseException):
    """The test's minutes are over."""


def helper(*changes, then=''):
    """This repo's program with each (old, new) text changed, and `then` run before it starts."""
    text = PROGRAM.decode()
    for old, new in (*changes, (MAIN, f'{then}\n\n{MAIN}')):
        assert text.count(old) == 1, old
        text = text.replace(old, new)
    return text.encode()


A = PROGRAM
GOES_ON = 'def update(laptop, folder, port, mark, alive):\n    pass'  # an update that is under way: nothing is ended
B = helper(then=f'# the helper of 0.1.2\n{GOES_ON}')
OTHER_UNIT = ("'RestartSec=10\\n\\n'", "'RestartSec=7\\n\\n'")


class ServiceLaptop(LookingLaptop):
    """The stand-in computer with its service manager and the rescue program's timer."""

    def __init__(self, home):
        super().__init__(home)
        self.program, self.inside, self.until = codename_kaiju, False, 0
        self.ran_helpers = []  # (the program, the service file it was started by), in order
        self.restart_fails = False
        self.power_cut_after = self.disk_full_after = None  # so many of the hand-over's files written; None: never

    def read(self, path):
        with open(os.path.join(self.root, path), 'rb') as f:
            return f.read()

    def run(self, argv, cwd=None, limit=None, env=None):
        if argv[0] != 'systemctl':
            return super().run(argv, cwd, limit, env)
        self.ran.append(list(argv))
        if argv[1] == 'daemon-reload':
            self.loaded = self.read(UNIT)
        elif argv[1] in ('stop', 'restart', 'start'):
            assert argv[2:] == ['codename-kaiju-helper.service'], argv
            if argv[1] == 'restart' and self.restart_fails:
                return 1, '', 'Failed to restart\n'
            if self.inside:
                raise Killed
            self.kill = True
        return 0, '', ''

    def download(self, url, timeout, biggest=None):
        try:
            return super().download(url, timeout, biggest)
        except codename_kaiju.NotThere as e:
            raise self.program.NotThere(str(e)) from e

    def sleep(self, seconds):
        minute = self.clock // 60
        self.clock += seconds
        for t in sorted(t for t in self.at if t <= self.clock):
            self.at.pop(t)()
        if self.clock // 60 > minute:
            self.inside, self.kill = False, False
            rescue.main(['look', self.folder], self)
            self.inside = True
            if self.kill:
                raise Killed
        if self.clock >= self.until:
            raise TimeIsUp

    def go(self, minutes):
        """The computer's next minutes, from a start of the helper."""
        self.until = self.clock + 60 * minutes
        with contextlib.suppress(TimeIsUp):
            while True:
                with contextlib.suppress(Killed):
                    self.start_helper()
                    self.sleep(10)  # RestartSec

    def start_helper(self):
        text = self.read(f'{HELPERS}/codename_kaiju.py')
        self.ran_helpers.append((text, self.loaded))
        line = shlex.split(re.search(rb'^ExecStart=(.*)$', self.loaded, re.M).group(1).decode())
        assert line[:3] == ['/usr/bin/python3', '-I', f'/{HELPERS}/codename_kaiju.py'], line
        self.program, self.inside = types.ModuleType('helper'), True
        try:
            exec(compile(text, 'codename_kaiju.py', 'exec'), self.program.__dict__)
            self.watch_files(self.program)
            self.program.main(line[3:], self)
        except (Exception, SystemExit) as e:
            print(f'the helper stopped: {e!r}')

    def watch_files(self, program):
        """Counts root's files as the helper puts them in, but for its sign of life."""
        write = program.write_as_root

        def counted(laptop, place, name, *data, **more):
            if name == 'alive':
                return write(laptop, place, name, *data, **more)
            if self.disk_full_after is not None:
                self.disk_full_after -= 1
                if not self.disk_full_after:
                    raise OSError(28, 'No space left on device')
            write(laptop, place, name, *data, **more)
            if self.power_cut_after is not None:
                self.power_cut_after -= 1
                if not self.power_cut_after:
                    self.power_cut_after = None
                    self.loaded = self.read(UNIT)  # the computer starts again
                    raise Killed
        program.write_as_root = counted


class HandOver(Looking):
    """A computer that runs 0.1.1, with 0.1.2 out."""

    def setUp(self):
        with mock.patch('test_looking.LookingLaptop', ServiceLaptop):
            super().setUp()
        self.laptop.folder, self.laptop.clock = self.folder, 3600.0
        self.request, self.result = (os.path.join(self.folder, 'config', f) for f in ('update-request', 'update-result.json'))
        self.unit = self.laptop.loaded = codename_kaiju.helper_unit(self.folder, 1337)
        self.put(UNIT, self.unit.decode())
        for name, text in (('codename_kaiju.py', A.decode()), ('last-working/codename_kaiju.py', 'older'),
                           ('last-working/codename-kaiju-helper.service', 'older')):
            self.put(f'{HELPERS}/{name}', text)
        patch = mock.patch.object(rescue.signed, '__defaults__', ((self.key.public,),))  # in place of KEYS
        patch.start()
        self.addCleanup(patch.stop)
        self.releases(self.version())

    def version(self, number='0.1.2', program=B, key=None, served=None, **fields):
        """A Release with a helper: its Version file names `program`, is signed by `key` (the owner's) and may hold other
        `fields`; `served` is what is downloaded instead of the program."""
        release = self.release(number)
        urls = {a['name']: a['browser_download_url'] for a in release['assets']}
        urls['codename_kaiju.py'] = f'https://files.example/{number}/codename_kaiju.py'
        release['assets'].append({'name': 'codename_kaiju.py', 'browser_download_url': urls['codename_kaiju.py']})
        file = json.dumps({'version': number, 'helper': 'sha256:' + hashlib.sha256(program).hexdigest(), 'later': {'x': [1]},
                           **fields}).encode()
        self.laptop.downloads.update({
            urls['codename-kaiju-version.json']: file, urls['codename-kaiju-version.json.sig']: (key or self.key).sign(file),
            urls['codename_kaiju.py']: served or program})
        return release

    def ask(self, words='update to 0.1.2\n', age=0):
        """Leaves a request, `age` seconds ago, as Codename: Kaiju does: written beside it and renamed."""
        with open(self.request + '.new', 'w') as f:
            f.write(words)
        when = self.laptop.wall_clock() - age
        os.utime(self.request + '.new', (when, when))
        os.replace(self.request + '.new', self.request)

    def in_a_minute(self, do, seconds=65):
        self.laptop.at[self.laptop.clock + seconds] = do

    def go(self, minutes=3):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            self.laptop.go(minutes)
        self.said = out.getvalue()
        return self.said

    def at(self, name):
        return self.laptop.read(f'{HELPERS}/{name}')

    def mark(self):
        try:
            return json.loads(self.at('hand-over.json'))
        except FileNotFoundError:
            return None

    def told(self):
        with open(self.result) as f:
            return json.load(f)

    def ran(self, **others):
        """The helpers that ran, in order: A, B or a name in `others`, each with + when not started by A's service file."""
        names = {A: 'A', B: 'B', **{program: name for name, program in others.items()}}
        return [names.get(program, '?') + ('' if unit == self.unit else '+') for program, unit in self.laptop.ran_helpers]


class AGoodRequest(HandOver):
    def test_it_ends_with_the_new_versions_helper_running_and_the_old_one_kept(self):
        outside = {k: v for k, v in tree(self.folder).items() if not k.startswith('config')}
        self.in_a_minute(self.ask)
        self.go()
        self.assertEqual(self.ran(), ['A', 'B'], self.said)
        self.assertEqual((self.at('last-working/codename_kaiju.py'), self.at('last-working/codename-kaiju-helper.service')), (A, self.unit))
        mark = self.mark()
        self.assertEqual({k: mark[k] for k in ('from', 'to', 'why', 'when', 'started')}, {
            'from': '0.1.1', 'to': '0.1.2', 'why': 'update', 'when': '2027-01-15T09:01:05Z', 'started': True})
        self.assertEqual(self.told(), {
            'state': 'updating', 'from': '0.1.1', 'to': '0.1.2', 'failed': '', 'again': False,
            'clickedAt': '2027-01-15T09:01:05Z', 'at': '2027-01-15T09:01:05Z'})
        self.assertFalse(os.path.exists(self.request))
        self.assertEqual({k: v for k, v in tree(self.folder).items() if not k.startswith('config')}, outside)
        self.assertEqual({a[0] for a in self.laptop.ran}, {'systemctl'})  # Codename: Kaiju untouched

    def test_it_is_taken_within_seconds(self):
        self.in_a_minute(self.ask)
        seen = []
        self.in_a_minute(lambda: seen.append(os.path.exists(self.request)), 75)
        self.go()
        self.assertEqual(seen, [False])

    def test_everything_put_in_is_roots_alone(self):
        self.in_a_minute(self.ask)
        self.go()
        for name in ('codename_kaiju.py', 'hand-over.json', 'last-working/codename_kaiju.py', 'last-working/codename-kaiju-helper.service'):
            self.assertEqual(self.laptop.owners[f'/{HELPERS}/{name}'], (0, 0), name)
            self.assertEqual(os.stat(os.path.join(self.laptop.root, HELPERS, name)).st_mode & 0o777, 0o644, name)
        for folder in ('', 'last-working'):
            self.assertEqual(os.stat(os.path.join(self.laptop.root, HELPERS, folder)).st_mode & 0o022, 0, folder)
        config = os.stat(os.path.join(self.folder, 'config'))
        self.assertEqual(self.laptop.owners['codename-kaiju/config/update-result.json'], (config.st_uid, config.st_gid))


class NotTheOwners(HandOver):
    """What is fetched on the click is checked then, whatever the look found before."""

    def refused(self, words, change):
        self.version()
        before = tree(os.path.join(self.laptop.root, HELPERS))
        self.laptop.ran_helpers.clear()

        def click():
            change()
            self.ask()
        self.in_a_minute(click)
        self.go()
        self.assertEqual((self.ran(), tree(os.path.join(self.laptop.root, HELPERS)), self.laptop.ran), (['A'], before, []))
        self.assertEqual({k: self.told()[k] for k in ('state', 'from', 'to', 'again')}, {
            'state': 'nothing changed', 'from': '0.1.1', 'to': '0.1.2', 'again': False})
        self.assertIn(words, self.told()['failed'])
        self.assertIn(words, self.said)

    def url(self, name):
        return f'https://files.example/0.1.2/{name}'

    def test_a_missing_signature_a_strangers_or_a_cut_one(self):
        self.refused('could not be downloaded', lambda: self.laptop.downloads.pop(self.url('codename-kaiju-version.json.sig')))
        self.refused('signed', lambda: self.version(key=self.stranger))
        self.refused('signed', lambda: self.laptop.downloads.update({self.url('codename-kaiju-version.json.sig'): b'x'}))

    def test_a_version_file_of_another_number_though_signed(self):
        for number in ('0.1.3', '0.1.0', '0.1.2-test.1', None):
            self.refused('names another Version', lambda: self.version(version=number))

    def test_a_program_that_is_not_the_one_the_version_file_names(self):
        self.refused('fingerprint', lambda: self.version(served=B + b'#'))
        self.refused('fingerprint', lambda: self.version(helper=None))
        self.refused('fingerprint', lambda: self.version(program=b'#' * (6 << 20)))  # far too big: only its start is read

    def test_a_download_that_does_not_answer(self):
        for name in ('codename-kaiju-version.json', 'codename_kaiju.py'):
            self.refused('could not be downloaded', lambda: self.laptop.downloads.pop(self.url(name)))

    def test_a_release_without_a_helper_or_with_one_at_no_web_address(self):
        for address in (None, 'file:///etc/passwd'):
            release = self.version()
            release['assets'][2]['browser_download_url'] = address
            self.releases(release)
            self.refused('could not be downloaded', lambda: None)

    def test_a_broken_rescue_program_finds_nothing_signed(self):
        def broken():
            self.laptop.at[self.laptop.clock + 30] = lambda: self.put(f'{HELPERS}/rescue.py', good)
            self.put(f'{HELPERS}/rescue.py', 'broken(')
        good = self.at('rescue.py').decode()
        self.refused('signed', broken)


class NoSuchRequest(HandOver):
    def starts_nothing(self, left):
        """`left` leaves something at the request's place; it is gone within seconds, and nothing was fetched or changed."""
        before = tree(os.path.join(self.laptop.root, HELPERS))
        self.laptop.ran_helpers.clear()
        self.in_a_minute(lambda: (self.laptop.asked.clear(), left()))
        self.go()
        self.assertFalse(os.path.lexists(self.request))
        self.assertEqual((self.ran(), tree(os.path.join(self.laptop.root, HELPERS)), self.laptop.ran, self.laptop.asked),
                         (['A'], before, [], []))

    def test_a_number_the_helper_did_not_find_is_refused_and_the_page_hears_it(self):
        for number in ('0.1.3', '0.1.1', '0.1.0', '0.1.2-test.1', '0.1.20'):
            self.starts_nothing(lambda: self.ask(f'update to {number}'))
            self.assertEqual((self.told()['state'], self.told()['to']), ('nothing changed', number))
            self.assertIn('did not find', self.told()['failed'])

    def test_a_test_version_that_is_out_is_refused_on_a_version_install(self):
        self.releases(self.version('0.1.3-test.1'), self.version())
        self.starts_nothing(lambda: self.ask('update to 0.1.3-test.1'))
        self.assertIn('did not find', self.told()['failed'])

    def test_with_nothing_found_everything_is_refused(self):
        self.releases()
        self.starts_nothing(self.ask)

    def test_one_over_10_minutes_old_or_from_the_future_is_thrown_away_without_a_word(self):
        """Codename: Kaiju tries again after a result: one here could start an update out of nowhere."""
        for age in (601, 86400, -3600):
            self.starts_nothing(lambda: self.ask(age=age))
            self.assertFalse(os.path.exists(self.result))
        self.in_a_minute(lambda: self.ask(age=590))
        self.go()
        self.assertEqual(self.ran()[-1], 'B')

    def test_anything_but_the_fixed_words_is_thrown_away(self):
        for words in ('', 'update', 'update to', 'update to 0.1.2; reboot', 'update to 0.1.2\n\n', ' update to 0.1.2',
                      'update to v0.1.2', 'UPDATE TO 0.1.2', 'update to 0.1.2\nupdate to 0.1.2', 'update to ../0.1.2',
                      'update to 0.1.٢', 'update to 0.1.2\0', 'update again  to 0.1.2', 'update to 0.1.2' + ' ' * 200):
            with self.subTest(words):
                self.starts_nothing(lambda: self.ask(words))
                self.assertFalse(os.path.exists(self.result))

    def test_a_link_a_pipe_or_a_file_too_big_is_thrown_away_and_what_a_link_points_at_stays(self):
        target = self.put('etc/elsewhere', 'update to 0.1.2')

        def big():
            self.ask('update to 0.1.2\n')
            os.truncate(self.request, 100 << 20)
        for left in (lambda: os.symlink(target, self.request), lambda: os.mkfifo(self.request), big):
            self.starts_nothing(left)
            self.assertFalse(os.path.exists(self.result))
        with open(target) as f:
            self.assertEqual(f.read(), 'update to 0.1.2')

    def test_one_that_cannot_be_taken_away_starts_nothing(self):
        self.in_a_minute(lambda: os.mkdir(self.request))
        self.go()
        self.assertEqual((self.ran(), os.path.exists(self.result)), (['A'], False))


class TheNewHelperStarts(HandOver):
    def click(self, program, minutes=8):
        self.releases(self.version(program=program))
        self.in_a_minute(self.ask)
        self.go(minutes)

    def back_to_a(self, words):
        """A's helper runs, by A's service file, the hand-over is over and the page heard why."""
        self.assertEqual(self.ran()[-1], 'A', self.said)
        self.assertEqual((self.at('codename_kaiju.py'), self.laptop.read(UNIT), self.mark()), (A, self.unit, None))
        self.assertEqual((self.told()['state'], self.told()['to'], self.told()['clickedAt']),
                         ('nothing changed', '0.1.2', '2027-01-15T09:01:05Z'))
        self.assertIn(words, self.told()['failed'])
        self.assertEqual({a[0] for a in self.laptop.ran}, {'systemctl'})

    def test_one_started_in_another_way_puts_its_service_file_in_and_restarts_once(self):
        other = helper(OTHER_UNIT, then=GOES_ON)
        self.click(other)
        self.assertEqual(self.ran(C=other), ['A', 'C', 'C+'])
        self.assertIn(b'RestartSec=7', self.laptop.read(UNIT))
        self.assertEqual((self.at('last-working/codename-kaiju-helper.service'), self.mark()['started']), (self.unit, True))
        self.assertIn(['systemctl', 'enable', 'codename-kaiju-helper.service'], self.laptop.ran)

    def test_one_whose_service_file_is_never_the_same_still_restarts_only_once(self):
        odd = helper(("'RestartSec=10\\n\\n'", "f'RestartSec=10\\n# {time.monotonic_ns()}\\n\\n'"), then=GOES_ON)
        self.click(odd)
        self.assertEqual((self.ran(C=odd), self.mark()['started']), (['A', 'C', 'C+'], True))

    def test_one_whose_update_cannot_begin_ends_there_with_the_old_helper_back(self):
        """This Release has no compose file. The update itself is in test_update.py."""
        for change in ((), (OTHER_UNIT,)):
            self.laptop.clock = 3600.0
            self.click(helper(*change, then='# 0.1.2'))
            self.back_to_a('docker-compose.yml could not be downloaded')

    def test_an_update_that_fails_before_anything_began_says_why(self):
        self.click(helper(OTHER_UNIT, then='def update(*_):\n    raise OSError("the disk is full")'))
        self.back_to_a('the disk is full')

    def test_one_that_cannot_start_is_replaced_by_the_old_one(self):
        for program in (b'broken(', b'raise SystemExit(1)'):
            self.laptop.clock = 3600.0
            self.click(program)
            self.back_to_a('did not work')

    def test_one_that_hangs_is_replaced_by_the_old_one(self):
        hangs = '\n    while True:\n        laptop.sleep(60)'
        for then in ('def run(laptop, *_):' + hangs, 'def update(laptop, *_):' + hangs):
            self.laptop.clock = 3600.0
            self.click(helper(OTHER_UNIT, then=then))
            self.back_to_a('did not work')

    def test_one_whose_update_is_a_row_of_short_steps_is_left_alone(self):
        steps = helper(then='def update(laptop, folder, port, mark, alive):\n    for _ in range(12):\n'
                            '        with alive.while_waiting(600):\n            laptop.sleep(45)')
        self.click(steps, minutes=12)
        self.assertEqual(self.ran(C=steps), ['A', 'C'], self.said)

    def test_one_that_stops_before_it_is_done_ends_it_as_it_starts_again(self):
        for then in ('def update(*_):\n    raise RuntimeError("a mistake")', 'def update(*_):\n    sys.exit(1)'):
            self.laptop.clock = 3600.0
            self.click(helper(OTHER_UNIT, then=then), minutes=3)
            self.back_to_a('cut off')

    def test_while_an_update_that_had_begun_cannot_be_gone_back_from_no_request_is_taken(self):
        """This computer has no files of 0.1.1 to go back to. The going back itself is in test_update.py."""
        self.put(f'{HELPERS}/begun.json', '{}')
        self.put(f'{HELPERS}/hand-over.json', '{"to": "0.1.2", "why": "update", "started": true, "putBack": true}')
        self.in_a_minute(self.ask)
        self.go()
        self.assertEqual((self.ran(), os.path.exists(self.request), self.at('begun.json')), (['A'], True, b'{}'))
        self.assertEqual((self.at('codename_kaiju.py'), self.mark()['putBack']), (A, True))

    def test_after_one_failed_the_next_request_is_taken(self):
        self.click(b'broken(')
        self.back_to_a('did not work')
        self.version()
        self.in_a_minute(lambda: self.ask('update again to 0.1.2'))
        self.go()
        self.assertEqual((self.ran()[-1], self.told()['again'], self.mark()['again']), ('B', True, True))

    def test_where_the_helper_looks_is_left_alone(self):
        place = json.dumps({'place': codename_kaiju.FIRST_PLACE, 'version': '0.1.2', 'says': codename_kaiju.FIRST_PLACE})
        self.put(f'{HELPERS}/place.json', place)
        self.click(b'broken(')
        self.assertEqual((self.ran()[-1], self.at('place.json').decode()), ('A', place))


class CutOff(HandOver):
    """The power goes, the helper is killed or the disk is full, after each file a hand-over or its end writes."""

    def test_wherever_the_power_goes_one_whole_helper_runs_and_no_hand_over_is_left(self):
        for program in (helper(then='# 0.1.2'), helper(OTHER_UNIT, then='# 0.1.2')):
            for count in range(1, 30):
                with self.subTest(after_file=count):
                    self.setUp()
                    self.laptop.power_cut_after = count
                    self.releases(self.version(program=program))
                    self.in_a_minute(self.ask)
                    self.go(6)
                    self.assertEqual((self.ran()[-1], self.laptop.read(UNIT), self.mark()), ('A', self.unit, None), self.said)
                    self.assertEqual(self.told()['state'], 'nothing changed')
                    if self.laptop.power_cut_after:  # no more files than that
                        break
            self.assertGreater(count, 7)

    def test_a_disk_that_is_full_changes_nothing_and_leaves_no_mark(self):
        for count in range(1, 5):
            with self.subTest(file=count):
                self.setUp()
                self.laptop.disk_full_after = count
                self.in_a_minute(self.ask)
                self.go()
                self.assertEqual((self.ran(), self.at('codename_kaiju.py'), self.mark(), self.laptop.ran), (['A'], A, None, []))
                self.assertIn('No space left', self.told()['failed'])

    def fails_on_a_full_disk(self, links):
        """B's update fills the disk; returns what makes room again."""
        new = helper(OTHER_UNIT, then='def update(laptop, *_):\n    laptop.fill()\n    raise OSError("the disk is full")')
        full = full_disk(self.laptop, links)
        self.laptop.fill = full.__enter__
        self.releases(self.version(program=new))
        self.in_a_minute(self.ask)
        return new, lambda: full.__exit__(None, None, None)

    def test_an_update_that_fails_on_a_full_disk_still_ends_with_the_old_helper_back(self):
        new, room = self.fails_on_a_full_disk(links=True)
        self.addCleanup(room)
        self.go(8)
        self.assertEqual((self.ran(C=new), self.mark()), (['A', 'C', 'C+', 'A'], None), self.said)
        self.assertEqual((self.at('codename_kaiju.py'), self.laptop.read(UNIT), self.told()['state']), (A, self.unit, 'nothing changed'))

    def test_when_the_old_helper_cannot_be_put_back_yet_the_new_one_works_on_until_it_can(self):
        new, room = self.fails_on_a_full_disk(links=False)
        self.in_a_minute(room, 600)
        seen = []
        self.in_a_minute(lambda: seen.append((self.ran(C=new), self.mark()['started'], self.told()['state'])), 590)
        self.go(15)
        self.assertEqual(seen, [(['A', 'C', 'C+'], True, 'nothing changed')], self.said)
        self.assertEqual((self.ran(C=new), self.mark()), (['A', 'C', 'C+', 'A'], None), self.said)
        self.assertEqual((self.at('codename_kaiju.py'), self.laptop.read(UNIT)), (A, self.unit))
        self.assertEqual(self.told()['failed'], 'the disk is full')

    def test_however_long_the_disk_stays_full_the_next_request_is_taken(self):
        new, room = self.fails_on_a_full_disk(links=False)
        self.addCleanup(room)
        seen = []
        self.in_a_minute(lambda: self.ask('update again to 0.1.2'), 3600)
        self.in_a_minute(lambda: seen.append((os.path.exists(self.request), self.told()['again'])), 3630)
        self.go(65)
        self.assertEqual((seen, self.ran(C=new)), ([(False, True)], ['A', 'C', 'C+']), self.said)

    def test_a_restart_that_fails_still_ends_with_the_new_helper_as_the_old_one_stops(self):
        self.laptop.restart_fails = True
        self.in_a_minute(self.ask)
        self.go()
        self.assertEqual((self.ran(), self.mark()['started']), (['A', 'B'], True))

    def test_without_a_last_working_helper_the_new_one_stays(self):
        self.put(f'{HELPERS}/hand-over.json', '{"to": "0.1.2", "why": "update", "started": true}')
        shutil.rmtree(os.path.join(self.laptop.root, HELPERS, 'last-working'))
        self.go()
        self.assertEqual((self.ran(), self.mark(), self.told()['state']), (['A'], None, 'nothing changed'))

    def test_a_mark_that_cannot_be_read_is_ended(self):
        self.put(f'{HELPERS}/last-working/codename_kaiju.py', A.decode())
        self.put(f'{HELPERS}/last-working/codename-kaiju-helper.service', self.unit.decode())
        for text in ('', '[]', 'x', '{}'):
            self.put(f'{HELPERS}/hand-over.json', text)
            self.go()
            self.assertEqual((self.ran()[-1], self.mark()), ('A', None))

    def test_whatever_the_result_file_holds_the_helper_starts(self):
        """Codename: Kaiju can write it too."""
        deep = '[' * 900 + ']' * 900
        for text in ('[' * 60_000, '[]', '{"state": "updating", "to": %s}' % deep, '{"state": "updating", "to": "\\ud800\\nx"}',
                     '{"state": "updating", "clickedAt": {"a": %s}}' % deep):
            with self.subTest(text[:60]):
                with open(self.result, 'w') as f:
                    f.write(text)
                self.laptop.ran_helpers.clear()
                self.go(2)
                self.assertEqual(self.ran(), ['A'], self.said)
                self.assertNotIn('\nx', self.said)
                if 'updating' in text:
                    self.assertEqual((self.told()['state'], self.told()['failed']), ('nothing changed', codename_kaiju.CUT_OFF))

    def test_a_mark_that_cannot_be_taken_away_does_not_stop_the_helper(self):
        os.makedirs(os.path.join(self.laptop.root, HELPERS, 'hand-over.json/x'))
        self.put(f'{HELPERS}/last-working/codename_kaiju.py', A.decode())
        self.put(f'{HELPERS}/last-working/codename-kaiju-helper.service', self.unit.decode())
        self.go()
        self.assertEqual(self.ran(), ['A'], self.said)


class WhileARepairIsUnderWay(HandOver):
    """The rescue program swaps a helper Codename: Kaiju fetched in: no request is taken before that is over, and none is lost."""

    def leave_new_helper(self, program):
        """As Codename: Kaiju leaves one, from the Release."""
        self.version(program=program)
        new = os.path.join(self.folder, 'config', 'new-helper')
        os.makedirs(new + '.part')
        for name in ('codename_kaiju.py', 'codename-kaiju-version.json', 'codename-kaiju-version.json.sig'):
            with open(f'{new}.part/{name}', 'wb') as f:
                f.write(self.laptop.downloads[f'https://files.example/0.1.2/{name}'])
        os.rename(new + '.part', new)
        return new

    def test_a_request_waits_until_the_repairs_mark_is_gone(self):
        mark = '{"from": "0.1.1", "to": "0.1.2", "why": "repair", "started": false, "wasAlive": true}'
        for words in ('update to 0.1.2', 'update again to 0.1.2'):
            seen = []
            self.put(f'{HELPERS}/codename_kaiju.py', A.decode())
            self.laptop.clock, self.laptop.ran_helpers = 3600.0, []
            self.in_a_minute(lambda: (self.put(f'{HELPERS}/hand-over.json', mark), self.ask(words)), 5)
            self.in_a_minute(lambda: seen.append((os.path.exists(self.request), self.mark()['why'])), 55)
            self.go()
            self.assertEqual((seen, self.ran()), ([(True, 'repair')], ['A', 'B']), self.said)
            os.remove(os.path.join(self.laptop.root, HELPERS, 'hand-over.json'))

    def test_one_left_with_a_fresh_helper_waits_for_it_and_then_that_helper_updates_without_another_swap(self):
        for words in ('update to 0.1.2\n', 'update again to 0.1.2\n'):
            with self.subTest(words):
                self.setUp()
                self.in_a_minute(lambda: (self.leave_new_helper(B), self.ask(words)))
                self.go(6)
                self.assertEqual((self.ran(), self.mark()['why'], self.mark()['started']), (['A', 'B'], 'update', True))
                self.assertEqual((self.at('last-working/codename_kaiju.py'), self.told()['state']), (A, 'updating'))
                self.assertNotIn('https://files.example/0.1.2/codename_kaiju.py', self.laptop.asked)

    def test_that_helper_goes_too_when_its_update_fails(self):
        new = helper(OTHER_UNIT, then='# 0.1.2')
        self.in_a_minute(lambda: (self.leave_new_helper(new), self.ask()))
        self.go(6)
        self.assertEqual((self.ran(C=new), self.mark()), (['A', 'C', 'C+', 'A'], None))
        self.assertEqual((self.told()['state'], self.laptop.read(UNIT)), ('nothing changed', self.unit))

    def test_a_mistake_in_its_update_ends_the_hand_over_too(self):
        new = helper(then='# 0.1.2\ndef update(*_):\n    raise RuntimeError("a mistake")')
        self.in_a_minute(lambda: (self.leave_new_helper(new), self.ask()))
        self.go(6)
        self.assertEqual((self.ran(C=new), self.mark(), self.told()['state']), (['A', 'C', 'C', 'A'], None, 'nothing changed'))

    def test_the_request_waits_for_a_fresh_helper_that_is_refused_too(self):
        def left():
            with open(os.path.join(self.leave_new_helper(B), 'codename_kaiju.py'), 'ab') as f:
                f.write(b'#')
            self.ask('update again to 0.1.2')
        self.in_a_minute(left)
        self.go(6)
        self.assertEqual((self.ran(), self.mark()['again']), (['A', 'B'], True))


if __name__ == '__main__':
    unittest.main()
