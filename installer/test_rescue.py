"""Tests for the rescue program.

Each test drives `rescue.main(['look', <folder>])`, as the service manager's timer starts it every minute, on the stand-in
computer of test_install.py. The helper is a stand-in too: the service manager's start runs what the helper's program on
disk says, so a test sees which helper runs and whether it is alive. Every key is a throwaway.
    python3 -I -m unittest discover -s installer -p 'test_rescue.py'
"""
import contextlib
import hashlib
import io
import json
import os
import shutil
import tempfile
import unittest
from unittest import mock

import rescue
from test_install import FakeLaptop
from test_signature import ThrowawayKey

A, B = b'# the helper of 0.1.1', b'# the helper of 0.1.2'
BROKEN = b'# a damaged helper'
UNIT_A, UNIT_B = b'[Service]\n# 0.1.1\n', b'[Service]\n# 0.1.2\n'


class ServiceLaptop(FakeLaptop):
    """The stand-in computer with a service manager that runs the helper: `broken` programs never get through a round."""

    def __init__(self, home):
        super().__init__(home)
        self.broken, self.running, self.start_fails = set(), None, False
        self.starts = []  # done as the service manager starts the helper: that one may be faster than the rescue program

    def run(self, argv, cwd=None):
        if argv[0] != 'systemctl':
            raise AssertionError(f'the rescue program runs only systemctl, not {argv}')
        self.ran.append(list(argv))
        if argv[1] == 'stop':
            self.running = None
        elif argv[1] == 'start':
            if self.start_fails:
                return 1, '', 'Failed to start\n'
            self.running = read(self.system_path('/usr/local/lib/codename-kaiju/codename_kaiju.py'))
            for do in self.starts:
                do()
        return 0, '', ''

    def minute(self):
        """A minute in which the running helper, when it works, gets through a round."""
        self.clock += 60
        if self.running is not None and self.running not in self.broken:
            path = self.system_path('/run/codename-kaiju/alive')
            os.makedirs(os.path.dirname(path), exist_ok=True)
            put(path, b'')
            os.utime(path, (self.wall_clock(), self.wall_clock()))


@contextlib.contextmanager
def full_disk(laptop, links=True):
    """No file's contents get onto the disk; /run is in memory, and a second name for a file needs no room (`links`)."""
    fsync, link = os.fsync, os.link

    def full(fd):
        path = os.readlink(f'/proc/self/fd/{fd}')
        if os.path.isfile(path) and not path.startswith(laptop.system_path('/run')):
            raise OSError(28, 'No space left on device')
        fsync(fd)

    def linked(*names, **more):
        if not links:
            raise OSError(28, 'No space left on device')
        link(*names, **more)
    with mock.patch.object(os, 'fsync', full), mock.patch.object(os, 'link', linked):
        yield


class PowerCut(BaseException):
    """The computer goes off."""


def read(path):
    with open(path, 'rb') as f:
        return f.read()


def put(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'wb') as f:
        f.write(data)


def version_file(number, program):
    return json.dumps({'version': number, 'helper': 'sha256:' + hashlib.sha256(program).hexdigest(),
                       'of a later Version': 1}).encode()


