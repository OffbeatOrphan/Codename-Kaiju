package fakeprovider

import (
	"bytes"
	"errors"
	"fmt"
	"hash/crc32"
	"strconv"
	"strings"
)

const yencLineLen = 128

// YEnc encodes data as a dot-stuffed NNTP yEnc article body ending in ".\r\n".
// begin is the 0-based byte offset of data within the file; total is the whole
// file size in bytes. part is the 1-based part number (when <= 0, a single-part
// header without =ypart is emitted).
func YEnc(data []byte, name string, part int, begin, total int64) []byte {
	crc := crc32.ChecksumIEEE(data)

	// Worst-case encoded size is ~2x input plus headers, CRLFs, and dot-stuffing;
	// typical overhead is ~3-5%.
	out := make([]byte, 0, len(data)+len(data)/16+256)
	if part > 0 {
		out = fmt.Appendf(out, "=ybegin part=%d line=%d size=%d name=%s\r\n", part, yencLineLen, total, name)
		out = fmt.Appendf(out, "=ypart begin=%d end=%d\r\n", begin+1, begin+int64(len(data)))
	} else {
		out = fmt.Appendf(out, "=ybegin line=%d size=%d name=%s\r\n", yencLineLen, total, name)
	}

	col := 0
	for _, b := range data {
		c := byte(int(b) + 42)
		needEsc := c == 0x00 || c == '\n' || c == '\r' || c == '=' || c == '\t' || c == ' '
		if col == 0 && !needEsc && c == '.' {
			// NNTP dot-stuffing for a line starting with '.'.
			out = append(out, '.')
		}
		if needEsc {
			out = append(out, '=', byte(int(c)+64))
			col += 2
		} else {
			out = append(out, c)
			col++
		}
		if col >= yencLineLen {
			out = append(out, '\r', '\n')
			col = 0
		}
	}
	if col > 0 {
		out = append(out, '\r', '\n')
	}

	if part > 0 {
		out = fmt.Appendf(out, "=yend size=%d part=%d pcrc32=%08x", len(data), part, crc)
		if begin == 0 && int64(len(data)) == total {
			out = fmt.Appendf(out, " crc32=%08x", crc)
		}
		out = append(out, "\r\n.\r\n"...)
	} else {
		out = fmt.Appendf(out, "=yend size=%d crc32=%08x\r\n.\r\n", len(data), crc)
	}
	return out
}

// YEncMeta holds the parsed header and trailer fields from DecodeYEnc.
type YEncMeta struct {
	Name   string
	Size   int64
	Part   int
	Begin  int64 // 1-based inclusive, as in =ypart
	End    int64 // 1-based inclusive, as in =ypart
	CRC32  uint32
	HasCRC bool
}

