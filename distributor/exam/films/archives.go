package films

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"hash/crc32"
	"math"
	"unicode/utf16"
)

const (
	unixFileMode = 0o100644
	postDateUnix = 1767225600 // 2026-01-01T00:00:00Z
	dosTimestamp = (46 << 25) | (1 << 21) | (1 << 16)
	szAESCycles  = 19
)

var (
	rar5Sig = []byte{'R', 'a', 'r', '!', 0x1a, 0x07, 0x01, 0x00}
	rar4Sig = []byte{'R', 'a', 'r', '!', 0x1a, 0x07, 0x00}
	szSig   = []byte{'7', 'z', 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04}
)

type archiveEntry struct {
	name string
	data []byte
}

type archiveSeg struct {
	entryIndex int
	name       string
	data       []byte
	start      int
	length     int
}

func (s archiveSeg) splitBefore() bool { return s.start > 0 }
func (s archiveSeg) splitAfter() bool  { return s.start+s.length < len(s.data) }
func (s archiveSeg) chunk() []byte     { return s.data[s.start : s.start+s.length] }

// Split parts carry the CRC32 of their own chunk; the final part (or unsplit file) carries the full-file CRC32.
func (s archiveSeg) crc32() uint32 {
	if s.splitAfter() {
		return crc32.ChecksumIEEE(s.chunk())
	}
	return crc32.ChecksumIEEE(s.data)
}

func encodeVint(n uint64) []byte {
	var out []byte
	for {
		b := byte(n & 0x7f)
		n >>= 7
		if n != 0 {
			out = append(out, b|0x80)
		} else {
			out = append(out, b)
			return out
		}
	}
}

func rar5Block(htype, hflags uint64, body []byte, hasData bool, dataSize uint64) []byte {
	if hasData {
		hflags |= 0x0002
	}
	var hdr bytes.Buffer
	hdr.Write(encodeVint(htype))
	hdr.Write(encodeVint(hflags))
	if hasData {
		hdr.Write(encodeVint(dataSize))
	}
	hdr.Write(body)

	sizeField := encodeVint(uint64(hdr.Len()))
	crcBuf := make([]byte, 0, len(sizeField)+hdr.Len())
	crcBuf = append(crcBuf, sizeField...)
	crcBuf = append(crcBuf, hdr.Bytes()...)

	out := make([]byte, 4+len(crcBuf))
	binary.LittleEndian.PutUint32(out[:4], crc32.ChecksumIEEE(crcBuf))
	copy(out[4:], crcBuf)
	return out
}

func rar5Volume(segs []archiveSeg, volIndex int, multi, isLast bool) []byte {
	var arcFlags uint64
	if multi {
		arcFlags |= 0x0001
	}
	if volIndex > 0 {
		arcFlags |= 0x0002
	}
	var mainBody bytes.Buffer
	mainBody.Write(encodeVint(arcFlags))
	if volIndex > 0 {
		mainBody.Write(encodeVint(uint64(volIndex)))
	}

	var out bytes.Buffer
	out.Write(rar5Sig)
	out.Write(rar5Block(1, 0, mainBody.Bytes(), false, 0))

	for _, s := range segs {
		name := []byte(s.name)
		var body bytes.Buffer
		body.Write(encodeVint(0x0002 | 0x0004)) // mtime + CRC32 present
		body.Write(encodeVint(uint64(len(s.data))))
		body.Write(encodeVint(unixFileMode))
		var u32 [4]byte
		binary.LittleEndian.PutUint32(u32[:], postDateUnix)
		body.Write(u32[:])
		binary.LittleEndian.PutUint32(u32[:], s.crc32())
		body.Write(u32[:])
		body.Write(encodeVint(0)) // method 0 (store)
		body.Write(encodeVint(1)) // Unix host OS
		body.Write(encodeVint(uint64(len(name))))
		body.Write(name)

		var hflags uint64
		if s.splitBefore() {
			hflags |= 0x0008
		}
		if s.splitAfter() {
			hflags |= 0x0010
		}
		out.Write(rar5Block(2, hflags, body.Bytes(), true, uint64(s.length)))
		out.Write(s.chunk())
	}

	var endFlags uint64
	if multi && !isLast {
		endFlags = 0x0001
	}
	out.Write(rar5Block(5, 0, encodeVint(endFlags), false, 0))
	return out.Bytes()
}

func rar4Block(htype byte, flags uint16, body []byte) []byte {
	tail := make([]byte, 5+len(body))
	tail[0] = htype
	binary.LittleEndian.PutUint16(tail[1:3], flags)
	binary.LittleEndian.PutUint16(tail[3:5], uint16(7+len(body)))
	copy(tail[5:], body)

	out := make([]byte, 2+len(tail))
	binary.LittleEndian.PutUint16(out[:2], uint16(crc32.ChecksumIEEE(tail)&0xffff))
	copy(out[2:], tail)
	return out
}

