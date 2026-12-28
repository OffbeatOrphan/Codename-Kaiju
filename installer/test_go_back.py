"""Tests for going back by hand, the helper's side, on test_update.py's stand-in
computer: Codename: Kaiju's "go back", left after a real update there from A to B, with the helpers and the rescue program running.
    python3 -I -m unittest discover -s installer -p 'test_go_back.py'
"""
import contextlib
import json
import os
import shutil
import unittest
from unittest import mock

import test_update
from test_hand_over import A, HELPERS, OTHER_UNIT, UNIT, Killed, helper
from test_install import stored
from test_rescue import full_disk
from test_update import COMPOSE, OF_0_9_4, SIGNATURE, VERSION_FILE, Update, compose_file, images

B = helper(OTHER_UNIT, then='# the helper of 0.1.2')
NO_ROOM = test_update.GoingBackWithTrouble.NO_ROOM
MINE = ('.env', 'config/config.json', 'altmount/altmount.db')  # the last never copied, put back or changed


class GoBack(Update):
    """A computer updated from 0.1.1 (A) to 0.1.2 (B), whose user then changed a setting."""

    AS_COPY = Update.COPY
    PROGRAM = B

    def setUp(self):
        super().setUp()
        self.PROGRAM = type(self).PROGRAM
        with open(os.path.join(self.laptop.root, HELPERS, 'now', SIGNATURE), 'wb') as f:  # A too is signed by the owner
            f.write(self.key.sign(self.at(f'now/{VERSION_FILE}')))
        self.a_now = self.inside('now')
        self.b(self.PROGRAM)
        self.click(4)
        self.assertEqual((self.told()['state'], self.laptop.runs()), ('updated', '0.1.2'), self.said)
        self.mine('config/config.json', 'changed in B')
        self.bs_unit = self.laptop.read(UNIT)
        self.bs_folder, self.bs_helpers = self.settings(), self.inside()
        self.laptop.images -= {stored(i) for i in images('0.1.0')}
        for seen in (self.laptop.steps, self.laptop.ran, self.laptop.ran_helpers):
            seen.clear()

    def instead(self, program):
        """B's helper is this one."""
        self.PROGRAM = program
        for place in ('', 'last-working/'):
            self.put(f'{HELPERS}/{place}codename_kaiju.py', program.decode())
        self.bs_helpers = self.inside()

    def inside(self, place=''):
        """Without what a power cut or a full disk left half written, which the next write there clears."""
        return {k: v for k, v in super().inside(place).items() if not k.split('/')[0].endswith('.new')}

    def settings(self):
        return {k: v for k, v in self.folder_now().items() if k in (*MINE, COMPOSE, VERSION_FILE, 'config/new-in-b')}

    def go_back(self, minutes=8):
        self.in_a_minute(lambda: self.ask('go back\n'))
        self.go(minutes)

    def facts(self):
        with open(os.path.join(self.folder, 'config/helper.json')) as f:
            return json.load(f)

    def copies(self):
        return sorted(os.listdir(os.path.join(self.folder, 'copies')))

    def is_back(self, helper_=A):
        """A runs with its own settings, and nothing of B or of the going back is left."""
        self.assertEqual({k: self.told()[k] for k in ('state', 'from', 'to', 'failed', 'again')}, {
            'state': 'went back', 'from': '0.1.2', 'to': '0.1.1', 'failed': '', 'again': False}, self.said)
        self.assertEqual(self.laptop.runs(), '0.1.1')
        self.assertEqual({k: v for k, v in self.folder_now().items() if k in (*MINE, COMPOSE)}, {
            '.env': self.bs_folder['.env'], 'config/config.json': '{"made": "up"}', COMPOSE: compose_file('0.1.1'),
            **({'altmount/altmount.db': 'made up'} if self.ALTMOUNT_FOLDER else {})})
        self.assertEqual(json.loads(self.folder_now()[VERSION_FILE])['version'], '0.1.1')
        self.assertEqual({n.split('/')[0] for n in self.inside()}, {'codename_kaiju.py', 'rescue.py', 'now', 'last-working'})
        self.assertEqual({k: self.at(f'now/{k}') for k in self.a_now}, self.a_now)
        unit = {A: self.unit, self.PROGRAM: self.bs_unit}[helper_]
        self.assertEqual((self.at('codename_kaiju.py') == helper_, self.laptop.read(UNIT)), (True, unit), self.said)
        self.assertEqual((self.at('last-working/codename_kaiju.py') == helper_, self.at('last-working/codename-kaiju-helper.service')), (True, unit))
        self.assertEqual(self.laptop.images, {stored(i) for i in images('0.1.1')} | {'photos:1'})
        self.assertEqual(self.containers(), [stored(images('0.1.1')[0])])
        self.assertNotIn('before', self.facts())


