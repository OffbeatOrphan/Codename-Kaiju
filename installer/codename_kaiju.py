"""Codename: Kaiju's Installer: one small program, Python 3's standard library only, shipped as a file on
each Version's Release and run by the Release page's line with sudo.

    sudo python3 -I codename_kaiju.py install v0.1.0

Commands: install; remove, the Release page's second line; repair, the line Codename: Kaiju shows when its helper
cannot be repaired otherwise; run, the helper's loop, as its system service
starts it. Laptop holds what the tests replace with stand-ins: who runs it, the programs it runs, the
downloads, the ports and network cards, the clocks, the sleep lock, the computer's own places and the change of owner.
Files are written directly, in the user's folders never through a link (folder_fd, swap_in).
"""
import contextlib
import errno
import fcntl
import hashlib
import http.client
import ipaddress
import json
import os
import pwd
import re
import shlex
import shutil
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import typing
import urllib.error
import urllib.request

USAGE = ('usage: sudo python3 -I codename_kaiju.py install <version tag, such as v0.1.0>\n'
         '       sudo python3 -I codename_kaiju.py remove   (keeps ~/codename-kaiju with the settings)\n'
         '       sudo python3 -I codename_kaiju.py repair <version tag>   (sets the helper up again; touches no settings)\n'
         '       codename_kaiju.py run <the codename-kaiju folder> <port>   (the helper, as its service starts it)')
NUMBER = re.compile(r'\d{1,9}\.\d{1,9}\.\d{1,9}(?:-test\.\d{1,9})?', re.ASCII)  # 0.1.2, or a Test Version's 0.1.2-test.1
TAG = re.compile(f'v{NUMBER.pattern}', re.ASCII)  # a Version's tag, or a Test Version's
PAGES = 'https://github.com/OffbeatOrphan/Codename-Kaiju/releases'
RELEASES = f'{PAGES}/download'
# The Version's files, by their names on its Release (made by the publishing script). The Version file names
# the others by fingerprint, in the fields PARTS gives; its signature is the owner's.
VERSION_FILE, SIGNATURE_FILE = 'codename-kaiju-version.json', 'codename-kaiju-version.json.sig'
COMPOSE_FILE, PROGRAM_FILE, RESCUE_FILE = 'docker-compose.yml', 'codename_kaiju.py', 'rescue.py'
PARTS = {COMPOSE_FILE: 'compose', PROGRAM_FILE: 'helper', RESCUE_FILE: 'rescue'}
FOLDER = 'codename-kaiju'  # in the home folder of the user behind sudo
PORT_NAME = 'CODENAME_KAIJU_PORT'  # in the folder's .env: the port the TV's link has
TIMED_OUT = 124  # Laptop.run's exit code for a program that ran out of time, as timeout(1) gives it
# Where Docker is looked for: the computer's own folders for programs, as sudo and the service manager give them
SYSTEM_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin'


class Owner(typing.NamedTuple):
    """The user who ran the line with sudo: Codename: Kaiju's folder is theirs."""
    name: str
    uid: int
    gid: int
    home: str

    @property
    def folder(self):
        return os.path.join(self.home, FOLDER)


class Stop(Exception):
    """The program stops here; the message says why in plain words."""


class NotAFolder(Stop):
    """A place Codename: Kaiju writes in, as root, is a link or a file, not a folder."""

    def __init__(self, path):
        super().__init__(f'{path} is a link or a file, not a folder. Codename: Kaiju, which installs as root, writes only in\n'
                         'folders of its own: move it away, then copy the line again.')
        self.path = path


class Unreachable(Exception):
    """A download got no answer, or an error; the message says which."""


class NotThere(Unreachable):
    """The download's address holds nothing (404)."""


class Laptop:
    """What the program asks of the computer it runs on, which the tests answer by hand (files are written directly)."""

    proc = '/proc'
    root = '/'  # where the computer's own folders (/usr, /etc) are

    def euid(self):
        return os.geteuid()

    def sudo_user_name(self):
        return os.environ.get('SUDO_USER')

    def user(self, name):
        """(user number, group number, home folder) of the account, or None when there is none."""
        try:
            p = pwd.getpwnam(name)
        except KeyError:
            return None
        return p.pw_uid, p.pw_gid, p.pw_dir

    def which(self, name):
        return shutil.which(name, path=SYSTEM_PATH)

    def machine(self):
        """The processor's kind, as `uname -m` says it: x86_64 on a 64-bit Intel or AMD computer."""
        return os.uname().machine

    def has_systemd(self):
        """Whether systemd runs the computer, as sd_booted(3) tells it."""
        return os.path.isdir('/run/systemd/system')

    run_limit = 600  # seconds a program may take

    def run(self, argv, cwd=None, limit=None, env=None):
        """(exit code, output, errors) of a program; a program that cannot start answers 127, one stopped at the limit
        (run_limit, or `limit` seconds) TIMED_OUT."""
        try:
            # errors='replace': a program's output may hold any bytes (Docker's log holds what a container wrote)
            r = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, text=True, errors='replace', timeout=limit or self.run_limit)
        except subprocess.TimeoutExpired as e:
            return TIMED_OUT, '', str(e)
        except OSError as e:
            return 127, '', str(e)
        return r.returncode, r.stdout, r.stderr

    def chown(self, fd, uid, gid):
        """Gives the open file or folder to the user (or to root): by its descriptor, so never through a link."""
        os.fchown(fd, uid, gid)

    def owner_of(self, fd):
        """The user number an open file or folder belongs to."""
        return os.fstat(fd).st_uid

    def owner_ids(self, fd):
        """(user number, group number) an open file or folder belongs to."""
        st = os.fstat(fd)
        return st.st_uid, st.st_gid

    def sync(self):
        """Forces everything written onto the disks: one call for a copy's thousands of files."""
        os.sync()

    def system_path(self, path):
        """A path of the computer's own folders, such as /etc/systemd/system."""
        return os.path.join(self.root, path.lstrip('/'))

    def now(self):
        return time.monotonic()

    def wall_clock(self):
        """The time of day, as files are dated: seconds since 1970."""
        return time.time()

    def sleep(self, seconds):
        time.sleep(seconds)

    def listening_ports(self):
        """The TCP ports something on the computer listens on, from the kernel's own tables."""
        ports = set()
        for table in ('tcp', 'tcp6'):
            try:
                with open(os.path.join(self.proc, 'net', table)) as f:
                    rows = f.read().splitlines()[1:]
            except OSError:
                continue
            for row in rows:
                fields = row.split()
                if len(fields) > 3 and fields[3] == '0A':  # LISTEN
                    ports.add(int(fields[1].rsplit(':', 1)[1], 16))
        return ports

    sys_net = '/sys/class/net'

    def network_cards(self):
        """{name: IPv4 address or None} of the computer's real network cards, in the order to choose from: the card the
        default route goes out on first, then by name. A real card has a device behind it in /sys/class/net; loopback,
        Docker's and other bridges, veths, VPN tunnels and virtual machines' networks have none."""
        try:
            names = sorted(n for n in os.listdir(self.sys_net) if os.path.exists(os.path.join(self.sys_net, n, 'device')))
        except OSError:
            return {}
        route = {}
        try:
            with open(os.path.join(self.proc, 'net', 'route')) as f:
                for row in f.read().splitlines()[1:]:
                    fields = row.split()
                    if len(fields) > 7 and fields[1] == '00000000' and fields[7] == '00000000':  # the default route
                        route.setdefault(fields[0], int(fields[6]))
        except (OSError, ValueError):
            pass
        names.sort(key=lambda n: (n not in route, route.get(n, 0)))
        return {n: self.card_address(n) for n in names}

    def card_address(self, name):
        """The card's IPv4 address, as the kernel answers SIOCGIFADDR; None when it has none."""
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                answer = fcntl.ioctl(s.fileno(), 0x8915, struct.pack('256s', name.encode()[:15]))
        except OSError:
            return None
        return socket.inet_ntoa(answer[20:24])

    # The system's own "do not sleep" lock: logind's, held as long as the program holding it runs. The helper is
    # a system service, so the lock covers the time before anyone logs in too, and it goes with the helper.
    SLEEP_LOCK = ['/usr/bin/systemd-inhibit', '--what=sleep:idle', '--who=Codename: Kaiju',
                  '--why=A video is playing from Codename: Kaiju', '--mode=block', '/usr/bin/sleep', 'infinity']

    def hold_sleep_lock(self):
        """Takes the lock; raises OSError when it cannot."""
        return subprocess.Popen(self.SLEEP_LOCK, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL)

    def sleep_lock_held(self, lock):
        return lock.poll() is None

    def let_go_sleep_lock(self, lock):
        lock.terminate()
        try:
            lock.wait(timeout=10)
        except subprocess.TimeoutExpired:
            lock.kill()
            lock.wait()

    def download(self, url, timeout, biggest=None):
        """The answer's bytes, the first `biggest` of them when given."""
        try:
            with urllib.request.urlopen(url, timeout=timeout) as r:
                return r.read(biggest)
        except (OSError, ValueError, http.client.HTTPException) as e:
            missing = isinstance(e, urllib.error.HTTPError) and e.code == 404
            raise (NotThere if missing else Unreachable)(str(getattr(e, 'reason', None) or e)) from e

    def ask_codename_kaiju(self, port, page, limit, biggest):
        """The first `biggest` bytes of one of Codename: Kaiju's own pages on this computer, all within about `limit` seconds. What
        answers may be anything, and root asks: nothing it says leads elsewhere, and one that drips is cut off."""
        asking, late = http.client.HTTPConnection('localhost', port, timeout=limit), threading.Event()
        try:
            asking.connect()
            connected = asking.sock  # http.client lets go of it once the headers are read

            def cut_off():
                late.set()
                with contextlib.suppress(OSError):  # closed already
                    connected.shutdown(socket.SHUT_RDWR)
            timer = threading.Timer(limit, cut_off)
            timer.daemon = True
            timer.start()
            try:
                asking.request('GET', page)
                with asking.getresponse() as r:
                    answer = r.read(biggest)
            finally:
                timer.cancel()
        except (OSError, ValueError, http.client.HTTPException) as e:
            raise Unreachable(str(e)) from e
        finally:
            asking.close()
        if late.is_set() or r.status != 200:
            raise Unreachable('it took too long' if late.is_set() else f'it answered {r.status}')
        return answer


def install(laptop, tag):
    owner = owner_behind_sudo(laptop, 'installs')
    folder = owner.folder
    check_computer(laptop)
    check_docker(laptop)
    not_running_already(laptop, folder)
    no_other_copy(laptop)
    files = download_version(laptop, tag)
    kept = way_back = None
    if os.path.isdir(os.path.join(folder, 'config')):  # a put-back
        print(f'Putting Codename: Kaiju back with the settings kept in {folder}')
        kept = kept_port(folder)
        way_back = copy_settings(laptop, owner, tag)
    port = pick_port(laptop, kept)
    try:
        make_folder(laptop, owner, files, port)
        sleep_note = desktop_sleep(laptop, owner)  # written before the helper starts writing the same file
        keep_version(laptop, files)
        set_up_helper(laptop, owner, port, now_programs(laptop), afresh=True)
        start(laptop, owner, port)
        add_icon(laptop, owner, port)
    except (Stop, OSError) as e:  # an OSError: a full disk, a file that cannot be changed
        why = str(e) if isinstance(e, Stop) else f'The install could not go on:\n  {e}'
        raise Stop(f'{why}\n\n{way_back}' if way_back else why) from e
    tv_note = None if kept in (None, port) else (
        "The TV's link to Codename: Kaiju changed with the port: add Codename: Kaiju on the TV again, with the link\n"
        "Codename: Kaiju's Install page shows.")
    notes = [tv_note, docker_at_boot(laptop), can_check_signatures(laptop), sleep_note, way_back]
    address = laptop_address(laptop)  # as the helper finds it and tells Codename: Kaiju
    tv = (f'http://{address}:{port} (Codename: Kaiju\'s Install page gives the link to add on the TV)' if address else
          'no address yet: this computer is on no home network now. Once it is, Codename: Kaiju\'s Install page shows the link')
    print(f'\nCodename: Kaiju is running.\n'
          f'  On this computer: http://localhost:{port} (or the Codename: Kaiju icon among your apps), where first-time setup starts\n'
          f'  For the TV: {tv}\n'
          f'  Port: {port}\n'
          f'  Settings: {folder}\n'
          'To remove Codename: Kaiju, copy the second line on its Release page: it keeps this folder and your settings.')
    for note in filter(None, notes):
        print(f'\n{note}')


def owner_behind_sudo(laptop, does):
    """The user who ran the line with sudo; stops when there is none."""
    if laptop.euid() != 0:
        raise Stop(f'Codename: Kaiju {does} with sudo: copy the whole line from the Release page, which starts it with sudo,\n'
                   'and type your password when asked.')
    name = laptop.sudo_user_name()
    found = laptop.user(name) if name and name != 'root' else None
    if found is None or found[0] == 0 or found[1] == 0:
        raise Stop('Run the line with sudo from your own account, not as root: Codename: Kaiju goes in your home folder and\n'
                   'belongs to you.')
    return Owner(name, *found)


# --- 0. The computer: one the Version's image runs on (it is built for linux/amd64 only), and one systemd runs, as
# the helper and the rescue program are its services. Asked before Docker, so nothing is downloaded or made.
CPUS = ('x86_64',)  # as Linux's uname -m names 64-bit Intel and AMD processors


def check_computer(laptop):
    cpu = laptop.machine()
    if cpu not in CPUS:
        raise Stop(f'Codename: Kaiju runs only on 64-bit Intel or AMD computers (x86_64), and this computer has a {cpu} processor.\n'
                   'Nothing was changed.')
    if not laptop.has_systemd():
        raise Stop('Codename: Kaiju needs a Linux that systemd runs, such as Ubuntu: its helper is a systemd service, and this\n'
                   'computer does not run systemd. Nothing was changed.')


# --- 1. Docker checks: worded as upstream's auto-installers worded them, for Linux. Docker is never installed or changed.
def docker_env():
    """The environment Docker and Compose are run with, made here whatever the program was started with: where programs
    are looked for, and root's home folder, where Docker keeps root's own settings (among them which Docker to talk to,
    when that is not the usual one). Nothing else is passed on."""
    try:
        home = pwd.getpwuid(0).pw_dir
    except KeyError:
        home = '/root'
    return {'PATH': SYSTEM_PATH, 'HOME': home}


def check_docker(laptop):
    print('Checking Docker')
    if not laptop.which('docker'):
        raise Stop('Docker is not installed. Install Docker Engine: https://docs.docker.com/engine/install/\n'
                   'then copy the line again.')
    if laptop.run(['docker', 'compose', 'version'], env=docker_env())[0] != 0:
        raise Stop('Docker Compose not found. Install the Compose plugin: https://docs.docker.com/compose/install/\n'
                   'then copy the line again.')
    if laptop.run(['docker', 'info'], env=docker_env())[0] != 0:
        raise Stop("Can't connect to the Docker daemon. Start Docker and copy the line again:\n"
                   '  sudo systemctl start docker')


# --- A second run: refused, changing nothing, while the compose project codename-kaiju has a running container.
def not_running_already(laptop, folder):
    running = project_containers(laptop, every=False)
    if running:
        where = next((c[2] for c in running if c[2]), folder)
        raise Stop(f'Codename: Kaiju is already installed and running, in {where}. Nothing was changed.\n'
                   'To install it again, first remove it with the second line on the Release page you copied this one from,\n'
                   'which keeps your settings, then copy this line again.')


def no_other_copy(laptop):
    """Stops when another copy of this app, an older Version of it too, answers on a port a container publishes: two copies at
    once would share the one Usenet account. Its /health page tells it from another app's."""
    for port in sorted(published_ports(laptop)):
        try:
            health = json.loads(laptop.ask_codename_kaiju(port, '/health', 5, SMALL))
        except (Unreachable, ValueError):
            continue
        if isinstance(health, dict) and health.get('status') in ('ok', 'config_unreadable', 'users_unreadable') and {'indexers', 'animeDbLoaded'} <= set(health):
            raise Stop(f'Another copy of this app is running on this computer, on port {port}: two at once would share one Usenet account.\n'
                       'Turn that copy off first, then copy this line again. Nothing was changed.')


# --- 2. The Version's files, from the Version's own Release (the tag is in the line): the Version file, and the compose
# file, the rescue program and this program itself held against it, before anything changes. The first install
# trusts GitHub, so the signature is kept for the Updater when the Release has one, and not asked for.
def download_version(laptop, tag, own=True, signed=False):
    """{name: bytes} of the Version's files. Its program is this one, or with own=False downloaded too. `signed`: the
    Version file and its signature come first, and nothing else is downloaded unless the rescue program on the computer
    finds the owner's signature right (the repair line)."""
    print(f'Downloading Codename: Kaiju {tag}')
    files = {VERSION_FILE: download_file(laptop, tag, VERSION_FILE, 'Version file')}
    try:
        version = json.loads(files[VERSION_FILE])
    except ValueError:
        version = None
    if not isinstance(version, dict) or version.get('version') != tag[1:]:
        raise Stop(f"Codename: Kaiju {tag}'s Version file cannot be used: it does not name Version {tag[1:]}. Nothing was changed.\n"
                   'Copy the line again from the Release page.')
    signature = download_file(laptop, tag, SIGNATURE_FILE, 'signature')
    if signed and not (signature is not None and owner_signed(laptop, {VERSION_FILE: files[VERSION_FILE], SIGNATURE_FILE: signature},
                                                              (RESCUE_FILE, f'{NOW}/{RESCUE_FILE}'))):
        raise Stop(f"Codename: Kaiju {tag} was not found to be signed by the owner, by the keys on this computer. Nothing was changed.\n"
                   "If the helper still needs repairing, copy the removal line and then the install line on Codename: Kaiju's\n"
                   f'Release page, which keep your settings:\n  {PAGES}')
    if own:
        with open(os.path.abspath(__file__), 'rb') as f:
            files[PROGRAM_FILE] = f.read()
        if not is_named(version, files, PROGRAM_FILE):
            raise Stop(f"This program is not Codename: Kaiju {tag}'s own. Nothing was changed.\n"
                       'On its Release page, copy the whole install line, which downloads the right one first.')
    for name, what in ((COMPOSE_FILE, 'compose file'), (RESCUE_FILE, 'rescue program'), *([] if own else [(PROGRAM_FILE, 'helper')])):
        files[name] = download_file(laptop, tag, name, what)
        if not is_named(version, files, name):
            raise Stop(f"Codename: Kaiju {tag}'s {what} is not the one its Version file names. Nothing was changed.\n"
                       'Copy the line again; if it says the same, do not install this Version.')
    return files if signature is None else {**files, SIGNATURE_FILE: signature}


def owner_signed(laptop, files, rescues=(RESCUE_FILE,)):
    """Whether a rescue program on the computer (`rescues`, in the helper's own folder, root's alone) finds the signature
    right for the Version file, both given as bytes by name. Its keys are the computer's, never a download's."""
    with tempfile.TemporaryDirectory(prefix='codename-kaiju-') as place:  # root's alone
        paths = [os.path.join(place, name) for name in (VERSION_FILE, SIGNATURE_FILE)]
        for path, name in zip(paths, (VERSION_FILE, SIGNATURE_FILE)):
            with open(path, 'wb') as f:
                f.write(files[name])
        return any(laptop.run([PYTHON, '-I', os.path.join(laptop.system_path(HELPER_PLACE), rescue), 'check', *paths])[0] == 0
                   for rescue in rescues)


