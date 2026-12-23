//! Safeguards 1 and 5 by names alone: which video of a season pack is the asked episode, what is an extra, and what can
//! never be streamed. The names are those of `tests/unit/health-*.test.ts`, the rules 0.8.0 kept.

use reactor::names::{self, Episode, Naming};
use reactor::nzb::{NzbFile, NzbSegment};
use reactor::types::EpisodeHint;

/// The episode as Codename: Kaiju asks for it: `buildEpisodePattern` in `src/play/utils.ts`.
fn asked(season: u32, episode: u32) -> Episode {
    Episode::new(&EpisodeHint {
        season,
        episode,
        pattern: Some(format!(
            r"S{season:02}(?:[. _-]?E\d+|-\d{{1,2}})*(?:[. _-]?E{episode:02}|-{episode:02})(?!\d)"
        )),
    })
}

/// Of videos of one size each.
fn pick<'a>(names: &[&'a str], season: u32, episode: u32) -> Option<&'a str> {
    let sized: Vec<_> = names.iter().map(|n| (*n, 1)).collect();
    names::pick_video(&sized, Some(&asked(season, episode))).map(|i| names[i])
}

#[test]
fn a_file_is_read_for_its_episode_however_it_is_numbered() {
    for (name, season, episode, is) in [
        ("The.Wire.S04E07.mp4", 4, 7, true),
        ("The.Wire.s4e7.mp4", 4, 7, true),
        ("The.Wire.S04.E07.mkv", 4, 7, true),
        ("The.Wire.S04 - E07.mkv", 4, 7, true),
        ("The.Wire.S04E06E07.mkv", 4, 7, true),
        ("The.Wire.S04E06E07E08.mkv", 4, 7, true),
        ("The.Wire.4x07.mkv", 4, 7, true),
        ("The.Wire.04x07.mkv", 4, 7, true),
        ("Season 04/The Wire E07.mkv", 4, 7, true),
        ("The Wire Season 4 Episode 7.mkv", 4, 7, true),
        ("Show.S2024E04.mkv", 2024, 4, true),
        ("The.Wire.S03E07.mkv", 4, 7, false),
        ("The.Wire.S04E70.mkv", 4, 7, false),
        ("The.Wire.S14E07.mkv", 4, 7, false),
        ("The.Wire.4x70.mkv", 4, 7, false),
        // An SxxEyy is trusted alone.
        ("The.Wire.S03E07.Season.4.Episode.7.mkv", 4, 7, false),
        // The file's own name goes before its folder's.
        ("Show.S01E01-E10/Show.S01E04.mkv", 1, 10, false),
        ("Show.S01E01-E10/Show.S01E04.mkv", 1, 4, true),
        ("Show.S04E01-E07/Show.S0403.mkv", 4, 7, false),
        // The sound and the codec of a video, no episode 264 of season 1.
        ("Show.DD5.1x264.mkv", 1, 264, false),
    ] {
        assert_eq!(asked(season, episode).is_in(name), is, "{name}");
    }
}

#[test]
fn an_episode_numbered_without_its_e_is_never_season_40() {
    for (name, season, episode, is) in [
        ("The.Wire.S0407.1080p.mkv", 4, 7, true),
        ("The.Wire.S0407.1080p.mkv", 4, 6, false),
        ("The.Wire.S0407.1080p.mkv", 4, 8, false),
        ("The.Wire.S0407.1080p.mkv", 40, 7, false),
        ("Soul.Mate.S01071.720p.mkv", 1, 71, true),
        ("Soul.Mate.S01071.720p.mkv", 1, 7, false),
        ("Soul.Mate.S01071.720p.mkv", 10, 71, false),
    ] {
        assert_eq!(asked(season, episode).is_in(name), is, "{name}");
    }
    let wire = [
        "The.Wire.S0401.mkv",
        "The.Wire.S0407.mkv",
        "The.Wire.S0410.mkv",
    ];
    assert_eq!(pick(&wire, 4, 7), Some("The.Wire.S0407.mkv"));
    assert_eq!(pick(&wire, 4, 8), None);
    let mate = [
        "Mate.S01070.mkv",
        "Mate.S01071.mkv",
        "Mate.S01072.mkv",
        "Mate.S01007.mkv",
    ];
    assert_eq!(pick(&mate, 1, 71), Some("Mate.S01071.mkv"));
    assert_eq!(pick(&mate, 1, 7), Some("Mate.S01007.mkv"));
    assert_eq!(pick(&["Mate.S0106.mkv"], 1, 6), Some("Mate.S0106.mkv"));
}

