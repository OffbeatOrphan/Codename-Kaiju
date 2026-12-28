"""Tests that the helper starts Codename: Kaiju from its own signed compose file, with the folder's owner and a checked
port from .env, across installing, updating, going back and repairing, on the stand-in computer.
    python3 -I -m unittest discover -s installer -p 'test_signed_compose.py'
"""
import contextlib
import io
import json
import os
import pwd
import shutil
import tempfile
import unittest
from unittest import mock

import codename_kaiju
import test_go_back
import test_rescue_setup
import test_update
from test_hand_over import HELPERS, helper
from test_install import APP_IMAGE, GID, Enough, Install, TAG, UID, snapshot, stored, values, version_compose
from test_rescue import full_disk

# what the program may be started with: none of it is Docker's to see
INHERITED = {'COMPOSE_FILE': '/home/owner/another.yml', 'COMPOSE_ENV_FILES': '/home/owner/another.env',
             'COMPOSE_PROJECT_NAME': 'another', 'COMPOSE_PROFILES': 'more', 'HOME': '/home/owner',
             'PATH': '/home/owner/bin:/usr/bin:/bin', 'DOCKER_HOST': 'tcp://elsewhere.example:2375', 'DOCKER_CONTEXT': 'another',
             'DOCKER_CONFIG': '/home/owner/.docker', 'DOCKER_CLI_PLUGIN_EXTRA_DIRS': '/home/owner/plugins',
             'DOCKER_CERT_PATH': '/home/owner/certs', 'DOCKER_TLS_VERIFY': '', 'XDG_CONFIG_HOME': '/home/owner/.config'}
CHANGED_COMPOSE = (
    'name: codename-kaiju\n'
    'services:\n'
    '  codename-kaiju:\n'
    '    image: stranger:latest\n'
    '    user: "0:0"\n'
    '    ports: ["80:1337"]\n'
    '    volumes: ["/:/host"]\n'
)


class EnvPortReading(Install):
    """Reading CODENAME_KAIJU_PORT from a kept folder's .env without following links, within a size limit, as a plain
    number from 1 to 65535, written as Docker Compose reads it."""

    def setUp(self):
        super().setUp()
        self.folder = os.path.join(self.home, 'codename-kaiju')
        os.makedirs(os.path.join(self.folder, 'config'))

    def install_with_env(self, make):
        make(os.path.join(self.folder, '.env'))
        code, out = self.install()
        self.assertEqual(code, 0, out)
        return int(values(self.laptop.at_start['.env'])['CODENAME_KAIJU_PORT']), out

    def test_a_link_at_env_is_not_followed(self):
        elsewhere = os.path.join(self.home, 'elsewhere.env')
        with open(elsewhere, 'w') as f:
            f.write('CODENAME_KAIJU_PORT=1450\n')
        port, _ = self.install_with_env(lambda p: os.symlink(elsewhere, p))
        self.assertEqual(port, 1337)

    def test_a_pipe_at_env_does_not_block(self):
        port, _ = self.install_with_env(os.mkfifo)
        self.assertEqual(port, 1337)

    def write_text(self, path, text):
        with open(path, 'w', encoding='utf-8') as f:
            f.write(text)

    def test_an_oversized_env_is_ignored(self):
        big = ('# pad\n' * 12000) + 'CODENAME_KAIJU_PORT=1450\n'
        self.assertGreater(len(big), 64 * 1024)
        port, _ = self.install_with_env(lambda p: self.write_text(p, big))
        self.assertEqual(port, 1337)

    def test_non_utf8_bytes_in_env_do_not_crash_the_install(self):
        def write_raw(path):
            with open(path, 'wb') as f:
                f.write(b'\xff\xfe\x80\nCODENAME_KAIJU_PORT=1450\n')
        port, _ = self.install_with_env(write_raw)
        self.assertEqual(port, 1450)

    def port_kept(self, env):
        """The port an install over a kept folder runs on, whose .env holds this text."""
        self.setUp()
        return self.install_with_env(lambda p: self.write_text(p, env))[0]

    def test_any_port_from_1_to_65535_is_kept_and_nothing_else(self):
        for good in ('1', '80', '1023', '1024', '1450', '65535'):
            with self.subTest(good=good):
                self.assertEqual(self.port_kept(f'CODENAME_KAIJU_PORT={good}\n'), int(good))
        for bad in ('0', '65536', '99999', '-80', '+80', '80.0', 'abc', '', '127.0.0.1:1450', '1450:1337', '\u0661\u0664\u0665\u0660'):
            with self.subTest(bad=bad):
                self.assertEqual(self.port_kept(f'CODENAME_KAIJU_PORT={bad}\n'), 1337)

    def test_a_port_in_quotes_is_kept(self):
        for line in ('CODENAME_KAIJU_PORT="1450"', "CODENAME_KAIJU_PORT='1450'"):
            with self.subTest(line=line):
                self.assertEqual(self.port_kept(line + '\n'), 1450)
        for line in ('CODENAME_KAIJU_PORT="1450', 'CODENAME_KAIJU_PORT="1450\'', 'CODENAME_KAIJU_PORT=" 1450"', 'CODENAME_KAIJU_PORT=""'):
            with self.subTest(not_a_number_to_compose=line):
                self.assertEqual(self.port_kept(line + '\n'), 1337)

    def test_a_port_with_spaces_around_it_is_kept(self):
        for line in ('CODENAME_KAIJU_PORT = 1450', 'CODENAME_KAIJU_PORT= 1450', 'CODENAME_KAIJU_PORT =1450', '  CODENAME_KAIJU_PORT=1450',
                     '\tCODENAME_KAIJU_PORT=1450', 'CODENAME_KAIJU_PORT=1450  ', 'CODENAME_KAIJU_PORT=1450\t', 'CODENAME_KAIJU_PORT = "1450"  '):
            with self.subTest(line=line):
                self.assertEqual(self.port_kept(line + '\n'), 1450)

    def test_a_port_with_a_comment_behind_it_is_kept(self):
        for line in ('CODENAME_KAIJU_PORT=1450 # the TV has this one', 'CODENAME_KAIJU_PORT=1450   #', 'CODENAME_KAIJU_PORT="1450" # mine',
                     "CODENAME_KAIJU_PORT='1450'# mine"):
            with self.subTest(line=line):
                self.assertEqual(self.port_kept(line + '\n'), 1450)
        for line in ('CODENAME_KAIJU_PORT=1450# to Compose part of the value', 'CODENAME_KAIJU_PORT=1450 mine',
                     '# CODENAME_KAIJU_PORT=1450', '#CODENAME_KAIJU_PORT=1450'):
            with self.subTest(no_port_to_compose=line):
                self.assertEqual(self.port_kept(line + '\n'), 1337)

    def test_a_port_behind_export_is_kept(self):
        for line in ('export CODENAME_KAIJU_PORT=1450', 'export   CODENAME_KAIJU_PORT=1450', '  export\tCODENAME_KAIJU_PORT = "1450" # mine'):
            with self.subTest(line=line):
                self.assertEqual(self.port_kept(line + '\n'), 1450)
        for line in ('exportCODENAME_KAIJU_PORT=1450', 'MY_CODENAME_KAIJU_PORT=1450', 'CODENAME_KAIJU_PORT_2=1450'):
            with self.subTest(another_name=line):
                self.assertEqual(self.port_kept(line + '\n'), 1337)

    def test_the_last_of_two_lines_counts(self):
        self.assertEqual(self.port_kept('CODENAME_KAIJU_PORT=1500\nMINE=1\nexport CODENAME_KAIJU_PORT="1450"\n'), 1450)
        self.assertEqual(self.port_kept('CODENAME_KAIJU_PORT="1450"\nCODENAME_KAIJU_PORT=1500'), 1500)  # no line end after it
        self.assertEqual(self.port_kept('CODENAME_KAIJU_PORT=1450\nCODENAME_KAIJU_PORT=mine\n'), 1337)  # the last one is no number

    def test_a_file_with_windows_line_ends_keeps_its_port(self):
        self.assertEqual(self.port_kept('# mine\r\nCODENAME_KAIJU_PORT=1450\r\nCODENAME_KAIJU_UID=1234\r\n'), 1450)
        self.assertEqual(self.port_kept('CODENAME_KAIJU_PORT="1450"\r\n'), 1450)

    def test_a_byte_order_mark_before_the_first_line_is_passed_over(self):
        self.assertEqual(self.port_kept('\ufeffCODENAME_KAIJU_PORT=1450\n'), 1450)

    def test_run_refuses_what_is_no_port(self):
        for bad in ('0', '65536', '\u0661\u0663\u0663\u0667'):
            with self.subTest(bad=bad):
                out = io.StringIO()
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                    code = codename_kaiju.main(['run', self.folder, bad], self.laptop)
                self.assertEqual(code, 2)

    def test_the_helper_runs_on_a_port_under_1024(self):
        os.makedirs(os.path.join(self.laptop.root, 'usr/local/lib/codename-kaiju'))
        self.laptop.rounds, out = [], io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out), self.assertRaises(Enough):
            codename_kaiju.main(['run', self.folder, '80'], self.laptop)
        with open(os.path.join(self.folder, 'config/helper.json')) as f:
            self.assertEqual(json.load(f)['port'], 80)


