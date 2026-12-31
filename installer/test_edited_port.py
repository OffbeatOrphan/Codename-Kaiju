"""Tests for a port the user changed by hand in the folder's .env: what the Kaiju Version Helper tells and leaves then, on
test_update.py's stand-in computer, whose Codename: Kaiju answers only on the port its container was started with.
    python3 -I -m unittest discover -s installer -p 'test_edited_port.py'
"""
import json
import os

import codename_kaiju
import test_go_back
import test_update
from test_hand_over import HELPERS, UNIT, helper

# A helper from before this: it tells the port its service file has, whatever .env and the container say.
OLDER = helper(then='def app_port(laptop, folder, port):\n    return port')
ICON = '.local/share/applications/codename-kaiju.desktop'


class Ports:
    """What each way to Codename: Kaiju says its port is."""

    def edit(self, port):
        """The user changes the port's line in .env, and nothing else."""
        path = os.path.join(self.folder, '.env')
        with open(path) as f:
            lines = f.read().splitlines()
        self.mine('.env', '\n'.join(f'CODENAME_KAIJU_PORT={port}' if line.startswith('CODENAME_KAIJU_PORT=') else line
                                    for line in lines) + '\n')

    def answers_on(self):
        """The port Codename: Kaiju's container was started with."""
        c, = (c for c in self.laptop.containers if c['project'] == 'codename-kaiju' and c['state'] == 'running')
        return int(c['ports'].split(':')[0])

    def told_port(self):
        """The port in the helper's file, from which Codename: Kaiju makes its address and the link for the Player."""
        with open(os.path.join(self.folder, 'config/helper.json')) as f:
            return json.load(f)['port']

    def icon(self, text):
        """The icon among the user's apps, holding this."""
        return self.mine(f'../{ICON}', text)

    def unit_with(self, port):
        return codename_kaiju.helper_unit(self.folder, port)


class AnUpdateAfterAnEdit(Ports, test_update.Update):
    def test_the_address_and_the_helpers_service_file_have_the_new_port(self):
        self.edit(1450)
        self.click()
        self.assertEqual((self.told()['state'], self.answers_on()), ('updated', 1450), self.said)
        self.assertEqual(self.told_port(), 1450)
        self.assertEqual((self.laptop.read(UNIT), self.laptop.loaded), (self.unit_with(1450),) * 2)
        self.assertEqual(self.at('last-working/codename-kaiju-helper.service'), self.unit_with(1450))

    def test_the_icon_has_the_new_port_and_keeps_what_else_the_user_made_of_it(self):
        icon = self.icon('[Desktop Entry]\nName=Films\nExec=xdg-open http://localhost:1400\nIcon=/mine.png\n')
        self.edit(1450)
        self.click()
        self.assertEqual(self.told()['state'], 'updated', self.said)
        with open(icon) as f:
            self.assertEqual(f.read(), '[Desktop Entry]\nName=Films\nExec=xdg-open http://localhost:1450\nIcon=/mine.png\n')
        self.assertEqual(self.laptop.owners[ICON], (os.getuid(), os.getgid()))

    def test_an_icon_the_user_removed_does_not_come_back(self):
        self.edit(1450)
        self.click()
        self.assertEqual((self.told()['state'], os.path.lexists(os.path.join(self.home, ICON))), ('updated', False), self.said)

    def test_an_icon_that_is_a_link_is_not_written_through(self):
        icon, elsewhere = self.icon(''), os.path.join(self.home, 'elsewhere')
        with open(elsewhere, 'w') as f:
            f.write('Exec=xdg-open http://localhost:1400\n')
        os.remove(icon)
        os.symlink(elsewhere, icon)
        self.edit(1450)
        self.click()
        self.assertEqual((self.told()['state'], os.readlink(icon)), ('updated', elsewhere), self.said)
        with open(elsewhere) as f:
            self.assertEqual(f.read(), 'Exec=xdg-open http://localhost:1400\n')

    def test_a_port_that_cannot_be_used_leaves_the_helpers_own_everywhere(self):
        for bad in ('0', '65536', 'mine', ''):
            with self.subTest(bad=bad):
                self.setUp()
                self.edit(bad)
                icon = self.icon('Exec=xdg-open http://localhost:1400\n')
                self.click()
                self.assertEqual((self.told()['state'], self.answers_on(), self.told_port()), ('updated', 1400, 1400), self.said)
                self.assertEqual(self.laptop.read(UNIT), self.unit_with(1400))
                with open(icon) as f:
                    self.assertEqual(f.read(), 'Exec=xdg-open http://localhost:1400\n')


