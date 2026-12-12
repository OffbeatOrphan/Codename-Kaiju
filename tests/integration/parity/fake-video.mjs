// The first bytes of a video file with a known length, for the length read before the health check: a
// Matroska file's EBML header, Segment and Info (TimecodeScale, Duration), or an MP4's ftyp and moov (mvhd), then
// filler for the video itself. Kilobytes, not decodable video. Shared by the unit tests and the play-time world.

/** An EBML element: its id (with its length marker), its size as an 8-byte number, its body. */
function element(id, body) {
  const size = Buffer.alloc(8);
  size.writeBigUInt64BE(BigInt(body.length) | (1n << 56n)); // 8-byte size: marker 0x01 in the first byte
  return Buffer.concat([Buffer.from(id), size, body]);
}

const uint = (n, bytes) => { const b = Buffer.alloc(bytes); b.writeUIntBE(n, 0, bytes); return b; };
const double = n => { const b = Buffer.alloc(8); b.writeDoubleBE(n); return b; };
const float = n => { const b = Buffer.alloc(4); b.writeFloatBE(n); return b; };

/**
 * A Matroska file's first bytes giving `seconds`: EBML header, a Segment of unknown size (as muxers write it while
 * streaming), a SeekHead, a Void, the Info (TimecodeScale 1 ms, Duration in ms as a double, or a float with
 * `{ float: true }`), then a Cluster and `filler` bytes. `{ noDuration: true }`: an Info without a Duration.
 */
export function mkvHead(seconds, { filler = 2000, float: asFloat = false, noDuration = false } = {}) {
  const ebml = element([0x1a, 0x45, 0xdf, 0xa3], Buffer.concat([
    element([0x42, 0x86], uint(1, 1)), element([0x42, 0x82], Buffer.from('matroska')), element([0x42, 0x87], uint(4, 1)),
  ]));
  const seekHead = element([0x11, 0x4d, 0x9b, 0x74], Buffer.alloc(40, 0x01));
  const voidEl = element([0xec], Buffer.alloc(200));
  const info = element([0x15, 0x49, 0xa9, 0x66], Buffer.concat([
    element([0x2a, 0xd7, 0xb1], uint(1_000_000, 3)),
    ...(noDuration ? [] : [element([0x44, 0x89], asFloat ? float(seconds * 1000) : double(seconds * 1000))]),
    element([0x4d, 0x80], Buffer.from('Codename: Kaiju test muxer')),
  ]));
  const cluster = Buffer.concat([Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), Buffer.alloc(filler, 0x5a)]);
  const segment = Buffer.concat([Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), seekHead, voidEl, info, cluster]);
  return Buffer.concat([ebml, segment]);
}

/** An MP4 box. */
const box = (name, ...body) => { const b = Buffer.concat(body); return Buffer.concat([uint(8 + b.length, 4), Buffer.from(name), b]); };

/**
 * An MP4 file's first bytes giving `seconds` (mvhd version 0, timescale 1000). `moovFirst` false puts the mdat first, as
 * a file not made for streaming has it: its first bytes then hold no moov (`filler` bytes of mdat).
 */
export function mp4Head(seconds, { moovFirst = true, filler = 2000 } = {}) {
  const ftyp = box('ftyp', Buffer.from('isom'), uint(512, 4), Buffer.from('isomiso2avc1mp41'));
  const mvhd = box('mvhd', uint(0, 4), uint(0, 4), uint(0, 4), uint(1000, 4), uint(Math.round(seconds * 1000), 4), Buffer.alloc(80));
  const moov = box('moov', mvhd, box('trak', Buffer.alloc(100)));
  const mdat = Buffer.concat([uint(8 + filler + 1_000_000, 4), Buffer.from('mdat'), Buffer.alloc(filler, 0x5a)]);
  return moovFirst ? Buffer.concat([ftyp, moov, mdat]) : Buffer.concat([ftyp, mdat]);
}