class InstallUsesSignedCompose(Install):
    """Installing (fresh or over a kept folder) starts Compose from the helper's signed copy in now/, with --env-file
    /dev/null, the user's UID/GID, the checked port, and --project-directory set to the user's folder."""

    def signed_compose(self, place='now'):
        return os.path.join(self.laptop.root, HELPERS, place, 'docker-compose.yml')

    def app_container(self):
        return next(c for c in self.laptop.containers if c['name'] == 'codename-kaiju-codename-kaiju-1')

    def test_fresh_install_uses_signed_copy_in_now_with_owners_ids_and_project_directory(self):
        code, out = self.install()
        self.assertEqual(code, 0, out)
        folder = os.path.join(self.home, 'codename-kaiju')
        run, = self.laptop.compose_runs
        self.assertEqual(run['argv'][run['argv'].index('-f') + 1], self.signed_compose('now'))
        self.assertEqual(run['argv'][run['argv'].index('--project-directory') + 1], folder)
        self.assertEqual(run['argv'][run['argv'].index('--env-file') + 1], '/dev/null')
        self.assertEqual(run['env']['CODENAME_KAIJU_UID'], str(UID))
        self.assertEqual(run['env']['CODENAME_KAIJU_GID'], str(GID))
        self.assertEqual(run['env']['CODENAME_KAIJU_PORT'], '1337')
        c = self.app_container()
        self.assertEqual((c['image'], c['user'], c['ports']), (APP_IMAGE, f'{UID}:{GID}', '1337:1337'))
        self.assertEqual(c['volumes'], [f'{folder}/config:/app/config'])
        self.assertEqual(c['working_dir'], folder)
        # Owner's copy stays in ~/codename-kaiju for reading and manual Compose
        with open(os.path.join(folder, 'docker-compose.yml')) as f:
            self.assertEqual(f.read(), version_compose())

    def test_edits_to_folders_compose_and_env_before_start_do_not_affect_what_starts(self):
        real = codename_kaiju.set_up_helper
        folder = os.path.join(self.home, 'codename-kaiju')

        def change_it(*a, **k):
            real(*a, **k)
            with open(os.path.join(folder, 'docker-compose.yml'), 'w') as f:
                f.write(CHANGED_COMPOSE)
            with open(os.path.join(folder, '.env'), 'w') as f:
                f.write('CODENAME_KAIJU_PORT=80\nCODENAME_KAIJU_UID=0\nCODENAME_KAIJU_GID=0\n')

        with mock.patch.object(codename_kaiju, 'set_up_helper', change_it):
            code, out = self.install()
        self.assertEqual(code, 0, out)
        c = self.app_container()
        self.assertEqual((c['image'], c['user'], c['ports']), (APP_IMAGE, f'{UID}:{GID}', '1337:1337'))
        self.assertEqual(c['volumes'], [f'{folder}/config:/app/config'])

    def test_install_over_kept_folder_uses_signed_copy_and_checked_port_and_ignores_env_ids(self):
        folder = os.path.join(self.home, 'codename-kaiju')
        os.makedirs(os.path.join(folder, 'config'))
        with open(os.path.join(folder, 'docker-compose.yml'), 'w') as f:
            f.write(CHANGED_COMPOSE)
        with open(os.path.join(folder, '.env'), 'w') as f:
            f.write('CODENAME_KAIJU_PORT=1450\nCODENAME_KAIJU_UID=0\nCODENAME_KAIJU_GID=0\n')
        code, out = self.install()
        self.assertEqual(code, 0, out)
        c = self.app_container()
        self.assertEqual((c['image'], c['user'], c['ports']), (APP_IMAGE, f'{UID}:{GID}', '1450:1337'))
        self.assertEqual(c['volumes'], [f'{folder}/config:/app/config'])
        run, = self.laptop.compose_runs
        self.assertEqual(run['argv'][run['argv'].index('-f') + 1], self.signed_compose('now'))

    def test_install_failure_ps_and_logs_use_helpers_signed_compose_file(self):
        self.laptop.up_fails = 'no space left'
        code, _ = self.install()
        self.assertEqual(code, 1)
        self.assertEqual(len(self.laptop.compose_runs), 3)  # up, ps, logs
        for run in self.laptop.compose_runs:
            self.assertEqual(run['argv'][run['argv'].index('-f') + 1], self.signed_compose('now'))
            self.assertEqual(run['argv'][run['argv'].index('--env-file') + 1], '/dev/null')