class AGoodGoingBack(GoBack):
    def test_a_runs_with_its_settings_its_helper_its_service_file_and_its_rescue_program(self):
        self.go_back()
        self.is_back()
        self.assertEqual(self.names(), ['stop', 'start 0.1.1'])
        self.assertEqual(self.at('rescue.py').decode(), self.rescue)
        self.assertEqual(self.ran(B=self.PROGRAM), ['B+', 'A'])

    def test_a_copy_that_0_9_4s_helper_made_with_an_altmount_folder_works_and_only_the_settings_come_from_it(self):
        self.mine(self.AS_COPY + 'altmount/altmount.db', 'of the copy')
        self.go_back()
        self.is_back()
        self.assertEqual(self.folder_now()[self.AS_COPY + 'altmount/altmount.db'], 'of the copy')  # the copy is left as it is

    def test_an_a_with_0_9_4s_helper_gets_it_and_updates_again(self):
        older = helper(then=test_update.AS_0_9_4)
        self.put(f'{HELPERS}/before/codename_kaiju.py', older.decode())
        self.go_back()
        self.assertEqual((self.told()['state'], self.laptop.runs(), self.at('codename_kaiju.py') == older), ('went back', '0.1.1', True), self.said)
        self.assertEqual(self.folder_now()['config/config.json'], '{"made": "up"}')
        self.click()
        self.assertEqual((self.told()['state'], self.laptop.runs(), self.facts()['before']), ('updated', '0.1.2', '0.1.1'), self.said)

    def test_an_altmount_folder_thrown_away_since_is_not_made_again(self):
        self.mine(self.AS_COPY + 'altmount/altmount.db', 'of the copy')
        shutil.rmtree(os.path.join(self.folder, 'altmount'))
        self.go_back()
        self.assertEqual((self.told()['state'], self.laptop.runs()), ('went back', '0.1.1'), self.said)
        self.assertNotIn('altmount/', self.folder_now())

    def test_as_result_and_facts_are_this_going_backs_before_a_starts(self):
        """The copy holds what Codename: Kaiju was told as it was made: an old "updating" to B would have it update again."""
        self.assertEqual(json.loads(self.folder_at('copies')[self.AS_COPY + 'config/update-result.json'])['state'], 'updating')
        self.go_back()
        start = dict(self.laptop.steps)['start 0.1.1']
        told, facts = (json.loads(start[f'config/{f}.json']) for f in ('update-result', 'helper'))
        self.assertEqual({k: told[k] for k in ('state', 'from', 'to', 'failed', 'again', 'clickedAt')}, {
            'state': 'going back', 'from': '0.1.2', 'to': '0.1.1', 'failed': '', 'again': False, 'clickedAt': self.told()['clickedAt']})
        self.assertNotIn('before', facts)
        self.assertEqual([n for n in start if n.startswith(('config/new-helper', 'config/update-request', 'config/startup-check'))], [])

    def test_a_look_now_the_copy_caught_does_not_come_back(self):
        for name in ('look-request', 'look-answer.json'):
            self.mine(self.AS_COPY + f'config/{name}', 'look now 0123456789abcdef\n')
        self.go_back()
        self.is_back()
        for folder in (dict(self.laptop.steps)['start 0.1.1'], self.folder_now()):
            self.assertEqual([n for n in folder if n.startswith('config/look-')], [])

    def test_as_old_start_up_check_does_not_count(self):
        self.mine(self.AS_COPY + 'config/startup-check.json', json.dumps({'version': '0.1.1', **OF_0_9_4}))
        self.laptop.a_says = []
        self.go_back(12)
        self.assertIn('Codename: Kaiju 0.1.1 did not say whether it works', self.told()['failed'])

    def test_bs_damaged_settings_do_not_stop_it_but_a_damaged_copy_does(self):
        self.mine('config/config.json', '{"cut')
        self.go_back()
        self.assertEqual((self.told()['state'], self.folder_now()['config/config.json']), ('went back', '{"made": "up"}'), self.told())
        self.setUp()
        self.mine(self.AS_COPY + 'config/config.json', '{"cut')
        self.go_back()
        self.assertEqual((self.told()['state'], self.laptop.runs()), ('nothing changed', '0.1.2'), self.told())
        self.assertIn(self.AS_COPY + "config/config.json, can't be read", self.told()['failed'])
        self.setUp()
        self.mine(self.AS_COPY + 'config/users.json', '{"cut')
        self.go_back()
        self.assertEqual((self.told()['state'], self.laptop.runs()), ('nothing changed', '0.1.2'), self.told())
        self.assertIn(self.AS_COPY + "config/users.json, can't be read", self.told()['failed'])
        self.assertEqual(self.names(), [])

    def test_bs_settings_are_copied_first_and_the_copy_gone_back_to_stays_among_3(self):
        for day in (1, 2, 3):
            self.mine(f'copies/2030-12-0{day}-120000-0.1.2/MADE-BY-AN-UPDATE.txt', '')  # of updates from B that failed
        self.go_back()
        self.is_back()
        new = [n for n in self.copies() if n.startswith('2027') and n.endswith('0.1.2')]
        self.assertEqual(self.copies(), [self.AS_COPY.split('/')[1], *new, '2030-12-02-120000-0.1.2', '2030-12-03-120000-0.1.2'])
        copied = {n: text for n, text in self.bs_folder.items() if not n.startswith('altmount')}
        self.assertEqual({n: self.folder_at('copies').get(f'copies/{new[0]}/{n}') for n in copied}, copied)
        self.assertEqual(self.folder_now()[self.AS_COPY + 'config/config.json'], '{"made": "up"}')

    def test_the_copy_this_update_made_is_the_one_also_when_its_user_keeps_it_for_good(self):
        for name in ('2026-01-01-120000-0.1.1', '2031-01-01-120000-0.1.1'):  # the clock was ahead
            for file in ('config/config.json', 'MADE-BY-AN-UPDATE.txt'):
                self.mine(f'copies/{name}/{file}', 'of an update to B that failed')
        os.remove(os.path.join(self.folder, self.AS_COPY, 'MADE-BY-AN-UPDATE.txt'))  # as that file says
        self.go_back()
        self.is_back()

    def test_images_that_are_gone_are_downloaded_while_b_still_runs(self):
        self.laptop.images.discard(stored(images('0.1.1')[0]))
        self.go_back()
        self.is_back()
        self.assertEqual(self.names(), ['pull', 'stop', 'start 0.1.1'])
        self.assertIn(['docker', 'pull', images('0.1.1')[0]], self.laptop.ran)

    def test_the_log_says_each_step(self):
        lines = len(self.log().splitlines())
        self.go_back()
        for line, words in zip(self.log().splitlines()[lines:], (
                'Going back from Codename: Kaiju 0.1.2 to 0.1.1', 'Stopping Codename: Kaiju', 'Copying the settings to copies/2027-01-15-',
                f'Putting the settings back from {self.AS_COPY[:-1]}', 'Starting Codename: Kaiju 0.1.1', 'Checking Codename: Kaiju 0.1.1',
                'Codename: Kaiju 0.1.1 works', 'Went back to Codename: Kaiju 0.1.1'), strict=True):
            self.assertIn(words, line)

    def test_update_now_to_b_works_again_and_so_does_going_back(self):
        self.go_back()
        with open(os.path.join(self.folder, 'config/newest-version.json')) as f:
            self.assertEqual(json.load(f)['version'], '0.1.2')
        self.click()
        self.assertEqual((self.told()['state'], self.laptop.runs(), self.facts()['before']), ('updated', '0.1.2', '0.1.1'), self.said)
        self.assertEqual(self.inside('before'), {
            **self.a_now, 'codename-kaiju-helper.service': self.unit, 'copy': self.at('before/copy')})
        self.assertIn(self.at('before/copy').decode(), self.copies())
        self.go_back()
        self.is_back()

    def folder_at(self, start):
        return {n: t for n, t in self.folder_now().items() if n.startswith(start)}


