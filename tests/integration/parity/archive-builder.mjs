// Pure-JS archive builders and fixture helpers for Yamata Reactor parity tests.
// Produces valid stored RAR4, RAR5 (normal + scrambled obfuscated), 7z (single + split .7z.001),
// .001 split files, and multi-part yEnc NZB postings against fake-nntp.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { mkvHead } from './fake-video.mjs';
import { shuffled } from './fake-nntp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARCHIVES_DIR = path.resolve(HERE, '../../fixtures/archives');

const RAR4_SIG = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]);
const RAR5_SIG = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]);
const SEVENZ_SIG = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]);

const xmlEscape = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Read a real-tool archive fixture from tests/fixtures/archives (or A4_APP_ROOT/fixtures/archives). */
export function fixtureBytes(name) {
  const dir = process.env.A4_APP_ROOT ? path.join(process.env.A4_APP_ROOT, 'fixtures', 'archives') : ARCHIVES_DIR;
  return fs.readFileSync(path.join(dir, name));
}

/**
 * Deterministic Matroska film bytes of exact `size` with a valid EBML/Duration header (`durationSec`)
 * followed by non-zero PRNG bytes seeded by `seed` so every offset slice is unique.
 */
export function makeFilm(seed, size = 12_000, durationSec = 5400) {
  const head = mkvHead(durationSec, { filler: 0 });
  if (size <= head.length) return head.subarray(0, size);
  const tail = Buffer.alloc(size - head.length);
  let x = (seed >>> 0) || 7;
  for (let i = 0; i < tail.length; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    tail[i] = ((x >>> 16) & 0xff) || 1;
  }
  return Buffer.concat([head, tail]);
}

/**
 * Post `files` (`[{ name, data }]`) to `news.articles` as multi-part yEnc segments and return NZB XML.
 * `omitArticles`: optional Set of `<fileIndex>:<segmentNumber>` (1-based) to leave out of the news server.
 */
export function postNzb({ news, tag, files, partSize = 1000, password, omitArticles }) {
  const total = files.length;
  const xmlFiles = files.map((file, fi) => {
    const data = Buffer.from(file.data);
    const segments = [];
    const segCount = Math.max(1, Math.ceil(data.length / partSize));
    for (let s = 0; s < segCount; s++) {
      const offset = s * partSize;
      const chunk = data.subarray(offset, Math.min(data.length, offset + partSize));
      const number = s + 1;
      const id = `${tag}-f${fi}-s${number}@parity`;
      if (!omitArticles?.has(`${fi}:${number}`)) {
        news.articles.set(id, { data: chunk, offset, fileSize: data.length, part: number, name: file.name });
      }
      segments.push(`<segment bytes="${chunk.length + 30}" number="${number}">${id}</segment>`);
    }
    const subject = `[${fi + 1}/${total}] - "${file.name}" yEnc (1/${segCount})`;
    return `<file poster="poster@parity" date="1700000000" subject="${xmlEscape(subject)}">` +
      `<groups><group>alt.binaries.parity</group></groups><segments>${segments.join('')}</segments></file>`;
  });
  const head = password
    ? `<head><meta type="password">${xmlEscape(password)}</meta></head>\n`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>\n<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">\n${head}${xmlFiles.join('\n')}\n</nzb>\n`;
}

/** Split one video buffer into `.001`, `.002`, ... parts. */
export function buildSplitParts(name, data, volumeSize = 3500) {
  const buf = Buffer.from(data);
  const parts = [];
  for (let offset = 0, idx = 1; offset < buf.length; offset += volumeSize, idx++) {
    parts.push({
      name: `${name}.${String(idx).padStart(3, '0')}`,
      data: buf.subarray(offset, Math.min(buf.length, offset + volumeSize)),
    });
  }
  return parts;
}

function u16le(n) { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; }
function u32le(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; }
function u64le(n) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; }

