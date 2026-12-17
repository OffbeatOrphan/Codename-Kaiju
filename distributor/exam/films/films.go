package films

import (
	"bytes"
	"crypto/sha1"
	"encoding/hex"
	"encoding/xml"
	"fmt"
	"hash/crc32"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// Kind identifies the archive or container layout of a made-up release.
type Kind string

const (
	KindPlainMKV       Kind = "plain_mkv"
	KindRAR5Even       Kind = "rar5_even"
	KindRAR5Odd        Kind = "rar5_odd"
	KindRAR5SeasonPack Kind = "rar5_season_pack"
	KindRAR5Extras     Kind = "rar5_extras"
	KindRAR4           Kind = "rar4"
	Kind7zPlain        Kind = "7z_plain"
	Kind7zPassword     Kind = "7z_password"
)

const (
	nzbNamespace = "http://www.newzbin.com/DTD/2003/nzb"
	posterAddr   = "exam-poster <poster@exam.invalid>"
	newsgroup    = "alt.binaries.exam"
)

// Spec describes one made-up release to generate deterministically.
type Spec struct {
	Kind           Kind
	Name           string
	Seed           uint64
	MediaSize      int64
	PieceSize      int
	NumVolumes     int
	EpisodeCount   int
	Password       string
	MissingIndices []int // 0-based indices into Release.Pieces omitted from Articles
}

// MediaFile describes one video file expected inside a release.
type MediaFile struct {
	Filename    string
	Seed        uint64
	Size        int64
	VolumeEdges []int64 // media byte offsets where one archive volume ends and the next begins
}

// NZBFile is one <file> entry in the release's NZB.
type NZBFile struct {
	Filename     string
	Subject      string
	MsgIDs       []string
	ExtraMsgIDs  []string // listed past the end of the file, never posted
	SegmentBytes []int
	Data         []byte
}

// Release is a complete made-up Usenet release: NZB, wire-ready dot-stuffed articles, and byte-oracle metadata.
type Release struct {
	Spec         Spec
	Name         string
	Kind         Kind
	NZB          []byte
	Articles     map[string][]byte // msgid -> dot-stuffed yEnc body ending in ".\r\n"
	Files        []NZBFile
	Pieces       []string // real piece Message-IDs in file order
	Extras       []string // extra Message-IDs listed past file ends (absent from Articles)
	FirstPieces  []string // first piece Message-ID of each volume or loose media file
	Missing      []string // Message-IDs omitted from Articles via Spec.MissingIndices
	Media        []MediaFile
	Password     string
	EpisodeCount int
}

// WriteFilms writes every present article in the release into dir, named by its Message-ID.
func (r *Release) WriteFilms(dir string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	for msgid, body := range r.Articles {
		if err := os.WriteFile(filepath.Join(dir, msgid), body, 0o644); err != nil {
			return err
		}
	}
	return nil
}

var showPrefixRE = regexp.MustCompile(`^(.+?)\.S\d`)

func showName(name string) string {
	if m := showPrefixRE.FindStringSubmatch(name); len(m) == 2 {
		return m[1]
	}
	return name
}

func makeMsgID(spec Spec, fileKey string, seg int) string {
	sum := sha1.Sum([]byte(fmt.Sprintf("%s|%s|%d|%s|%d", spec.Kind, spec.Name, spec.Seed, fileKey, seg)))
	return fmt.Sprintf("p%d.%s@exam.invalid", seg, hex.EncodeToString(sum[:12]))
}

// Build constructs a deterministic Release for spec.
func Build(spec Spec) (*Release, error) {
	if spec.Name == "" {
		return nil, fmt.Errorf("release name is required")
	}
	if spec.MediaSize < int64(len(ebmlPrefix)) {
		return nil, fmt.Errorf("media size %d is smaller than EBML header (%d)", spec.MediaSize, len(ebmlPrefix))
	}
	if spec.PieceSize <= 0 {
		spec.PieceSize = 128 * 1024
	}
	if spec.NumVolumes <= 0 {
		spec.NumVolumes = 1
	}
	if spec.EpisodeCount <= 0 {
		spec.EpisodeCount = 1
	}

	media := buildMediaEntries(spec)
	entries := make([]archiveEntry, len(media))
	for i, m := range media {
		entries[i] = archiveEntry{
			name: m.Filename,
			data: ExpectedBytes(m.Seed, 0, m.Size),
		}
	}

	type postedFile struct {
		filename string
		data     []byte
	}
	var posted []postedFile
	var password string

	switch spec.Kind {
	case KindPlainMKV:
		posted = append(posted, postedFile{filename: media[0].Filename, data: entries[0].data})

	case KindRAR5Even, KindRAR5Odd, KindRAR5SeasonPack, KindRAR5Extras, KindRAR4:
		format := "rar5"
		if spec.Kind == KindRAR4 {
			format = "rar4"
		}
		evenAlign := spec.Kind == KindRAR5Even
		vols, edges := buildRAR(entries, spec.NumVolumes, spec.PieceSize, evenAlign, format)
		for i := range media {
			media[i].VolumeEdges = edges[i]
		}
		for i, v := range vols {
			fname := fmt.Sprintf("%s.rar", spec.Name)
			if len(vols) > 1 {
				fname = fmt.Sprintf("%s.part%02d.rar", spec.Name, i+1)
			}
			posted = append(posted, postedFile{filename: fname, data: v})
		}

	case Kind7zPlain, Kind7zPassword:
		if spec.Kind == Kind7zPassword {
			if spec.Password == "" {
				return nil, fmt.Errorf("7z_password requires Password")
			}
			password = spec.Password
		}
		arc, err := build7z(media[0].Filename, entries[0].data, password, spec.Seed)
		if err != nil {
			return nil, err
		}
		if spec.NumVolumes == 1 {
			posted = append(posted, postedFile{filename: spec.Name + ".7z", data: arc})
			break
		}
		size := (len(arc) + spec.NumVolumes - 1) / spec.NumVolumes
		for i := 0; i*size < len(arc); i++ {
			posted = append(posted, postedFile{filename: fmt.Sprintf("%s.7z.%03d", spec.Name, i+1), data: arc[i*size : min((i+1)*size, len(arc))]})
		}

	default:
		return nil, fmt.Errorf("unknown release kind %q", spec.Kind)
	}

	articles := make(map[string][]byte)
	files := make([]NZBFile, 0, len(posted))
	var pieces, extras, firstPieces []string

	for i, pf := range posted {
		totalParts := max(1, (len(pf.data)+spec.PieceSize-1)/spec.PieceSize)
		fullCRC := crc32.ChecksumIEEE(pf.data)
		msgids := make([]string, 0, totalParts)
		segSizes := make([]int, 0, totalParts)

		for p := range totalParts {
			begin := p * spec.PieceSize
			end := min(begin+spec.PieceSize, len(pf.data))
			chunk := pf.data[begin:end]
			var fileCRC *uint32
			if p == totalParts-1 {
				c := fullCRC
				fileCRC = &c
			}
			rawYenc := EncodeYencPart(chunk, pf.filename, p+1, totalParts, int64(begin), int64(len(pf.data)), fileCRC)
			mid := makeMsgID(spec, pf.filename, p+1)
			articles[mid] = DotStuff(rawYenc)
			msgids = append(msgids, mid)
			segSizes = append(segSizes, len(rawYenc))
		}

		var fileExtras []string
		if spec.Kind == KindRAR5Extras {
			extraID := makeMsgID(spec, pf.filename, totalParts+1)
			fileExtras = append(fileExtras, extraID)
			extras = append(extras, extraID)
		}

		subject := fmt.Sprintf(`%s [%d/%d] "%s" yEnc (1/%d)`,
			spec.Name, i+1, len(posted), pf.filename, len(msgids)+len(fileExtras))

		files = append(files, NZBFile{
			Filename:     pf.filename,
			Subject:      subject,
			MsgIDs:       msgids,
			ExtraMsgIDs:  fileExtras,
			SegmentBytes: segSizes,
			Data:         pf.data,
		})
		pieces = append(pieces, msgids...)
		firstPieces = append(firstPieces, msgids[0])
	}

	var missing []string
	seenMissing := make(map[string]bool)
	for _, idx := range spec.MissingIndices {
		if idx < 0 || idx >= len(pieces) {
			return nil, fmt.Errorf("missing index %d out of range [0, %d)", idx, len(pieces))
		}
		mid := pieces[idx]
		if !seenMissing[mid] {
			seenMissing[mid] = true
			delete(articles, mid)
			missing = append(missing, mid)
		}
	}

	nzbBytes, err := renderNZB(spec, files, password)
	if err != nil {
		return nil, err
	}

	return &Release{
		Spec:         spec,
		Name:         spec.Name,
		Kind:         spec.Kind,
		NZB:          nzbBytes,
		Articles:     articles,
		Files:        files,
		Pieces:       pieces,
		Extras:       extras,
		FirstPieces:  firstPieces,
		Missing:      missing,
		Media:        media,
		Password:     password,
		EpisodeCount: len(media),
	}, nil
}

func buildMediaEntries(spec Spec) []MediaFile {
	if spec.Kind == KindRAR5SeasonPack {
		show := showName(spec.Name)
		out := make([]MediaFile, spec.EpisodeCount)
		for ep := range spec.EpisodeCount {
			out[ep] = MediaFile{
				Filename: fmt.Sprintf("%s.S01E%02d.1080p.mkv", show, ep+1),
				Seed:     spec.Seed*1000 + uint64(ep+1),
				Size:     spec.MediaSize,
			}
		}
		return out
	}
	return []MediaFile{{
		Filename: spec.Name + ".mkv",
		Seed:     spec.Seed,
		Size:     spec.MediaSize,
	}}
}

func xmlEscapeText(s string) string {
	var b bytes.Buffer
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}

func xmlEscapeAttr(s string) string {
	esc := xmlEscapeText(s)
	return strings.ReplaceAll(esc, `"`, "&quot;")
}

func renderNZB(spec Spec, files []NZBFile, password string) ([]byte, error) {
	var b bytes.Buffer
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>` + "\n")
	b.WriteString(`<!DOCTYPE nzb PUBLIC "-//newzBin//DTD NZB 1.1//EN" "http://www.newzbin.com/DTD/nzb/nzb-1.1.dtd">` + "\n")
	fmt.Fprintf(&b, "<nzb xmlns=%q>\n", nzbNamespace)
	b.WriteString("  <head>\n")
	fmt.Fprintf(&b, "    <meta type=\"title\">%s</meta>\n", xmlEscapeText(spec.Name))
	if password != "" {
		fmt.Fprintf(&b, "    <meta type=\"password\">%s</meta>\n", xmlEscapeText(password))
	}
	b.WriteString("  </head>\n")
	for _, f := range files {
		fmt.Fprintf(&b, "  <file poster=\"%s\" date=\"%d\" subject=\"%s\">\n",
			xmlEscapeAttr(posterAddr), postDateUnix, xmlEscapeAttr(f.Subject))
		fmt.Fprintf(&b, "    <groups><group>%s</group></groups>\n", newsgroup)
		b.WriteString("    <segments>\n")
		for i, mid := range f.MsgIDs {
			fmt.Fprintf(&b, "      <segment bytes=\"%d\" number=\"%d\">%s</segment>\n",
				f.SegmentBytes[i], i+1, xmlEscapeText(mid))
		}
		typical := spec.PieceSize
		if len(f.SegmentBytes) > 0 {
			typical = f.SegmentBytes[0]
		}
		for j, mid := range f.ExtraMsgIDs {
			fmt.Fprintf(&b, "      <segment bytes=\"%d\" number=\"%d\">%s</segment>\n",
				typical, len(f.MsgIDs)+j+1, xmlEscapeText(mid))
		}
		b.WriteString("    </segments>\n")
		b.WriteString("  </file>\n")
	}
	b.WriteString("</nzb>\n")
	return b.Bytes(), nil
}