class NoAltMountFolder(GoBack):
    ALTMOUNT_FOLDER = False

    def test_a_is_offered_and_gone_back_to_and_no_altmount_folder_is_made(self):
        self.assertEqual(self.facts()['before'], '0.1.1')
        self.go_back()
        self.is_back()
        self.assertEqual([n for n in self.folder_now() if 'altmount' in n], [])

    def test_an_a_that_fails_ends_with_b(self):
        self.laptop.silent = ('0.1.1',)
        self.go_back(14)
        self.assertEqual((self.told()['state'], self.laptop.runs(), self.settings()), ('nothing changed', '0.1.2', self.bs_folder), self.said)
        self.assertEqual(self.facts()['before'], '0.1.1')


class TheReactorsCache(GoBack):
    """The Yamata Reactor's cache fills itself again: A starts with an empty one, whatever the copy holds."""

    def b(self, *a, **k):
        for name, text in (('reactor-cache/block', 'pieces of a video'), ('reactor-catalog/film', 'prepared in A')):
            self.mine(f'config/{name}', text)
        super().b(*a, **k)

    def setUp(self):
        super().setUp()
        self.mine('config/reactor-cache/block', 'pieces played in B')
        self.mine('config/reactor-catalog/film', 'prepared in B')

    def reactors(self, folder, top=''):
        """What is there of the Yamata Reactor's two folders."""
        return {n[len(top):]: text for n, text in folder.items() if n.startswith(f'{top}config/reactor-')}

    def of(self, version):
        """As they are in a copy of that Version, and when it is put back."""
        return {'config/reactor-cache/': None, 'config/reactor-catalog/': None, 'config/reactor-catalog/film': f'prepared in {version}'}

    def is_back_with_an_empty_cache(self):
        self.is_back()
        for folder in (dict(self.laptop.steps)['start 0.1.1'], self.folder_now()):
            self.assertEqual(self.reactors(folder), self.of('A'))

    def test_a_copy_without_it(self):
        self.assertEqual(self.reactors(self.folder_now(), self.AS_COPY), self.of('A'))
        self.go_back()
        self.is_back_with_an_empty_cache()
        bs, = (n for n in self.copies() if n.endswith('-0.1.2'))
        self.assertEqual(self.reactors(self.folder_now(), f'copies/{bs}/'), self.of('B'))

    def test_an_older_copy_that_holds_it_is_left_as_it_is(self):
        block = self.AS_COPY + 'config/reactor-cache/block'
        self.mine(block, 'pieces of a video')
        self.go_back()
        self.is_back_with_an_empty_cache()
        self.assertEqual(self.folder_now()[block], 'pieces of a video')

    def test_an_older_copy_that_holds_it_without_room_for_a_second_one(self):
        self.mine(self.AS_COPY + 'config/reactor-cache/block', 'pieces of a video')
        self.instead(helper(OTHER_UNIT, then=f'# 0.1.2\n{NO_ROOM}'))
        self.go_back()
        self.is_back()
        self.assertEqual(self.reactors(self.folder_now()), {**self.of('A'), 'config/reactor-cache/block': 'pieces of a video'})

    def test_a_link_in_its_place_in_the_copy_is_never_followed(self):
        elsewhere, planted = os.path.join(self.home, 'elsewhere'), os.path.join(self.folder, self.AS_COPY, 'config/reactor-cache')
        shutil.rmtree(planted)
        os.makedirs(elsewhere)
        with open(os.path.join(elsewhere, 'mine'), 'w') as f:
            f.write('mine')
        os.symlink(elsewhere, planted)
        self.go_back()
        self.is_back()
        self.assertEqual(os.readlink(os.path.join(self.folder, 'config/reactor-cache')), elsewhere)
        self.assertEqual((os.listdir(elsewhere), [p for p in self.laptop.owners if p.startswith('elsewhere')]), (['mine'], []))


