// A 7z whose end header is encrypted (with AES) is read with the password, in the three shapes 7-Zip writes:
// AES + LZMA (the header packed), AES alone (`-mhc=off`, the header not packed), and a compressed one. On real
// archives from 7-Zip 26.00 (tests/fixtures/archives/make.sh), through the 7z parser with a fake news server.
// Run: node --import tsx --test tests/unit/encrypted-7z.test.ts
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { download7zEndMetadata, readStreamsInfo } from '../../src/archive/sevenZipParser.ts';
import { startFakeNntp } from '../integration/parity/fake-nntp.mjs';
import { archiveFixture } from './health-nzb.ts';

const servers: Array<{ close(): Promise<void> }> = [];
after(async () => { for (const s of servers) await s.close(); });

/** The fixture's end header read as the health check reads it: the archive posted in 3 articles, the first one in hand. */
async function readEncrypted(fixture: string, password?: string, data: Buffer = archiveFixture(fixture)) {
  const size = Math.ceil(data.length / 3);
  const parts = [0, 1, 2].map(i => data.subarray(i * size, (i + 1) * size));
  const articles = new Map(parts.map((p, i) => [`${fixture}-${i + 1}@fake`, p]));
  const news = await startFakeNntp({ articles });
  servers.push(news);
  const segments = parts.map((p, i) => ({ messageId: `${fixture}-${i + 1}@fake`, bytes: p.length, number: i + 1 }));
  return download7zEndMetadata(parts[0], segments, news.provider(), undefined, password);
}

test('the coder reader reads the coder after one with properties', () => {
  // kPackInfo (pos 0, 1 stream, size 10), then kUnPackInfo: 1 inline folder of 2 coders, AES with 2 bytes of
  // properties, then Copy, bound together.
  const streams = Buffer.from('060001090a00' + '070b0100' + '02' + '2406f10701' + '02aabb' + '0100' + '0100', 'hex');
  assert.deepEqual(readStreamsInfo(streams, 0)?.coders.map(c => c.toString('hex')), ['06f10701', '00']);
});

test('a stored 7z whose header is encrypted and packed is read with the right password', async () => {
  const info = await readEncrypted('encrypted-packed-header.7z', 'secret');
  assert.deepEqual(info?.files.map(f => f.name).sort(), ['Extra01.txt', 'Movie.mkv']);
  assert.equal(info?.compression, 'stored');
  assert.equal(info?.encrypted, true);
  assert.equal(info?.passwordProven, true, 'the header\'s checksum proves the password');
});

test('a stored 7z whose header is encrypted but not packed is read with the right password', async () => {
  const info = await readEncrypted('encrypted-plain-header.7z', 'secret');
  assert.deepEqual(info?.files.map(f => f.name).sort(), ['Extra01.txt', 'Movie.mkv']);
  assert.equal(info?.compression, 'stored');
  assert.equal(info?.encrypted, true);
  assert.equal(info?.passwordProven, true, 'the header\'s checksum proves the password');
});

test('a stored 7z whose data IV holds bytes like a file list\'s start is read with the right password', async () => {
  // encrypted-iv-like-files-info.7z was found by making archives until one's data IV held 05 01 00: kFilesInfo, one
  // file, kEnd, as a file list starts. Its file list follows the streams' end, not those bytes.
  const info = await readEncrypted('encrypted-iv-like-files-info.7z', 'secret');
  assert.deepEqual(info?.files.map(f => f.name).sort(), ['Extra01.txt', 'Movie.mkv']);
  assert.equal(info?.compression, 'stored');
  assert.equal(info?.passwordProven, true);
});

test('a compressed 7z whose header is encrypted is read with the right password, and says compressed', async () => {
  const info = await readEncrypted('encrypted-compressed.7z', 'secret');
  assert.deepEqual(info?.files.map(f => f.name).sort(), ['Extra01.txt', 'Packable.mkv']);
  assert.equal(info?.compression, 'compressed');
  assert.equal(info?.encrypted, true);
  assert.equal(info?.passwordProven, true, 'the header\'s checksum proves the password');
});

