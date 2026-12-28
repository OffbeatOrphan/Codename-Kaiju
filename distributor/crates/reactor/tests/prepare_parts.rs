//! The NZB reader, its holes, the names, the gate's sample and the length, each without a provider.

use std::fmt::Write;
use std::io::Write as _;

use reactor::duration::{Said, read};
use reactor::gate::pick_sample;
use reactor::names::{self, Episode};
use reactor::nzb::{Nzb, hole_in_archive, hole_in_video, parse};
use reactor::types::EpisodeHint;

fn xml(files: &[(&str, &[u32])]) -> String {
    let mut out = "<?xml version=\"1.0\"?><nzb><head><meta type=\"password\">a&amp;b</meta></head>"
        .to_owned();
    for (name, numbers) in files {
        write!(
            out,
            "<file subject=\"&quot;{name}&quot; yEnc (1/9)\"><segments>"
        )
        .expect("a string");
        for n in *numbers {
            write!(
                out,
                "<segment bytes=\"700\" number=\"{n}\">{n}&amp;{name}@x</segment>"
            )
            .expect("a string");
        }
        out.push_str("</segments></file>");
    }
    out + "</nzb>"
}

fn nzb(files: &[(&str, &[u32])]) -> Nzb {
    parse(xml(files).as_bytes()).expect("an NZB")
}

fn episode(season: u32, episode: u32) -> Episode {
    let pattern = format!(
        r"S{season:02}(?:[. _-]?E\d+|-\d{{1,2}})*(?:[. _-]?E{episode:02}|-{episode:02})(?!\d)"
    );
    Episode::new(&EpisodeHint {
        season,
        episode,
        pattern: Some(pattern),
    })
}

fn archive_hole(
    files: &[(&str, &[u32])],
    of: Option<&Episode>,
) -> Option<(String, Option<u32>, bool)> {
    let nzb = nzb(files);
    let archives: Vec<_> = nzb
        .files
        .iter()
        .filter(|f| names::is_archive(&f.name))
        .collect();
    let sets = names::archive_sets(&archives);
    hole_in_archive(&sets, &archives, &nzb.files, of).map(|(h, only)| (h.file, h.article, only))
}

#[test]
fn an_nzb_reads_the_same_plain_gzipped_and_in_zstd() {
    let text = xml(&[("a.mkv", &[2, 1, 2])]);
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gz.write_all(text.as_bytes()).expect("a vector");
    let plain = parse(text.as_bytes()).expect("plain");
    assert_eq!(plain, parse(&gz.finish().expect("a vector")).expect("gzip"));
    assert_eq!(
        plain,
        parse(&zstd::encode_all(text.as_bytes(), 1).expect("zstd")).expect("zstd")
    );
    assert_eq!(plain.password.as_deref(), Some("a&b"));
    let file = &plain.files[0];
    assert_eq!(file.name, "a.mkv");
    assert_eq!(
        file.segments.iter().map(|s| s.number).collect::<Vec<_>>(),
        [1, 2]
    );
    assert_eq!(file.segments[0].id, "1&a.mkv@x");
    assert!(file.had_duplicate_numbers);
}

#[test]
fn what_is_no_nzb_is_a_bad_source() {
    for text in [
        "",
        "<html></html>",
        "<nzb><file subject=\"x\">",
        "<nzb></nzb>",
    ] {
        let why = parse(text.as_bytes()).expect_err(text);
        assert_eq!((why.reason, why.is_bad_source), ("bad_nzb", true), "{text}");
    }
}

#[test]
fn an_article_or_a_volume_left_out_is_a_hole() {
    let whole: &[u32] = &[1, 2, 3];
    assert_eq!(
        archive_hole(&[("f.part1.rar", whole), ("f.part2.rar", whole)], None),
        None
    );
    assert_eq!(
        archive_hole(&[("f.part1.rar", whole), ("f.part2.rar", &[2, 3])], None),
        Some(("f.part2.rar".into(), Some(1), false))
    );
    assert_eq!(
        archive_hole(&[("f.part01.rar", whole), ("f.part03.rar", whole)], None),
        Some(("f.part02.rar".into(), None, false))
    );
    // Numbered from `.rar` to `.r01` by its poster, and a set whose names say no order: not judged.
    assert_eq!(
        archive_hole(&[("f.rar", whole), ("f.r01", whole)], None),
        None
    );
    assert_eq!(archive_hole(&[("f.11", whole), ("f.13", &[2])], None), None);
}

#[test]
fn a_segment_number_above_u32_max_does_not_hide_a_hole_as_zero() {
    let raw = r#"<?xml version="1.0"?><nzb>
        <file subject="&quot;Film.mkv&quot; yEnc (1/2)"><segments>
            <segment bytes="700" number="1">one@x</segment>
            <segment bytes="700" number="5000000000">huge@x</segment>
        </segments></file></nzb>"#;
    let parsed = parse(raw.as_bytes()).expect("an NZB");
    let videos = names::videos_of(&parsed.files, "Film");
    let hole =
        hole_in_video(&videos, &parsed.files, None).map(|(h, only)| (h.file, h.article, only));
    assert_eq!(hole, Some(("Film.mkv".into(), Some(2), false)));
}