def download_file(laptop, tag, name, what):
    """The file's bytes; None for a signature the Release does not have. Any other failure stops the install."""
    url = f'{RELEASES}/{tag}/{name}'
    try:
        return laptop.download(url, timeout=60)
    except Unreachable as e:
        if name == SIGNATURE_FILE and isinstance(e, NotThere):
            return None
        raise Stop(f"Could not download Codename: Kaiju {tag}'s {what} from its Release page ({e}):\n  {url}\n"
                   'Nothing was changed. Check the computer is online and the line was copied whole, then copy it again.') from e


def is_named(version, files, name):
    """Whether the file is the one the Version file (its JSON, read) names by fingerprint."""
    return version.get(PARTS[name]) == fingerprint(files[name])


# --- 3. The folder: the compose file and the Version file untouched, the folder's own values the compose file reads, an empty
# settings folder, all belonging to the user behind sudo. The settings folder is open to that user only (it holds the provider's
# password and the indexers' keys), and what a kept one holds is given to the user: an older Version may have run as root, and
# left its files root's.
def make_folder(laptop, owner, files, port):
    print(f'Making {owner.folder}')
    with users_folder(laptop, owner, FOLDER, 'config') as config:
        give_to_user(laptop, owner, config)
    for name in (COMPOSE_FILE, VERSION_FILE):
        write(laptop, owner, (FOLDER, name), files[name])
    write(laptop, owner, (FOLDER, '.env'), (
        "# Codename: Kaiju's own values for this folder, read by docker-compose.yml (written by the install line).\n"
        f'{PORT_NAME}={port}\nCODENAME_KAIJU_UID={owner.uid}\nCODENAME_KAIJU_GID={owner.gid}\n').encode())


# Everything the program changes in the user's home folder, it changes as root in folders the user, and Codename: Kaiju's
# container (config/; in an older Version as root), can write. So it opens each folder down from the home
# folder without following a link, and swaps each file in whole: a link planted there is replaced, never written through.
class folder_fd:
    """An open descriptor of <top>/<names...>, opened without following a link at any of the names. `top` itself is
    opened as the computer has it, so it is the home folder (on some computers a link to another disk) or one of the
    computer's own folders, never a folder the user can replace: ~/codename-kaiju and all in it go in `names`. With `make`
    (laptop, owner), a missing folder is made and given to the user; folders already there are left as they are."""

    def __init__(self, top, names, make=None):
        self.top, self.names, self.make = top, names, make

    def __enter__(self):
        self.fds = [os.open(self.top or '/', os.O_RDONLY | os.O_DIRECTORY)]
        try:
            for name in self.names:
                made = False
                if self.make:
                    try:
                        os.mkdir(name, dir_fd=self.fds[-1])
                        made = True
                    except FileExistsError:
                        pass
                self.fds.append(os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=self.fds[-1]))
                if made:
                    laptop, owner = self.make
                    laptop.chown(self.fds[-1], owner.uid, owner.gid)
        except BaseException:
            self.__exit__()
            raise
        return self.fds[-1]

    def __exit__(self, *_):
        for fd in self.fds:
            os.close(fd)


def users_folder(laptop, owner, *names):
    """The folder <home>/<names...>, made the user's where missing; stops when one of them is a link or no folder."""
    for i in range(1, len(names) + 1):
        path = os.path.join(owner.home, *names[:i])
        if os.path.islink(path) or (os.path.lexists(path) and not os.path.isdir(path)):
            raise NotAFolder(path)
    return folder_fd(owner.home, names, make=(laptop, owner))


def swap_in(laptop, folder, name, data, uid, gid, mode=0o644, sync=False):
    """The file `name` in the open folder, written whole beside it and swapped in: a link or anything else at the name
    is replaced, never followed. `sync`: on the disk before it is swapped in, and the swap before anything after it, so a
    power cut leaves the old file or the new one."""
    new = f'.{name}.new'
    try:
        os.unlink(new, dir_fd=folder)
    except FileNotFoundError:
        pass
    fd = os.open(new, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode, dir_fd=folder)
    with os.fdopen(fd, 'wb') as f:
        os.fchmod(fd, mode)
        f.write(data)
        f.flush()
        if sync:
            os.fsync(fd)
        os.replace(new, name, src_dir_fd=folder, dst_dir_fd=folder)
        laptop.chown(fd, uid, gid)
        if sync:
            os.fsync(folder)


def write(laptop, owner, names, data):
    """The user's file <home>/<names...>, its folders made where missing."""
    with users_folder(laptop, owner, *names[:-1]) as folder:
        swap_in(laptop, folder, names[-1], data, owner.uid, owner.gid)


# --- The settings copied first, when the install goes over a kept folder, and in an update: an older Version may not
# read what a newer one saved. A copy is a
# dated folder in ~/codename-kaiju/copies named with the Version it holds, the user's and readable by the user only: config,
# the compose file, the Version file, the folder's own values and the way back in plain words. The install removes
# no whole copy; an update removes only older ones that an update made, told by UPDATES_COPY in them.
COPIES = 'copies'
WAY_BACK_FILE = 'HOW-TO-GO-BACK.txt'
UPDATES_COPY = 'MADE-BY-AN-UPDATE.txt'
# Copied as empty folders, since the app fetches what is in them again: the Yamata Reactor's cache (gigabytes) and the kept NZBs.
CACHES = (('config', 'reactor-cache'), ('config', 'nzb-cache'))
COPY_NAME = re.compile(r'(\d{4}-\d\d-\d\d)-\d{6}-(unknown|\d+\.\d+\.\d+(?:-test\.\d+)?)')


def copy_settings(laptop, owner, tag):
    """Copies the kept folder's settings before Version `tag` goes over them, and returns the way back to show; a copy
    that cannot be made whole stops the install."""
    print('Copying your settings first')
    place = os.path.join(owner.folder, COPIES)
    try:
        with users_folder(laptop, owner, FOLDER) as folder:
            name = copy_name(laptop, kept_version(folder))
        names = make_copy(laptop, owner, name)
    except (OSError, Stop) as e:
        raise Stop(f'Could not copy your settings to {place}:\n  {e}\n'
                   'Nothing was changed: Codename: Kaiju is not installed over settings it could not copy.') from e
    print(f'Copied your settings to {os.path.join(place, name)}')
    to = copy_to_go_back_to(names, name, tag[1:])
    try:
        with folder_fd(owner.home, (FOLDER, COPIES, to)):
            words = way_back_words(owner.folder, to)
    except OSError as e:
        raise NotAFolder(os.path.join(place, to)) from e
    return words if len(names) == 1 else f'{words}\nOther copies, each with its own {WAY_BACK_FILE}, are in {place}'


def copy_name(laptop, version):
    return time.strftime('%Y-%m-%d-%H%M%S', time.gmtime(laptop.wall_clock())) + f"-{version or 'unknown'}"


def make_copy(laptop, owner, name, notes=None, moved=lambda: None):
    """Makes the copy `name`, with the files `notes` ({name: bytes}) in it too, and returns every copy's name. `moved` is
    called as it goes on, as copy_entry does. A copy that has its name is whole, and on the disk; one that fails or is cut
    off leaves none with that name."""
    with users_folder(laptop, owner, FOLDER, 'config'):  # made when it is missing; a link stops it
        pass
    with users_folder(laptop, owner, FOLDER) as folder, users_folder(laptop, owner, FOLDER, COPIES) as copies:
        os.fchmod(copies, 0o700)
        for left in os.listdir(copies):  # half a copy, left by a power cut
            if left.startswith('.') and left.endswith('.part') and COPY_NAME.fullmatch(left[1:-len('.part')]):
                shutil.rmtree(f'/proc/self/fd/{copies}/{left}', ignore_errors=True)
        part = f'.{name}.part'  # root's alone until it is whole
        try:
            os.mkdir(part, 0o700, dir_fd=copies)
            with folder_fd(f'/proc/self/fd/{copies}', (part,)) as copy:
                copy_entry(laptop, owner, folder, copy, 'config', moved)
                for file in (COMPOSE_FILE, VERSION_FILE, '.env'):
                    if os.access(file, os.F_OK, dir_fd=folder, follow_symlinks=False):
                        copy_entry(laptop, owner, folder, copy, file)
                way_back = (way_back_words(owner.folder, name) + '\n').encode()
                for file, data in {WAY_BACK_FILE: way_back, **(notes or {})}.items():
                    swap_in(laptop, copy, file, data, owner.uid, owner.gid, 0o600)
                laptop.chown(copy, owner.uid, owner.gid)
            laptop.sync()
            os.rename(part, name, src_dir_fd=copies, dst_dir_fd=copies)
            os.fsync(copies)
        except BaseException:  # Ctrl-C too
            shutil.rmtree(f'/proc/self/fd/{copies}/{part}', ignore_errors=True)
            raise
        return sorted(n for n in os.listdir(copies) if COPY_NAME.fullmatch(n))


def copy_to_go_back_to(names, new, installing):
    """The copy the way back leads to: the new one; but when the Version being installed was already in the folder (its
    install tried again, or removed and put back), the last copy of an older Version, if there is one."""
    def version(name):
        return COPY_NAME.fullmatch(name).group(2)
    if version(new) != installing:
        return new
    older = [n for n in names if version(n) != 'unknown' and number(version(n)) < number(installing)]
    return older[-1] if older else new


def number(version):
    """A Version's number to compare by."""
    base, _, test = version.partition('-test.')
    return [int(n) for n in base.split('.')], int(test) if test else float('inf')  # a Test Version comes before it


def copy_entry(laptop, owner, source, copy, name, moved=lambda: None, inside=()):
    """Copies `name`, a file or a whole folder, from one open folder into another, for the user only. A link is copied as
    a link, never followed; anything else that is no file or folder (a socket, a pipe) is left out, and so is what is in the
    folders CACHES. `inside`: the folders on the way to `name`, from ~/codename-kaiju or a copy down. `moved` is called at
    each file, folder and megabyte: a large copy on a slow disk is not stuck."""
    moved()
    path = (*inside, name)
    kind = os.stat(name, dir_fd=source, follow_symlinks=False).st_mode
    if stat.S_ISLNK(kind):
        os.symlink(os.readlink(name, dir_fd=source), name, dir_fd=copy)
    elif stat.S_ISDIR(kind):
        os.mkdir(name, 0o700, dir_fd=copy)
        with open_entry(source, name, os.O_DIRECTORY) as old, open_entry(copy, name, os.O_DIRECTORY) as new:
            for entry in os.listdir(old) if path not in CACHES else ():
                copy_entry(laptop, owner, old, new, entry, moved, path)
            like(laptop, owner, old, new)
    elif stat.S_ISREG(kind):
        with open_entry(source, name) as old, \
                open_entry(copy, name, os.O_WRONLY | os.O_CREAT | os.O_EXCL) as new:
            users_alone(owner, old, name)
            with open(old, 'rb', closefd=False) as data, open(new, 'wb', closefd=False) as f:
                while part := data.read(1 << 20):
                    f.write(part)
                    moved()
            like(laptop, owner, old, new)


def give_to_user(laptop, owner, folder):
    """Gives the open settings folder and everything in it to the user, readable by the user only. Links are left as they
    are, never followed."""
    for name in os.listdir(folder):
        kind = os.stat(name, dir_fd=folder, follow_symlinks=False).st_mode
        if stat.S_ISDIR(kind):
            with open_entry(folder, name, os.O_DIRECTORY) as inner:
                give_to_user(laptop, owner, inner)
        elif stat.S_ISREG(kind):
            with open_entry(folder, name) as file:
                users_alone(owner, file, name)
                os.fchmod(file, os.fstat(file).st_mode & 0o700)
                laptop.chown(file, owner.uid, owner.gid)
    os.fchmod(folder, 0o700)
    laptop.chown(folder, owner.uid, owner.gid)


def users_alone(owner, file, name):
    """Stops at an open file that is not the user's and has a second name (a hard link), which may be a file of the
    computer's own: giving it, or a copy of it, to the user would give that file away."""
    st = os.fstat(file)
    if st.st_nlink > 1 and st.st_uid != owner.uid:
        raise Stop(f'{name} is also a file somewhere else on this computer (a hard link) and is not yours: move it away,\n'
                   'then copy the line again.')


@contextlib.contextmanager
def open_entry(folder, name, flags=0):
    """A descriptor of `name` in the open folder, never through a link and never waiting on a pipe."""
    fd = os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=folder)
    try:
        yield fd
    finally:
        os.close(fd)


def like(laptop, owner, old, new):
    """The copy `new` dated as `old`, with the user's part of its mode, and given to the user."""
    st = os.fstat(old)
    os.fchmod(new, st.st_mode & 0o700)
    os.utime(new, ns=(st.st_atime_ns, st.st_mtime_ns))
    laptop.chown(new, owner.uid, owner.gid)


def kept_version(folder):
    """The Version of the kept folder's compose file, as its first line says it (release/publishversion.py), or None."""
    try:
        with open_entry(folder, COMPOSE_FILE) as fd, open(fd, 'rb', closefd=False) as f:
            found = re.match(rb"# Codename: Kaiju (\d+\.\d+\.\d+(?:-test\.\d+)?)'s compose file", f.read(200))
    except OSError:
        return None
    return found and found.group(1).decode()


def way_back_words(folder, name):
    """The way back to the copy `name`, also in INSTALLATION.md; test_install.py does its steps as written. It puts
    the old compose file back too, so the folder says the Version its settings are of, and takes off the newer Version
    file: the old install line writes its own, if its Version has one."""
    day, version = COPY_NAME.fullmatch(name).groups()
    known = version != 'unknown'
    old = f'Codename: Kaiju {version}' if known else 'the Codename: Kaiju you had'
    page = f'{PAGES}/tag/v{version}' if known else PAGES
    copy = f'{COPIES}/{name}'
    back = ' '.join(f'{copy}/{n}' for n in ('config', *([COMPOSE_FILE] if known else [])))
    return (f'To go back to {old}, with the settings copied on {day}:\n'
            '  1. Copy the removal line on the Release page of the Codename: Kaiju you have now.\n'
            '  2. Copy this line. It sets the newer settings aside, in a folder named left-..., and puts the copy back:\n'
            f'       cd {shlex.quote(folder)} && mv config "$(mktemp -d left-XXXXXX)" && '
            f'rm -f {VERSION_FILE} && cp -a {back} .\n'
            f'  3. Copy the install line on the Release page of {old}:\n       {page}')


# --- 4. The port: 1337 when nothing listens there and no container publishes it, else the next free one up.
PORT = 1337
MIN_PORT, MAX_PORT = 1, 65535  # every TCP port there is
ENV_LIMIT = 64 << 10  # bytes: .env holds three lines


def valid_port(port):
    """Whether `port` is a whole TCP port number (1 to 65535)."""
    return isinstance(port, int) and not isinstance(port, bool) and MIN_PORT <= port <= MAX_PORT


def pick_port(laptop, kept=None):
    """A put-back keeps the port it had when that is still free."""
    taken = laptop.listening_ports() | published_ports(laptop)
    if kept is not None and kept not in taken:
        print(f'Codename: Kaiju keeps port {kept}.')
        return kept
    port = PORT
    while port in taken and port <= MAX_PORT:
        port += 1
    if port > MAX_PORT:
        raise Stop(f'No free port between {PORT} and {MAX_PORT} was found.')
    if kept is not None:
        print(f'Port {kept}, which Codename: Kaiju had, is taken now, so Codename: Kaiju uses port {port}.')
    else:
        print(f'Port {PORT} is taken, so Codename: Kaiju uses port {port}.' if port != PORT else f'Codename: Kaiju uses port {port}.')
    return port


# A line of .env as Docker Compose reads such a file: spaces before the name and around the `=`, `export` before the name,
# the number in single or double quotes, spaces and then a comment behind it (behind a bare number the `#` needs a space
# before it: Compose takes `1450#` for the value). Of two lines for one name the last counts, and a byte order mark before
# the first is passed over. Anything else Compose would not take for that number either.
ENV_NUMBER = re.compile(rb"""[ \t]*(?:(["'])([0-9]{1,10})\1[ \t\r]*(?:\#.*)?|([0-9]{1,10})[ \t\r]*(?: \#.*)?)""")
BOM = b'\xef\xbb\xbf'
COMPOSE_USER = 1000  # the user and the group a Version's compose file runs Codename: Kaiju as when .env names none


def env_line(name):
    """The pattern of `name`'s lines in .env's bytes; its group is what follows the `=`."""
    return re.compile(rb'^[ \t]*(?:export[ \t]+)?' + name.encode() + rb'[ \t]*=([^\n]*)$', re.M)


def without_mark(data):
    """(the byte order mark .env's bytes start with, or none; the bytes after it)."""
    return (BOM, data[len(BOM):]) if data.startswith(BOM) else (b'', data)


def number_of(value):
    """The whole number Compose reads from what follows a line's `=`, or None."""
    found = ENV_NUMBER.fullmatch(value)
    return int(found[2] or found[3]) if found else None


def read_env(inside):
    """(bytes, mode) of .env in the open folder ~/codename-kaiju, or None: read without following a link, and only when it
    is a plain file of at most ENV_LIMIT bytes."""
    try:
        with open_entry(inside, '.env') as fd:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                return None
            with open(fd, 'rb', closefd=False) as f:
                data = f.read(ENV_LIMIT + 1)
    except OSError:
        return None
    return None if len(data) > ENV_LIMIT else (data, stat.S_IMODE(st.st_mode))


def kept_port(folder):
    """The port in a kept folder's own values (.env), or None when it holds none. Opened down from the home folder without
    following a link, within ENV_LIMIT bytes, and accepted only as a port number."""
    try:
        with folder_fd(*in_folder(folder)) as inside:
            found = read_env(inside)
    except OSError:
        return None
    lines = env_line(PORT_NAME).findall(without_mark(found[0])[1]) if found else None
    port = number_of(lines[-1]) if lines else None  # the last line counts
    return port if valid_port(port) else None


def name_owner_in_env(laptop, owner):
    """Has the folder's own values (.env) name `owner` as the user Codename: Kaiju runs as, for Docker Compose run by hand in
    the folder and for a Version up to 0.9.4, whose helper has Compose read the user there. A line that names that user
    already stays as it is, and so does every other line, the port's too; a line that is missing is added, unless the
    compose file's own user is that one. Returns whether it wrote: nothing, where there is no plain file of at most
    ENV_LIMIT bytes."""
    with users_folder(laptop, owner, FOLDER) as folder:
        found = read_env(folder)
        if found is None:
            return False
        data, mode = found
        bom, new = without_mark(data)
        for name, number in (('CODENAME_KAIJU_UID', owner.uid), ('CODENAME_KAIJU_GID', owner.gid)):
            line = f'{name}={number}'.encode()
            if env_line(name).search(new):  # a line end of Windows stays
                new = env_line(name).sub(lambda m, number=number, line=line: m[0] if number_of(m[1]) == number else
                                         line + m[1][len(m[1].rstrip(b'\r')):], new)
            elif number != COMPOSE_USER:
                new += (b'\n' if new and not new.endswith(b'\n') else b'') + line + b'\n'
        if bom + new == data:
            return False
        swap_in(laptop, folder, '.env', bom + new, owner.uid, owner.gid, mode, sync=True)
        return True


