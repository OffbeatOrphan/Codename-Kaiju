"""Tests for the owner's signature on a Version, as a computer checks it: `rescue.py check`
is run the way the Kaiju Version Helper runs it, and `signed` is asked the way the rescue program asks it.

Every key here is a throwaway, made by the test. For other tests: ThrowawayKey signs, and `rescue_program`
gives rescue.py's text with throwaway keys in place of the owner's, to be written into a stand-in computer.
    python3 -I -m unittest discover -s installer -p 'test_signature.py'
"""
import base64
import contextlib
import io
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import rescue

HERE = os.path.dirname(os.path.abspath(__file__))
VERSION_FILE = b'{\n  "version": "0.1.2",\n  "commit": "' + b'c' * 40 + b'"\n}\n'


class ThrowawayKey:
    """A key of the test's own, unlocked and held in memory: `public` as KEYS holds it, and `sign`."""

    def __init__(self, algorithm='ED25519'):
        self.private = subprocess.run(['openssl', 'genpkey', '-algorithm', algorithm], check=True, capture_output=True).stdout
        der = subprocess.run(['openssl', 'pkey', '-pubout', '-outform', 'DER'], input=self.private, check=True,
                             capture_output=True).stdout
        self.public = base64.b64encode(der).decode()

    def sign(self, data):
        with tempfile.TemporaryDirectory(prefix='ck-sign-') as folder:
            for name, content in (('key', self.private), ('data', data)):
                with open(os.path.join(folder, name), 'wb') as f:
                    f.write(content)
            return subprocess.run(['openssl', 'pkeyutl', '-sign', '-rawin', '-inkey', 'key', '-in', 'data'], cwd=folder,
                                  check=True, capture_output=True).stdout


def rescue_program(*keys):
    """rescue.py's text with the public keys `keys` in place of the owner's."""
    with open(os.path.join(HERE, 'rescue.py')) as f:
        text, times = re.subn(r'(?ms)^KEYS = \(.*?^\)$', lambda _: f'KEYS = {tuple(keys)!r}', f.read())
    assert times == 1, 'rescue.py has no one list `KEYS = (` ... `)`'
    return text


