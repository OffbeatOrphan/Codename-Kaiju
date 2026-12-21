/**
 * Reading an NZB's text in one pass. An NZB comes from whoever posted it and is read as the stream list opens, so a search
 * made for each of its tags may not go over the same text again: what is missing or far away is looked for once.
 */

/** Where `what` is next in the text. Asked at places that only go forward, it reads each stretch once: what it found (or
 *  that there is none) holds until it is passed. */
export class NextOf {
  private askedFrom = Infinity;
  private at = -1;
  constructor(private readonly text: string, private readonly what: string) {}
  /** The first place at or after `from`, or -1. */
  from(from: number): number {
    if (from < this.askedFrom || (this.at >= 0 && from > this.at)) {
      this.askedFrom = from;
      this.at = this.text.indexOf(this.what, from);
    }
    return this.at;
  }
}

/** The next match of a pattern (with the g flag), likewise. */
class NextMatch {
  private askedFrom = Infinity;
  private match: RegExpExecArray | null = null;
  constructor(private readonly text: string, private readonly pattern: RegExp) {}
  from(from: number): RegExpExecArray | null {
    if (from < this.askedFrom || (this.match && from > this.match.index)) {
      this.askedFrom = from;
      this.pattern.lastIndex = from;
      this.match = this.pattern.exec(this.text);
    }
    return this.match;
  }
}

/** A `<file>` tag with a subject: where the subject stands, as written, and where the text after the tag starts. `bodyEnd`:
 *  where its `</file>` is. */
export interface FileTag { subjectStart: number; subjectEnd: number; rawSubject: string; end: number; bodyEnd: number }

/**
 * The NZB's `<file ... subject="...">` tags in order. With `whole`, only those with a `</file>` after them, and none that
 * stands inside another; without, `bodyEnd` is -1 for a file that never closes.
 */
export function* fileTags(nzb: string, whole: boolean): Generator<FileTag> {
  const tagEnd = new NextOf(nzb, '>');
  const lastEnd = new NextOf(nzb, '>');
  const close = new NextOf(nzb, '</file>');
  const subjects = new NextMatch(nzb, /\bsubject\s*=\s*"/g);
  let next = 0;
  for (const { index } of nzb.matchAll(/<file\b/g)) {
    if (index < next) continue;
    const inTag = index + '<file'.length;
    const subject = subjects.from(inTag);
    if (!subject) return;
    const gt = tagEnd.from(inTag);
    if (gt < 0) return;
    if (subject.index > gt) continue; // this tag has none
    const subjectStart = subject.index + subject[0].length;
    const subjectEnd = nzb.indexOf('"', subjectStart);
    const last = subjectEnd < 0 ? -1 : lastEnd.from(subjectEnd);
    if (last < 0) return;
    const bodyEnd = close.from(last + 1);
    if (whole && bodyEnd < 0) return;
    next = whole ? bodyEnd + '</file>'.length : last + 1;
    yield { subjectStart, subjectEnd, rawSubject: nzb.slice(subjectStart, subjectEnd), end: last + 1, bodyEnd };
  }
}

/** The articles of an NZB's text, by the bytes their tags give: how many bytes those between two places have together. */
export function postedBetween(nzb: string): (from: number, to: number) => number {
  const starts: number[] = [];
  const before: number[] = [0]; // the bytes of the articles before each one, and of all
  const tagEnd = new NextOf(nzb, '>');
  const bytes = new NextMatch(nzb, /\bbytes\s*=\s*"(\d+)"/g);
  let next = 0;
  for (const { index } of nzb.matchAll(/<segment\b/g)) {
    if (index < next) continue;
    const inTag = index + '<segment'.length;
    const given = bytes.from(inTag);
    if (!given) break;
    const gt = tagEnd.from(inTag);
    if (gt >= 0 && given.index > gt) continue;
    next = given.index + given[0].length;
    starts.push(index);
    before.push(before[before.length - 1] + Number(given[1]));
  }
  /** How many articles start before `place`. */
  const countBefore = (place: number): number => {
    let low = 0, high = starts.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (starts[middle] < place) low = middle + 1; else high = middle;
    }
    return low;
  };
  return (from, to) => before[Math.max(countBefore(from), countBefore(to))] - before[countBefore(from)];
}

/** The `<segment ...>id</segment>` tags of a text: the attributes and the id as written. */
export function* segmentTags(text: string): Generator<{ attributes: string; id: string }> {
  const tagEnd = new NextOf(text, '>');
  let next = 0;
  for (const { index } of text.matchAll(/<segment\b/g)) {
    if (index < next) continue;
    const inTag = index + '<segment'.length;
    const gt = tagEnd.from(inTag);
    if (gt < 0) return;
    const idEnd = text.indexOf('<', gt + 1);
    next = gt; // whatever starts before this ">" ends at it too
    if (idEnd < 0 || !text.startsWith('</segment>', idEnd)) continue;
    next = idEnd + '</segment>'.length;
    yield { attributes: text.slice(inTag, gt), id: text.slice(gt + 1, idEnd) };
  }
}

export interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

/** Apply non-overlapping text edits in a single linear pass; returns the original string when empty. */
export function applyEdits(text: string, edits: TextEdit[]): string {
  if (edits.length === 0) return text;
  edits.sort((a, b) => a.start - b.start);
  const chunks: string[] = [];
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start < cursor) continue;
    if (edit.start > cursor) chunks.push(text.slice(cursor, edit.start));
    if (edit.replacement) chunks.push(edit.replacement);
    cursor = edit.end;
  }
  if (cursor < text.length) chunks.push(text.slice(cursor));
  return chunks.join('');
}
