"""Tests for the Kaiju Version Helper's look for a newer Version: the helper's run command on
test_install.py's stand-in computer, with a stand-in for GitHub's list of Releases and throwaway keys. The signature is
checked by the real rescue program, holding those keys.
    python3 -I -m unittest discover -s installer -p 'test_looking.py'
"""
import contextlib
import io
import json
import os
import shutil
import socket
import tempfile
import threading
import unittest
from unittest import mock

import codename_kaiju
from test_install import Enough, FakeLaptop
from test_signature import ThrowawayKey, rescue_program

LIST = 'https://api.github.com/repos/OffbeatOrphan/Codename-Kaiju/releases'
HELPERS = 'usr/local/lib/codename-kaiju'  # the helper's own folder
HOUR = 3600


class LookingLaptop(FakeLaptop):
    """The stand-in computer, on which the rescue program's check really runs."""

    not_roots = ()  # of the computer's own files and folders, those that belong to someone else

    def owner_of(self, fd):
        return 1234 if os.path.relpath(os.readlink(f'/proc/self/fd/{fd}'), self.root) in self.not_roots else 0

    def run(self, argv, cwd=None, limit=None, env=None):
        if argv[:3] == ['/usr/bin/python3', '-I', os.path.join(self.root, HELPERS, 'rescue.py')] and argv[3] == 'check':
            return codename_kaiju.Laptop.run(self, argv, cwd)
        return super().run(argv, cwd, limit, env)


class Looking(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.key, cls.stranger = ThrowawayKey(), ThrowawayKey()

    def setUp(self):
        self.home = tempfile.mkdtemp(prefix='ck-looking-')
        self.addCleanup(shutil.rmtree, self.home)
        self.folder = os.path.join(self.home, 'codename-kaiju')
        self.file = os.path.join(self.folder, 'config', 'newest-version.json')
        os.makedirs(os.path.dirname(self.file))
        self.laptop = LookingLaptop(self.home)
        self.addCleanup(shutil.rmtree, self.laptop.root)
        self.laptop.downloads = {}
        self.put(f'{HELPERS}/rescue.py', rescue_program(self.key.public))
        self.installed('0.1.1')
        self.releases()

    def put(self, path, text):
        """A file in the computer's own folders."""
        path = os.path.join(self.laptop.root, path)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'w') as f:
            f.write(text)
        return path

    def installed(self, number):
        self.put(f'{HELPERS}/now/codename-kaiju-version.json', json.dumps({'version': number}))

    def release(self, number, names=None, key=None, signature=None, says=None, **fields):
        """One entry of the list, in GitHub's form, its files put up for download: the Version file names `names` (the
        Release's own number), with `says` as its `place`, and is signed by `key` (the owner's), unless `signature` is
        given (b'': there is none)."""
        version = {'version': names or number, 'later': 'a field not known yet', **({'place': says} if says else {})}
        files = {'codename-kaiju-version.json': json.dumps(version).encode()}
        files['codename-kaiju-version.json.sig'] = (
            (key or self.key).sign(files['codename-kaiju-version.json']) if signature is None else signature)
        assets = []
        for name, data in files.items():
            if data:
                url = f'https://files.example/{number}/{name}'
                self.laptop.downloads[url] = data
                assets.append({'name': name, 'browser_download_url': url})
        return {'tag_name': f'v{number}', 'draft': False, 'prerelease': '-test.' in number, 'body': f'Notes of {number}',
                'assets': assets, **fields}

    def releases(self, *found, place=LIST):
        self.laptop.downloads[place] = json.dumps(found).encode()

    def run_helper(self, hours=0):
        """Runs the helper for a minute, or for `hours`; returns what it said."""
        self.laptop.rounds = [lambda: None] * int(hours * 60)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out), self.assertRaises(Enough):
            codename_kaiju.main(['run', self.folder, '1337'], self.laptop)
        return out.getvalue()

    def told(self):
        """What Codename: Kaiju is told."""
        with open(self.file) as f:
            return json.load(f)

    def offered(self, *found):
        """The number Codename: Kaiju is told with these Releases in the list."""
        self.releases(*found)
        self.said = self.run_helper()
        return self.told()['version']


