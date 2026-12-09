"""Tests for a signed "look here from now on": the Version file's `place` moves where the Kaiju
Version Helper looks for Versions. Through the helper's run command, on test_looking.py's stand-ins.
    python3 -I -m unittest discover -s installer -p 'test_place.py'
"""
import json
import os
import shutil
import threading
import time
import unittest
from unittest import mock

import codename_kaiju
from test_looking import HELPERS, LIST, Looking

NEW = 'https://api.example/repos/someone/new-home/releases'
NEWER = 'https://api.example/repos/someone/newer-home/releases'


class Moving(Looking):
    def looks(self, place, number):
        """The helper starts and looks once: Codename: Kaiju is told this place and this number."""
        self.laptop.asked.clear()
        said = self.run_helper()
        self.assertEqual((self.told()['place'], self.told()['version']), (place, number))
        return said

    def installed_signed(self, number, says, key=None, signature=None):
        """The Version that runs, as an install or an update leaves its files."""
        shutil.rmtree(os.path.join(self.laptop.root, HELPERS, 'now'))
        for asset in self.release(number, says=says, key=key, signature=signature)['assets']:
            path = self.put(f"{HELPERS}/now/{asset['name']}", '')
            with open(path, 'wb') as f:
                f.write(self.laptop.downloads[asset['browser_download_url']])


class TheMove(Moving):
    def test_a_signed_version_moves_where_the_helper_looks_from_the_next_look_on(self):
        self.releases(self.release('0.1.2', says=NEW))
        self.releases(self.release('0.1.3', says=NEW), self.release('0.1.2', says=NEW), place=NEW)
        self.run_helper(hours=6.1)
        self.assertEqual((self.told()['place'], self.told()['version']), (NEW, '0.1.3'))
        del self.laptop.downloads[LIST]  # the old place is gone
        self.looks(NEW, '0.1.3')
        self.assertNotIn(LIST, self.laptop.asked)

    def test_the_highest_signed_number_ever_seen_says_where(self):
        self.releases(self.release('0.1.5', says=NEW))
        self.releases(self.release('0.1.5', says=NEW), place=NEW)
        self.looks(LIST, '0.1.5')
        for lower in ('0.1.4', '0.1.5-test.1', '0.1.5'):  # back at a place, its Releases say otherwise
            self.installed('0.1.1-test.1')
            self.releases(self.release('0.1.5', says=NEW), place=NEW)
            self.looks(NEW, '0.1.5')
            self.releases(self.release(lower, says=NEWER), place=NEW)
            self.looks(NEW, lower)
            self.looks(NEW, lower)
        self.releases(self.release('0.1.6', says=NEWER), place=NEW)
        self.releases(self.release('0.1.6', says=NEWER), place=NEWER)
        self.looks(NEW, '0.1.6')
        self.looks(NEWER, '0.1.6')

    def test_one_not_signed_by_the_owner_is_ignored(self):
        self.releases(self.release('0.1.9', says=NEW), place=NEW)
        stolen = self.laptop.downloads[self.release('0.1.8')['assets'][1]['browser_download_url']]
        for bad in (dict(key=self.stranger), dict(signature=b''), dict(signature=stolen), dict(names='0.1.8')):
            with self.subTest(bad):
                self.releases(self.release('0.1.9', says=NEW, **bad), self.release('0.1.2', says=LIST))
                self.looks(LIST, '0.1.2')
                self.looks(LIST, '0.1.2')
                self.assertNotIn(NEW, self.laptop.asked)

    def test_what_is_no_web_address_is_ignored(self):
        for says in ('file:///etc/passwd', 'ftp://a/b', 'http://a b', 7, ['https://x'], {'a': 1}):
            self.releases(self.release('0.1.2', says=says))
            self.looks(LIST, '0.1.2')
            self.looks(LIST, '0.1.2')

    def test_a_kept_place_that_cannot_be_read_is_started_afresh_and_the_helper_goes_on(self):
        self.releases(self.release('0.1.2'))
        good = {'place': NEW, 'version': '0.1.2', 'says': NEW}
        for text in ('', '[]', 'null', '7', '"x"', '{}', '[' * 60_000, json.dumps({**good, 'place': 'file:///etc/passwd'}),
                     json.dumps({**good, 'says': None}), json.dumps({**good, 'version': 7}),
                     json.dumps({**good, 'version': 'what'})):
            with self.subTest(text[:60]):
                self.put(f'{HELPERS}/place.json', text)
                self.looks(LIST, '0.1.2')

    def test_a_place_that_cannot_be_kept_is_said_and_the_version_still_offered(self):
        os.mkdir(os.path.join(self.laptop.root, HELPERS, 'place.json'))
        self.releases(self.release('0.1.2', says=NEW))
        self.assertIn('place.json', self.looks(LIST, '0.1.2'))

    def test_roots_own_word_still_beats_it(self):
        self.releases(self.release('0.1.2', says=NEW))
        self.releases(self.release('0.1.5', says=NEW), place=NEW)
        self.looks(LIST, '0.1.2')
        path = self.put('etc/codename-kaiju/place', NEWER)
        os.chmod(path, 0o644)
        os.chmod(os.path.dirname(path), 0o755)
        self.releases(self.release('0.1.4', says=LIST), place=NEWER)
        self.looks(NEWER, '0.1.4')
        self.assertEqual(self.laptop.asked[0], NEWER)
        self.assertNotIn(NEW, self.laptop.asked)


