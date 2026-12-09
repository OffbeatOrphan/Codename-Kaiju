"""What a play's step lines say (`[KAIJU-STEP] `, src/utils/stepTiming.ts): the one reader of them for a visit's play.

The play-time scenarios run it on the lines a play wrote (play-time-scenarios.mjs, readPlay), so what
Codename: Kaiju writes and how it is read cannot drift apart.
Standard library only.
"""
import datetime
import json
import re


def parse_ts(s):
    s = s.strip()
    m = re.match(r'(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?', s)
    if not m:
        raise ValueError('bad time: ' + s)
    frac = (m.group(2) or '')[:7]
    d = datetime.datetime.strptime(m.group(1), '%Y-%m-%dT%H:%M:%S')
    if frac:
        d = d.replace(microsecond=int(float('0' + frac) * 1e6))
    return d.replace(tzinfo=datetime.timezone.utc)


# Docker's own timestamp (RFC 3339, nanoseconds) and a space, as `docker logs --timestamps` puts it in a line it split
DOCKER_TS_RE = re.compile(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{9}Z ')


STEP_TAG = re.compile(r'\[[A-Z]+-STEP\] ')  # any word before -STEP


def read_step_lines(text):
    """Codename: Kaiju's step lines in a log (`[KAIJU-STEP] ` and a JSON object) and how many could not be read. Docker
    stores a line over 16 KiB in parts, and `docker logs --timestamps` puts its timestamp before each part, inside the
    JSON: a line that does not read is read again with those timestamps taken out. One that still does not read is
    counted, never silently dropped; the biggest search lines are the ones Docker splits. Lines end at a newline only:
    str.splitlines() also ends one at U+0085 and U+2028, which a release name can hold and JSON leaves as it is."""
    out, unread = [], 0
    for line in text.split('\n'):
        tag = STEP_TAG.search(line)
        if not tag:
            continue
        body = line[tag.end():]
        for attempt in (body, DOCKER_TS_RE.sub('', body)):
            try:
                out.append(json.loads(attempt))
                break
            except ValueError:
                continue
        else:
            unread += 1
    return out, unread


def parse_step_lines(text):
    """The step lines read_step_lines reads, without the count of those it could not."""
    return read_step_lines(text)[0]


def scrub_text(s):
    s = re.sub(r'(?i)((?:api_?key|key|token|password|pass)=)[^&\s"]+', r'\1***', s)
    return re.sub(r'://[^/@\s]+@', '://***@', s)


PLAY_STEPS = ('played', 'play_failed')  # a play's two events, step lines Codename: Kaiju writes


def read_play(text, visit):
    """What Codename: Kaiju's step lines say of one visit's play, the only reading of Codename: Kaiju's log for it:
    {'played_source', 'cause'}, the fields of a visit's play.

    played_source: the release name of the visit's top pick, the first Source Codename: Kaiju tried for the play: the title of
    the first `played` line (its video was served) or `play_failed` line (it failed and the play went on, or showed the
    failure video), whichever comes first. A Head start writes the lines of its prepare before the press, so they
    count as a pressed Play entry's do. None when there is no such line.
    cause: the reason on the first `play_failed` line, in Codename: Kaiju's words; '' when there is none.

    The lines are the visit's from a second before its start on; a line naming another title's
    `ref` is that title's."""
    lo = parse_ts(visit['t_start']) - datetime.timedelta(seconds=1)

    def mine(s):
        try:
            return s.get('step') in PLAY_STEPS and s.get('title') and s.get('ref') in (None, visit.get('id')) \
                and parse_ts(s['t']) >= lo
        except (KeyError, ValueError, AttributeError):
            return False
    lines = [s for s in parse_step_lines(text) if mine(s)]
    failed = next((s for s in lines if s['step'] == 'play_failed'), None)
    return {'played_source': lines[0]['title'] if lines else None,
            'cause': scrub_text(str(failed.get('reason') or '')) if failed else ''}