#[test]
fn overflowing_segment_byte_totals_are_refused_as_bad_nzb() {
    for raw in [
        format!(
            r#"<nzb><file subject='"a.mkv"'><segments>
                <segment bytes="{max}" number="1">a@x</segment>
            </segments></file></nzb>"#,
            max = u64::MAX
        ),
        r#"<nzb><file subject='"a.mkv"'><segments>
            <segment bytes="10000000000000000000" number="1">a@x</segment>
            <segment bytes="10000000000000000000" number="2">b@x</segment>
        </segments></file></nzb>"#
            .to_owned(),
    ] {
        let why = parse(raw.as_bytes()).expect_err(&raw);
        assert_eq!((why.reason, why.is_bad_source), ("bad_nzb", true));
    }
}

#[test]
fn an_unpacked_nzb_over_128_mib_is_refused_before_parsing_all_of_it() {
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gz.write_all(
        b"<nzb><file subject='\"a.mkv\"'><segments><segment bytes='10' number='1'>a@x</segment></segments></file><!--",
    )
    .expect("header");
    let block = vec![b' '; 1 << 20];
    for _ in 0..129 {
        gz.write_all(&block).expect("chunk");
    }
    gz.write_all(b"--></nzb>").expect("footer");
    let packed = gz.finish().expect("gzip");
    assert!(packed.len() < 1 << 20, "small compressed payload");
    let why = parse(&packed).expect_err("over 128 MiB unpacked");
    assert_eq!(
        (why.reason, why.is_bad_source, why.error.as_str()),
        ("bad_nzb", true, "the NZB is too large")
    );
}

#[test]
fn an_nzb_listing_more_than_50000_files_is_refused_as_bad_nzb() {
    let build = |count: usize| {
        let mut out = String::with_capacity(count * 36 + 128);
        out.push_str(
            "<nzb><file subject='\"a.mkv\"'><segments><segment bytes='10' number='1'>a@x</segment></segments></file>",
        );
        for _ in 1..count {
            out.push_str("<file subject='\"b.txt\"'></file>");
        }
        out.push_str("</nzb>");
        out
    };
    let ok = parse(build(50_000).as_bytes()).expect("at the file limit");
    assert_eq!(ok.files.len(), 50_000);
    let why = parse(build(50_001).as_bytes()).expect_err("over the file limit");
    assert_eq!(
        (why.reason, why.is_bad_source, why.error.as_str()),
        ("bad_nzb", true, "the NZB lists too many files")
    );
}

#[test]
fn a_packs_hole_is_the_asked_episodes_alone() {
    let pack: &[(&str, &[u32])] = &[("S.S01E01.mkv", &[1, 3]), ("S.S01E02.mkv", &[1, 2])];
    let nzb = nzb(pack);
    let videos = names::videos_of(&nzb.files, "S.S01");
    let hole = |e| {
        hole_in_video(&videos, &nzb.files, Some(&episode(1, e))).map(|(h, only)| (h.article, only))
    };
    assert_eq!(hole(1), Some((Some(2), true)));
    assert_eq!(hole(2), None);
    assert!(hole_in_video(&videos, &nzb.files, None).is_none());
}

#[test]
fn the_asked_episode_is_picked() {
    let one = episode(1, 2);
    let pick = |names: &[&str]| {
        let sized: Vec<_> = names.iter().map(|n| (*n, 1)).collect();
        names::pick_video(&sized, Some(&one)).map(|i| names[i].to_owned())
    };
    assert_eq!(
        pick(&["S.S01E01.mkv", "S.S01E02.mkv"]).as_deref(),
        Some("S.S01E02.mkv")
    );
    assert_eq!(
        pick(&["S.S01E01E02.mkv"]).as_deref(),
        Some("S.S01E01E02.mkv")
    );
    assert_eq!(
        pick(&["S.S01E20.mkv", "S.1x02.mkv"]).as_deref(),
        Some("S.1x02.mkv")
    );
    assert_eq!(pick(&["abcdef.mkv"]).as_deref(), Some("abcdef.mkv"));
    assert_eq!(pick(&["S.S01E01.mkv", "S.S01E03.mkv"]), None);
}

#[test]
fn a_sample_has_both_ends() {
    let pieces: Vec<usize> = (0..1000).collect();
    let picked = pick_sample(&pieces, 300);
    assert_eq!((picked.len(), picked[0], picked[299]), (300, 0, 999));
    assert_eq!(pick_sample(&pieces, 2000).len(), 1000);
}

fn mp4_box(name: &[u8], content: &[u8]) -> Vec<u8> {
    let size = u32::try_from(content.len() + 8)
        .expect("small")
        .to_be_bytes();
    [&size, name, content].concat()
}

#[test]
fn a_length_is_read_from_a_matroska_and_an_mp4_header() {
    let mut mkv = vec![0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x18, 0x53, 0x80, 0x67, 0xff];
    mkv.extend([0x15, 0x49, 0xa9, 0x66, 0x8b, 0x44, 0x89, 0x88]);
    mkv.extend(5_400_040.0_f64.to_be_bytes());
    assert_eq!(read(&mkv, 0, 1 << 30), Said::Seconds(5400.0));
    assert_eq!(read(&mkv[..14], 0, 1 << 30), Said::Nothing);

    let mut mvhd = vec![0; 12];
    mvhd.extend(1000_u32.to_be_bytes());
    mvhd.extend(61_500_u32.to_be_bytes());
    let moov = mp4_box(b"moov", &mp4_box(b"mvhd", &mvhd));
    let start = [
        mp4_box(b"ftyp", b"isom"),
        vec![0, 1, 0, 0],
        b"mdat".to_vec(),
    ]
    .concat();
    assert_eq!(read(&start, 0, 1 << 30), Said::From(12 + 65536));
    assert_eq!(read(&moov, 12 + 65536, 1 << 30), Said::Seconds(61.5));
}