class TheVersionBefore(GoBack):
    """`before` in the helper's file: Codename: Kaiju's button is there with it."""

    def test_it_is_told_as_soon_as_the_update_is_done(self):
        self.assertEqual(self.facts()['before'], '0.1.1')
        self.assertEqual(self.facts()['port'], 1400)

    def test_without_a_whole_copy_of_it_there_is_none_and_a_request_changes_nothing(self):
        for gone in ('config', ''):
            with self.subTest(gone=gone):
                self.setUp()
                for name in ('config/config.json', 'MADE-BY-AN-UPDATE.txt'):
                    self.mine(f'copies/2026-01-01-120000-0.1.1/{name}', 'of an update to B that failed')
                copy = os.path.join(self.folder, self.AS_COPY)
                os.rename(os.path.join(copy, gone), os.path.join(self.home, 'elsewhere'))
                self.go_back(3)
                self.assertNotIn('before', self.facts())
                self.assertEqual((self.told()['state'], self.told()['from'], self.told()['to']), ('nothing changed', '0.1.2', '0.1.1'))
                self.assertIn('no copy of the settings', self.told()['failed'])
                self.assertEqual((self.names(), self.inside()), ([], self.bs_helpers))

    def test_a_laptop_that_was_never_updated_has_none_and_the_request_is_thrown_away(self):
        shutil.rmtree(os.path.join(self.laptop.root, HELPERS, 'before'))
        told = self.told()
        self.go_back(3)
        self.assertNotIn('before', self.facts())
        self.assertEqual((self.told(), self.names(), os.path.exists(self.request)), (told, [], False))

    def test_an_old_request_is_thrown_away(self):
        self.in_a_minute(lambda: self.ask('go back\n', age=700))
        self.go(3)
        self.assertEqual((self.told()['state'], self.names()), ('updated', []))


