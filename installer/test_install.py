"""Tests for the install command of the Installer's program.

Each test drives `codename_kaiju.main(['install', <tag>])` from outside, in a throwaway home folder, with stand-ins for the
computer: Docker and Compose, the service manager, the desktop's sleep setting, the ports in use and GitHub's Release
downloads (FakeLaptop below). Files are written for real into the
throwaway home; only the change of owner is recorded rather than made, since the tests do not run as root.
    python3 -I -m unittest discover -s installer -p 'test_*.py'
"""
import configparser
import contextlib
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

import codename_kaiju

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(REPO, 'release'))
import publishversion  # noqa: E402  the publishing script, which makes a Version's compose file
TAG = 'v0.1.0'
USER, UID, GID = 'owner', 1234, 1235  # the made-up user behind sudo
APP_IMAGE = 'ghcr.io/offbeatorphan/codename-kaiju@sha256:' + 'a' * 64
RELEASE = f'https://github.com/OffbeatOrphan/Codename-Kaiju/releases/download/{TAG}/'
PNG = b'\x89PNG\r\n\x1a\nCodename: Kaiju'
WALL = 1_800_000_000  # the stand-in's wall clock at the start, in seconds since 1970


# AltMount's image as the compose files up to 0.8.0 name it, by tag and fingerprint
ALTMOUNT_IMAGE = 'ghcr.io/kipsilabs/altmount:v0.4.0@sha256:2cf1660dcd19a453608a5111edb9dcbe3f7071c4f2d8b018bc3c685f9e89bcf3'
ALTMOUNTS_LINES = re.compile(r'^    depends_on:\n      altmount: .*\n|^(?:  #.*\n)*  altmount:\n(?:    .*\n)*', re.M)


def version_compose(number='0.1.0', image=APP_IMAGE, altmount=None):
    """The compose file of Version `number`, made by the publishing script from the development one: project
    codename-kaiju, no build line, Codename: Kaiju's image by fingerprint, one container, as from 0.9.0 on. With
    `altmount`, an image, it has AltMount's container too, as a Version up to 0.8.0 has."""
    with open(os.path.join(REPO, 'docker-compose.yml')) as f:
        text = publishversion.version_compose(f.read(), number, image)
    text = ALTMOUNTS_LINES.sub('', text)  # the development file may still have AltMount: 0.9.0's has not
    return text if altmount is None else (
        f'{text}  altmount:\n    image: {altmount}\n    environment:\n      PUID: "${{CODENAME_KAIJU_UID:-1000}}"\n'
        '      PGID: "${CODENAME_KAIJU_GID:-1000}"\n    volumes: ["./altmount:/config"]\n    restart: unless-stopped\n')


with open(codename_kaiju.__file__, 'rb') as _f:
    PROGRAM = _f.read()  # the program the tests run is the Version's own
with open(os.path.join(REPO, 'installer', 'rescue.py'), 'rb') as _f:
    RESCUE = _f.read()


def release_files(tag, compose, signature=None, rescue=None, key=None):
    """{address: bytes} of a Version's files on its Release, the Version file naming each by fingerprint: `rescue`, the
    rescue program's text when not the real one; `key`, a throwaway key that signs it when no `signature` is given."""
    rescue = RESCUE if rescue is None else rescue
    def fingerprint(data):
        return 'sha256:' + hashlib.sha256(data).hexdigest()
    version = {'version': tag[1:], 'commit': 'c' * 40, 'codename_kaiju': APP_IMAGE, **({'altmount': ALTMOUNT_IMAGE} if ALTMOUNT_IMAGE in compose else {}),
               'compose': fingerprint(compose.encode()), 'helper': fingerprint(PROGRAM), 'rescue': fingerprint(rescue),
               'place': 'https://api.github.com/repos/OffbeatOrphan/Codename-Kaiju/releases'}
    files = {'codename-kaiju-version.json': json.dumps(version).encode(), 'docker-compose.yml': compose.encode(),
             'codename_kaiju.py': PROGRAM, 'rescue.py': rescue}
    if signature is None and key is not None:
        signature = key.sign(files['codename-kaiju-version.json'])
    if signature is not None:
        files['codename-kaiju-version.json.sig'] = signature
    return {RELEASE.replace(TAG, tag) + name: data for name, data in files.items()}