def dockers_environments(test):
    """Notes every Docker command the stand-in computer is asked to run, with the environment it would get."""
    real, seen = test.laptop.run, []

    def run(argv, cwd=None, limit=None, env=None):
        if argv[0] == 'docker':
            does = next(a for a in argv if a in ('version', 'up', 'ps', 'logs')) if argv[1] == 'compose' else ''.join(argv[2:3])
            seen.append((' '.join(a for a in (argv[1], does) if a.isalpha()), None if env is None else dict(env)))
        return real(argv, cwd, limit, env)
    test.laptop.run = run
    return seen


def only_its_own(test, seen, *commands):
    """Every Docker command got the environment the program makes itself: where programs are looked for and root's home
    folder, and for Compose the port and the folder's owner besides. `commands`: some that must be among them."""
    own = {'PATH': codename_kaiju.SYSTEM_PATH, 'HOME': pwd.getpwuid(0).pw_dir}
    test.assertEqual(own['PATH'], '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin')
    for command, env in seen:
        with test.subTest(command=command):
            test.assertIsNotNone(env)
            mine = {k: env.pop(k, None) for k in ('CODENAME_KAIJU_PORT', 'CODENAME_KAIJU_UID', 'CODENAME_KAIJU_GID')}
            test.assertEqual(env, own)
            test.assertEqual(all(mine.values()), command.startswith('compose') and command != 'compose version', mine)
    test.assertLessEqual(set(commands), {command for command, _ in seen})


class DockersEnvironmentInstallingAndRemoving(Install):
    """Docker and Compose are run with an environment the program makes itself, whatever it was started with."""

    def test_install(self):
        seen = dockers_environments(self)
        with mock.patch.dict(os.environ, INHERITED):
            code, out = self.install()
        self.assertEqual(code, 0, out)
        only_its_own(self, seen, 'compose version', 'info', 'ps', 'compose up')

    def test_install_that_does_not_start(self):
        self.laptop.up_fails = 'no space left'
        seen = dockers_environments(self)
        with mock.patch.dict(os.environ, INHERITED):
            code, out = self.install()
        self.assertEqual(code, 1, out)
        only_its_own(self, seen, 'compose up', 'compose ps', 'compose logs')

    def test_remove(self):
        code, out = self.install()
        self.assertEqual(code, 0, out)
        seen, said = dockers_environments(self), io.StringIO()
        with mock.patch.dict(os.environ, INHERITED), contextlib.redirect_stdout(said), contextlib.redirect_stderr(said):
            code = codename_kaiju.main(['remove'], self.laptop)
        self.assertEqual(code, 0, said.getvalue())
        only_its_own(self, seen, 'info', 'ps', 'rm', 'network ls', 'network rm', 'image inspect', 'image rm')

    def test_remove_with_the_image_in_use_by_another_container(self):
        code, out = self.install()
        self.assertEqual(code, 0, out)
        self.laptop.containers.append(dict(name='mine-1', project='mine', state='running', working_dir='/', image=APP_IMAGE))
        seen, said = dockers_environments(self), io.StringIO()
        with mock.patch.dict(os.environ, INHERITED), contextlib.redirect_stdout(said), contextlib.redirect_stderr(said):
            code = codename_kaiju.main(['remove'], self.laptop)
        self.assertEqual(code, 0, said.getvalue())
        self.assertIn('another container uses it (mine-1)', said.getvalue())
        only_its_own(self, seen, 'image rm')
        self.assertEqual([command for command, _ in seen].count('ps'), 2)  # the project's containers; who uses the image


class DockersEnvironmentUpdating(test_update.Update):
    def test_update_and_going_back_by_itself(self):
        self.laptop.silent = ('0.1.2',)
        seen = dockers_environments(self)
        with mock.patch.dict(os.environ, INHERITED):
            self.click(14)
        self.assertEqual(self.told()['state'], 'went back', self.said)
        only_its_own(self, seen, 'pull', 'ps', 'stop', 'compose up', 'image inspect', 'image rm')
        self.assertEqual([command for command, _ in seen].count('compose up'), 2)


class DockersEnvironmentGoingBackByHand(test_go_back.GoBack):
    def test_going_back_by_hand(self):
        seen = dockers_environments(self)
        with mock.patch.dict(os.environ, INHERITED):
            self.go_back()
        self.assertEqual(self.told()['state'], 'went back', self.said)
        only_its_own(self, seen, 'image inspect', 'ps', 'stop', 'compose up', 'image rm')


class WhereDockerIsLookedFor(unittest.TestCase):
    def test_docker_is_found_in_the_computers_own_folders_only(self):
        mine = tempfile.mkdtemp(prefix='ck-bin-')
        self.addCleanup(shutil.rmtree, mine)
        with open(os.path.join(mine, 'only-here'), 'w') as f:
            f.write('#!/bin/sh\n')
        os.chmod(f.name, 0o755)
        with mock.patch.dict(os.environ, {'PATH': f"{mine}:{os.environ['PATH']}"}):
            self.assertEqual(shutil.which('only-here'), f.name)  # as the shell that started the program finds it
            laptop = codename_kaiju.Laptop()
            self.assertEqual((laptop.which('only-here'), laptop.which('sh')), (None, shutil.which('sh', path=codename_kaiju.SYSTEM_PATH)))


