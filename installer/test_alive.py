"""Tests for the helper's signs of life: config/helper-alive, which Codename: Kaiju reads, and
/run/codename-kaiju/alive, which the rescue program reads. Only their time counts.
    python3 -I -m unittest discover -s installer -p 'test_alive.py'
"""
import contextlib
import io
import os
import shutil
import tempfile
import threading
import unittest
from unittest import mock

import codename_kaiju
from test_install import WALL, Enough, FakeLaptop


class Alive(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix='ck-alive-')
        self.addCleanup(shutil.rmtree, self.home)
        self.folder = os.path.join(self.home, 'codename-kaiju')
        os.makedirs(os.path.join(self.folder, 'config'))
        self.laptop = FakeLaptop(self.home)
        self.addCleanup(shutil.rmtree, self.laptop.root)
        self.apps = os.path.join(self.folder, 'config', 'helper-alive')
        self.rescues = os.path.join(self.laptop.root, 'run/codename-kaiju/alive')

    def run_helper(self, *between):
        self.laptop.rounds = list(between)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out), self.assertRaises(Enough):
            codename_kaiju.main(['run', self.folder, '1337'], self.laptop)
        return out.getvalue()

    def times(self):
        return [os.stat(f).st_mtime - WALL for f in (self.apps, self.rescues)]

    def test_both_files_are_renewed_every_minute(self):
        seen = []
        self.run_helper(*[lambda: seen.append(self.times())] * 3)
        self.assertEqual(seen, [[0, 0], [60, 60], [120, 120]])
        self.assertEqual(self.laptop.owners['/run/codename-kaiju/alive'], (0, 0))
        config = os.stat(os.path.dirname(self.apps))
        self.assertEqual(self.laptop.owners['codename-kaiju/config/helper-alive'], (config.st_uid, config.st_gid))

    def test_a_helper_that_stops_in_its_first_round_never_says_it_is_alive(self):
        with mock.patch.object(codename_kaiju.Awake, 'look', side_effect=RuntimeError('broken')), \
                contextlib.redirect_stdout(io.StringIO()), self.assertRaises(RuntimeError):
            codename_kaiju.main(['run', self.folder, '1337'], self.laptop)
        self.assertEqual([os.path.exists(f) for f in (self.apps, self.rescues)], [False, False])

    def test_a_settings_folder_that_cannot_be_written_does_not_make_it_dead_for_the_rescue_program(self):
        shutil.rmtree(self.folder)
        out = self.run_helper(lambda: None)
        self.assertEqual(os.stat(self.rescues).st_mtime, WALL + 60)
        self.assertIn('helper-alive', out)

    def test_a_link_in_the_settings_folder_is_replaced_never_written_through(self):
        outside = os.path.join(self.home, 'outside')
        with open(outside, 'w') as f:
            f.write('kept')
        os.utime(outside, (1, 1))
        os.symlink(outside, self.apps)
        self.run_helper()
        self.assertEqual((os.path.islink(self.apps), os.stat(outside).st_mtime), (False, 1))

    def test_it_stays_alive_through_a_long_wait_but_not_past_the_waits_limit(self):
        renewed = threading.Semaphore(0)
        alive = codename_kaiju.Alive(self.laptop, self.folder)

        def renew():
            self.laptop.clock += 60
            renewed.release()
        with mock.patch.object(alive, 'renew', renew), mock.patch.object(codename_kaiju, 'ROUND', 0.001):
            with alive.while_waiting(limit=300):
                for _ in range(5):
                    self.assertTrue(renewed.acquire(timeout=10))
                self.assertFalse(renewed.acquire(timeout=0.1))
            self.laptop.clock = 0
            with alive.while_waiting(limit=10_000_000):
                self.assertTrue(renewed.acquire(timeout=10))
            while renewed.acquire(blocking=False):
                pass
            self.assertFalse(renewed.acquire(timeout=0.1))  # it ends with the wait


if __name__ == '__main__':
    unittest.main()