/// As 0.8.0: a range says its first and its last episode, and a file of ten is not played for one in its middle.
#[test]
fn a_range_holds_the_episodes_it_names() {
    let (two, ten) = ("Show.S01E01-E02.mkv", "Show.S01E01-E10.mkv");
    for (name, episode, is) in [
        (two, 1, true),
        (two, 2, true),
        (two, 3, false),
        (two, 4, false),
        (ten, 1, true),
        (ten, 4, false),
        (ten, 9, false),
        (ten, 10, true),
        (ten, 11, false),
        ("Show.S01E01-10.mkv", 10, true),
    ] {
        assert_eq!(pick(&[name], 1, episode).is_some(), is, "{name} {episode}");
    }
    assert_eq!(
        pick(&[two, "Show.S01E03-E04.mkv"], 1, 4),
        Some("Show.S01E03-E04.mkv")
    );
}

#[test]
fn an_extra_is_never_an_episode() {
    for extra in [
        "Extras/Show - Opening.mkv",
        "Extra/a.mkv",
        "Show.S01/Bonus/Making of.mkv",
        "Featurettes/On set.mkv",
        "featurette/On set.mkv",
        "Trailers/Teaser.mkv",
        "Trailer/Teaser.mkv",
        "Deleted Scenes/One.mkv",
        "Deleted.Scenes/One.mkv",
        "Behind the Scenes/One.mkv",
        r"Show\Extras\One.mkv",
        "[Grp] Show - NCOP1 [1080p].mkv",
        "[Grp] Show - NC ED [1080p].mkv",
        "[Grp] Show - NCED2v2.mkv",
        "Show.Creditless.Opening.1080p.mkv",
    ] {
        assert!(names::is_extra(extra), "{extra}");
        assert_eq!(pick(&[extra], 1, 4), None, "alone: {extra}");
        let random = "a8Fk2LqP9zXw3RtY7mNb.mkv";
        assert_eq!(pick(&[extra, random], 1, 4), Some(random), "{extra}");
        assert_eq!(
            pick(&["S.S01E01.mkv", extra], 1, 4),
            None,
            "a pack: {extra}"
        );
        // For a film too, however large.
        let film = names::pick_video(&[(extra, 9), ("Film.mkv", 5)], None);
        assert_eq!(film, Some(1), "{extra}");
        assert_eq!(names::pick_video(&[(extra, 9)], None), Some(0), "{extra}");
    }
    for video in [
        "Extras.S01E04.mkv",
        "Extras/Show.S01E04.mkv",
        "Show.S01E04.NCOP.mkv",
        "Trailer.Park.Show.104.1080p.mkv",
        "The.Bonus.mkv",
        "Uncreditlessly.mkv",
        "Show.NCOPS.mkv",
        "Extrasensory/Show.mkv",
    ] {
        assert!(!names::is_extra(video), "{video}");
        assert_eq!(pick(&[video], 1, 4), Some(video), "alone: {video}");
    }
}

#[test]
fn a_lone_video_that_names_no_episode_passes_and_one_that_names_another_does_not() {
    for name in [
        "a8Fk2LqP9zXw3RtY7mNb.mkv",
        "Show.Part.Four.1080p.WEB.mkv",
        "Show.S01.mkv",
        "Show.DD5.1x264.mkv",
    ] {
        assert_eq!(pick(&[name], 1, 4), Some(name));
    }
    for name in [
        "Show.S01E05.mkv",
        "Show.1x05.mkv",
        "Show.S0105.mkv",
        "Show.S02E04.mkv",
        "Season 1/Episode 5.mkv",
    ] {
        assert_eq!(pick(&[name], 1, 4), None, "{name}");
    }
}