class NotReadyYet(Moving):
    """A new place takes over only once its list holds a signed Release of the number that named it, or a higher one. A
    wrong address, or a repo not moved yet, then cuts no computer off: the old place still answers for a Version that says
    it right."""

    def setUp(self):
        super().setUp()
        self.releases(self.release('0.1.5', says=NEW))
        self.looks(LIST, '0.1.5')

    def test_the_old_place_is_looked_at_until_the_new_one_has_that_version(self):
        for found in (None, b'<html>Not here</html>', b'{}', b'[]', [self.release('0.1.4')], [self.release('0.1.5', draft=True)],
                      [self.release('0.1.5', prerelease=True)], [self.release('0.1.6', key=self.stranger)]):
            with self.subTest(found):
                self.laptop.downloads.pop(NEW, None)
                if found is not None:
                    self.laptop.downloads[NEW] = found if isinstance(found, bytes) else json.dumps(found).encode()
                self.release('0.1.5', says=NEW)  # its files as they were
                self.assertIn(NEW, self.looks(LIST, '0.1.5'))
                self.assertEqual([a for a in self.laptop.asked if a in (NEW, LIST)], [NEW, LIST])
        self.releases(self.release('0.1.7'), place=NEW)
        self.looks(NEW, '0.1.7')

    def test_a_later_version_at_the_old_place_puts_a_wrong_address_right(self):
        self.releases(self.release('0.1.6', says=NEWER), self.release('0.1.5', says=NEW))
        self.releases(self.release('0.1.6', says=NEWER), place=NEWER)
        self.looks(LIST, '0.1.6')
        self.looks(NEWER, '0.1.6')

    def test_once_moved_the_old_place_is_never_asked_again(self):
        """Someone else could have its name by then, and the notes are not signed."""
        self.releases(self.release('0.1.5', says=NEW), place=NEW)
        self.looks(NEW, '0.1.5')
        told = self.told()
        del self.laptop.downloads[NEW]
        self.releases(self.release('0.1.9', says=LIST))
        self.looks(NEW, '0.1.5')
        self.assertEqual(self.told(), told)
        self.assertNotIn(LIST, self.laptop.asked)
        self.releases(place=NEW)
        self.looks(NEW, None)

    def test_a_new_place_that_hangs_leaves_the_old_one_its_time(self):
        never = threading.Event()
        self.addCleanup(never.set)
        download = self.laptop.download

        def hangs(url, timeout, biggest=None):
            if url == NEW:
                never.wait(60)
            return download(url, timeout, biggest)
        self.laptop.download = hangs
        self.releases(self.release('0.1.6', says=NEW))
        with mock.patch.object(codename_kaiju, 'LOOK_LIMIT', 2), mock.patch.object(self.laptop, 'now', time.monotonic):
            self.run_helper()
        self.assertEqual((self.told()['place'], self.told()['version']), (LIST, '0.1.6'))

    def test_the_list_has_answered_only_when_the_one_in_use_has(self):
        """So with the old place out of reach as the helper starts, the next look is 5 minutes later."""
        del self.laptop.downloads[LIST]
        self.releases(place=NEW)
        self.laptop.asked.clear()
        self.laptop.at[120] = lambda: self.releases(self.release('0.1.6', says=NEW))
        self.run_helper(hours=0.2)
        self.assertEqual(self.told()['version'], '0.1.6')
        self.assertEqual(self.laptop.asked.count(LIST), 2)


class TheVersionThatRuns(Moving):
    """Its own files say it too: installed from the new place by hand, or updated before the new place was ready."""

    def test_it_moves_the_helper_when_signed(self):
        self.installed_signed('0.1.5', says=NEW)
        self.releases(self.release('0.1.5', says=NEW), place=NEW)
        del self.laptop.downloads[LIST]
        self.looks(NEW, None)
        self.releases(self.release('0.1.6', says=NEW), self.release('0.1.5', says=NEW), place=NEW)
        self.looks(NEW, '0.1.6')

    def test_it_does_not_when_not_signed_by_the_owner(self):
        self.releases(self.release('0.1.6'), place=NEW)
        self.releases(self.release('0.1.6'))
        for bad in (dict(key=self.stranger), dict(signature=b'')):
            self.installed_signed('0.1.5', says=NEW, **bad)
            self.assertIn('0.1.5', self.looks(LIST, '0.1.6'))
            self.assertNotIn(NEW, self.laptop.asked)

    def test_after_going_back_the_version_left_still_says_where(self):
        self.installed_signed('0.1.5', says=NEW)
        self.releases(self.release('0.1.5', says=NEW), place=NEW)
        self.looks(NEW, None)
        self.installed_signed('0.1.4', says=LIST)
        self.releases(self.release('0.1.5', says=NEW), place=NEW)
        self.looks(NEW, '0.1.5')


if __name__ == '__main__':
    unittest.main()