class FakeLaptop(codename_kaiju.Laptop):
    """The computer with every outside question answered by hand. Docker's answers are the fields below; `ran` lists every
    command in order, `owners` every path given to the user, and `at_start` the folder as it was when compose started."""

    def __init__(self, home, euid=0, sudo_user=USER):
        super().__init__()
        self.home, self.euid_, self.sudo_user = home, euid, sudo_user
        self.root = tempfile.mkdtemp(prefix='ck-root-')  # the computer's own folders (/usr, /etc), made by the test
        self.docker, self.compose, self.daemon = True, True, True
        self.cpu, self.systemd = 'x86_64', True  # what `uname -m` says; whether systemd runs the computer
        self.at_boot, self.sleep_type, self.sleep_timeout = 'enabled', "'nothing'", 'uint32 0'
        self.openssl = (0, 'OpenSSL 3.0.13 30 Jan 2024 (Library: OpenSSL 3.0.13 30 Jan 2024)\n', '')
        self.listening, self.published = set(), []  # ports something listens on; `docker ps` Ports lines
        self.other_copy = {}  # port: what another container's /health answers there (another copy of the app, or another app)
        self.answers_after = 3  # health asks before Codename: Kaiju answers; None: it never does
        self.up_fails = None  # compose up's error, when it fails
        self.up_too_slow = None  # compose up runs out of time: 'downloading', or 'starting', once its containers are made
        self.downloads = release_files(TAG, version_compose())
        self.ran, self.owners, self.asked, self.at_start, self.clock = [], {}, [], None, 0.0
        self.compose_runs = []  # every docker compose up/ps/logs call with its argv, cwd and env
        self.folder_owner = None  # optional (uid, gid) override for paths in self.home
        # the network cards: name -> (a real card, its IPv4 address or None); the card the default route goes out on
        self.cards = {'lo': (False, '127.0.0.1'), 'enp3s0': (True, '192.168.1.20'), 'docker0': (False, '172.17.0.1')}
        self.default_route = 'enp3s0'
        self.rounds = None  # for run: what changes between its rounds, one callable a minute; it stops when none are left
        self.at = {}  # for run: what changes at a time of its own (seconds on the clock -> callable), done at the next sleep's end
        self.locks = []  # the sleep lock: (seconds on the clock, 'hold' or 'let go'), in order
        self.lock_dropped = False  # the system let go of the lock by itself
        # Docker's own things, for remove and a second install: containers as dicts (name, project, state,
        # working_dir, image), networks as (name, project), and the image references Docker holds. Compose up adds the
        # folder's; others are the user's own, which nothing of Codename: Kaiju may touch.
        self.containers, self.networks, self.images = [], [], set()
        self.image_rm_fails = None  # Docker's words when it removes no image, for a reason of its own
        self.network_in_use = None  # a container of the user's own on Codename: Kaiju's network: Docker keeps the network

    # --- who runs it
    def euid(self):
        return self.euid_

    def sudo_user_name(self):
        return self.sudo_user

    def user(self, name):
        return (UID, GID, self.home) if name == USER else None

    def chown(self, fd, uid, gid):
        path = os.readlink(f'/proc/self/fd/{fd}')  # the file or folder the change of owner really reaches
        inside = os.path.commonpath([path, self.home]) == self.home
        self.owners[os.path.relpath(path, self.home) if inside else '/' + os.path.relpath(path, self.root)] = (uid, gid)

    def owner_ids(self, fd):
        if self.folder_owner is not None:
            path = os.readlink(f'/proc/self/fd/{fd}')
            if os.path.commonpath([path, self.home]) == self.home:
                return self.folder_owner
        return super().owner_ids(fd)

    def sync(self):
        pass  # this machine's disks are not the test's

    # --- time
    def now(self):
        return self.clock

    def sleep(self, seconds):
        self.clock += seconds
        for t in sorted(t for t in self.at if t <= self.clock):
            self.at.pop(t)()
        if self.rounds is not None and self.clock % 60 == 0:
            if not self.rounds:
                raise Enough
            self.rounds.pop(0)()

    def wall_clock(self):
        return WALL + self.clock

    # --- the system's own "do not sleep" lock
    def hold_sleep_lock(self):
        self.locks.append((self.clock, 'hold'))
        self.lock_dropped = False
        return 'the lock'

    def sleep_lock_held(self, lock):
        assert lock == 'the lock'
        return not self.lock_dropped

    def let_go_sleep_lock(self, lock):
        assert lock == 'the lock'
        self.locks.append((self.clock, 'let go'))

    # --- the network
    def listening_ports(self):
        # the real reader, on /proc/net/tcp and tcp6 as the kernel writes them, holding the ports in `listening`
        self.proc = tempfile.mkdtemp(prefix='ck-proc-')
        os.makedirs(os.path.join(self.proc, 'net'))
        head = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n'
        with open(os.path.join(self.proc, 'net', 'tcp'), 'w') as f:
            f.write(head + '   0: 0100007F:0035 00000000:0000 0A 00000000:00000000 00:00000000 00000000   0  0 1 1\n')
            f.write('   1: 0100007F:0539 0100007F:9C40 01 00000000:00000000 00:00000000 00000000   0  0 2 1\n')
            for i, port in enumerate(sorted(self.listening)):
                f.write(f'   {i + 2}: 00000000:{port:04X} 00000000:0000 0A 00000000:00000000 00:00000000 00000000'
                        '   0  0 3 1\n')
        with open(os.path.join(self.proc, 'net', 'tcp6'), 'w') as f:
            f.write(head + '   0: 00000000000000000000000001000000:0277 00000000000000000000000000000000:0000 0A '
                    '00000000:00000000 00:00000000 00000000   0  0 4 1\n')
        try:
            return super().listening_ports()
        finally:
            shutil.rmtree(self.proc)

    def network_cards(self):
        # the real reader, on /sys/class/net and /proc/net/route as the kernel shows them, holding `cards`
        fake = tempfile.mkdtemp(prefix='ck-sys-')
        self.sys_net, self.proc = os.path.join(fake, 'sys/class/net'), os.path.join(fake, 'proc')
        os.makedirs(os.path.join(self.proc, 'net'))
        for name, (real, _) in self.cards.items():
            os.makedirs(os.path.join(self.sys_net, name, 'device' if real else 'queues'))
        with open(os.path.join(self.proc, 'net', 'route'), 'w') as f:
            f.write('Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n')
            for name in self.cards:
                if name != 'lo':
                    f.write(f'{name}\t0011A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0\n')
            if self.default_route:
                f.write(f'{self.default_route}\t00000000\t0111A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0\n')
        try:
            return super().network_cards()
        finally:
            shutil.rmtree(fake)

    def card_address(self, name):
        return self.cards[name][1]

    def download(self, url, timeout, biggest=None):
        self.asked.append(url)
        if url.startswith('http://localhost:'):
            return self.codename_kaiju_answers(url)
        if url not in self.downloads:
            raise codename_kaiju.NotThere('Not Found')
        return self.downloads[url][:biggest]

    def ask_codename_kaiju(self, port, page, limit, biggest):
        return self.download(f'http://localhost:{port}{page}', limit, biggest)

    def codename_kaiju_answers(self, url):
        port = int(url.split(':')[2].split('/')[0])
        if port in self.other_copy and url.endswith('/health'):
            return self.other_copy[port]
        if self.answers_after is None or port != self.started_port():
            raise codename_kaiju.Unreachable('Connection refused')
        if url.endswith('/icon-512.png'):
            return PNG
        health = [u for u in self.asked if u.endswith(f':{port}/health')]
        if len(health) <= self.answers_after:
            raise codename_kaiju.Unreachable('Connection refused')
        return b'{"status":"ok"}'

    def started_port(self):
        c = next((c for c in self.containers if c['name'] == 'codename-kaiju-codename-kaiju-1' and c['state'] == 'running'), None)
        if c and c.get('ports'):
            m = re.fullmatch(r'(\d+):\d+', c['ports'])
            if m:
                return int(m.group(1))
        if self.at_start is None:
            return None
        m = re.search(r'CODENAME_KAIJU_PORT=(\d+)', self.at_start.get('.env', ''))
        return int(m.group(1)) if m else None

    # --- the computer itself
    def machine(self):
        return self.cpu

    def has_systemd(self):
        return self.systemd

    # --- programs
    def which(self, name):
        return f'/usr/bin/{name}' if name != 'docker' or self.docker else None

    def run(self, argv, cwd=None, limit=None, env=None):
        self.ran.append(list(argv))
        helpers = os.path.join(self.root, 'usr/local/lib/codename-kaiju')
        if argv[:2] == ['/usr/bin/python3', '-I'] and argv[2:3] and argv[2].startswith(helpers + '/') and \
                argv[2].endswith('/rescue.py') and argv[3:4] == ['check']:
            return codename_kaiju.Laptop.run(self, argv, cwd)  # the rescue program on the computer really checks
        if argv[:3] == ['docker', 'compose', 'version']:
            return (0, 'Docker Compose version v2.40.0', '') if self.compose else (
                1, '', "docker: unknown command: docker compose\n")
        if argv[:2] == ['docker', 'info']:
            return (0, 'Server Version: 28.0.0', '') if self.daemon else (
                1, '', 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?')
        if argv[:2] == ['docker', 'ps'] and any(a.startswith('ancestor=') for a in argv):
            assert '-a' in argv and argv[argv.index('--format') + 1] == '{{.Names}}', argv  # stopped ones count too
            ref = next(r for r in self.images if f'ancestor={image_id(r)}' in argv)
            return 0, ''.join(f"{c['name']}\n" for c in self.containers if stored(c['image']) == ref), ''
        if argv[:2] == ['docker', 'ps'] and '--filter' in argv:
            return self.docker_ps(argv)
        if argv[:2] == ['docker', 'ps']:
            return 0, '\n'.join(self.published), ''
        if argv[:2] == ['docker', 'rm']:
            return self.docker_rm(argv)
        if argv[:3] == ['docker', 'network', 'ls']:
            project = label(argv)
            return 0, ''.join(f'{n}\n' for n, p in self.networks if p == project), ''
        if argv[:3] == ['docker', 'network', 'rm']:
            if self.network_in_use:
                return 1, '', (f'Error response from daemon: error while removing network: network {argv[3]} has active '
                               f'endpoints (name:"{self.network_in_use}")\n')
            gone = set(argv[3:])
            self.networks = [(n, p) for n, p in self.networks if n not in gone]
            return 0, '', ''
        if argv[:3] == ['docker', 'image', 'inspect']:
            ref = argv[-1]
            return (0, image_id(stored(ref)) + '\n', '') if stored(ref) in self.images else (
                1, '', f'Error: No such image: {ref}\n')
        if argv[:3] == ['docker', 'image', 'rm']:
            return self.docker_image_rm(argv[3])
        if argv[:2] == ['docker', 'compose'] and 'up' in argv:
            self.compose_runs.append({'argv': list(argv), 'cwd': cwd, 'env': dict(env) if env is not None else None})
            project_dir = argv[argv.index('--project-directory') + 1] if '--project-directory' in argv else cwd
            self.at_start = snapshot(project_dir)
            if self.up_too_slow != 'downloading':  # compose downloads every image before it makes anything
                self.compose_up(project_dir, argv, env)
            if self.up_too_slow:  # the real runner, on a program that outlasts its limit
                with mock.patch.object(self, 'run_limit', 0.05):
                    return super().run(['sleep', '30'])
            return (1, '', self.up_fails) if self.up_fails else (0, '', '')
        if argv[:2] == ['docker', 'compose'] and 'ps' in argv:
            self.compose_runs.append({'argv': list(argv), 'cwd': cwd, 'env': dict(env) if env is not None else None})
            return 0, '{"Service":"codename-kaiju","State":"exited","Health":""}\n', ''
        if argv[:2] == ['docker', 'compose'] and 'logs' in argv:
            self.compose_runs.append({'argv': list(argv), 'cwd': cwd, 'env': dict(env) if env is not None else None})
            log = [f'codename-kaiju-1  | log line {i}' for i in range(1, 101)]
            tail = int(argv[argv.index('--tail') + 1]) if '--tail' in argv else len(log)
            return 0, '\n'.join(log[-tail:]) + '\n', ''
        if argv[0] == 'systemctl' and argv[1] in ('daemon-reload', 'enable', 'restart', 'disable', 'start', 'stop'):
            return 0, '', ''
        if argv == ['/usr/bin/openssl', 'version']:
            return self.openssl
        if argv[:2] == ['systemctl', 'is-enabled']:
            return (0 if self.at_boot == 'enabled' else 1), self.at_boot + '\n', ''
        if 'gsettings' in argv:
            if self.sleep_type is None:
                return 1, '', 'No such schema “org.gnome.settings-daemon.plugins.power”\n'
            key = argv[-1]
            return 0, (self.sleep_type if key.endswith('-type') else self.sleep_timeout) + '\n', ''
        raise AssertionError(f'no stand-in for {argv}')


    # --- Docker's own things
    def compose_up(self, folder, argv=(), env=None):
        """What compose up leaves: the folder's images pulled, its network, and a container for each of its services, running;
        when compose up fails or runs out of time, Codename: Kaiju made but never started (a half install), or, when out of
        time while `starting`, running. A container of the project whose service is gone (an orphan) is left as it is,
        without `--remove-orphans`.
        As Compose reads them: the files `-f` names, else the folder's docker-compose.yml and, when there, its
        docker-compose.override.yml on top; the project `-p` names, else the first file's `name:`; the env files
        `--env-file` names, else the project directory's `.env`, overridden by `env`; relative volume mounts resolved
        against `--project-directory`."""
        argv = list(argv)
        project_dir = argv[argv.index('--project-directory') + 1] if '--project-directory' in argv else folder
        files = [argv[i + 1] for i, a in enumerate(argv) if a == '-f'] or [
            os.path.join(project_dir, n) for n in ('docker-compose.yml', 'docker-compose.override.yml')
            if os.path.exists(os.path.join(project_dir, n))]
        env_files = [argv[i + 1] for i, a in enumerate(argv) if a == '--env-file']
        if not env_files:
            default_env = os.path.join(project_dir, '.env')
            if os.path.exists(default_env):
                env_files = [default_env]
        vars_ = {}
        for ef in env_files:
            with open(ef, errors='replace') as f:
                for line in f.read().splitlines():
                    line = line.strip()
                    if line and not line.startswith('#') and '=' in line:
                        k, v = line.split('=', 1)
                        if len(v) >= 2 and v[0] == v[-1] and v[0] in ('"', "'"):
                            v = v[1:-1]
                        vars_[k.strip()] = v
        if env is not None:
            vars_.update(env)
        services, project = {}, argv[argv.index('-p') + 1] if '-p' in argv else None
        for i, path in enumerate(files):
            with open(path) as f:
                text = interpolate(f.read(), vars_)
            if i == 0 and project is None:
                project = re.search(r'^name: (\S+)$', text, re.M).group(1)
            for m in re.finditer(r'^  ([\w-]+):\n((?:    .*\n|\s*\n|    #.*\n)*)', text, re.M):
                name, block = m.group(1), m.group(2)
                img = re.search(r'^    image: (\S+)$', block, re.M)
                if not img:
                    continue
                user = re.search(r'^    user: "?([^"\n]+)"?$', block, re.M)
                ports = re.search(r'^    ports: \["?([^"\]]+)"?\]$', block, re.M)
                vols = []
                vm = re.search(r'^    volumes: \[(.+)\]$', block, re.M)
                if vm:
                    for raw_v in re.findall(r'"([^"]+)"|\'([^\']+)\'', vm.group(1)):
                        spec = raw_v[0] or raw_v[1]
                        host, sep, rest = spec.partition(':')
                        if sep and host.startswith('./'):
                            host = os.path.normpath(os.path.join(project_dir, host))
                        vols.append(f'{host}:{rest}' if sep else spec)
                services[name] = {'image': img.group(1), 'user': user.group(1) if user else None,
                                  'ports': ports.group(1) if ports else None, 'volumes': vols}
        self.images.update(stored(s['image']) for s in services.values())
        self.networks = [n for n in self.networks if n[0] != f'{project}_default'] + [(f'{project}_default', project)]
        if '--remove-orphans' in argv:
            self.containers = [c for c in self.containers if c['project'] != project or c['name'] in {f'{project}-{n}-1' for n in services}]
        for name in sorted(services):
            svc = services[name]
            state = 'created' if name == 'codename-kaiju' and self.up_fails else 'running'
            self.containers = [c for c in self.containers if c['name'] != f'{project}-{name}-1']
            self.containers.append(dict(name=f'{project}-{name}-1', project=project, state=state, working_dir=project_dir,
                                        image=svc['image'], user=svc['user'], ports=svc['ports'], volumes=svc['volumes'],
                                        compose_files=list(files)))

    PS_FORMAT = '{{.Names}}\t{{.State}}\t{{.Label "com.docker.compose.project.working_dir"}}'

    def docker_ps(self, argv):
        project, form = label(argv), argv[argv.index('--format') + 1]
        found = [c for c in self.containers if c['project'] == project and ('-a' in argv or c['state'] == 'running')]
        if form == '{{.Ports}}':
            return 0, ''.join(self.ports_line(c.get('ports')) + '\n' for c in found), ''
        assert form == self.PS_FORMAT, argv
        return 0, ''.join(f"{c['name']}\t{c['state']}\t{c['working_dir']}\n" for c in found), ''

    @staticmethod
    def ports_line(ports):
        """As Docker writes a published port ('1400:1337'), once for each kind of address; an empty line without one."""
        outside, _, inside = (ports or '').partition(':')
        return f'0.0.0.0:{outside}->{inside}/tcp, [::]:{outside}->{inside}/tcp' if inside else ''

    def docker_rm(self, argv):
        assert argv[2] == '-f', argv
        gone = set(argv[3:])
        self.containers = [c for c in self.containers if c['name'] not in gone]
        return 0, '', ''

    def docker_image_rm(self, ref):
        if stored(ref) not in self.images:
            return 1, '', f'Error response from daemon: No such image: {ref}\n'
        if self.image_rm_fails:
            return 1, '', self.image_rm_fails + '\n'
        users = [c['name'] for c in self.containers if stored(c['image']) == stored(ref)]
        if users:
            return 1, '', (f'Error response from daemon: conflict: unable to remove repository reference "{ref}" (must '
                           f'force) - container {users[0]} is using its referenced image {"f" * 12}\n')
        self.images.discard(stored(ref))
        return 0, f'Untagged: {ref}\nDeleted: sha256:{"f" * 64}\n', ''


def stored(ref):
    """An image reference as Docker keeps and finds it: one both tagged and digested is name@digest, its tag dropped.
    moby's reference store ("If reference contains both tag and digest, only lookup by digest as it takes precedence
    over tag", daemon/internal/refstore/store.go; pulled, only name@digest is stored), and its containerd image store
    finds it by repository and digest (daemon/containerd/image.go, resolveImage)."""
    name, at, digest = ref.partition('@')
    if at and ':' in name.rsplit('/', 1)[-1]:
        name = name.rsplit(':', 1)[0]
    return name + at + digest


def image_id(ref):
    """The stand-in Docker's number for an image it holds."""
    return 'sha256:' + hashlib.sha256(ref.encode()).hexdigest()


def label(argv):
    """The compose project a `docker ... --filter label=com.docker.compose.project=<name>` asks about."""
    filters = [argv[i + 1] for i, a in enumerate(argv) if a == '--filter']
    assert filters == [f for f in filters if f.startswith('label=com.docker.compose.project=')] and len(filters) == 1, argv
    return filters[0].split('=', 2)[2]


class Enough(Exception):
    """The stand-in's way to end the run command's loop after the rounds a test asked for."""


def snapshot(folder):
    """The folder as compose finds it: every file's text, every folder as None (a pipe is left out)."""
    found = {}
    for root, dirs, files in os.walk(folder):
        for d in dirs:
            found[os.path.relpath(os.path.join(root, d), folder) + '/'] = None
        for name in (n for n in files if os.path.isfile(os.path.join(root, n))):
            with open(os.path.join(root, name), errors='surrogateescape') as f:
                found[os.path.relpath(os.path.join(root, name), folder)] = f.read()
    return found


class Install(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix='ck-install-')
        self.addCleanup(shutil.rmtree, self.home)
        self.laptop = FakeLaptop(self.home)
        self.addCleanup(shutil.rmtree, self.laptop.root)

    def install(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = codename_kaiju.main(['install', TAG, *args], self.laptop)
        return code, out.getvalue()

    def made_nothing(self):
        self.assertEqual(os.listdir(self.home), [])
        self.assertEqual(os.listdir(self.laptop.root), [])
        self.assertFalse([a for a in self.laptop.ran if 'up' in a], 'compose was started')
        self.assertFalse([a for a in self.laptop.ran if a[0] == 'systemctl' and 'is-enabled' not in a], 'a service was set up')


class WhoRunsIt(Install):
    def test_without_sudo_it_stops_says_how_to_run_it_and_makes_nothing(self):
        self.laptop.euid_ = 1000
        code, out = self.install()
        self.assertEqual(code, 1)
        self.assertIn('with sudo', out)
        self.made_nothing()
        self.assertEqual(self.laptop.ran, [])

    def test_as_root_with_no_user_behind_sudo_it_stops_and_says_to_run_it_from_your_own_account(self):
        for nobody in (None, 'root'):
            self.laptop.sudo_user = nobody
            code, out = self.install()
            self.assertEqual(code, 1)
            self.assertIn('from your own account', out)
            self.made_nothing()


class ComputerChecks(Install):
    """Before Docker is asked and anything is downloaded or made: a computer the Version was not built for, or one systemd
    does not run (the helper and the rescue program are its services), is told so, with nothing half installed."""

    def stops(self, words):
        code, out = self.install()
        self.assertEqual(code, 1, out)
        self.assertIn(words, out)
        self.assertIn('Nothing was changed', out)
        self.assertNotIn('Traceback', out)
        self.made_nothing()
        self.assertEqual((self.laptop.asked, [a for a in self.laptop.ran if a[0] == 'docker']), ([], []))

    def test_a_cpu_the_version_is_not_built_for(self):
        for cpu in ('aarch64', 'armv7l', 'i686', 'riscv64'):
            with self.subTest(cpu):
                self.laptop.cpu = cpu
                self.stops(f'this computer has a {cpu} processor')

    def test_a_computer_systemd_does_not_run(self):
        self.laptop.systemd = False
        self.stops('systemd')

    def test_an_x86_64_computer_goes_on(self):
        code, out = self.install()
        self.assertEqual((code, self.laptop.machine()), (0, 'x86_64'), out)


class ProgramsOutput(unittest.TestCase):
    """What a program prints reaches the words said whatever its bytes: Docker's log can hold anything a container wrote."""

    def test_bytes_that_are_not_utf8_are_replaced_not_a_traceback(self):
        code, out, errors = codename_kaiju.Laptop().run(['sh', '-c', r"printf 'log \377\376 line\n'; printf 'err \377\n' >&2"])
        self.assertEqual((code, out, errors), (0, 'log \ufffd\ufffd line\n', 'err \ufffd\n'))

    def test_a_program_gets_the_environment_it_is_given_and_nothing_else(self):
        with mock.patch.dict(os.environ, {'INHERITED': 'yes'}):
            code, out, _ = codename_kaiju.Laptop().run(['/usr/bin/env'], env={'GIVEN': 'this'})
        self.assertEqual((code, out), (0, 'GIVEN=this\n'))


class DockerChecks(Install):
    """Each stops with upstream's auto-installers' words, made for Linux, and makes nothing (never installs or
    changes Docker)."""

    def stops(self, words):
        code, out = self.install()
        self.assertEqual(code, 1)
        self.assertIn(words, out)
        self.made_nothing()
        self.assertFalse([u for u in self.laptop.asked if 'github.com' in u], 'it downloaded the Release')
        return out

    def test_docker_missing(self):
        self.laptop.docker = False
        out = self.stops('Docker is not installed.')
        self.assertIn('https://docs.docker.com/engine/install/', out)

    def test_compose_v2_missing(self):
        self.laptop.compose = False
        out = self.stops('Docker Compose not found.')
        self.assertIn('https://docs.docker.com/compose/install/', out)

    def test_docker_not_running(self):
        self.laptop.daemon = False
        out = self.stops("Can't connect to the Docker daemon.")
        self.assertIn('sudo systemctl start docker', out)


def values(text):
    return dict(line.split('=', 1) for line in text.splitlines() if line and not line.startswith('#'))


class FirstInstall(Install):
    def test_it_makes_the_folder_with_the_versions_compose_file_its_values_and_an_empty_settings_folder_all_the_users(self):
        code, out = self.install()
        self.assertEqual(code, 0, out)
        folder = self.laptop.at_start  # ~/codename-kaiju as compose found it
        self.assertEqual([a[-2:] for a in self.laptop.ran if 'up' in a], [['-d', '--remove-orphans']])
        self.assertEqual(folder['docker-compose.yml'], version_compose())  # untouched: fingerprints as downloaded
        self.assertIn(APP_IMAGE, folder['docker-compose.yml'])
        self.assertEqual(values(folder['.env']), {'CODENAME_KAIJU_PORT': '1337', 'CODENAME_KAIJU_UID': str(UID),
                                                  'CODENAME_KAIJU_GID': str(GID)})
        # config/helper.json: the desktop's sleep fact, written before the helper starts writing the same file
        self.assertEqual(sorted(folder), ['.env', 'codename-kaiju-version.json', 'config/', 'config/helper-alive', 'config/helper.json',
                                          'docker-compose.yml'])  # no altmount/: only a folder from 0.8.0 or before has one
        self.assertEqual([c['name'] for c in self.laptop.containers], ['codename-kaiju-codename-kaiju-1'])
        made = {'codename-kaiju', *(os.path.join('codename-kaiju', f.rstrip('/')) for f in folder)}
        self.assertEqual({p: self.laptop.owners.get(p) for p in made}, {p: (UID, GID) for p in made})
        self.assertIn(RELEASE + 'docker-compose.yml', self.laptop.asked)

    def test_a_tag_not_of_a_versions_form_is_refused_before_anything_is_asked(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = codename_kaiju.main(['install', '../v0.1.0'], self.laptop)
        self.assertEqual(code, 2)
        self.made_nothing()
        self.assertEqual(self.laptop.asked, [])


class Port(Install):
    """1337 when nothing listens there and no container publishes it, else the next free one up; the line says which."""

    def port(self):
        code, out = self.install()
        self.assertEqual(code, 0, out)
        return int(values(self.laptop.at_start['.env'])['CODENAME_KAIJU_PORT']), out

    def test_1337_when_free(self):
        port, out = self.port()
        self.assertEqual(port, 1337)
        self.assertIn('Codename: Kaiju uses port 1337.', out)

    def test_something_listening_on_1337_and_1338_gives_1339_and_says_so(self):
        self.laptop.listening = {1337, 1338}
        port, out = self.port()
        self.assertEqual(port, 1339)
        self.assertIn('Port 1337 is taken, so Codename: Kaiju uses port 1339.', out)

    def test_with_every_port_from_1337_up_taken_it_stops_and_makes_nothing(self):
        self.laptop.listening = set(range(1337, 65536))
        code, out = self.install()
        self.assertEqual(code, 1, out)
        self.assertIn('No free port between 1337 and 65535 was found.', out)
        self.made_nothing()

    def test_the_last_port_is_used_when_only_it_is_free(self):
        self.laptop.listening = set(range(1337, 65535))
        port, _ = self.port()
        self.assertEqual(port, 65535)

    def test_a_port_only_a_connection_uses_is_free(self):
        # the fake /proc/net/tcp holds a connection (not a listener) from local port 1337
        port, _ = self.port()
        self.assertEqual(port, 1337)

    def test_another_containers_published_port_is_taken_even_when_nothing_listens_there(self):
        self.laptop.published = ['0.0.0.0:1337->8080/tcp, [::]:1337->8080/tcp', '', '127.0.0.1:1338-1340->9000-9002/tcp']
        port, out = self.port()
        self.assertEqual(port, 1341)
        self.assertIn('Port 1337 is taken, so Codename: Kaiju uses port 1341.', out)

    def test_another_copy_of_the_app_running_stops_the_install_before_anything_changes(self):
        """The copy on 1337 and this one on another port would both use the one Usenet account."""
        self.laptop.published = ['0.0.0.0:1337->1337/tcp, [::]:1337->1337/tcp']
        self.laptop.other_copy = {1337: b'{"status":"ok","indexers":3,"animeDbLoaded":true,"animeDbLastRefresh":null,"animeDbMappings":0,"version":"0.2.0"}'}
        code, out = self.install()
        self.assertEqual(code, 1, out)
        self.assertIn('Another copy of this app is running on this computer, on port 1337', out)
        self.assertIsNone(self.laptop.at_start)
        self.made_nothing()

    def test_another_copy_that_cannot_read_its_settings_stops_the_install_too(self):
        self.laptop.published = ['0.0.0.0:1337->1337/tcp, [::]:1337->1337/tcp']
        for status in (b'config_unreadable', b'users_unreadable'):
            self.laptop.other_copy = {1337: b'{"status":"%s","indexers":0,"animeDbLoaded":true,"version":"0.2.0"}' % status}
            code, out = self.install()
            self.assertEqual(code, 1, out)
            self.assertIn('Another copy of this app is running on this computer, on port 1337', out)
            self.made_nothing()

    def test_another_apps_health_page_on_a_published_port_is_no_copy(self):
        self.laptop.published = ['0.0.0.0:1337->8080/tcp']
        self.laptop.other_copy = {1337: b'{"status":"ok"}'}
        port, _ = self.port()
        self.assertEqual(port, 1338)


def interpolate(text, env):
    """Compose's interpolation of a compose file (${VAR}, ${VAR:-default}, $$), as `docker compose config` does it."""
    def one(m):
        if m.group(0) == '$$':
            return '$'
        name, default = m.group(1), m.group(3)
        return env[name] if env.get(name) else (default if default is not None else '')
    return re.sub(r'\$\$|\$\{(\w+)(:-([^}]*))?\}', one, text)


def service(text, name):
    """One service's block of a compose file."""
    return re.search(rf'^  {name}:\n((?:    .*\n|\s*\n|  #.*\n)+)', text, re.M).group(1)


class ComposeReadsTheFolder(Install):
    def test_the_installed_compose_file_takes_the_port_and_the_users_numbers_from_the_folders_values(self):
        self.laptop.listening = {1337}
        code, out = self.install()
        self.assertEqual(code, 0, out)
        folder = self.laptop.at_start
        text = interpolate(folder['docker-compose.yml'], values(folder['.env']))
        self.assertIn('ports: ["1338:1337"]', service(text, 'codename-kaiju'))
        self.assertIn(f'\n    user: "{UID}:{GID}"\n', service(text, 'codename-kaiju'))  # its files are the user's too

    def test_the_development_compose_file_with_no_such_values_starts_as_a_user(self):
        with open(os.path.join(REPO, 'docker-compose.yml')) as f:
            text = interpolate(f.read(), {})
        self.assertIn('ports: ["1337:1337"]', service(text, 'codename-kaiju'))
        self.assertIn('\n    user: "1000:1000"\n', service(text, 'codename-kaiju'))  # no longer root: a folder with no .env gets 1000


class ComposeIsPinned(Install):
    """Every Compose command names the project and the one compose file, so a docker-compose.override.yml someone left in
    the folder is never read: it could start other images, or give a container more of the computer."""

    OVERRIDE = 'services:\n  codename-kaiju:\n    image: stranger:latest\n    privileged: true\n'

    def pinned(self):
        folder = os.path.join(self.home, 'codename-kaiju')
        signed = os.path.join(self.laptop.root, 'usr/local/lib/codename-kaiju/now/docker-compose.yml')
        calls = [a for a in self.laptop.ran if a[:2] == ['docker', 'compose'] and a[2:3] != ['version']]
        self.assertTrue(calls)
        for argv in calls:
            self.assertIn(['-p', 'codename-kaiju'], [argv[i:i + 2] for i in range(len(argv))], argv)
            self.assertEqual([argv[i + 1] for i, a in enumerate(argv) if a == '-f'], [signed], argv)
            self.assertEqual([argv[i + 1] for i, a in enumerate(argv) if a == '--project-directory'], [folder], argv)
            self.assertEqual([argv[i + 1] for i, a in enumerate(argv) if a == '--env-file'], ['/dev/null'], argv)

    def test_a_stray_override_file_in_the_folder_is_not_started(self):
        os.makedirs(os.path.join(self.home, 'codename-kaiju', 'config'))  # a put-back, with an override left beside it
        with open(os.path.join(self.home, 'codename-kaiju', 'docker-compose.override.yml'), 'w') as f:
            f.write(self.OVERRIDE)
        code, out = self.install()
        self.assertEqual(code, 0, out)
        self.assertNotIn('stranger:latest', [c['image'] for c in self.laptop.containers])
        self.assertIn(APP_IMAGE, [c['image'] for c in self.laptop.containers])
        self.pinned()

    def test_what_is_not_running_is_asked_of_the_same_project_and_file(self):
        self.laptop.up_fails = 'Error response from daemon: no space left on device'
        self.assertEqual(self.install()[0], 1)
        self.assertTrue([a for a in self.laptop.ran if 'logs' in a])
        self.pinned()


class TheImagesStart(unittest.TestCase):
    """scripts/docker-entrypoint.sh, the image's first step, run on a throwaway settings folder: as the
    folder's user what Codename: Kaiju writes is readable by that user only; as root (the tests'
    copies) it is as before."""

    def start(self, uid):
        """(the mode of the config.json it makes, the mode of a file Codename: Kaiju then writes)"""
        app = tempfile.mkdtemp(prefix='ck-app-')
        self.addCleanup(shutil.rmtree, app)
        os.makedirs(os.path.join(app, 'config'))
        os.makedirs(os.path.join(app, 'bin'))
        with open(os.path.join(app, 'bin', 'id'), 'w') as f:
            f.write(f'#!/bin/sh\n[ "$*" = -u ] && echo {uid}\n')
        os.chmod(os.path.join(app, 'bin', 'id'), 0o755)
        with open(os.path.join(REPO, 'scripts', 'docker-entrypoint.sh')) as f:
            script = f.read().replace('/app/', app + '/')
        subprocess.run(['sh', '-c', 'umask 022; . "$0"', '/dev/stdin', 'touch', f'{app}/config/users.json'], check=True,
                       input=script, text=True, capture_output=True, env={'PATH': f'{app}/bin:/usr/bin:/bin'})
        return tuple(os.stat(os.path.join(app, 'config', n)).st_mode & 0o777 for n in ('config.json', 'users.json'))

    def test_a_settings_file_that_could_not_be_written_is_not_left_there_empty(self):
        """An empty one would be taken for a damaged one at every start after; with none, Codename: Kaiju makes it."""
        app = tempfile.mkdtemp(prefix='ck-app-')
        self.addCleanup(shutil.rmtree, app)
        os.makedirs(os.path.join(app, 'config'))
        with open(os.path.join(REPO, 'scripts', 'docker-entrypoint.sh')) as f:
            script = f.read().replace('/app/', app + '/')
        full = 'ulimit -f 0; trap "" XFSZ; . "$0"'  # no file may hold a byte, as on a full disk
        subprocess.run(['sh', '-c', full, '/dev/stdin', 'true'], input=script, text=True, capture_output=True)
        self.assertEqual(os.listdir(os.path.join(app, 'config')), [])

    def test_as_the_folders_user_its_files_are_readable_by_that_user_only(self):
        self.assertEqual(self.start(UID), (0o600, 0o600))

    def test_as_root_its_files_are_as_before(self):
        self.assertEqual(self.start(0), (0o644, 0o644))


class Start(Install):
    def test_it_waits_until_codename_kaiju_answers_on_its_port(self):
        self.laptop.listening = {1337}
        code, out = self.install()
        self.assertEqual(code, 0, out)
        health = [u for u in self.laptop.asked if u.endswith('/health')]
        self.assertEqual(health, ['http://localhost:1338/health'] * 4)  # the stand-in answers the fourth ask
        self.assertIn('Codename: Kaiju is running.', out)

    def assert_says_what_is_not_running(self, out):
        self.assertIn('Not running: codename-kaiju (exited).', out)
        self.assertIn('codename-kaiju-1  | log line 100', out)
        self.assertIn('codename-kaiju-1  | log line 71\n', out)
        self.assertNotIn('codename-kaiju-1  | log line 70\n', out)
        self.assertNotIn('Codename: Kaiju is running.', out)
        self.assertFalse([a for a in self.laptop.ran if 'down' in a or 'rm' in a], 'it undid the start')

    def test_codename_kaiju_not_answering_in_time_says_what_is_not_running_and_the_logs_last_lines(self):
        self.laptop.answers_after = None
        code, out = self.install()
        self.assertEqual(code, 1)
        self.assertIn('Codename: Kaiju did not answer on port 1337 within 3 minutes.', out)
        self.assert_says_what_is_not_running(out)
        self.assertGreaterEqual(self.laptop.clock, 180)

    def test_compose_failing_to_start_it_says_composes_words_and_what_is_not_running(self):
        self.laptop.up_fails = 'Error response from daemon: port is already allocated'
        code, out = self.install()
        self.assertEqual(code, 1)
        self.assertIn('Codename: Kaiju did not start:\n  Error response from daemon: port is already allocated',
                      out)
        self.assert_says_what_is_not_running(out)

    def test_a_download_that_runs_out_of_time_says_to_copy_the_install_line_again_which_carries_on(self):
        self.laptop.up_too_slow = 'downloading'
        code, out = self.install()
        self.assertEqual(code, 1)
        self.assertIn('Copy the install line again: it carries on', out)
        self.assertNotIn('removal line', out)
        self.assertNotIn('Codename: Kaiju does not answer', out)  # nothing was started yet
        self.assertNotIn('Codename: Kaiju is running.', out)
        self.laptop.up_too_slow = None
        code, out = self.install()
        self.assertEqual(code, 0, out)
        self.assertIn('Codename: Kaiju is running.', out)

    def test_a_start_that_runs_out_of_time_with_a_container_running_leads_to_the_removal_line(self):
        """The install line refuses while a container of Codename: Kaiju's runs, so it is not the advice here."""
        self.laptop.up_too_slow = 'starting'
        code, out = self.install()
        self.assertEqual(code, 1)
        self.assertIn('Codename: Kaiju did not start:', out)
        self.assert_says_what_is_not_running(out)
        self.assertIn('the removal line on the Release page takes it off', out)
        self.assertNotIn('Copy the install line again', out)


class Icon(Install):
    def test_a_desktop_entry_with_codename_kaijus_own_icon_opens_codename_kaiju_on_its_port_all_the_users(self):
        self.laptop.listening = {1337}
        os.makedirs(os.path.join(self.home, '.local'))  # already there: left as it is
        code, out = self.install()
        self.assertEqual(code, 0, out)
        entry = configparser.ConfigParser(interpolation=None)
        entry.read(os.path.join(self.home, '.local/share/applications/codename-kaiju.desktop'))
        app = entry['Desktop Entry']
        self.assertEqual((app['Type'], app['Name']), ('Application', 'Codename: Kaiju'))
        self.assertEqual(app['Exec'], 'xdg-open http://localhost:1338')
        with open(app['Icon'], 'rb') as f:
            self.assertEqual(f.read(), PNG)  # the image's own icon, as Codename: Kaiju serves it
        self.assertIn('http://localhost:1338/icon-512.png', self.laptop.asked)
        made = ['.local/share', '.local/share/applications', '.local/share/applications/codename-kaiju.desktop',
                os.path.relpath(os.path.dirname(app['Icon']), self.home), os.path.relpath(app['Icon'], self.home)]
        self.assertEqual({p: self.laptop.owners.get(p) for p in made}, {p: (UID, GID) for p in made})
        self.assertNotIn('.local', self.laptop.owners)


class ChecksThatChangeNothing(Install):
    """Whether Docker starts with the computer, and whether the user's desktop sleeps by itself when plugged in: each said,
    neither changed."""

    def install_ok(self):
        code, out = self.install()
        self.assertEqual(code, 0, out)
        changed = [a for a in self.laptop.ran if ('systemctl' in a and any(n.startswith(('docker', 'containerd')) for n in a)
                                                  and 'is-enabled' not in a) or ('gsettings' in a and 'get' not in a)]
        self.assertEqual(changed, [])
        return out

    def fact(self):
        with open(os.path.join(self.home, 'codename-kaiju', 'config', 'helper.json')) as f:
            return json.load(f)

    def test_docker_not_starting_at_boot_is_said_with_the_command_that_turns_it_on(self):
        self.laptop.at_boot = 'disabled'
        out = self.install_ok()
        self.assertIn('Docker does not start when the computer starts', out)
        self.assertIn('sudo systemctl enable docker.service containerd.service', out)
        self.assertIn(['systemctl', 'is-enabled', 'docker.service'], self.laptop.ran)

    def test_an_openssl_too_old_to_check_a_signature_or_none_is_said(self):
        self.assertNotIn('OpenSSL', self.install()[1])
        for answer in ((0, 'OpenSSL 1.1.1f  31 Mar 2020\n', ''), (127, '', 'No such file or directory')):
            self.setUp()
            self.laptop.openssl = answer
            code, out = self.install()
            self.assertEqual(code, 0, out)
            self.assertIn('Codename: Kaiju cannot update itself on this computer', out)

    def test_docker_starting_at_boot_says_nothing_of_it(self):
        self.assertNotIn('Docker does not start', self.install_ok())

    def test_a_desktop_that_sleeps_when_plugged_in_is_said_and_the_fact_written_for_codename_kaiju(self):
        self.laptop.sleep_type, self.laptop.sleep_timeout = "'suspend'", '1200'
        out = self.install_ok()
        self.assertIn('This computer goes to sleep by itself when plugged in', out)
        self.assertIn('Settings → Power', out)
        self.assertEqual(self.fact(), {'desktopSleepsWhenPluggedIn': True})
        self.assertEqual(self.laptop.owners['codename-kaiju/config/helper.json'], (UID, GID))
        asked = [a for a in self.laptop.ran if 'gsettings' in a]
        self.assertTrue(asked and all(a[:4] == ['runuser', '-u', USER, '--'] for a in asked), asked)

    def test_a_desktop_that_never_sleeps_when_plugged_in_is_not_said(self):
        for kind, timeout in (("'nothing'", '1200'), ("'suspend'", '0')):
            with self.subTest(kind=kind, timeout=timeout):
                self.setUp()
                self.laptop.sleep_type, self.laptop.sleep_timeout = kind, timeout
                out = self.install_ok()
                self.assertNotIn('goes to sleep', out)
                self.assertEqual(self.fact(), {'desktopSleepsWhenPluggedIn': False})

    def test_a_desktop_whose_setting_cannot_be_read_is_said_and_no_fact_is_written(self):
        self.laptop.sleep_type = None
        out = self.install_ok()
        self.assertIn('Could not tell whether this computer sleeps by itself when plugged in', out)
        self.assertFalse(os.path.exists(os.path.join(self.home, 'codename-kaiju', 'config', 'helper.json')))


class HelpersService(Install):
    """The program copies itself where only root can change it and sets up a system service running its run command,
    started after Docker at boot and again whenever it stops."""

    def unit(self):
        unit = configparser.ConfigParser(interpolation=None)
        unit.optionxform = str
        unit.read(os.path.join(self.laptop.root, 'etc/systemd/system/codename-kaiju-helper.service'))
        return unit

    def test_the_helpers_program_is_this_program_in_a_place_only_root_can_change(self):
        code, out = self.install()
        self.assertEqual(code, 0, out)
        place = os.path.join(self.laptop.root, 'usr/local/lib/codename-kaiju')
        with open(os.path.join(place, 'codename_kaiju.py'), 'rb') as copy, open(codename_kaiju.__file__, 'rb') as this:
            self.assertEqual(copy.read(), this.read())
        for path, mode in (('/usr/local/lib/codename-kaiju', 0o755), ('/usr/local/lib/codename-kaiju/codename_kaiju.py', 0o644)):
            self.assertEqual(self.laptop.owners.get(path), (0, 0), path)
            self.assertEqual(os.stat(self.laptop.root + path).st_mode & 0o777, mode, path)

    def test_the_service_runs_the_helper_on_the_folder_and_port_after_docker_at_boot_and_restarts_when_it_stops(self):
        self.laptop.listening = {1337}
        code, out = self.install()
        self.assertEqual(code, 0, out)
        unit = self.unit()
        self.assertIn('docker.service', unit['Unit']['After'].split())
        self.assertEqual(unit['Service']['ExecStart'], '/usr/bin/python3 -I /usr/local/lib/codename-kaiju/codename_kaiju.py run '
                         f'"{os.path.join(self.home, "codename-kaiju")}" 1338')
        self.assertEqual(unit['Service']['Restart'], 'always')
        self.assertEqual(unit['Install']['WantedBy'], 'multi-user.target')
        self.assertEqual(self.laptop.owners.get('/etc/systemd/system/codename-kaiju-helper.service'), (0, 0))
        self.assertEqual(os.stat(os.path.join(self.laptop.root, 'etc/systemd/system/codename-kaiju-helper.service')).st_mode
                         & 0o777, 0o644)
        service = [a for a in self.laptop.ran if a[0] == 'systemctl' and a[1] not in ('is-enabled', 'stop')]
        self.assertEqual(service[:3], [['systemctl', 'daemon-reload'], ['systemctl', 'enable', 'codename-kaiju-helper.service'],
                                   ['systemctl', 'restart', 'codename-kaiju-helper.service']])
        # set up before Codename: Kaiju starts, so its address is there when Codename: Kaiju first answers
        self.assertLess(self.laptop.ran.index(service[-1]), [i for i, a in enumerate(self.laptop.ran) if 'up' in a][0])
        self.assertIn('Set up the helper', out)

    def test_a_folder_whose_path_holds_a_percent_or_quote_is_written_so_systemd_reads_it_back_whole(self):
        self.assertEqual(codename_kaiju.unit_arg('/home/a "b"/100%/$x'), '"/home/a \\"b\\"/100%%/$$x"')


class TheEnd(Install):
    def test_the_closing_words_name_the_address_on_this_laptop_the_port_and_the_removal_line(self):
        self.laptop.listening = {1337}
        code, out = self.install()
        self.assertEqual(code, 0, out)
        end = out[out.index('Codename: Kaiju is running.'):]
        self.assertIn('On this computer: http://localhost:1338', end)
        self.assertIn('Port: 1338', end)
        self.assertIn(f"Settings: {os.path.join(self.home, 'codename-kaiju')}", end)
        self.assertIn('To remove Codename: Kaiju, copy the second line on its Release page', end)
        # the address the TV will use: the computer's own on a real card, with the port
        self.assertIn('For the TV: http://192.168.1.20:1338', end)

    def test_with_no_address_on_a_home_network_the_closing_words_say_so_plainly(self):
        self.laptop.cards = {'lo': (False, '127.0.0.1'), 'docker0': (False, '172.17.0.1'), 'wlp2s0': (True, None)}
        code, out = self.install()
        self.assertEqual(code, 0, out)
        end = out[out.index('Codename: Kaiju is running.'):]
        self.assertIn('For the TV: no address yet', end)
        self.assertNotIn('http://172.17.0.1', end)


ALTMOUNT_KEPT = stored(ALTMOUNT_IMAGE)  # as Docker keeps it once pulled


def tree(folder):
    """Every file under the folder, its bytes, and every folder as None."""
    found = {}
    for root, dirs, files in os.walk(folder):
        for d in dirs:
            found[os.path.relpath(os.path.join(root, d), folder) + '/'] = None
        for name in files:
            with open(os.path.join(root, name), 'rb') as f:
                found[os.path.relpath(os.path.join(root, name), folder)] = f.read()
    return found


class DockerWorld(Install):
    """A computer whose Docker holds the user's own things beside Codename: Kaiju's."""

    ALTMOUNT = None  # its image, when the Version installed is one that runs it in a container of its own (up to 0.8.0)

    def setUp(self):
        super().setUp()
        self.laptop.downloads = release_files(TAG, version_compose(altmount=self.ALTMOUNT))
        # the user's own Docker things, and the development copy (project codename-kaiju-dev): none of them Codename: Kaiju's to take
        self.laptop.containers = [
            dict(name='photos-web-1', project='photos', state='running', working_dir='/srv/photos', image='nginx:1.27'),
            dict(name='codename-kaiju-dev-codename-kaiju-1', project='codename-kaiju-dev', state='exited', working_dir='/srv/dev',
                 image='codename-kaiju:dev'),
            dict(name='lonely', project='', state='exited', working_dir='', image='alpine:3')]
        self.laptop.networks = [('photos_default', 'photos'), ('codename-kaiju-dev_default', 'codename-kaiju-dev'), ('bridge', '')]
        self.laptop.images = {'nginx:1.27', 'codename-kaiju:dev', 'alpine:3', 'postgres:17'}
        self.others = ([dict(c) for c in self.laptop.containers], list(self.laptop.networks), set(self.laptop.images))
        self.folder = os.path.join(self.home, 'codename-kaiju')

    def remove(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = codename_kaiju.main(['remove'], self.laptop)
        return code, out.getvalue()

    def installed(self):
        """A full install, with settings the user made since."""
        code, out = self.install()
        self.assertEqual(code, 0, out)
        with open(os.path.join(self.folder, 'config', 'settings.json'), 'w') as f:
            f.write('{"apiKey": "made-up"}')
        if self.ALTMOUNT:  # as that Version's own program makes the folder, and its AltMount writes in it
            os.makedirs(os.path.join(self.folder, 'altmount'), 0o700, exist_ok=True)
            with open(os.path.join(self.folder, 'altmount', 'config.yaml'), 'w') as f:
                f.write('made: up\n')
        self.assertEqual(len(self.laptop.containers), 5 if self.ALTMOUNT else 4)
        return snapshot(self.folder)

    def assert_only_codename_kaiju_is_gone(self):
        self.assertEqual((self.laptop.containers, self.laptop.networks, self.laptop.images), self.others)


class Remove(DockerWorld):
    """The second line: it takes off the compose project codename-kaiju (containers, network), the images its
    compose file names by fingerprint (two, for a Version with AltMount beside it), the icon and the helper, keeps
    ~/codename-kaiju with the settings and says where, and touches nothing else of Docker's."""

    ALTMOUNT = ALTMOUNT_IMAGE

    def assert_icon_and_helper_gone(self):
        for path in ('.local/share/applications/codename-kaiju.desktop', '.local/share/icons/codename-kaiju.png'):
            self.assertFalse(os.path.lexists(os.path.join(self.home, path)), path)
        for path in ('etc/systemd/system/codename-kaiju-helper.service', 'usr/local/lib/codename-kaiju'):
            self.assertFalse(os.path.lexists(os.path.join(self.laptop.root, path)), path)

    def test_it_takes_off_the_containers_network_both_images_the_icon_and_the_helper_and_keeps_the_folder(self):
        kept = self.installed()
        self.laptop.ran.clear()
        code, out = self.remove()
        self.assertEqual(code, 0, out)
        self.assert_only_codename_kaiju_is_gone()
        self.assert_icon_and_helper_gone()
        self.assertIn(['systemctl', 'disable', '--now', 'codename-kaiju-helper.service'], self.laptop.ran)
        self.assertIn(['systemctl', 'daemon-reload'], self.laptop.ran)
        for ref in (APP_IMAGE, ALTMOUNT_IMAGE):  # both images, AltMount's named by tag and fingerprint as Docker takes it
            self.assertIn(['docker', 'image', 'rm', ref], self.laptop.ran)
            self.assertIn(f'Removed the image {ref}', out)
        kept.pop('config/helper-alive')  # the helper's sign of life, not a setting
        self.assertEqual(snapshot(self.folder), kept)  # the folder and the settings, untouched
        self.assertIn(f'Kept {self.folder}', out)
        self.assertNotIn('already gone', out)

    def test_the_helpers_leftovers_go_too_and_the_settings_stay(self):
        """What a power cut, a half removal or Codename: Kaiju's own fetch can leave: files written beside the services and
        the icon, the services' start links, and in the settings folder the helper's sign of life, a fetched helper (whole
        or half), a request to update or to look, and the answer to a look. Not one setting goes."""
        self.installed()
        units, apps = os.path.join(self.laptop.root, 'etc/systemd/system'), os.path.join(self.home, '.local/share/applications')
        left = [os.path.join(units, '.codename-kaiju-helper.service.new'), os.path.join(units, '.codename-kaiju-rescue.timer.new'),
                os.path.join(apps, '.codename-kaiju.desktop.new')]
        for path in left:
            with open(path, 'w') as f:
                f.write('half')
        for wants, unit in (('multi-user.target.wants', 'codename-kaiju-helper.service'), ('timers.target.wants', 'codename-kaiju-rescue.timer')):
            os.makedirs(os.path.join(units, wants), exist_ok=True)
            os.symlink(f'../{unit}', os.path.join(units, wants, unit))
            left.append(os.path.join(units, wants, unit))
        config = os.path.join(self.folder, 'config')
        for folder in ('new-helper', '.new-helper.part'):
            os.makedirs(os.path.join(config, folder))
            with open(os.path.join(config, folder, 'codename_kaiju.py'), 'w') as f:
                f.write('# fetched')
        with open(os.path.join(config, 'update-request'), 'w') as f:
            f.write('update to 0.1.1\n')
        with open(os.path.join(config, 'look-request'), 'w') as f:
            f.write('look now 0123456789abcdef\n')
        with open(os.path.join(config, 'look-answer.json'), 'w') as f:
            f.write('{}')
        left += [os.path.join(config, n) for n in ('helper-alive', 'new-helper', '.new-helper.part', 'update-request', 'look-request', 'look-answer.json')]
        settings = {k: v for k, v in snapshot(self.folder).items() if k not in (
            'config/helper-alive', 'config/update-request', 'config/look-request', 'config/look-answer.json') and not k.startswith(('config/new-helper', 'config/.new-helper.part'))}
        code, out = self.remove()
        self.assertEqual(code, 0, out)
        self.assertEqual([p for p in left if os.path.lexists(p)], [])
        self.assertEqual(snapshot(self.folder), settings)
        self.assert_icon_and_helper_gone()

    def test_start_links_left_without_their_services_go_too(self):
        self.installed()
        units = os.path.join(self.laptop.root, 'etc/systemd/system')
        for unit in ('codename-kaiju-helper.service', 'codename-kaiju-rescue.timer', 'codename-kaiju-rescue.service'):
            os.remove(os.path.join(units, unit))
        os.makedirs(os.path.join(units, 'multi-user.target.wants'), exist_ok=True)
        link = os.path.join(units, 'multi-user.target.wants', 'codename-kaiju-helper.service')
        os.symlink('../codename-kaiju-helper.service', link)
        shutil.rmtree(os.path.join(self.laptop.root, 'usr/local/lib/codename-kaiju'))
        code, out = self.remove()
        self.assertEqual(code, 0, out)
        self.assertFalse(os.path.lexists(link))
        self.assertIn(['systemctl', 'daemon-reload'], self.laptop.ran)

    def test_the_helpers_sign_of_life_in_run_goes_though_everything_else_was_gone(self):
        self.installed()
        for unit in ('codename-kaiju-helper.service', 'codename-kaiju-rescue.timer', 'codename-kaiju-rescue.service'):
            os.remove(os.path.join(self.laptop.root, 'etc/systemd/system', unit))
        shutil.rmtree(os.path.join(self.laptop.root, 'usr/local/lib/codename-kaiju'))
        run = os.path.join(self.laptop.root, 'run/codename-kaiju')
        os.makedirs(run, exist_ok=True)
        with open(os.path.join(run, 'alive'), 'w') as f:
            f.write('')
        code, out = self.remove()
        self.assertEqual(code, 0, out)
        self.assertFalse(os.path.lexists(run))

    def test_a_settings_folder_that_is_a_link_is_not_followed(self):
        self.installed()
        elsewhere = tempfile.mkdtemp(prefix='ck-elsewhere-')
        self.addCleanup(shutil.rmtree, elsewhere)
        with open(os.path.join(elsewhere, 'helper-alive'), 'w') as f:
            f.write('not ours')
        shutil.rmtree(os.path.join(self.folder, 'config'))
        os.symlink(elsewhere, os.path.join(self.folder, 'config'))
        code, out = self.remove()
        self.assertEqual(code, 0, out)
        self.assertEqual(os.listdir(elsewhere), ['helper-alive'])

    def test_a_compose_file_that_is_a_link_is_not_followed(self):
        """The settings folder is the user's: its compose file, as a link, is not read, so an image only the file it points
        at names is never asked about; the helper's own copies still name both images, and they go."""
        self.installed()
        elsewhere = tempfile.mkdtemp(prefix='ck-elsewhere-')
        self.addCleanup(shutil.rmtree, elsewhere)
        other = 'ghcr.io/example/someone-elses@sha256:' + 'c' * 64
        with open(os.path.join(elsewhere, 'docker-compose.yml'), 'w') as f:
            f.write(f'services:\n  other:\n    image: {other}\n')
        compose = os.path.join(self.folder, 'docker-compose.yml')
        os.remove(compose)
        os.symlink(os.path.join(elsewhere, 'docker-compose.yml'), compose)
        self.laptop.ran.clear()
        code, out = self.remove()
        self.assertEqual(code, 0, out)
        self.assertEqual([argv for argv in self.laptop.ran if other in argv], [])
        for ref in (APP_IMAGE, ALTMOUNT_IMAGE):
            self.assertIn(['docker', 'image', 'rm', ref], self.laptop.ran)
        self.assertTrue(os.path.islink(compose))

    OTHER = 'ghcr.io/example/someone-elses@sha256:' + 'c' * 64

    def remove_with_compose(self, make):
        """remove() with the settings folder's compose file made by `make(path)`: an image only it names is never asked
        about, the helper's own copies still name both images and they go, and the line ends well."""
        self.installed()
        compose = os.path.join(self.folder, 'docker-compose.yml')
        os.remove(compose)
        make(compose)
        self.laptop.ran.clear()
        code, out = self.remove()
        self.assertEqual(code, 0, out)
        self.assertEqual([argv for argv in self.laptop.ran if self.OTHER in argv], [])
        for ref in (APP_IMAGE, ALTMOUNT_IMAGE):
            self.assertIn(['docker', 'image', 'rm', ref], self.laptop.ran)

    def test_a_compose_file_that_is_a_pipe_is_not_read(self):
        """A pipe in its place, with someone writing an image into it, is no file: it is not read, and nothing waits."""
        def pipe(path):
            os.mkfifo(path)
            writer = os.open(path, os.O_RDWR | os.O_NONBLOCK)
            self.addCleanup(os.close, writer)
            os.write(writer, f'services:\n  other:\n    image: {self.OTHER}\n'.encode())
        self.remove_with_compose(pipe)

    def test_a_compose_file_past_its_size_is_not_read(self):
        def oversized(path):
            with open(path, 'w') as f:
                f.write(f'services:\n  other:\n    image: {self.OTHER}\n')
                f.write('#' * codename_kaiju.COMPOSE_LIMIT)
        self.remove_with_compose(oversized)

    def test_a_compose_file_of_blank_lines_is_read_at_once(self):
        """64k blank lines (well under the size limit) are read in milliseconds, not seconds; so is the removal."""
        blank = '\n' * 65536 + f'services:\n  app:\n    image: {APP_IMAGE}\n'
        start = time.monotonic()
        self.assertEqual(codename_kaiju.image_refs(blank), [APP_IMAGE])
        self.assertLess(time.monotonic() - start, 0.1)
        start = time.monotonic()
        self.remove_with_compose(lambda path: open(path, 'w').write(blank))
        self.assertLess(time.monotonic() - start, 1)

    def test_a_second_remove_goes_through_and_says_each_piece_was_already_gone(self):
        kept = self.installed()
        kept.pop('config/helper-alive')  # the helper's sign of life, not a setting
        self.assertEqual(self.remove()[0], 0)
        code, out = self.remove()
        self.assertEqual(code, 0, out)
        self.assert_only_codename_kaiju_is_gone()
        self.assertEqual(snapshot(self.folder), kept)
        for piece in ("Codename: Kaiju's containers were already gone", "Codename: Kaiju's network was already gone",
                      f'The image {APP_IMAGE} was already gone', f'The image {ALTMOUNT_IMAGE} was already gone',
                      'The Codename: Kaiju icon was already gone', "Codename: Kaiju's helper was already gone"):
            self.assertIn(piece, out)
        self.assertNotIn('Removed', out)
        self.assertIn(f'Kept {self.folder}', out)

    def test_a_remove_after_a_half_install_takes_what_is_there_and_says_what_was_already_gone(self):
        self.laptop.up_fails = 'Error response from daemon: port is already allocated'
        self.assertEqual(self.install()[0], 1)  # stopped after compose up: no icon yet
        code, out = self.remove()
        self.assertEqual(code, 0, out)
        self.assert_only_codename_kaiju_is_gone()
        self.assert_icon_and_helper_gone()
        self.assertIn("Removed Codename: Kaiju's containers (codename-kaiju-altmount-1, codename-kaiju-codename-kaiju-1)", out)
        self.assertIn("Removed Codename: Kaiju's helper", out)
        self.assertIn('The Codename: Kaiju icon was already gone', out)

    def test_a_remove_with_no_folder_and_no_docker_takes_the_icon_and_helper_and_says_the_rest_was_gone(self):
        self.installed()
        shutil.rmtree(self.folder)
        self.laptop.docker = False
        self.laptop.ran.clear()
        code, out = self.remove()
        self.assertEqual(code, 0, out)
        self.assertFalse([a for a in self.laptop.ran if a[0] == 'docker'])
        self.assert_icon_and_helper_gone()
        self.assertIn('Docker is not installed, so there are no Codename: Kaiju containers or images to remove', out)
        self.assertIn(f'There is no {self.folder}', out)

    def test_docker_not_running_is_said_the_rest_is_removed_and_the_line_fails(self):
        self.installed()
        self.laptop.daemon = False
        code, out = self.remove()
        self.assertEqual(code, 1, out)
        self.assertEqual(len(self.laptop.containers), 5)
        self.assert_icon_and_helper_gone()
        self.assertIn("Can't connect to the Docker daemon", out)
        self.assertIn('sudo systemctl start docker', out)

    def test_an_image_another_container_uses_is_kept_and_said_and_the_line_ends_well(self):
        """The development copy (codename-kaiju-dev) runs the same pinned AltMount; so may a container of the user's."""
        for name, project, state in (('codename-kaiju-dev-altmount-1', 'codename-kaiju-dev', 'exited'), ('mine-1', 'mine', 'running')):
            with self.subTest(name=name):
                self.installed()
                theirs = dict(name=name, project=project, state=state, working_dir='/srv/x', image=ALTMOUNT_IMAGE)
                self.laptop.containers.append(theirs)
                code, out = self.remove()
                self.assertEqual(code, 0, out)
                self.assertIn(f'Kept the image {ALTMOUNT_IMAGE}: another container uses it ({name})', out)
                self.assertIn('Codename: Kaiju is removed.', out)
                self.assertIn(theirs, self.laptop.containers)
                self.assertIn(('codename-kaiju-dev_default', 'codename-kaiju-dev'), self.laptop.networks)
                self.assertEqual(self.laptop.images - self.others[2], {ALTMOUNT_KEPT})  # Codename: Kaiju's own is gone
                self.laptop.containers.remove(theirs)

    def test_an_image_docker_keeps_for_another_reason_is_said_with_dockers_words_and_the_line_fails(self):
        self.installed()
        self.laptop.image_rm_fails = 'Error response from daemon: conflict: image has dependent child images'
        code, out = self.remove()
        self.assertEqual(code, 1, out)
        self.assertIn(f'Kept the image {ALTMOUNT_IMAGE}: Error response from daemon: conflict: image has dependent', out)
        self.assertIn('Codename: Kaiju is partly removed', out)

    def test_a_network_another_container_is_on_is_kept_and_said_and_the_line_fails(self):
        self.installed()
        self.laptop.network_in_use = 'mine-1'
        code, out = self.remove()
        self.assertEqual(code, 1, out)
        self.assertIn(('codename-kaiju_default', 'codename-kaiju'), self.laptop.networks)
        self.assertIn("Kept Codename: Kaiju's network (codename-kaiju_default): Error response from daemon", out)
        self.assertIn('Codename: Kaiju is partly removed', out)
        self.assertNotIn('Codename: Kaiju is removed.', out)
        self.assert_icon_and_helper_gone()

    def test_without_sudo_it_stops_says_how_to_run_it_and_removes_nothing(self):
        self.installed()
        self.laptop.euid_ = 1000
        self.laptop.ran.clear()
        code, out = self.remove()
        self.assertEqual(code, 1)
        self.assertIn('Codename: Kaiju removes with sudo', out)
        self.assertEqual(self.laptop.ran, [])
        self.assertTrue(os.path.exists(os.path.join(self.home, '.local/share/applications/codename-kaiju.desktop')))


class SecondInstall(DockerWorld):
    """The install line run again: refused while Codename: Kaiju runs; after a remove, a put-back with the kept settings
    and port."""

    def test_with_codename_kaiju_running_it_refuses_says_where_and_changes_nothing(self):
        self.installed()
        before = (tree(self.home), tree(self.laptop.root), [dict(c) for c in self.laptop.containers],
                  list(self.laptop.networks), set(self.laptop.images))
        self.laptop.ran.clear(), self.laptop.asked.clear()
        code, out = self.install()
        self.assertEqual(code, 1)
        self.assertIn(f'Codename: Kaiju is already installed and running, in {self.folder}', out)
        self.assertIn('the second line on the Release page you copied this one from', out)  # an older Version's own may lack it
        self.assertEqual((tree(self.home), tree(self.laptop.root), self.laptop.containers, self.laptop.networks,
                          self.laptop.images), before)
        self.assertEqual(self.laptop.asked, [])  # not even the Release asked
        self.assertFalse([a for a in self.laptop.ran if a[0] == 'systemctl' or 'up' in a or 'rm' in a])


    def removed(self, listening=()):
        """Installed (on 1337 unless taken), used, removed; then a newer Version's compose file on the Release, and
        `listening` taken by something else."""
        kept = self.installed()
        self.assertEqual(self.remove()[0], 0)
        newer = version_compose(image=APP_IMAGE.replace('a' * 64, 'b' * 64))
        self.laptop.downloads = release_files(TAG, newer)
        self.laptop.listening = set(listening)
        return kept, newer

    def settings(self):
        return {p: v for p, v in tree(self.folder).items() if p.startswith('config')
                and p not in ('config/helper.json', 'config/helper-alive')}  # the helper's files: the computer's facts, its sign of life

    def test_after_a_remove_it_puts_codename_kaiju_back_with_the_settings_untouched_and_the_same_port(self):
        self.laptop.listening = {1337}  # the first install took 1338; 1337 is free again by the put-back
        kept, newer = self.removed()
        settings = self.settings()
        self.assertIn('config/settings.json', settings)
        code, out = self.install()
        self.assertEqual(code, 0, out)
        self.assertIn(f'Putting Codename: Kaiju back with the settings kept in {self.folder}', out)
        self.assertEqual(self.settings(), settings)
        folder = self.laptop.at_start
        self.assertEqual(folder['docker-compose.yml'], newer)  # the Version's compose file replaces the old one
        self.assertEqual(values(folder['.env'])['CODENAME_KAIJU_PORT'], '1338')
        self.assertIn('Codename: Kaiju keeps port 1338.', out)
        self.assertIn('On this computer: http://localhost:1338', out)

    def test_with_its_port_now_taken_a_put_back_names_the_new_port_and_says_to_add_the_tvs_link_again(self):
        kept, _ = self.removed(listening={1337})  # something took Codename: Kaiju's 1337 while it was removed
        settings = self.settings()
        code, out = self.install()
        self.assertEqual(code, 0, out)
        self.assertEqual(self.settings(), settings)
        self.assertEqual(values(self.laptop.at_start['.env'])['CODENAME_KAIJU_PORT'], '1338')
        self.assertIn('Port 1337, which Codename: Kaiju had, is taken now, so Codename: Kaiju uses port 1338.', out)
        end = out[out.index('Codename: Kaiju is running.'):]
        self.assertIn("The TV's link to Codename: Kaiju changed with the port: add Codename: Kaiju on the TV again", end)

    def test_a_put_back_on_its_own_port_says_nothing_of_the_tv(self):
        self.removed()
        code, out = self.install()
        self.assertEqual(code, 0, out)
        self.assertIn('Codename: Kaiju keeps port 1337.', out)
        self.assertNotIn("The TV's link", out)


class SettingsCopiedFirst(DockerWorld):
    """An install over a kept folder copies the settings first, so the step by hand from 0.1.0 to the next Version has a
    way back."""

    NEXT, NEXT_IMAGE = 'v0.1.1', APP_IMAGE.replace('a' * 64, 'b' * 64)

    def setUp(self):
        super().setUp()
        self.copies = os.path.join(self.folder, 'copies')
        self.laptop.downloads.update(release_files(self.NEXT, version_compose('0.1.1', self.NEXT_IMAGE)))

    def install_tag(self, tag):
        self.laptop.asked.clear()
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = codename_kaiju.main(['install', tag], self.laptop)
        return code, out.getvalue()

    def used_and_removed(self):
        """0.1.0 installed, used (settings, a database, a folder in a folder) and removed: the folder as it is kept."""
        self.installed()
        os.makedirs(os.path.join(self.folder, 'config', 'metadata', 'film'))
        for path, data in (('config/made-up.db', b'database of 0.1.0\x00'), ('config/metadata/film/a.meta', b'a')):
            with open(os.path.join(self.folder, path), 'wb') as f:
                f.write(data)
        self.assertEqual(self.remove()[0], 0)
        return tree(self.folder)

    def copy(self):
        """The one copy there is."""
        name, = os.listdir(self.copies)
        return os.path.join(self.copies, name)

    def assert_changed_nothing(self, kept):
        left = {p: v for p, v in tree(self.folder).items() if p != 'copies/'}  # the empty folder may be there
        self.assertEqual(left, kept)
        self.assertFalse([a for a in self.laptop.ran if 'up' in a], 'compose was started')

    def test_the_settings_folder_the_compose_file_and_the_values_are_copied_before_anything_changes(self):
        kept = self.used_and_removed()
        self.laptop.owners.clear()
        code, out = self.install_tag(self.NEXT)
        self.assertEqual(code, 0, out)
        copy = self.copy()
        self.assertTrue(copy.endswith('-0.1.0'), copy)  # named with the Version it holds, as the Updater's are
        held = tree(copy)
        self.assertIn('HOW-TO-GO-BACK.txt', held)
        self.assertEqual({p: v for p, v in held.items() if p != 'HOW-TO-GO-BACK.txt'}, kept)
        self.assertIn(f'Copied your settings to {copy}', out)
        self.assertLess(out.index('Copied your settings'), out.index('Making '))
        for path in ['', *held]:  # the user's, and readable by the user only
            path = os.path.join(copy, path.rstrip('/')).rstrip('/')
            self.assertEqual(os.stat(path).st_mode & 0o077, 0, path)
        self.assertEqual(os.stat(self.copies).st_mode & 0o077, 0)
        mine = {p for p, who in self.laptop.owners.items() if who == (UID, GID)}
        part = {re.sub(r'/copies/\.(.+)\.part', r'/copies/\1', p) for p in mine}  # given while the copy was being made
        rel = os.path.relpath(copy, self.home)
        self.assertLessEqual({rel, *(os.path.join(rel, p.rstrip('/')) for p in held)}, part)

    def test_the_way_back_as_written_puts_the_old_version_back_with_its_settings(self):
        self.laptop.listening = {1337}  # Codename: Kaiju on 1338
        kept = self.used_and_removed()
        code, out = self.install_tag(self.NEXT)
        self.assertEqual(code, 0, out)
        with open(os.path.join(self.copy(), 'HOW-TO-GO-BACK.txt')) as f:
            way = f.read()
        self.assertIn(way.strip(), out)  # said at the end too
        with open(os.path.join(self.folder, 'config', 'made-up.db'), 'wb') as f:
            f.write(b'moved forward: the old Version cannot read it')
        # the three steps, in the order written
        line = next(x.strip() for x in way.splitlines() if x.strip().startswith('cd '))
        steps = [way.index('removal line'), way.index(line), way.index('releases/tag/v0.1.0')]
        self.assertEqual(steps, sorted(steps))
        self.assertEqual(self.remove()[0], 0)
        subprocess.run(['sh', '-c', line], check=True, cwd='/', capture_output=True)
        code, out = self.install_tag(TAG)
        self.assertEqual(code, 0, out)
        self.assertEqual(self.laptop.at_start['docker-compose.yml'].encode(), kept['docker-compose.yml'])
        self.assertEqual(values(self.laptop.at_start['.env'])['CODENAME_KAIJU_PORT'], '1338')
        now = tree(self.folder)
        for path in (p for p in kept if p.startswith('config')):
            self.assertEqual(now[path], kept[path], path)
        left, = (d for d in os.listdir(self.folder) if d.startswith('left-'))  # the newer settings: set aside, not lost
        self.assertIn(b'moved forward', now[f'{left}/config/made-up.db'])

    def test_what_is_in_the_reactors_cache_is_not_copied_and_the_way_back_works_without_it(self):
        self.used_and_removed()
        cache = {'config/reactor-cache/articles-1/block': b'pieces of a video'}
        for path, data in {**cache, 'config/reactor-catalog/film': b'prepared', 'config/metadata/reactor-cache/a': b'not the cache'}.items():
            path = os.path.join(self.folder, path)
            os.makedirs(os.path.dirname(path))
            with open(path, 'wb') as f:
                f.write(data)
        kept = tree(self.folder)
        code, out = self.install_tag(self.NEXT)
        self.assertEqual(code, 0, out)
        copied = {p: v for p, v in kept.items() if p == 'config/reactor-cache/' or not p.startswith('config/reactor-cache/')}
        self.assertEqual({p: v for p, v in tree(self.copy()).items() if p != 'HOW-TO-GO-BACK.txt'}, copied)
        self.assertLessEqual(cache.items(), tree(self.folder).items())  # the install leaves it where it is
        self.assertEqual(self.remove()[0], 0)
        subprocess.run(['sh', '-c', self.way_back(out)[1]], check=True, cwd='/', capture_output=True)
        self.laptop.owners.clear()
        code, out = self.install_tag(TAG)
        self.assertEqual(code, 0, out)
        now = tree(self.folder)
        self.assertEqual([p for p in now if p.startswith('config/reactor-cache/')], ['config/reactor-cache/'])
        self.assertEqual((now['config/reactor-catalog/film'], now['config/metadata/reactor-cache/a']), (b'prepared', b'not the cache'))
        self.assertEqual((self.laptop.owners['codename-kaiju/config/reactor-cache'],
                          os.stat(os.path.join(self.folder, 'config', 'reactor-cache')).st_mode & 0o777), ((UID, GID), 0o700))

    def test_a_new_version_that_does_not_start_says_the_way_back(self):
        self.used_and_removed()
        self.laptop.up_fails = 'Error response from daemon: port is already allocated'
        code, out = self.install_tag(self.NEXT)
        self.assertEqual(code, 1)
        with open(os.path.join(self.copy(), 'HOW-TO-GO-BACK.txt')) as f:
            self.assertIn(f.read().strip(), out[out.index('Codename: Kaiju did not start'):])

    def way_back(self, out):
        """The way back the install shows: (the Version it names, its line, its Release page)."""
        self.assertEqual(out.count('To go back to Codename: Kaiju '), 1, out)
        way = out[out.index('To go back to Codename: Kaiju '):]
        return (re.match(r'To go back to Codename: Kaiju (\S+),', way).group(1), re.search(r'^ +(cd .+)$', way, re.M).group(1),
                re.search(r'releases/tag/(\S+)', way).group(1))

    def test_the_same_version_tried_again_still_shows_the_way_back_to_the_older_version(self):
        """The folder's compose file is the newer Version's by then, and so is the second copy."""
        self.used_and_removed()
        self.laptop.up_fails = 'toomanyrequests: the image could not be downloaded'
        code, out = self.install_tag(self.NEXT)
        self.assertEqual(code, 1, out)
        first, = os.listdir(self.copies)
        self.assertEqual(self.remove()[0], 0)
        self.laptop.up_fails = None
        for _ in range(2):  # tried again; then removed and installed again
            self.laptop.clock += 60
            code, out = self.install_tag(self.NEXT)
            self.assertEqual(code, 0, out)
            version, line, page = self.way_back(out)
            self.assertEqual((version, page), ('0.1.0', 'v0.1.0'))
            self.assertIn(f'copies/{first}/config', line)
            self.assertIn(f'Other copies, each with its own HOW-TO-GO-BACK.txt, are in {self.copies}', out)
            self.assertEqual(self.remove()[0], 0)

    def test_after_going_back_the_next_copy_is_named_with_the_old_version_and_never_leads_to_the_newer_one(self):
        self.used_and_removed()
        for _ in range(2):  # the second try leaves a copy of the newer Version too
            code, out = self.install_tag(self.NEXT)
            self.assertEqual(code, 0, out)
            self.assertEqual(self.remove()[0], 0)
            self.laptop.clock += 60
        subprocess.run(['sh', '-c', self.way_back(out)[1]], check=True, cwd='/', capture_output=True)
        code, out = self.install_tag(TAG)
        self.assertEqual(code, 0, out)
        self.assertEqual([c.rsplit('-', 1)[1] for c in sorted(os.listdir(self.copies))], ['0.1.0', '0.1.1', '0.1.0'])
        self.assertEqual(self.way_back(out)[0], '0.1.0')

    def test_an_error_after_the_copy_is_said_in_plain_words_with_the_way_back(self):
        """The copy filled the disk, so the compose file cannot be written."""
        self.used_and_removed()
        with mock.patch.object(codename_kaiju, 'write', side_effect=OSError(28, 'No space left on device')):
            code, out = self.install_tag(self.NEXT)
        self.assertEqual(code, 1, out)
        self.assertIn('No space left on device', out)
        self.assertEqual(self.way_back(out)[0], '0.1.0')

    def test_a_copies_folder_that_cannot_be_made_or_is_a_link_stops_the_install_with_nothing_changed(self):
        kept = self.used_and_removed()
        self.laptop.ran.clear()
        with mock.patch.object(os, 'fchmod', side_effect=OSError(30, 'Read-only file system')):
            code, out = self.install_tag(self.NEXT)
        self.assertEqual(code, 1, out)
        self.assertIn('Could not copy your settings', out)
        self.assertIn('Nothing was changed', out)
        self.assert_changed_nothing(kept)
        os.rmdir(self.copies)
        os.symlink(self.laptop.root, self.copies)
        code, out = self.install_tag(self.NEXT)
        self.assertEqual(code, 1, out)
        self.assertIn(f'{self.copies} is a link', out)
        self.assertIn('Nothing was changed', out)

    def test_a_copy_cut_off_leaves_nothing_and_one_a_power_cut_left_goes_at_the_next_install(self):
        self.used_and_removed()
        with mock.patch.object(codename_kaiju, 'like', side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            self.install_tag(self.NEXT)  # Ctrl-C
        self.assertEqual(os.listdir(self.copies), [])
        os.makedirs(os.path.join(self.copies, '.2026-12-06-120000-0.1.0.part', 'config'))
        os.makedirs(os.path.join(self.copies, '.mine.part'))  # not the install's
        self.assertEqual(self.install_tag(self.NEXT)[0], 0)
        self.assertEqual([n for n in os.listdir(self.copies) if n.startswith('.')], ['.mine.part'])

    def test_a_copy_that_fails_stops_the_install_with_nothing_changed_and_no_half_copy(self):
        kept = self.used_and_removed()
        self.laptop.ran.clear()
        os.chmod(os.path.join(self.folder, 'config', 'made-up.db'), 0)
        if os.access(os.path.join(self.folder, 'config', 'made-up.db'), os.R_OK):
            self.skipTest('run as root, who can read any file')
        code, out = self.install_tag(self.NEXT)
        os.chmod(os.path.join(self.folder, 'config', 'made-up.db'), 0o600)
        self.assertEqual(code, 1, out)
        self.assertIn('Could not copy your settings', out)
        self.assertIn('Nothing was changed', out)
        self.assert_changed_nothing(kept)

    def test_every_install_over_a_kept_folder_makes_its_own_copy_and_removes_none(self):
        self.used_and_removed()
        for n in range(1, 6):
            self.assertEqual(self.install_tag(self.NEXT)[0], 0)
            self.assertEqual(len(os.listdir(self.copies)), n)
            self.assertEqual(self.remove()[0], 0)
            self.laptop.clock += 60

    def test_files_an_older_version_left_roots_are_given_to_the_user_and_readable_by_the_user_only_before_it_starts(self):
        """An older Version may have run as root; this one runs as the user, and must be able to write its settings."""
        kept = self.used_and_removed()
        at_up = {}
        compose_up = self.laptop.compose_up

        def up(folder, argv=(), env=None):
            for path in kept:
                if path.startswith('config'):
                    path = path.rstrip('/')
                    at_up[path] = (self.laptop.owners.get(f'codename-kaiju/{path}'),
                                   os.stat(os.path.join(folder, path)).st_mode & 0o077)
            compose_up(folder, argv, env)
        self.laptop.compose_up = up
        self.laptop.owners.clear()
        code, out = self.install_tag(self.NEXT)
        self.assertEqual(code, 0, out)
        self.assertIn('config/metadata/film/a.meta', at_up)
        self.assertNotIn('config/helper-alive', at_up)  # the removal took it; the install makes it anew, the user's (FirstInstall)
        facts = at_up.pop('config/helper.json')  # the computer's facts, no secret: the helper writes it anew
        self.assertEqual(facts[0], (UID, GID))
        self.assertEqual(at_up, {p: ((UID, GID), 0) for p in at_up})

    def test_a_first_installs_settings_folder_is_open_to_the_user_only(self):
        code, out = self.install()
        self.assertEqual(code, 0, out)
        self.assertEqual(os.stat(os.path.join(self.folder, 'config')).st_mode & 0o777, 0o700)

    def test_a_first_install_copies_nothing(self):
        code, out = self.install()
        self.assertEqual(code, 0, out)
        self.assertFalse(os.path.exists(self.copies))
        self.assertNotIn('go back', out)


class OneContainer(DockerWorld):
    """From 0.9.0 on Codename: Kaiju is one container with one settings folder. A folder that never had AltMount is never given
    an empty altmount/, by no line; one left by 0.8.0 is not copied, and nothing touches it."""

    NEXT = 'v0.1.1'

    def setUp(self):
        super().setUp()
        self.laptop.downloads.update(release_files(self.NEXT, version_compose('0.1.1', APP_IMAGE.replace('a' * 64, 'b' * 64))))

    def install_tag(self, tag):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = codename_kaiju.main(['install', tag], self.laptop)
        self.assertEqual(code, 0, out.getvalue())
        return out.getvalue()

    def never_had_altmount(self):
        self.assertEqual([p for p in snapshot(self.home) if 'altmount' in p], [])

    def test_an_install_a_removal_the_next_version_and_the_way_back_need_no_altmount(self):
        kept = self.installed()
        self.never_had_altmount()
        self.assertEqual(self.remove()[0], 0)
        self.assert_only_codename_kaiju_is_gone()
        out = self.install_tag(self.NEXT)
        name, = os.listdir(os.path.join(self.folder, 'copies'))
        copy = os.path.join(self.folder, 'copies', name)
        self.assertEqual(sorted(os.listdir(copy)), ['.env', 'HOW-TO-GO-BACK.txt', 'codename-kaiju-version.json', 'config', 'docker-compose.yml'])
        with open(os.path.join(copy, 'HOW-TO-GO-BACK.txt')) as f:
            way = f.read()
        self.assertIn(way.strip(), out)
        self.assertNotIn('altmount', way)
        with open(os.path.join(self.folder, 'config', 'settings.json'), 'w') as f:
            f.write('changed in 0.1.1')
        self.assertEqual(self.remove()[0], 0)
        self.laptop.clock += 60  # the next copy has a name of its own
        subprocess.run(['sh', '-c', re.search(r'^ +(cd .+)$', way, re.M).group(1)], check=True, cwd='/', capture_output=True)
        self.install_tag(TAG)
        now = snapshot(self.folder)
        self.assertEqual((now['config/settings.json'], now['docker-compose.yml']), (kept['config/settings.json'], version_compose()))
        self.never_had_altmount()

    def test_an_altmount_folder_left_by_0_8_0_is_left_exactly_as_it_is_and_its_stopped_container_goes(self):
        """0.8.0's containers were stopped by hand rather than removed, and 0.9.0's install line copied over them."""
        self.laptop.downloads = {**self.laptop.downloads, **release_files(TAG, version_compose(altmount=ALTMOUNT_IMAGE))}
        with mock.patch.object(self, 'ALTMOUNT', ALTMOUNT_IMAGE):
            self.installed()
        for c in self.laptop.containers:
            c['state'] = 'exited'
        os.chmod(os.path.join(self.folder, 'altmount'), 0o755)  # as wide as it may be: not the install's to change
        was = {p: os.stat(os.path.join(self.folder, p)) for p in ('altmount', 'altmount/config.yaml')}
        self.laptop.owners.clear()
        out = self.install_tag(self.NEXT)
        self.assertEqual([c['name'] for c in self.laptop.containers if c['project'] == 'codename-kaiju'], ['codename-kaiju-codename-kaiju-1'])
        name, = os.listdir(os.path.join(self.folder, 'copies'))
        now = snapshot(self.folder)
        self.assertEqual({n for n in now if 'altmount' in n}, {'altmount/', 'altmount/config.yaml'})
        self.assertIn(f'copies/{name}/config/', now)
        for path, st in was.items():
            is_ = os.stat(os.path.join(self.folder, path))
            self.assertEqual((is_.st_ino, is_.st_mode, is_.st_mtime_ns, is_.st_ctime_ns), (st.st_ino, st.st_mode, st.st_mtime_ns, st.st_ctime_ns), path)
        self.assertEqual([p for p in self.laptop.owners if 'altmount' in p], [])
        self.assertNotIn('altmount', out)

    def test_the_way_back_to_a_copy_with_an_altmount_folder_in_it_puts_the_settings_back(self):
        """The copy an older install line made, as the one this line's way back leads to."""
        self.installed()
        self.install_removed_and_over(self.NEXT)
        name, = os.listdir(os.path.join(self.folder, 'copies'))
        for place, text in ((f'copies/{name}/altmount', 'of the copy'), ('altmount', 'there')):
            os.makedirs(os.path.join(self.folder, place))
            with open(os.path.join(self.folder, place, 'altmount.db'), 'w') as f:
                f.write(text)
        out = self.install_removed_and_over(self.NEXT)  # the same Version again: the way back is still to the first copy
        line = re.search(r'^ +(cd .+)$', out, re.M).group(1)
        self.assertIn(f'copies/{name}/config', line)
        with open(os.path.join(self.folder, 'config', 'settings.json'), 'w') as f:
            f.write('changed in 0.1.1')
        subprocess.run(['sh', '-c', line], check=True, cwd='/', capture_output=True)
        now = snapshot(self.folder)
        self.assertEqual((now['config/settings.json'], now['altmount/altmount.db']), ('{"apiKey": "made-up"}', 'there'))

    def install_removed_and_over(self, tag):
        self.assertEqual(self.remove()[0], 0)
        self.laptop.clock += 60  # the next copy has a name of its own
        return self.install_tag(tag)

    def test_an_altmount_folder_alone_is_no_kept_install(self):
        os.makedirs(os.path.join(self.folder, 'altmount'))
        out = self.install_tag(TAG)
        self.assertNotIn('Putting Codename: Kaiju back', out)
        self.assertEqual((os.listdir(os.path.join(self.folder, 'altmount')), os.path.exists(os.path.join(self.folder, 'copies'))), ([], False))


class LinksInTheFolder(DockerWorld):
    """The program runs as root, and Codename: Kaiju's container can write config/ (an older Version's as root): a link planted in the folder never makes the install write, or give the user, a file outside it: a flaw in
    Codename: Kaiju never becomes control of the computer."""

    def setUp(self):
        super().setUp()
        self.target = os.path.join(self.laptop.root, 'etc', 'shadow')  # a file of the computer's own, root's
        os.makedirs(os.path.dirname(self.target))
        with open(self.target, 'w') as f:
            f.write('root:secret:\n')

    def plant(self, path):
        path = os.path.join(self.folder, path)
        if os.path.lexists(path):
            os.remove(path)
        os.symlink(self.target, path)

    def assert_target_untouched(self, link):
        with open(self.target) as f:
            self.assertEqual(f.read(), 'root:secret:\n')
        self.assertNotIn('/etc/shadow', self.laptop.owners)  # never given to the user
        self.assertFalse(os.path.islink(os.path.join(self.folder, link)), link)  # the link itself is replaced

    def test_a_link_at_the_helpers_file_is_never_written_through_on_a_put_back(self):
        self.laptop.sleep_type, self.laptop.sleep_timeout = "'suspend'", '1200'
        self.installed()
        self.assertEqual(self.remove()[0], 0)
        self.plant('config/helper.json')  # by Codename: Kaiju, root in its container, while it ran
        self.laptop.owners.clear()
        code, out = self.install()
        self.assertEqual(code, 0, out)
        self.assert_target_untouched('config/helper.json')
        with open(os.path.join(self.folder, 'config', 'helper.json')) as f:
            self.assertEqual(json.load(f), {'desktopSleepsWhenPluggedIn': True})

    def test_a_link_at_the_folders_values_compose_file_or_version_file_is_never_written_through(self):
        for name in ('.env', 'docker-compose.yml', 'codename-kaiju-version.json'):
            with self.subTest(name=name):
                os.makedirs(self.folder, exist_ok=True)
                self.plant(name)
                self.laptop.owners.clear()
                code, out = self.install()
                self.assertEqual(code, 0, out)
                self.assert_target_untouched(name)
                self.assertEqual(self.remove()[0], 0)

    def test_a_settings_folder_that_is_a_link_stops_the_install_and_nothing_is_written_through_it(self):
        elsewhere = os.path.join(self.laptop.root, 'etc', 'cron.d')
        os.makedirs(elsewhere)
        os.makedirs(self.folder)
        os.symlink(elsewhere, os.path.join(self.folder, 'config'))
        code, out = self.install()
        self.assertEqual(code, 1, out)
        self.assertIn(f"{os.path.join(self.folder, 'config')} is a link", out)
        self.assertEqual(os.listdir(elsewhere), [])
        self.assertNotIn('/etc/cron.d', self.laptop.owners)
        self.assertFalse([a for a in self.laptop.ran if 'up' in a], 'compose was started')

    def test_a_put_back_neither_copies_nor_gives_away_what_a_link_in_the_settings_points_at(self):
        self.installed()
        self.assertEqual(self.remove()[0], 0)
        os.chmod(self.target, 0o644)
        self.plant('config/stats.json')
        for name in ('metadata', 'reactor-cache'):
            os.symlink(os.path.dirname(self.target), os.path.join(self.folder, 'config', name))  # to a folder
        os.mkfifo(os.path.join(self.folder, 'config', 'pipe'))  # never waited on
        self.laptop.owners.clear()
        code, out = self.install()
        self.assertEqual(code, 0, out)
        self.assertFalse([p for p in self.laptop.owners if p.startswith('/etc/shadow') or p == '/etc'])
        self.assertEqual(os.stat(self.target).st_mode & 0o777, 0o644)
        name, = os.listdir(os.path.join(self.folder, 'copies'))
        copy = os.path.join(self.folder, 'copies', name)
        self.assertEqual(os.readlink(os.path.join(copy, 'config', 'stats.json')), self.target)  # a link, not its contents
        for name in ('metadata', 'reactor-cache'):
            self.assertTrue(os.path.islink(os.path.join(copy, 'config', name)), name)

    def test_a_file_not_the_users_with_a_second_name_elsewhere_stops_the_put_back_before_anything_changes(self):
        """A hard link: giving it to the user, or copying it for the user, would give away the file it also is."""
        self.installed()
        self.assertEqual(self.remove()[0], 0)
        planted = os.path.join(self.folder, 'config', 'stats.json')
        os.link(self.target, planted)
        before = os.stat(self.target).st_mode
        self.laptop.owners.clear(), self.laptop.ran.clear()
        code, out = self.install()
        self.assertEqual(code, 1, out)
        self.assertIn('stats.json is also a file somewhere else on this computer', out)
        self.assertIn('Nothing was changed', out)
        self.assertEqual(os.listdir(os.path.join(self.folder, 'copies')), [])
        self.assertNotIn('/etc/shadow', self.laptop.owners)
        self.assertNotIn('codename-kaiju/config/stats.json', self.laptop.owners)
        self.assertEqual(os.stat(self.target).st_mode, before)
        self.assertFalse([a for a in self.laptop.ran if 'up' in a], 'compose was started')

    def test_a_second_name_planted_after_the_copy_is_not_given_to_the_user_either(self):
        self.installed()
        self.assertEqual(self.remove()[0], 0)
        ports = self.laptop.listening_ports

        def plant():  # the port is picked between the copy and the hand-over
            os.link(self.target, os.path.join(self.folder, 'config', 'stats.json'))
            return ports()
        self.laptop.listening_ports = plant
        before = os.stat(self.target).st_mode
        self.laptop.owners.clear()
        code, out = self.install()
        self.assertEqual(code, 1, out)
        self.assertIn('stats.json is also a file somewhere else on this computer', out)
        self.assertNotIn('codename-kaiju/config/stats.json', self.laptop.owners)
        self.assertEqual(os.stat(self.target).st_mode, before)

    def test_the_users_own_file_with_a_second_name_is_no_reason_to_stop(self):
        self.laptop.user = lambda name: (os.getuid(), os.getgid(), self.home)  # whose files the test's really are
        self.installed()
        self.assertEqual(self.remove()[0], 0)
        os.link(os.path.join(self.folder, 'config', 'settings.json'), os.path.join(self.home, 'my-settings.json'))
        code, out = self.install()
        self.assertEqual(code, 0, out)

    def test_a_link_at_the_icon_is_never_written_through(self):
        icons = os.path.join(self.home, '.local', 'share', 'icons')
        os.makedirs(icons)
        os.symlink(self.target, os.path.join(icons, 'codename-kaiju.png'))
        code, out = self.install()
        self.assertEqual(code, 0, out)
        with open(self.target) as f:
            self.assertEqual(f.read(), 'root:secret:\n')
        self.assertNotIn('/etc/shadow', self.laptop.owners)

    def test_a_folder_of_the_icons_that_is_a_link_is_left_alone_and_the_install_still_ends_well(self):
        elsewhere = os.path.join(self.laptop.root, 'usr', 'share')
        os.makedirs(elsewhere)
        os.makedirs(os.path.join(self.home, '.local'))
        os.symlink(elsewhere, os.path.join(self.home, '.local', 'share'))
        code, out = self.install()
        self.assertEqual(code, 0, out)
        self.assertEqual(os.listdir(elsewhere), [])
        self.assertNotIn('/usr/share', self.laptop.owners)
        self.assertIn(f"No Codename: Kaiju icon: {os.path.join(self.home, '.local', 'share')} is a link", out)
        self.assertIn('Codename: Kaiju is running.', out)


class Run(unittest.TestCase):
    """The helper's run command, as its service starts it: `run <folder> <port>`. Its first job: the computer's
    address, a private IPv4 on a real network card, written with the port into Codename: Kaiju's settings folder."""

    def setUp(self):
        self.home = tempfile.mkdtemp(prefix='ck-run-')
        self.addCleanup(shutil.rmtree, self.home)
        self.folder = os.path.join(self.home, 'codename-kaiju')
        self.config = os.path.join(self.folder, 'config')
        os.makedirs(self.config)
        self.file = os.path.join(self.config, 'helper.json')
        self.laptop = FakeLaptop(self.home)
        self.addCleanup(shutil.rmtree, self.laptop.root)

    def run_helper(self, *between, port='1337'):
        """Runs the command for one round, and one more after each of `between`; returns what it said."""
        self.laptop.rounds = list(between)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out), self.assertRaises(Enough):
            codename_kaiju.main(['run', self.folder, port], self.laptop)
        return out.getvalue()

    def facts(self):
        with open(self.file) as f:
            return json.load(f)

    def test_it_writes_the_laptops_address_and_the_port_for_codename_kaiju_checking_about_once_a_minute(self):
        self.run_helper(lambda: None)
        self.assertEqual(self.facts(), {'address': '192.168.1.20', 'port': 1337})
        self.assertEqual(self.laptop.clock, 120)
        self.assertEqual(os.stat(self.file).st_mode & 0o777, 0o644)
        self.assertEqual(self.laptop.ran, [])  # it runs nothing

    def test_the_file_belongs_to_the_folders_owner(self):
        self.run_helper()
        st, folder = os.stat(self.file), os.stat(self.config)
        self.assertEqual((st.st_uid, st.st_gid), (folder.st_uid, folder.st_gid))

    def test_it_never_writes_a_bridges_address(self):
        self.laptop.cards = {'lo': (False, '127.0.0.1'), 'docker0': (False, '172.17.0.1'),
                             'br-4f1c2a': (False, '172.18.0.1'), 'veth12ab': (False, None), 'virbr0': (False, '192.168.122.1'),
                             'tailscale0': (False, '100.101.102.103'), 'wlp2s0': (True, '10.0.0.5')}
        self.laptop.default_route = 'docker0'
        self.run_helper()
        self.assertEqual(self.facts(), {'address': '10.0.0.5', 'port': 1337})

    def test_with_only_bridges_and_public_addresses_it_writes_nothing(self):
        self.laptop.cards = {'lo': (False, '127.0.0.1'), 'docker0': (False, '172.17.0.1'), 'enp3s0': (True, '203.0.113.7'),
                             'wlp2s0': (True, None)}
        self.run_helper()
        self.assertFalse(os.path.exists(self.file))

    def test_of_two_real_cards_it_takes_the_one_the_default_route_goes_out_on(self):
        self.laptop.cards = {'enp3s0': (True, '192.168.1.20'), 'wlp2s0': (True, '192.168.1.44')}
        self.laptop.default_route = 'wlp2s0'
        self.run_helper()
        self.assertEqual(self.facts()['address'], '192.168.1.44')
        self.laptop.default_route = None
        self.run_helper()
        self.assertEqual(self.facts()['address'], '192.168.1.20')  # no default route: the first card by name

    def test_it_rewrites_the_file_when_the_address_changes_and_leaves_it_alone_when_it_does_not(self):
        seen = []
        def move():
            self.laptop.cards['enp3s0'] = (True, '192.168.1.33')
        def keep():
            seen.append((os.stat(self.file).st_ino, self.facts()))
        self.run_helper(keep, keep, move, keep, keep)
        self.assertEqual(seen[0], seen[1])
        self.assertEqual(seen[2][1], {'address': '192.168.1.33', 'port': 1337})
        self.assertNotEqual(seen[1][0], seen[2][0])
        self.assertEqual(seen[2], seen[3])

    def test_a_lost_address_keeps_the_last_one_written(self):
        def down():
            self.laptop.cards['enp3s0'] = (True, None)
        self.run_helper(down)
        self.assertEqual(self.facts(), {'address': '192.168.1.20', 'port': 1337})

    def test_the_installs_facts_in_the_file_are_kept(self):
        with open(self.file, 'w') as f:
            json.dump({'desktopSleepsWhenPluggedIn': True}, f)
        self.run_helper()
        self.assertEqual(self.facts(), {'desktopSleepsWhenPluggedIn': True, 'address': '192.168.1.20', 'port': 1337})

    def test_a_file_that_is_not_json_or_not_a_file_is_replaced_and_what_a_link_points_at_is_never_touched(self):
        elsewhere = os.path.join(self.home, 'elsewhere')
        with open(elsewhere, 'w') as f:
            f.write('kept')
        def not_json():
            with open(self.file, 'w') as f:
                f.write('{not json')
        for make in (not_json, lambda: os.symlink(elsewhere, self.file), lambda: os.mkfifo(self.file)):
            with self.subTest(make=make):
                if os.path.lexists(self.file):
                    os.remove(self.file)
                make()
                self.run_helper()
                self.assertFalse(os.path.islink(self.file))
                self.assertEqual(self.facts(), {'address': '192.168.1.20', 'port': 1337})
                with open(elsewhere) as f:
                    self.assertEqual(f.read(), 'kept')

    def test_a_settings_folder_that_is_a_link_is_never_written_through(self):
        target = os.path.join(self.home, 'target')
        os.makedirs(target)
        shutil.rmtree(self.config)
        os.symlink(target, self.config)
        out = self.run_helper()
        self.assertEqual(os.listdir(target), [])
        self.assertIn("Could not write the computer's address", out)

    def test_a_missing_settings_folder_is_said_and_the_next_round_writes_once_it_is_there(self):
        shutil.rmtree(self.config)
        out = self.run_helper(lambda: os.makedirs(self.config))
        self.assertIn("Could not write the computer's address", out)
        self.assertEqual(self.facts(), {'address': '192.168.1.20', 'port': 1337})

    def test_a_port_that_is_not_a_number_is_refused(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            self.assertEqual(codename_kaiju.main(['run', self.folder, '13x7'], self.laptop), 2)
        self.assertFalse(os.path.exists(self.file))



class AwakeWhilePlaying(unittest.TestCase):
    """The helper's second job: it holds the system's own "do not sleep" lock while Codename: Kaiju's "playing" file
    (config/playing, renewed about every half minute while a video is sent) is fresh, and lets go when it is gone, more
    than about two minutes old or unreadable. It reads only the file's time."""

    def setUp(self):
        self.home = tempfile.mkdtemp(prefix='ck-run-')
        self.addCleanup(shutil.rmtree, self.home)
        self.folder = os.path.join(self.home, 'codename-kaiju')
        self.config = os.path.join(self.folder, 'config')
        os.makedirs(self.config)
        self.file = os.path.join(self.config, 'playing')
        self.laptop = FakeLaptop(self.home)
        self.addCleanup(shutil.rmtree, self.laptop.root)

    def run_helper(self, minutes):
        self.laptop.rounds = [lambda: None] * (minutes - 1)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out), self.assertRaises(Enough):
            codename_kaiju.main(['run', self.folder, '1337'], self.laptop)
        return out.getvalue()

    def playing(self, age=0, text='2026-12-03T20:00:00.000Z\n'):
        """Codename: Kaiju writes or renews the file; `age`: seconds before the stand-in's now."""
        with open(self.file, 'w') as f:
            f.write(text)
        t = self.laptop.wall_clock() - age
        os.utime(self.file, (t, t))

    def renewed_every_half_minute(self, until):
        for t in range(30, until, 30):
            self.laptop.at[t] = self.playing

    def test_it_holds_the_lock_while_the_file_is_renewed_and_runs_nothing(self):
        self.playing()
        self.renewed_every_half_minute(until=600)
        out = self.run_helper(minutes=10)
        self.assertEqual(self.laptop.locks, [(0, 'hold')])
        self.assertIn('A video is playing: keeping this computer awake', out)
        self.assertEqual(self.laptop.ran, [])

    def test_without_the_file_it_never_holds_the_lock(self):
        self.run_helper(minutes=3)
        self.assertEqual(self.laptop.locks, [])

    def test_it_lets_go_soon_after_the_file_is_removed(self):
        self.playing()
        self.renewed_every_half_minute(until=60)
        self.laptop.at[100] = lambda: os.remove(self.file)
        out = self.run_helper(minutes=4)
        self.assertEqual(self.laptop.locks, [(0, 'hold'), (105, 'let go')])  # it looks every 15 s
        self.assertIn('No video is playing: this computer may sleep again', out)

    def test_it_takes_the_lock_soon_after_a_play_starts(self):
        self.laptop.at[50] = self.playing
        self.run_helper(minutes=2)
        self.assertEqual(self.laptop.locks, [(60, 'hold')])

    def test_a_file_no_longer_renewed_is_let_go_once_it_is_more_than_two_minutes_old(self):
        self.playing()  # Codename: Kaiju stopped or broke during a video: the file stays, never renewed
        self.run_helper(minutes=4)
        self.assertEqual(self.laptop.locks, [(0, 'hold'), (135, 'let go')])

    def test_an_old_file_at_the_start_is_not_held(self):
        self.playing(age=150)
        self.run_helper(minutes=2)
        self.assertEqual(self.laptop.locks, [])

    def test_a_file_dated_well_ahead_of_the_clock_is_not_held(self):
        self.playing(age=-3600)  # a clock that jumped must not keep the computer awake for an hour
        self.run_helper(minutes=2)
        self.assertEqual(self.laptop.locks, [])

    def test_an_unreadable_file_is_not_held_and_what_a_link_points_at_is_never_taken_for_it(self):
        elsewhere = os.path.join(self.home, 'elsewhere')
        with open(elsewhere, 'w') as f:
            f.write('fresh')
        for make in (lambda: os.symlink(elsewhere, self.file), lambda: os.mkdir(self.file),
                     lambda: os.mkfifo(self.file)):
            with self.subTest(make=make):
                make()
                self.laptop.locks = []
                self.run_helper(minutes=1)
                self.assertEqual(self.laptop.locks, [])
                (os.rmdir if os.path.isdir(self.file) and not os.path.islink(self.file) else os.remove)(self.file)

    def test_a_settings_folder_that_is_a_link_is_not_looked_through(self):
        target = os.path.join(self.home, 'target')
        os.makedirs(target)
        shutil.rmtree(self.config)
        os.symlink(target, self.config)
        with open(os.path.join(target, 'playing'), 'w') as f:
            f.write('fresh')
        t = self.laptop.wall_clock()
        os.utime(os.path.join(target, 'playing'), (t, t))
        self.run_helper(minutes=1)
        self.assertEqual(self.laptop.locks, [])

    def test_nothing_in_the_file_is_acted_on_but_its_time(self):
        self.playing(text='{"playing": false, "run": "/bin/sh -c reboot", "open": "/etc/shadow"}\n')
        self.run_helper(minutes=1)
        self.assertEqual(self.laptop.locks, [(0, 'hold')])
        self.assertEqual(self.laptop.ran, [])
        self.laptop.locks = []
        self.playing(age=150, text='{"playing": true, "until": "2099-01-01T00:00:00Z"}\n')
        self.run_helper(minutes=1)
        self.assertEqual(self.laptop.locks, [])

    def test_a_lock_the_system_dropped_is_taken_again_while_the_video_plays(self):
        self.playing()
        self.renewed_every_half_minute(until=120)
        self.laptop.at[20] = lambda: setattr(self.laptop, 'lock_dropped', True)
        self.run_helper(minutes=2)
        self.assertEqual(self.laptop.locks, [(0, 'hold'), (30, 'hold')])

    def test_the_lock_is_loginds_own_blocking_lock_on_sleep_and_idle_held_by_a_program_that_runs_nothing_else(self):
        started = []

        class Process:
            def __init__(self, argv, **kwargs):
                started.append((argv, kwargs))

        real = codename_kaiju.subprocess.Popen
        codename_kaiju.subprocess.Popen = Process
        try:
            codename_kaiju.Laptop().hold_sleep_lock()
        finally:
            codename_kaiju.subprocess.Popen = real
        (argv, kwargs), = started
        self.assertEqual(argv[:2], ['/usr/bin/systemd-inhibit', '--what=sleep:idle'])
        self.assertIn('--mode=block', argv)
        self.assertEqual(argv[-2:], ['/usr/bin/sleep', 'infinity'])
        self.assertEqual(kwargs.get('stdin'), codename_kaiju.subprocess.DEVNULL)


if __name__ == '__main__':
    unittest.main()
