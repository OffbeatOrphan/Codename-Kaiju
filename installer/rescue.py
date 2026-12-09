"""The rescue program: the second small program on the computer, beside the Kaiju Version Helper. Root
runs it, it does no internet work, and it needs only Python 3's standard library and OpenSSL 3, which Ubuntu has from 22.04 on:
with an older one no signature can be checked, so nothing is ever taken for signed.

    python3 -I rescue.py check <Version file> <signature file>
    python3 -I rescue.py look <the codename-kaiju folder>

check: ends 0 only when the signature is the owner's, over exactly that Version file; 1 when not, and it says so;
2 when asked in another form. The files are the caller's own: what comes from Codename: Kaiju's folder is read once, and those
bytes are given to `signed` and then used.
look: a timer of the service manager starts it once a minute, so it is never stuck and always runs the copy on disk.
It uses nothing of the helper's program: that one may be the broken one.
"""
import base64
import contextlib
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time

USAGE = ('usage: python3 -I rescue.py check <Version file> <signature file>\n'
         '       python3 -I rescue.py look <the codename-kaiju folder>   (as its timer starts it)')
# The owner's public keys, main and spare: either one's signature is accepted. Each is one line of text, as in a
# .public file. Not secret. No Version is tagged before both are in.
KEYS = (
    'MCowBQYDK2VwAyEAG+CXYb0JGZvyyyXXFKuVsJaJzZESMGi5o+6e9OaFP3U=',  # main
    'MCowBQYDK2VwAyEADD9fYYwNRVaakpUI09iPiDHew+IiITcQitJq8Xkn81Q=',  # spare
)
OPENSSL = '/usr/bin/openssl'
BIGGEST = 64 * 1024  # bytes: a Version file is under one thousand
SIGNATURE = 64  # bytes: an Ed25519 signature


def signed(version_file, signature, keys=KEYS):
    """Whether `signature` is right for exactly the bytes `version_file`, by one of `keys`. Both are bytes, so the caller
    uses what was checked, not a file that may have changed since. What cannot be checked is not signed: never an error."""
    if len(signature) != SIGNATURE or len(version_file) > BIGGEST:
        return False
    return any(signed_by(key, version_file, signature) for key in keys)


def signed_by(key, version_file, signature):
    try:
        with tempfile.TemporaryDirectory(prefix='codename-kaiju-') as folder:  # its user's alone; openssl reads files
            for name, content in (('key', base64.b64decode(key)), ('version', version_file), ('signature', signature)):
                with open(os.path.join(folder, name), 'wb') as f:
                    f.write(content)
            return subprocess.run([OPENSSL, 'pkeyutl', '-verify', '-pubin', '-keyform', 'DER', '-inkey', 'key', '-rawin',
                                   '-in', 'version', '-sigfile', 'signature'], cwd=folder, env={}, timeout=30,
                                  stdin=subprocess.DEVNULL, capture_output=True).returncode == 0
    except (OSError, ValueError, subprocess.SubprocessError):
        return False


def check(version_path, signature_path):
    """The check command: its exit code."""
    try:
        contents = []
        for path in (version_path, signature_path):
            with open(path, 'rb') as f:
                contents.append(f.read(BIGGEST + 1))
    except OSError as e:
        print(f'Not signed: {e.filename} cannot be read ({e.strerror}).', file=sys.stderr)
        return 1
    if signed(*contents):
        return 0
    if not has_openssl_3():
        print(f'Not checked: this computer has no {OPENSSL} of OpenSSL 3 or newer, which checks the signature.', file=sys.stderr)
    else:
        print(f"Not signed: {signature_path} is not the owner's signature of {version_path}.", file=sys.stderr)
    return 1


def has_openssl_3():
    """Only for the words: an older one knows no -rawin, so it finds no signature right."""
    try:
        says = subprocess.run([OPENSSL, 'version'], env={}, timeout=30, stdin=subprocess.DEVNULL, capture_output=True).stdout
    except (OSError, subprocess.SubprocessError):
        return False
    found = re.match(rb'OpenSSL (\d+)\.', says)
    return found is not None and int(found[1]) >= 3


