package films

import (
	"bytes"
	"fmt"
	"hash/crc32"
)

const yencLineLen = 128

func needsYencEscape(b byte) bool {
	switch b {
	case 0x00, '\n', '\r', '=', '\t', ' ':
		return true
	default:
		return false
	}
}

func encodeYencLines(data []byte, lineLen int) []byte {
	enc := make([]byte, 0, len(data)+len(data)/32)
	for _, b := range data {
		v := b + 42
		if needsYencEscape(v) {
			enc = append(enc, '=', v+64)
		} else {
			enc = append(enc, v)
		}
	}
	if len(enc) == 0 {
		return nil
	}
	out := make([]byte, 0, len(enc)+(len(enc)/lineLen+1)*2)
	for pos := 0; pos < len(enc); {
		end := min(pos+lineLen, len(enc))
		// Never split an escape pair across CRLF.
		if end < len(enc) && enc[end-1] == '=' {
			end++
		}
		out = append(out, enc[pos:end]...)
		out = append(out, '\r', '\n')
		pos = end
	}
	return out
}

// EncodeYencPart builds a raw (un-dot-stuffed) multi-part yEnc body for data at 0-based file offset begin.
func EncodeYencPart(data []byte, name string, part, total int, begin, fileSize int64, fileCRC32 *uint32) []byte {
	end := begin + int64(len(data))
	pcrc := crc32.ChecksumIEEE(data)

	var b bytes.Buffer
	fmt.Fprintf(&b, "=ybegin part=%d total=%d line=%d size=%d name=%s\r\n", part, total, yencLineLen, fileSize, name)
	fmt.Fprintf(&b, "=ypart begin=%d end=%d\r\n", begin+1, end)
	b.Write(encodeYencLines(data, yencLineLen))
	if fileCRC32 != nil {
		fmt.Fprintf(&b, "=yend size=%d part=%d pcrc32=%08x crc32=%08x\r\n", len(data), part, pcrc, *fileCRC32)
	} else {
		fmt.Fprintf(&b, "=yend size=%d part=%d pcrc32=%08x\r\n", len(data), part, pcrc)
	}
	return b.Bytes()
}

// DotStuff applies NNTP multiline dot-stuffing and appends the terminating ".\r\n".
func DotStuff(body []byte) []byte {
	raw := body
	if !bytes.HasSuffix(raw, []byte("\r\n")) {
		raw = append(append([]byte(nil), raw...), '\r', '\n')
	}
	out := make([]byte, 0, len(raw)+16)
	atLineStart := true
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if atLineStart && c == '.' {
			out = append(out, '.')
		}
		out = append(out, c)
		atLineStart = c == '\n'
	}
	out = append(out, '.', '\r', '\n')
	return out
}