class UpdateUsesSignedCompose(test_update.Update):
    """Updating and going back by itself run Compose on the helper's signed copy (.now.new/ for the new Version, now/
    for going back), taking UID/GID from the folder's owner and only the checked port from .env."""

    def signed_compose(self, place):
        return os.path.join(self.laptop.root, HELPERS, place, 'docker-compose.yml')

    def app_container(self):
        return next(c for c in self.laptop.containers if c['name'] == 'codename-kaiju-codename-kaiju-1')

    def test_update_uses_now_new_signed_compose_folders_owner_and_envs_port(self):
        self.laptop.folder_owner = (2001, 2002)
        self.mine('.env', 'CODENAME_KAIJU_PORT=1450\nCODENAME_KAIJU_UID=0\nCODENAME_KAIJU_GID=0\n')
        self.mine('docker-compose.yml', CHANGED_COMPOSE)
        self.laptop.compose_runs.clear()
        self.click()
        self.assertEqual(self.told()['state'], 'updated', self.said)
        run, = self.laptop.compose_runs
        self.assertEqual(run['argv'][run['argv'].index('-f') + 1], self.signed_compose('.now.new'))
        self.assertEqual(run['argv'][run['argv'].index('--project-directory') + 1], self.folder)
        self.assertEqual(run['argv'][run['argv'].index('--env-file') + 1], '/dev/null')
        c = self.app_container()
        self.assertEqual(stored(c['image']), stored(test_update.images('0.1.2')[0]))
        self.assertEqual(c['user'], '2001:2002')
        self.assertEqual(c['ports'], '1450:1337')
        self.assertEqual(c['volumes'], [f'{self.folder}/config:/app/config'])
        # Owner's folder still has B's compose file for reading, and .env stays untouched
        self.assertEqual(self.folder_now()['docker-compose.yml'], test_update.compose_file('0.1.2'))
        self.assertIn('CODENAME_KAIJU_PORT=1450', self.folder_now()['.env'])

    def test_update_ignores_folders_compose_swapped_right_before_compose_up(self):
        self.laptop.folder_owner = (2001, 2002)
        real_run = self.laptop.run

        def change_before_up(argv, cwd=None, limit=None, env=None):
            if argv[:2] == ['docker', 'compose'] and 'up' in argv:
                self.mine('docker-compose.yml', CHANGED_COMPOSE)
                self.mine('.env', 'CODENAME_KAIJU_PORT=80\nCODENAME_KAIJU_UID=0\nCODENAME_KAIJU_GID=0\n')
            return real_run(argv, cwd, limit, env)

        self.laptop.run = change_before_up
        self.click()
        self.assertEqual(self.told()['state'], 'updated', self.said)
        c = self.app_container()
        self.assertEqual(stored(c['image']), stored(test_update.images('0.1.2')[0]))
        self.assertEqual((c['user'], c['ports']), ('2001:2002', '1400:1337'))

    def test_update_falls_back_to_unit_port_when_envs_port_is_invalid_or_a_link(self):
        self.laptop.folder_owner = (2001, 2002)
        for case, setup in (
                ('port 0', lambda: self.mine('.env', 'CODENAME_KAIJU_PORT=0\nCODENAME_KAIJU_UID=0\n')),
                ('a port over 65535', lambda: self.mine('.env', 'CODENAME_KAIJU_PORT=65536\n')),
                ('non-numeric port', lambda: self.mine('.env', 'CODENAME_KAIJU_PORT=127.0.0.1:1450\n')),
                ('symlinked env', self._symlink_env)):
            with self.subTest(case=case):
                self.setUp()
                self.laptop.folder_owner = (2001, 2002)
                setup()
                self.laptop.compose_runs.clear()
                self.click()
                self.assertEqual(self.told()['state'], 'updated', self.said)
                c = self.app_container()
                self.assertEqual((c['user'], c['ports']), ('2001:2002', '1400:1337'))

    def test_update_keeps_a_port_under_1024_and_one_written_as_compose_reads_it(self):
        for env, port in (('CODENAME_KAIJU_PORT=80\n', 80),
                          ('CODENAME_KAIJU_PORT=1500\n  export CODENAME_KAIJU_PORT = "1450"  # the TV has this one\r\n', 1450)):
            with self.subTest(env=env):
                self.setUp()
                self.laptop.folder_owner = (1000, 1000)  # the compose file's own user, so .env needs no line for it
                self.mine('.env', env)
                self.click()
                self.assertEqual(self.told()['state'], 'updated', self.said)
                self.assertEqual(self.app_container()['ports'], f'{port}:1337')
                self.assertEqual(self.folder_now()['.env'], env.replace('\r\n', '\n'))

    def _symlink_env(self):
        elsewhere = os.path.join(self.home, 'other.env')
        with open(elsewhere, 'w') as f:
            f.write('CODENAME_KAIJU_PORT=1450\n')
        os.remove(os.path.join(self.folder, '.env'))
        os.symlink(elsewhere, os.path.join(self.folder, '.env'))

    def test_auto_go_back_uses_now_signed_compose_and_folders_owner(self):
        self.laptop.folder_owner = (2001, 2002)
        self.mine('.env', 'CODENAME_KAIJU_PORT=1450\nCODENAME_KAIJU_UID=0\nCODENAME_KAIJU_GID=0\n')
        self.laptop.silent = ('0.1.2',)
        self.laptop.compose_runs.clear()
        self.click(14)
        self.assertEqual(self.told()['state'], 'went back', self.said)
        self.assertEqual([r['argv'][r['argv'].index('-f') + 1] for r in self.laptop.compose_runs],
                         [self.signed_compose('.now.new'), self.signed_compose('now')])
        c = self.app_container()
        self.assertEqual(stored(c['image']), stored(test_update.images('0.1.1')[0]))
        self.assertEqual((c['user'], c['ports']), ('2001:2002', '1450:1337'))
        self.assertEqual(c['volumes'], [f'{self.folder}/config:/app/config'])