/** A 7z number (7zFormat.txt) at `at`: its value and its length. Each top bit set in the first byte adds a byte
 *  (little-endian); the first byte's bits below them are the value's highest. */
function read7zNumber(data: Buffer, at: number): [number, number] {
  const first = data[at];
  let value = 0;
  for (let i = 0, mask = 0x80; i < 8; i++, mask >>= 1) {
    if (!(first & mask)) return [value + (first & (mask - 1)) * 2 ** (8 * i), 1 + i];
    value += data[at + 1 + i] * 2 ** (8 * i);
  }
  return [value, 9];
}

/** 7-Zip's AES key for `password`: SHA-256 over 2^cycles rounds of salt, the password in UTF-16LE and a counter. */
function aesKey(password: string, salt: Buffer, cycles: number): Buffer {
  const hash = createHash('sha256');
  const counter = Buffer.alloc(8);
  for (let i = 0; i < 2 ** cycles; i++) {
    counter.writeBigUInt64LE(BigInt(i));
    hash.update(salt).update(Buffer.from(password, 'utf16le')).update(counter);
  }
  return hash.digest();
}

/**
 * `fixture`, a 7z whose header is encrypted but not packed, with its header's IV changed so that `password`, a
 * wrong one, decrypts the header to a first byte of 0x01, as a header starts: only the header's checksum then shows
 * the password is wrong. Holds for any salt and IV 7-Zip wrote, so for whatever make.sh makes.
 */
function startingAsAHeaderWith(fixture: string, password: string): Buffer {
  const data = Buffer.from(archiveFixture(fixture));
  const endAt = 32 + Number(data.readBigUInt64LE(12));
  const end = data.subarray(endAt, endAt + Number(data.readBigUInt64LE(20)));
  assert.deepEqual([end[0], end[1]], [0x17, 0x06], 'an encoded header, its kPackInfo first');
  const [packPos] = read7zNumber(end, 2);
  const aes = end.indexOf(Buffer.from('06f10701', 'hex'));
  const [, propsSizeLength] = read7zNumber(end, aes + 4);
  const props = aes + 4 + propsSizeLength;
  const saltSize = ((end[props] >> 7) & 1) + (end[props + 1] >> 4);
  const salt = end.subarray(props + 2, props + 2 + saltSize);
  const ivAt = props + 2 + saltSize;
  const key = aesKey(password, salt, end[props] & 0x3f);
  const decipher = createDecipheriv('aes-256-ecb', key, null).setAutoPadding(false);
  const firstBlock = decipher.update(data.subarray(32 + packPos, 32 + packPos + 16));
  end[ivAt] = firstBlock[0] ^ 0x01; // CBC: the first byte is the block's, decrypted, XOR the IV's first byte
  data.writeUInt32LE(crc32(end), 28); // NextHeaderCRC
  data.writeUInt32LE(crc32(data.subarray(12, 32)), 8); // StartHeaderCRC
  return data;
}

test('a wrong password whose decryption starts as a header does is caught by the header\'s checksum', async () => {
  const warn = mock.method(console, 'warn', () => {});
  try {
    const info = await readEncrypted('encrypted-plain-header.7z', 'not-it', startingAsAHeaderWith('encrypted-plain-header.7z', 'not-it'));
    assert.deepEqual(info?.files, []);
    assert.equal(info?.encrypted, true);
    assert.notEqual(info?.passwordProven, true);
    const warnings = warn.mock.calls.map(c => String(c.arguments[0]));
    assert.ok(warnings.some(w => w.includes('Header checksum mismatch')), `the checksum caught it: ${warnings.join(' | ')}`);
  } finally {
    warn.mock.restore();
  }
});

for (const [fixture, password, why] of [
  ['encrypted-packed-header.7z', 'not-it', 'its first byte is not LZMA\'s'],
  ['encrypted-plain-header.7z', undefined, 'no password'],
] as const) {
  test(`an encrypted 7z header is not read with a wrong password or none (${fixture}: ${why})`, async () => {
    const info = await readEncrypted(fixture, password);
    assert.deepEqual(info?.files, []);
    assert.equal(info?.encrypted, true);
    assert.notEqual(info?.passwordProven, true);
  });
}