class Failing(GoBack):
    """Whatever fails before A passed its check ends with B, its settings as they were and its helper; A can be gone back to
    once more, and nothing tries that by itself."""

    def still_b(self, *words, can_go_back=True):
        self.assertEqual({k: self.told()[k] for k in ('state', 'from', 'to', 'again')}, {
            'state': 'nothing changed', 'from': '0.1.2', 'to': '0.1.1', 'again': False}, self.said)
        self.assertEqual((self.laptop.runs(), self.containers()), ('0.1.2', [stored(images('0.1.2')[0])]))
        self.assertEqual(self.settings(), self.bs_folder)
        self.assertEqual((self.inside(), self.laptop.read(UNIT)), (self.bs_helpers, self.bs_unit), self.said)
        self.assertEqual({n for n in os.listdir(self.folder) if n.startswith('.') and not n.endswith('.new')}, {'.env'})
        self.assertLessEqual({stored(i) for i in images('0.1.2')}, self.laptop.images)
        self.assertEqual(self.facts().get('before'), '0.1.1' if can_go_back else None)
        for w in words:
            self.assertIn(w, self.told()['failed'], self.said)
            self.assertIn(w, self.log())

    def fails(self, *words, minutes=14, **laptop):
        for name, value in laptop.items():
            setattr(self.laptop, name, value)
        self.go_back(minutes)
        self.still_b(*words)


