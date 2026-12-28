"""Tests for "Check now" on the Account page, the helper's side: Codename: Kaiju leaves a request in its settings folder,
and the helper looks for a newer Version at once and answers. Both files are held against the written examples the
app's own suite reads too (tests/fixtures/look-now/examples.json).
    python3 -I -m unittest discover -s installer -p 'test_look_now.py'
"""
import json
import os
import unittest

import test_update
from test_hand_over import HandOver, helper
from test_install import REPO, snapshot
from test_looking import HELPERS, HOUR, LIST, Looking

with open(os.path.join(REPO, 'tests/fixtures/look-now/examples.json'), encoding='utf-8') as _f:
    EXAMPLES = json.load(_f)
ANSWERS = EXAMPLES['answers']


class Asking:
    """Leaves the request and reads the answer, as Codename: Kaiju does."""

    def config(self, name):
        return os.path.join(self.folder, 'config', name)

    def ask_to_look(self, words=EXAMPLES['request'], age=0, id=EXAMPLES['id']):
        path = self.config(EXAMPLES['requestFile'])
        with open(path + '.new', 'w') as f:
            f.write(words.replace(EXAMPLES['id'], id))
        when = self.laptop.wall_clock() - age
        os.utime(path + '.new', (when, when))
        os.replace(path + '.new', path)

    def waits(self):
        return os.path.lexists(self.config(EXAMPLES['requestFile']))

    def answer(self):
        try:
            with open(self.config(EXAMPLES['answerFile'])) as f:
                return json.load(f)
        except FileNotFoundError:
            return None


class CheckNow(Asking, Looking):
    def click(self, change=lambda: None, at=122, **request):
        """`change` comes just before the request, `at` seconds after the helper's start."""
        self.laptop.at[at] = lambda: (change(), self.ask_to_look(**request))

    def looks(self):
        return self.laptop.asked.count(LIST)


class TheAnswer(CheckNow):
    def test_a_newer_version_is_out(self):
        self.click(lambda: self.releases(self.release('0.1.2')))
        self.run_helper(hours=0.1)
        self.assertEqual(self.answer(), ANSWERS['a newer Version is out'])
        self.assertEqual((self.told()['version'], self.told()['lookedAt']), ('0.1.2', '2027-01-15T08:02:05Z'))
        self.assertEqual((self.waits(), self.looks()), (False, 2))

    def test_nothing_newer_is_out(self):
        self.click()
        self.run_helper(hours=0.1)
        self.assertEqual(self.answer(), ANSWERS['nothing newer is out'])
        self.assertEqual((self.told()['version'], self.told()['lookedAt']), (None, '2027-01-15T08:02:05Z'))

    def test_a_look_that_failed_leaves_what_codename_kaiju_was_told(self):
        self.releases(self.release('0.1.2'))
        self.click(lambda: self.laptop.downloads.pop(LIST))
        self.run_helper(hours=0.1)
        self.assertEqual(self.answer(), ANSWERS['the look failed'])
        self.assertEqual((self.told()['version'], self.told()['lookedAt']), ('0.1.2', '2027-01-15T08:00:00Z'))

    def test_the_answer_belongs_to_the_settings_folders_owner_and_a_link_there_is_never_written_through(self):
        target = self.put('etc/important', 'kept')
        os.symlink(target, self.config(EXAMPLES['answerFile']))
        self.click()
        self.run_helper(hours=0.1)
        self.assertEqual(self.answer(), ANSWERS['nothing newer is out'])
        with open(target) as f:
            self.assertEqual(f.read(), 'kept')
        st = os.stat(os.path.join(self.folder, 'config'))
        self.assertIn((st.st_uid, st.st_gid), [w for p, w in self.laptop.owners.items() if 'look-answer' in p])

    def test_the_next_look_by_itself_is_an_hour_later(self):
        self.click(at=1800)
        self.run_helper(hours=1.4)
        self.assertEqual(self.looks(), 2)
        self.laptop.clock = 0.0
        self.laptop.asked.clear()
        self.click(at=1800)
        self.run_helper(hours=1.6)
        self.assertEqual(self.looks(), 3)


class OneLookAMinute(CheckNow):
    def test_a_click_sooner_gets_the_last_answer(self):
        self.releases(self.release('0.1.2'))
        self.click()
        self.click(lambda: self.releases(self.release('0.1.3')), at=172, id='f' * 16)
        self.run_helper(hours=0.05)
        self.assertEqual(self.answer(), {**ANSWERS['a newer Version is out'], 'request': 'f' * 16})
        self.assertEqual((self.waits(), self.looks()), (False, 2))

    def test_so_does_one_after_a_look_that_failed(self):
        self.click(lambda: self.laptop.downloads.pop(LIST))
        self.click(self.releases, at=172, id='f' * 16)
        self.run_helper(hours=0.05)
        self.assertEqual(self.answer(), {**ANSWERS['the look failed'], 'request': 'f' * 16})

    def test_a_minute_later_it_looks_again_whatever_was_clicked_meanwhile(self):
        for at in (122, 142, 162, 187):
            self.click(at=at)
        self.run_helper(hours=0.1)
        self.assertEqual((self.answer()['lookedAt'], self.looks()), ('2027-01-15T08:03:10Z', 3))

    def test_a_clock_set_back_does_not_hold_the_next_click_up(self):
        self.click()
        self.laptop.wall_clock = lambda: 1_800_000_000 + self.laptop.clock - (10 * HOUR if self.laptop.clock > 140 else 0)
        self.click(at=152, id='f' * 16)
        self.run_helper(hours=0.05)
        self.assertEqual((self.answer()['request'], self.answer()['lookedAt']), ('f' * 16, '2027-01-14T22:02:35Z'))


