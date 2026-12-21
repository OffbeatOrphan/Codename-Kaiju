"""The publishing workflow's script: everything `.github/workflows/publish-version.yml` does
but check out, build and push the image. The workflow runs on the owner's Version tag and on a Release being published.

    python3 release/publishversion.py tag       # on a tag, before the build: refuse it, or say what to build
    python3 release/publishversion.py draft     # on a tag, after the push: the draft Release, with its written notes
                                                # (release/notes), the Installer's program and the rescue program
    python3 release/publishversion.py publish   # on a Release published: the Version's number on the same image

It reads the workflow's own env (GITHUB_REF_NAME, GITHUB_SHA, GITHUB_ACTOR, ...), talks to GitHub through `gh` and to
the registry through `docker buildx imagetools`, and writes step outputs to GITHUB_OUTPUT. Standard library only: it
runs on GitHub's runner and on a computer, where `test_publishversion.py` drives it with a fake GitHub.
Only the repo's owner publishes a Version: the workflow runs for nobody else.
"""
import argparse
import base64
import json
import os
import re
import runpy
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # python3 -I leaves it off sys.path
import versionfile  # noqa: E402  (the Version file's format, its one home)

ROOT = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
IMAGE = versionfile.IMAGE  # where a Version's Codename: Kaiju image is pushed
COMPOSE_FILE = versionfile.PARTS['compose']  # the Version's compose file, made from the development one (the repo's own)
# The Installer's program, also the Kaiju Version Helper, and the rescue program: shipped on
# each Version's Release from the tagged commit's installer/
PROGRAM_FILE, RESCUE_FILE = versionfile.PARTS['helper'], versionfile.PARTS['rescue']

NOTES = os.path.join('release', 'notes')  # each Version's written notes, <X.Y.Z>.md
INSTALL_PLACE, REMOVAL_PLACE = '<!-- install line -->', '<!-- removal line -->'  # where the notes want each line
RESCUE = os.path.join('installer', 'rescue.py')  # the rescue program, with the owner's public keys
ED25519 = bytes.fromhex('302a300506032b6570032100')  # how a public key of the signature's kind starts; 32 bytes follow


class Refused(Exception):
    """A tag or Release that must not make or publish a Version: the sentence says why and what to do."""


class Failed(Exception):
    """GitHub, the registry or the checkout did not give what a Version needs: nothing more is changed."""


def run(argv):
    return subprocess.run(argv, capture_output=True, text=True)


def package_number(root):
    with open(os.path.join(root, 'package.json')) as f:
        return json.load(f)['version']


def version_of_tag(tag, root):
    """(the Version's number, whether it is a Test Version) of the Version tag `tag`, or Refused."""
    m = versionfile.number_of_tag(tag)
    if not m:
        raise Refused(f'{tag} is not a Version tag: a Version is tagged vX.Y.Z or vX.Y.Z-test.N for a Test Version. '
                      'Delete the tag and tag the Version again.')
    number, own = m.group(1), package_number(root)
    if number != own:
        raise Refused(f"{tag} names {number}, but Codename: Kaiju's own number (package.json) is {own}, so the image would say "
                      f"one number and run another. Raise the number in a pull request first, or tag v{own}.")
    return tag[1:], bool(m.group(2))


def github_releases(env, command):
    """Every Release of the repo, drafts too: [{id, tag_name, draft, prerelease, ...}] (GitHub's REST answer)."""
    r = command(['gh', 'api', '--paginate', '--slurp', f"repos/{env['GITHUB_REPOSITORY']}/releases"])
    if r.returncode != 0:
        raise Failed(f'gh could not list the Releases: {r.stderr.strip()}')
    return [rel for page in json.loads(r.stdout) for rel in page]


def refuse_published(number, releases):
    """Refused when Version `number` has a published Release: a number is spent once published."""
    if any(r['tag_name'] == 'v' + number and not r['draft'] for r in releases):
        raise Refused(f'Version {number} is already published, and a published number is never built again, so a '
                      'Version always means one image. Raise the number in a pull request and tag the new one.')


def is_public_key(line):
    try:
        key = base64.b64decode(line, validate=True)
    except ValueError:
        return False
    return len(key) == len(ED25519) + 32 and key.startswith(ED25519)


def refuse_without_keys(root):
    """Refused unless the tagged rescue program holds the owner's main and spare key, each one that can be used: without
    them a computer with this Version would take no later one."""
    path = os.path.join(root, RESCUE)
    keys = runpy.run_path(path)['KEYS'] if os.path.isfile(path) else ()
    if len(set(keys)) < 2 or not all(map(is_public_key, keys)):
        raise Refused(f"the owner's main and spare key are not both in {RESCUE} (KEYS), so a computer with this Version could "
                      'never check the next one. The owner makes them; their public lines go in first.')


