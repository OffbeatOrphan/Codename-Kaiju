package films

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"encoding/binary"
	"encoding/xml"
	"fmt"
	"hash/crc32"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestExpectedBytesOracle(t *testing.T) {
	full := ExpectedBytes(42, 0, 10_000)
	if !bytes.HasPrefix(full, ebmlPrefix) {
		t.Fatalf("missing Matroska EBML header")
	}
	if !bytes.Equal(full, ExpectedBytes(42, 0, 10_000)) {
		t.Fatalf("ExpectedBytes is not deterministic")
	}
	if bytes.Equal(full[len(ebmlPrefix):], ExpectedBytes(43, int64(len(ebmlPrefix)), 10_000-int64(len(ebmlPrefix)))) {
		t.Fatalf("different seeds produced identical bytes")
	}

	// Slices straddling 4096-byte oracle chunk boundaries must match the full read.
	for _, tc := range [][2]int64{
		{0, 1},
		{0, 4096},
		{4095, 2},
		{4090, 5000},
		{8191, 1809},
	} {
		got := ExpectedBytes(42, tc[0], tc[1])
		want := full[tc[0] : tc[0]+tc[1]]
		if !bytes.Equal(got, want) {
			t.Fatalf("slice [%d:%d] mismatch", tc[0], tc[0]+tc[1])
		}
	}
}

func TestYencAndDotStuffRoundTrip(t *testing.T) {
	// Explicit dot-stuffing check on lines starting with '.'.
	if got, want := DotStuff([]byte(".first\r\n.second\r\n")), []byte("..first\r\n..second\r\n.\r\n"); !bytes.Equal(got, want) {
		t.Fatalf("DotStuff leading dots: got %q want %q", got, want)
	}

	// Start with 200 bytes of 4 (which yEnc-encodes to '.') so multiple yEnc lines begin with '.'.
	payload := bytes.Repeat([]byte{4}, 200)
	for i := range 256 {
		payload = append(payload, byte(i))
	}
	for range 300 {
		payload = append(payload, 4, 0, '\r', '\n', '=', '.', '\t', ' ')
	}
	fileCRC := crc32.ChecksumIEEE(payload)
	raw := EncodeYencPart(payload, "sample.mkv", 1, 1, 0, int64(len(payload)), &fileCRC)
	if !bytes.Contains(raw, []byte("\r\n.")) {
		t.Fatalf("expected raw yEnc to have a line starting with '.'")
	}
	stuffed := DotStuff(raw)

	if !bytes.HasSuffix(stuffed, []byte("\r\n.\r\n")) {
		t.Fatalf("dot-stuffed body missing NNTP terminator")
	}
	if !bytes.Contains(stuffed, []byte("\r\n..")) {
		t.Fatalf("dot-stuffed body did not double leading '.' lines")
	}
	// No interior line may be a bare ".".
	if bytes.Contains(stuffed[:len(stuffed)-3], []byte("\r\n.\r\n")) {
		t.Fatalf("dot-stuffed body contains unescaped terminator")
	}

	unstuffed, err := unDotStuff(stuffed)
	if err != nil {
		t.Fatalf("unDotStuff: %v", err)
	}
	if !bytes.Equal(unstuffed, raw) {
		t.Fatalf("unDotStuff did not restore raw yEnc")
	}

	decoded, meta, err := decodeYenc(unstuffed)
	if err != nil {
		t.Fatalf("decodeYenc: %v", err)
	}
	if !meta.CRCOK || !meta.SizeOK {
		t.Fatalf("yEnc check failed: %+v", meta)
	}
	if !bytes.Equal(decoded, payload) {
		t.Fatalf("yEnc round-trip payload mismatch")
	}
}