class ANewerVersion(Looking):
    def test_it_is_written_with_its_notes_as_the_helper_starts(self):
        self.releases(self.release('0.1.2', body='Faster <b>search</b> → \ud800'))
        self.run_helper()
        self.assertEqual(self.told(), {'version': '0.1.2', 'notes': 'Faster <b>search</b> → \ud800',
                                       'lookedAt': '2027-01-15T08:00:00Z', 'place': LIST})

    def test_with_nothing_newer_it_says_that(self):
        self.assertIsNone(self.offered(self.release('0.1.1'), self.release('0.1.0')))
        self.assertEqual(self.told(), {'version': None, 'notes': '', 'lookedAt': '2027-01-15T08:00:00Z', 'place': LIST})
        self.assertIsNone(self.offered())

    def test_it_looks_again_every_hour(self):
        self.laptop.at[600] = lambda: self.releases(self.release('0.1.2'))
        self.run_helper(hours=0.9)
        self.assertIsNone(self.told()['version'])
        self.laptop.clock = 0.0
        self.laptop.asked.clear()
        self.releases()
        self.laptop.at[600] = lambda: self.releases(self.release('0.1.2'))
        self.run_helper(hours=2.5)
        self.assertEqual(self.told()['version'], '0.1.2')
        self.assertEqual(self.told()['lookedAt'], '2027-01-15T10:00:00Z')
        self.assertEqual(self.laptop.asked.count(LIST), 3)

    def test_until_the_list_has_answered_once_it_looks_again_every_5_minutes(self):
        """A computer whose Wi-Fi connects only after the helper started."""
        for answer in (None, b'<html>Log in to the hotel</html>'):
            with self.subTest(answer):
                self.laptop.clock = 0.0
                self.laptop.asked.clear()
                self.laptop.downloads = {LIST: answer} if answer else {}
                self.laptop.at[17 * 60] = lambda: self.releases(self.release('0.1.2'))
                self.run_helper(hours=1.2)
                self.assertEqual((self.told()['version'], self.told()['lookedAt']), ('0.1.2', '2027-01-15T08:20:00Z'))
                self.assertEqual(self.laptop.asked.count(LIST), 5)  # at 0, 5, 10, 15 and 20 minutes, then not for an hour
                os.remove(self.file)

    def test_hours_the_laptop_slept_count(self):
        self.laptop.asleep = 0
        self.laptop.wall_clock = lambda: 1_800_000_000 + self.laptop.clock + self.laptop.asleep

        def sleeps():
            self.laptop.asleep = 8 * HOUR
            self.releases(self.release('0.1.2'))
        self.laptop.at[120] = sleeps
        self.run_helper(hours=0.1)
        self.assertEqual(self.told()['version'], '0.1.2')

    def test_notes_left_empty_on_github_are_empty(self):
        self.assertEqual(self.offered(self.release('0.1.2', body=None)), '0.1.2')
        self.assertEqual(self.told()['notes'], '')

    def test_the_file_belongs_to_the_settings_folders_owner_and_a_link_there_is_never_written_through(self):
        target = self.put('etc/important', 'kept')
        os.symlink(target, self.file)
        self.assertEqual(self.offered(self.release('0.1.2')), '0.1.2')
        with open(target) as f:
            self.assertEqual(f.read(), 'kept')
        self.assertFalse(os.path.islink(self.file))
        st = os.stat(os.path.dirname(self.file))
        self.assertIn((st.st_uid, st.st_gid), [w for p, w in self.laptop.owners.items() if 'newest-version' in p])