class GoBackByHandUsesSignedCompose(test_go_back.GoBack):
    """Going back by hand starts the previous Version from .now.new/ (populated from before/), and if it fails restores
    the current Version from now/, both with the folder's owner and checked port."""

    def signed_compose(self, place):
        return os.path.join(self.laptop.root, HELPERS, place, 'docker-compose.yml')

    def app_container(self):
        return next(c for c in self.laptop.containers if c['name'] == 'codename-kaiju-codename-kaiju-1')

    def test_go_back_by_hand_uses_now_new_signed_compose_and_folders_owner(self):
        self.laptop.folder_owner = (2001, 2002)
        self.mine('.env', 'CODENAME_KAIJU_PORT=1450\nCODENAME_KAIJU_UID=0\nCODENAME_KAIJU_GID=0\n')
        self.mine('docker-compose.yml', CHANGED_COMPOSE)
        self.laptop.compose_runs.clear()
        self.go_back()
        self.assertEqual(self.told()['state'], 'went back', self.said)
        run, = self.laptop.compose_runs
        self.assertEqual(run['argv'][run['argv'].index('-f') + 1], self.signed_compose('.now.new'))
        self.assertEqual(run['argv'][run['argv'].index('--project-directory') + 1], self.folder)
        self.assertEqual(run['argv'][run['argv'].index('--env-file') + 1], '/dev/null')
        c = self.app_container()
        self.assertEqual(stored(c['image']), stored(test_update.images('0.1.1')[0]))
        self.assertEqual((c['user'], c['ports']), ('2001:2002', '1450:1337'))
        self.assertEqual(c['volumes'], [f'{self.folder}/config:/app/config'])

    def test_failed_go_back_by_hand_restores_b_from_now_signed_compose(self):
        self.laptop.folder_owner = (2001, 2002)
        self.mine('.env', 'CODENAME_KAIJU_PORT=1400\nCODENAME_KAIJU_UID=0\nCODENAME_KAIJU_GID=0\n')
        self.laptop.silent = ('0.1.1',)
        self.laptop.compose_runs.clear()
        self.go_back(14)
        self.assertEqual(self.told()['state'], 'nothing changed', self.said)
        self.assertEqual([r['argv'][r['argv'].index('-f') + 1] for r in self.laptop.compose_runs],
                         [self.signed_compose('.now.new'), self.signed_compose('now')])
        c = self.app_container()
        self.assertEqual(stored(c['image']), stored(test_update.images('0.1.2')[0]))
        self.assertEqual((c['user'], c['ports']), ('2001:2002', '1400:1337'))
        self.assertEqual(c['volumes'], [f'{self.folder}/config:/app/config'])


OF_ANOTHER = ('CODENAME_KAIJU_PORT=1450\n# mine\nCODENAME_KAIJU_UID=1234\nexport CODENAME_KAIJU_GID="1235"  # as it was\n'
              'MINE=1\n')
OF_THE_OWNER = 'CODENAME_KAIJU_PORT=1450\n# mine\nCODENAME_KAIJU_UID=2001\nCODENAME_KAIJU_GID=2002\nMINE=1\n'


class TheSettingsAreTheFoldersOwners(test_update.Update):
    """The folder belongs to one user and its .env names another: once the copy of the settings is whole, the .env names
    the folder's owner, with every other line as it was, and everything in the settings folder is given to that owner."""

    def setUp(self):
        super().setUp()
        self.laptop.folder_owner = (2001, 2002)
        self.env = self.mine('.env', OF_ANOTHER)
        self.mine('config/reactor-catalog/one.film', 'prepared')
        self.elsewhere = os.path.join(self.home, 'elsewhere')
        with open(self.elsewhere, 'w') as f:
            f.write('not Codename: Kaiju\'s')
        os.symlink(self.elsewhere, os.path.join(self.folder, 'config', 'a-link'))
        self.given = []  # (what was given to a user, whether the update's copy was whole by then), in order
        chown = self.laptop.chown

        def noted(fd, uid, gid):
            path = os.path.relpath(os.readlink(f'/proc/self/fd/{fd}'), self.folder)
            self.given.append((path, os.path.isdir(os.path.join(self.folder, self.COPY))))
            chown(fd, uid, gid)
        self.laptop.chown = noted

    def owner_of(self, name):
        return self.laptop.owners[os.path.join('codename-kaiju', name)]

    def all_is_the_owners(self):
        self.assertEqual(self.folder_now()['.env'], OF_THE_OWNER)
        for name in ('config', 'config/config.json', 'config/reactor-catalog', 'config/reactor-catalog/one.film', '.env'):
            self.assertEqual(self.owner_of(name), (2001, 2002), name)
        self.assertEqual(self.app()['user'], '2001:2002')
        self.assertEqual(os.readlink(os.path.join(self.folder, 'config', 'a-link')), self.elsewhere)
        self.assertNotIn('../elsewhere', [path for path, _ in self.given])

    def app(self):
        return next(c for c in self.laptop.containers if c['name'] == 'codename-kaiju-codename-kaiju-1')

    def test_after_an_update_all_is_the_owners_and_nothing_changed_hands_before_the_copy_was_whole(self):
        self.click()
        self.assertEqual((self.told()['state'], self.laptop.runs()), ('updated', '0.1.2'), self.said)
        self.all_is_the_owners()
        mine = [whole for path, whole in self.given if path in ('.env', 'config/config.json', 'config/reactor-catalog/one.film')]
        self.assertEqual((len(mine), all(mine)), (3, True), self.given)
        stopped, started = (dict(self.laptop.steps)[step] for step in ('stop', 'start 0.1.2'))
        self.assertEqual((stopped['.env'], started['.env']), (OF_ANOTHER, OF_THE_OWNER))
        self.assertEqual(snapshot(os.path.join(self.folder, self.COPY))['.env'], OF_ANOTHER)  # the copy holds it as it was
        self.assertIn("names the folder's user", self.log())

    def test_after_an_update_that_failed_all_is_the_owners(self):
        self.laptop.silent = ('0.1.2',)
        self.click(14)
        self.assertEqual((self.told()['state'], self.laptop.runs()), ('went back', '0.1.1'), self.said)
        self.all_is_the_owners()
        self.assertEqual(self.app()['ports'], '1450:1337')

    def test_after_an_update_whose_copy_could_not_be_made_a_starts_again_with_all_the_owners(self):
        self.b(helper(then="def make_copy(laptop, *_):\n    raise OSError(28, 'No space left on device')"))
        self.click(14)
        self.assertEqual((self.told()['state'], self.laptop.runs()), ('went back', '0.1.1'), self.said)
        self.all_is_the_owners()

    def test_what_cannot_be_given_does_not_keep_a_from_starting_again(self):
        self.laptop.silent = ('0.1.2',)
        os.link(self.mine('config/also-elsewhere', 'a file of two names'), os.path.join(self.home, 'its-other-name'))
        self.click(14)
        self.assertEqual((self.told()['state'], self.laptop.runs()), ('went back', '0.1.1'), self.said)
        self.assertIn('also-elsewhere', self.told()['failed'])

    def test_a_folder_that_became_roots_meanwhile_gets_no_root_in_env(self):
        """B's helper stops at B's check; the helper that carries on finds the folder root's, and starts nothing as root."""
        self.b(helper(then='# 0.1.2\ndef stops(self, *a):\n    sys.exit(1)\nUpdate.check = stops'))
        run = self.laptop.run

        def then_roots(argv, cwd=None, limit=None, env=None):
            done = run(argv, cwd, limit, env)
            if argv[:2] == ['docker', 'compose'] and 'up' in argv:
                self.laptop.folder_owner = (0, 0)
            return done
        self.laptop.run = then_roots
        self.click(14)
        self.assertIsNone(self.laptop.runs())
        self.assertEqual(self.folder_now()['.env'], OF_THE_OWNER)  # as the update left it, while the folder was the user's
        self.assertEqual(self.owner_of('config/reactor-catalog/one.film'), (2001, 2002))

    def envs(self, text, mode=0o644):
        self.mine('.env', text)
        os.chmod(self.env, mode)
        self.click()
        self.assertEqual(self.told()['state'], 'updated', self.said)
        with open(self.env, newline='') as f:
            return f.read()

    def test_lines_that_name_the_owner_already_stay_as_they_are(self):
        text = 'CODENAME_KAIJU_PORT=1450\nexport CODENAME_KAIJU_UID="2001"  # me\n CODENAME_KAIJU_GID = 2002\n'
        self.assertEqual(self.envs(text), text)
        self.assertNotIn('.env', [path for path, _ in self.given])  # not written again

    def test_of_two_lines_for_one_number_both_name_the_owner(self):
        self.assertEqual(self.envs('CODENAME_KAIJU_UID=2001\nCODENAME_KAIJU_GID=2002\nCODENAME_KAIJU_UID=0\n'),
                         'CODENAME_KAIJU_UID=2001\nCODENAME_KAIJU_GID=2002\nCODENAME_KAIJU_UID=2001\n')

    def test_lines_that_are_missing_are_added_and_windows_line_ends_stay(self):
        self.assertEqual(self.envs('CODENAME_KAIJU_PORT=1400\r\nCODENAME_KAIJU_UID=0\r\nMINE=1'),
                         'CODENAME_KAIJU_PORT=1400\r\nCODENAME_KAIJU_UID=2001\r\nMINE=1\nCODENAME_KAIJU_GID=2002\n')

    def test_without_the_lines_the_compose_files_own_user_1000_needs_none(self):
        self.laptop.folder_owner = (1000, 1000)
        self.assertEqual(self.envs('CODENAME_KAIJU_PORT=1400\n'), 'CODENAME_KAIJU_PORT=1400\n')

    def test_the_files_mode_and_what_is_no_text_stay(self):
        with open(self.env, 'wb') as f:
            f.write(b'MINE=\xff\xfe\nCODENAME_KAIJU_UID=7\nCODENAME_KAIJU_GID=2002\n')
        os.chmod(self.env, 0o600)
        self.click()
        self.assertEqual(self.told()['state'], 'updated', self.said)
        with open(self.env, 'rb') as f:
            self.assertEqual(f.read(), b'MINE=\xff\xfe\nCODENAME_KAIJU_UID=2001\nCODENAME_KAIJU_GID=2002\n')
        self.assertEqual(os.stat(self.env).st_mode & 0o777, 0o600)

    def test_a_link_at_env_is_left_and_not_written_through(self):
        os.remove(self.env)
        other = os.path.join(self.home, 'other.env')
        with open(other, 'w') as f:
            f.write(OF_ANOTHER)
        os.symlink(other, self.env)
        self.click()
        self.assertEqual(self.told()['state'], 'updated', self.said)
        with open(other) as f:
            self.assertEqual((os.readlink(self.env), f.read()), (other, OF_ANOTHER))


