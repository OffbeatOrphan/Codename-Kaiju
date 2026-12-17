// Package films builds made-up Usenet releases, their NZBs, and an independent byte oracle for the AltMount exam.
package films

import (
	"crypto/sha3"
	"encoding/binary"
)

const oracleChunkSize = 4096

// Valid Matroska EBML header (DocType "matroska") followed by an unknown-size Segment so AltMount accepts the video.
var ebmlPrefix = []byte{
	0x1a, 0x45, 0xdf, 0xa3, 0xa3,
	0x42, 0x86, 0x81, 0x01,
	0x42, 0xf7, 0x81, 0x01,
	0x42, 0xf2, 0x81, 0x04,
	0x42, 0xf3, 0x81, 0x08,
	0x42, 0x82, 0x88, 'm', 'a', 't', 'r', 'o', 's', 'k', 'a',
	0x42, 0x87, 0x81, 0x04,
	0x42, 0x85, 0x81, 0x02,
	0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
}

func oracleChunk(seed, index uint64) []byte {
	var in [16 + 16]byte
	copy(in[:16], "exam-film-oracle")
	binary.LittleEndian.PutUint64(in[16:24], seed)
	binary.LittleEndian.PutUint64(in[24:32], index)

	out := make([]byte, oracleChunkSize)
	h := sha3.NewSHAKE256()
	_, _ = h.Write(in[:])
	_, _ = h.Read(out)
	if index == 0 {
		copy(out, ebmlPrefix)
	}
	return out
}

// ExpectedBytes returns the exact media bytes [offset, offset+length) for seed, independent of any archive or transfer.
func ExpectedBytes(seed uint64, offset, length int64) []byte {
	if offset < 0 || length < 0 {
		panic("films.ExpectedBytes: offset and length must be >= 0")
	}
	if length == 0 {
		return nil
	}
	first := uint64(offset / oracleChunkSize)
	last := uint64((offset + length - 1) / oracleChunkSize)

	out := make([]byte, length)
	var written int64
	for idx := first; idx <= last; idx++ {
		chunk := oracleChunk(seed, idx)
		chunkStart := int64(idx) * oracleChunkSize
		lo := max(int64(0), offset-chunkStart)
		hi := min(int64(oracleChunkSize), offset+length-chunkStart)
		n := copy(out[written:], chunk[lo:hi])
		written += int64(n)
	}
	return out
}
