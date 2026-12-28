"""Tests for the Version's files at the install: the install line downloads the Version file,
the compose file and the rescue program, holds them and itself against the Version file's fingerprints before anything
changes, and keeps them. Driven as test_install.py drives it, on its stand-in computer.
    python3 -I -m unittest discover -s installer -p 'test_version_files.py'
"""
import json
import os
import re
import subprocess
import unittest
import urllib.error
from unittest import mock

import codename_kaiju
import test_install
from test_install import GID, RELEASE, TAG, UID, release_files, tree, version_compose

VERSION_FILE, SIGNATURE = 'codename-kaiju-version.json', 'codename-kaiju-version.json.sig'


class HeldAgainstTheVersionFile(test_install.Install):
    """Nothing is changed when a file is missing or is not the one the Version file names."""

    def stops(self, *words):
        code, out = self.install()
        self.assertEqual(code, 1, out)
        for w in (*words, 'Nothing was changed'):
            self.assertIn(w, out)
        self.made_nothing()

    def version_file(self, **changes):
        """The Version file on the Release with these fields changed; None takes a field out."""
        v = {**json.loads(self.laptop.downloads[RELEASE + VERSION_FILE]), **changes}
        self.laptop.downloads[RELEASE + VERSION_FILE] = json.dumps({k: x for k, x in v.items() if x is not None}).encode()

    def test_a_file_that_is_not_the_one_the_version_file_names_stops_the_install(self):
        for name, what in (('docker-compose.yml', 'compose file'), ('rescue.py', 'rescue program')):
            with self.subTest(name=name):
                self.setUp()
                self.laptop.downloads[RELEASE + name] += b'# one line more\n'
                self.stops(f"{TAG}'s {what} is not the one its Version file names")

    def test_another_versions_program_stops_the_install(self):
        """A codename_kaiju.py of another Version, run with this one's tag: it would become this Version's helper."""
        self.version_file(helper='sha256:' + '0' * 64)
        self.stops(f"This program is not Codename: Kaiju {TAG}'s own", 'copy the whole install line')

    def test_a_version_file_that_names_no_fingerprint_or_another_version_or_is_not_json_stops_the_install(self):
        for changes, words in (({'compose': None}, 'compose file is not the one'), ({'rescue': 7}, 'rescue program is not'),
                               ({'version': '0.1.9'}, 'Version file cannot be used')):
            with self.subTest(changes=changes):
                self.setUp()
                self.version_file(**changes)
                self.stops(words)
        for text in (b'not json', b'[]', b'\xff\xfe'):
            with self.subTest(text=text):
                self.setUp()
                self.laptop.downloads[RELEASE + VERSION_FILE] = text
                self.stops('Version file cannot be used')

    def test_a_release_without_one_of_the_files_stops_the_install_and_names_it(self):
        for name, what in ((VERSION_FILE, 'Version file'), ('docker-compose.yml', 'compose file'),
                           ('rescue.py', 'rescue program')):
            with self.subTest(name=name):
                self.setUp()
                del self.laptop.downloads[RELEASE + name]
                self.stops(f"Could not download Codename: Kaiju {TAG}'s {what}", RELEASE + name)