class NoSuchRequest(CheckNow):
    def starts_nothing(self, left):
        """`left` leaves something at the request's place; it goes, and nothing is looked for or answered."""
        self.laptop.clock = 0.0
        self.laptop.asked.clear()
        self.laptop.at[122] = left
        said = self.run_helper(hours=0.1)
        self.assertEqual((self.waits(), self.looks(), self.answer()), (False, 1, None))
        self.assertIn('thrown away', said)

    def test_anything_but_the_fixed_words(self):
        for words in (*EXAMPLES['startNothing'], EXAMPLES['request'] + ' ' * 200):
            with self.subTest(words):
                self.starts_nothing(lambda: self.ask_to_look(words))

    def test_an_old_one_or_one_from_the_future(self):
        for age in (EXAMPLES['seconds'] + 1, 86400, -HOUR):
            with self.subTest(age):
                self.starts_nothing(lambda: self.ask_to_look(age=age))
        self.laptop.clock = 0.0
        self.click(age=EXAMPLES['seconds'] - 10)
        self.run_helper(hours=0.1)
        self.assertEqual(self.answer(), ANSWERS['nothing newer is out'])

    def test_what_is_no_plain_file_and_what_a_link_points_at_stays(self):
        target, request = self.put('etc/elsewhere', EXAMPLES['request']), self.config(EXAMPLES['requestFile'])

        def folder():
            os.makedirs(os.path.join(request, 'more'))
            os.symlink(os.path.dirname(target), os.path.join(request, 'link'))
        for left in (lambda: os.symlink(target, request), lambda: os.mkfifo(request), folder):
            self.starts_nothing(left)
        with open(target) as f:
            self.assertEqual(f.read(), EXAMPLES['request'])

    def test_without_a_settings_folder_the_helper_goes_on(self):
        self.laptop.at[60] = lambda: os.rename(self.folder, self.folder + '-gone')
        self.run_helper(hours=0.1)
        self.assertEqual(self.looks(), 1)


class WhileAnUpdateIsUnderWay(Asking, HandOver):
    """The request waits: it is taken afterwards, or thrown away once it is too old."""

    def test_a_request_beside_one_to_update_is_not_taken(self):
        """B's update goes on for as long as the test."""
        self.in_a_minute(lambda: (self.ask_to_look(), self.ask()))
        self.go()
        self.assertEqual((self.ran(), self.waits(), self.answer()), (['A', 'B'], True, None))

    def test_a_repair_or_a_helper_waiting_to_be_swapped_in_comes_first(self):
        mark, new = f'{self.laptop.root}/{HELPERS}/hand-over.json', self.config('new-helper')
        for comes, goes in ((lambda: self.put(f'{HELPERS}/hand-over.json', '{"why": "repair", "started": true}'), lambda: os.remove(mark)),
                            (lambda: os.mkdir(new), lambda: os.rmdir(new))):
            self.laptop.clock = 3600.0
            seen = []
            self.in_a_minute(lambda: (comes(), self.ask_to_look()), 61)
            self.in_a_minute(lambda: (seen.append((self.waits(), self.answer())), goes()), 90)
            self.go(2)
            self.assertEqual((seen, self.waits(), self.answer()['found']), ([(True, None)], False, 'newer'), self.said)
            os.remove(self.config(EXAMPLES['answerFile']))


class WhileAnUpdateIsBeingFinished(Asking, test_update.Update):
    def test_a_request_waits_until_begun_json_is_gone(self):
        self.b(helper(then="def swap_folder(laptop, name, _real=swap_folder):\n    if laptop.clock < 3900:\n"
                           "        raise OSError('read-only')\n    _real(laptop, name)"))
        seen = []
        self.in_a_minute(self.ask_to_look, 262)
        self.in_a_minute(lambda: seen.append((self.waits(), self.answer(), 'begun.json' in self.inside())), 290)
        self.click()
        self.assertEqual((seen, self.told()['state']), ([(True, None, True)], 'updated'), self.said)
        self.assertEqual((self.waits(), self.answer()['found']), (False, 'none'))


class TheSettingsFolder(Asking, HandOver):
    def test_an_update_request_is_none_of_its_own(self):
        """The two files never stand for each other."""
        self.in_a_minute(lambda: self.ask(EXAMPLES['request']))
        self.go()
        self.assertEqual((self.ran(), self.answer(), os.path.exists(self.result)), (['A'], None, False))
        self.assertEqual([n for n in snapshot(self.folder) if 'look-' in n], [])


if __name__ == '__main__':
    unittest.main()