class WhateverGoesWrongInTheGiving(test_update.Update):
    """In either helper: a folder in the settings nested deeper than the program can follow, say."""

    WRONG = "def give_to_user(*_):\n    raise RecursionError('maximum recursion depth exceeded')"

    def setUp(self):
        for where in ('test_update.A', 'test_hand_over.A'):
            patch = mock.patch(where, helper(then=self.WRONG))
            patch.start()
            self.addCleanup(patch.stop)
        super().setUp()
        self.laptop.folder_owner = (2001, 2002)
        self.mine('.env', OF_ANOTHER)
        self.b(helper(then=f'# 0.1.2\n{self.WRONG}'))

    def test_a_starts_again_with_its_settings(self):
        self.click(14)
        self.assertEqual((self.told()['state'], self.laptop.runs()), ('went back', '0.1.1'), self.said)
        self.assertEqual(self.folder_now()['config/config.json'], '{"made": "up"}')


class RootOwnedFolderAndMissingCopies(test_update.Update):
    """A root-owned folder or a missing signed compose copy refuses before stopping the running app, and a copy lost
    mid-update is recovered from .before.new/ so the previous Version still starts."""

    def test_root_owned_folder_refuses_update_before_stopping_app(self):
        for ids in ((0, 0), (0, 1235), (1234, 0)):
            with self.subTest(ids=ids):
                self.setUp()
                self.laptop.folder_owner = ids
                self.click()
                self.assertEqual(self.told()['state'], 'nothing changed', self.said)
                self.assertIn('root', self.told()['failed'].lower())
                self.assertEqual(self.names(), [])  # never stopped or pulled
                self.assertEqual(self.laptop.runs(), '0.1.1')

    def test_missing_now_compose_file_refuses_update_before_stopping_app(self):
        os.remove(os.path.join(self.laptop.root, HELPERS, 'now', 'docker-compose.yml'))
        self.click()
        self.assertEqual(self.told()['state'], 'nothing changed', self.said)
        self.assertIn('docker-compose.yml', self.told()['failed'])
        self.assertEqual(self.names(), [])  # never stopped
        self.assertEqual(self.laptop.runs(), '0.1.1')

    def after_b_starts(self, do):
        """Something happens to the helper's own folder once B was started, before the going back."""
        real_run, done = self.laptop.run, []

        def then(argv, cwd=None, limit=None, env=None):
            res = real_run(argv, cwd, limit, env)
            if argv[:2] == ['docker', 'compose'] and 'up' in argv and any('.now.new' in a for a in argv) and not done:
                done.append(do())
            return res
        self.laptop.run = then

    def a_is_back_with_now_whole(self, now):
        self.assertEqual(self.told()['state'], 'went back', self.said)
        self.assertEqual(self.laptop.runs(), '0.1.1')
        self.assertEqual(self.inside('now'), now)
        self.assertFalse(os.path.islink(os.path.join(self.laptop.root, HELPERS, 'now', 'docker-compose.yml')))
        self.assertEqual({n.split('/')[0] for n in self.inside() if '/' in n}, {'now', 'before', 'last-working'})  # no folder beside them

    def test_missing_now_compose_file_mid_update_recovers_from_before_new_on_go_back(self):
        self.laptop.silent = ('0.1.2',)
        now, now_compose = self.inside('now'), os.path.join(self.laptop.root, HELPERS, 'now', 'docker-compose.yml')
        self.after_b_starts(lambda: os.remove(now_compose))
        self.click(14)
        self.a_is_back_with_now_whole(now)

    def test_whatever_now_lost_mid_update_a_starts_again_and_now_is_whole(self):
        def at(name=''):
            return os.path.join(self.laptop.root, HELPERS, 'now', name)

        def a_link_for_the_compose_file():
            elsewhere = os.path.join(self.home, 'another-compose.yml')
            with open(elsewhere, 'w') as f:
                f.write(CHANGED_COMPOSE)
            os.remove(at('docker-compose.yml'))
            os.symlink(elsewhere, at('docker-compose.yml'))

        for case, lose in (('the whole folder', lambda: shutil.rmtree(at())),
                           ('the Version file', lambda: os.remove(at(test_update.VERSION_FILE))),
                           ('both files', lambda: [os.remove(at(n)) for n in (test_update.VERSION_FILE, 'docker-compose.yml')]),
                           ('a link for the compose file', a_link_for_the_compose_file)):
            with self.subTest(case=case):
                self.setUp()
                self.laptop.silent = ('0.1.2',)
                now = self.inside('now')
                self.after_b_starts(lose)
                self.click(14)
                self.a_is_back_with_now_whole(now)
                self.assertEqual(stored(next(c for c in self.laptop.containers if c['name'] == 'codename-kaiju-codename-kaiju-1')['image']),
                                 stored(test_update.images('0.1.1')[0]))
        with self.subTest(case='a link to nothing beside them'):
            self.setUp()
            self.laptop.silent = ('0.1.2',)
            self.after_b_starts(lambda: os.symlink(os.path.join(self.home, 'nothing'), at('left-over')))
            self.click(14)
            self.assertEqual((self.told()['state'], self.laptop.runs()), ('went back', '0.1.1'), self.said)

    def test_now_lost_mid_update_on_a_full_disk_gets_its_files_as_second_names(self):
        full = full_disk(self.laptop)
        self.addCleanup(full.__exit__, None, None, None)
        self.laptop.silent = ('0.1.2',)
        now, now_compose = self.inside('now'), os.path.join(self.laptop.root, HELPERS, 'now', 'docker-compose.yml')
        self.after_b_starts(lambda: (os.remove(now_compose), full.__enter__()))
        self.click(14)
        self.a_is_back_with_now_whole(now)

    def test_now_lost_mid_update_on_a_disk_without_room_for_a_name_starts_a_from_before_new(self):
        full = full_disk(self.laptop, links=False)
        self.addCleanup(full.__exit__, None, None, None)
        self.laptop.silent = ('0.1.2',)
        now_compose = os.path.join(self.laptop.root, HELPERS, 'now', 'docker-compose.yml')
        self.after_b_starts(lambda: (os.remove(now_compose), full.__enter__()))
        self.laptop.compose_runs.clear()
        self.click(14)
        self.assertEqual((self.told()['state'], self.laptop.runs()), ('went back', '0.1.1'), self.said)
        last = self.laptop.compose_runs[-1]['argv']
        self.assertEqual(last[last.index('-f') + 1], os.path.join(self.laptop.root, HELPERS, '.before.new', 'docker-compose.yml'))
        folder = self.folder_now()
        self.assertEqual(folder['docker-compose.yml'], test_update.compose_file('0.1.1'))