def published_ports(laptop):
    """The host ports Docker's running containers publish, as `docker ps` shows them (0.0.0.0:8000-8001->80-81/tcp)."""
    ports = set()
    for low, high in re.findall(r':(\d+)(?:-(\d+))?->', laptop.run(['docker', 'ps', '--format', '{{.Ports}}'], env=docker_env())[1]):
        ports.update(range(int(low), int(high or low) + 1))
    return ports


# --- 5. The helper: this program, copied where only root can change it (outside ~/codename-kaiju), run as a
# system service by its run command, started after Docker at boot and again whenever it stops.
HELPER_PLACE = '/usr/local/lib/codename-kaiju'
HELPER_UNIT = 'codename-kaiju-helper.service'
UNIT_PLACE = '/etc/systemd/system'
PYTHON = '/usr/bin/python3'  # Ubuntu's own, never a python the user could change


def set_up_helper(laptop, owner, port, programs, afresh):
    """Puts in and starts the helper and the rescue program from `programs` ({name: checked bytes}), that helper being the
    last working one too. `afresh`, the install: nothing a previous install began is left. Else, the repair line: an
    update's marks and before/ stay, and the helper ends what was begun."""
    print('Setting up the helper, which tells Codename: Kaiju this computer\'s address and keeps it awake while a video plays')
    stop_helper(laptop)  # nothing may act on the marks meanwhile
    place = laptop.system_path(HELPER_PLACE)
    if afresh:
        for mark in (HAND_OVER, BEGUN):
            with contextlib.suppress(FileNotFoundError):
                os.remove(os.path.join(place, mark))
        for left in (BEFORE, LAST_WORKING):
            if os.path.lexists(os.path.join(place, left)):
                shutil.rmtree(os.path.join(place, left))
    else:
        end_hand_over(laptop)
    shutil.rmtree(laptop.system_path(RUN_PLACE), ignore_errors=True)  # an earlier helper's sign of life
    unit = helper_unit(owner.folder, port)
    # last-working/ first: cut off in between, the new helper in place must not find the old one to put back
    for program_place, unit_place in ((f'{HELPER_PLACE}/{LAST_WORKING}',) * 2, (HELPER_PLACE, UNIT_PLACE)):
        write_as_root(laptop, program_place, PROGRAM_FILE, programs[PROGRAM_FILE])
        write_as_root(laptop, unit_place, HELPER_UNIT, unit)
    write(laptop, owner, (FOLDER, 'config', ALIVE_FILE), b'')  # from here on Codename: Kaiju watches the helper
    systemctl(laptop, ['daemon-reload'], ['enable', HELPER_UNIT], ['restart', HELPER_UNIT])
    set_up_rescue(laptop, owner.folder, programs[RESCUE_FILE])
    print('Set up the helper')


def stop_helper(laptop):
    """Stops the rescue program, so it cannot start the helper again, and then the helper; a missing one is fine."""
    for unit in (RESCUE_TIMER, RESCUE_UNIT, HELPER_UNIT):
        laptop.run(['systemctl', 'stop', unit])


def helper_unit(folder, port):
    return (
        '[Unit]\n'
        "Description=Codename: Kaiju's helper: tells Codename: Kaiju this computer's address, keeps it awake while a video plays\n"
        'After=docker.service network-online.target\n'
        'Wants=network-online.target\n\n'
        '[Service]\n'
        f'ExecStart={PYTHON} -I {HELPER_PLACE}/{PROGRAM_FILE} run {unit_arg(folder)} {port}\n'
        'Restart=always\n'
        'RestartSec=10\n\n'
        '[Install]\n'
        'WantedBy=multi-user.target\n').encode()


def with_port(unit, port):
    """A helper's service file, of whichever Version, with `port` as the one the helper is started with."""
    return re.sub(rb'^(ExecStart=.* )\d+[ \t]*$', rb'\g<1>%d' % port, unit, flags=re.M)


def systemctl(laptop, *steps):
    for step in steps:
        code, _, errors = laptop.run(['systemctl', *step])
        if code != 0:
            raise Stop(f"Could not set up Codename: Kaiju's helper (systemctl {' '.join(step)}):\n  {errors.strip()}")


# The rescue program: beside the helper, started once a minute by a timer of the service manager.
RESCUE_UNIT, RESCUE_TIMER = 'codename-kaiju-rescue.service', 'codename-kaiju-rescue.timer'
# In the helper's own folder: the marks of a hand-over and of an update that began, the Version before, and the helper to
# come back to.
HAND_OVER, BEGUN, BEFORE, LAST_WORKING = 'hand-over.json', 'begun.json', 'before', 'last-working'


def set_up_rescue(laptop, folder, program):
    """The program and its timer. Its starts are kept out of the computer's log; what it says is in it."""
    write_as_root(laptop, HELPER_PLACE, RESCUE_FILE, program)
    write_as_root(laptop, UNIT_PLACE, RESCUE_UNIT, (
        '[Unit]\n'
        "Description=Codename: Kaiju's rescue program: puts a working helper back\n\n"
        '[Service]\n'
        'Type=oneshot\n'
        f'ExecStart={PYTHON} -I {HELPER_PLACE}/{RESCUE_FILE} look {unit_arg(folder)}\n'
        'TimeoutStartSec=300\n'
        'SyslogLevel=notice\n'
        'LogLevelMax=notice\n').encode())
    write_as_root(laptop, UNIT_PLACE, RESCUE_TIMER, (
        '[Unit]\n'
        "Description=Starts Codename: Kaiju's rescue program every minute\n\n"
        '[Timer]\n'
        'OnCalendar=minutely\n'
        'AccuracySec=5s\n\n'
        '[Install]\n'
        'WantedBy=timers.target\n').encode())
    systemctl(laptop, ['daemon-reload'], ['enable', RESCUE_TIMER], ['restart', RESCUE_TIMER])


def update_rescue(laptop, folder, program, version_file, signature):
    """Puts in a new Version's rescue program, once it ran and found its own Version's signature right; whether it did.
    For an update that passed its check: one that does not run is not used, and the update still passes."""
    try:
        with tempfile.TemporaryDirectory(prefix='codename-kaiju-') as place:  # root's alone
            paths = [os.path.join(place, name) for name in (RESCUE_FILE, VERSION_FILE, SIGNATURE_FILE)]
            for path, data in zip(paths, (program, version_file, signature)):
                with open(path, 'wb') as f:
                    f.write(data)
            code, _, errors = laptop.run([PYTHON, '-I', paths[0], 'check', *paths[1:]])
        if code != 0:
            raise Stop(errors.strip())
        set_up_rescue(laptop, folder, program)
    except (Stop, OSError) as e:
        print(f"The new Version's rescue program was not put in: {e}", file=sys.stderr, flush=True)
        return False
    return True


# repair: the line Codename: Kaiju's pages show when the helper cannot be repaired by itself. It is the newest Version's
# program, so now/, the files of the Version that runs, stays as it is; one that cannot be read is filled again with that
# Version's files, as without it no Version is found and no helper handed over to. It runs as root on a computer that
# has the owner's keys already, in the rescue program: a Version they did not sign is refused before anything but its
# Version file and signature is downloaded, and before any helper is put in or started.
def repair(laptop, tag):
    owner = owner_behind_sudo(laptop, 'repairs its helper')
    if not all(os.path.isfile(os.path.join(owner.folder, f)) for f in (COMPOSE_FILE, '.env')) or \
            not os.path.isdir(os.path.join(owner.folder, 'config')):
        raise Stop(f'There is no Codename: Kaiju in {owner.folder} to repair. Nothing was changed.\n'
                   'To install it, copy the install line on its Release page.')
    mend_now(laptop)
    now = installed_number(laptop)
    with folder_fd(owner.home, (FOLDER,)) as folder:
        runs = now or kept_version(folder)
    if runs and number(tag[1:]) < number(runs):
        raise Stop(f'Codename: Kaiju {tag[1:]} is older than Codename: Kaiju {runs}, which runs. Nothing was changed.\n'
                   "Copy the line again from Codename: Kaiju's page.")
    files = download_version(laptop, tag, signed=True)
    has_compose = has_compose_file(laptop, NOW)
    lost = (now is None or not has_compose) and not os.path.lexists(os.path.join(laptop.system_path(HELPER_PLACE), BEGUN))
    old = files if runs == tag[1:] else lost and runs and files_of(laptop, runs)
    try:
        if lost and old:
            keep_version(laptop, old)
        set_up_helper(laptop, owner, kept_port(owner.folder) or PORT, files, afresh=False)
    except BaseException as e:  # Ctrl-C too: the helper and its rescue program never stay stopped
        for step in (['daemon-reload'], ['start', HELPER_UNIT], ['start', RESCUE_TIMER]):
            laptop.run(['systemctl', *step])
        if not isinstance(e, (Stop, OSError)):  # an OSError: a full disk, a file that cannot be changed
            raise
        raise Stop(f"Codename: Kaiju's helper could not be repaired:\n  {e}\n"
                   'Your settings were not touched. Once that is solved, copy the line again.') from e
    print("\nCodename: Kaiju's helper is repaired. Your settings were not touched.")
    if (now is None or not has_compose) and not (lost and old):
        print('\nThe files that say which Version runs are lost, so Codename: Kaiju offers no newer Version. To mend that, copy the\n'
              f'removal line and then the install line on its Release page, which keeps your settings:\n  {PAGES}')


def files_of(laptop, version):
    """The files of a Version that is not this program's, or None: the helper is repaired without them too."""
    try:
        return download_version(laptop, f'v{version}', own=False, signed=True)
    except Stop as e:
        print(f"Codename: Kaiju {version}'s files are not all there: {str(e).splitlines()[0]}")
        return None


def end_hand_over(laptop):
    """Leaves the hand-over's mark as the rescue program does after putting a helper back: an update's as started, so
    this helper ends it rather than carrying it on; a repair's goes."""
    mark = read_mark(laptop)
    if mark is None:
        return
    if mark.get('why') == 'repair':
        os.remove(os.path.join(laptop.system_path(HELPER_PLACE), HAND_OVER))
    else:
        write_as_root(laptop, HELPER_PLACE, HAND_OVER, as_line({**mark, 'started': True, 'putBack': True}))


# The files of the Version that runs, in the helper's own folder under now/, before the helper starts: the Updater
# and the rescue program go by these, never by the ones in the user's folder.
NOW = 'now'
NOW_NEW, NOW_OLD = f'.{NOW}.new', f'.{NOW}.old'  # beside it while it is replaced; with NOW_OLD there, NOW_NEW is whole


def keep_version(laptop, files):
    """Fills now/ with exactly these files, so no file of another Version stays."""
    mend_now(laptop)
    make_beside(laptop, NOW, files)
    swap_folder(laptop, NOW)
    shutil.rmtree(os.path.join(laptop.system_path(HELPER_PLACE), NOW_OLD), ignore_errors=True)


def make_beside(laptop, name, files):
    """Makes the folder .<name>.new in the helper's own folder, with exactly these files, all on the disk."""
    place = laptop.system_path(HELPER_PLACE)
    os.makedirs(place, exist_ok=True)
    with folder_fd(place, ()) as folder:
        laptop.chown(folder, 0, 0)  # root's before anything goes in, whatever was there
        os.fchmod(folder, 0o755)
        for left in (f'.{name}.old', f'.{name}.new'):  # left by a power cut
            shutil.rmtree(os.path.join(place, left), ignore_errors=True)
        os.mkdir(f'.{name}.new', dir_fd=folder)
        with folder_fd(place, (f'.{name}.new',)) as inner:
            laptop.chown(inner, 0, 0)
            os.fchmod(inner, 0o755)
            for file, data in files.items():
                swap_in(laptop, inner, file, data, 0, 0, sync=True)
        os.fsync(folder)


def swap_folder(laptop, name):
    """Puts .<name>.new, made by make_beside, in <name>'s place by two renames, which need no room on the disk; the folder
    before stays as .<name>.old. Cut off in between, it is done by calling this again (now/ also by mend_now)."""
    place = laptop.system_path(HELPER_PLACE)
    path, new, old = (os.path.join(place, n) for n in (name, f'.{name}.new', f'.{name}.old'))
    if not os.path.lexists(new):
        return
    if os.path.lexists(path):
        shutil.rmtree(old, ignore_errors=True)
        os.rename(path, old)
    os.rename(new, path)
    with folder_fd(place, ()) as folder:
        os.fsync(folder)


def mend_now(laptop):
    """Puts the new now/ in when swap_folder was cut off between its two renames."""
    now, new, old = (os.path.join(laptop.system_path(HELPER_PLACE), name) for name in (NOW, NOW_NEW, NOW_OLD))
    if os.path.lexists(old) and not os.path.lexists(now):
        os.rename(new, now)


def files_in(laptop, name):
    """{name: bytes} of the files in one of the folders in the helper's own."""
    place, files = os.path.join(laptop.system_path(HELPER_PLACE), name), {}
    for file in os.listdir(place):
        with open(os.path.join(place, file), 'rb') as f:
            files[file] = f.read()
    return files


def now_programs(laptop):
    """Both programs from now/: the bytes held against the Version file are the ones put in."""
    with folder_fd(laptop.system_path(HELPER_PLACE), (NOW,)) as now:
        programs = {}
        for name in (PROGRAM_FILE, RESCUE_FILE):
            with open_entry(now, name) as fd, open(fd, 'rb', closefd=False) as f:
                programs[name] = f.read()
    return programs


def unit_arg(text):
    """One argument of a systemd unit's ExecStart, quoted so systemd reads it back whole (its own \\, \", % and $)."""
    return '"' + text.replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%').replace('$', '$$') + '"'


def write_as_root(laptop, place, name, data):
    """A file only root can change, in one of the computer's own folders, swapped in whole so a running helper never reads
    half of it, and a power cut leaves the old one or the new one."""
    path = laptop.system_path(place)
    os.makedirs(path, exist_ok=True)
    with folder_fd(path, ()) as folder:
        if place.startswith(HELPER_PLACE):  # the helper's own folder and those in it: root's, whatever was there
            laptop.chown(folder, 0, 0)
            os.fchmod(folder, 0o755)
        swap_in(laptop, folder, name, data, 0, 0, sync=True)


# --- 6. Start: compose up in the folder, then wait until Codename: Kaiju answers on its port. When
# it does not, say what is not running and the log's last lines, and leave things as they are for the removal line. A
# download that ran out of time is only unfinished: Docker keeps the parts it has, and the install line goes on. A stopped
# container of an older Version's that the compose file does not have goes.
WAIT, EVERY, LOG_LINES = 180, 2, 30


def start(laptop, owner, port):
    folder = owner.folder
    print('Starting Codename: Kaiju (the first start downloads it, which can take a few minutes)')
    cmd, env = compose(laptop, folder, NOW), compose_env(owner, port)
    code, _, errors = laptop.run([*cmd, 'up', '-d', '--remove-orphans'], cwd=folder, env=env)
    # With a container running, it was past the download, and the install line would refuse (not_running_already).
    if code == TIMED_OUT and not project_containers(laptop, every=False):
        raise Stop(f'Downloading Codename: Kaiju took more than {laptop.run_limit // 60} minutes, so the install stopped.\n'
                   'Copy the install line again: it carries on with what is already downloaded.')
    if code != 0:
        raise Stop(f'Codename: Kaiju did not start:\n  {errors.strip()}\n' + not_running(laptop, owner, port))
    print(f'Waiting for Codename: Kaiju to answer on port {port}')
    until = laptop.now() + WAIT
    while not answers(laptop, port):
        if laptop.now() >= until:
            raise Stop(f'Codename: Kaiju did not answer on port {port} within {WAIT // 60} minutes.\n'
                       + not_running(laptop, owner, port))
        laptop.sleep(EVERY)


def answers(laptop, port):
    try:
        laptop.ask_codename_kaiju(port, '/health', 5, SMALL)
    except Unreachable:
        return False
    return True


def has_compose_file(laptop, place):
    """Whether `<HELPER_PLACE>/<place>/` holds the helper's own copy of the compose file, as a plain file."""
    path = os.path.join(laptop.system_path(HELPER_PLACE), place, COMPOSE_FILE)
    return not os.path.islink(path) and os.path.isfile(path)


def compose_file_in(laptop, place):
    """The path to the helper's own copy of the compose file in `<HELPER_PLACE>/<place>/`."""
    if not has_compose_file(laptop, place):
        raise Stop(f"Codename: Kaiju's compose file ({HELPER_PLACE}/{place}/{COMPOSE_FILE}) is missing.")
    return os.path.join(laptop.system_path(HELPER_PLACE), place, COMPOSE_FILE)


def compose(laptop, folder, place):
    """Docker Compose, on the helper's own signed copy of the compose file in `<HELPER_PLACE>/<place>/`, with the owner's
    folder as the project directory so `./config` means their settings folder. `--env-file /dev/null` keeps Compose from
    reading the folder's `.env`; the checked port and the folder's owner come from the process environment."""
    return ['docker', 'compose', '--project-directory', folder, '-p', PROJECT,
            '-f', compose_file_in(laptop, place), '--env-file', '/dev/null']


def compose_env(owner, port):
    """The environment Docker Compose is run with: Docker's (docker_env), the folder's owner and the checked port."""
    if owner.uid == 0 or owner.gid == 0:
        raise Stop("Codename: Kaiju's folder belongs to root, and Codename: Kaiju never runs as root.\n"
                   'Give the folder to your own user, or remove and install Codename: Kaiju again, then try again.')
    if not valid_port(port):
        raise Stop(f'Port {port} is not a port Codename: Kaiju can use (choose a number from {MIN_PORT} to {MAX_PORT}).')
    return {**docker_env(), PORT_NAME: str(port), 'CODENAME_KAIJU_UID': str(owner.uid), 'CODENAME_KAIJU_GID': str(owner.gid)}


def not_running(laptop, owner, port):
    """What of the folder's compose project is not running, and the last lines of its log."""
    folder, cmd, env = owner.folder, compose(laptop, owner.folder, NOW), compose_env(owner, port)
    out = laptop.run([*cmd, 'ps', '-a', '--format', 'json'], cwd=folder, env=env)[1].strip()
    try:
        found = json.loads(out) if out.startswith('[') else [json.loads(line) for line in out.splitlines() if line]
    except ValueError:
        found = []
    down = [f"{c.get('Service')} ({', '.join(x for x in (c.get('State'), c.get('Health')) if x)})" for c in found
            if c.get('State') != 'running' or c.get('Health') == 'unhealthy']
    words = f"Not running: {', '.join(down)}." if down else 'Its containers are running, but Codename: Kaiju does not answer.'
    log = laptop.run([*cmd, 'logs', '--no-color', '--tail', str(LOG_LINES)], cwd=folder, env=env)[1].rstrip()
    return (f'{words}\nThe last lines of its log:\n{log}\n'
            f'Codename: Kaiju is left as it is in {folder}; the removal line on the Release page takes it off.')