def refuse_all_but_the_owner(env):
    """Refused unless the repo's owner pushed the tag or published the Release, and started this run (a re-run too)."""
    owner = env.get('GITHUB_REPOSITORY_OWNER')
    actors = {env.get('GITHUB_ACTOR'), env.get('GITHUB_TRIGGERING_ACTOR') or env.get('GITHUB_ACTOR')}
    if not owner or actors != {owner}:
        raise Refused(f"Only the owner publishes a Version: this run is "
                      f"{' and '.join(sorted(a or 'nobody' for a in actors))}'s, not the repo owner's ({owner}).")


def refuse_another_repo(env):
    """Refused unless this run is in the app's own repo: the workflow's file is in every copy of it."""
    repo = env.get('GITHUB_REPOSITORY')
    if repo != versionfile.REPO:
        raise Refused(f'A Version is made only in {versionfile.REPO}, and this run is in {repo}. Delete the tag here.')


def write_outputs(env, **outputs):
    with open(env['GITHUB_OUTPUT'], 'a') as f:
        for key, value in outputs.items():
            f.write(f'{key}={value}\n')


def candidate(number):
    """The candidate tag the workflow pushes Version `number`'s image under, before its draft is made."""
    return f'{IMAGE}:{number}-candidate'


def version_title(number, test, app='Codename: Kaiju'):
    """A Version's name, at the head of its notes: `Codename: Kaiju 0.2.0-test.1 (Test Version)`. What changed in the app looks
    for that head (ui/src/app/version/Notes.tsx). The Release's title has the colon (`app`)."""
    return f"{app} {number}{' (Test Version)' if test else ''}"


def step_tag(env, root, command):
    number, _ = version_of_tag(env['GITHUB_REF_NAME'], root)
    refuse_without_keys(root)
    written_notes(number, root)
    refuse_published(number, github_releases(env, command))
    write_outputs(env, number=number, candidate=candidate(number))
    print(f'Version {number}: build {candidate(number)}')


def candidate_fingerprint(number, command):
    """Codename: Kaiju's image as the registry gives back its candidate tag: `ghcr.io/offbeatorphan/codename-kaiju@sha256:...`."""
    ref = candidate(number)
    r = command(['docker', 'buildx', 'imagetools', 'inspect', ref, '--format', '{{json .Manifest}}'])
    digest = json.loads(r.stdout).get('digest', '') if r.returncode == 0 and r.stdout.strip() else ''
    if not re.fullmatch(versionfile.DIGEST, digest):
        raise Failed(f'the registry gives no fingerprint for {ref}: {r.stderr.strip() or r.stdout.strip()}')
    return f'{IMAGE}@{digest}'


def _one(pattern, text, what):
    """The one match of `pattern` in the development compose file, or Failed: a changed file is not guessed at."""
    found = list(re.finditer(pattern, text, re.M))
    if len(found) != 1:
        raise Failed(f'the development compose file ({COMPOSE_FILE}) has {len(found)} {what}, not one: teach '
                     'release/publishversion.py its new form')
    return found[0]


def version_compose(dev, number, codename_kaiju):
    """(the Version's compose file, AltMount's image by fingerprint), made from the development compose file `dev`:
    project `codename-kaiju` (the everyday Codename: Kaiju), no build line, its own image and AltMount's by
    fingerprint (AltMount's pin copied: the AltMount the development copy runs), its development header and its development-only
    comment lines (`# dev: ...`) and its blocks (`# dev-block: begin` to `# dev-block: end`) left out, and the rest as it is."""
    name = _one(r'^name: codename-kaiju-dev$', dev, 'lines `name: codename-kaiju-dev`')
    header = dev[:name.start()].splitlines(keepends=True)
    cut = next((i for i, line in enumerate(header) if line.startswith('# This is the development copy')), len(header))
    head = (f"# Codename: Kaiju {number}'s compose file, made by the publishing workflow from the development one:\n"
            "# Codename: Kaiju's and AltMount's images named by fingerprint, exactly the ones this Version's check ran on.\n")
    body = 'name: codename-kaiju' + re.sub(r'(?m)^[ \t]*# dev:.*\n', '', dev[name.end():])
    # what only the development copy runs, between `# dev-block: begin` and `# dev-block: end` (whole lines): never in a Version's
    if len(re.findall(r'(?m)^# dev-block: begin$', body)) != len(re.findall(r'(?m)^# dev-block: end$', body)):
        raise Failed(f'the development compose file ({COMPOSE_FILE}) has a `# dev-block: begin` without its end, or the other way')
    body = re.sub(r'(?ms)^# dev-block: begin\n.*?^# dev-block: end\n', '', body)
    build = _one(r'^[ \t]+build:.*\n', body, 'build lines')
    body = body[:build.start()] + body[build.end():]
    image = _one(r'^([ \t]+image: )codename-kaiju:dev$', body, 'lines `image: codename-kaiju:dev`')
    body = body[:image.start()] + image.group(1) + codename_kaiju + body[image.end():]
    pin = _one(r'^[ \t]+image: (ghcr\.io/kipsilabs/altmount)(?::[\w.-]+)?@(sha256:[0-9a-f]{64})$', body,
               "AltMount images pinned by fingerprint")  # kept as it is: the pin is already by fingerprint
    return head + ''.join(header[:cut]) + body, f'{pin.group(1)}@{pin.group(2)}'