/// A season's one video without a number is what came with it, never the episode the season lacks.
#[test]
fn a_video_that_names_no_episode_is_not_the_one_a_pack_lacks() {
    for unnamed in [
        "Show.S01.Gag.Reel.mkv",
        "Show.S01.Recap.mkv",
        "Show.S01.Trailer.mkv",
        "Deleted Scenes.mkv",
        "a8Fk2LqP9zXw3RtY7mNb.mkv",
    ] {
        for others in [
            &["Show.S01E01.mkv", "Show.S01E02.mkv", "Show.S01E03.mkv"][..],
            &["Show.S01E01.mkv"],
            &["Show.1x01.mkv"],
            &["Show.S0101.mkv"],
            &["Show.S01E01-E03.mkv"],
            &["Season 1/Episode 5.mkv"],
            &["Show.S02E09.mkv"],
        ] {
            let pack = [others, &[unnamed]].concat();
            assert_eq!(pick(&pack, 1, 9), None, "{pack:?}");
            // The asked one is found beside it as before.
            let with = [&pack[..], &["Show.S01E09.mkv"]].concat();
            assert_eq!(pick(&with, 1, 9), Some("Show.S01E09.mkv"), "{with:?}");
        }
    }
}

#[test]
fn a_name_gives_one_episode_or_not() {
    for (name, one) in [
        ("S.S01E04.mkv", true),
        ("S.S0104.mkv", true),
        ("S.1x04.mkv", true),
        ("S.S2024E04.mkv", true),
        ("S01E01-E10/S.S01E04.mkv", true),
        ("S.S01E04-E05.mkv", false),
        ("S.S01E04E05.mkv", false),
        ("S.1x04-1x05.mkv", false),
        ("S.S0104.S0105.mkv", false),
        ("S.S01.mkv", false),
        ("S.DD5.1x264.mkv", false),
    ] {
        assert_eq!(names::names_one_episode(name), one, "{name}");
    }
}

#[test]
fn old_style_rar_extensions_stop_at_y99_before_zip_z00() {
    for (ext, snn, order) in [
        ("r99", false, Some(100)),
        ("s00", true, Some(101)),
        ("s01", true, Some(102)),
        ("y98", true, Some(799)),
        ("y99", true, Some(800)),
        ("z00", false, None),
        ("z01", false, None),
    ] {
        let name = format!("Film.{ext}");
        assert_eq!(names::is_snn(&name), snn, "{name}");
        assert_eq!(
            names::archive_part_of(&name).map(|p| (p.naming, p.order)),
            order.map(|o| (Naming::Rar, o)),
            "{name}"
        );
        assert_eq!(names::is_archive(&name), order.is_some(), "{name}");
    }

    for (order, expected) in [
        (100, "Film.r99"),
        (101, "Film.s00"),
        (102, "Film.s01"),
        (799, "Film.y98"),
        (800, "Film.y99"),
        (801, "Film.r800"),
    ] {
        assert_eq!(
            names::volume_name_like("Film.r00", Naming::Rar, order).as_deref(),
            Some(expected),
            "order {order}"
        );
    }

    let make = |name: &str| NzbFile {
        subject: format!("\"{name}\""),
        name: name.to_owned(),
        segments: vec![NzbSegment {
            id: format!("{name}@x"),
            bytes: 1000,
            number: 1,
        }],
        had_duplicate_numbers: false,
    };
    let all = [
        make("Film.rar"),
        make("Film.y99"),
        make("Film.y98"),
        make("Film.z00"),
    ];
    let archives: Vec<_> = all.iter().filter(|f| names::is_archive(&f.name)).collect();
    let sets = names::archive_sets(&archives);
    assert_eq!(sets.len(), 1);
    let ordered: Vec<_> = sets[0].files.iter().map(|f| f.name.as_str()).collect();
    assert_eq!(ordered, ["Film.rar", "Film.y98", "Film.y99"]);
}

#[test]
fn says_nothing_requires_at_least_eight_characters() {
    for (name, nothing) in [
        ("a1b2c3d", false),
        ("a1b2c3d4", true),
        ("a1b2c3d4e", true),
        ("a1b2_+-", false),
        ("a1b2_+-=", true),
        ("a1b2_+-=9", true),
        ("a1b2c3d.01", false),
        ("a1b2c3d4.01", true),
        ("a1b2c3d4e.01", true),
    ] {
        assert_eq!(names::says_nothing(name), nothing, "{name}");
    }
}