func TestBuildAllKinds(t *testing.T) {
	cases := []struct {
		name string
		spec Spec
	}{
		{
			name: "plain_mkv",
			spec: Spec{Kind: KindPlainMKV, Name: "Copper.Sky.2026.1080p", Seed: 101, MediaSize: 350_000, PieceSize: 64_000},
		},
		{
			name: "rar5_even",
			spec: Spec{Kind: KindRAR5Even, Name: "Iron.Harbor.2026.1080p", Seed: 102, MediaSize: 400_000, NumVolumes: 4, PieceSize: 32_000},
		},
		{
			name: "rar5_odd",
			spec: Spec{Kind: KindRAR5Odd, Name: "Salt.Clock.2026.1080p", Seed: 103, MediaSize: 333_337, NumVolumes: 3, PieceSize: 31_991},
		},
		{
			name: "rar5_season_pack",
			spec: Spec{Kind: KindRAR5SeasonPack, Name: "Glass.Lantern.S01.1080p", Seed: 104, MediaSize: 180_000, NumVolumes: 4, PieceSize: 32_000, EpisodeCount: 3},
		},
		{
			name: "rar5_extras",
			spec: Spec{Kind: KindRAR5Extras, Name: "Paper.Anchor.2026.1080p", Seed: 105, MediaSize: 300_000, NumVolumes: 3, PieceSize: 32_000},
		},
		{
			name: "rar4",
			spec: Spec{Kind: KindRAR4, Name: "Velvet.Rail.2026.1080p", Seed: 106, MediaSize: 360_000, NumVolumes: 3, PieceSize: 32_000},
		},
		{
			name: "7z_plain",
			spec: Spec{Kind: Kind7zPlain, Name: "Quiet.Kiln.2026.1080p", Seed: 107, MediaSize: 250_000, NumVolumes: 1, PieceSize: 32_000},
		},
		{
			name: "7z_password",
			spec: Spec{Kind: Kind7zPassword, Name: "Amber.Bridge.2026.1080p", Seed: 108, MediaSize: 250_000, NumVolumes: 1, PieceSize: 32_000, Password: "exam-password-7z"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rel, err := Build(tc.spec)
			if err != nil {
				t.Fatalf("Build: %v", err)
			}

			// Reassemble every posted file strictly from the dot-stuffed articles written to disk.
			dir := t.TempDir()
			if err := rel.WriteFilms(dir); err != nil {
				t.Fatalf("WriteFilms: %v", err)
			}

			vols := make([][]byte, len(rel.Files))
			for fi, f := range rel.Files {
				var assembled bytes.Buffer
				for pi, mid := range f.MsgIDs {
					wire, err := os.ReadFile(filepath.Join(dir, mid))
					if err != nil {
						t.Fatalf("missing article file %s: %v", mid, err)
					}
					raw, err := unDotStuff(wire)
					if err != nil {
						t.Fatalf("unDotStuff %s: %v", mid, err)
					}
					partBytes, meta, err := decodeYenc(raw)
					if err != nil {
						t.Fatalf("decodeYenc %s: %v", mid, err)
					}
					if !meta.CRCOK || !meta.SizeOK {
						t.Fatalf("yEnc invalid on %s: %+v", mid, meta)
					}
					if meta.Part != pi+1 || meta.Total != len(f.MsgIDs) {
						t.Fatalf("yEnc part/total mismatch on %s: got %d/%d", mid, meta.Part, meta.Total)
					}
					if int(meta.Begin-1) != assembled.Len() {
						t.Fatalf("yEnc begin mismatch on %s: got %d want %d", mid, meta.Begin-1, assembled.Len())
					}
					assembled.Write(partBytes)
				}
				vols[fi] = assembled.Bytes()
				if !bytes.Equal(vols[fi], f.Data) {
					t.Fatalf("file %s reassembly mismatch", f.Filename)
				}
				for _, extra := range f.ExtraMsgIDs {
					if _, err := os.Stat(filepath.Join(dir, extra)); !os.IsNotExist(err) {
						t.Fatalf("extra piece %s should not exist on disk", extra)
					}
				}
			}

			verifyNZB(t, rel)
			verifyExtractedMedia(t, rel, vols)

			switch tc.spec.Kind {
			case KindRAR5Even:
				for i := 0; i < len(vols)-1; i++ {
					if len(vols[i])%tc.spec.PieceSize != 0 {
						t.Fatalf("rar5_even vol %d size %d not a multiple of piece size %d", i, len(vols[i]), tc.spec.PieceSize)
					}
				}
			case KindRAR5Odd:
				for i := 0; i < len(vols)-1; i++ {
					if len(vols[i])%tc.spec.PieceSize == 0 {
						t.Fatalf("rar5_odd vol %d size %d unexpectedly aligned to piece size %d", i, len(vols[i]), tc.spec.PieceSize)
					}
				}
			case KindRAR5Extras:
				if len(rel.Extras) != len(rel.Files) {
					t.Fatalf("rar5_extras want %d extras, got %d", len(rel.Files), len(rel.Extras))
				}
			}
		})
	}
}