def written_notes(number, root):
    """The notes written for Version `number` (a Test Version has its Version's), or Refused: they are never made from the
    commits or the pull requests."""
    name = os.path.join(NOTES, number.split('-')[0] + '.md')
    try:
        with open(os.path.join(root, name), encoding='utf-8') as f:
            text = f.read().strip()
    except FileNotFoundError:
        text = ''
    if not text:
        raise Refused(f"the tagged commit has no {name}, this Version's written notes. Write them first, then tag it again.")
    if (INSTALL_PLACE in text) != (REMOVAL_PLACE in text):
        raise Refused(f'{name} says where one of the two lines goes but not the other: put both `{INSTALL_PLACE}` (the install '
                      f'line) and `{REMOVAL_PLACE}` (the removal line) in it, or neither, then tag it again.')
    return text


def release_notes(number, test, written, repo):
    """The draft's notes: the Version's name, its written text, and how to install it. When the text says where the two
    lines go (INSTALL_PLACE and REMOVAL_PLACE, both or neither: written_notes), each is put there in its own code box;
    otherwise an Install section with both ends the notes."""
    install, remove = program_lines(repo, versionfile.tag(number))
    if INSTALL_PLACE in written:
        keep = '<!-- INSTALLER LINE: keep it as it is when changing the notes. -->'
        body = (written.replace(INSTALL_PLACE, '\n'.join([keep, '```sh', install, '```']))
                .replace(REMOVAL_PLACE, '\n'.join([keep, '```sh', remove, '```'])))
        return '\n'.join([f'## {version_title(number, test)}', '', body, ''])
    return '\n'.join([f'## {version_title(number, test)}', '', written, '', '### Install', '',
                      installer_lines(repo, versionfile.tag(number)), ''])


def program_lines(repo, tag):
    """The install line and the removal line of Version tag `tag`, each a command alone (installer_lines says why so)."""
    url = f'https://github.com/{repo}/releases/download/{tag}/{PROGRAM_FILE}'
    fetch = f'python3 -I -c "import urllib.request; urllib.request.urlretrieve(\'{url}\', \'{PROGRAM_FILE}\')"'
    return f'{fetch} && sudo python3 -I {PROGRAM_FILE} install {tag}', f'{fetch} && sudo python3 -I {PROGRAM_FILE} remove'


def installer_lines(repo, tag):
    """The install line and the removal line of Version tag `tag`, for its notes: each downloads that
    Version's program from its own Release with Python (on every Ubuntu, and all the program needs) and runs it with
    sudo, so a line installs exactly its Version. -I, as in the helper's service: neither
    part imports anything from the terminal's folder, whatever lies there."""
    install, remove = program_lines(repo, tag)
    return '\n'.join([
        "<!-- INSTALLER LINES: keep both lines as they are when changing the notes. -->",
        'On Linux with Docker already installed, copy this line into a terminal and type your password when asked:', '',
        '```sh', install, '```', '',
        'To remove Codename: Kaiju, copy this line. It keeps `~/codename-kaiju` with your settings, so the install line puts '
        'Codename: Kaiju back as it was:', '',
        '```sh', remove, '```'])