class Which(Looking):
    def test_several_behind_is_offered_the_highest_number_wherever_it_is_in_the_list(self):
        self.assertEqual(self.offered(*map(self.release, ('0.1.9', '0.1.10', '0.1.2', '0.1.1'))), '0.1.10')
        self.assertEqual(self.told()['notes'], 'Notes of 0.1.10')

    def test_a_draft_is_never_seen(self):
        for number in ('0.1.1', '0.1.1-test.1'):
            self.installed(number)
            self.assertEqual(self.offered(self.release('0.1.3', draft=True), self.release('0.1.2')), '0.1.2')

    def test_a_version_install_never_sees_a_test_version_or_a_version_still_marked_a_pre_release(self):
        hidden = (self.release('0.1.4-test.1'), self.release('0.1.4-test.2', prerelease=False),
                  self.release('0.1.3', prerelease=True))
        self.assertIsNone(self.offered(*hidden))
        self.assertEqual(self.offered(*hidden, self.release('0.1.2')), '0.1.2')

    def test_a_test_version_install_sees_both(self):
        self.installed('0.1.1-test.2')
        self.assertIsNone(self.offered(self.release('0.1.1-test.2'), self.release('0.1.1-test.1'), self.release('0.1.0')))
        self.assertEqual(self.offered(self.release('0.1.1-test.10'), self.release('0.1.1-test.9')), '0.1.1-test.10')
        self.assertEqual(self.offered(self.release('0.1.1-test.10'), self.release('0.1.1', prerelease=True)), '0.1.1')
        self.assertEqual(self.offered(self.release('0.1.2-test.1'), self.release('0.1.1')), '0.1.2-test.1')

    def test_the_installed_number_is_the_helpers_own_folders_never_the_users(self):
        with open(os.path.join(self.folder, 'codename-kaiju-version.json'), 'w') as f:
            json.dump({'version': '0.0.1'}, f)
        self.assertIsNone(self.offered(self.release('0.1.0')))


class Signed(Looking):
    def test_a_release_not_signed_by_the_owner_or_naming_another_number_is_passed_over_and_said(self):
        """Each is never offered, alone or above a signed one, which still is."""
        good = self.release('0.1.2')
        theirs = self.release('0.1.2')['assets'][1]['browser_download_url']
        for why, bad in (('no signature', dict(signature=b'')), ('a stranger', dict(key=self.stranger)),
                         ('a cut one', dict(signature=b'short')), ('another number', dict(names='0.1.2')),
                         ("a Test Version's", dict(names='0.1.3-test.1')),
                         ("another Release's signature", dict(signature=self.laptop.downloads[theirs]))):
            with self.subTest(why):
                release = self.release('0.1.3', **bad)
                self.assertIsNone(self.offered(release))
                self.assertIn('0.1.3', self.said)
                self.assertEqual(self.offered(release, good), '0.1.2')
                self.assertEqual(self.told()['notes'], 'Notes of 0.1.2')

    def test_a_signed_file_that_is_no_version_file_is_passed_over(self):
        for text in (b'not json', b'[]', b'\xff', b'[' * 60_000):
            release = self.release('0.1.3')
            urls = [a['browser_download_url'] for a in release['assets']]
            self.laptop.downloads.update(zip(urls, (text, self.key.sign(text))))
            self.assertEqual(self.offered(release, self.release('0.1.2')), '0.1.2', text[:9])

    def test_a_file_gone_from_its_address_is_passed_over(self):
        for i in (0, 1):
            release = self.release('0.1.3')
            del self.laptop.downloads[release['assets'][i]['browser_download_url']]
            self.assertEqual(self.offered(release, self.release('0.1.2')), '0.1.2')

    def test_only_web_addresses_are_downloaded(self):
        release = self.release('0.1.3')
        for address in ('file:///etc/hostname', 'ftp://files.example/x', None, 7, ['https://x']):
            release['assets'][1]['browser_download_url'] = address
            self.assertEqual(self.offered(release, self.release('0.1.2')), '0.1.2')
            self.assertNotIn(address, self.laptop.asked)

    def test_without_a_rescue_program_that_works_nothing_is_offered(self):
        self.put(f'{HELPERS}/rescue.py', 'broken(')
        self.assertIsNone(self.offered(self.release('0.1.2')))