class Kept(test_install.DockerWorld):
    """An installed computer keeps the files of the Version it runs: the Version file beside the compose file, and all of
    them in the helper's own folder, under now/, where only root can change them."""

    NOW = '/usr/local/lib/codename-kaiju/now'

    def assert_kept(self, tag=TAG):
        there = {u.rsplit('/', 1)[1]: data for u, data in self.laptop.downloads.items() if f'/{tag}/' in u}
        with open(os.path.join(self.folder, VERSION_FILE), 'rb') as f:
            self.assertEqual(f.read(), there[VERSION_FILE])
        self.assertEqual(self.laptop.owners[f'codename-kaiju/{VERSION_FILE}'], (UID, GID))
        self.assertEqual(tree(self.laptop.root + self.NOW), there)
        owners = {re.sub(r'/\.now\.new\b', '/now', p): who for p, who in self.laptop.owners.items()}  # made beside it, renamed
        for path, mode in ((os.path.dirname(self.NOW), 0o755), (self.NOW, 0o755), *((f'{self.NOW}/{n}', 0o644) for n in there)):
            self.assertEqual(owners.get(path), (0, 0), path)
            self.assertEqual(os.stat(self.laptop.root + path).st_mode & 0o777, mode, path)

    def test_an_install_and_one_again_after_a_removal_keep_the_versions_files(self):
        self.installed()
        self.assert_kept()
        self.assertEqual(self.remove()[0], 0)
        self.assertFalse(os.path.exists(self.laptop.root + self.NOW))
        self.laptop.downloads = release_files(TAG, version_compose() + '# newer\n')
        self.laptop.owners.clear()
        code, out = self.install()
        self.assertEqual(code, 0, out)
        self.assert_kept()

    def test_they_are_there_before_the_helper_starts(self):
        run, seen = self.laptop.run, []

        def watched(argv, cwd=None, **more):
            if argv == ['systemctl', 'restart', 'codename-kaiju-helper.service']:
                seen.append(sorted(os.listdir(self.laptop.root + self.NOW)))
            return run(argv, cwd, **more)
        self.laptop.run = watched
        self.assertEqual(self.install()[0], 0)
        self.assertEqual(seen, [['codename-kaiju-version.json', 'codename_kaiju.py', 'docker-compose.yml', 'rescue.py']])

    def test_the_signature_is_kept_when_the_release_has_one_and_never_left_from_another_version(self):
        """The second install goes over a first one that stopped halfway, with no removal between."""
        self.laptop.downloads = release_files(TAG, version_compose(), signature=b'\x00made up\xff')
        self.laptop.up_too_slow = 'downloading'
        self.assertEqual(self.install()[0], 1)
        self.assert_kept()
        self.assertIn(SIGNATURE, os.listdir(self.laptop.root + self.NOW))
        self.laptop.up_too_slow = None
        self.laptop.downloads = release_files(TAG, version_compose())
        code, out = self.install()
        self.assertEqual(code, 0, out)
        self.assert_kept()
        self.assertEqual(sorted(n for n in os.listdir(os.path.dirname(self.laptop.root + self.NOW))),
                         ['codename_kaiju.py', 'last-working', 'now', 'rescue.py'])

    def test_a_signature_that_could_not_be_fetched_stops_the_install_rather_than_being_lost(self):
        download = self.laptop.download

        def cut_off(url, timeout):
            if url.endswith('.sig'):
                raise codename_kaiju.Unreachable('timed out')
            return download(url, timeout)
        self.laptop.download = cut_off
        code, out = self.install()
        self.assertEqual(code, 1)
        self.assertIn(f"Could not download Codename: Kaiju {TAG}'s signature", out)
        self.made_nothing()

    def test_the_way_back_by_hand_leaves_no_version_file_of_the_version_left(self):
        """An older Version's own program may write none, so the newer Version's would stay beside the older compose file."""
        self.installed()
        os.remove(os.path.join(self.folder, VERSION_FILE))  # as such a program leaves the folder
        self.assertEqual(self.remove()[0], 0)
        code, out = self.install()
        self.assertEqual(code, 0, out)
        self.assert_kept()
        self.assertEqual(self.remove()[0], 0)
        line = re.search(r'^ +(cd .+)$', out, re.M).group(1)
        subprocess.run(['sh', '-c', line], check=True, cwd='/', capture_output=True)
        self.assertIn('docker-compose.yml', os.listdir(self.folder))
        self.assertNotIn(VERSION_FILE, os.listdir(self.folder))


class NotThere(unittest.TestCase):
    def test_only_a_404_says_the_release_has_no_such_file(self):
        for code, missing in ((404, True), (503, False)):
            error = urllib.error.HTTPError(RELEASE, code, 'made up', None, None)
            with mock.patch('urllib.request.urlopen', side_effect=error), \
                    self.assertRaises(codename_kaiju.Unreachable) as raised:
                codename_kaiju.Laptop().download(RELEASE, timeout=1)
            self.assertEqual(isinstance(raised.exception, codename_kaiju.NotThere), missing, code)


if __name__ == '__main__':
    unittest.main()