func rar4Volume(segs []archiveSeg, volIndex int, multi, isLast bool) []byte {
	var mflags uint16
	if multi {
		mflags = 0x0001 | 0x0010
		if volIndex == 0 {
			mflags |= 0x0100
		}
	}
	var out bytes.Buffer
	out.Write(rar4Sig)
	out.Write(rar4Block(0x73, mflags, make([]byte, 6)))

	for _, s := range segs {
		name := []byte(s.name)
		flags := uint16(0x8000)
		if s.splitBefore() {
			flags |= 0x01
		}
		if s.splitAfter() {
			flags |= 0x02
		}
		body := make([]byte, 25+len(name))
		binary.LittleEndian.PutUint32(body[0:4], uint32(s.length))
		binary.LittleEndian.PutUint32(body[4:8], uint32(len(s.data)))
		body[8] = 3 // Unix host OS
		binary.LittleEndian.PutUint32(body[9:13], s.crc32())
		binary.LittleEndian.PutUint32(body[13:17], dosTimestamp)
		body[17] = 29   // RAR 2.9 format
		body[18] = 0x30 // store
		binary.LittleEndian.PutUint16(body[19:21], uint16(len(name)))
		binary.LittleEndian.PutUint32(body[21:25], unixFileMode)
		copy(body[25:], name)

		out.Write(rar4Block(0x74, flags, body))
		out.Write(s.chunk())
	}

	var endFlags uint16
	if multi && !isLast {
		endFlags = 0x0001
	}
	out.Write(rar4Block(0x7b, endFlags, nil))
	return out.Bytes()
}

func splitVolumes(entries []archiveEntry, budgets []int) [][]archiveSeg {
	var vols [][]archiveSeg
	ei, eoff := 0, 0
	for vi := 0; vi <= len(budgets); vi++ {
		left := math.MaxInt
		if vi < len(budgets) {
			left = budgets[vi]
		}
		var segs []archiveSeg
		for ei < len(entries) && left > 0 {
			ent := entries[ei]
			take := min(left, len(ent.data)-eoff)
			segs = append(segs, archiveSeg{
				entryIndex: ei,
				name:       ent.name,
				data:       ent.data,
				start:      eoff,
				length:     take,
			})
			left -= take
			eoff += take
			if eoff >= len(ent.data) {
				ei++
				eoff = 0
			}
		}
		vols = append(vols, segs)
		if ei >= len(entries) {
			break
		}
	}
	return vols
}

// buildRAR builds stored RAR5 or RAR4 volumes and returns both the volume bytes and each entry's volume-edge offsets.
func buildRAR(entries []archiveEntry, numVolumes, pieceSize int, evenAlign bool, format string) ([][]byte, [][]int64) {
	writer := rar5Volume
	if format == "rar4" {
		writer = rar4Volume
	}
	total := 0
	for _, e := range entries {
		total += len(e.data)
	}
	edges := make([][]int64, len(entries))
	if numVolumes <= 1 {
		vols := splitVolumes(entries, nil)
		return [][]byte{writer(vols[0], 0, false, true)}, edges
	}

	volSizeFor := func(budgets []int, idx int) int {
		vols := splitVolumes(entries, budgets)
		return len(writer(vols[idx], idx, true, idx == len(vols)-1))
	}

	overheadGuess := 200 * max(1, len(entries))
	est := float64(total+overheadGuess*numVolumes) / float64(numVolumes)
	var target int
	if evenAlign {
		target = max(pieceSize, int(math.Round(est/float64(pieceSize)))*pieceSize)
		for target > pieceSize && (numVolumes-1)*target >= total+overheadGuess*numVolumes {
			target -= pieceSize
		}
	} else {
		target = int(est) + 1
		if target%pieceSize == 0 {
			target++
		}
	}

	var budgets []int
	budgetSum := 0
	for idx := 0; idx < numVolumes-1; idx++ {
		b := max(1, target-overheadGuess)
		for range 12 {
			tryBudgets := append(append([]int(nil), budgets...), b)
			size := volSizeFor(tryBudgets, idx)
			if size == target {
				break
			}
			b = max(1, b+(target-size))
		}
		if budgetSum+b >= total {
			break
		}
		budgets = append(budgets, b)
		budgetSum += b
	}

	vols := splitVolumes(entries, budgets)
	out := make([][]byte, len(vols))
	for i, segs := range vols {
		out[i] = writer(segs, i, true, i == len(vols)-1)
		for _, s := range segs {
			if s.splitAfter() {
				edges[s.entryIndex] = append(edges[s.entryIndex], int64(s.start+s.length))
			}
		}
	}
	return out, edges
}