class Rescue(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.owner, cls.stranger = ThrowawayKey(), ThrowawayKey()

    def setUp(self):
        self.home = tempfile.mkdtemp(prefix='ck-rescue-')
        self.addCleanup(shutil.rmtree, self.home)
        self.folder = os.path.join(self.home, 'codename-kaiju')
        self.new_helper = os.path.join(self.folder, 'config', 'new-helper')
        os.makedirs(os.path.dirname(self.new_helper))
        self.laptop = ServiceLaptop(self.home)
        self.addCleanup(shutil.rmtree, self.laptop.root)
        self.laptop.clock = 3600.0  # the computer has been on for an hour
        self.place = self.laptop.system_path('/usr/local/lib/codename-kaiju')
        self.unit = self.laptop.system_path('/etc/systemd/system/codename-kaiju-helper.service')
        self.runs(A, UNIT_A)
        put(f'{self.place}/last-working/codename_kaiju.py', A)
        put(f'{self.place}/last-working/codename-kaiju-helper.service', UNIT_A)
        put(f'{self.place}/now/codename-kaiju-version.json', version_file('0.1.1', A))
        patch = mock.patch.object(rescue.signed, '__defaults__', ((self.owner.public,),))  # in place of KEYS
        patch.start()
        self.addCleanup(patch.stop)

    def runs(self, program, unit):
        put(f'{self.place}/codename_kaiju.py', program)
        put(self.unit, unit)
        self.laptop.running = program

    def mark(self, name='hand-over.json'):
        try:
            return json.loads(read(f'{self.place}/{name}'))
        except FileNotFoundError:
            return None

    def laptop_starts(self):
        """As after a power cut: /run is empty, and the helper that is in place is started."""
        shutil.rmtree(self.laptop.system_path('/run'), ignore_errors=True)
        self.laptop.clock, self.laptop.running = 0.0, read(f'{self.place}/codename_kaiju.py')

    def look(self, minutes=1):
        """The timer's next `minutes` looks, a minute apart; returns what they said."""
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            for _ in range(minutes):
                self.laptop.minute()
                self.assertEqual(rescue.main(['look', self.folder], self.laptop), 0)
        return out.getvalue()


class ANewHelperThatDoesNotWork(Rescue):
    def handed_over(self, started=False):
        self.look()
        self.runs(B, UNIT_B)
        put(f'{self.place}/hand-over.json', json.dumps(
            {'from': '0.1.1', 'to': '0.1.2', 'why': 'update', 'when': 'x', 'started': started}).encode())

    def test_one_that_cannot_start_is_replaced_by_the_last_working_one_with_its_service_file(self):
        self.handed_over()
        self.laptop.broken = {B}
        self.look(3)
        self.assertEqual(self.laptop.running, B)  # it gets its 3 minutes
        out = self.look(1)
        self.assertEqual((self.laptop.running, read(f'{self.place}/codename_kaiju.py'), read(self.unit)), (A, A, UNIT_A))
        self.assertIn(['systemctl', 'daemon-reload'], self.laptop.ran)
        self.assertIn('last working', out)
        # the helper put back reads "started", so it ends the update rather than carrying it on
        self.assertEqual((self.mark()['started'], self.mark()['why'], self.mark()['to']), (True, 'update', '0.1.2'))

    def test_one_that_works_is_left_alone_however_long_the_update_takes(self):
        self.handed_over()
        self.look(30)
        self.assertEqual((self.laptop.running, self.laptop.ran, self.mark()['started']), (B, [], False))

    def test_without_a_hand_over_a_dead_helper_is_left_to_codename_kaijus_repair(self):
        self.laptop.broken = {A}
        self.look(30)
        self.assertEqual(self.laptop.ran, [])

    def test_a_laptop_that_slept_or_whose_clock_jumped_takes_no_working_helper_for_a_dead_one(self):
        self.handed_over()
        self.look()
        with mock.patch.object(self.laptop, 'wall_clock', lambda: 2_000_000_000 + self.laptop.clock):
            rescue.main(['look', self.folder], self.laptop)  # before the helper's next round
            self.look(3)
        self.assertEqual(self.laptop.running, B)

    def test_after_the_laptop_starts_the_helper_gets_time_for_a_slow_network_and_docker(self):
        self.handed_over()
        shutil.rmtree(self.laptop.system_path('/run'))  # what a restart empties
        self.laptop.clock, self.laptop.broken = 0.0, {B}
        self.look(5)
        self.assertEqual(self.laptop.running, B)
        self.look(1)
        self.assertEqual(self.laptop.running, A)

    def test_a_put_back_that_could_not_start_is_tried_again_and_one_that_did_is_not_repeated(self):
        self.handed_over()
        self.laptop.broken, self.laptop.start_fails = {A, B}, True
        self.look(8)
        self.assertIsNone(self.laptop.running)
        self.laptop.start_fails = False
        self.look()
        self.assertEqual(self.laptop.running, A)
        self.laptop.ran.clear()
        self.look(10)
        self.assertEqual(self.laptop.ran, [])

    def test_the_helper_put_back_finds_its_mark_however_fast_it_starts_and_the_mark_it_ends_stays_gone(self):
        self.handed_over()
        self.laptop.broken, found = {B}, []
        self.laptop.starts = [lambda: (found.append(self.mark()), os.remove(f'{self.place}/hand-over.json'))]
        self.look(6)
        self.assertEqual((self.laptop.running, len(found), self.mark()), (A, 1, None))
        self.assertEqual((found[0]['started'], found[0]['putBack']), (True, True))

    def test_on_a_full_disk_the_last_working_one_still_comes_back(self):
        self.handed_over()
        self.laptop.broken = {B}
        with full_disk(self.laptop):
            self.look(5)
        self.assertEqual((self.laptop.running, read(f'{self.place}/codename_kaiju.py'), read(self.unit)), (A, A, UNIT_A))
        self.assertEqual(read(f'{self.place}/last-working/codename_kaiju.py'), A)

    def test_one_that_cannot_be_put_back_yet_is_once_there_is_room(self):
        self.handed_over()
        self.laptop.broken = {B}
        with full_disk(self.laptop, links=False):
            self.look(10)
            self.assertEqual((self.laptop.running, self.laptop.ran), (B, []))  # it is not even stopped
        self.look()
        self.assertEqual((self.laptop.running, read(self.unit)), (A, UNIT_A))

    def test_a_look_cut_off_after_the_stop_is_mended_by_the_next(self):
        self.handed_over()
        self.laptop.broken = {B}
        with mock.patch.object(os, 'replace', side_effect=PowerCut) as replace, self.assertRaises(PowerCut):
            real = os.rename
            replace.side_effect = lambda old, new, **_: real(old, new) if '/run/' in new else self.cut()
            self.look(5)
        self.assertIsNone(self.laptop.running)
        self.look()
        self.assertEqual(self.laptop.running, B)
        self.look(4)
        self.assertEqual(self.laptop.running, A)

    def cut(self):
        raise PowerCut


class AHelperCodenameKaijuFetched(Rescue):
    def leave(self, program=B, number='0.1.2', key=None, names=None):
        put(f'{self.new_helper}/codename_kaiju.py', program)
        version = version_file(number, names or program)
        put(f'{self.new_helper}/codename-kaiju-version.json', version)
        put(f'{self.new_helper}/codename-kaiju-version.json.sig', (key or self.owner).sign(version))

    def refused(self, words):
        out = self.look()
        self.assertIn(words, out)
        self.assertFalse(os.path.lexists(self.new_helper))
        self.assertEqual((self.laptop.running, read(f'{self.place}/codename_kaiju.py'), self.laptop.ran), (A, A, []))

    def test_a_signed_one_replaces_a_dead_helper_and_becomes_the_last_working_one_after_its_first_round(self):
        self.laptop.broken = {A}
        self.look(5)
        self.leave()
        self.look()
        self.assertFalse(os.path.lexists(self.new_helper))
        self.assertEqual((self.laptop.running, self.mark()['why']), (B, 'repair'))
        self.assertEqual(read(f'{self.place}/last-working/codename_kaiju.py'), A)
        self.look()
        self.assertIsNone(self.mark())
        self.assertEqual(read(f'{self.place}/last-working/codename_kaiju.py'), B)

    def test_its_mark_is_there_before_new_helper_is_emptied(self):
        """The helper takes "update again" once new-helper is gone and no repair's mark is there: with neither, it would
        take the request and be stopped a moment later, the request lost."""
        self.leave()
        empty, seen = rescue.empty, []
        with mock.patch.object(rescue, 'empty', lambda config: (seen.append(self.mark()['why']), empty(config))):
            self.look()
        self.assertEqual((seen, self.laptop.running), (['repair'], B))

    def test_the_working_helper_it_replaces_stays_the_last_working_one(self):
        put(f'{self.place}/last-working/codename_kaiju.py', b'# an older one')
        self.look()
        self.leave()
        self.look(2)
        self.assertEqual((self.laptop.running, self.mark()), (B, None))
        self.assertEqual(read(f'{self.place}/last-working/codename_kaiju.py'), A)

    def test_a_broken_helper_not_yet_counted_as_dead_never_becomes_the_last_working_one(self):
        """No sign of life yet is no proof of one: after the computer's start, and after a helper that was alive stopped."""
        def laptop_starts():
            shutil.rmtree(self.laptop.system_path('/run'), ignore_errors=True)
            self.laptop.clock = 0.0
            self.look(2)

        def a_new_mark_was_there():
            self.look()
            self.laptop.broken = {BROKEN}
            put(f'{self.place}/hand-over.json', b'{"why": "repair", "wasAlive": true}')
            self.look(3)  # its going starts the count for "dead" again
        for before in (laptop_starts, a_new_mark_was_there):
            with self.subTest(before.__name__):
                put(f'{self.place}/last-working/codename_kaiju.py', A)
                self.laptop.broken = {BROKEN} if before is laptop_starts else set()
                self.runs(BROKEN, UNIT_B)
                before()
                self.assertEqual(self.laptop.running, BROKEN)
                self.leave()
                self.look()
                self.assertEqual((self.laptop.running, read(f'{self.place}/last-working/codename_kaiju.py')), (B, A))
                self.look()
                self.assertEqual((self.mark(), read(f'{self.place}/last-working/codename_kaiju.py')), (None, B))

    def test_on_a_full_disk_a_working_helper_runs_on_and_no_request_waits_for_the_fetched_one(self):
        self.look()
        self.leave()
        with full_disk(self.laptop):
            out = self.look()
        self.assertIn('No space left', out)
        self.assertEqual((self.laptop.running, self.laptop.ran, self.mark()), (A, [], None))
        self.assertFalse(os.path.lexists(self.new_helper))

    def test_on_a_full_disk_the_one_for_a_dead_helper_is_kept_until_there_is_room(self):
        """Codename: Kaiju fetches no other for a day."""
        self.laptop.broken = {A}
        self.look(5)
        self.leave()
        with full_disk(self.laptop):
            self.look(10)
        tempfile.tempdir = os.path.join(self.home, 'full')  # /tmp is full too: no signature can be checked
        self.addCleanup(setattr, tempfile, 'tempdir', None)
        self.look(2)
        tempfile.tempdir = None
        self.assertEqual(self.laptop.ran, [])
        self.look()
        self.assertEqual((self.laptop.running, self.mark()['why'], os.path.lexists(self.new_helper)), (B, 'repair', False))

    def test_wherever_the_power_goes_the_fetched_one_is_not_lost_and_ends_up_running(self):
        for alive in (True, False):
            for count in range(1, 40):
                with self.subTest(alive=alive, step=count):
                    self.setUp()
                    self.laptop.broken = set() if alive else {A}
                    self.look(1 if alive else 5)
                    self.leave()
                    if not self.cut_at(count):
                        break
                    self.laptop_starts()
                    self.look(10)
                    self.assertEqual((self.laptop.running, self.mark(), os.path.lexists(self.new_helper)), (B, None, False))
                    self.assertIn(read(f'{self.place}/last-working/codename_kaiju.py'), (A, B) if alive else (B,))
            self.assertGreater(count, 5)

    def cut_at(self, count):
        """One look, with the power cut before its `count`th change on the disk; False when it has fewer."""
        left = [count]

        def counted(real):
            def change(*args, **more):
                left[0] -= 1
                if not left[0]:
                    raise PowerCut
                return real(*args, **more)
            return change
        with mock.patch.object(os, 'replace', counted(os.replace)), mock.patch.object(os, 'remove', counted(os.remove)), \
                mock.patch.object(rescue, 'empty', counted(rescue.empty)), mock.patch.object(self.laptop, 'run', counted(self.laptop.run)):
            try:
                self.look()
            except PowerCut:
                return True
        return False

    def test_when_the_helper_put_back_is_dead_too_the_fetched_one_is_taken_and_finds_what_to_end(self):
        for begun in (False, True):
            with self.subTest(begun=begun):
                self.setUp()
                self.laptop.broken = {A, BROKEN}
                self.runs(BROKEN, UNIT_B)
                put(f'{self.place}/hand-over.json', b'{"to": "0.1.2", "why": "update", "started": false, "again": true}')
                if begun:
                    put(f'{self.place}/begun.json', b'{"to": "0.1.2"}')
                self.look(5)
                self.assertEqual(self.laptop.running, A)
                self.leave()  # while the one put back still has its 3 minutes
                self.look(2)
                self.assertEqual((self.laptop.running, os.path.lexists(self.new_helper)), (A, True))
                self.look(3)
                self.assertEqual((self.laptop.running, os.path.lexists(self.new_helper)), (B, False))
                self.assertEqual(self.mark(), {'to': '0.1.2', 'why': 'update', 'started': True, 'again': True, 'putBack': True})
                self.assertEqual(self.mark('begun.json'), {'to': '0.1.2'} if begun else None)
                # the one to come back to is not the dead one: ending the update puts that in
                self.assertEqual(read(f'{self.place}/last-working/codename_kaiju.py'), B)

    def test_the_one_taken_then_gets_its_own_3_minutes(self):
        self.laptop.broken = {A, B}
        put(f'{self.place}/hand-over.json', b'{"to": "0.1.2", "why": "update", "started": true, "putBack": true}')
        self.look(5)
        self.leave()
        self.look()
        self.laptop.ran.clear()
        self.leave(program=BROKEN)
        self.look(2)
        self.assertEqual((self.laptop.running, self.laptop.ran), (B, []))
        self.look(2)
        self.assertEqual(self.laptop.running, BROKEN)

    def test_on_a_full_disk_the_mark_of_a_repair_that_worked_goes_too(self):
        """A mark that stayed would hold up every request."""
        for links, last in ((True, B), (False, A)):
            with self.subTest(links=links):
                self.setUp()
                self.laptop.broken = {A}
                self.look(5)
                self.leave()
                self.look()
                with full_disk(self.laptop, links):
                    self.look()
                self.assertEqual((self.laptop.running, self.mark()), (B, None))
                self.assertEqual(read(f'{self.place}/last-working/codename_kaiju.py'), last)

    def test_a_going_back_whose_helper_died_takes_the_fetched_one(self):
        """Going back by hand leaves begun.json alone."""
        put(f'{self.place}/begun.json', b'{}')
        self.laptop.broken = {A}
        self.look(5)
        self.leave()
        self.look(2)
        self.assertEqual((self.laptop.running, self.mark(), self.mark('begun.json')), (B, None, {}))

    def test_one_that_does_not_work_goes_and_the_last_working_one_comes_back(self):
        self.look()
        self.leave()
        self.laptop.broken = {B}
        self.look(5)
        self.assertEqual((self.laptop.running, self.mark(), read(self.unit)), (A, None, UNIT_A))

    def test_a_dead_helpers_lost_service_file_comes_back_with_it(self):
        self.laptop.broken = {A}
        self.look(5)
        os.remove(self.unit)
        self.leave()
        self.look()
        self.assertEqual((self.laptop.running, read(self.unit)), (B, UNIT_A))

    def test_one_not_signed_is_refused(self):
        self.leave(key=self.stranger)
        self.refused('not signed')

    def test_one_that_is_not_the_program_the_version_file_names_is_refused(self):
        self.leave(names=A)
        self.refused('fingerprint')

    def test_an_older_one_is_refused_and_the_running_versions_own_is_taken(self):
        for older in ('0.1.0', '0.0.9'):
            self.leave(number=older)
            self.refused('older')
        self.leave(number='0.1.1')
        self.look()
        self.assertEqual(self.laptop.running, B)

    def test_a_test_versions_is_refused_on_a_version_install_and_taken_on_a_test_version_install(self):
        self.leave(number='0.1.2-test.1')
        self.refused('Test Version')
        put(f'{self.place}/now/codename-kaiju-version.json', version_file('0.1.2-test.2', A))
        self.leave(number='0.1.2-test.1')
        self.refused('older')
        self.leave(number='0.1.2')
        self.look()
        self.assertEqual(self.laptop.running, B)

    def test_while_an_update_is_under_way_none_is_taken(self):
        for mark in ('hand-over.json', 'begun.json'):
            put(f'{self.place}/{mark}', b'{"why": "update"}')
            self.leave()
            self.refused('update is under way')
            os.remove(f'{self.place}/{mark}')

    def test_a_power_cut_while_now_was_replaced_hides_no_number(self):
        """The helper mends it as it starts; a dead one does not."""
        os.rename(f'{self.place}/now', f'{self.place}/.now.old')
        put(f'{self.place}/.now.new/codename-kaiju-version.json', version_file('0.1.2', B))
        self.leave(number='0.1.1')
        self.refused('older than 0.1.2')
        self.leave()
        self.look()
        self.assertEqual(self.laptop.running, B)

    def test_without_the_running_versions_file_none_is_taken(self):
        os.remove(f'{self.place}/now/codename-kaiju-version.json')
        self.leave()
        self.refused('which Version runs')

    def test_links_pipes_and_files_too_big_are_refused_and_what_a_link_points_at_is_never_touched(self):
        outside = os.path.join(self.home, 'outside')
        put(f'{outside}/codename_kaiju.py', B)
        program = f'{self.new_helper}/codename_kaiju.py'

        def big():
            with open(program, 'wb') as f:
                f.truncate(100 << 20)
        for plant in (lambda: os.symlink(f'{outside}/codename_kaiju.py', program), lambda: os.mkfifo(program), big,
                      lambda: os.mkdir(program), lambda: None):
            self.leave()
            os.remove(program)
            plant()
            self.refused('could not be read')
        self.leave()
        shutil.copytree(self.new_helper, outside, dirs_exist_ok=True)
        shutil.rmtree(self.new_helper)
        os.symlink(outside, self.new_helper)
        self.refused('could not be read')
        self.assertEqual(len(os.listdir(outside)), 3)

    def test_a_settings_folder_that_is_a_link_is_not_looked_through(self):
        self.leave()
        os.rename(f'{self.folder}/config', f'{self.home}/elsewhere')
        os.symlink(f'{self.home}/elsewhere', f'{self.folder}/config')
        self.look()
        self.assertEqual((self.laptop.running, len(os.listdir(f'{self.home}/elsewhere/new-helper'))), (A, 3))


if __name__ == '__main__':
    unittest.main()