class CheckTest(unittest.TestCase):
    """`rescue.py check <Version file> <signature file>` ends 0 only when the signature is right."""

    @classmethod
    def setUpClass(cls):
        cls.main, cls.spare, cls.stranger = ThrowawayKey(), ThrowawayKey(), ThrowawayKey()

    def setUp(self):
        self.folder = tempfile.mkdtemp(prefix='ck-signature-')
        self.addCleanup(shutil.rmtree, self.folder, True)

    def check(self, version_file, signature, keys=None, env=None):
        """The command's end, run on these two files' contents (None: no such file) with the main and the spare key in."""
        keys = (self.main.public, self.spare.public) if keys is None else keys
        for name, content in (('rescue.py', rescue_program(*keys).encode()), ('version', version_file), ('sig', signature)):
            if content is not None:
                with open(os.path.join(self.folder, name), 'wb') as f:
                    f.write(content)
        return subprocess.run([sys.executable, '-I', 'rescue.py', 'check', 'version', 'sig'], cwd=self.folder, env=env,
                              capture_output=True, text=True, timeout=60)

    def refused(self, *args, **more):
        r = self.check(*args, **more)
        self.assertEqual(r.returncode, 1, r)
        self.assertNotIn('Traceback', r.stderr)
        self.assertTrue(r.stderr.strip(), 'it says nothing')

    def test_either_key_is_right(self):
        for key in (self.main, self.spare):
            r = self.check(VERSION_FILE, key.sign(VERSION_FILE))
            self.assertEqual(r.returncode, 0, r)

    def test_another_key_is_refused(self):
        self.refused(VERSION_FILE, self.stranger.sign(VERSION_FILE))

    def test_one_changed_byte_is_refused(self):
        self.refused(VERSION_FILE.replace(b'0.1.2', b'0.1.3'), self.main.sign(VERSION_FILE))
        self.refused(VERSION_FILE + b'\n', self.main.sign(VERSION_FILE))

    def test_a_missing_empty_or_cut_signature_is_refused(self):
        right = self.main.sign(VERSION_FILE)
        for signature in (None, b'', right[:-1], right + b'\n', b'\0' * 64):
            self.refused(VERSION_FILE, signature)

    def test_a_missing_version_file_is_refused(self):
        self.refused(None, self.main.sign(VERSION_FILE))

    def test_a_version_file_far_too_big_is_refused(self):
        big = b' ' * (rescue.BIGGEST + 1)
        self.refused(big, self.main.sign(big))

    def test_with_no_keys_in_everything_is_refused(self):
        self.refused(VERSION_FILE, self.main.sign(VERSION_FILE), keys=())

    def test_a_key_that_cannot_be_read_does_not_spoil_the_other(self):
        for broken in ('', 'not a key', 'é'):
            r = self.check(VERSION_FILE, self.spare.sign(VERSION_FILE), keys=(broken, self.spare.public))
            self.assertEqual(r.returncode, 0, r)
            self.refused(VERSION_FILE, self.stranger.sign(VERSION_FILE), keys=(broken, self.spare.public))

    def test_the_callers_environment_changes_nothing(self):
        """Another openssl first on PATH, or a settings file of the caller's, is not what checks the signature."""
        yes = os.path.join(self.folder, 'openssl')
        with open(yes, 'w') as f:
            f.write('#!/bin/sh\nexit 0\n')
        os.chmod(yes, 0o755)
        env = {'PATH': self.folder + ':/usr/bin:/bin', 'OPENSSL_CONF': '/nowhere'}
        self.refused(VERSION_FILE, self.stranger.sign(VERSION_FILE), env=env)
        self.assertEqual(self.check(VERSION_FILE, self.main.sign(VERSION_FILE), env=env).returncode, 0)

    def test_an_openssl_that_cannot_check_is_said_and_not_called_a_wrong_signature(self):
        """OpenSSL 1.1.1, as on Ubuntu 20.04, knows no -rawin."""
        for version, words in (('OpenSSL 1.1.1f  31 Mar 2020', 'Not checked'), ('OpenSSL 3.0.13 30 Jan 2024', 'Not signed')):
            old = os.path.join(self.folder, 'old-openssl')
            with open(old, 'w') as f:
                f.write(f'#!/bin/sh\n[ "$1" = version ] && echo "{version}" && exit 0\necho "unknown option" >&2\nexit 1\n')
            os.chmod(old, 0o755)
            with mock.patch.object(rescue, 'OPENSSL', old), contextlib.redirect_stderr(io.StringIO()) as said:
                for name in ('version', 'sig'):
                    with open(os.path.join(self.folder, name), 'wb') as f:
                        f.write(b'x' * 64)
                self.assertEqual(rescue.check(*(os.path.join(self.folder, n) for n in ('version', 'sig'))), 1)
            self.assertIn(words, said.getvalue())

    def test_without_its_two_files_it_refuses(self):
        for args in ([], ['check'], ['check', 'version'], ['check', 'a', 'b', 'c'], ['what']):
            r = subprocess.run([sys.executable, '-I', os.path.join(HERE, 'rescue.py'), *args], capture_output=True, text=True)
            self.assertEqual(r.returncode, 2, (args, r))


class SignedTest(unittest.TestCase):
    """`signed(version_file, signature, keys)`: the same question, on bytes already read."""

    def test_only_a_right_signature_is_signed(self):
        key, other = ThrowawayKey(), ThrowawayKey()
        self.assertIs(rescue.signed(VERSION_FILE, key.sign(VERSION_FILE), [key.public]), True)
        self.assertIs(rescue.signed(VERSION_FILE, other.sign(VERSION_FILE), [key.public]), False)

    def test_a_laptop_that_cannot_check_takes_nothing(self):
        key = ThrowawayKey()
        signature = key.sign(VERSION_FILE)
        with mock.patch.object(rescue, 'OPENSSL', '/nowhere/openssl'):
            self.assertIs(rescue.signed(VERSION_FILE, signature, [key.public]), False)


if __name__ == '__main__':
    unittest.main()