class GoingBackThatFails(Failing):
    def test_an_a_that_does_not_start_answer_or_work(self):
        for words, laptop in (
                ('Codename: Kaiju 0.1.1 did not start: unhealthy', {'up_fails_for': {'0.1.1': 'unhealthy'}}),
                ('Codename: Kaiju 0.1.1 did not answer.', {'silent': ('0.1.1',)}),
                ("Codename: Kaiju 0.1.1 can't stream:", {'a_says': [(5, {'provider': 'logged in'})]}),
                ('Codename: Kaiju 0.1.1 could not log in to the Usenet provider: 481',
                 {'a_says': [(5, {**OF_0_9_4, 'provider': 'failed', 'providerDetail': '481'})]})):
            with self.subTest(words):
                self.setUp()
                self.fails(words, 'Codename: Kaiju 0.1.2 works again.', **laptop)
                again = [] if 'did not start' in words else ['stop']  # an A that never ran needs no stopping
                self.assertEqual(self.names(), ['stop', 'start 0.1.1', *again, 'start 0.1.2'])
                self.assertLessEqual({stored(i) for i in images('0.1.1')}, self.laptop.images)

    def test_it_can_be_tried_again_by_hand(self):
        self.fails('did not answer', silent=('0.1.1',))
        self.laptop.silent = ()
        self.go_back()
        self.is_back()

    def test_an_image_that_is_gone_and_cannot_be_downloaded_leaves_b_running(self):
        self.laptop.images.discard(stored(images('0.1.1')[0]))
        self.laptop.registry.discard(stored(images('0.1.1')[0]))
        self.fails('Codename: Kaiju 0.1.1 could not be downloaded: Error response from daemon: manifest unknown')
        self.assertEqual(self.names(), ['pull'])

    def test_a_settings_folder_that_is_a_link(self):
        self.laptop.images.discard(stored(images('0.1.1')[0]))
        copies, untouched = self.copies(), self.link_during_the_download()
        self.go_back()
        self.assertEqual((self.names(), self.laptop.runs(), self.copies()), (['pull'], '0.1.2', copies), self.said)
        untouched()
        self.assertIn(f"{os.path.join(self.folder, 'config')} is a link", self.said)

    def test_a_codename_kaiju_that_cannot_be_stopped(self):
        self.fails('could not be stopped', stop_fails='cannot stop')

    def test_settings_that_cannot_be_copied(self):
        real = os.mkdir
        with mock.patch('os.mkdir', lambda name, *a, **k: full() if str(name).endswith('-0.1.2.part') else real(name, *a, **k)):
            self.fails('The settings could not be copied: [Errno 28] No space left')
        self.assertEqual(self.names(), ['stop', 'start 0.1.2'])

    def test_the_log_says_it(self):
        self.fails(silent=('0.1.1',))
        self.assertIn('Did not go back to Codename: Kaiju 0.1.1: Codename: Kaiju 0.1.1 did not answer. Codename: Kaiju 0.1.2 works again.',
                      self.log().splitlines()[-1])

    def test_a_hard_link_not_the_users_in_the_copy_stops_putting_settings_back_without_moving_the_copy(self):
        target = os.path.join(self.laptop.root, 'etc', 'shadow')
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, 'w') as f:
            f.write('root:secret:\n')
        os.link(target, os.path.join(self.folder, self.AS_COPY, 'config', 'planted.json'))
        target_ino = os.stat(target).st_ino
        other_uid = 0 if os.getuid() != 0 else 1234
        real_fstat = os.fstat

        def fstat(fd):
            st = real_fstat(fd)
            return os.stat_result((*st[:4], other_uid, *st[5:])) if st.st_ino == target_ino else st

        with mock.patch('os.fstat', fstat):
            self.fails('planted.json is also a file somewhere else on this computer')
        self.assertNotIn('config/planted.json', self.folder_now())
        self.assertTrue(os.path.isdir(os.path.join(self.folder, self.AS_COPY)))


class LittleRoom(Failing):
    def b(self, program=B, **more):
        super().b(helper(OTHER_UNIT, then=f'# 0.1.2\n{NO_ROOM}'), **more)

    def test_the_copy_itself_goes_back_and_a_runs(self):
        self.PROGRAM = self.at('codename_kaiju.py')
        self.go_back()
        self.is_back()
        self.assertNotIn(self.AS_COPY.split('/')[1], self.copies())

    def test_a_copy_with_an_altmount_folder_goes_back_too_and_leaves_the_one_there(self):
        self.PROGRAM = self.at('codename_kaiju.py')
        self.mine(self.AS_COPY + 'altmount/altmount.db', 'of the copy')
        self.go_back()
        self.is_back()

    def test_an_a_that_fails_then_still_ends_with_b_and_its_settings(self):
        """Both copies are used up, so A cannot be gone back to any more, and Codename: Kaiju shows no button."""
        self.laptop.silent = ('0.1.1',)
        self.go_back(14)
        self.still_b('did not answer', can_go_back=False)
        self.assertEqual(self.copies(), [])

    def test_a_power_cut_between_its_two_renames_or_after_them(self):
        for cut, can_go_back in ((1, True), (2, False)):  # the copy not used yet, and used
            with self.subTest(cut=cut):
                self.setUp()
                renames = [0]

                def rename(source, *a, _real=os.rename, **k):
                    _real(source, *a, **k)
                    renames[0] += source == 'config'
                    if renames[0] == cut and source == 'config':
                        raise Killed
                with mock.patch('os.rename', rename):
                    self.go_back(14)
                self.still_b('Going back was cut off.', can_go_back=can_go_back)


