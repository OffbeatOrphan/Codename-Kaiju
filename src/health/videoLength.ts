/**
 * A video's length from its first bytes: read before the health check samples segments, so a Source clearly
 * shorter than the title goes last in the hunt (walk.ts): a Matroska file's Info (TimecodeScale, Duration) and an
 * MP4's `mvhd`. Undefined when the bytes do not give
 * it: an MP4 with its `moov` at the end, an Info with no Duration, a Cluster before the Info, another container, or
 * bytes cut short. An unknown length never counts against a Source.
 */

const SEGMENT = 0x18538067, INFO = 0x1549a966, SCALE = 0x2ad7b1, DURATION = 0x4489, CLUSTER = 0x1f43b675;
const EBML = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
const FTYP = Buffer.from('ftyp');

/** How far into an archive's first bytes the video may start: past the archive's own headers (a RAR's file header,
 *  a 7z's 32-byte start header). */
const ARCHIVE_HEADERS_MOST = 16 * 1024;

class CutShort extends Error {}

/** (value, next position) of an EBML number: an id keeps its length marker, a size does not. A size of all ones is
 *  null (unknown). */
function vint(data: Buffer, at: number, marker: boolean): [number | null, number] {
  if (at >= data.length) throw new CutShort();
  const first = data[at];
  const length = first === 0 ? 9 : 8 - Math.floor(Math.log2(first));
  if (length > 8 || at + length > data.length) throw new CutShort();
  // A size leaves its length marker out: the first byte's bits below it, then the bytes after.
  let value = marker ? first : first & ((1 << (8 - length)) - 1);
  let allOnes = value === (1 << (8 - length)) - 1;
  for (let i = 1; i < length; i++) {
    value = value * 256 + data[at + i];
    allOnes &&= data[at + i] === 0xff;
  }
  if (marker) return [value, at + length];
  return [allOnes ? null : value, at + length];
}

function matroska(data: Buffer): number | undefined {
  let at = 0;
  let scale = 1_000_000;
  while (at < data.length) {
    const [name, afterName] = vint(data, at, true);
    const [size, afterSize] = vint(data, afterName, false);
    at = afterSize;
    if (name === SEGMENT) continue; // its children follow
    if (name === CLUSTER || size === null) return undefined; // the video itself: no Info before it
    if (name !== INFO) { at += size; continue; }
    const end = at + size;
    if (end > data.length) return undefined;
    let duration: number | undefined;
    while (at < end) {
      const [child, c1] = vint(data, at, true);
      const [len, c2] = vint(data, c1, false);
      if (len === null || c2 + len > end) return undefined;
      const value = data.subarray(c2, c2 + len);
      if (child === SCALE) scale = value.readUIntBE(0, Math.min(6, len) || 1);
      else if (child === DURATION) duration = len === 4 ? value.readFloatBE(0) : len === 8 ? value.readDoubleBE(0) : undefined;
      at = c2 + len;
    }
    return duration !== undefined ? duration * scale / 1e9 : undefined;
  }
  return undefined;
}

/** Each MP4 box from `at`: its name, the start of its content, its end (which may be past the data). */
function* boxes(data: Buffer, at: number, end: number): Generator<[string, number, number]> {
  while (at + 8 <= Math.min(end, data.length)) {
    let size = data.readUInt32BE(at);
    let head = 8;
    const name = data.toString('latin1', at + 4, at + 8);
    if (size === 1) {
      if (at + 16 > data.length) return;
      size = Number(data.readBigUInt64BE(at + 8));
      head = 16;
    }
    if (size < head) return; // 0: to the end of the file
    yield [name, at + head, at + size];
    at += size;
  }
}

function mp4(data: Buffer): number | undefined {
  for (const [name, start, end] of boxes(data, 0, data.length)) {
    if (name !== 'moov') continue;
    let length: number | undefined;
    for (const [child, at] of boxes(data, start, end)) {
      if (child === 'mvex') return undefined; // in fragments: mvhd does not give the whole length
      if (child !== 'mvhd') continue;
      if (data[at] === 1) length = Number(data.readBigUInt64BE(at + 24)) / data.readUInt32BE(at + 20);
      else length = data.readUInt32BE(at + 16) / data.readUInt32BE(at + 12);
    }
    return length;
  }
  return undefined;
}

/** The video's length in seconds (one decimal) from its first bytes, `data` starting at the file's first byte; undefined
 *  when they do not give it. */
export function videoLengthOf(data: Buffer): number | undefined {
  let length: number | undefined;
  try {
    length = data.subarray(0, 4).equals(EBML) ? matroska(data) : data.subarray(4, 8).equals(FTYP) ? mp4(data) : undefined;
  } catch {
    return undefined; // cut short, or no such file
  }
  return length !== undefined && Number.isFinite(length) && length > 0 ? Math.round(length * 10) / 10 : undefined;
}

/** The length of the video a stored archive holds first, from the archive's first bytes: the video starts past the
 *  archive's own headers, within its first 16 KiB. Undefined when no Matroska or MP4 start is found there, or it gives
 *  no length. */
export function videoLengthInArchive(data: Buffer): number | undefined {
  const window = data.subarray(0, ARCHIVE_HEADERS_MOST + 8);
  for (let at = window.indexOf(EBML); at >= 0; at = window.indexOf(EBML, at + 1)) {
    const length = videoLengthOf(data.subarray(at));
    if (length !== undefined) return length;
  }
  for (let at = window.indexOf(FTYP, 4); at >= 4; at = window.indexOf(FTYP, at + 1)) {
    const length = videoLengthOf(data.subarray(at - 4));
    if (length !== undefined) return length;
  }
  return undefined;
}
