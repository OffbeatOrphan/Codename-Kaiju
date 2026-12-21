"""Scrub a captured NZB into a test fixture.

Kept as captured: the XML layout, file order, subjects (release names, yEnc
counters), dates, groups, segment numbers and byte counts. Scrubbed: message
ids (replaced by `<file>-<segment>@fixture`, so no article can be fetched with
them), posters and the <head> metadata. Trimmed: each file keeps five segments
(the first two, the middle one and the last two), which still hold the first,
middle and last segment the health check samples. A number listed more than once (two postings under one file)
keeps every posting, each with its own id: the first `<file>-<segment>@fixture`, the next `<file>-<segment>.2@fixture`.

Run from the repo root: python3 -I tests/fixtures/nzbs/scrub.py [--whole] <captured.nzb> <fixture.nzb>
`--whole` keeps every segment, for a test of which article numbers an NZB lists; a name ending in `.gz` is
written gzipped (an NZB whole is megabytes).
The fixtures here came from recorded indexer answers, the trimmed ones of 2026-11-20.
"""
import gzip
import re
import sys

SEGMENT = re.compile(r'([ \t]*)<segment bytes="(\d+)" number="(\d+)">[^<]*</segment>\n?')


def keep(numbers):
    ordered = sorted(set(numbers))
    n = len(ordered)
    picks = {0, 1, n // 2, n - 2, n - 1}
    return {ordered[i] for i in picks if 0 <= i < n}


def scrub_file(match, index, whole):
    head, body = match.group(1), match.group(2)
    head = re.sub(r'poster="[^"]*"', 'poster="poster@example.invalid"', head)
    segs = SEGMENT.findall(body)
    unread = len(re.findall(r'<segment\b', body)) - len(segs)
    if unread:  # left out without a word, they would be holes the capture never had
        sys.exit(f'{unread} of {unread + len(segs)} segments of file {index} are not written as '
                 '<segment bytes="…" number="…">: nothing written')
    numbers = [int(num) for _, _, num in segs]
    kept = set(numbers) if whole else keep(numbers)
    seen = {}

    def posting(num):  # the n-th time the file lists this number
        seen[num] = seen.get(num, 0) + 1
        return '' if seen[num] == 1 else f'.{seen[num]}'
    lines = ''.join(
        f'{indent}<segment bytes="{size}" number="{num}">f{index}-{num}{posting(num)}@fixture</segment>\n'
        for indent, size, num in segs if int(num) in kept
    )
    body = re.sub(r'(<segments>\n?)(?:.*?)([ \t]*</segments>)', lambda m: m.group(1) + lines + m.group(2), body, flags=re.S)
    return head + body


def scrub(xml, whole=False):
    xml = re.sub(r'<head>.*?</head>\n?', '', xml, flags=re.S)
    files = re.compile(r'(<file [^>]*>)(.*?</file>)', re.S)
    counter = iter(range(1, 10**6))
    return files.sub(lambda m: scrub_file(m, next(counter), whole), xml)


if __name__ == '__main__':
    args = [a for a in sys.argv[1:] if a != '--whole']
    src, dst = args
    with open(src, encoding='utf-8') as f:
        out = scrub(f.read(), whole=len(args) < len(sys.argv) - 1)
    if dst.endswith('.gz'):
        with open(dst, 'wb') as f:
            f.write(gzip.compress(out.encode('utf-8'), mtime=0))
    else:
        with open(dst, 'w', encoding='utf-8') as f:
            f.write(out)