class FullDisk(Failing):
    def test_without_room_for_the_result_a_is_not_started(self):
        """By the click its old settings hold, its Codename: Kaiju could update to B again."""
        self.b(self.PROGRAM)
        self.put(f'{HELPERS}/codename_kaiju.py', helper(OTHER_UNIT, then='''
def put(self, name, _real=Update.put_settings_back):
    _real(self, name)
    self.laptop.full = name.endswith('-0.1.1')
Update.put_settings_back = put
def swap_in(laptop, folder, name, *a, _real=swap_in, **k):
    if name == RESULT_FILE and getattr(laptop, 'full', False):
        raise OSError(28, 'No space left on device')
    _real(laptop, folder, name, *a, **k)''').decode())
        self.bs_helpers = {**self.inside(), 'last-working/codename_kaiju.py': self.at('codename_kaiju.py')}
        self.fails('No space left')
        self.assertEqual([n for n in self.names() if 'start' in n], ['start 0.1.2'])

    def test_a_disk_that_is_full_from_the_start_changes_nothing(self):
        with full_disk(self.laptop):
            self.go_back()
        self.assertEqual((self.laptop.runs(), self.names(), self.settings()), ('0.1.2', [], self.bs_folder))
        self.assertEqual((self.inside(), self.ran(B=B)), (self.bs_helpers, ['B+']))

    def test_one_that_is_full_once_a_passed_keeps_a_under_bs_helper(self):
        full = full_disk(self.laptop)
        self.laptop.fill = full.__enter__
        program = helper(OTHER_UNIT, then="def back(self, _real=Update.finish_back):\n    self.laptop.fill()\n    return _real(self)\n"
                                          "Update.finish_back = back")
        self.put(f'{HELPERS}/codename_kaiju.py', program.decode())
        self.go_back()
        full.__exit__(None, None, None)
        self.assertEqual((self.laptop.runs(), self.mark(), self.at('codename_kaiju.py') == program), ('0.1.1', None, True), self.said)
        self.assertEqual((len(self.laptop.ran_helpers), 'begun.json' in self.inside()), (1, False))
        self.go(2)  # with room again, at its next start
        self.assertEqual((self.told()['state'], self.told()['failed'], self.facts().get('before')), ('went back', '', None))


class AsHelper(GoBack):
    """A passed, so it keeps running, whatever its helper does."""

    def old(self, program):
        """A's helper, as the computer kept it in before/."""
        self.put(f'{HELPERS}/before/codename_kaiju.py', program.decode())
        self.a_now['codename_kaiju.py'] = program

    def test_one_that_does_not_start_or_hangs_is_replaced_by_bs(self):
        for program in (b'broken(', helper(then='def run(laptop, *_):\n    while True:\n        laptop.sleep(60)')):
            with self.subTest(program[:10]):
                self.setUp()
                self.old(program)
                self.go_back(12)
                self.is_back(self.PROGRAM)
                self.assertEqual(self.ran(B=self.PROGRAM)[-1], 'B+')

    def test_one_that_is_in_place_already_stays(self):
        """B's died once B had passed."""
        for place, unit in ((HELPERS, UNIT), (f'{HELPERS}/last-working', f'{HELPERS}/last-working/codename-kaiju-helper.service')):
            self.put(f'{place}/codename_kaiju.py', A.decode())
            self.put(unit, self.unit.decode())
        self.laptop.loaded = self.unit
        self.go_back()
        self.is_back()
        self.assertEqual(self.ran(), ['A'])

    def test_a_rescue_program_that_does_not_work_or_is_not_signed_is_not_put_back(self):
        os.remove(os.path.join(self.laptop.root, HELPERS, 'before', SIGNATURE))
        del self.a_now[SIGNATURE]
        self.go_back()
        self.is_back()
        self.assertTrue(self.at('rescue.py').endswith(b'# of 0.1.2\n'))
        self.assertIn("rescue program does not work", self.log())