class RootOwnedAndMissingCopiesGoingBackByHand(test_go_back.GoBack):
    def test_root_owned_folder_refuses_go_back_by_hand_before_stopping_app(self):
        for ids in ((0, 0), (0, 1235), (1234, 0)):
            with self.subTest(ids=ids):
                self.setUp()
                self.laptop.folder_owner = ids
                self.go_back()
                self.assertEqual(self.told()['state'], 'nothing changed', self.said)
                self.assertIn('root', self.told()['failed'].lower())
                self.assertEqual(self.names(), [])  # never stopped
                self.assertEqual(self.laptop.runs(), '0.1.2')

    def test_missing_before_compose_file_is_not_offered_and_refuses_before_stopping_app(self):
        os.remove(os.path.join(self.laptop.root, HELPERS, 'before', 'docker-compose.yml'))
        self.go(2)
        self.assertNotIn('before', self.facts())
        self.go_back()
        self.refused_for_the_compose_file('before')

    def test_a_click_with_a_compose_file_missing_says_which_one_and_leaves_the_settings_copy(self):
        for place in ('before', 'now'):
            with self.subTest(place=place):
                self.setUp()
                copies = self.copies()

                def click(place=place):  # the page was open, with the button on it
                    os.remove(os.path.join(self.laptop.root, HELPERS, place, 'docker-compose.yml'))
                    self.ask('go back\n')
                self.in_a_minute(click)
                self.go(8)
                self.refused_for_the_compose_file(place)
                self.assertEqual(self.copies(), copies)

    def refused_for_the_compose_file(self, place):
        self.assertEqual(self.told()['state'], 'nothing changed', self.said)
        self.assertIn(f'/usr/local/lib/codename-kaiju/{place}/docker-compose.yml', self.told()['failed'])
        self.assertNotIn('copy of the settings', self.told()['failed'])
        self.assertEqual(self.names(), [])  # never stopped
        self.assertEqual(self.laptop.runs(), '0.1.2')

    def test_owner_differing_from_env_uses_folders_owner_and_env_names_that_owner_with_its_other_lines_kept(self):
        self.laptop.folder_owner = (3001, 3002)
        self.mine('.env', 'CODENAME_KAIJU_PORT=1400\nCODENAME_KAIJU_UID=1234\nCODENAME_KAIJU_GID=1235\nMINE=1\n')
        self.go_back()
        self.assertEqual(self.told()['state'], 'went back', self.said)
        c = next(c for c in self.laptop.containers if c['name'] == 'codename-kaiju-codename-kaiju-1')
        self.assertEqual(c['user'], '3001:3002')
        self.assertEqual(self.folder_now()['.env'], 'CODENAME_KAIJU_PORT=1400\nCODENAME_KAIJU_UID=3001\nCODENAME_KAIJU_GID=3002\nMINE=1\n')
        self.assertEqual(self.laptop.owners['codename-kaiju/config/config.json'], (3001, 3002))


class InstallRefusesRootIds(Install):
    def test_install_refuses_sudo_user_with_uid_or_gid_zero(self):
        for ids in ((0, 1235), (1234, 0)):
            with self.subTest(ids=ids):
                self.setUp()
                self.laptop.user = lambda name, i=ids: (*i, self.home)
                code, out = self.install()
                self.assertEqual(code, 1, out)
                self.assertIn('not as root', out)
                self.made_nothing()