func encode7zNumber(n uint64) []byte {
	for i := range 9 {
		if i == 8 || n < (uint64(1)<<(7*i+7)) {
			mask := byte(0xff << (8 - i))
			first := byte(0xff)
			if i < 8 {
				first = mask | byte(n>>(8*i))
			}
			out := make([]byte, 1+i)
			out[0] = first
			for j := range i {
				out[1+j] = byte(n >> (8 * j))
			}
			return out
		}
	}
	panic("unreachable")
}

func utf16LE(s string) []byte {
	u := utf16.Encode([]rune(s))
	out := make([]byte, len(u)*2)
	for i, v := range u {
		binary.LittleEndian.PutUint16(out[2*i:], v)
	}
	return out
}

func derive7zAESKey(password string, cycles int) []byte {
	pw := utf16LE(password)
	h := sha256.New()
	var ctr [8]byte
	rounds := uint64(1) << cycles
	for i := range rounds {
		_, _ = h.Write(pw)
		binary.LittleEndian.PutUint64(ctr[:], i)
		_, _ = h.Write(ctr[:])
	}
	return h.Sum(nil)
}

func build7z(name string, data []byte, password string, seed uint64) ([]byte, error) {
	var packed []byte
	var coder []byte
	if password == "" {
		packed = data
		coder = []byte{0x01, 0x00} // Copy coder
	} else {
		ivSum := sha256.Sum256([]byte(fmt.Sprintf("exam-7z-iv|%d", seed)))
		iv := ivSum[:16]
		padLen := (16 - (len(data) % 16)) % 16
		padded := make([]byte, len(data)+padLen)
		copy(padded, data)

		block, err := aes.NewCipher(derive7zAESKey(password, szAESCycles))
		if err != nil {
			return nil, err
		}
		packed = make([]byte, len(padded))
		cipher.NewCBCEncrypter(block, iv).CryptBlocks(packed, padded)

		props := make([]byte, 0, 2+len(iv))
		props = append(props, szAESCycles|0x40, 0x0f)
		props = append(props, iv...)

		coder = append([]byte{0x24, 0x06, 0xf1, 0x07, 0x01}, encode7zNumber(uint64(len(props)))...)
		coder = append(coder, props...)
	}

	nameBytes := make([]byte, 0, 1+len(name)*2+2)
	nameBytes = append(nameBytes, 0x00)
	nameBytes = append(nameBytes, utf16LE(name)...)
	nameBytes = append(nameBytes, 0x00, 0x00)

	var hdr bytes.Buffer
	hdr.WriteByte(0x01) // kHeader
	hdr.WriteByte(0x04) // kMainStreamsInfo
	hdr.WriteByte(0x06) // kPackInfo
	hdr.Write(encode7zNumber(0))
	hdr.Write(encode7zNumber(1))
	hdr.WriteByte(0x09) // kSize
	hdr.Write(encode7zNumber(uint64(len(packed))))
	hdr.WriteByte(0x00)

	hdr.WriteByte(0x07) // kUnPackInfo
	hdr.WriteByte(0x0b) // kFolder
	hdr.Write(encode7zNumber(1))
	hdr.WriteByte(0x00)
	hdr.Write(encode7zNumber(1))
	hdr.Write(coder)
	hdr.WriteByte(0x0c) // kCodersUnPackSize
	hdr.Write(encode7zNumber(uint64(len(data))))
	hdr.WriteByte(0x0a) // kCRC
	hdr.WriteByte(0x01)
	var crcBuf [4]byte
	binary.LittleEndian.PutUint32(crcBuf[:], crc32.ChecksumIEEE(data))
	hdr.Write(crcBuf[:])
	hdr.WriteByte(0x00) // end UnPackInfo
	hdr.WriteByte(0x00) // end MainStreamsInfo

	hdr.WriteByte(0x05) // kFilesInfo
	hdr.Write(encode7zNumber(1))
	hdr.WriteByte(0x11) // kName
	hdr.Write(encode7zNumber(uint64(len(nameBytes))))
	hdr.Write(nameBytes)
	hdr.WriteByte(0x00) // end FilesInfo
	hdr.WriteByte(0x00) // end Header

	headerBytes := hdr.Bytes()
	var tail [20]byte
	binary.LittleEndian.PutUint64(tail[0:8], uint64(len(packed)))
	binary.LittleEndian.PutUint64(tail[8:16], uint64(len(headerBytes)))
	binary.LittleEndian.PutUint32(tail[16:20], crc32.ChecksumIEEE(headerBytes))

	var startCRC [4]byte
	binary.LittleEndian.PutUint32(startCRC[:], crc32.ChecksumIEEE(tail[:]))

	out := make([]byte, 0, len(szSig)+4+len(tail)+len(packed)+len(headerBytes))
	out = append(out, szSig...)
	out = append(out, startCRC[:]...)
	out = append(out, tail[:]...)
	out = append(out, packed...)
	out = append(out, headerBytes...)
	return out, nil
}
