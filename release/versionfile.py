"""The Version file's format, its one home: a JSON asset of a Version's GitHub Release,
draft or published, naming the Version's number, its commit and the fingerprint of Codename: Kaiju's image (up to 0.8.0,
which ran AltMount in a second container, of AltMount's too: `altmount`);
also the Release's other files by fingerprint (PARTS) and where to look for Versions from then on (`place`).
Programs already on computers read it, so its fields' meaning never changes. The file's name,
the image's field and the helper's file name are never renamed.

The publishing workflow writes it (`publishversion.py draft`) and reads it back to publish (`publishversion.py publish`);
a check on a Version reads it (`--version`), so do the install and
the Updater (`installer/codename_kaiju.py`, `installer/rescue.py`). Standard library only:
`publishversion.py` imports it on GitHub's runner too.
"""
import hashlib
import json
import re

FILE = 'codename-kaiju-version.json'
# The fields naming the Release's other files, each `sha256:<64 hex>` of its bytes
PARTS = {'compose': 'docker-compose.yml', 'helper': 'codename_kaiju.py', 'rescue': 'rescue.py'}
REPO = 'OffbeatOrphan/Codename-Kaiju'  # where a Version's Release is
IMAGE = 'ghcr.io/offbeatorphan/codename-kaiju'  # where a Version's Codename: Kaiju image is pushed (only by the publishing workflow)
NUMBER = re.compile(r'^(\d+\.\d+\.\d+)(-test\.\d+)?$')  # 0.1.0, or a Test Version's 0.1.0-test.1: (X.Y.Z, -test.N)
DIGEST = r'sha256:[0-9a-f]{64}'  # an image's fingerprint
# An image named by its fingerprint: repository, an optional tag, and the digest (`ghcr.io/x/y:v1@sha256:<64 hex>`)
FINGERPRINT = re.compile(rf'^([a-z0-9][a-z0-9._/-]*?)(?::[\w.-]+)?@({DIGEST})$')  # (repository, digest)


def tag(number):
    """The Git tag of Version `number`: v0.1.0, v0.1.0-test.1."""
    return 'v' + number


def number_of_tag(name):
    """The NUMBER match of the Version tag `name` (v0.1.0, v0.1.0-test.1), or None when it is not one."""
    return NUMBER.match(name[1:]) if name.startswith('v') else None


def fingerprint_of(ref):
    """The fingerprint (`sha256:<64 hex>`, the digest) of an image named by it, or None when `ref` names none."""
    m = FINGERPRINT.match(ref if isinstance(ref, str) else '')
    return m.group(2) if m else None


def fingerprint(data):
    """The fingerprint of a file's bytes, as PARTS' fields hold it."""
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def text(number, commit, codename_kaiju, files, place, altmount=None):
    """The Version file of Version `number`, made at `commit`, its image named by fingerprint. `files`: {name: bytes}
    of the Release's files, holding every one of PARTS; `place`: the address of the Releases list; `altmount`: AltMount's
    image, which only a Version up to 0.8.0 names."""
    parts = {part: fingerprint(files[name]) for part, name in PARTS.items()}
    return json.dumps({'version': number, 'commit': commit, 'codename_kaiju': codename_kaiju,
                       **({'altmount': altmount} if altmount else {}), **parts, 'place': place}, indent=2) + '\n'


def fault(v, number):
    """Why the Version file `v` (its JSON, read) cannot be used for Version `number`, or None."""
    if not isinstance(v, dict):
        return 'it is not a JSON object'
    if v.get('version') != number:
        return f"it names Version {v.get('version')}"
    if not re.fullmatch(r'[0-9a-f]{40}', str(v.get('commit'))):
        return 'its commit is not a commit id'
    for key in ('codename_kaiju', *(['altmount'] if 'altmount' in v else [])):
        if not fingerprint_of(v.get(key)):
            return f'its {key} does not name an image by its fingerprint'
    for part in PARTS:
        if part in v and not re.fullmatch(DIGEST, str(v[part])):
            return f'its {part} is not a fingerprint'
    return None
