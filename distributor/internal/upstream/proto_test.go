package upstream

import (
	"bufio"
	"io"
	"strings"
	"testing"
)

// inParts gives its parts one Read at a time.
type inParts []string

func (p *inParts) Read(b []byte) (int, error) {
	if len(*p) == 0 {
		return 0, io.EOF
	}
	n := copy(b, (*p)[0])
	if (*p)[0] = (*p)[0][n:]; (*p)[0] == "" {
		*p = (*p)[1:]
	}
	return n, nil
}

func TestBlockEndsOnlyAtItsEnd(t *testing.T) {
	const after = "223 0 <next>\r\n"
	for _, block := range []string{
		".\r\n",
		"\r\n.\r\n",
		"one line\r\n.\r\n",
		"..\r\n.\r\n",
		"..stuffed\r\n...\r\n....\r\n.\r\n",
		"a dot and a line end inside.\r\n.\r\n",
		"\r\n\r\n\r\n.\r\n",
		"bare \n.\n and \r.\r inside\r\n.\r\n",
		".\rnot the end\r\n.\r\n",
	} {
		text := block + after
		// Every way to cut the text in three, so that the end lies across two and three reads.
		for i := 1; i < len(text); i++ {
			for j := i; j < len(text); j++ {
				for _, keep := range []bool{true, false} {
					parts := inParts{text[:i], text[i:j], text[j:]}
					if i == j {
						parts = inParts{text[:i], text[i:]}
					}
					br := bufio.NewReaderSize(&parts, 16)
					got, err := readBlock(br, 0, keep, func() {})
					if err != nil {
						t.Fatalf("%q cut at %d and %d: %v", block, i, j, err)
					}
					if keep && string(got) != block || !keep && got != nil {
						t.Fatalf("%q cut at %d and %d, keep %v: got %q", block, i, j, keep, got)
					}
					if rest, _ := io.ReadAll(br); string(rest) != after {
						t.Fatalf("%q cut at %d and %d, keep %v: left %q", block, i, j, keep, rest)
					}
				}
			}
		}
	}
}

func TestBlockCutShortIsAnError(t *testing.T) {
	for _, text := range []string{"", ".", ".\r", "line\r\n.\r", "line\r\n"} {
		if got, err := readBlock(bufio.NewReader(strings.NewReader(text)), 0, true, func() {}); err == nil {
			t.Errorf("%q: got %q and no error", text, got)
		}
	}
}

func TestShortBlockKeepsNoLongMemory(t *testing.T) {
	block := strings.Repeat("x", 100) + "\r\n.\r\n"
	got, err := readBlock(bufio.NewReaderSize(strings.NewReader(block), 16), 1<<20, true, func() {})
	if err != nil || string(got) != block || cap(got) > 200 {
		t.Errorf("got %d bytes in room for %d, error %v", len(got), cap(got), err)
	}
}

func TestParseCode(t *testing.T) {
	for line, want := range map[string]int{"430 no such article\r\n": 430, "223\r\n": 223, "22x no\r\n": 0, "2230 no\r\n": 0, "+23 no\r\n": 0, "\r\n": 0} {
		if code, ok := parseCode([]byte(line)); ok != (want != 0) || ok && code != want {
			t.Errorf("%q: %d, %v", line, code, ok)
		}
	}
}
