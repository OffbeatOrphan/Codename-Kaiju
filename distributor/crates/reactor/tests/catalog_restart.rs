//! The catalog over restarts: each `Catalog::new` on one folder is one.

use std::fs;
use std::path::Path;

use infinidysk_core::{FileMeta, NzbFile, Segment, Segments};
use reactor::catalog::{Catalog, FileLookup};
use reactor::state::Dirs;
use reactor::types::{ArchiveKind, CatalogFile, Prepared, Timings};

fn open(dir: &Path) -> Catalog {
    Catalog::new(&Dirs {
        data: dir.to_owned(),
        cache: dir.join("cache"),
    })
}

fn film(id: &str, key: &str) -> CatalogFile {
    let items = vec![Segment {
        id: "a@b".into(),
        size: 5,
        fallbacks: Vec::new(),
    }];
    let segments = Segments {
        items,
        sizes_trusted: true,
        ..Segments::default()
    };
    CatalogFile {
        prepared: Prepared {
            file_id: id.into(),
            key: key.into(),
            name: "a.mkv".into(),
            size: 5,
            mime: "video/x-matroska".into(),
            duration_sec: Some(1.5),
            archive_kind: ArchiveKind::Plain,
            library_hit: false,
            timings: Timings::default(),
        },
        meta: FileMeta::Nzb(NzbFile {
            segments,
            proof: None,
        }),
    }
}

fn names(dir: &Path) -> Vec<String> {
    let read = fs::read_dir(dir).expect("the folder").flatten();
    let mut all: Vec<_> = read
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    all.sort();
    all
}

#[test]
fn a_prepared_file_is_a_library_hit_after_a_restart() {
    let dir = tempfile::tempdir().expect("a folder");
    let first = open(dir.path());
    first.keep(film("one", "k")).expect("written");
    let again = open(dir.path());
    assert!(
        again
            .prepared("k")
            .is_some_and(|p| p.library_hit && p.file_id == "one")
    );
    assert_eq!(
        again.file("one").map(|f| f.meta.clone()),
        Some(film("one", "k").meta)
    );
    assert!(again.file("../one").is_none() && again.prepared("other").is_none());

    again.keep(film("two", "k")).expect("written");
    assert_eq!(names(dir.path()), ["two.film"], "a key has one file");
    again.clear();
    assert!(names(dir.path()).is_empty() && again.prepared("k").is_none());
}

#[test]
fn a_broken_file_is_dropped_and_the_others_stay() {
    let dir = tempfile::tempdir().expect("a folder");
    let first = open(dir.path());
    for id in ["good", "tail", "head"] {
        first.keep(film(id, id)).expect("written");
    }
    for (name, cut) in [("tail.film", 3), ("head.film", usize::MAX)] {
        let path = dir.path().join(name);
        let all = fs::read(&path).expect("the file");
        fs::write(&path, &all[..all.len().saturating_sub(cut).max(6)]).expect("cut");
    }
    fs::write(dir.path().join("x.y.film.tmp"), "half").expect("written");
    let again = open(dir.path());
    assert!(again.prepared("good").is_some());
    assert!(again.prepared("tail").is_none() && again.prepared("head").is_none());
    assert_eq!(names(dir.path()), ["good.film"]);
}

#[test]
fn an_archives_exact_kind_outlives_a_restart_and_an_older_programs_word_is_prepared_again() {
    let dir = tempfile::tempdir().expect("a folder");
    let first = open(dir.path());
    let kinds = [
        (ArchiveKind::Plain, "plain"),
        (ArchiveKind::Rar4, "rar4"),
        (ArchiveKind::ScrambledRar4, "scrambled-rar4"),
        (ArchiveKind::Rar5, "rar5"),
        (ArchiveKind::ScrambledRar5, "scrambled-rar5"),
        (ArchiveKind::SevenZip, "7z"),
        (ArchiveKind::Pieces, ".001"),
        (ArchiveKind::Encrypted, "encrypted"),
    ];
    for (i, (kind, _)) in kinds.into_iter().enumerate() {
        let mut file = film(&format!("id{i}"), &format!("key{i}"));
        file.prepared.archive_kind = kind;
        first.keep(file).expect("written");
    }
    let again = open(dir.path());
    for (i, (kind, word)) in kinds.into_iter().enumerate() {
        let hit = again.prepared(&format!("key{i}")).expect("a library hit");
        assert_eq!((hit.archive_kind, hit.library_hit), (kind, true), "{word}");
        let said = serde_json::to_value(&hit).expect("JSON");
        assert_eq!(said["archiveKind"], word);
    }

    // `rar` does not say which RAR, nor `none` whether it was cut in pieces: such an entry is no hit.
    for (i, old) in [(0, "none"), (3, "rar")] {
        let path = dir.path().join(format!("id{i}.film"));
        let all = fs::read(&path).expect("the file");
        let len = u32::from_le_bytes(all[8..12].try_into().expect("four bytes")) as usize;
        let (head, meta) = all[12..].split_at(len);
        let mut head: serde_json::Value = serde_json::from_slice(head).expect("JSON");
        head["archiveKind"] = old.into();
        let head = head.to_string().into_bytes();
        let len = u32::try_from(head.len()).expect("small").to_le_bytes();
        let body = [&len[..], &head, meta].concat();
        let sum = crc32fast::hash(&body).to_le_bytes();
        fs::write(&path, [&all[..4], &sum, &body].concat()).expect("written");
        assert!(
            open(dir.path()).prepared(&format!("key{i}")).is_none(),
            "{old}"
        );
        assert!(!path.exists(), "{old}: dropped");
    }
}

#[test]
fn the_catalog_evicts_the_oldest_files_past_its_count_or_byte_cap() {
    let dir = tempfile::tempdir().expect("a folder");
    let dirs = Dirs {
        data: dir.path().to_owned(),
        cache: dir.path().join("cache"),
    };

    // 1. Entry-count cap (3) with LRU refresh on `prepared`.
    let capped = Catalog::with_limits(&dirs, 3, u64::MAX);
    for (id, key) in [("f1", "k1"), ("f2", "k2"), ("f3", "k3")] {
        capped.keep(film(id, key)).expect("written");
    }
    assert_eq!(names(dir.path()), ["f1.film", "f2.film", "f3.film"]);
    // Touch k1 so f2 becomes the oldest.
    assert!(capped.prepared("k1").is_some());
    capped.keep(film("f4", "k4")).expect("written");
    assert_eq!(names(dir.path()), ["f1.film", "f3.film", "f4.film"]);
    assert!(capped.prepared("k2").is_none());
    assert!(capped.prepared("k1").is_some() && capped.prepared("k4").is_some());

    // 2. Startup trims a folder that already holds more than the cap.
    let tighter = Catalog::with_limits(&dirs, 2, u64::MAX);
    assert_eq!(names(dir.path()).len(), 2);
    assert!(tighter.file("f4").is_some());

    // 3. Byte-size cap evicts oldest files while keeping the newest.
    let one_bytes = fs::metadata(dir.path().join("f4.film"))
        .expect("f4 on disk")
        .len();
    let by_size = Catalog::with_limits(&dirs, 10, one_bytes * 2 + 8);
    by_size.clear();
    for (id, key) in [("s1", "sk1"), ("s2", "sk2"), ("s3", "sk3")] {
        by_size.keep(film(id, key)).expect("written");
    }
    assert_eq!(names(dir.path()), ["s2.film", "s3.film"]);
    assert!(by_size.prepared("sk1").is_none());
    assert!(by_size.prepared("sk2").is_some() && by_size.prepared("sk3").is_some());
}