# --- look. Two jobs: put the last working helper back when a new one does not work, and swap in a helper Codename: Kaiju
# fetched. The marks and both programs are root's alone; everything in the user's folder is data from outside, read with
# no link followed and with a size limit, and the bytes checked are the bytes put in.
PLACE = '/usr/local/lib/codename-kaiju'  # the helper's own folder
UNIT_PLACE, UNIT = '/etc/systemd/system', 'codename-kaiju-helper.service'
PROGRAM, VERSION_FILE, SIGNATURE_FILE = 'codename_kaiju.py', 'codename-kaiju-version.json', 'codename-kaiju-version.json.sig'
LAST_WORKING = f'{PLACE}/last-working'
HAND_OVER, BEGUN = 'hand-over.json', 'begun.json'
RUN = '/run/codename-kaiju'  # emptied when the computer starts
ALIVE, SEEN = 'alive', 'seen.json'
STOPPED = 'stopped'  # there while this program has the helper stopped: a look that is cut off is mended by the next
NEW_HELPER = 'new-helper'  # in Codename: Kaiju's settings folder
LIMITS = {PROGRAM: 5 << 20, VERSION_FILE: 64 << 10, SIGNATURE_FILE: 4 << 10}  # bytes
DEAD = 180  # seconds without a sign of life after which a helper counts as dead
SLOW_START = 180  # seconds the computer's own start may take: the helper waits for the network and Docker
NUMBER = re.compile(r'(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-test\.(\d{1,9}))?', re.ASCII)  # as codename_kaiju.py's


class Laptop:
    """What the program asks of the computer, which the tests answer by hand (as codename_kaiju.py's Laptop)."""

    def run(self, argv):
        try:
            r = subprocess.run(argv, capture_output=True, text=True, timeout=120)
        except (OSError, subprocess.TimeoutExpired) as e:
            return 1, '', str(e)
        return r.returncode, r.stdout, r.stderr

    def chown(self, fd, uid, gid):
        os.fchown(fd, uid, gid)

    def system_path(self, path):
        return path

    def now(self):
        """Seconds since the computer started, its sleep not counted: a set clock or a night's sleep changes nothing."""
        return time.monotonic()

    def wall_clock(self):
        return time.time()


class Refused(Exception):
    """A fetched helper that is not put in and goes; the message says why."""


class NotYet(Exception):
    """A fetched helper that stays in new-helper/ for a later look; the message says why."""


def look(laptop, folder):
    if exists(laptop, RUN, STOPPED):
        remove(laptop, RUN, ALIVE)
        start_helper(laptop)
    mark = read_json(laptop, PLACE, HAND_OVER)
    dead, alive = signs_of_life(laptop)
    if mark is not None and dead and not mark.get('putBack'):
        put_last_working_back(laptop, mark)
        return
    try:
        config = open_folder(os.path.dirname(folder), os.path.basename(folder), 'config')
    except OSError:
        config = None
    try:
        if mark is not None and mark.get('why') == 'repair' and exists(laptop, RUN, ALIVE):
            end_repair(laptop, config, mark)
        if config is not None and has_new_helper(config):
            take_new_helper(laptop, config, dead, alive)
    finally:
        if config is not None:
            os.close(config)


def signs_of_life(laptop):
    """(dead, alive). Only a change of the alive file's time counts, held against the time since the computer started and
    kept in /run between looks. Dead: none for DEAD seconds; a hand-over that comes or goes starts the count again. Alive:
    there was one in the last DEAD seconds. Neither: it cannot be told yet."""
    seen, now = read_json(laptop, RUN, SEEN) or {}, laptop.now()
    new = {}
    for name, time_ in (('alive', changed(laptop, RUN, ALIVE)), ('mark', changed(laptop, PLACE, HAND_OVER))):
        before = seen.get(name)
        new[name] = before if before and before[0] == time_ else [time_, now]  # [its time, since when]
    if new != seen:
        write(laptop, RUN, SEEN, as_json(new))
    (sign, since), (_, mark_since) = new['alive'], new['mark']
    return now - max(since, mark_since, SLOW_START) >= DEAD, sign is not None and now - since < DEAD