func TestMissingPieceOmittedFromArticlesAndDisk(t *testing.T) {
	rel, err := Build(Spec{
		Kind:           KindRAR5Odd,
		Name:           "Broken.Harbor.2026.1080p",
		Seed:           202,
		MediaSize:      300_000,
		NumVolumes:     3,
		PieceSize:      32_000,
		MissingIndices: []int{4},
	})
	if err != nil {
		t.Fatalf("Build: %v", err)
	}
	if len(rel.Missing) != 1 || rel.Missing[0] != rel.Pieces[4] {
		t.Fatalf("unexpected Missing list: %v", rel.Missing)
	}
	if _, ok := rel.Articles[rel.Pieces[4]]; ok {
		t.Fatalf("missing piece still present in Articles")
	}
	dir := t.TempDir()
	if err := rel.WriteFilms(dir); err != nil {
		t.Fatalf("WriteFilms: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, rel.Pieces[4])); !os.IsNotExist(err) {
		t.Fatalf("missing piece was written to disk")
	}
}

type xmlNZB struct {
	Head struct {
		Meta []struct {
			Type string `xml:"type,attr"`
			Text string `xml:",chardata"`
		} `xml:"meta"`
	} `xml:"head"`
	Files []struct {
		Subject  string `xml:"subject,attr"`
		Segments []struct {
			Number int    `xml:"number,attr"`
			Bytes  int    `xml:"bytes,attr"`
			MsgID  string `xml:",chardata"`
		} `xml:"segments>segment"`
	} `xml:"file"`
}

func verifyNZB(t *testing.T, rel *Release) {
	t.Helper()
	var parsed xmlNZB
	if err := xml.Unmarshal(rel.NZB, &parsed); err != nil {
		t.Fatalf("NZB XML parse failed: %v", err)
	}
	if len(parsed.Files) != len(rel.Files) {
		t.Fatalf("NZB file count %d != %d", len(parsed.Files), len(rel.Files))
	}
	for i, xf := range parsed.Files {
		wantTotal := len(rel.Files[i].MsgIDs) + len(rel.Files[i].ExtraMsgIDs)
		if len(xf.Segments) != wantTotal {
			t.Fatalf("file %d segment count %d != %d", i, len(xf.Segments), wantTotal)
		}
		for j, mid := range rel.Files[i].MsgIDs {
			if xf.Segments[j].MsgID != mid || xf.Segments[j].Number != j+1 {
				t.Fatalf("file %d seg %d mismatch: got %+v want %s", i, j, xf.Segments[j], mid)
			}
		}
	}
	if rel.Password != "" {
		found := false
		for _, m := range parsed.Head.Meta {
			if m.Type == "password" && m.Text == rel.Password {
				found = true
			}
		}
		if !found {
			t.Fatalf("NZB missing password meta")
		}
	}
}

func verifyExtractedMedia(t *testing.T, rel *Release, vols [][]byte) {
	t.Helper()
	var extracted map[string][]byte
	var edges map[string][]int64
	var err error

	switch rel.Kind {
	case KindPlainMKV:
		extracted = map[string][]byte{rel.Media[0].Filename: vols[0]}
		edges = map[string][]int64{}
	case KindRAR5Even, KindRAR5Odd, KindRAR5SeasonPack, KindRAR5Extras:
		extracted, edges, err = parseRAR5Volumes(vols)
	case KindRAR4:
		extracted, edges, err = parseRAR4Volumes(vols)
	case Kind7zPlain, Kind7zPassword:
		extracted, err = parse7zArchive(vols[0], rel.Password)
		edges = map[string][]int64{}
	default:
		t.Fatalf("unhandled kind %s", rel.Kind)
	}
	if err != nil {
		t.Fatalf("archive verification failed: %v", err)
	}

	if len(extracted) != len(rel.Media) {
		t.Fatalf("extracted %d files, want %d", len(extracted), len(rel.Media))
	}
	for _, m := range rel.Media {
		got, ok := extracted[m.Filename]
		if !ok {
			t.Fatalf("extracted archive missing %q", m.Filename)
		}
		want := ExpectedBytes(m.Seed, 0, m.Size)
		if !bytes.Equal(got, want) {
			t.Fatalf("extracted %q does not match byte oracle (len=%d want=%d)", m.Filename, len(got), len(want))
		}
		gotEdges := edges[m.Filename]
		if len(gotEdges) != len(m.VolumeEdges) {
			t.Fatalf("%s volume edges mismatch: got %v want %v", m.Filename, gotEdges, m.VolumeEdges)
		}
		for i := range gotEdges {
			if gotEdges[i] != m.VolumeEdges[i] {
				t.Fatalf("%s volume edge %d: got %d want %d", m.Filename, i, gotEdges[i], m.VolumeEdges[i])
			}
		}
	}
}

func readVint(b []byte) (uint64, int, error) {
	var v uint64
	for i := 0; i < len(b) && i < 10; i++ {
		v |= uint64(b[i]&0x7f) << (7 * i)
		if b[i]&0x80 == 0 {
			return v, i + 1, nil
		}
	}
	return 0, 0, fmt.Errorf("truncated vint")
}

func parseRAR5Volumes(vols [][]byte) (map[string][]byte, map[string][]int64, error) {
	files := make(map[string]*bytes.Buffer)
	edges := make(map[string][]int64)
	for vi, vol := range vols {
		if !bytes.HasPrefix(vol, rar5Sig) {
			return nil, nil, fmt.Errorf("vol %d missing RAR5 signature", vi)
		}
		pos := len(rar5Sig)
		for pos < len(vol) {
			if pos+4 > len(vol) {
				return nil, nil, fmt.Errorf("vol %d truncated CRC", vi)
			}
			wantCRC := binary.LittleEndian.Uint32(vol[pos : pos+4])
			pos += 4
			sizeStart := pos
			hdrSize, n, err := readVint(vol[pos:])
			if err != nil {
				return nil, nil, err
			}
			pos += n
			if pos+int(hdrSize) > len(vol) {
				return nil, nil, fmt.Errorf("vol %d truncated header", vi)
			}
			hdr := vol[pos : pos+int(hdrSize)]
			if gotCRC := crc32.ChecksumIEEE(vol[sizeStart : pos+int(hdrSize)]); gotCRC != wantCRC {
				return nil, nil, fmt.Errorf("vol %d header CRC mismatch: %08x != %08x", vi, gotCRC, wantCRC)
			}
			pos += int(hdrSize)

			hpos := 0
			htype, n, err := readVint(hdr[hpos:])
			if err != nil {
				return nil, nil, err
			}
			hpos += n
			hflags, n, err := readVint(hdr[hpos:])
			if err != nil {
				return nil, nil, err
			}
			hpos += n
			var dataSize uint64
			if hflags&0x0002 != 0 {
				dataSize, n, err = readVint(hdr[hpos:])
				if err != nil {
					return nil, nil, err
				}
				hpos += n
			}
			if htype == 2 {
				fileFlags, n, err := readVint(hdr[hpos:])
				if err != nil {
					return nil, nil, err
				}
				hpos += n
				_, n, err = readVint(hdr[hpos:]) // unpSize
				if err != nil {
					return nil, nil, err
				}
				hpos += n
				_, n, err = readVint(hdr[hpos:]) // attrs
				if err != nil {
					return nil, nil, err
				}
				hpos += n
				if fileFlags&0x0002 != 0 {
					hpos += 4 // mtime
				}
				var segCRC uint32
				if fileFlags&0x0004 != 0 {
					segCRC = binary.LittleEndian.Uint32(hdr[hpos : hpos+4])
					hpos += 4
				}
				_, n, err = readVint(hdr[hpos:]) // compInfo
				if err != nil {
					return nil, nil, err
				}
				hpos += n
				_, n, err = readVint(hdr[hpos:]) // hostOS
				if err != nil {
					return nil, nil, err
				}
				hpos += n
				nameLen, n, err := readVint(hdr[hpos:])
				if err != nil {
					return nil, nil, err
				}
				hpos += n
				name := string(hdr[hpos : hpos+int(nameLen)])

				chunk := vol[pos : pos+int(dataSize)]
				pos += int(dataSize)
				buf := files[name]
				if buf == nil {
					buf = &bytes.Buffer{}
					files[name] = buf
				}
				buf.Write(chunk)
				splitAfter := hflags&0x0010 != 0
				if splitAfter {
					if crc32.ChecksumIEEE(chunk) != segCRC {
						return nil, nil, fmt.Errorf("vol %d %s chunk CRC mismatch", vi, name)
					}
					edges[name] = append(edges[name], int64(buf.Len()))
				} else if crc32.ChecksumIEEE(buf.Bytes()) != segCRC {
					return nil, nil, fmt.Errorf("vol %d %s final file CRC mismatch", vi, name)
				}
			} else if htype == 5 {
				break
			}
		}
	}
	out := make(map[string][]byte, len(files))
	for name, buf := range files {
		out[name] = buf.Bytes()
	}
	return out, edges, nil
}

func parseRAR4Volumes(vols [][]byte) (map[string][]byte, map[string][]int64, error) {
	files := make(map[string]*bytes.Buffer)
	edges := make(map[string][]int64)
	for vi, vol := range vols {
		if !bytes.HasPrefix(vol, rar4Sig) {
			return nil, nil, fmt.Errorf("vol %d missing RAR4 signature", vi)
		}
		pos := len(rar4Sig)
		for pos+7 <= len(vol) {
			wantCRC := binary.LittleEndian.Uint16(vol[pos : pos+2])
			htype := vol[pos+2]
			flags := binary.LittleEndian.Uint16(vol[pos+3 : pos+5])
			hsize := int(binary.LittleEndian.Uint16(vol[pos+5 : pos+7]))
			if pos+hsize > len(vol) {
				return nil, nil, fmt.Errorf("vol %d truncated RAR4 header", vi)
			}
			gotCRC := uint16(crc32.ChecksumIEEE(vol[pos+2:pos+hsize]) & 0xffff)
			if gotCRC != wantCRC {
				return nil, nil, fmt.Errorf("vol %d RAR4 CRC mismatch", vi)
			}
			body := vol[pos+7 : pos+hsize]
			pos += hsize

			if htype == 0x74 {
				packSize := int(binary.LittleEndian.Uint32(body[0:4]))
				segCRC := binary.LittleEndian.Uint32(body[9:13])
				nameLen := int(binary.LittleEndian.Uint16(body[19:21]))
				name := string(body[25 : 25+nameLen])
				chunk := vol[pos : pos+packSize]
				pos += packSize

				buf := files[name]
				if buf == nil {
					buf = &bytes.Buffer{}
					files[name] = buf
				}
				buf.Write(chunk)
				splitAfter := flags&0x02 != 0
				if splitAfter {
					if crc32.ChecksumIEEE(chunk) != segCRC {
						return nil, nil, fmt.Errorf("vol %d RAR4 chunk CRC mismatch", vi)
					}
					edges[name] = append(edges[name], int64(buf.Len()))
				} else if crc32.ChecksumIEEE(buf.Bytes()) != segCRC {
					return nil, nil, fmt.Errorf("vol %d RAR4 final CRC mismatch", vi)
				}
			} else if htype == 0x7b {
				break
			}
		}
	}
	out := make(map[string][]byte, len(files))
	for name, buf := range files {
		out[name] = buf.Bytes()
	}
	return out, edges, nil
}

func read7zNumber(b []byte) (uint64, int, error) {
	if len(b) == 0 {
		return 0, 0, fmt.Errorf("empty 7z number")
	}
	first := b[0]
	extra := 0
	for mask := byte(0x80); mask != 0 && (first&mask) != 0; mask >>= 1 {
		extra++
	}
	if 1+extra > len(b) {
		return 0, 0, fmt.Errorf("truncated 7z number")
	}
	var low uint64
	for i := range extra {
		low |= uint64(b[1+i]) << (8 * i)
	}
	if extra == 8 {
		return low, 9, nil
	}
	high := uint64(first & byte((1<<(8-extra))-1))
	return (high << (8 * extra)) | low, 1 + extra, nil
}

func parse7zArchive(arc []byte, password string) (map[string][]byte, error) {
	if len(arc) < 32 || !bytes.HasPrefix(arc, szSig) {
		return nil, fmt.Errorf("invalid 7z signature")
	}
	wantStartCRC := binary.LittleEndian.Uint32(arc[8:12])
	if got := crc32.ChecksumIEEE(arc[12:32]); got != wantStartCRC {
		return nil, fmt.Errorf("7z start header CRC mismatch")
	}
	nextOff := binary.LittleEndian.Uint64(arc[12:20])
	nextSize := binary.LittleEndian.Uint64(arc[20:28])
	nextCRC := binary.LittleEndian.Uint32(arc[28:32])

	packed := arc[32 : 32+nextOff]
	hdr := arc[32+nextOff : 32+nextOff+nextSize]
	if crc32.ChecksumIEEE(hdr) != nextCRC {
		return nil, fmt.Errorf("7z next header CRC mismatch")
	}

	// Walk the minimal stored 7z header we generate: extract coder, unpack size, CRC, and UTF-16LE filename.
	pos := 0
	expect := func(b byte) error {
		if pos >= len(hdr) || hdr[pos] != b {
			return fmt.Errorf("7z header byte at %d: want 0x%02x", pos, b)
		}
		pos++
		return nil
	}
	readNum := func() (uint64, error) {
		v, n, err := read7zNumber(hdr[pos:])
		pos += n
		return v, err
	}
	if err := expect(0x01); err != nil {
		return nil, err
	}
	if err := expect(0x04); err != nil {
		return nil, err
	}
	if err := expect(0x06); err != nil {
		return nil, err
	}
	_, _ = readNum() // packPos
	_, _ = readNum() // numPackStreams
	if err := expect(0x09); err != nil {
		return nil, err
	}
	_, _ = readNum() // packSize
	if err := expect(0x00); err != nil {
		return nil, err
	}
	if err := expect(0x07); err != nil {
		return nil, err
	}
	if err := expect(0x0b); err != nil {
		return nil, err
	}
	_, _ = readNum() // numFolders
	if err := expect(0x00); err != nil {
		return nil, err
	}
	_, _ = readNum() // numCoders
	coderFlags := hdr[pos]
	pos++
	idSize := int(coderFlags & 0x0f)
	coderID := hdr[pos : pos+idSize]
	pos += idSize

	var plain []byte
	if coderFlags&0x20 != 0 {
		propSize, err := readNum()
		if err != nil {
			return nil, err
		}
		props := hdr[pos : pos+int(propSize)]
		pos += int(propSize)
		if !bytes.Equal(coderID, []byte{0x06, 0xf1, 0x07, 0x01}) {
			return nil, fmt.Errorf("unexpected 7z coder %x", coderID)
		}
		cycles := int(props[0] & 0x3f)
		iv := props[2 : 2+16]
		block, err := aes.NewCipher(derive7zAESKey(password, cycles))
		if err != nil {
			return nil, err
		}
		plain = make([]byte, len(packed))
		cipher.NewCBCDecrypter(block, iv).CryptBlocks(plain, packed)
	} else {
		plain = packed
	}

	if err := expect(0x0c); err != nil {
		return nil, err
	}
	unpackSize, err := readNum()
	if err != nil {
		return nil, err
	}
	plain = plain[:unpackSize]

	if err := expect(0x0a); err != nil {
		return nil, err
	}
	if err := expect(0x01); err != nil {
		return nil, err
	}
	wantFileCRC := binary.LittleEndian.Uint32(hdr[pos : pos+4])
	pos += 4
	if crc32.ChecksumIEEE(plain) != wantFileCRC {
		return nil, fmt.Errorf("7z extracted data CRC mismatch")
	}
	if err := expect(0x00); err != nil {
		return nil, err
	}
	if err := expect(0x00); err != nil {
		return nil, err
	}
	if err := expect(0x05); err != nil {
		return nil, err
	}
	_, _ = readNum() // numFiles
	if err := expect(0x11); err != nil {
		return nil, err
	}
	namePropSize, err := readNum()
	if err != nil {
		return nil, err
	}
	rawName := hdr[pos+1 : pos+int(namePropSize)-2] // skip external byte and trailing UTF-16 NUL
	runes := make([]rune, len(rawName)/2)
	for i := range runes {
		runes[i] = rune(binary.LittleEndian.Uint16(rawName[2*i:]))
	}
	return map[string][]byte{string(runes): plain}, nil
}

type yencMeta struct {
	Name        string
	Size        int64
	Part        int
	Total       int
	Line        int
	Begin       int64
	End         int64
	YendSize    int64
	PCRC32      uint32
	HasPCRC32   bool
	CRC32       uint32
	HasCRC32    bool
	ActualCRC32 uint32
	CRCOK       bool
	SizeOK      bool
}

func unDotStuff(stuffed []byte) ([]byte, error) {
	if !bytes.HasSuffix(stuffed, []byte("\r\n.\r\n")) && !bytes.Equal(stuffed, []byte(".\r\n")) {
		return nil, fmt.Errorf("missing NNTP terminator")
	}
	body := stuffed[:len(stuffed)-3]
	out := make([]byte, 0, len(body))
	for len(body) > 0 {
		idx := bytes.Index(body, []byte("\r\n"))
		var line []byte
		if idx < 0 {
			line = body
			body = nil
		} else {
			line = body[:idx+2]
			body = body[idx+2:]
		}
		if len(line) >= 2 && line[0] == '.' && line[1] == '.' {
			line = line[1:]
		}
		out = append(out, line...)
	}
	return out, nil
}

func parseYencKV(line string) map[string]string {
	kv := make(map[string]string)
	if before, after, ok := strings.Cut(line, " name="); ok {
		line = before
		kv["name"] = after
	}
	fields := strings.Fields(line)
	for _, tok := range fields[1:] {
		if k, v, ok := strings.Cut(tok, "="); ok {
			kv[k] = v
		}
	}
	return kv
}

func decodeYenc(raw []byte) ([]byte, yencMeta, error) {
	var meta yencMeta
	var enc bytes.Buffer
	inBody := false

	norm := bytes.ReplaceAll(raw, []byte("\r\n"), []byte("\n"))
	for _, line := range bytes.Split(norm, []byte("\n")) {
		switch {
		case bytes.HasPrefix(line, []byte("=ybegin ")):
			kv := parseYencKV(string(line))
			meta.Name = kv["name"]
			meta.Size, _ = strconv.ParseInt(kv["size"], 10, 64)
			meta.Part, _ = strconv.Atoi(kv["part"])
			meta.Total, _ = strconv.Atoi(kv["total"])
			meta.Line, _ = strconv.Atoi(kv["line"])
			inBody = true
		case bytes.HasPrefix(line, []byte("=ypart ")):
			kv := parseYencKV(string(line))
			meta.Begin, _ = strconv.ParseInt(kv["begin"], 10, 64)
			meta.End, _ = strconv.ParseInt(kv["end"], 10, 64)
		case bytes.HasPrefix(line, []byte("=yend")):
			kv := parseYencKV(string(line))
			if s, ok := kv["size"]; ok {
				meta.YendSize, _ = strconv.ParseInt(s, 10, 64)
			} else {
				meta.YendSize = -1
			}
			if s, ok := kv["pcrc32"]; ok {
				v, err := strconv.ParseUint(s, 16, 32)
				if err != nil {
					return nil, meta, fmt.Errorf("bad pcrc32 %q: %w", s, err)
				}
				meta.PCRC32 = uint32(v)
				meta.HasPCRC32 = true
			}
			if s, ok := kv["crc32"]; ok {
				v, err := strconv.ParseUint(s, 16, 32)
				if err != nil {
					return nil, meta, fmt.Errorf("bad crc32 %q: %w", s, err)
				}
				meta.CRC32 = uint32(v)
				meta.HasCRC32 = true
			}
			inBody = false
		case inBody:
			enc.Write(line)
		}
	}

	rawEnc := enc.Bytes()
	dec := make([]byte, 0, len(rawEnc))
	for i := 0; i < len(rawEnc); i++ {
		b := rawEnc[i]
		if b == '=' {
			i++
			if i >= len(rawEnc) {
				return nil, meta, fmt.Errorf("dangling yEnc escape")
			}
			b = rawEnc[i] - 64
		}
		dec = append(dec, b-42)
	}

	meta.ActualCRC32 = crc32.ChecksumIEEE(dec)
	if meta.HasPCRC32 {
		meta.CRCOK = meta.PCRC32 == meta.ActualCRC32
	} else if meta.HasCRC32 && (meta.Total == 0 || meta.Total == 1) {
		meta.CRCOK = meta.CRC32 == meta.ActualCRC32
	}
	meta.SizeOK = meta.YendSize == int64(len(dec))
	return dec, meta, nil
}