class NoAnswer(Looking):
    """What Codename: Kaiju was told stays, and the helper's other jobs go on."""

    def stays(self, change):
        """0.1.2 is told at the start; `change` comes before the next look, at an hour, and an address change after it."""
        shutil.rmtree(os.path.dirname(self.file))
        os.makedirs(os.path.dirname(self.file))
        self.laptop.clock, self.laptop.cards = 0.0, {'enp3s0': (True, '192.168.1.20')}
        self.releases(self.release('0.1.2'))
        self.laptop.asked.clear()
        self.laptop.at = {600: change,
                          HOUR + 120: lambda: self.laptop.cards.update(enp3s0=(True, '192.168.1.77'))}
        said = self.run_helper(hours=1.1)
        self.assertEqual(self.laptop.asked.count(LIST), 2)
        self.assertEqual((self.told()['version'], self.told()['lookedAt']), ('0.1.2', '2027-01-15T08:00:00Z'))
        with open(os.path.join(os.path.dirname(self.file), 'helper.json')) as f:
            self.assertEqual(json.load(f)['address'], '192.168.1.77')
        return said

    def answer(self, text):
        return lambda: self.laptop.downloads.update({LIST: text})

    def test_the_list_not_answering(self):
        self.assertIn('Not Found', self.stays(lambda: self.laptop.downloads.pop(LIST)))

    def test_something_else_answering(self):
        for text in (b'', b'<html>Log in to the hotel</html>', b'{"message": "API rate limit exceeded"}', b'null', b'\xff\xfe',
                     b'[1, 2]', b'["v0.1.3"]', b'[' * 100_000, b'[{"tag_name": ' + b'9' * 5000 + b'}]'):
            with self.subTest(text[:40]):
                self.stays(self.answer(text))

    def test_a_list_far_too_big(self):
        self.stays(self.answer(b'[' + b' ' * (10 << 20) + b']'))

    def test_the_newest_releases_files_not_answering(self):
        """Unlike a Release that has none: a moment offline never takes the line off the pages, or offers a lower one."""
        download = self.laptop.download

        def cut_off(url, timeout, biggest=None):
            if '/0.1.3/' in url:
                raise codename_kaiju.Unreachable('timed out')
            return download(url, timeout, biggest)
        self.laptop.download = cut_off
        self.stays(lambda: self.releases(self.release('0.1.3')))

    def test_a_download_that_never_ends(self):
        """A name looked up for ever, or an answer that drips: no timeout of one read ends those."""
        never = threading.Event()
        self.addCleanup(never.set)
        download = self.laptop.download

        def hang():
            def hangs(url, timeout, biggest=None):
                download(url, timeout, biggest)
                never.wait(60)
                raise codename_kaiju.Unreachable('never')
            self.laptop.download = hangs
        with mock.patch.object(codename_kaiju, 'LOOK_LIMIT', 0.2):
            self.stays(hang)

    def test_a_missing_settings_folder_is_said_and_the_helper_goes_on(self):
        self.releases(self.release('0.1.2'))
        shutil.rmtree(os.path.dirname(self.file))
        self.assertIn('newest-version.json', self.run_helper(hours=0.1))

    def test_without_its_own_version_file_it_tells_nothing(self):
        self.releases(self.release('0.1.2'))
        for text in ('', '{}', '{"version": "what"}', None):
            path = self.put(f'{HELPERS}/now/codename-kaiju-version.json', text or '')
            if text is None:
                os.remove(path)
            self.assertIn('which Version', self.run_helper())
            self.assertFalse(os.path.exists(self.file))

    def test_an_entry_of_another_form_is_passed_over(self):
        odd = [{}, {'tag_name': None}, {'tag_name': 'nightly'}, self.release('0.1.3', assets=None),
               self.release('0.1.3', assets=[None, 7, {}, {'name': ['x']}]), self.release('0.1.3', tag_name='0.1.3'),
               self.release('0.1.3', tag_name='v0.1.3\n'), self.release('0.1.3', tag_name='v' + '9' * 5000 + '.1.3'),
               {'tag_name': 'v0.1.3'}]
        self.assertEqual(self.offered(*odd, self.release('0.1.2')), '0.1.2')
        self.assertEqual(self.offered(self.release('0.1.2', body=['no text'])), '0.1.2')
        self.assertEqual(self.told()['notes'], '')

    def test_notes_far_too_long_are_cut_so_codename_kaiju_still_reads_the_file(self):
        """Codename: Kaiju reads at most 1 MB of it; each of these letters is written in twelve bytes."""
        self.assertEqual(self.offered(self.release('0.1.2', body='\U0001f996' * 300_000)), '0.1.2')
        self.assertLess(os.path.getsize(self.file), 1 << 20)