def put_last_working_back(laptop, mark):
    """The helper put back finds an update's mark as "started": it goes back when the update had begun, and else ends it
    with nothing changed. A repair's mark goes, as nothing is left to end. Either is done before that helper starts,
    which may be at once; and after it is in place, as a power cut must not leave the new one there with "putBack"."""
    say('The new helper does not work: putting the last working one back')

    def leave_mark(in_place):
        if not in_place:
            return  # tried again after another DEAD seconds
        if mark.get('why') == 'repair':
            remove(laptop, PLACE, HAND_OVER)
        else:
            write(laptop, PLACE, HAND_OVER, as_json({**mark, 'started': True, 'putBack': True}))
    try:
        files = last_working(laptop)
    except OSError as e:
        say(f'There is no last working helper to put back: {e}')
        files = {}
    try:
        ready = make_ready(laptop, files)
    except OSError:  # a full disk
        try:
            ready = [link_beside(laptop, LAST_WORKING, place_of(name), name) for name in files]
        except OSError as e:
            say(f'It cannot be put back yet: {e}')
            return
    restart_with(laptop, ready, leave_mark)


def end_repair(laptop, config, mark):
    """A repair's mark goes once a helper is alive after it, on a full disk too: no request is taken before. When the power
    went before the fetched one was in place, that is the one before: new-helper/ is still there then, and is taken again."""
    if mark.get('helper') == fingerprint(laptop):
        say(f"The fetched helper of Codename: Kaiju {mark.get('to')} works")
        if not mark.get('wasAlive'):
            try:
                keep_as_last_working(laptop)
            except OSError as e:
                say(f'It could not be kept as the last working one: {e}')
        if config is not None:
            empty(config)  # still there when the power went after the fetched one was in place
    remove(laptop, PLACE, HAND_OVER)


def take_new_helper(laptop, config, dead, alive):
    """Puts in the helper in new-helper/. That goes once the helper is in place, with the mark there before: the helper
    takes no request while it finds one of the two. One that is refused goes at once; a good one stays for the next
    look only while the helper in place is not alive, so no request ever waits for it. One that could not be swapped in goes
    too: it would stop and start the helper every minute. Codename: Kaiju fetches it again when the helper stays silent."""
    try:
        try:
            number, ready = leave_repair_mark(laptop, config, dead, alive)
        except (NotYet, OSError) as e:  # an OSError: a full disk
            if alive:
                raise Refused(e) from e
            say(f'A helper Codename: Kaiju fetched is not put in yet: {e}')
            return
    except Refused as e:
        say(f'A helper Codename: Kaiju fetched was not put in: {e}')
        empty(config)
        return
    say(f'Putting in the helper of Codename: Kaiju {number}, which Codename: Kaiju fetched')
    restart_with(laptop, ready, lambda _: empty(config))


def leave_repair_mark(laptop, config, dead, alive):
    """(Version number, what make_ready made ready) of the helper in new-helper/, with everything left as the next helper
    or look must find it. Only a helper that is alive becomes the last working one here."""
    program, number = checked(laptop, config)
    mark = read_json(laptop, PLACE, HAND_OVER)
    update = mark is not None and mark.get('why') != 'repair'  # what a repair that was cut off left is done again
    if (update or exists(laptop, PLACE, BEGUN)) and not dead:
        raise NotYet('an update is under way')
    files = {PROGRAM: program}
    if not alive:  # its service file may be what is broken
        with contextlib.suppress(OSError):
            files = {**last_working(laptop), **files}
    ready = make_ready(laptop, files)
    try:
        if update:  # the helper put back is dead too: this one ends the update, and is the one it puts back then
            write(laptop, LAST_WORKING, PROGRAM, program)
            return number, ready
        if alive:
            keep_as_last_working(laptop)
        write(laptop, PLACE, HAND_OVER, as_json({
            'from': running_version(laptop), 'to': number, 'why': 'repair', 'started': False,
            'wasAlive': alive or (mark or {}).get('wasAlive') is True, 'helper': sha256(program),
            'when': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(laptop.wall_clock()))}))
    except OSError:
        not_ready(ready)
        raise
    return number, ready


