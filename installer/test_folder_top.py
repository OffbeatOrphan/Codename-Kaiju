"""Tests that the program opens ~/codename-kaiju and what is in it down from the home folder, without following a link
at the folder's own name: where it reads a copy for the way back, checks the settings files, looks for the copy to put
back, puts it back, and says the way back after an install. On test_update.py's stand-in computer; a home folder that is
itself reached through a link keeps working.
    python3 -I -m unittest discover -s installer -p 'test_folder_top.py'
"""
import contextlib
import io
import os
import shutil
import tempfile
import unittest
from unittest import mock

import codename_kaiju
import test_install
from test_update import Update

NAME = Update.COPY_BEFORE  # the copy the update from 0.1.0 made: the one the way back leads to
GOOD = '{"indexers": []}'


class FolderTop(Update):
    """~/codename-kaiju with the copy NAME in it, and a folder elsewhere that holds the same names with other content."""

    def setUp(self):
        super().setUp()
        self.elsewhere = os.path.join(self.home, 'elsewhere')
        for name, text in (('config/config.json', GOOD), ('config/users.json', '{"users": []}'),
                           (f'copies/{NAME}/config/config.json', '{"indexers": [], "from": "elsewhere"}'),
                           (f'copies/{NAME}/altmount/altmount.db', 'from elsewhere'),
                           (f'copies/.{NAME}.part/half', 'from elsewhere')):
            path = os.path.join(self.elsewhere, name)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, 'w') as f:
                f.write(text)
        self.mine(f'copies/{NAME}/config/config.json', '{"indexers": [], "from": "the copy"}')
        self.mine(f'copies/{NAME}/altmount/altmount.db', 'of the copy')
        self.moved = self.folder + '-moved'

    def link_in_its_place(self):
        """The folder is moved away, and a link to the one elsewhere is left under its name."""
        os.rename(self.folder, self.moved)
        os.symlink(self.elsewhere, self.folder)

    def update(self, folder=None):
        folder = folder or self.folder
        return codename_kaiju.Update(self.laptop, folder, 1400, {'from': '0.1.1', 'to': '0.1.2'},
                                     codename_kaiju.Alive(self.laptop, folder), quiet=True)

    def quietly(self, do):
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            return do()


class ALinkAtTheFolder(FolderTop):
    def test_the_way_back_names_no_copy_behind_it(self):
        self.assertEqual(codename_kaiju.way_back(self.laptop, self.folder), ('0.1.0', NAME))
        self.link_in_its_place()
        self.assertEqual(codename_kaiju.way_back(self.laptop, self.folder), ('0.1.0', None))

    def test_settings_files_behind_it_are_not_the_ones_checked(self):
        update = self.update()
        for copy in (None, NAME):
            with self.subTest(copy=copy):
                update.files_are_whole(copy)
        self.link_in_its_place()
        for copy in (None, NAME):
            with self.subTest(copy=copy):
                with self.assertRaises(codename_kaiju.Stop) as stopped:
                    update.files_are_whole(copy)
                self.assertIn("can't be read", str(stopped.exception))

    def test_a_copy_behind_it_is_none_and_nothing_there_is_removed(self):
        update = self.update()
        self.assertTrue(update.has_copy(NAME))
        self.link_in_its_place()
        self.assertFalse(update.has_copy(NAME))
        self.assertEqual(test_install.snapshot(os.path.join(self.elsewhere, 'copies', f'.{NAME}.part')), {'half': 'from elsewhere'})

    def test_one_left_while_the_settings_are_put_back_changes_nothing_the_copy_put_back_is_the_folders_own(self):
        update, real, elsewhere = self.update(), codename_kaiju.users_folder, test_install.snapshot(self.elsewhere)
        test = self

        class then_a_link:
            def __init__(self, *args):
                self.opened = real(*args)

            def __enter__(self):
                fd = self.opened.__enter__()
                test.link_in_its_place()  # between the folder's opening and the copies'
                return fd

            def __exit__(self, *args):
                return self.opened.__exit__(*args)

        with mock.patch.object(codename_kaiju, 'users_folder', then_a_link):
            self.quietly(lambda: update.put_settings_back(NAME))
        back = test_install.snapshot(self.moved)
        self.assertEqual((back['config/config.json'], back['altmount/altmount.db']), ('{"indexers": [], "from": "the copy"}', 'of the copy'))
        self.assertEqual(test_install.snapshot(self.elsewhere), elsewhere)

    def test_one_left_once_an_install_copied_the_settings_stops_it_and_its_way_back_is_not_read_there(self):
        owner, real = codename_kaiju.Owner('me', 1234, 1235, self.home), codename_kaiju.make_copy
        shutil.rmtree(os.path.join(self.elsewhere, 'copies'))

        def then_a_link(laptop, owner, name, *more):
            names = real(laptop, owner, name, *more)
            os.makedirs(os.path.join(self.elsewhere, 'copies', name, 'only-elsewhere'))
            self.link_in_its_place()
            return names

        with mock.patch.object(codename_kaiju, 'make_copy', then_a_link), self.assertRaises(codename_kaiju.Stop) as stopped:
            self.quietly(lambda: codename_kaiju.copy_settings(self.laptop, owner, 'v0.1.2'))
        self.assertIn('is a link or a file, not a folder', str(stopped.exception))


class AHomeFolderReachedThroughALink(FolderTop):
    """As on a computer whose /home/<name> is a link to another disk: the folder is the same one, by another path."""

    def setUp(self):
        super().setUp()
        self.links = tempfile.mkdtemp(prefix='ck-links-')
        self.addCleanup(shutil.rmtree, self.links)
        self.linked_home = os.path.join(self.links, 'me')
        os.symlink(self.home, self.linked_home)
        self.linked = os.path.join(self.linked_home, 'codename-kaiju')

    def test_the_way_back_the_checks_and_the_putting_back_work_as_by_the_plain_path(self):
        self.assertEqual(codename_kaiju.way_back(self.laptop, self.linked), ('0.1.0', NAME))
        update = self.update(self.linked)
        for copy in (None, NAME):
            update.files_are_whole(copy)
        self.assertTrue(update.has_copy(NAME))
        self.laptop.user = lambda name: (1234, 1235, self.linked_home)
        self.quietly(lambda: update.put_settings_back(NAME))
        back = test_install.snapshot(self.folder)
        self.assertEqual((back['config/config.json'], back['altmount/altmount.db']), ('{"indexers": [], "from": "the copy"}', 'of the copy'))

    def test_an_install_over_kept_settings_copies_them_and_says_the_way_back(self):
        owner = codename_kaiju.Owner('me', 1234, 1235, self.linked_home)
        words = self.quietly(lambda: codename_kaiju.copy_settings(self.laptop, owner, 'v0.1.2'))
        made = sorted(n for n in os.listdir(os.path.join(self.folder, 'copies')) if n != NAME)
        self.assertEqual(len(made), 1)
        self.assertIn(f'copies/{made[0]}/config', words)
        self.assertIn(self.linked, words)


if __name__ == '__main__':
    unittest.main()