function vint(n) {
  const out = [];
  let v = BigInt(n);
  while (v > 0x7fn) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function rar5Block(content) {
  const sized = Buffer.concat([vint(content.length), content]);
  return Buffer.concat([u32le(crc32(sized)), sized]);
}

function rar4Block(kind, flags, rest) {
  const size = 7 + rest.length;
  const head = Buffer.concat([Buffer.from([kind]), u16le(flags), u16le(size), rest]);
  const sum = u32le(crc32(head));
  return Buffer.concat([sum.subarray(0, 2), head]);
}

/**
 * Build stored multi-volume RAR4 (`.rar`, `.r00`, `.r01`, ...) holding one file `name` with `data`.
 */
export function buildRar4Volumes({ baseName, name, data, volumeSize = 3500 }) {
  const buf = Buffer.from(data);
  const nameBytes = Buffer.from(name, 'utf8');
  const chunks = [];
  for (let off = 0; off < buf.length; off += volumeSize) {
    chunks.push(buf.subarray(off, Math.min(buf.length, off + volumeSize)));
  }
  return chunks.map((chunk, v) => {
    const more = v + 1 < chunks.length;
    const multi = chunks.length > 1;
    const mainFlags = (multi ? 0x0001 : 0) | (v === 0 ? 0x0100 : 0);
    const fileFlags = 0x8000 | (v > 0 ? 0x0001 : 0) | (more ? 0x0002 : 0);
    const fileBody = Buffer.concat([
      u32le(chunk.length),
      u32le(buf.length),
      Buffer.from([3]),
      Buffer.alloc(8),
      Buffer.from([29, 0x30]),
      u16le(nameBytes.length),
      Buffer.alloc(4),
      nameBytes,
    ]);
    const volume = Buffer.concat([
      RAR4_SIG,
      rar4Block(0x73, mainFlags, Buffer.alloc(6)),
      rar4Block(0x74, fileFlags, fileBody),
      chunk,
      rar4Block(0x7b, (more ? 1 : 0) | 8, u16le(v)),
    ]);
    const volName = v === 0 ? `${baseName}.rar` : `${baseName}.r${String(v - 1).padStart(2, '0')}`;
    return { name: volName, data: volume };
  });
}

/**
 * Build a stored RAR5 multi-volume archive for one file (optionally scrambled with obfuscated
 * numeric filenames `.10`, `.11`, ... in deterministic shuffled volume order).
 */
export function buildRar5Volumes({ baseName, name, data, volumeSize = 3500, scramble = false, seed = 11 }) {
  const buf = Buffer.from(data);
  const nameBytes = Buffer.from(name, 'utf8');
  const chunks = [];
  for (let off = 0; off < buf.length; off += volumeSize) {
    chunks.push(buf.subarray(off, Math.min(buf.length, off + volumeSize)));
  }
  const vols = chunks.map((chunk, v) => {
    const more = v + 1 < chunks.length;
    const multi = chunks.length > 1;
    const archiveFlags = (multi ? 1 : 0) | (v > 0 ? 2 : 0);
    const main = Buffer.concat([vint(1), vint(0), vint(archiveFlags), ...(v > 0 ? [vint(v)] : [])]);
    const fileFlags = 0x02 | (v > 0 ? 0x08 : 0) | (more ? 0x10 : 0);
    const file = Buffer.concat([
      vint(2), vint(fileFlags), vint(chunk.length),
      vint(0), vint(buf.length), vint(0), vint(0), vint(0),
      vint(nameBytes.length), nameBytes,
    ]);
    const end = Buffer.concat([vint(5), vint(0), vint(more ? 1 : 0)]);
    const volume = Buffer.concat([RAR5_SIG, rar5Block(main), rar5Block(file), chunk, rar5Block(end)]);
    return { volume: v, data: volume };
  });
  if (scramble) {
    const order = shuffled(vols, seed);
    return order.map((item, idx) => ({
      name: `${baseName}.${String(10 + idx).padStart(2, '0')}`,
      data: item.data,
    }));
  }
  return vols.map((item, idx) => ({
    name: vols.length === 1 ? `${baseName}.rar` : `${baseName}.part${idx + 1}.rar`,
    data: item.data,
  }));
}

/**
 * Build a stored single-volume RAR5 archive containing multiple entries (`[{ name, data }]`).
 * Useful for multi-episode packs and extras/bonus directory layouts.
 */
export function buildMultiFileRar5(archiveName, entries) {
  const main = Buffer.concat([vint(1), vint(0), vint(0)]);
  const parts = [RAR5_SIG, rar5Block(main)];
  for (const entry of entries) {
    const data = Buffer.from(entry.data);
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const file = Buffer.concat([
      vint(2), vint(0x02), vint(data.length),
      vint(0), vint(data.length), vint(0), vint(0), vint(0),
      vint(nameBytes.length), nameBytes,
    ]);
    parts.push(rar5Block(file), data);
  }
  parts.push(rar5Block(Buffer.concat([vint(5), vint(0), vint(0)])));
  return [{ name: archiveName, data: Buffer.concat(parts) }];
}

function sevenZipNum(n) {
  if (n < 0x80) return Buffer.from([n]);
  if (n < 0x4000) return Buffer.from([0x80 | (n >> 8), n & 0xff]);
  if (n < 0x200000) return Buffer.from([0xc0 | (n >> 16), n & 0xff, (n >> 8) & 0xff]);
  return Buffer.from([0xe0, n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff]);
}

/**
 * Build a stored 7z archive containing `entries` (`[{ name, data }]`).
 * When `volumeSize > 0`, splits it into `<baseName>.7z.001`, `.7z.002`, ...
 */
export function buildSevenZip({ baseName, entries, volumeSize = 0 }) {
  const packed = Buffer.concat(entries.map(e => Buffer.from(e.data)));
  const count = entries.length;
  const packSizes = Buffer.concat(entries.map(e => sevenZipNum(e.data.length)));
  const folders = Buffer.concat(entries.map(() => Buffer.from([0x01, 0x01, 0x00])));
  const namesBuf = Buffer.concat(entries.map(e => Buffer.concat([Buffer.from(e.name, 'utf16le'), Buffer.from([0, 0])])));
  const header = Buffer.concat([
    Buffer.from([0x01, 0x04]), // kHeader, kMainStreamsInfo
    Buffer.from([0x06, 0x00]), sevenZipNum(count), // kPackInfo, PackPos=0, NumPackStreams
    Buffer.from([0x09]), packSizes, Buffer.from([0x00]), // kSize, ..., kEnd
    Buffer.from([0x07, 0x0b]), sevenZipNum(count), Buffer.from([0x00]), // kUnPackInfo, kFolder, NumFolders, External=0
    folders,
    Buffer.from([0x0c]), packSizes, Buffer.from([0x00]), // kCodersUnPackSize, ..., kEnd
    Buffer.from([0x00]), // kEnd (MainStreamsInfo)
    Buffer.from([0x05]), sevenZipNum(count), // kFilesInfo, NumFiles
    Buffer.from([0x11]), sevenZipNum(1 + namesBuf.length), Buffer.from([0x00]), namesBuf, // kName
    Buffer.from([0x00, 0x00]), // kEnd (FilesInfo), kEnd (Header)
  ]);
  const startHeader = Buffer.concat([u64le(packed.length), u64le(header.length), u32le(crc32(header))]);
  const archive = Buffer.concat([
    SEVENZ_SIG,
    Buffer.from([0x00, 0x04]),
    u32le(crc32(startHeader)),
    startHeader,
    packed,
    header,
  ]);
  if (volumeSize > 0) {
    return buildSplitParts(`${baseName}.7z`, archive, volumeSize);
  }
  return [{ name: `${baseName}.7z`, data: archive }];
}