def checked(laptop, config):
    """(program, Version number) of the helper in new-helper/, when it may be put in."""
    try:
        folder = os.open(NEW_HELPER, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=config)
        try:
            files = {name: read_outside(folder, name, limit) for name, limit in LIMITS.items()}
        finally:
            os.close(folder)
    except OSError as e:
        raise Refused(f'it could not be read ({e})') from e
    if not signed(files[VERSION_FILE], files[SIGNATURE_FILE]):
        with tempfile.TemporaryFile() as f:  # an OSError here: the disk is full, so nothing could be checked
            f.write(files[VERSION_FILE])
        raise Refused('its Version file is not signed by the owner')
    try:
        version = json.loads(files[VERSION_FILE])
        number, helper = version['version'], version['helper']
        new = order(number)
    except (ValueError, KeyError, TypeError) as e:
        raise Refused('its Version file names no Version and helper') from e
    if helper != sha256(files[PROGRAM]):
        raise Refused('it does not match its fingerprint in the Version file')
    try:
        runs = running_version(laptop)
        old = order(runs)
    except (ValueError, TypeError) as e:
        raise Refused('the computer does not say which Version runs') from e
    if new < old:
        raise Refused(f'{number} is older than {runs}, which runs')
    if '-test.' in number and '-test.' not in runs:
        raise Refused(f"{number} is a Test Version's")
    return files[PROGRAM], number


def order(number):
    """A Version's number to compare by: a Test Version comes before its Version."""
    found = NUMBER.fullmatch(number)
    if not found:
        raise ValueError(f'{number} is no Version')
    *base, test = found.groups()
    return [int(n) for n in base], float('inf') if test is None else int(test)


def running_version(laptop):
    version = read_json(laptop, f'{PLACE}/now', VERSION_FILE)
    if version is None:  # the power went while the helper was replacing now/
        version = read_json(laptop, f'{PLACE}/.now.new', VERSION_FILE) or {}
    return version.get('version')