def step_draft(env, root, command):
    number, test = version_of_tag(env['GITHUB_REF_NAME'], root)
    releases = github_releases(env, command)
    refuse_published(number, releases)
    codename_kaiju = candidate_fingerprint(number, command)
    with open(os.path.join(root, COMPOSE_FILE), encoding='utf-8') as f:
        compose, altmount = version_compose(f.read(), number, codename_kaiju)
    commit = env['GITHUB_SHA']
    repo, tag = env['GITHUB_REPOSITORY'], 'v' + number
    notes = release_notes(number, test, written_notes(number, root), repo)
    files = {COMPOSE_FILE: compose.encode()}  # the Release's files: the bytes fingerprinted are the bytes attached
    for name in (PROGRAM_FILE, RESCUE_FILE):
        try:
            with open(os.path.join(root, 'installer', name), 'rb') as f:
                files[name] = f.read()
        except FileNotFoundError:
            raise Failed(f'the tagged commit has no installer/{name}, a program its Release must carry') from None
    place = f'https://api.github.com/repos/{repo}/releases'
    files[versionfile.FILE] = versionfile.text(number, commit, codename_kaiju, altmount, files, place).encode()
    folder = tempfile.mkdtemp(prefix='version-', dir=env.get('RUNNER_TEMP'))
    for name, data in {**files, 'notes.md': notes.encode()}.items():
        with open(os.path.join(folder, name), 'wb') as f:
            f.write(data)
    for old in [r for r in releases if r['tag_name'] == tag and r['draft']]:  # tagging a number again replaces its draft
        r = command(['gh', 'api', '-X', 'DELETE', f"repos/{repo}/releases/{old['id']}"])
        if r.returncode != 0:
            raise Failed(f"gh could not delete the earlier draft of {tag} ({old['id']}): {r.stderr.strip()}")
    r = command(['gh', 'release', 'create', tag, '--repo', repo, '--draft', *(['--prerelease'] if test else []),
                 '--verify-tag', '--title', version_title(number, test, 'Codename: Kaiju'), '--notes-file', os.path.join(folder, 'notes.md'),
                 *(os.path.join(folder, name) for name in files)])
    if r.returncode != 0:
        raise Failed(f'gh could not make the draft Release of {tag}: {r.stderr.strip()}')
    print(f'Version {number}: draft Release made ({codename_kaiju}), with its written notes.')


def published_image(number, env, command):
    """Codename: Kaiju's image named by the published Release's Version file: `ghcr.io/offbeatorphan/codename-kaiju@sha256:...`."""
    tag, name = versionfile.tag(number), versionfile.FILE
    r = command(['gh', 'release', 'download', tag, '--repo', env['GITHUB_REPOSITORY'], '--pattern', name, '--output', '-'])
    if r.returncode != 0:
        raise Failed(f'the Release of {tag} holds no {name} gh can download: {r.stderr.strip()}')
    try:
        v = json.loads(r.stdout)
    except ValueError:
        raise Failed(f'the Release of {tag} holds a {name} that is not JSON') from None
    why = versionfile.fault(v, number)
    if why:
        raise Failed(f'the Release of {tag} holds a {name} that cannot be used: {why}')
    image = v['codename_kaiju']
    if versionfile.FINGERPRINT.match(image).group(1) != IMAGE:
        raise Failed(f"the Release of {tag} holds a {name} whose codename_kaiju ({image}) is not Codename: Kaiju's image in {IMAGE}")
    return image


def step_publish(env, root, command):
    number, _ = version_of_tag(env['GITHUB_REF_NAME'], root)
    image = published_image(number, env, command)
    # --prefer-index=false: a carbon copy, so the number tag names the checked fingerprint itself; buildx's default
    # would wrap the single image in a new index with another fingerprint
    r = command(['docker', 'buildx', 'imagetools', 'create', '--prefer-index=false', '--tag', f'{IMAGE}:{number}', image])
    if r.returncode != 0:
        raise Failed(f'the registry could not tag {image} as {IMAGE}:{number}: {r.stderr.strip()}')
    print(f'Version {number} published: {IMAGE}:{number} is {image}, the image its draft named; nothing was built.')


STEPS = {'tag': step_tag, 'draft': step_draft, 'publish': step_publish}


def main(argv=None, env=None, command=run):
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('step', choices=sorted(STEPS))
    parser.add_argument('--root', default=ROOT, help='the checkout (default: this repo)')
    args = parser.parse_args(argv)
    env = os.environ if env is None else env
    try:
        refuse_another_repo(env)
        refuse_all_but_the_owner(env)
        STEPS[args.step](env, args.root, command)
    except Refused as e:
        print(f'Refused: {e}', file=sys.stderr)
        return 1
    except Failed as e:
        print(f'Failed: {e}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