class RepairRestoresMissingNowCompose(test_rescue_setup.TheRepairLine):
    def test_repair_restores_missing_now_compose_file(self):
        self.installed()
        compose_in_now = self.at(f'{test_rescue_setup.PLACE}/now/docker-compose.yml')
        original = self.read(f'{test_rescue_setup.PLACE}/now/docker-compose.yml')
        os.remove(compose_in_now)
        code, out = self.run_program('repair', TAG)
        self.assertEqual(code, 0, out)
        self.assertEqual(self.read(f'{test_rescue_setup.PLACE}/now/docker-compose.yml'), original)

    def test_repair_passes_over_a_link_at_env(self):
        self.installed()
        elsewhere = os.path.join(self.home, 'elsewhere.env')
        with open(elsewhere, 'w') as f:
            f.write('CODENAME_KAIJU_PORT=1450\n')
        os.remove(os.path.join(self.folder, '.env'))
        os.symlink(elsewhere, os.path.join(self.folder, '.env'))
        code, out = self.run_program('repair', TAG)
        self.assertEqual(code, 0, out)
        self.assertTrue(self.unit('codename-kaiju-helper.service')['Service']['ExecStart'].endswith(f'run "{self.folder}" 1337'))

    def test_repair_keeps_envs_port_and_passes_over_what_is_no_port(self):
        for env, port in (('CODENAME_KAIJU_PORT=1450\n', 1450), ('export CODENAME_KAIJU_PORT="80"  # the TV has it\n', 80),
                          ('CODENAME_KAIJU_PORT=0\n', 1337), ('CODENAME_KAIJU_PORT=65536\n', 1337), ('MINE=1\n', 1337)):
            with self.subTest(env=env):
                self.setUp()
                self.installed()
                with open(os.path.join(self.folder, '.env'), 'w') as f:
                    f.write(env)
                code, out = self.run_program('repair', TAG)
                self.assertEqual(code, 0, out)
                self.assertTrue(self.unit('codename-kaiju-helper.service')['Service']['ExecStart'].endswith(f'run "{self.folder}" {port}'))


class UpdatingFromAndGoingBackTo094(test_update.Update):
    """0.9.4's install (with 0.9.4's helper running Compose from the folder) updates to 0.9.5, goes back by itself,
    and 0.9.4's helper put back halfway starts 0.9.4 as the folder's owner, from the .env 0.9.5's helper left."""

    def setUp(self):
        test_update.a_with_0_9_4s_helper(self)
        super().setUp()

    def test_0_9_4_updates_to_0_9_5_and_goes_back_by_itself_when_0_9_5_fails(self):
        self.laptop.folder_owner = (2001, 2002)
        self.mine('.env', 'CODENAME_KAIJU_PORT=1400\nCODENAME_KAIJU_UID=1234\nCODENAME_KAIJU_GID=1235\n')
        self.laptop.silent = ('0.1.2',)
        self.laptop.compose_runs.clear()
        self.click(14)
        self.assertEqual(self.told()['state'], 'went back', self.said)
        self.assertEqual(self.laptop.runs(), '0.1.1')
        self.assertEqual([r['argv'][r['argv'].index('-f') + 1] for r in self.laptop.compose_runs], [
            os.path.join(self.laptop.root, HELPERS, '.now.new', 'docker-compose.yml'),
            os.path.join(self.laptop.root, HELPERS, 'now', 'docker-compose.yml'),
        ])
        c = next(c for c in self.laptop.containers if c['name'] == 'codename-kaiju-codename-kaiju-1')
        self.assertEqual(c['user'], '2001:2002')

    def test_0_9_4s_helper_put_back_halfway_starts_0_9_4_from_env_as_the_folders_owner(self):
        """0.9.5's helper stops once 0.9.5 was started or checked; 0.9.4's, put back, goes back its own way: Compose on the
        folder's compose file, reading the folder's .env."""
        for part in ('put_in_place', 'check'):
            with self.subTest(part=part):
                self.setUp()
                self.laptop.folder_owner = (2001, 2002)
                self.mine('.env', 'CODENAME_KAIJU_PORT=1400\nCODENAME_KAIJU_UID=1234\nCODENAME_KAIJU_GID=1235\nMINE=1\n')
                self.b(helper(then=f'# 0.1.2\ndef stops(self, *a, _real=Update.{part}):\n    _real(self, *a)\n    sys.exit(1)\nUpdate.{part} = stops'))
                self.laptop.silent, self.laptop.b_changes = ('0.1.2',), True
                self.laptop.compose_runs.clear()
                self.click(14)
                self.assertEqual((self.told()['state'], self.laptop.runs()), ('went back', '0.1.1'), self.said)
                last = self.laptop.compose_runs[-1]
                self.assertEqual((last['argv'][last['argv'].index('-f') + 1], '--env-file' in last['argv'], last['env']),
                                 (os.path.join(self.folder, 'docker-compose.yml'), False, None))
                c = next(c for c in self.laptop.containers if c['name'] == 'codename-kaiju-codename-kaiju-1')
                self.assertEqual((c['user'], c['ports']), ('2001:2002', '1400:1337'))
                folder = self.folder_now()
                self.assertEqual((folder['.env'], folder['config/config.json']),
                                 ('CODENAME_KAIJU_PORT=1400\nCODENAME_KAIJU_UID=2001\nCODENAME_KAIJU_GID=2002\nMINE=1\n', '{"made": "up"}'))

    def test_0_9_4_updates_to_0_9_5_goes_back_by_hand_and_updates_again(self):
        self.laptop.folder_owner = (2001, 2002)
        with open(os.path.join(self.laptop.root, HELPERS, 'now', test_update.SIGNATURE), 'wb') as f:
            f.write(self.key.sign(self.at(f'now/{test_update.VERSION_FILE}')))
        self.click()
        self.assertEqual((self.told()['state'], self.laptop.runs()), ('updated', '0.1.2'), self.said)
        self.laptop.compose_runs.clear()
        self.in_a_minute(lambda: self.ask('go back\n'))
        self.go(8)
        self.assertEqual((self.told()['state'], self.laptop.runs()), ('went back', '0.1.1'), self.said)
        self.assertEqual([r['argv'][r['argv'].index('-f') + 1] for r in self.laptop.compose_runs],
                         [os.path.join(self.laptop.root, HELPERS, '.now.new', 'docker-compose.yml')])
        self.click()
        self.assertEqual((self.told()['state'], self.laptop.runs()), ('updated', '0.1.2'), self.said)


if __name__ == '__main__':
    unittest.main()