class AnEditWithoutAnUpdate(Ports, test_update.Update):
    """Docker goes on with the port the container was started with, until it is started again."""

    def test_until_the_container_starts_again_the_port_it_answers_on_is_told(self):
        self.edit(1450)
        self.go(3)
        self.assertEqual((self.answers_on(), self.told_port()), (1400, 1400), self.said)

    def test_a_helper_set_up_with_the_new_port_tells_the_one_it_answers_on(self):
        self.go(1)
        self.assertEqual(self.told_port(), 1400)
        self.edit(1450)  # and then the repair line, which starts no container
        self.unit = self.laptop.loaded = self.unit_with(1450)
        self.put(UNIT, self.unit.decode())
        self.go(3)
        self.assertEqual((self.answers_on(), self.told_port()), (1400, 1400), self.said)

    def test_once_the_user_starts_it_again_the_new_port_is_told_within_a_minute(self):
        self.edit(1450)
        self.in_a_minute(lambda: self.laptop.compose_up(self.folder))
        self.go(3)
        self.assertEqual((self.answers_on(), self.told_port()), (1450, 1450), self.said)

    def test_while_nothing_runs_the_port_told_last_stays(self):
        self.edit(1450)
        self.in_a_minute(lambda: self.laptop.compose_up(self.folder))
        self.go(3)
        for c in self.laptop.containers:
            c['state'] = 'exited'
        self.go(3)
        self.assertEqual(self.told_port(), 1450, self.said)

    def test_docker_is_asked_only_while_the_ports_differ(self):
        self.go(3)
        self.assertEqual([a for a in self.laptop.ran if a[0] == 'docker'], [])

    def test_a_port_that_cannot_be_used_leaves_the_helpers_own(self):
        for bad in ('0', '65536', 'mine', ''):
            with self.subTest(bad=bad):
                self.edit(bad)
                self.go(2)
                self.assertEqual(self.told_port(), 1400, self.said)


class GoingBackByItselfAfterAnEdit(Ports, test_update.Update):
    def test_the_older_helper_put_back_tells_the_port_its_version_runs_on(self):
        self.put(f'{HELPERS}/codename_kaiju.py', OLDER.decode())
        icon = self.icon('Exec=xdg-open http://localhost:1400\n')
        self.edit(1450)
        self.laptop.silent = ('0.1.2',)
        self.click(14)
        self.assertEqual((self.told()['state'], self.laptop.runs(), self.answers_on()), ('went back', '0.1.1', 1450), self.said)
        self.assertEqual((self.at('codename_kaiju.py'), self.laptop.read(UNIT)), (OLDER, self.unit_with(1450)))
        self.assertEqual(self.told_port(), 1450)
        with open(icon) as f:
            self.assertEqual(f.read(), 'Exec=xdg-open http://localhost:1450\n')

    def test_a_service_file_that_cannot_be_written_stops_neither_the_update_nor_the_going_back(self):
        full = helper(then='''
write_a_file = write_as_root


def write_as_root(laptop, place, name, data):
    if name == HELPER_UNIT and place.endswith(LAST_WORKING):
        raise OSError(28, 'No space left on device')
    write_a_file(laptop, place, name, data)
''')
        self.b(full)
        self.edit(1450)
        self.laptop.silent = ('0.1.2',)
        self.click(14)
        self.assertIn("The port in the helper's service file could not be changed", self.said)
        self.assertEqual((self.told()['state'], self.answers_on(), self.told_port()), ('went back', 1450, 1450), self.said)

    def test_an_update_that_changed_nothing_leaves_the_old_port_everywhere(self):
        self.put(f'{HELPERS}/codename_kaiju.py', OLDER.decode())
        icon = self.icon('Exec=xdg-open http://localhost:1400\n')
        self.edit(1450)
        self.laptop.registry.clear()  # B's image cannot be downloaded
        self.click()
        self.assertEqual((self.told()['state'], self.answers_on(), self.told_port()), ('nothing changed', 1400, 1400), self.said)
        self.assertEqual(self.laptop.read(UNIT), self.unit)
        with open(icon) as f:
            self.assertEqual(f.read(), 'Exec=xdg-open http://localhost:1400\n')


class GoingBackByHandAfterAnEdit(Ports, test_go_back.GoBack):
    def test_the_older_helper_gone_back_to_tells_the_port_its_version_runs_on(self):
        self.put(f'{HELPERS}/before/codename_kaiju.py', OLDER.decode())
        icon = self.icon('Exec=xdg-open http://localhost:1400\n')
        self.edit(1450)
        self.go_back()
        self.assertEqual((self.told()['state'], self.laptop.runs(), self.answers_on()), ('went back', '0.1.1', 1450), self.said)
        self.assertEqual((self.at('codename_kaiju.py'), self.laptop.read(UNIT)), (OLDER, self.unit_with(1450)))
        self.assertEqual(self.told_port(), 1450)
        with open(icon) as f:
            self.assertEqual(f.read(), 'Exec=xdg-open http://localhost:1450\n')

    def test_the_version_that_runs_again_when_that_fails_is_told_with_its_port(self):
        self.edit(1450)
        self.laptop.silent = ('0.1.1',)
        self.go_back(14)
        self.assertEqual((self.told()['state'], self.laptop.runs(), self.answers_on()), ('nothing changed', '0.1.2', 1450), self.said)
        self.assertEqual(self.told_port(), 1450)
        own = self.bs_unit.replace(b' 1400\n', b' 1450\n')
        self.assertEqual((self.laptop.read(UNIT), self.laptop.loaded), (own, own))
        self.assertEqual(self.at('last-working/codename-kaiju-helper.service'), own)
