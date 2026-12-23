//! Reads a `Range` header (RFC 9110). A bad one means the whole file, never 416: players recover from that.

use std::ops::Range;

use axum::http::{HeaderMap, header};
use http_range::ParseOptions;

/// The bytes asked for, of a file of `size`. `None`: the whole file, for no `Range`, a bad one, more than one, and an
/// `If-Range` that names another file. `etag` is the file's own, in its quotes.
#[must_use]
pub fn asked(headers: &HeaderMap, etag: &str, size: u64) -> Option<Range<u64>> {
    if headers
        .get(header::IF_RANGE)
        .is_some_and(|given| given.as_bytes() != etag.as_bytes())
    {
        return None;
    }
    let mut given = headers.get_all(header::RANGE).iter();
    let (Some(range), None) = (given.next(), given.next()) else {
        return None;
    };
    let ranges = ParseOptions::strict()
        .parse_bytes(range.as_bytes(), size)
        .ok()?;
    let [one] = ranges[..] else { return None };
    (one.length > 0).then(|| one.start..one.start + one.length)
}

#[cfg(test)]
mod tests {
    use axum::http::HeaderValue;

    use super::*;

    fn of(range: &str, size: u64) -> Option<Range<u64>> {
        let value = HeaderValue::from_str(range).expect("a header's text");
        asked(
            &HeaderMap::from_iter([(header::RANGE, value)]),
            "\"f\"",
            size,
        )
    }

    #[test]
    fn a_first_byte_at_each_edge_of_the_file() {
        for (first, want) in [
            (0, Some(0..100)),
            (98, Some(98..100)),
            (99, Some(99..100)),
            (100, None),
            (101, None),
        ] {
            assert_eq!(of(&format!("bytes={first}-"), 100), want, "{first}");
        }
    }

    #[test]
    fn a_last_byte_at_each_edge_of_the_file() {
        for (last, want) in [
            (0, 0..1),
            (98, 0..99),
            (99, 0..100),
            (100, 0..100),
            (101, 0..100),
        ] {
            assert_eq!(of(&format!("bytes=0-{last}"), 100), Some(want), "{last}");
        }
    }

    #[test]
    fn the_last_bytes_of_the_file() {
        for (count, want) in [
            (0, None),
            (1, Some(99..100)),
            (99, Some(1..100)),
            (100, Some(0..100)),
            (101, Some(0..100)),
        ] {
            assert_eq!(of(&format!("bytes=-{count}"), 100), want, "{count}");
        }
    }

    #[test]
    fn numbers_too_big_for_a_u64() {
        let big = "99999999999999999999999";
        assert_eq!(of(&format!("bytes=5-{big}"), 100), Some(5..100));
        assert_eq!(of(&format!("bytes=-{big}"), 100), Some(0..100));
        assert_eq!(of(&format!("bytes={big}-"), 100), None);
    }

    #[test]
    fn a_bad_range_is_the_whole_file() {
        for bad in [
            "",
            "bytes",
            "bytes=",
            "bytes=-",
            "bytes=5-4",
            "bytes=a-b",
            "items=0-1",
            "bytes=0-1,5-6",
        ] {
            assert_eq!(of(bad, 100), None, "{bad:?}");
        }
        assert_eq!(asked(&HeaderMap::new(), "\"f\"", 100), None);
    }

    #[test]
    fn files_of_0_and_1_bytes() {
        assert_eq!(of("bytes=0-", 0), None);
        assert_eq!(of("bytes=-1", 0), None);
        assert_eq!(of("bytes=0-", 1), Some(0..1));
        assert_eq!(of("bytes=1-", 1), None);
    }

    #[test]
    fn two_range_headers_are_the_whole_file() {
        let mut headers = HeaderMap::new();
        headers.append(header::RANGE, HeaderValue::from_static("bytes=0-1"));
        headers.append(header::RANGE, HeaderValue::from_static("bytes=0-1"));
        assert_eq!(asked(&headers, "\"f\"", 100), None);
    }

    #[test]
    fn if_range_holds_only_for_this_very_file() {
        let mut headers = HeaderMap::new();
        headers.insert(header::RANGE, HeaderValue::from_static("bytes=1-2"));
        for (given, want) in [
            ("\"f\"", Some(1..3)),
            ("\"g\"", None),
            ("W/\"f\"", None),
            ("Tue, 22 Dec 2026 10:00:00 GMT", None),
        ] {
            headers.insert(header::IF_RANGE, HeaderValue::from_static(given));
            assert_eq!(asked(&headers, "\"f\"", 100), want, "{given}");
        }
    }
}