// DecodeYEnc decodes a yEnc article body (either dot-stuffed ending in ".\r\n"
// or raw lines) and verifies its length and CRC32 against =yend.
func DecodeYEnc(body []byte) ([]byte, YEncMeta, error) {
	raw := body
	if hasTerminator(raw) {
		raw = unstuff(raw)
	}

	var meta YEncMeta
	var haveBegin, haveEnd bool
	var yendSize int64 = -1
	out := make([]byte, 0, len(raw))

	lines := bytes.Split(raw, []byte("\n"))
	for _, ln := range lines {
		ln = bytes.TrimSuffix(ln, []byte("\r"))
		if len(ln) == 0 {
			continue
		}
		if bytes.HasPrefix(ln, []byte("=ybegin ")) {
			haveBegin = true
			kv := parseYEncKV(string(ln[len("=ybegin "):]))
			meta.Name = kv["name"]
			if v, ok := kv["size"]; ok {
				n, err := strconv.ParseInt(v, 10, 64)
				if err != nil {
					return nil, meta, fmt.Errorf("invalid =ybegin size %q: %w", v, err)
				}
				meta.Size = n
			}
			if v, ok := kv["part"]; ok {
				n, err := strconv.Atoi(v)
				if err != nil {
					return nil, meta, fmt.Errorf("invalid =ybegin part %q: %w", v, err)
				}
				meta.Part = n
			}
			continue
		}
		if bytes.HasPrefix(ln, []byte("=ypart ")) {
			kv := parseYEncKV(string(ln[len("=ypart "):]))
			if v, ok := kv["begin"]; ok {
				n, err := strconv.ParseInt(v, 10, 64)
				if err != nil {
					return nil, meta, fmt.Errorf("invalid =ypart begin %q: %w", v, err)
				}
				meta.Begin = n
			}
			if v, ok := kv["end"]; ok {
				n, err := strconv.ParseInt(v, 10, 64)
				if err != nil {
					return nil, meta, fmt.Errorf("invalid =ypart end %q: %w", v, err)
				}
				meta.End = n
			}
			continue
		}
		if bytes.HasPrefix(ln, []byte("=yend")) {
			haveEnd = true
			rest := strings.TrimSpace(string(ln[len("=yend"):]))
			kv := parseYEncKV(rest)
			if v, ok := kv["size"]; ok {
				n, err := strconv.ParseInt(v, 10, 64)
				if err != nil {
					return nil, meta, fmt.Errorf("invalid =yend size %q: %w", v, err)
				}
				yendSize = n
			}
			crcHex := kv["pcrc32"]
			if crcHex == "" {
				crcHex = kv["crc32"]
			}
			if crcHex != "" {
				v, err := strconv.ParseUint(crcHex, 16, 32)
				if err != nil {
					return nil, meta, fmt.Errorf("invalid =yend crc32 %q: %w", crcHex, err)
				}
				meta.CRC32 = uint32(v)
				meta.HasCRC = true
			}
			break
		}
		if !haveBegin {
			continue
		}
		for i := 0; i < len(ln); i++ {
			c := ln[i]
			if c == '=' {
				if i+1 >= len(ln) {
					return nil, meta, errors.New("trailing yEnc escape byte")
				}
				i++
				c = byte(int(ln[i]) - 64)
			}
			out = append(out, byte(int(c)-42))
		}
	}

	if !haveBegin {
		return nil, meta, errors.New("missing =ybegin line")
	}
	if !haveEnd {
		return nil, meta, errors.New("missing =yend line")
	}
	if yendSize >= 0 && int64(len(out)) != yendSize {
		return nil, meta, fmt.Errorf("decoded %d bytes, =yend size=%d", len(out), yendSize)
	}
	if meta.HasCRC {
		got := crc32.ChecksumIEEE(out)
		if got != meta.CRC32 {
			return nil, meta, fmt.Errorf("crc32 mismatch: got %08x, want %08x", got, meta.CRC32)
		}
	}
	return out, meta, nil
}

func parseYEncKV(s string) map[string]string {
	out := make(map[string]string)
	if head, name, ok := strings.Cut(s, " name="); ok {
		out["name"] = name
		s = head
	} else if strings.HasPrefix(s, "name=") {
		out["name"] = s[len("name="):]
		return out
	}
	for tok := range strings.FieldsSeq(s) {
		if k, v, ok := strings.Cut(tok, "="); ok {
			out[k] = v
		}
	}
	return out
}

func hasTerminator(b []byte) bool {
	return bytes.Equal(b, []byte(".\r\n")) || bytes.HasSuffix(b, []byte("\r\n.\r\n"))
}

// ensureDotStuffed normalizes an article body to dot-stuffed NNTP framing ending in ".\r\n".
func ensureDotStuffed(b []byte) []byte {
	if hasTerminator(b) {
		return b
	}
	if len(b) == 0 {
		return []byte(".\r\n")
	}
	// Normalize line endings if trailing CRLF is missing, then dot-stuff.
	out := make([]byte, 0, len(b)+16)
	lineStart := true
	for i := 0; i < len(b); i++ {
		c := b[i]
		if lineStart && c == '.' {
			out = append(out, '.')
		}
		out = append(out, c)
		lineStart = (c == '\n')
	}
	if !bytes.HasSuffix(out, []byte("\r\n")) {
		if bytes.HasSuffix(out, []byte("\n")) {
			out[len(out)-1] = '\r'
			out = append(out, '\n')
		} else {
			out = append(out, '\r', '\n')
		}
	}
	out = append(out, '.', '\r', '\n')
	return out
}

// unstuff removes the terminating ".\r\n" and undoes leading ".." dot-stuffing.
func unstuff(b []byte) []byte {
	if bytes.Equal(b, []byte(".\r\n")) {
		return nil
	}
	b = bytes.TrimSuffix(b, []byte(".\r\n"))
	out := make([]byte, 0, len(b))
	lineStart := true
	for i := 0; i < len(b); i++ {
		if lineStart && b[i] == '.' && i+1 < len(b) && b[i+1] == '.' {
			lineStart = false
			continue
		}
		out = append(out, b[i])
		lineStart = (b[i] == '\n')
	}
	return out
}