class CutOff(Failing, test_update.CutOffLater):
    """Wherever the power goes, or B's helper stops or hangs: B with its settings, or A with its own once it passed."""

    def either(self):
        self.assertIn(self.told()['state'], ('went back', 'nothing changed'), self.said)
        if self.told()['state'] == 'went back':
            self.is_back(A if self.at('codename_kaiju.py') == A else self.PROGRAM)
        else:
            self.still_b()
        return self.told()['state'], self.at('codename_kaiju.py') == A

    def is_back(self, helper_=A):
        with contextlib.suppress(AssertionError):  # cut off between the two files, B's helper runs by A's service file
            if helper_ != A and self.laptop.read(UNIT) == self.unit:
                self.put(UNIT, self.bs_unit.decode())
        super().is_back(helper_)

    def test_before_each_change_on_the_disk(self):
        ends = []
        for count in range(1, 120):
            with self.subTest(before=count):
                self.setUp()
                self.instead(self.cut(count, self.power_cut, 'run_back'))
                self.go_back(9)
                ends.append(self.either())
                if self.laptop.left > 0:
                    break
        # cut off as A's helper goes in, B's stays
        self.assertEqual(sorted(set(ends)), [('nothing changed', False), ('went back', False), ('went back', True)])
        self.assertEqual([state for state, _ in ends], sorted(state for state, _ in ends))
        self.assertEqual((ends[-1], count > 30), (('went back', True), True))

    def test_bs_helper_that_hangs_or_makes_a_mistake_once(self):
        ways = {'hangs': 'while True:\n            self.laptop.sleep(60)', 'makes a mistake': 'raise RuntimeError'}
        for part in ('pull', 'begin', 'stop', 'copy', 'put_settings_back', 'put_in_place', 'check', 'finish_back'):
            for way, does in ways.items():
                # before that part, and after it; after finish_back nothing is left to end
                for real in ('', 'done = _real(self, *a)\n    ')[:1 if part == 'finish_back' else 2]:
                    with self.subTest(part=part, way=way, after=bool(real)):
                        self.setUp()
                        self.laptop.images -= {stored(i) for i in images('0.1.1')}
                        self.instead(helper(OTHER_UNIT, then=f'''# 0.1.2
def broken(self, *a, _real=Update.{part}):
    {real}if not hasattr(self.laptop, 'broke'):
        self.laptop.broke = True
        {does}
    return {'done' if real else '_real(self, *a)'}
Update.{part} = broken'''))
                        self.go_back(14)
                        self.assertEqual(self.either(), ('went back', True) if part == 'finish_back' else ('nothing changed', False))


    def test_a_hand_over_mark_that_is_gone_or_is_a_repairs(self):
        """begun.json alone tells it from an update."""
        for mark in (None, '{"why": "repair", "helper": ""}', 'not JSON'):
            with self.subTest(mark):
                self.setUp()
                self.instead(helper(OTHER_UNIT, then=f'''
def cut(self, number, _real=Update.check):
    if number != '0.1.1':
        return _real(self, number)
    with open(os.path.join(self.laptop.root, '{HELPERS}/hand-over.json'), 'w') as f:
        f.write({mark!r} or '')
    if {mark!r} is None:
        os.remove(f.name)
    sys.exit(1)
Update.check = cut'''))
                self.go_back(12)
                self.still_b('Going back was cut off. Codename: Kaiju 0.1.2 works again.')


class FailingAndCutOff(CutOff):
    test_a_hand_over_mark_that_is_gone_or_is_a_repairs = None
    test_bs_helper_that_hangs_or_makes_a_mistake_once = None

    def test_before_each_change_on_the_disk(self):
        """While B is put back after an A that failed. Every other one: going back by itself has tests for all of them."""
        for count in range(1, 60, 2):
            with self.subTest(before=count):
                self.setUp()
                self.instead(self.cut(count, self.power_cut, 'go_back'))
                self.laptop.silent = ('0.1.1',)
                self.go_back(14)
                self.still_b()
                if self.laptop.left > 0:
                    break
        self.assertGreater(count, 15)


class AnUpdateNotEndedYet(Update):
    def test_the_last_working_helper_it_still_needs_is_kept(self):
        """An update to B failed, and the disk is too full to put A's helper back: going back to 0.1.0 waits for that."""
        for name in ('config/config.json', 'MADE-BY-AN-UPDATE.txt'):
            self.mine(f'copies/{self.COPY_BEFORE}/{name}', '')
        full = full_disk(self.laptop, links=False)
        self.laptop.fill = full.__enter__
        self.b(helper(OTHER_UNIT, then='def update(laptop, *_):\n    laptop.fill()\n    raise OSError("the disk is full")'))
        seen = []
        self.in_a_minute(lambda: self.ask('go back\n'), 300)
        self.in_a_minute(lambda: seen.append((self.told()['state'], self.told()['to'], self.names())), 330)
        self.in_a_minute(lambda: full.__exit__(None, None, None), 600)
        self.click(15)
        self.assertEqual(seen, [('nothing changed', '0.1.0', [])], self.said)
        self.assertIn('The last update could not be ended yet', self.told()['failed'])
        self.assertEqual((self.ran()[-1], self.mark(), self.laptop.runs(), self.names()), ('A', None, '0.1.1', []), self.said)


def full():
    raise OSError(28, 'No space left on device')


if __name__ == '__main__':
    unittest.main()