# --- 7. The icon: a desktop entry for the user, with Codename: Kaiju's icon as the image serves it, opening Codename: Kaiju.
# Both in the user's home folder, as its folders' names.
ICON = ('.local', 'share', 'icons', 'codename-kaiju.png')
ICON_SIZE = 5 << 20  # the most bytes read of it
DESKTOP_ENTRY = ('.local', 'share', 'applications', 'codename-kaiju.desktop')


def add_icon(laptop, owner, port):
    lines = ['[Desktop Entry]', 'Type=Application', 'Name=Codename: Kaiju', 'Comment=Open Codename: Kaiju in the browser',
             f'Exec=xdg-open http://localhost:{port}', 'Terminal=false', 'Categories=AudioVideo;Video;']
    try:
        png = laptop.ask_codename_kaiju(port, '/icon-512.png', 10, ICON_SIZE)
    except Unreachable:
        png = None  # the entry still opens Codename: Kaiju, with the desktop's own icon
    try:
        if png:
            write(laptop, owner, ICON, png)
            lines.append(f'Icon={os.path.join(owner.home, *ICON)}')
        write(laptop, owner, DESKTOP_ENTRY, ('\n'.join(lines) + '\n').encode())
    except NotAFolder as e:  # Codename: Kaiju runs already: the icon is left out, and the rest goes on
        print(f'No Codename: Kaiju icon: {e.path} is a link or a file, not a folder, and Codename: Kaiju writes only in folders of\n'
              f'its own. Open Codename: Kaiju at http://localhost:{port}.')
        return
    print('Added a Codename: Kaiju icon to your apps')


def move_icon(laptop, owner, port):
    """Has the icon open Codename: Kaiju on `port`: only the line add_icon wrote for that changes, whatever else the user
    made of the file. An icon that is gone, or no plain file, is left as it is, and nothing here stops an update."""
    try:
        with folder_fd(owner.home, DESKTOP_ENTRY[:-1]) as apps:
            with open_entry(apps, DESKTOP_ENTRY[-1]) as fd, open(fd, 'rb', closefd=False) as f:
                st = os.fstat(fd)
                old = f.read(ENV_LIMIT + 1) if stat.S_ISREG(st.st_mode) else b''
            new = re.sub(rb'^(Exec=xdg-open http://localhost:)\d+[ \t]*$', rb'\g<1>%d' % port, old, flags=re.M)
            if new != old and len(old) <= ENV_LIMIT:
                swap_in(laptop, apps, DESKTOP_ENTRY[-1], new, owner.uid, owner.gid, stat.S_IMODE(st.st_mode))
    except FileNotFoundError:
        pass
    except OSError as e:
        print(f"The icon's port could not be changed: {e}", file=sys.stderr, flush=True)


# --- 8. Three checks that change nothing: each says what to do, and neither is changed.
def docker_at_boot(laptop):
    if laptop.run(['systemctl', 'is-enabled', 'docker.service'])[1].strip() == 'enabled':
        return None
    return ('Docker does not start when the computer starts, so Codename: Kaiju will not come back by itself after a restart.\n'
            'To turn it on, run:\n  sudo systemctl enable docker.service containerd.service')


OPENSSL = '/usr/bin/openssl'  # as the rescue program runs it


def can_check_signatures(laptop):
    code, says, _ = laptop.run([OPENSSL, 'version'])
    found = re.match(r'OpenSSL (\d+)\.', says)
    if code == 0 and found and int(found[1]) >= 3:
        return None
    return ("Codename: Kaiju cannot update itself on this computer: checking that a new Version is Codename: Kaiju's own needs\n"
            'OpenSSL 3 or newer, which Ubuntu has from 22.04 on. Everything else works. For a newer Codename: Kaiju, look at its\n'
            'Release page:\n'
            f'  {PAGES}')


SLEEP_SCHEMA = 'org.gnome.settings-daemon.plugins.power'
HELPER_FILE = 'helper.json'  # in Codename: Kaiju's settings folder: the computer's facts Codename: Kaiju reads


def desktop_sleep(laptop, owner):
    """Whether the user's desktop sleeps by itself when plugged in, asked as the user; the fact goes in the helper's file,
    where Codename: Kaiju's first-time setup reads it."""
    sleeps = desktop_sleeps(laptop, owner)
    if sleeps is None:
        return ('Could not tell whether this computer sleeps by itself when plugged in. If it does, the TV loses Codename: Kaiju\n'
                'while it sleeps: look in Settings → Power, under Automatic Suspend.')
    with users_folder(laptop, owner, FOLDER, 'config') as config:
        facts = read_facts(config)
        facts['desktopSleepsWhenPluggedIn'] = sleeps
        write_facts(laptop, config, facts, owner.uid, owner.gid)
    if not sleeps:
        return None
    return ('This computer goes to sleep by itself when plugged in, and the TV loses Codename: Kaiju while it sleeps.\n'
            'To turn it off: Settings → Power → Automatic Suspend, and turn off "When Plugged In".')


def desktop_sleeps(laptop, owner):
    run = f'/run/user/{owner.uid}'
    as_user = ['runuser', '-u', owner.name, '--', 'env', f'HOME={owner.home}', f'XDG_RUNTIME_DIR={run}',
               f'DBUS_SESSION_BUS_ADDRESS=unix:path={run}/bus', 'gsettings', 'get', SLEEP_SCHEMA]
    kind = laptop.run([*as_user, 'sleep-inactive-ac-type'])
    timeout = laptop.run([*as_user, 'sleep-inactive-ac-timeout'])
    if kind[0] != 0 or timeout[0] != 0:
        return None
    try:
        seconds = int(timeout[1].split()[-1])  # '1200', or 'uint32 1200'
    except (ValueError, IndexError):
        return None
    return kind[1].strip() != "'nothing'" and seconds > 0


# --- remove: the Release page's second line. It takes off the compose project codename-kaiju (its containers and
# network, found by Compose's own labels, so no other project's), the images the compose files of the Version that runs and
# of the one before name by fingerprint, the icon and the helper, and keeps ~/codename-kaiju with the settings. The helper is
# stopped first: in the middle of an update it would start Codename: Kaiju again. Each step goes on when its piece is
# already gone, and says so; nothing else of Docker's is touched.
PROJECT = 'codename-kaiju'  # the everyday Codename: Kaiju's compose project; the development copy is codename-kaiju-dev
PROJECT_LABEL = f'label=com.docker.compose.project={PROJECT}'


def remove(laptop):
    owner = owner_behind_sudo(laptop, 'removes')
    folder = owner.folder
    print('Removing Codename: Kaiju')
    stop_helper(laptop)
    left = []  # what could not be removed, said at the end; the line then fails
    if not laptop.which('docker'):
        print('Docker is not installed, so there are no Codename: Kaiju containers or images to remove')
    elif laptop.run(['docker', 'info'], env=docker_env())[0] != 0:
        left.append("Can't connect to the Docker daemon, so Codename: Kaiju's containers and images are still there. Start\n"
                    'Docker and copy the removal line again:\n  sudo systemctl start docker')
    else:
        left += remove_containers(laptop)
        left += remove_images(laptop, owner)
    remove_icon(owner)
    remove_helper(laptop)
    remove_helper_marks(owner)
    done = 'Codename: Kaiju is partly removed (what is left is said below).' if left else 'Codename: Kaiju is removed.'
    if os.path.isdir(folder):
        print(f'\n{done} Kept {folder}, with your settings: copy the install line on a Release page to\n'
              'put Codename: Kaiju back as it was.')
    else:
        print(f'\n{done} There is no {folder}, so there were no settings to keep.')
    if left:
        raise Stop('\n'.join(left))


def project_containers(laptop, every=True, sure=False):
    """[(name, state, the folder compose ran in)] of the project's containers; every=False: the running ones only. `sure`:
    stops when Docker does not answer, rather than finding none."""
    argv = ['docker', 'ps', *(['-a'] if every else []), '--filter', PROJECT_LABEL,
            '--format', '{{.Names}}\t{{.State}}\t{{.Label "com.docker.compose.project.working_dir"}}']
    code, out, errors = laptop.run(argv, env=docker_env())
    if sure and code != 0:
        raise Stop(f'Docker did not answer: {one_line(errors)}')
    return [tuple((line.split('\t') + ['', ''])[:3]) for line in out.splitlines() if line.strip()]


def remove_containers(laptop):
    """Removes the project's containers, then its network; what Docker refuses is returned with Docker's words."""
    containers = [c[0] for c in project_containers(laptop)]
    networks = laptop.run(['docker', 'network', 'ls', '--filter', PROJECT_LABEL, '--format', '{{.Name}}'], env=docker_env())[1].split()
    return [*docker_remove(laptop, ['docker', 'rm', '-f'], containers, "Codename: Kaiju's containers", 'were'),
            *docker_remove(laptop, ['docker', 'network', 'rm'], networks, "Codename: Kaiju's network", 'was')]


def docker_remove(laptop, rm, names, what, was):
    if not names:
        print(f'{what} {was} already gone')
        return []
    code, _, errors = laptop.run([*rm, *names], env=docker_env())
    if code != 0:
        return [f"Kept {what} ({', '.join(names)}): {errors.strip()}"]
    print(f"Removed {what} ({', '.join(names)})")
    return []


COMPOSE_LIMIT = 1 << 20  # bytes of a compose file read for its images; the published one is a few hundred


def remove_images(laptop, owner):
    """Removes the images named by fingerprint in the folder's compose file and in those the helper keeps: the Version
    before's, and those of an update that was under way."""
    kept = [f'{dot}{name}{end}' for name in (NOW, BEFORE) for dot, end in (('', ''), ('.', '.new'), ('.', '.old'))]
    refs, found = {}, False
    for top, names in ((owner.home, (FOLDER,)), *((laptop.system_path(HELPER_PLACE), (name,)) for name in kept)):
        text = compose_text(top, names)
        if text is not None:
            for ref in image_refs(text):
                refs.setdefault(ref.split('@')[1], ref)
            found = True
    if not found:
        print(f'There is no compose file in {owner.folder} naming Codename: Kaiju\'s images, so no image was removed')
    return remove_these_images(laptop, refs.values())


def compose_text(top, names):
    """The compose file in <top>/<names...> as text, or None: none there, or a link, a folder or a pipe in its place (a
    link is never followed, the folders' names neither), or one past COMPOSE_LIMIT."""
    try:
        with folder_fd(top, names) as folder, open_entry(folder, COMPOSE_FILE) as fd:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                return None
            with open(fd, 'rb', closefd=False) as f:
                data = f.read(COMPOSE_LIMIT + 1)
    except OSError:
        return None
    return None if len(data) > COMPOSE_LIMIT else data.decode(errors='replace')


def image_refs(compose_text):
    """The images a compose file names by fingerprint. The indent is spaces and tabs only, so blank lines are not tried
    from every start."""
    return re.findall(r'^[ \t]+image:\s*["\']?(\S+?@sha256:[0-9a-f]{64})', compose_text, re.M)


def remove_these_images(laptop, refs):
    """Never forced: an image another container uses (one of the user's own) is kept and said;
    one Docker keeps for another reason is returned with Docker's words."""
    left = []
    for ref in refs:
        gone, image, _ = laptop.run(['docker', 'image', 'inspect', '--format', '{{.Id}}', ref], env=docker_env())
        if gone != 0:
            print(f'The image {ref} was already gone')
            continue
        code, _, errors = laptop.run(['docker', 'image', 'rm', ref], env=docker_env())
        if code == 0:
            print(f'Removed the image {ref}')
            continue
        users = laptop.run(['docker', 'ps', '-a', '--filter', f'ancestor={image.strip()}', '--format', '{{.Names}}'],
                           env=docker_env())[1]
        if users.strip():
            print(f"Kept the image {ref}: another container uses it ({', '.join(users.split())})")
        else:
            left.append(f'Kept the image {ref}: {errors.strip()}')
    return left


def remove_icon(owner):
    found = False
    for names in (DESKTOP_ENTRY, ICON):
        for name in (names[-1], f'.{names[-1]}.new'):  # and what a write cut off left beside it (swap_in)
            try:
                with folder_fd(owner.home, names[:-1]) as folder:
                    os.unlink(name, dir_fd=folder)  # a link there is taken off itself, never what it points at
                found |= name == names[-1]
            except (FileNotFoundError, NotADirectoryError):
                pass
            except OSError as e:
                if e.errno != errno.ELOOP:  # a folder on the way that is a link: not Codename: Kaiju's to touch
                    raise
    print('Removed the Codename: Kaiju icon' if found else 'The Codename: Kaiju icon was already gone')


# Where `systemctl enable` links each service that starts by itself; disable takes the link off, and the removal does too.
WANTS = {HELPER_UNIT: 'multi-user.target.wants', RESCUE_TIMER: 'timers.target.wants'}


def remove_helper(laptop):
    """The rescue program goes first, so it cannot put the helper back. With them go their start links and what a write cut
    off left beside them, also when the services themselves are gone already."""
    units_place = laptop.system_path(UNIT_PLACE)
    units = [u for u in (RESCUE_TIMER, RESCUE_UNIT, HELPER_UNIT) if os.path.lexists(os.path.join(units_place, u))]

    def leftovers():
        return [p for p in (*(os.path.join(units_place, f'.{u}.new') for u in (RESCUE_TIMER, RESCUE_UNIT, HELPER_UNIT)),
                            *(os.path.join(units_place, wants, u) for u, wants in WANTS.items())) if os.path.lexists(p)]
    place = laptop.system_path(HELPER_PLACE)
    if not units and not leftovers() and not os.path.lexists(place):
        shutil.rmtree(laptop.system_path(RUN_PLACE), ignore_errors=True)  # its sign of life, which a restart would empty too
        print("Codename: Kaiju's helper was already gone")
        return
    for unit in units:
        laptop.run(['systemctl', 'stop', unit] if unit == RESCUE_UNIT else ['systemctl', 'disable', '--now', unit])
        os.remove(os.path.join(units_place, unit))
    for left in leftovers():
        os.remove(left)  # a link goes itself, never what it points at
    laptop.run(['systemctl', 'daemon-reload'])
    shutil.rmtree(place, ignore_errors=True)
    shutil.rmtree(laptop.system_path(RUN_PLACE), ignore_errors=True)
    print("Removed Codename: Kaiju's helper and its rescue program")


def remove_helper_marks(owner):
    """The helper's own files in the settings folder, which are no settings: its sign of life (Codename: Kaiju would look for
    a helper that is not there), and what the two pass each other (PASSING). Everything else there stays. A settings
    folder that is a link is not followed."""
    try:
        with folder_fd(owner.home, (FOLDER, 'config')) as config:
            for name in (ALIVE_FILE, *PASSING):
                take_away(config, name)
    except (FileNotFoundError, NotADirectoryError):
        pass
    except OSError as e:
        if e.errno != errno.ELOOP:
            raise


# --- run: the helper's loop, run as root by its service. It reads only fixed files, as data, and never runs
# or opens anything a file names. Its jobs: the computer's address once a round; keeping the computer awake while a
# video plays, at each look; looking for a newer Version; taking a request,
# to update, to go back or to look at once.
ROUND = 60  # seconds between rounds
LOOK = 15  # seconds between looks at the "playing" file
ASK = 5  # seconds between looks for a request to update, or to look for a newer Version