class AnotherPlace(Looking):
    """/etc/codename-kaiju/place, root's alone, points the helper at another list: a test machine's way to a draft's
    exact files."""

    PLACE = 'http://192.0.2.10:8099/releases'

    def setUp(self):
        super().setUp()
        self.releases(self.release('0.1.2'))
        self.releases(self.release('0.1.5'), place=self.PLACE)
        self.place(self.PLACE + '\n')

    def place(self, text):
        path = self.put('etc/codename-kaiju/place', text)
        os.chmod(path, 0o644)
        os.chmod(os.path.dirname(path), 0o755)
        return path

    def looks_at(self, place, number):
        said = self.run_helper()
        self.assertEqual((self.told()['place'], self.told()['version']), (place, number))
        return said

    def test_that_list_is_read_instead(self):
        self.looks_at(self.PLACE, '0.1.5')
        self.assertNotIn(LIST, self.laptop.asked)

    def test_the_signature_is_still_checked_there(self):
        self.releases(self.release('0.1.5', key=self.stranger), self.release('0.1.4', signature=b''), place=self.PLACE)
        self.looks_at(self.PLACE, None)

    def test_not_answering_it_is_not_githubs_turn(self):
        del self.laptop.downloads[self.PLACE]
        self.run_helper()
        self.assertFalse(os.path.exists(self.file))
        self.assertNotIn(LIST, self.laptop.asked)

    def test_it_is_ignored_and_said_when_anyone_but_root_could_have_written_it(self):
        path = self.place(self.PLACE)
        for mine in ('etc/codename-kaiju/place', 'etc/codename-kaiju'):
            with self.subTest(belongs_to_a_user=mine):
                self.laptop.not_roots = (mine,)
                self.assertIn('/etc/codename-kaiju/place', self.looks_at(LIST, '0.1.2'))
                self.laptop.not_roots = ()
        for what, mode in ((path, 0o664), (path, 0o646), (os.path.dirname(path), 0o775), (os.path.dirname(path), 0o757)):
            with self.subTest(what=what, mode=oct(mode)):
                self.place(self.PLACE)
                os.chmod(what, mode)
                self.assertIn('/etc/codename-kaiju/place', self.looks_at(LIST, '0.1.2'))

    def test_a_link_a_pipe_or_no_address_there_is_ignored_and_said(self):
        path = self.place(self.PLACE)
        target = self.put('etc/elsewhere', self.PLACE)
        for make in (lambda: os.symlink(target, path), lambda: os.mkfifo(path, 0o644), lambda: os.mkdir(path, 0o755),
                     lambda: self.place(''), lambda: self.place('file:///etc/passwd'), lambda: self.place('http://a b'),
                     lambda: self.place(f'{self.PLACE}\n{self.PLACE}'), lambda: self.place('http://' + 'x' * 5000)):
            os.rmdir(path) if os.path.isdir(path) and not os.path.islink(path) else os.remove(path)
            make()
            self.assertIn('/etc/codename-kaiju/place', self.looks_at(LIST, '0.1.2'))
        os.remove(path)
        os.rmdir(os.path.dirname(path))
        self.assertNotIn('/etc/codename-kaiju/place', self.looks_at(LIST, '0.1.2'))
        os.symlink(os.path.dirname(target), os.path.dirname(path))
        os.rename(target, os.path.join(os.path.dirname(target), 'place'))
        self.assertIn('/etc/codename-kaiju/place', self.looks_at(LIST, '0.1.2'))


class TheDownload(unittest.TestCase):
    def test_it_stops_at_the_most_bytes_asked_for_and_an_answer_that_is_not_http_is_unreachable(self):
        for answer, found in ((b'HTTP/1.0 200 OK\r\n\r\n0123456789', b'01234'), (b'SSH-2.0-what\r\n', None)):
            with socket.create_server(('127.0.0.1', 0)) as server:
                def serve():
                    with server.accept()[0] as c:
                        c.recv(4096)
                        c.sendall(answer)
                thread = threading.Thread(target=serve)
                thread.start()
                url = f'http://127.0.0.1:{server.getsockname()[1]}/'
                try:
                    if found:
                        self.assertEqual(codename_kaiju.Laptop().download(url, 5, 5), found)
                    else:
                        with self.assertRaises(codename_kaiju.Unreachable):
                            codename_kaiju.Laptop().download(url, 5, 5)
                finally:
                    thread.join()


if __name__ == '__main__':
    unittest.main()
