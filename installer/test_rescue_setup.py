"""Tests for setting up the rescue program beside the helper, its removal, its replacement by an update, and the repair
line, on test_install.py's stand-in computer, with throwaway keys.
    python3 -I -m unittest discover -s installer -p 'test_rescue_setup.py'
"""
import configparser
import contextlib
import io
import json
import os
import subprocess
from unittest import mock

import codename_kaiju
import rescue
from test_install import RELEASE, TAG, GID, UID, DockerWorld, Enough, release_files, tree, version_compose
from test_rescue import PowerCut, full_disk
from test_signature import ThrowawayKey, rescue_program

PLACE = 'usr/local/lib/codename-kaiju'
UNITS = 'etc/systemd/system'


class SetUp(DockerWorld):
    def at(self, path):
        return os.path.join(self.laptop.root, path)

    def read(self, path):
        with open(self.at(path), 'rb') as f:
            return f.read()

    def put(self, path, data):
        os.makedirs(os.path.dirname(self.at(path)), exist_ok=True)
        with open(self.at(path), 'wb') as f:
            f.write(data)

    def unit(self, name):
        unit = configparser.ConfigParser(interpolation=None)
        unit.optionxform = str
        unit.read_string(self.read(f'{UNITS}/{name}').decode())
        return unit

    def run_program(self, *argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = codename_kaiju.main(list(argv), self.laptop)
        return code, out.getvalue()

    def services(self):
        return [a[1:] for a in self.laptop.ran if a[0] == 'systemctl' and 'is-enabled' not in a]


    @contextlib.contextmanager
    def forced_onto_the_disk(self):
        """Every file of the helper's own folder, and the services, was forced onto the disk in here as it is now."""
        fsync, done = os.fsync, set()

        def seen(fd):
            st = os.fstat(fd)
            done.add((st.st_ino, st.st_mtime_ns))
            fsync(fd)
        with mock.patch.object(os, 'fsync', seen):
            yield
        for top in (PLACE, UNITS):
            for folder, _, names in os.walk(self.at(top)):
                for name in names:
                    st = os.stat(os.path.join(folder, name))
                    self.assertIn((st.st_ino, st.st_mtime_ns), done, name)


class TheInstall(SetUp):
    def test_a_power_cut_after_it_leaves_no_file_of_the_helpers_empty(self):
        with self.forced_onto_the_disk():
            self.installed()

    def test_the_rescue_program_is_the_checked_one_and_a_timer_starts_it_every_minute(self):
        self.installed()
        self.assertEqual(self.read(f'{PLACE}/rescue.py'), self.read(f'{PLACE}/now/rescue.py'))
        self.assertEqual(self.laptop.owners[f'/{PLACE}/rescue.py'], (0, 0))
        service = self.unit('codename-kaiju-rescue.service')['Service']
        self.assertEqual(service['ExecStart'], f'/usr/bin/python3 -I /{PLACE}/rescue.py look "{self.folder}"')
        self.assertEqual(service['Type'], 'oneshot')
        self.assertLess(int(service['TimeoutStartSec']), 600)  # a oneshot has no limit of its own
        self.assertEqual(self.unit('codename-kaiju-rescue.timer')['Timer']['OnCalendar'], 'minutely')
        self.assertIn(['enable', 'codename-kaiju-rescue.timer'], self.services())
        self.assertEqual(self.services()[-1], ['restart', 'codename-kaiju-rescue.timer'])

    def test_the_installed_helper_is_the_last_working_one_and_codename_kaiju_finds_its_sign_of_life(self):
        self.installed()
        self.assertEqual(self.read(f'{PLACE}/last-working/codename_kaiju.py'), self.read(f'{PLACE}/codename_kaiju.py'))
        self.assertEqual(self.read(f'{PLACE}/last-working/codename-kaiju-helper.service'), self.read(f'{UNITS}/codename-kaiju-helper.service'))
        self.assertIn('config/helper-alive', self.laptop.at_start)
        self.assertEqual(self.laptop.owners['codename-kaiju/config/helper-alive'], (UID, GID))

    def test_it_starts_afresh_what_an_earlier_install_left_is_gone_before_the_helper_starts(self):
        for left in ('begun.json', 'hand-over.json', 'before/codename_kaiju.py', 'last-working/of-old'):
            self.put(f'{PLACE}/{left}', b'{}')
        real, seen = self.laptop.run, []

        def run(argv, cwd=None, **more):
            if argv[:2] == ['systemctl', 'restart']:
                seen.append(sorted(os.listdir(self.at(PLACE))))
                self.assertEqual(sorted(os.listdir(self.at(f'{PLACE}/last-working'))), ['codename-kaiju-helper.service', 'codename_kaiju.py'])
            return real(argv, cwd, **more)
        with mock.patch.object(self.laptop, 'run', run):
            self.installed()
        self.assertEqual(seen[0], ['codename_kaiju.py', 'last-working', 'now'])
        # an earlier helper still running must not act on the marks while they go
        self.assertLess(self.services().index(['stop', 'codename-kaiju-helper.service']), self.services().index(['daemon-reload']))

    def test_the_removal_line_takes_off_the_timer_first_then_both_programs(self):
        self.installed()
        self.put('run/codename-kaiju/alive', b'')
        self.laptop.ran.clear()
        self.assertEqual(self.remove()[0], 0)
        self.assertEqual((os.listdir(self.at(UNITS)), os.path.exists(self.at(PLACE)), os.path.exists(self.at('run/codename-kaiju'))),
                         ([], False, False))
        services = self.services()
        self.assertLess(services.index(['disable', '--now', 'codename-kaiju-rescue.timer']),
                        services.index(['disable', '--now', 'codename-kaiju-helper.service']))
        self.assertIn(['stop', 'codename-kaiju-rescue.service'], services)


class TheRepairLine(SetUp):
    """The Versions here are signed by a throwaway key, which the rescue program the install put in holds."""

    @classmethod
    def setUpClass(cls):
        cls.key, cls.stranger = ThrowawayKey(), ThrowawayKey()
        cls.rescue = rescue_program(cls.key.public).encode()

    def setUp(self):
        super().setUp()
        self.laptop.downloads = self.release(TAG)

    def release(self, tag, **more):
        return release_files(tag, version_compose(), **{'rescue': self.rescue, 'key': self.key, **more})

    def refused_before_any_other_download(self, tag, words):
        """The repair line refuses, having downloaded only the Version file and its signature and changed nothing."""
        before = tree(self.laptop.root), tree(self.home)
        self.laptop.ran.clear()
        self.laptop.asked.clear()
        code, out = self.run_program('repair', tag)
        self.assertEqual(code, 1, out)
        for said in (words, 'Nothing was changed'):
            self.assertIn(said, out)
        self.assertNotIn('Traceback', out)
        release = RELEASE.replace(TAG, tag)
        self.assertEqual(self.laptop.asked, [release + 'codename-kaiju-version.json', release + 'codename-kaiju-version.json.sig'])
        self.assertEqual([a for a in self.laptop.ran if a[0] != '/usr/bin/python3'], [], 'something but the check ran')
        self.assertEqual((tree(self.laptop.root), tree(self.home)), before)
        return out

    def test_a_version_the_keys_on_the_computer_did_not_sign_is_refused_before_its_programs_are_downloaded(self):
        self.installed()
        stranger = rescue_program(self.stranger.public).encode()
        for why, release in (
                ('no signature', self.release(TAG, key=None)),
                ('a cut signature', self.release(TAG, key=None, signature=b'x' * 10)),
                ("a stranger's signature", self.release(TAG, key=self.stranger)),
                # the Release's own rescue program holds the stranger's key: only the one on the computer counts
                ('a rescue program of its own', self.release(TAG, key=self.stranger, rescue=stranger))):
            with self.subTest(why):
                self.laptop.downloads = release
                self.refused_before_any_other_download(TAG, 'not found to be signed by the owner')

    def test_without_a_rescue_program_on_the_computer_to_check_it_nothing_is_taken(self):
        self.installed()
        for broken in ('rescue.py', 'now/rescue.py'):
            self.put(f'{PLACE}/{broken}', b'broken')
        out = self.refused_before_any_other_download(TAG, 'not found to be signed by the owner')
        self.assertIn('removal line', out)

    def test_a_signed_version_goes_in_though_the_rescue_program_beside_the_helper_is_broken(self):
        self.installed()
        self.put(f'{PLACE}/rescue.py', b'broken')
        code, out = self.run_program('repair', TAG)
        self.assertEqual(code, 0, out)
        self.assertEqual(self.read(f'{PLACE}/rescue.py'), self.rescue)

    def test_by_a_newer_versions_line_the_files_of_the_one_that_runs_are_taken_only_signed(self):
        self.installed()
        os.remove(self.at(f'{PLACE}/now/codename-kaiju-version.json'))
        self.laptop.downloads = {**self.release(TAG, key=self.stranger), **self.release('v0.1.1')}
        code, out = self.run_program('repair', 'v0.1.1')
        self.assertEqual(code, 0, out)
        self.assertIn('offers no newer Version', out)
        self.assertNotIn(RELEASE + 'codename_kaiju.py', self.laptop.asked)
        self.assertFalse(os.path.exists(self.at(f'{PLACE}/now/codename-kaiju-version.json')))

    def test_it_sets_up_both_programs_again_and_touches_no_setting_and_no_container(self):
        self.laptop.listening = {1337}  # so Codename: Kaiju is on 1338
        self.installed()
        settings = tree(self.folder)
        containers = [dict(c) for c in self.laptop.containers]
        for lost in ('codename_kaiju.py', 'rescue.py'):
            self.put(f'{PLACE}/{lost}', b'broken')
        os.remove(self.at(f'{UNITS}/codename-kaiju-helper.service'))
        self.laptop.ran.clear()
        code, out = self.run_program('repair', TAG)
        self.assertEqual(code, 0, out)
        self.assertEqual(self.read(f'{PLACE}/codename_kaiju.py'), self.read(f'{PLACE}/now/codename_kaiju.py'))
        self.assertEqual(self.read(f'{PLACE}/rescue.py'), self.read(f'{PLACE}/now/rescue.py'))
        self.assertTrue(self.unit('codename-kaiju-helper.service')['Service']['ExecStart'].endswith(f'run "{self.folder}" 1338'))
        self.assertEqual((tree(self.folder), self.laptop.containers), (settings, containers))
        self.assertFalse([a for a in self.laptop.ran if a[0] != 'systemctl' and a[3:4] != ['check']])  # the signature's check, else only services
        self.assertIn(['restart', 'codename-kaiju-helper.service'], self.services())
        self.assertIn('settings were not touched', out)

    def test_the_newest_versions_program_leaves_the_files_of_the_version_that_runs_and_an_updates_marks(self):
        self.installed()
        for kept in ('now/codename-kaiju-version.json', 'before/codename_kaiju.py', 'begun.json'):  # an older Version runs
            self.put(f'{PLACE}/{kept}', b'{"version": "0.0.9"}')
        self.put(f'{PLACE}/hand-over.json', b'{"to": "0.1.0", "why": "update", "started": false}')
        self.assertEqual(self.run_program('repair', TAG)[0], 0)
        for kept in ('now/codename-kaiju-version.json', 'before/codename_kaiju.py', 'begun.json'):
            self.assertEqual(self.read(f'{PLACE}/{kept}'), b'{"version": "0.0.9"}')
        # as after the rescue program's put-back: the helper ends the update rather than carrying it on
        mark = json.loads(self.read(f'{PLACE}/hand-over.json'))
        self.assertEqual(mark, {'to': '0.1.0', 'why': 'update', 'started': True, 'putBack': True})

    def test_a_repairs_mark_goes_as_nothing_is_left_to_end(self):
        self.installed()
        self.put(f'{PLACE}/hand-over.json', b'{"to": "0.1.0", "why": "repair"}')
        self.assertEqual(self.run_program('repair', TAG)[0], 0)
        self.assertFalse(os.path.exists(self.at(f'{PLACE}/hand-over.json')))

    def test_a_lost_now_is_filled_again_when_the_lines_version_is_the_one_that_runs(self):
        self.installed()
        os.remove(self.at(f'{PLACE}/now/codename-kaiju-version.json'))
        self.assertEqual(self.run_program('repair', TAG)[0], 0)
        self.assertEqual(json.loads(self.read(f'{PLACE}/now/codename-kaiju-version.json'))['version'], TAG[1:])

    def test_a_now_that_cannot_be_read_is_filled_again_and_everything_is_forced_onto_the_disk(self):
        self.installed()
        self.put(f'{PLACE}/now/codename-kaiju-version.json', b'')  # as a power cut can leave a file
        with self.forced_onto_the_disk():
            self.assertEqual(self.run_program('repair', TAG)[0], 0)
        self.assertEqual(json.loads(self.read(f'{PLACE}/now/codename-kaiju-version.json'))['version'], TAG[1:])

    def test_by_a_newer_versions_line_now_is_filled_again_with_the_files_of_the_one_that_runs(self):
        for there in (True, False):  # whether that one's Release still has them all
            with self.subTest(there=there):
                self.setUp()
                self.installed()
                whole = tree(self.at(f'{PLACE}/now'))
                os.remove(self.at(f'{PLACE}/now/codename-kaiju-version.json'))
                self.laptop.downloads.update(self.release('v0.1.1'))
                if not there:
                    del self.laptop.downloads[RELEASE + 'rescue.py']
                self.put(f'{PLACE}/codename_kaiju.py', b'broken')
                code, out = self.run_program('repair', 'v0.1.1')
                self.assertEqual((code, self.read(f'{PLACE}/codename_kaiju.py') != b'broken'), (0, True), out)
                self.assertEqual((tree(self.at(f'{PLACE}/now')) == whole, 'offers no newer Version' in out), (there, not there), out)

    def test_in_the_middle_of_an_update_now_is_not_filled_by_what_the_compose_file_says(self):
        self.installed()
        os.remove(self.at(f'{PLACE}/now/codename-kaiju-version.json'))
        self.put(f'{PLACE}/begun.json', b'{}')
        code, out = self.run_program('repair', TAG)
        self.assertEqual((code, os.path.exists(self.at(f'{PLACE}/now/codename-kaiju-version.json'))), (0, False), out)

    def test_wherever_the_power_goes_while_now_is_filled_again_the_helper_finds_a_whole_one(self):
        for count in range(1, 5):
            with self.subTest(rename=count):
                self.setUp()
                self.installed()
                whole = tree(self.at(f'{PLACE}/now'))
                self.put(f'{PLACE}/now/codename-kaiju-version.json', b'')
                rename, left = os.rename, [count]

                def cut(*args, **more):
                    left[0] -= 1
                    if not left[0]:
                        raise PowerCut
                    rename(*args, **more)
                with mock.patch.object(os, 'rename', cut):
                    try:
                        self.run_program('repair', TAG)
                    except PowerCut:
                        pass
                    else:
                        break
                self.laptop.rounds, self.laptop.clock = [], 3600.0  # on a whole minute, as the stand-in's rounds end
                with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()), \
                        self.assertRaises(Enough):
                    codename_kaiju.main(['run', self.folder, '1337'], self.laptop)
                if count == 1:  # nothing was changed yet
                    self.assertEqual(tree(self.at(f'{PLACE}/now')).keys(), whole.keys())
                else:
                    self.assertEqual(tree(self.at(f'{PLACE}/now')), whole)
        self.assertEqual(count, 3)

    def test_a_version_older_than_the_one_that_runs_is_refused(self):
        self.installed()
        for now in (b'{"version": "0.1.1"}', b'{"version": "0.1.1-test.1"}', None):
            if now:
                self.put(f'{PLACE}/now/codename-kaiju-version.json', now)
            else:  # lost: the compose file says it too
                os.remove(self.at(f'{PLACE}/now/codename-kaiju-version.json'))
                with open(os.path.join(self.folder, 'docker-compose.yml'), 'r+b') as f:
                    text = f.read().replace(b'Codename: Kaiju 0.1.0', b'Codename: Kaiju 0.1.1')
                    f.seek(0)
                    f.write(text)
            before = tree(self.laptop.root), tree(self.home)
            self.laptop.ran.clear()
            code, out = self.run_program('repair', TAG)
            self.assertEqual((code, self.laptop.ran, (tree(self.laptop.root), tree(self.home))), (1, [], before), out)
            self.assertIn('older than Codename: Kaiju 0.1.1', out)

    def test_on_a_full_disk_it_says_so_and_starts_what_it_had_stopped(self):
        self.installed()
        self.put(f'{PLACE}/codename_kaiju.py', b'broken')
        before = tree(self.laptop.root)
        self.laptop.ran.clear()
        with full_disk(self.laptop):
            code, out = self.run_program('repair', TAG)
        self.assertEqual(code, 1)
        for words in ('No space left', 'settings were not touched', 'copy the line again'):
            self.assertIn(words, out)
        after = {k: v for k, v in tree(self.laptop.root).items() if not k.endswith('.new')}
        self.assertEqual(after, {k: v for k, v in before.items() if not k.startswith('run')})
        self.assertEqual(self.services()[-2:], [['start', 'codename-kaiju-helper.service'], ['start', 'codename-kaiju-rescue.timer']])

    def test_stopped_by_hand_it_starts_what_it_had_stopped(self):
        self.installed()
        self.laptop.ran.clear()
        with mock.patch.object(codename_kaiju, 'write_as_root', side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            self.run_program('repair', TAG)
        self.assertEqual(self.services()[-2:], [['start', 'codename-kaiju-helper.service'], ['start', 'codename-kaiju-rescue.timer']])

    def test_without_an_installed_codename_kaiju_or_a_download_it_changes_nothing(self):
        code, out = self.run_program('repair', TAG)
        self.assertEqual((code, os.listdir(self.home), os.listdir(self.laptop.root)), (1, [], []))
        self.assertIn('no Codename: Kaiju', out)
        self.installed()
        before = tree(self.laptop.root), tree(self.home)
        self.laptop.downloads.clear()
        self.assertEqual(self.run_program('repair', TAG)[0], 1)
        self.assertEqual((tree(self.laptop.root), tree(self.home)), before)

    def test_without_sudo_and_with_a_tag_of_another_form_it_is_refused(self):
        self.assertEqual(self.run_program('repair', '../v0.1.0')[0], 2)
        self.laptop.euid_ = 1000
        self.assertEqual(self.run_program('repair', TAG)[0], 1)


class AnUpdateBringsItsRescueProgram(SetUp):
    """What an update calls once the new Version passed its check."""

    def update(self, program, key):
        version = b'{"version": "0.1.2"}'
        out = io.StringIO()

        def run(argv, cwd=None):  # the program is run for real; the service manager is the stand-in
            if argv[0] == 'systemctl':
                return 0, '', ''
            r = subprocess.run(argv, capture_output=True, text=True, timeout=60)
            return r.returncode, r.stdout, r.stderr
        with mock.patch.object(self.laptop, 'run', run), contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            return codename_kaiju.update_rescue(self.laptop, self.folder, program, version, key.sign(version))

    def test_one_that_runs_and_finds_its_own_versions_signature_right_goes_in_and_any_other_does_not(self):
        self.installed()
        key, old = ThrowawayKey(), self.read(f'{PLACE}/rescue.py')
        new = rescue_program(key.public).encode()
        for bad in (b'this is no program', b'import sys; sys.exit(1)', rescue_program().encode()):
            self.assertIs(self.update(bad, key), False)
            self.assertEqual(self.read(f'{PLACE}/rescue.py'), old)
        self.assertIs(self.update(new, key), True)
        self.assertEqual(self.read(f'{PLACE}/rescue.py'), new)


class BothPrograms(SetUp):
    def test_a_broken_installed_helper_is_replaced_by_the_one_codename_kaiju_fetched_which_then_works(self):
        """The real rescue program and the real helper's loop, on one computer after a real install."""
        self.installed()
        self.laptop.clock = 3600.0  # on a whole minute, as the stand-in's rounds end
        key = ThrowawayKey()
        self.put(f'{PLACE}/codename_kaiju.py', b'broken')
        new = os.path.join(self.folder, 'config', 'new-helper')
        version = self.read(f'{PLACE}/now/codename-kaiju-version.json')
        for name, data in (('codename_kaiju.py', self.read(f'{PLACE}/now/codename_kaiju.py')), ('codename-kaiju-version.json', version),
                           ('codename-kaiju-version.json.sig', key.sign(version))):
            self.put(os.path.join(new, name), data)

        def look():
            with mock.patch.object(rescue.signed, '__defaults__', ((key.public,),)), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(rescue.main(['look', self.folder], self.laptop), 0)
        look()
        self.assertEqual(self.read(f'{PLACE}/codename_kaiju.py'), self.read(f'{PLACE}/now/codename_kaiju.py'))
        self.assertTrue(os.path.exists(self.at(f'{PLACE}/hand-over.json')))
        self.laptop.rounds = []
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(Enough):
            codename_kaiju.main(['run', self.folder, '1337'], self.laptop)
        look()
        self.assertFalse(os.path.exists(self.at(f'{PLACE}/hand-over.json')))