def run(laptop, folder, port):
    print(f'Codename: Kaiju\'s helper, for {folder} on port {port}', flush=True)
    try:
        mend_now(laptop)
    except OSError as e:
        print(f'{HELPER_PLACE}/{NOW} could not be put back: {e}', file=sys.stderr, flush=True)
    awake, looking, alive = Awake(laptop, folder), Looking(laptop, folder), Alive(laptop, folder)
    handing = HandOver(laptop, folder, port, looking, alive)
    handing.start()
    clicks = LookNow(laptop, folder, looking, handing)
    last_round = None
    while True:
        new_round = last_round is None or laptop.now() - last_round >= ROUND
        if new_round:
            last_round = laptop.now()
            tell_address(laptop, folder, app_port(laptop, folder, port))
            if not os.path.lexists(os.path.join(laptop.system_path(HELPER_PLACE), BEGUN)):
                tell_before(laptop, folder, can_go_back_to(laptop, folder))
        awake.look()
        looking.look()
        if new_round:
            alive.renew()  # last: only a helper that got through the whole round is alive
        for _ in range(LOOK // ASK):
            handing.look()
            clicks.look()
            laptop.sleep(ASK)


# Signs of life: two files whose time is all that counts. Codename: Kaiju reads config/helper-alive and fetches a fresh
# helper when it stays old; the rescue program reads /run/codename-kaiju/alive and puts the last working helper back when a new
# one does not renew it.
ALIVE_FILE = 'helper-alive'
RUN_PLACE, RUN_ALIVE = '/run/codename-kaiju', 'alive'


class Alive:
    def __init__(self, laptop, folder):
        self.laptop, self.folder = laptop, folder

    def renew(self):
        try:
            write_as_root(self.laptop, RUN_PLACE, RUN_ALIVE, b'')
            self.date(os.path.join(self.laptop.system_path(RUN_PLACE), RUN_ALIVE))
        except OSError as e:
            print(f'Could not renew {RUN_PLACE}/{RUN_ALIVE}: {e}', file=sys.stderr, flush=True)
        try:
            with settings_folder(self.folder) as config:
                owner = os.fstat(config)
                swap_in(self.laptop, config, ALIVE_FILE, b'', owner.st_uid, owner.st_gid)
                self.date(ALIVE_FILE, config)
        except OSError as e:
            print(f'Could not renew {ALIVE_FILE} in {self.folder}/config: {e}', file=sys.stderr, flush=True)

    def date(self, name, folder=None):
        now = self.laptop.wall_clock()
        os.utime(name, (now, now), dir_fd=folder, follow_symlinks=False)

    @contextlib.contextmanager
    def while_waiting(self, limit):
        """Stays alive through a step that keeps the loop waiting (a download, Docker): as it begins, so that a row of short
        steps counts too, and every round, for at most `limit` seconds: a step stuck past its own limit is then seen as
        dead. Gives a function that starts those seconds again, for a step that can tell it goes on."""
        done, until = threading.Event(), [0]

        def moved():
            until[0] = self.laptop.now() + limit
        moved()
        self.renew()

        def keep():
            while not done.wait(ROUND) and self.laptop.now() < until[0]:
                self.renew()
        thread = threading.Thread(target=keep, daemon=True)
        thread.start()
        try:
            yield moved
        finally:
            done.set()
            thread.join()


# The computer's address: a private IPv4 on a real network card, never a bridge's (as Codename: Kaiju finds it outside a
# container, src/setup/installAddress.ts), written with app_port into the helper's file whenever the file's differ.
# With no address (the network down), the last one written stays.
APP_PORT = 1337  # the one Codename: Kaiju has inside its container, as every Version's compose file says
PORT_LIMIT = 10  # seconds for Docker to say which port that is outside
PRIVATE = [ipaddress.ip_network(n) for n in ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16')]


def laptop_address(laptop):
    for address in laptop.network_cards().values():
        try:
            if address and any(ipaddress.ip_address(address) in n for n in PRIVATE):
                return address
        except ValueError:
            continue
    return None


def app_port(laptop, folder, port):
    """The port Codename: Kaiju answers on. A port changed in .env by hand counts from the container's next start, so while
    .env, the helper's own `port` and the one told last are not all the same, Docker says which one its container has. When
    Docker names none (nothing runs), the one told last stays while it is one of the other two; else it is `port`."""
    with contextlib.suppress(OSError), settings_folder(folder) as config:
        ours, told = {port, kept_port(folder) or port}, read_facts(config).get('port')
        if ours | {told or port} == {port}:
            return port
        out = laptop.run(['docker', 'ps', '--filter', PROJECT_LABEL, '--format', '{{.Ports}}'], limit=PORT_LIMIT,
                         env=docker_env())[1]
        published = re.search(rf':(\d+)->{APP_PORT}/tcp', out)
        if published and valid_port(int(published[1])):
            return int(published[1])
        if told in ours:
            return told
    return port


def tell_address(laptop, folder, port):
    address = laptop_address(laptop)
    if address is None:
        return
    try:
        with settings_folder(folder) as config:
            facts = read_facts(config)
            if facts.get('address') == address and facts.get('port') == port:
                return
            facts.update(address=address, port=port)
            owner = os.fstat(config)  # the file belongs to the settings folder's owner
            write_facts(laptop, config, facts, owner.st_uid, owner.st_gid)
        print(f'Codename: Kaiju\'s address on this computer is {address}:{port}', flush=True)
    except OSError as e:
        print(f"Could not write the computer's address into {os.path.join(folder, 'config', HELPER_FILE)}: {e}",
              file=sys.stderr, flush=True)


# Awake while playing: Codename: Kaiju keeps config/playing while any play's video is sent, renewed about every half
# minute, and removes it when the last play ends. While the file is fresh the helper holds the system's own "do not
# sleep" lock; when it is gone, more than about two minutes old or unreadable, it lets go. Only the file's time is read.
PLAYING_FILE = 'playing'
FRESH = 120  # seconds a renewal counts for
AHEAD = 60  # seconds a file may be dated ahead of the clock and count (Codename: Kaiju's clock is the computer's)


class Awake:
    def __init__(self, laptop, folder):
        self.laptop, self.folder, self.lock = laptop, folder, None

    def look(self):
        playing = playing_now(self.laptop, self.folder)
        if self.lock is not None and not self.laptop.sleep_lock_held(self.lock):
            self.lock = None  # the system let go of it: taken again below while the video plays
        if playing and self.lock is None:
            try:
                self.lock = self.laptop.hold_sleep_lock()
                print('A video is playing: keeping this computer awake', flush=True)
            except OSError as e:
                print(f'A video is playing, but the computer could not be kept awake: {e}', file=sys.stderr, flush=True)
        elif not playing and self.lock is not None:
            self.laptop.let_go_sleep_lock(self.lock)
            self.lock = None
            print('No video is playing: this computer may sleep again', flush=True)


def playing_now(laptop, folder):
    """Whether the "playing" file is a plain file renewed within FRESH seconds; its contents are never read."""
    try:
        with settings_folder(folder) as config:
            st = os.stat(PLAYING_FILE, dir_fd=config, follow_symlinks=False)
    except OSError:
        return False
    age = laptop.wall_clock() - st.st_mtime
    return stat.S_ISREG(st.st_mode) and -AHEAD <= age <= FRESH


# Looking for a newer Version, as the helper starts and every hour by the computer's clock, so the hours
# it slept count: the list of the repo's Releases, and of them the highest number above the Version that runs. A Version
# is offered only Versions no longer marked a pre-release; a Test Version is offered both, pre-releases too. One
# not signed by the owner, or whose Version file names another number, is passed over for the next highest. When the list
# or one of those files does not answer, what Codename: Kaiju was told stays until the next look. Until the list has answered
# once since the helper started, that is 5 minutes later: Wi-Fi may connect only after login.
# Where that list is: each Version file names it in `place`. The signed one with the highest number ever seen is
# followed, once the list there holds that Version or a higher one; from then on the place before is never asked again.
NEWEST_FILE = 'newest-version.json'  # in Codename: Kaiju's settings folder: what Codename: Kaiju is told
FIRST_PLACE = 'https://api.github.com/repos/OffbeatOrphan/Codename-Kaiju/releases'  # GitHub's list, public: the first place
# Root's own word on another list, which beats every other: a test machine's way to a draft's exact files.
# Nothing here writes it, and Codename: Kaiju cannot reach it; what it leads to must be signed all the same.
ROOTS_PLACE = '/etc/codename-kaiju/place'
PLACES_FILE = 'place.json'  # in the helper's own folder: Places, below
LOOK_FOR_VERSION = 3600  # seconds between looks
LOOK_AGAIN = 300  # seconds between looks while the list has not answered since the helper started
LOOK_LIMIT = 60  # seconds a look's downloads may keep the helper's other jobs waiting
LIST_SIZE, SMALL = 10 << 20, 64 << 10  # the most bytes read of the list, and of a Version file or a signature
NOTES = 80_000  # the most letters of notes told: Codename: Kaiju reads at most 1 MB of the file, and one can take twelve bytes


class Newest(typing.NamedTuple):
    """A Release the helper found: its number, its notes (not signed) and its files' addresses by name."""
    number: str
    notes: str
    files: dict


class Places(typing.NamedTuple):
    """Where the helper looks, and the last word on it: the highest signed Version seen that names a place, and that."""
    place: str = FIRST_PLACE
    version: str = None
    says: str = None


class Looking:
    def __init__(self, laptop, folder):
        self.laptop, self.folder = laptop, folder
        self.places = kept_places(laptop)
        self.looked = None  # when, by the computer's clock
        self.answered = False  # whether the list has, since the helper started
        self.newest = None  # the Newest found by the last look that got an answer; None: nothing newer
        self.failed = False  # whether the last look did

    def look(self, at_once=False):
        now = self.laptop.wall_clock()
        wait = LOOK_FOR_VERSION if self.answered else LOOK_AGAIN
        if not at_once and self.looked is not None and abs(now - self.looked) < wait:  # abs: a clock set back
            return
        self.looked, self.failed = now, True
        try:
            self.find()
            self.failed = False
        except Exception as e:  # whatever the list holds, what Codename: Kaiju was told stays and the helper's other jobs go on
            print(f'Could not look for a newer Version of Codename: Kaiju ({e or type(e).__name__})', file=sys.stderr, flush=True)

    def find(self):
        start = self.laptop.now()
        installed = installed_number(self.laptop)
        if installed is None:
            raise Stop(f'{HELPER_PLACE}/{NOW}/{VERSION_FILE} does not say which Version runs')
        self.hear_installed(installed)
        roots = roots_place(self.laptop)
        self.until = start + LOOK_LIMIT / 2  # so a new place that hangs leaves the old one its time
        moved = not roots and self.move(installed)
        place = roots or self.places.place
        if not moved:
            self.until = start + LOOK_LIMIT
            releases = self.releases(place)
            self.answered = True
            self.newest = self.first_signed(newer(releases, installed))
        self.tell(place)

    def move(self, installed):
        """Whether the place a signed Version named took over now: its list holds a signed Release of that number or higher,
        and is the one looked at. A wrong address, or a repo not moved yet, so cuts no computer off."""
        place, version, says = self.places
        if says in (None, place):
            return False
        try:
            found = self.first_signed(newer(self.releases(says), installed, least=version))
            if found is None:
                raise Stop(f'it has no signed Codename: Kaiju {version} or newer')
        except Exception as e:  # whatever it answers, the old place is looked at
            print(f'{says}, where Codename: Kaiju {version} says to look from now on, is not ready: {e or type(e).__name__}',
                  file=sys.stderr, flush=True)
            return False
        self.keep(self.places._replace(place=says))
        print(f'Looking for a newer Codename: Kaiju at {says} from now on', flush=True)
        self.answered = True
        self.newest = found if number(found.number) > number(installed) else None
        return True

    def releases(self, place):
        releases = json.loads(self.fetch(place, LIST_SIZE))
        if not isinstance(releases, list) or not all(isinstance(r, dict) for r in releases):
            raise Stop(f'{place} did not answer with a list of Releases')
        return releases

    def first_signed(self, found):
        return next((n for n in found if self.is_signed(n)), None)

    def fetch(self, address, biggest, until=None):
        """The first `biggest` bytes at the address. In a thread, left behind at `until`, by default when the look's time
        is over: a name looked up for ever, or an answer that drips, is ended by no timeout."""
        got = []

        def download():
            try:
                got.append(self.laptop.download(address, 20, biggest))
            except Exception as e:  # raised below, in the helper's loop
                got.append(e)
        thread = threading.Thread(target=download, daemon=True)
        thread.start()
        thread.join(max(0, (until or self.until) - self.laptop.now()))
        answer = got[0] if got else Unreachable(f'{address} took too long')
        if isinstance(answer, Exception):
            raise answer
        return answer

    def is_signed(self, found):
        """Whether the Release's Version file is signed by the owner, as the rescue program says, and names its number."""
        why = self.not_signed(found)
        if why:
            print(f'Codename: Kaiju {found.number} is passed over: {why}', file=sys.stderr, flush=True)
        return not why

    def not_signed(self, found):
        files = {}
        for name in (SIGNATURE_FILE, VERSION_FILE):
            address = found.files.get(name)
            if not is_address(address):
                return f'its Release has no {name}'
            try:
                files[name] = self.fetch(address, SMALL)
            except NotThere:
                return f'its {name} is not there'
        if not self.owner_signed(files):
            return 'its Version file was not found to be signed by the owner'
        named = number_in(files[VERSION_FILE])
        if named != found.number:
            return f'its Version file names {named}'
        self.hear(files[VERSION_FILE])
        return None

    def owner_signed(self, files):
        """Whether the rescue program finds the signature right for the Version file, both given as bytes by name."""
        return owner_signed(self.laptop, files)

    def hear_installed(self, installed):
        """The Version that runs says where to look too: it may have come from a new place by hand, or have been put in
        before the new place was ready. The install does not ask for its signature, so it is checked here."""
        if self.places.version is not None and number(installed) <= number(self.places.version):
            return
        files = {}
        try:
            for name in (VERSION_FILE, SIGNATURE_FILE):
                with open(os.path.join(self.laptop.system_path(HELPER_PLACE), NOW, name), 'rb') as f:
                    files[name] = f.read()
            if self.owner_signed(files):
                return self.hear(files[VERSION_FILE])
        except OSError:
            pass
        print(f'Where Codename: Kaiju {installed}, which runs, says to look for Versions is ignored: it was not found to be signed '
              'by the owner', file=sys.stderr, flush=True)

    def hear(self, version_file):
        """Keeps where a signed Version file says to look from now on, when its number is the highest yet."""
        version, says = number_in(version_file), json.loads(version_file).get('place')
        if is_address(says) and (self.places.version is None or number(version) > number(self.places.version)):
            self.keep(self.places._replace(version=version, says=says))

    def keep(self, places):
        self.places = places
        try:
            write_as_root(self.laptop, HELPER_PLACE, PLACES_FILE, (json.dumps(places._asdict(), indent=2) + '\n').encode())
        except OSError as e:  # known until the helper stops; what is signed is seen again
            print(f'{HELPER_PLACE}/{PLACES_FILE} could not be written: {e}', file=sys.stderr, flush=True)

    def tell(self, place):
        newest, notes, _ = self.newest or (None, '', None)
        told = {'version': newest, 'notes': notes, 'lookedAt': iso(self.looked), 'place': place}
        try:
            tell_codename_kaiju(self.laptop, self.folder, NEWEST_FILE, told)
        except OSError as e:
            raise Stop(f"{os.path.join(self.folder, 'config', NEWEST_FILE)} could not be written ({e})") from e


def kept_places(laptop):
    """The Places kept in the helper's own folder, or the first ones: nothing kept yet, or not readable."""
    try:
        with open(os.path.join(laptop.system_path(HELPER_PLACE), PLACES_FILE), 'rb') as f:
            kept = json.loads(f.read())
        places = Places(kept['place'], kept['version'], kept['says'])
        if is_address(places.place) and is_address(places.says) and NUMBER.fullmatch(places.version):
            return places
    except (OSError, ValueError, LookupError, TypeError, RecursionError):
        pass
    return Places()


def roots_place(laptop):
    """The address in ROOTS_PLACE, or None: no such file, or one that is ignored, which is said."""
    folder, name = os.path.split(ROOTS_PLACE)
    try:
        with folder_fd(laptop.system_path(os.path.dirname(folder)), (os.path.basename(folder),)) as inside, \
                open_entry(inside, name) as file:
            for fd in (inside, file):
                if laptop.owner_of(fd) != 0 or os.fstat(fd).st_mode & 0o022:
                    raise Stop('someone other than root could have written it')
            if not stat.S_ISREG(os.fstat(file).st_mode):
                raise Stop('it is not a file')
            address = os.read(file, 2001).decode(errors='replace').strip()
        if len(address) > 2000 or not is_address(address):
            raise Stop('it does not hold one web address')
        return address
    except FileNotFoundError:
        return None
    except (Stop, OSError) as e:
        print(f'{ROOTS_PLACE} is ignored: {e}', file=sys.stderr, flush=True)
        return None


def is_address(address):
    """Whether it is one web address: the downloads would open a file of the computer's own too (file://)."""
    return isinstance(address, str) and re.fullmatch(r'https?://[!-~]+', address) is not None


def number_in(version_file):
    """The number a Version file's bytes name, or None."""
    try:
        version = json.loads(version_file)
    except (ValueError, RecursionError):
        return None
    named = version.get('version') if isinstance(version, dict) else None
    return named if isinstance(named, str) and NUMBER.fullmatch(named) else None


def installed_number(laptop, place=NOW):
    """The number of the Version that runs, or of the one in before/, from the helper's own folder; None when it cannot be
    read."""
    try:
        with open(os.path.join(laptop.system_path(HELPER_PLACE), place, VERSION_FILE), 'rb') as f:
            return number_in(f.read())
    except OSError:
        return None


def newer(releases, installed, least=None):
    """The list's Releases this computer may be offered, as Newest, the highest number first: those above the installed
    number or, given `least`, from that number up."""
    found = []
    for r in releases:
        tag = r.get('tag_name')
        if not isinstance(tag, str) or tag[:1] != 'v' or not NUMBER.fullmatch(tag[1:]) or r.get('draft') is not False:
            continue
        this, test = tag[1:], '-test.' in installed
        too_low = number(this) < number(least) if least else number(this) <= number(installed)
        if too_low or not test and ('-test.' in this or r.get('prerelease') is not False):
            continue
        assets = r.get('assets') if isinstance(r.get('assets'), list) else []
        files = {a['name']: a.get('browser_download_url') for a in assets
                 if isinstance(a, dict) and isinstance(a.get('name'), str)}
        notes = r.get('body') if isinstance(r.get('body'), str) else ''
        found.append(Newest(this, notes[:NOTES], files))
    return sorted(found, key=lambda n: number(n.number), reverse=True)


# "Check now" on the Account page: Codename: Kaiju leaves "look now <id>" (16 of 0-9 and a-f) in a file of its own, and
# the helper looks at once and answers in another: `request`, that id; `found`, "newer", "none" or "failed"; `version`,
# the newer one's number or null; and `lookedAt`. A look that failed leaves what Codename: Kaiju was told of the newest
# Version as it was. While an update or a going back is under way the request waits. Only one click a minute starts a
# look, as GitHub answers an address 60 times an hour; one sooner gets the last answer.
LOOK_REQUEST, LOOK_ANSWER = 'look-request', 'look-answer.json'  # in Codename: Kaiju's settings folder (src/setup/lookNow.ts)
LOOK_NOW = re.compile(r'look now ([0-9a-f]{16})\n?', re.ASCII)
LOOK_REQUEST_AGE = 90  # seconds after which a request is thrown away: Codename: Kaiju waits no longer for the answer
CLICKS_APART = 60  # the least seconds between two looks a click starts


class LookNow:
    def __init__(self, laptop, folder, looking, handing):
        self.laptop, self.folder, self.looking, self.handing = laptop, folder, looking, handing
        self.last = None  # when a click last started a look, by the computer's clock

    def look(self):
        asked = self.take_request()
        if asked is None:
            return
        now = self.laptop.wall_clock()
        at_once = self.last is None or abs(now - self.last) >= CLICKS_APART
        if at_once:
            self.last = now
        self.looking.look(at_once)
        newest, failed = self.looking.newest, self.looking.failed
        told = {'request': asked, 'found': 'failed' if failed else 'newer' if newest else 'none',
                'version': newest.number if newest and not failed else None, 'lookedAt': iso(self.looking.looked)}
        try:
            tell_codename_kaiju(self.laptop, self.folder, LOOK_ANSWER, told)
        except OSError as e:
            print(f'Could not write {LOOK_ANSWER} in {self.folder}/config: {e}', file=sys.stderr, flush=True)

    def take_request(self):
        """The id of Codename: Kaiju's request to look now; None without one. What is there goes, whatever it is."""
        try:
            with settings_folder(self.folder) as config:
                if os.access(NEW_HELPER, os.F_OK, dir_fd=config, follow_symlinks=False) or self.handing.under_way():
                    return None
                words, left = read_request(config, LOOK_REQUEST)
                take_away(config, LOOK_REQUEST)
        except OSError:  # none; or one that cannot be taken away, which would have it look again and again
            return None
        asked, age = LOOK_NOW.fullmatch(words), self.laptop.wall_clock() - left
        if not asked or not -AHEAD <= age <= LOOK_REQUEST_AGE:
            print(f'A request to look of another form, or an old one, is thrown away: {words!a}', file=sys.stderr, flush=True)
            return None
        return asked[1]


# Handing over: the first step of every update, done by the helper already on
# the computer. It takes Codename: Kaiju's request, fetches the new Version's helper, checks it and puts it in place; that one
# does the rest. A mistake here cannot be mended by an update, so it is kept small. Until the new Version's update passed,
# the helper before is in last-working/, and the mark (hand-over.json) has the rescue program put it back when the new one
# gives no sign of life. Beside those fields the mark holds the new helper's fingerprint (`helper`), so that only
# that program takes over, its Release's addresses (`files`), and what the result repeats (`again`, `clickedAt`).
REQUEST_FILE, RESULT_FILE, NEW_HELPER = 'update-request', 'update-result.json', 'new-helper'  # in Codename: Kaiju's settings folder
REQUEST = re.compile(rf'(?:update (again )?to ({NUMBER.pattern})|go back)\n?', re.ASCII)
NOT_WORKING, CUT_OFF = "The new Version's helper did not work.", 'The update was cut off before it began.'
BACK_CUT_OFF = 'Going back was cut off.'
REQUEST_AGE = 600  # seconds after which a request is thrown away: a helper repaired later never starts an update by itself
PROGRAM_SIZE = 5 << 20  # the most bytes read of a helper's program
# What Codename: Kaiju and the helper pass each other in the settings folder, each for that moment only: requests, the answer
# to a look, and a helper it fetched, whole or half. A removal takes them away, and none comes back with a copy.
PASSING = (REQUEST_FILE, LOOK_REQUEST, LOOK_ANSWER, NEW_HELPER, f'.{NEW_HELPER}.part')


class HandOver:
    def __init__(self, laptop, folder, port, looking, alive):
        self.laptop, self.folder, self.port, self.looking, self.alive = laptop, folder, port, looking, alive
        self.place = laptop.system_path(HELPER_PLACE)
        self.unended = None  # (mark, why, when last tried) of a hand-over ended here, the last working helper not back yet
        self.carried_on = None  # when an update that began was last carried on

    def look(self):
        """Takes Codename: Kaiju's request, when there is one: the file goes, whatever it is, and only the fixed words for the
        newest Version the helper found itself start anything. An update that began is carried on first, every round."""
        if os.path.lexists(os.path.join(self.place, BEGUN)):
            if self.carried_on is None or self.laptop.now() - self.carried_on >= ROUND:
                self.carry_on(read_mark(self.laptop))
            return
        try:
            with settings_folder(self.folder) as config:
                # While the rescue program swaps in a helper Codename: Kaiju fetched, this one is about to be stopped, and the
                # request waits. new-helper/ first: the rescue program leaves its mark before it empties that.
                if os.access(NEW_HELPER, os.F_OK, dir_fd=config, follow_symlinks=False) or self.under_way():
                    return
                if self.unended and self.laptop.now() - self.unended[2] >= ROUND:
                    self.end(*self.unended[:2])
                words, left = read_request(config)
                os.unlink(REQUEST_FILE, dir_fd=config)
        except OSError:  # none; or one that cannot be taken away, which would start again and again
            return
        asked, age = REQUEST.fullmatch(words), self.laptop.wall_clock() - left
        if not asked or not -AHEAD <= age <= REQUEST_AGE:  # no result: Codename: Kaiju tries again after one
            print(f'A request of another form, or an old one, is thrown away: {words!a}', file=sys.stderr, flush=True)
            return
        if not asked[2]:
            self.go_back(iso(left))
            return
        mark = {'from': installed_number(self.laptop), 'to': asked[2], 'why': 'update', 'when': iso(self.laptop.wall_clock()),
                'started': False, 'again': bool(asked[1]), 'clickedAt': iso(left)}
        try:
            in_place = self.hand_over(mark)
        except Exception as e:  # whatever was downloaded, the helper's other jobs go on
            self.nothing_changed(mark, str(e) if isinstance(e, Stop) else f'The computer could not hand over ({e}).')
            return
        if in_place:
            self.unended = None
            self.take_over(mark)
            self.looking.looked = None  # the Version that runs may be another now

    def go_back(self, clicked):
        """Going back by hand, done by this helper. Its mark is an update's, with `from` above `to`, and this helper is
        the last working one: so the rescue program starts it again should it hang, and it then ends what was begun."""
        before, copy = way_back(self.laptop, self.folder)
        if before is None:  # Codename: Kaiju shows no button then
            print('A request to go back is thrown away: there is no Version before', file=sys.stderr, flush=True)
            return
        mark = {'from': installed_number(self.laptop), 'to': before, 'why': 'update', 'when': iso(self.laptop.wall_clock()),
                'started': True, 'again': False, 'clickedAt': clicked}
        try:
            if copy is None:
                raise Stop(f'There is no copy of the settings Codename: Kaiju {before} had.')
            if self.unended:  # last-working/ is still needed for that
                raise Stop('The last update could not be ended yet: the disk may be full.')
            self.tell(mark, 'going back')
            self.keep_as_last_working()
        except (Stop, OSError) as e:
            self.nothing_changed(mark, str(e))
            return
        try:
            self.leave(mark)
            finished = go_back(self.laptop, self.folder, self.port, mark, self.alive, copy)
        except NotBackYet:
            self.carried_on = self.laptop.now()
        except (Stop, OSError) as e:
            self.end(mark, str(e))
        else:
            self.looking.looked = None  # another Version runs
            if finished:
                self.put_its_helper_in()

    def keep_as_last_working(self):
        """This helper and its service file, on a full disk too."""
        for place, name in ((UNIT_PLACE, HELPER_UNIT), (HELPER_PLACE, PROGRAM_FILE)):
            if not self.holds(f'{HELPER_PLACE}/{LAST_WORKING}', name, self.read(place, name)):
                put_also(self.laptop, place, f'{HELPER_PLACE}/{LAST_WORKING}', name)

    def put_its_helper_in(self):
        """The last step of a going back by hand, when nothing of it is left to undo or finish: the helper of the Version gone
        back to, from now/, goes in and starts, which ends this one. With a repair's mark, which every helper leaves alone:
        the rescue program makes it the last working one once it is alive, or puts this one back. When it cannot be put in
        (a full disk), this one works on."""
        wheres = ((UNIT_PLACE, HELPER_UNIT), (HELPER_PLACE, PROGRAM_FILE))
        try:
            new = {name: self.read(f'{HELPER_PLACE}/{NOW}', name) for _, name in wheres}
            if all(self.holds(place, name, new[name]) for place, name in wheres):
                return
            self.keep_as_last_working()
            with contextlib.suppress(FileNotFoundError):  # this helper's sign of life is not the next one's
                os.remove(os.path.join(self.laptop.system_path(RUN_PLACE), RUN_ALIVE))
            version = installed_number(self.laptop)
            self.leave({'from': version, 'to': version, 'why': 'repair', 'when': iso(self.laptop.wall_clock()),
                        'started': False, 'wasAlive': False, 'helper': fingerprint(new[PROGRAM_FILE])})
            for place, name in wheres:
                put_also(self.laptop, f'{HELPER_PLACE}/{NOW}', place, name)
        except OSError as e:
            print(f'The helper of the Version gone back to is not put in: {e}', file=sys.stderr, flush=True)
            if (read_mark(self.laptop) or {}).get('why') == 'repair':
                self.remove_mark()
            return
        self.restart()

    def carry_on(self, mark):
        """Ends an update that began. When this helper could not go back, the last working one is put in, and tries
        as it starts; that one tries again every round. `failed` in the mark of an update not ended yet: a helper was going
        back when it stopped. It may stop there each time, and each time give the rescue program a sign of life first."""
        first, self.carried_on = self.carried_on is None, self.laptop.now()
        if mark is not None and mark.get('why') == 'repair':  # the rescue program's alone
            mark = None
        may_put_back = mark is not None and not mark.get('putBack')
        if first and may_put_back and mark.get('failed') and not (read_mark(self.laptop, BEGUN) or {}).get('passed'):
            self.put_helper_back(mark, mark['failed'])
        try:
            if carry_on(self.laptop, self.folder, self.port, mark, self.alive, first):
                self.looking.looked = None
                self.put_its_helper_in()
        except NotBackYet as e:
            if may_put_back:
                self.put_helper_back(mark, str(e))
        except WentBack as e:
            if mark is not None:
                self.end(e.mark, str(e))  # begun.json's facts too: the mark may not be readable
            else:
                self.ended(e.mark, str(e))

    def under_way(self):
        """Whether a mark is there; the one of a hand-over that is only waiting to be ended holds nothing up."""
        mark = read_mark(self.laptop)
        return os.path.lexists(os.path.join(self.place, BEGUN)) or \
            mark is not None and (not self.unended or mark.get('why') == 'repair')

    def hand_over(self, mark):
        """Puts the new Version's helper in and starts it, which ends this one; True when it is this one already."""
        newest = self.looking.newest
        if newest is None or newest.number != mark['to']:
            raise Stop(f"The computer did not find Codename: Kaiju {mark['to']} as the newest Version.")
        self.tell(mark, 'updating')
        own, unit = self.read(HELPER_PLACE, PROGRAM_FILE), self.read(UNIT_PLACE, HELPER_UNIT)
        program = self.fetch(newest, own)
        mark.update(helper=fingerprint(program), files=newest.files)
        if program == own:  # a repair brought it: the helper before it stays the last working one
            self.leave(mark)
            return True
        self.keep(f'{HELPER_PLACE}/{LAST_WORKING}', PROGRAM_FILE, own)
        self.keep(f'{HELPER_PLACE}/{LAST_WORKING}', HELPER_UNIT, unit)
        try:
            self.leave(mark)
            self.keep(HELPER_PLACE, PROGRAM_FILE, program)
        except OSError:
            self.remove_mark()
            raise
        self.restart()

    def fetch(self, newest, own):
        """The new Version's helper, as the Version file the owner signed names it; `own`, this one, when that is it."""
        until = self.laptop.now() + LOOK_LIMIT
        files = {name: self.download(newest, name, SMALL, until) for name in (VERSION_FILE, SIGNATURE_FILE)}
        if not self.looking.owner_signed(files):
            raise Stop(f'Codename: Kaiju {newest.number} was not found to be signed by the owner.')
        if number_in(files[VERSION_FILE]) != newest.number:
            raise Stop(f"Codename: Kaiju {newest.number}'s Version file names another Version.")
        version = json.loads(files[VERSION_FILE])
        if is_named(version, {PROGRAM_FILE: own}, PROGRAM_FILE):
            return own
        files[PROGRAM_FILE] = self.download(newest, PROGRAM_FILE, PROGRAM_SIZE, until)
        if not is_named(version, files, PROGRAM_FILE):
            raise Stop(f"Codename: Kaiju {newest.number}'s helper does not match its fingerprint.")
        return files[PROGRAM_FILE]

    def download(self, newest, name, biggest, until):
        address = newest.files.get(name)
        try:
            if not is_address(address):
                raise Unreachable('its Release does not have it')
            return self.looking.fetch(address, biggest, until)
        except Unreachable as e:
            raise Stop(f"Codename: Kaiju {newest.number}'s {name} could not be downloaded ({e}).") from e

    def nothing_changed(self, mark, why):
        if self.unended:  # what the helper put back says is then the newest
            self.unended = (mark, why, self.unended[2])
        log(self.laptop, self.folder, f"Did not go back to Codename: Kaiju {mark['to']}: {why}" if by_hand(mark) else
            f"No update to Codename: Kaiju {mark.get('to')}, nothing changed: {why}")
        self.tell(mark, 'nothing changed', why)

    def ended(self, mark, why):
        """Says how a hand-over that did not work ended. That it was gone back from is in the result of this very update.
        A going back by hand that did not work changed nothing: the Version it left runs again."""
        if not by_hand(mark) and told_back(self.folder, mark):
            log(self.laptop, self.folder, f"Went back to Codename: Kaiju {mark.get('from')}: {why}")
            self.tell(mark, 'went back', why)
        else:
            self.nothing_changed(mark, why)

    def start(self):
        """As the helper starts: the one a hand-over put in takes over, once; what was cut off is ended."""
        mark = read_mark(self.laptop)
        if os.path.lexists(os.path.join(self.place, BEGUN)):
            self.carry_on(mark)
            return
        if mark is None or mark.get('why') == 'repair':  # a repair's mark is the rescue program's alone
            with contextlib.suppress(OSError), settings_folder(self.folder) as config:
                told = read_facts(config, RESULT_FILE)
                if told.get('state') == 'updating' and told.get('to') == installed_number(self.laptop):
                    self.tell(told, 'updated')  # the update's last word did not get onto a full disk
                elif told.get('state') == 'going back' and by_hand(told) and told['to'] == installed_number(self.laptop):
                    self.tell(told, 'went back')
                elif told.get('state') == 'going back':  # nor did this one
                    mark = {k: v for k, v in told.items() if isinstance(v, (str, bool))}
                    self.ended(mark, one_line(mark.get('failed', '')) or BACK_CUT_OFF)
                elif told.get('state') == 'updating':  # cut off before the hand-over
                    self.nothing_changed({k: v for k, v in told.items() if isinstance(v, (str, bool))}, CUT_OFF)
        elif mark.get('started') or mark.get('helper') != fingerprint(self.read(HELPER_PLACE, PROGRAM_FILE)):
            self.end(mark, why_ended(self.folder, mark, CUT_OFF))
        else:
            self.take_over(mark)

    def take_over(self, mark):
        try:
            unit = helper_unit(self.folder, kept_port(self.folder) or self.port)  # the update starts it on that one
            if self.read(UNIT_PLACE, HELPER_UNIT) != unit and not mark.get('ownUnit'):
                self.keep(UNIT_PLACE, HELPER_UNIT, unit)
                self.leave({**mark, 'ownUnit': True})  # so it restarts once, whatever it finds then
                self.restart()
            mark['started'] = True
            self.leave(mark)
            update(self.laptop, self.folder, self.port, mark, self.alive)
        except NotBackYet as e:
            self.carried_on = self.laptop.now()
            self.put_helper_back(mark, str(e))
        except (Stop, OSError) as e:
            self.end(mark, str(e))

    def end(self, mark, why):
        """Ends a hand-over whose update did not work: nothing changed, or it was gone back from. The last working helper
        goes back in first when another is in place; as it starts it comes here too, and finishes. When it cannot be put
        back (a full disk), this one works on and tries again every round: the mark stays, so that the rescue program puts
        it back should this one die."""
        tried_before = self.unended
        if not self.put_helper_back(mark, why):
            self.unended = (mark, why, self.laptop.now())
            if not tried_before:
                self.ended(mark, why)
            if not (read_mark(self.laptop) or {}).get('started'):
                self.remove_mark()  # one not started would have this helper begin the update again
            return
        self.ended(mark, why)
        self.remove_mark()
        self.unended = None

    def put_helper_back(self, mark, why):
        """Puts the last working helper in and starts it, which ends this one. True when it is in place already, or there is
        none; False when it cannot be put back."""
        back = {}
        try:
            for place, name in ((UNIT_PLACE, HELPER_UNIT), (HELPER_PLACE, PROGRAM_FILE)):
                back[place, name] = self.read(f'{HELPER_PLACE}/{LAST_WORKING}', name)
        except OSError as e:
            print(f'There is no last working helper to put back: {e}', file=sys.stderr, flush=True)
            return True
        if all(self.holds(*where, data) for where, data in back.items()):
            return True
        with contextlib.suppress(OSError):  # without it, the one put back sees by `helper` that it is to end this
            self.leave({**mark, 'started': True, 'failed': why})
        try:
            for where, data in back.items():  # the service file first: the new helper was started by it too
                self.put_back(*where, data)
        except OSError as e:
            if not self.unended:
                print(f'The last working helper cannot be put back yet: {e}', file=sys.stderr, flush=True)
            return False
        self.restart()

    def holds(self, place, name, data):
        try:
            return self.read(place, name) == data
        except OSError:
            return False

    def put_back(self, place, name, data):
        """Puts in last-working/'s `name`, whose bytes are `data`."""
        if not self.holds(place, name, data):
            put_also(self.laptop, f'{HELPER_PLACE}/{LAST_WORKING}', place, name)

    def remove_mark(self):
        try:
            os.remove(os.path.join(self.place, HAND_OVER))
        except OSError as e:
            print(f'{HELPER_PLACE}/{HAND_OVER} could not be removed: {e}', file=sys.stderr, flush=True)

    def restart(self):
        """Starts the helper that is in place now, by its service file; this one ends here. The service manager stops it
        during the last step; when a step fails, it stops by itself and is started again (Restart=always)."""
        try:
            systemctl(self.laptop, ['daemon-reload'], ['enable', HELPER_UNIT], ['restart', HELPER_UNIT])
        except Stop as e:
            print(e, file=sys.stderr, flush=True)
        sys.exit(1)

    def tell(self, mark, state, failed=''):
        tell_result(self.laptop, self.folder, mark, state, failed)

    def leave(self, mark):
        self.keep(HELPER_PLACE, HAND_OVER, as_line(mark))

    def keep(self, place, name, data):
        write_as_root(self.laptop, place, name, data)

    def read(self, place, name):
        with open(os.path.join(self.laptop.system_path(place), name), 'rb') as f:
            return f.read()


def read_request(config, name=REQUEST_FILE):
    """(its words, when it was left) of the request in the open settings folder; no words for anything but a plain file."""
    try:
        with open_entry(config, name) as fd:
            st = os.fstat(fd)
            plain = stat.S_ISREG(st.st_mode) and st.st_size < 100
            return os.read(fd, 100).decode(errors='replace') if plain else '', st.st_mtime
    except FileNotFoundError:
        raise
    except OSError:  # a link, a socket
        return '', 0


def result(laptop, mark, state, failed=''):
    return {'state': state, 'from': mark.get('from'), 'to': mark.get('to'), 'failed': failed,
            'again': mark.get('again') is True, 'clickedAt': mark.get('clickedAt'), 'at': iso(laptop.wall_clock())}


def tell_result(laptop, folder, mark, state, failed=''):
    """Writes how the update goes, for Codename: Kaiju."""
    try:
        tell_codename_kaiju(laptop, folder, RESULT_FILE, result(laptop, mark, state, failed))
    except OSError as e:
        print(f'Could not write {RESULT_FILE} in {folder}/config: {e}', file=sys.stderr, flush=True)


def told_back(folder, mark):
    """What the result says when it says that this very update is, or was, gone back from; else {}."""
    told = {}
    with contextlib.suppress(OSError), settings_folder(folder) as config:
        told = read_facts(config, RESULT_FILE)
    this = told.get('state') in ('going back', 'went back') and told.get('again') is (mark.get('again') is True) and \
        all(told.get(k) == mark.get(k) for k in ('to', 'clickedAt'))
    return told if this else {}


def why_ended(folder, mark, else_):
    """Why an update ended: in its mark, or in the result when the mark could not be written; or `else_`."""
    told = told_back(folder, mark).get('failed')
    if by_hand(mark):  # by the helper that runs, so no new one is to blame
        return mark.get('failed') or (one_line(told) if isinstance(told, str) else '') or BACK_CUT_OFF
    return mark.get('failed') or (one_line(told) if isinstance(told, str) else '') or \
        (NOT_WORKING if mark.get('putBack') else else_)


def put_also(laptop, source, place, name):
    """Puts `name` of one of root's folders in another too. On a full disk as a second name for that file, which needs no
    room: both folders' files are only ever replaced, never written through."""
    there, path = os.path.join(laptop.system_path(source), name), laptop.system_path(place)
    with open(there, 'rb') as f:
        data = f.read()
    try:
        write_as_root(laptop, place, name, data)
    except OSError:
        new = os.path.join(path, f'.{name}.new')
        with contextlib.suppress(FileNotFoundError):
            os.unlink(new)
        os.link(there, new)
        os.replace(new, os.path.join(path, name))


# The update itself, done by the new Version's helper. B is that Version, A the
# one that runs. Everything that can fail early does so while A still runs: B's files are fetched, both images are there, and
# the next before/ and now/ stand ready beside the old ones. Then begun.json is written. From there to B's good check a
# failure or a power cut is gone back from: B's helper does that, as only it knows what it changed; when it cannot, or
# dies, the last working helper does, and tries until A answers. With `passed` in begun.json, B has passed, and what is left
# is only finished, by whichever helper finds it: renames and removals, which need no room on the disk.
# Going back by hand is the same with the two Versions the other way round, done by the helper that runs: `from` is
# then above `to` in every mark and in the result (by_hand). Until A passed, now/ is still B's, so what goes back from a
# failed update returns to B.
UPDATE_LOG = 'update.log'  # in ~/codename-kaiju, for the user to read
SETTINGS_FILE, LOGIN_FILE = 'config.json', 'users.json'  # in Codename: Kaiju's settings folder (src/config/schema.ts, src/auth/auth.ts)
STARTUP_CHECK = 'startup-check.json'  # in Codename: Kaiju's settings folder (src/setup/startupCheck.ts)
COPIES_KEPT = 3  # of the copies updates made
COPY_OF_BEFORE = 'copy'  # in before/: the name of the copy of that Version's settings, made by the update from it
PULL_LIMIT = 1800  # seconds one image's download may take, A still running
STOP_LIMIT, COPY_LIMIT, START_LIMIT, FINISH_LIMIT = 120, 600, 300, 900  # seconds these steps may take; a copy, without going on
STOP_WAIT = 30  # seconds each container gets to stop by itself
PUT_BACK = '.going-back'  # in ~/codename-kaiju: the settings to put back, until they are whole


class WentBack(Stop):
    """B failed and A runs again; the message says why, and how A does. `mark`: what the result repeats."""

    def __init__(self, words, mark):
        super().__init__(words)
        self.mark = mark


class NotBackYet(Stop):
    """B failed and A does not run again yet: begun.json is still there. The message says why B failed."""


def update(laptop, folder, port, mark, alive):
    """A Stop or an OSError from here means that A runs and nothing is left to undo, but for NotBackYet."""
    with kept_awake(laptop):
        Update(laptop, folder, port, mark, alive).run()


def go_back(laptop, folder, port, mark, alive, copy):
    """Going back by hand, with the settings in `copy`. Whether all is done; what it raises means what update's does,
    with B the one that runs."""
    with kept_awake(laptop):
        return Update(laptop, folder, port, mark, alive).run_back(copy)


def by_hand(mark):
    """Whether a mark, begun.json or a result is of a going back by hand: from a Version to a lower one."""
    from_, to = (mark.get(k) for k in ('from', 'to'))
    return all(isinstance(n, str) and NUMBER.fullmatch(n) for n in (from_, to)) and number(from_) > number(to)


def way_back(laptop, folder):
    """(the Version before, the copy to go back to: the one the update from it made). None for the copy when it is gone or
    not whole: another one would lose more than the button says. Both None without a Version before."""
    before, now = (installed_number(laptop, place) for place in (BEFORE, NOW))
    if not by_hand({'from': now, 'to': before}):
        return None, None
    name = copy_before(laptop)
    with contextlib.suppress(OSError), folder_fd(*in_folder(folder, COPIES, name or '')) as copy:
        with open_entry(copy, 'config', os.O_DIRECTORY):
            return before, name
    return before, None


def copy_before(laptop):
    """The name of the copy kept with the Version before, or None."""
    with contextlib.suppress(OSError, ValueError):
        with open(os.path.join(laptop.system_path(HELPER_PLACE), BEFORE, COPY_OF_BEFORE)) as f:
            name = f.read()
        return name if COPY_NAME.fullmatch(name) else None
    return None


def can_go_back_to(laptop, folder):
    """The Version before, while the button can go back to it: the copy of its settings is there, and the compose file of
    each of the two Versions in the helper's own folder, which going back starts from."""
    before, copy = way_back(laptop, folder)
    return before if copy and all(has_compose_file(laptop, place) for place in (BEFORE, NOW)) else None


def updates_copies(copies):
    """The copies updates made in the open folder, the oldest first."""
    return sorted(n for n in os.listdir(copies) if COPY_NAME.fullmatch(n)
                  and os.access(f'{n}/{UPDATES_COPY}', os.F_OK, dir_fd=copies, follow_symlinks=False))


def tell_before(laptop, folder, before):
    """Says in the helper's file which Version can be gone back to; None: none."""
    try:
        with settings_folder(folder) as config:
            facts = read_facts(config)
            if facts.get('before') == before:
                return
            facts['before'] = before
            if before is None:
                del facts['before']
            owner = os.fstat(config)
            write_facts(laptop, config, facts, owner.st_uid, owner.st_gid)
    except OSError as e:
        print(f'Could not write the Version before into {HELPER_FILE} in {folder}/config: {e}', file=sys.stderr, flush=True)


@contextlib.contextmanager
def kept_awake(laptop):
    """The loop that keeps the computer awake for a video waits meanwhile, and a video may play on during the download."""
    lock = None
    try:
        lock = laptop.hold_sleep_lock()
    except OSError as e:
        print(f'The computer could not be kept awake for the update: {e}', file=sys.stderr, flush=True)
    try:
        yield
    finally:
        if lock is not None:
            laptop.let_go_sleep_lock(lock)


def carry_on(laptop, folder, port, mark, alive, first):
    """For a helper that finds begun.json, as it starts and then every round (`first`: not yet before). `mark` is the
    update's, or None when that is gone. Returns whether a going back by hand is finished by it."""
    begun, mark = read_mark(laptop, BEGUN) or {}, mark or {}
    with kept_awake(laptop):
        if begun.get('passed') is not True:
            why = why_ended(folder, {**begun, **mark}, 'The update was cut off.')
            undo(why, lambda: Update(laptop, folder, port, {**begun, **mark}, alive, quiet=not first))
        try:
            return Update(laptop, folder, port, {**begun, **mark}, alive, quiet=not first).finish()
        except (Stop, OSError) as e:
            print(f'The update could not be finished yet: {e}', file=sys.stderr, flush=True)
            return False


def undo(why, begun_update):
    """Always ends with WentBack or NotBackYet: a mistake here must not stop the helper, whose next start would make it
    again."""
    try:
        this = begun_update()
        words = this.go_back(why)
    except Exception as e:
        print(f'Codename: Kaiju could not be put back yet: {e!r}', file=sys.stderr, flush=True)
        raise NotBackYet(why) from e
    raise WentBack(words, this.mark)


class Update:
    def __init__(self, laptop, folder, port, mark, alive, quiet=False):
        self.laptop, self.folder, self.mark, self.alive = laptop, folder, mark, alive
        self.quiet = quiet  # tried again every minute: the update log has these steps already
        self.owner = folders_owner(laptop, folder)
        self.port = kept_port(folder) or port  # the one compose publishes
        self.to = mark.get('to')
        self.by_hand = by_hand(mark)

    def run(self):
        log(self.laptop, self.folder, f"Updating Codename: Kaiju {self.mark.get('from')} to {self.to}")
        files = self.fetch()
        compose_env(self.owner, self.port)
        compose_file_in(self.laptop, NOW)
        for ref in image_refs(files[COMPOSE_FILE].decode()):
            self.pull(ref)
        self.change(files)

    def run_back(self, copy):
        """Going back by hand: from B, which runs, to A, whose files are in before/ and whose settings are in `copy`.
        As an update, the other way round: a failure is gone back from to B, with the copy just made of its settings."""
        log(self.laptop, self.folder, f"Going back from Codename: Kaiju {self.mark.get('from')} to {self.to}")
        compose_env(self.owner, self.port)
        compose_file_in(self.laptop, BEFORE)
        compose_file_in(self.laptop, NOW)
        files = files_in(self.laptop, BEFORE)
        files.pop(COPY_OF_BEFORE, None)
        if HELPER_UNIT in files:  # the port may be another since that helper ran
            files[HELPER_UNIT] = with_port(files[HELPER_UNIT], self.port)
        for ref in image_refs(files[COMPOSE_FILE].decode()):
            if self.laptop.run(['docker', 'image', 'inspect', '--format', '{{.Id}}', ref], env=docker_env())[0] != 0:
                self.pull(ref)
        return self.change(files, copy)

    def change(self, files, settings=None):
        """Puts in the Version whose files these are, with the settings in the copy `settings`, or the ones there are."""
        self.files_are_whole(settings)
        begun, why = self.begin(files), None
        self.port_in_units()
        try:
            self.stop()
            self.copy(begun['copy'])
            if settings:
                self.put_settings_back(settings)
                self.tell_again(None)
                # A must not start without it: by what else its settings hold, Codename: Kaiju could update to B again
                tell_codename_kaiju(self.laptop, self.folder, RESULT_FILE, result(self.laptop, self.mark, 'going back'))
            self.settings_to_the_owner()
            self.keep_spares()
            self.put_in_place(files, self.to, NOW_NEW)
            self.check(self.to)
            write_as_root(self.laptop, HELPER_PLACE, BEGUN, as_line({**begun, 'passed': True}))
        except (Stop, OSError) as e:
            why = str(e)
        if why is not None:
            undo(why, lambda: self)
        try:
            return self.finish()
        except (Stop, OSError) as e:  # HandOver.look tries again
            print(f'The update could not be finished yet: {e}', file=sys.stderr, flush=True)
            return False

    def port_in_units(self):
        """Once an update or a going back has begun, whichever Version runs in the end is started on `port`. So the service
        file in place and the last working helper's have it too: an older helper tells the port its own has. What cannot
        be written (a full disk) stays, and stops nothing."""
        try:
            for place in (f'{HELPER_PLACE}/{LAST_WORKING}', UNIT_PLACE):
                with open(os.path.join(self.laptop.system_path(place), HELPER_UNIT), 'rb') as f:
                    unit = f.read()
                if with_port(unit, self.port) != unit:
                    write_as_root(self.laptop, place, HELPER_UNIT, with_port(unit, self.port))
                    if place == UNIT_PLACE:
                        systemctl(self.laptop, ['daemon-reload'])
        except (Stop, OSError) as e:
            print(f"The port in the helper's service file could not be changed: {e}", file=sys.stderr, flush=True)

    def files_are_whole(self, copy=None):
        """Stops, with nothing changed yet, when the settings or login file the next Version would start with (those there,
        or the copy's) can't be read, or there is no settings file. That Version would refuse it, and a Version from before the
        guards in src/config/schema.ts and src/auth/auth.ts, gone back to, would save a blank one over it and say that all is
        well. No login file is a copy whose setup has not begun."""
        def records(v):
            return isinstance(v, list) and all(isinstance(r, dict) for r in v)

        def no_json(word):  # Python reads NaN and Infinity, Codename: Kaiju does not
            raise ValueError(word)
        where = (COPIES, copy, 'config') if copy else ('config',)
        for what, name, rows in (('settings', SETTINGS_FILE, 'indexers'), ('login', LOGIN_FILE, 'users')):
            try:
                with folder_fd(*in_folder(self.folder, *where)) as config, open_entry(config, name) as fd:
                    if not stat.S_ISREG(os.fstat(fd).st_mode):
                        raise ValueError
                    with open(fd, 'rb', closefd=False) as f:
                        held = json.loads(f.read().decode(), parse_constant=no_json)
                listed = held.get(rows) if isinstance(held, dict) else False
                if not isinstance(listed, list) and not (what == 'settings' and listed is None):  # indexers may be left out
                    raise ValueError
                if what == 'login' and not (records(listed) and all(u.get('manifests') is None or records(u['manifests']) for u in listed)):
                    raise ValueError
            except (OSError, ValueError, RecursionError) as e:
                if what == 'login' and isinstance(e, FileNotFoundError):
                    continue
                raise Stop(f"The {what} file, {'/'.join(where)}/{name}, can't be read. Mend or restore it, then try again.") from e

    @contextlib.contextmanager
    def step(self, words, limit):
        """One step: said in the log, and the helper stays alive through it, for its limit and a little more."""
        if self.quiet:
            print(words, flush=True)
        else:
            log(self.laptop, self.folder, words)
        with self.alive.while_waiting(limit + ROUND) as moved:
            yield moved

    def fetch(self):
        """{name: bytes} of B's five files: this helper's own program, and the others as the signed Version file names them."""
        looking, until = Looking(self.laptop, self.folder), self.laptop.now() + LOOK_LIMIT
        addresses = self.mark.get('files')

        def download(name, biggest):
            address = addresses.get(name) if isinstance(addresses, dict) else None
            try:
                if not is_address(address):
                    raise Unreachable('its Release does not have it')
                return looking.fetch(address, biggest, until)
            except Unreachable as e:
                raise Stop(f"Codename: Kaiju {self.to}'s {name} could not be downloaded ({e}).") from e
        with self.step("Downloading the new Version's files", LOOK_LIMIT):
            files = {name: download(name, SMALL) for name in (VERSION_FILE, SIGNATURE_FILE)}
            if not looking.owner_signed(files) or number_in(files[VERSION_FILE]) != self.to:
                raise Stop(f"Codename: Kaiju {self.to}'s Version file was not found to be signed by the owner.")
            version = json.loads(files[VERSION_FILE])
            with open(os.path.join(self.laptop.system_path(HELPER_PLACE), PROGRAM_FILE), 'rb') as f:
                files[PROGRAM_FILE] = f.read()
            for name, what in ((PROGRAM_FILE, 'helper'), (COMPOSE_FILE, 'compose file'), (RESCUE_FILE, 'rescue program')):
                if name not in files:
                    files[name] = download(name, PROGRAM_SIZE)
                if not is_named(version, files, name):
                    raise Stop(f"Codename: Kaiju {self.to}'s {what} does not match its fingerprint.")
        return files

    def pull(self, ref):
        with self.step(f'Downloading {ref}', PULL_LIMIT):
            code, _, errors = self.laptop.run(['docker', 'pull', '--quiet', ref], limit=PULL_LIMIT, env=docker_env())
        if code == TIMED_OUT:
            raise Stop(f'Downloading Codename: Kaiju {self.to} took more than {PULL_LIMIT // 60} minutes.')
        if code != 0:
            raise Stop(f'Codename: Kaiju {self.to} could not be downloaded: {one_line(errors)}')

    def begin(self, files):
        """The next before/ and now/ stand ready, then begun.json is there: what it holds."""
        compose_env(self.owner, self.port)
        compose_file_in(self.laptop, NOW)
        with users_folder(self.laptop, self.owner, FOLDER, 'config'):  # a link there would fail the copy: better now
            pass
        now_files = files_in(self.laptop, NOW)
        for name in (COMPOSE_FILE, VERSION_FILE):
            if name not in now_files:
                raise Stop(f"{HELPER_PLACE}/{NOW}/{name} is missing, so Codename: Kaiju cannot go back if this fails.")
            if name not in files:
                raise Stop(f"Codename: Kaiju {self.to}'s {name} is missing.")
        place = self.laptop.system_path(HELPER_PLACE)
        begun = {'from': self.mark.get('from'), 'to': self.to, 'copy': copy_name(self.laptop, self.mark.get('from')),
                 'again': self.mark.get('again') is True, 'clickedAt': self.mark.get('clickedAt')}
        try:
            if not self.by_hand:
                with open(os.path.join(place, LAST_WORKING, HELPER_UNIT), 'rb') as f:
                    make_beside(self.laptop, BEFORE, {**now_files, HELPER_UNIT: f.read(),
                                                      COPY_OF_BEFORE: begun['copy'].encode()})
            make_beside(self.laptop, NOW, files)
            write_as_root(self.laptop, HELPER_PLACE, BEGUN, as_line(begun))
        except OSError:
            self.remove(BEGUN)
            for name in (BEFORE, NOW):
                shutil.rmtree(os.path.join(place, f'.{name}.new'), ignore_errors=True)
            raise
        return begun

    def stop(self):
        """By Compose's label, not by the folder's compose file, which is the user's. A stopped container stays stopped when
        the computer starts. A second click's request, left meanwhile, goes: it was for this update."""
        with self.step('Stopping Codename: Kaiju', STOP_LIMIT):
            running = [c[0] for c in project_containers(self.laptop, every=False, sure=True)]
            if running:
                code, _, errors = self.laptop.run(['docker', 'stop', '-t', str(STOP_WAIT), *running], limit=STOP_LIMIT,
                                                        env=docker_env())
                if code != 0:
                    raise Stop(f'Codename: Kaiju could not be stopped: {one_line(errors)}')
        with contextlib.suppress(OSError), settings_folder(self.folder) as config:
            os.unlink(REQUEST_FILE, dir_fd=config)

    def copy(self, name):
        with self.step(f'Copying the settings to {COPIES}/{name}', COPY_LIMIT) as moved:
            try:
                make_copy(self.laptop, self.owner, name, {UPDATES_COPY: (
                    f'An update of Codename: Kaiju made this copy. Updates keep the last {COPIES_KEPT} they made and remove older\n'
                    'ones. To keep this one for good, remove this file.\n').encode()}, moved)
            except (OSError, Stop) as e:
                raise Stop(f'The settings could not be copied: {one_line(e)}') from e
            self.remove_old_copies(name)

    def remove_old_copies(self, new):
        """Keeps the last COPIES_KEPT copies updates made, `new` among them, and the one kept with the Version in
        before/, which Go back needs. What cannot be removed is left."""
        with contextlib.suppress(OSError, Stop), users_folder(self.laptop, self.owner, FOLDER, COPIES) as copies:
            made = [n for n in updates_copies(copies) if n != new]
            for name in made[:1 - COPIES_KEPT]:
                if name != copy_before(self.laptop):
                    shutil.rmtree(f'/proc/self/fd/{copies}/{name}', ignore_errors=True)  # a link is refused

    def settings_to_the_owner(self):
        """Codename: Kaiju runs as the folder's owner, so the folder's own values (.env) name that user, and everything in
        the settings folder is given to them, for them alone: a Version up to 0.9.4 ran as the user .env named, and its
        files are that user's. In an update, once the copy of the settings is whole. Links are left as they are. A folder
        of root's is left alone: nothing is started from it, and .env never names root."""
        if self.owner.uid == 0 or self.owner.gid == 0:
            return
        with self.alive.while_waiting(COPY_LIMIT):
            if name_owner_in_env(self.laptop, self.owner):
                log(self.laptop, self.folder, f"{self.folder}/.env now names the folder's user ({self.owner.uid}:"
                                              f'{self.owner.gid}), whom Codename: Kaiju runs as')
            with users_folder(self.laptop, self.owner, FOLDER, 'config') as config:
                give_to_user(self.laptop, self.owner, config)

    def keep_spares(self):
        """The two files in the user's folder of the Version to go back to, beside where they go, while there is room."""
        files = files_in(self.laptop, NOW)
        with users_folder(self.laptop, self.owner, FOLDER) as folder:
            for name in (COMPOSE_FILE, VERSION_FILE):
                swap_in(self.laptop, folder, f'.{name}.old', files[name], self.owner.uid, self.owner.gid, sync=True)

    def remove_spares(self):
        with contextlib.suppress(OSError, Stop), users_folder(self.laptop, self.owner, FOLDER) as folder:
            for name in (COMPOSE_FILE, VERSION_FILE):
                take_away(folder, f'.{name}.old')

    def put_in_place(self, files, number, place):
        """The folder's own values (.env) stay as they are. Compose runs on the helper's signed file in `place` with the
        folder's owner and checked port in the environment. The user's copy of the compose and Version files is still
        written for reading and manual Compose; on a full disk, a file that is right already is not written, and a spare
        that is right takes the place of one that cannot be."""
        with self.step(f'Starting Codename: Kaiju {number}', START_LIMIT):
            with users_folder(self.laptop, self.owner, FOLDER) as folder:
                for name in (COMPOSE_FILE, VERSION_FILE):
                    if not holds(folder, name, files[name]):
                        try:
                            swap_in(self.laptop, folder, name, files[name], self.owner.uid, self.owner.gid, sync=True)
                        except OSError:
                            if not holds(folder, f'.{name}.old', files[name]):
                                raise
                            os.replace(f'.{name}.old', name, src_dir_fd=folder, dst_dir_fd=folder)
                            os.fsync(folder)
            code, _, errors = self.laptop.run(
                [*compose(self.laptop, self.folder, place), 'up', '-d', '--remove-orphans'],
                cwd=self.folder, limit=START_LIMIT, env=compose_env(self.owner, self.port))
            move_icon(self.laptop, self.owner, self.port)
        if code != 0:
            raise Stop(f'Codename: Kaiju {number} did not start: {one_line(errors)}')

    def check(self, number):
        """Until Codename: Kaiju works, for at most WAIT seconds: what its start-up check calls failed can still turn good."""
        with self.step(f'Checking Codename: Kaiju {number}', WAIT):
            until = self.laptop.now() + WAIT
            while why := self.no_answer(number) or self.not_working(number):
                if self.laptop.now() >= until:
                    raise Stop(why)
                self.laptop.sleep(EVERY)

    def no_answer(self, number):
        """Plain words when Codename: Kaiju `number` does not answer, else None."""
        try:
            answer = self.laptop.ask_codename_kaiju(self.port, '/health', 5, SMALL)
        except Unreachable:
            return f'Codename: Kaiju {number} did not answer.'
        return None if number_in(answer) == number else f'Codename: Kaiju answered, but not as {number}.'

    def not_working(self, number):
        """What its start-up check says is wrong with it, in plain words; None when it works."""
        with settings_folder(self.folder) as config:
            says = read_facts(config, STARTUP_CHECK)
        if says.get('version') != number:
            return f'Codename: Kaiju {number} did not say whether it works.'
        if says.get('config') == 'lost':  # first: nothing else it says counts without them
            return f"Codename: Kaiju {number} does not have its settings: {one_line(says.get('configDetail', ''))}"
        if says.get('reactor') != 'reached':  # 0.9.4 and older have another word for it, which no longer counts
            return f"Codename: Kaiju {number} can't stream: {one_line(says.get('reactorDetail', ''))}"
        if says.get('provider') not in ('logged in', 'not set up'):
            return f"Codename: Kaiju {number} could not log in to the Usenet provider: {one_line(says.get('providerDetail', ''))}"
        return None

    def files_to_go_back_to(self):
        """(files, the folder in the helper's own that holds them) of the Version to put back: now/'s. When now/ lacks its
        compose file or its Version file, they are .before.new/'s, which holds now/'s files as they were before the running
        Version was stopped. What now/ lacks is put there again, on a full disk as a second name for the file; when not
        even that can be done, the Version starts from .before.new/ itself."""
        spare, files, kept = f'.{BEFORE}.new', {}, {}
        with contextlib.suppress(OSError):
            files = files_in(self.laptop, NOW)
        lacks = [name for name in (COMPOSE_FILE, VERSION_FILE)
                 if name not in files or (name == COMPOSE_FILE and not has_compose_file(self.laptop, NOW))]
        if not lacks:
            return files, NOW
        if not self.by_hand:  # a going back by hand makes no .before.new/
            with contextlib.suppress(OSError):
                kept = files_in(self.laptop, spare)
        if VERSION_FILE not in kept or not has_compose_file(self.laptop, spare):
            raise Stop(f"The files of the Version to go back to are missing: {', '.join(f'{HELPER_PLACE}/{NOW}/{n}' for n in lacks)}.")
        kept = {name: data for name, data in kept.items() if name not in (HELPER_UNIT, COPY_OF_BEFORE)}
        try:
            for name in (n for n in kept if n in lacks or n not in files):
                put_also(self.laptop, f'{HELPER_PLACE}/{spare}', f'{HELPER_PLACE}/{NOW}', name)
        except OSError:
            return kept, spare
        return kept, NOW

    # Going back by itself. Every step can be done again, so a helper that starts in the middle does them all.
    def go_back(self, why):
        """Puts A back with its settings, and returns why and how A does. Anything raised: A does not answer yet."""
        begun = read_mark(self.laptop, BEGUN) or {}
        files, place = self.files_to_go_back_to()
        old = number_in(files[VERSION_FILE])
        if begun.pop('passed', None):  # writing that failed halfway: from here on no helper may take B for good
            write_as_root(self.laptop, HELPER_PLACE, BEGUN, as_line(begun))
        self.port_in_units()
        self.keep_why(why)
        self.say_going_back(why)
        if self.has_copy(begun.get('copy')):
            self.stop()
            self.put_settings_back(begun['copy'])
            self.say_going_back(why)
            self.tell_again(can_go_back_to(self.laptop, self.folder))
            with contextlib.suppress(OSError):  # they are put back once: what A changes from now on stays
                write_as_root(self.laptop, HELPER_PLACE, BEGUN, as_line({**begun, 'copy': None}))
        try:  # whatever goes wrong in it must not keep A from starting again
            self.settings_to_the_owner()
        except Exception as e:
            print(f"The settings could not all be given to the folder's user: {one_line(e)}", file=sys.stderr, flush=True)
        how = self.start_again(files, old, place)
        with self.alive.while_waiting(FINISH_LIMIT):
            self.remove_images(f'.{NOW}.new', (NOW, BEFORE))
        for name in (BEFORE, NOW):
            shutil.rmtree(os.path.join(self.laptop.system_path(HELPER_PLACE), f'.{name}.new'), ignore_errors=True)
        self.remove_spares()
        self.remove(BEGUN)
        return f"{why if why.endswith(('.', '!', '?', '…')) else f'{why}.'} {how}"  # Docker's words may end without a full stop

    def has_copy(self, name):
        """Whether the copy begun.json names is there, whole, and not put back yet. If not, B was never started, or A has its
        settings: they stay as they are. Half a copy goes, which makes room."""
        if not isinstance(name, str) or not COPY_NAME.fullmatch(name):
            return False
        try:
            with folder_fd(*in_folder(self.folder, COPIES)) as copies:
                with contextlib.suppress(OSError):
                    take_away(copies, f'.{name}.part')
                with open_entry(copies, name, os.O_DIRECTORY):
                    return True
        except OSError as e:
            if e.errno in (errno.ENOENT, errno.ENOTDIR, errno.ELOOP):  # none, or a link, which no copy is made in
                return False
            raise

    def start_again(self, files, old, place=NOW):
        """Starts A, and says how it does. A that answers is back, whatever its start-up check says: the provider may be
        down. Stops when it does not answer: that is tried again."""
        if not project_containers(self.laptop, every=False, sure=True):
            with contextlib.suppress(OSError), settings_folder(self.folder) as config:
                take_away(config, STARTUP_CHECK)  # of an earlier start
        try:
            self.put_in_place(files, old, place)
        except (Stop, OSError):
            if self.no_answer(old):
                raise
        try:
            self.check(old)
        except Stop as e:
            if self.no_answer(old):
                raise
            return f'Codename: Kaiju {old} runs again, but: {e}'  # the pages look for these words (VersionLine.tsx, inShort)
        return f'Codename: Kaiju {old} works again.'

    def keep_why(self, why):
        """In the update's mark, for the helper that ends this; a full disk does not stop the going back."""
        mark = read_mark(self.laptop)
        if mark is not None and mark.get('why') != 'repair' and mark.get('failed') != why:
            with contextlib.suppress(OSError):
                write_as_root(self.laptop, HELPER_PLACE, HAND_OVER, as_line({**mark, 'started': True, 'failed': why}))

    def say_going_back(self, why):
        tell_result(self.laptop, self.folder, self.mark, 'going back', why)

    def tell_again(self, before):
        """What the copied settings hold of the helper's facts is as old as the copy."""
        tell_address(self.laptop, self.folder, self.port)
        tell_before(self.laptop, self.folder, before)

    def put_settings_back(self, name):
        """Puts the copy's settings folder in place of the one there. It is copied beside that one and forced onto the disk
        first, so a power cut leaves the one or the other. Without room for that, the copy's own folder is moved there, and the
        copy goes: one that lacks it was cut off in this. Nothing else a copy holds is put back. The Yamata Reactor's cache
        there goes too, and it starts with an empty one (with the copy's own, when an older helper's copy is moved there)."""
        lefts = (PUT_BACK, '.config.old')
        with self.step(f'Putting the settings back from {COPIES}/{name}', COPY_LIMIT) as moved, \
                users_folder(self.laptop, self.owner, FOLDER) as folder, open_entry(folder, COPIES, os.O_DIRECTORY) as copies, \
                open_entry(copies, name, os.O_DIRECTORY) as copy:
            for left in lefts:
                take_away(folder, left)
            try:
                os.mkdir(PUT_BACK, 0o700, dir_fd=folder)
                with open_entry(folder, PUT_BACK, os.O_DIRECTORY) as ready:
                    copy_entry(self.laptop, self.owner, copy, ready, 'config', moved)
                    self.laptop.sync()
                    put_settings(ready, folder)
            except Stop:
                with contextlib.suppress(OSError):
                    take_away(folder, PUT_BACK)
                raise
            except OSError as e:
                print(f'The copy itself is put back: {e}', file=sys.stderr, flush=True)
                take_away(folder, PUT_BACK)
                put_settings(copy, folder)
                take_away(copies, name)
            for left in lefts:
                with contextlib.suppress(OSError):
                    take_away(folder, left)
            with open_entry(folder, 'config', os.O_DIRECTORY) as config:  # of the time the copy was made
                for left in (*PASSING, RESULT_FILE, STARTUP_CHECK):
                    with contextlib.suppress(OSError):
                        take_away(config, left)

    def finish(self):
        """B passed: A becomes the Version before, B the one that runs, and B's helper the last working one. Every step can be
        done again, so a helper that starts in the middle does them all. Returns whether it was a going back by hand."""
        self.remove_spares()
        if self.by_hand:
            return self.finish_back()
        with self.step(f'Codename: Kaiju {self.to} works. Finishing', FINISH_LIMIT):
            for name in (BEFORE, NOW):
                swap_folder(self.laptop, name)
            self.keep_helper()
            files = files_in(self.laptop, NOW)
            if not update_rescue(self.laptop, self.folder, *(files[n] for n in (RESCUE_FILE, VERSION_FILE, SIGNATURE_FILE))):
                log(self.laptop, self.folder, "The new Version's rescue program does not work, so the one before stays")
            self.remove_images(f'.{BEFORE}.old', (BEFORE, NOW))
            for name in (BEFORE, NOW):
                shutil.rmtree(os.path.join(self.laptop.system_path(HELPER_PLACE), f'.{name}.old'), ignore_errors=True)
        tell_before(self.laptop, self.folder, can_go_back_to(self.laptop, self.folder))
        log(self.laptop, self.folder, f'Updated to Codename: Kaiju {self.to}')
        tell_result(self.laptop, self.folder, self.mark, 'updated')
        if (read_mark(self.laptop) or {}).get('why') != 'repair':
            self.remove(HAND_OVER)  # before begun.json: without that, a mark that is left means "nothing changed"
        self.remove(BEGUN)
        return False

    def finish_back(self):
        """A passed after a going back by hand: it is the Version that runs, and there is none before it."""
        place = self.laptop.system_path(HELPER_PLACE)
        with self.step(f'Codename: Kaiju {self.to} works. Finishing', FINISH_LIMIT):
            swap_folder(self.laptop, NOW)
            files = files_in(self.laptop, NOW)
            # one installed before its Release had the signature is not found right
            if not update_rescue(self.laptop, self.folder, files[RESCUE_FILE], files[VERSION_FILE], files.get(SIGNATURE_FILE, b'')):
                log(self.laptop, self.folder, f"Codename: Kaiju {self.to}'s rescue program does not work, so the one in place stays")
            self.remove_images(f'.{NOW}.old', (NOW,))
            for name in (f'.{NOW}.old', BEFORE):
                shutil.rmtree(os.path.join(place, name), ignore_errors=True)
        tell_before(self.laptop, self.folder, None)
        log(self.laptop, self.folder, f'Went back to Codename: Kaiju {self.to}')
        tell_result(self.laptop, self.folder, self.mark, 'went back')
        if (read_mark(self.laptop) or {}).get('why') != 'repair':
            self.remove(HAND_OVER)
        self.remove(BEGUN)
        return True

    def keep_helper(self):
        """Not when the rescue program put A's helper back: B's did not work, and Codename: Kaiju goes on with A's."""
        with open(os.path.join(self.laptop.system_path(HELPER_PLACE), PROGRAM_FILE), 'rb') as f:
            bs = fingerprint(f.read()) == self.mark.get('helper')
        if bs:
            for place, name in ((UNIT_PLACE, HELPER_UNIT), (HELPER_PLACE, PROGRAM_FILE)):
                put_also(self.laptop, place, f'{HELPER_PLACE}/{LAST_WORKING}', name)

    def remove_images(self, gone, stay):
        """Those of the Version in the folder `gone` of the helper's own, but for the ones a Version in `stay` uses too."""
        def refs(name):
            try:
                return {r.split('@')[1]: r for r in image_refs(files_in(self.laptop, name)[COMPOSE_FILE].decode())}
            except (OSError, LookupError, ValueError):
                return {}
        kept = {digest for name in stay for digest in refs(name)}
        for words in remove_these_images(self.laptop, [ref for digest, ref in refs(gone).items() if digest not in kept]):
            print(words, file=sys.stderr, flush=True)

    def remove(self, mark):
        with contextlib.suppress(FileNotFoundError):
            os.remove(os.path.join(self.laptop.system_path(HELPER_PLACE), mark))


def holds(folder, name, data):
    """Whether `name` in the open folder is a plain file with exactly these bytes."""
    try:
        with open_entry(folder, name) as fd, open(fd, 'rb', closefd=False) as f:
            return stat.S_ISREG(os.fstat(fd).st_mode) and f.read(len(data) + 1) == data
    except OSError:
        return False


def put_settings(source, folder):
    """Moves the settings folder in the open folder `source`, when it has one, into `folder`; the one there stays beside it."""
    if os.access('config', os.F_OK, dir_fd=source, follow_symlinks=False):
        with contextlib.suppress(FileNotFoundError):  # the power went between these two
            os.rename('config', '.config.old', src_dir_fd=folder, dst_dir_fd=folder)
        os.rename('config', 'config', src_dir_fd=source, dst_dir_fd=folder)
    os.fsync(folder)


def take_away(folder, name):
    """Removes `name`, whatever it is, from the open folder; a link goes itself, never what it points at."""
    try:
        if stat.S_ISDIR(os.stat(name, dir_fd=folder, follow_symlinks=False).st_mode):
            shutil.rmtree(f'/proc/self/fd/{folder}/{name}')
        else:
            os.unlink(name, dir_fd=folder)
    except FileNotFoundError:
        pass


def folders_owner(laptop, folder):
    """The user ~/codename-kaiju belongs to, as its settings folder says; the folder itself when the power went between the two
    renames that put that one back."""
    home, name = in_folder(folder)
    with folder_fd(home, name) as inside:
        try:
            with open_entry(inside, 'config', os.O_DIRECTORY) as config:
                uid, gid = laptop.owner_ids(config)
        except FileNotFoundError:
            uid, gid = laptop.owner_ids(inside)
    return Owner('', uid, gid, home)


def log(laptop, folder, words):
    """Adds a line to the update log, the user's file, and to the service's own. Never ends what it tells of."""
    words = one_line(words)
    print(words, flush=True)
    try:
        owner = folders_owner(laptop, folder)
        with folder_fd(owner.home, (os.path.basename(folder),)) as inside, \
                open_entry(inside, UPDATE_LOG, os.O_WRONLY | os.O_APPEND | os.O_CREAT) as fd:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise Stop('it is not a file')
            users_alone(owner, fd, UPDATE_LOG)
            laptop.chown(fd, owner.uid, owner.gid)
            os.write(fd, f"{time.strftime('%Y-%m-%d %H:%M:%S', time.gmtime(laptop.wall_clock()))} UTC  {words}\n".encode())
    except (OSError, Stop) as e:
        print(f'Could not write {UPDATE_LOG}: {e}', file=sys.stderr, flush=True)


def one_line(words):
    """Words from elsewhere (Docker, Codename: Kaiju) as one line of at most 500 letters."""
    return ' '.join(''.join(c if c.isprintable() else ' ' for c in str(words)).split())[:500]


def as_line(value):
    return (json.dumps(value) + '\n').encode()


def read_mark(laptop, name=HAND_OVER):
    """The hand-over's mark, or begun.json; {} when it cannot be read, None when there is none."""
    try:
        with open(os.path.join(laptop.system_path(HELPER_PLACE), name), 'rb') as f:
            mark = json.loads(f.read())
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        return {}
    return mark if isinstance(mark, dict) else {}


def fingerprint(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def iso(seconds):
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(seconds))


def in_folder(folder, *names):
    """folder_fd's (top, names) for <folder>/<names...>, with ~/codename-kaiju as `folder`: down from the home folder, so
    that no link is followed at the folder's own name either. The folder is the user's, and the helper runs as root."""
    return os.path.dirname(folder), (os.path.basename(folder), *names)


def settings_folder(folder):
    """Codename: Kaiju's settings folder (<folder>/config), opened without following a link at the folder or in it."""
    return folder_fd(*in_folder(folder, 'config'))


def tell_codename_kaiju(laptop, folder, name, told):
    """Swaps `told` in as the JSON file `name` in Codename: Kaiju's settings folder; it belongs to that folder's owner."""
    with settings_folder(folder) as config:
        owner = os.fstat(config)
        swap_in(laptop, config, name, (json.dumps(told, indent=2) + '\n').encode(), owner.st_uid, owner.st_gid)


def read_facts(config, name=HELPER_FILE):
    """The helper's file, its result's or the start-up check's, as data: a JSON object, else {} (missing, not JSON, a link,
    not a plain file, too big). Only its plain facts: a deeply nested one could not be written out again."""
    try:
        with open_entry(config, name) as fd:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                return {}
            with open(fd, 'rb', closefd=False) as f:
                data = f.read(65536 + 1)
        facts = json.loads(data) if len(data) <= 65536 else {}
    except (OSError, ValueError, RecursionError):
        return {}
    return {k: v for k, v in facts.items() if isinstance(v, (str, int, float))} if isinstance(facts, dict) else {}


def write_facts(laptop, config, facts, uid, gid):
    """The helper's file, swapped in whole and belonging to the user."""
    swap_in(laptop, config, HELPER_FILE, (json.dumps(facts, indent=2) + '\n').encode(), uid, gid)


def main(argv=None, laptop=None):
    argv = sys.argv[1:] if argv is None else argv
    laptop = laptop or Laptop()
    if len(argv) == 3 and argv[0] == 'run' and argv[2].isascii() and argv[2].isdigit() and \
            valid_port(int(argv[2])) and os.path.isabs(argv[1]):
        run(laptop, os.path.normpath(argv[1]), int(argv[2]))
        return 0
    if argv != ['remove'] and (len(argv) != 2 or argv[0] not in ('install', 'repair') or not TAG.fullmatch(argv[1])):
        print(USAGE, file=sys.stderr)
        return 2
    try:
        if argv == ['remove']:
            remove(laptop)
        elif argv[0] == 'repair':
            repair(laptop, argv[1])
        else:
            install(laptop, argv[1])
    except Stop as stop:
        sys.stdout.flush()
        print(f'\n{stop}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