def sha256(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def fingerprint(laptop):
    """Of the helper's program in place; '' without one."""
    try:
        return sha256(read(laptop, PLACE, PROGRAM))
    except OSError:
        return ''


def last_working(laptop):
    return {PROGRAM: read(laptop, LAST_WORKING, PROGRAM), UNIT: read(laptop, LAST_WORKING, UNIT)}


def keep_as_last_working(laptop):
    """The helper now in place, and its service file, as the ones to come back to."""
    for name in (UNIT, PROGRAM):
        data = read(laptop, place_of(name), name)
        try:
            write(laptop, LAST_WORKING, name, data)
        except OSError:  # a full disk
            swap(*link_beside(laptop, place_of(name), LAST_WORKING, name))


def place_of(name):
    return UNIT_PLACE if name == UNIT else PLACE


def make_ready(laptop, files):
    """Writes the program and service file in `files` beside the ones in place, so that only renames are left for when the
    helper is stopped: [(new, its place), ...]. One that is in place already is passed over."""
    ready = []
    try:
        for name, data in files.items():
            with contextlib.suppress(OSError):
                if read(laptop, place_of(name), name) == data:
                    continue
            ready.append(write_beside(laptop, place_of(name), name, data))
    except OSError:
        not_ready(ready)
        raise
    return ready


def not_ready(ready):
    for new, _ in ready:
        with contextlib.suppress(OSError):
            os.remove(new)


def restart_with(laptop, ready, before_start):
    """Puts what make_ready made ready in place while the helper is stopped, calls `before_start` with whether that went
    well, and starts the helper, whatever went wrong. The alive file goes in between, so one found later is the new
    helper's."""
    write(laptop, RUN, STOPPED, b'')
    systemctl(laptop, 'stop', UNIT)
    try:
        remove(laptop, RUN, ALIVE)
        for new in ready:
            swap(*new)
        in_place = True
    except OSError as e:
        say(f'It could not be put in place: {e}')
        in_place = False
    try:
        before_start(in_place)
    except OSError as e:
        say(f'{HAND_OVER} could not be changed: {e}')
    systemctl(laptop, 'daemon-reload')
    systemctl(laptop, 'enable', UNIT)
    start_helper(laptop)


def start_helper(laptop):
    """When it cannot be started, the next look tries again."""
    if systemctl(laptop, 'start', UNIT):
        remove(laptop, RUN, STOPPED)
        remove(laptop, RUN, SEEN)  # its time to show it works starts now


def systemctl(laptop, *step):
    code, _, errors = laptop.run(['systemctl', *step])
    if code != 0:
        say(f"systemctl {' '.join(step)}: {errors.strip()}")
    return code == 0


def say(words):
    print(words, flush=True)


# --- Files. Root's own, in the computer's folders:
def exists(laptop, place, name):
    return os.path.lexists(os.path.join(laptop.system_path(place), name))


def changed(laptop, place, name):
    try:
        return os.lstat(os.path.join(laptop.system_path(place), name)).st_mtime_ns
    except OSError:
        return None


def read(laptop, place, name):
    with open(os.path.join(laptop.system_path(place), name), 'rb') as f:
        return f.read()


def read_json(laptop, place, name):
    """The file's JSON object; {} when it holds something else; None without the file."""
    try:
        found = json.loads(read(laptop, place, name))
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        return {}
    return found if isinstance(found, dict) else {}


def as_json(value):
    return (json.dumps(value) + '\n').encode()


def write(laptop, place, name, data):
    """Swapped in whole, and on the disk before it is: a power cut leaves the old file or the new one."""
    swap(*write_beside(laptop, place, name, data))


def beside(laptop, place, name):
    """(the place to write a new `name` at, with nothing there; where it goes)."""
    folder = laptop.system_path(place)
    os.makedirs(folder, mode=0o755, exist_ok=True)
    new = os.path.join(folder, f'.{name}.new')
    with contextlib.suppress(FileNotFoundError):  # never written through: it may be a second name of a file in use
        os.unlink(new)
    return new, os.path.join(folder, name)


def write_beside(laptop, place, name, data):
    new, where = beside(laptop, place, name)
    try:
        with open(new, 'xb') as f:
            os.fchmod(f.fileno(), 0o644)
            laptop.chown(f.fileno(), 0, 0)
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
    except OSError:
        not_ready([(new, where)])  # it takes room on a full disk
        raise
    return new, where


def link_beside(laptop, source, place, name):
    """As write_beside, with a second name for the file in `source`, which needs no room on a full disk. Both folders' files
    are only ever replaced, never written through."""
    new, where = beside(laptop, place, name)
    os.link(os.path.join(laptop.system_path(source), name), new)
    return new, where


def swap(new, where):
    """The swap is on the disk too before anything after it."""
    os.replace(new, where)
    folder = os.open(os.path.dirname(where), os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(folder)
    finally:
        os.close(folder)


def remove(laptop, place, name):
    try:
        os.remove(os.path.join(laptop.system_path(place), name))
    except FileNotFoundError:
        pass


# The user's, which Codename: Kaiju's container writes too:
def open_folder(top, *names):
    """A descriptor of <top>/<names...>, with no link followed at any of the names."""
    fd = os.open(top, os.O_RDONLY | os.O_DIRECTORY)
    for name in names:
        try:
            inner = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        finally:
            os.close(fd)
        fd = inner
    return fd


def has_new_helper(config):
    return os.access(NEW_HELPER, os.F_OK, dir_fd=config, follow_symlinks=False)


def read_outside(folder, name, limit):
    """A plain file of at most `limit` bytes in the open folder; OSError for anything else."""
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
    with open(fd, 'rb') as f:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError(f'{name} is not a file')
        data = f.read(limit + 1)
    if len(data) > limit:
        raise OSError(f'{name} is too big')
    return data


def empty(config):
    """Takes new-helper away, whatever it is; a link goes itself, never what it points at."""
    if not has_new_helper(config):
        return
    try:
        if stat.S_ISDIR(os.stat(NEW_HELPER, dir_fd=config, follow_symlinks=False).st_mode):
            shutil.rmtree(f'/proc/self/fd/{config}/{NEW_HELPER}')
        else:
            os.unlink(NEW_HELPER, dir_fd=config)
    except OSError as e:
        say(f'Could not empty {NEW_HELPER}: {e}')


def main(argv, laptop=None):
    if len(argv) == 3 and argv[0] == 'check':
        return check(argv[1], argv[2])
    if len(argv) == 2 and argv[0] == 'look' and os.path.isabs(argv[1]):
        look(laptop or Laptop(), os.path.normpath(argv[1]))
        return 0
    print(USAGE, file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
