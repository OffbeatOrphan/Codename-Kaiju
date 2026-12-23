//! How long a video is, from its own header. None whenever the bytes do not say: an unknown
//! length never counts against a Source, and a short one is no fault either. Codename: Kaiju puts such a Source last by
//! itself (`GoesLastError`), so this refuses nothing.

use std::ops::ControlFlow;

const SEGMENT: u64 = 0x1853_8067;
const INFO: u64 = 0x1549_a966;
const SCALE: u64 = 0x002a_d7b1;
const DURATION: u64 = 0x4489;
const CLUSTER: u64 = 0x1f43_b675;

/// What a header says.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Said {
    Seconds(f64),
    /// It will not say, however much is read.
    Nothing,
    /// Read again with the file's bytes from here: an MP4 whose `moov` is further on.
    From(u64),
}

fn number(b: &[u8]) -> u64 {
    b.iter().fold(0, |n, x| n << 8 | u64::from(*x))
}

/// An EBML number and the bytes it takes; an id keeps its length marker. `u64::MAX`: a size that is unknown.
fn vint(b: &[u8], id: bool) -> Option<(u64, usize)> {
    let len = b.first()?.leading_zeros() as usize + 1;
    let value = number(b.get(..len).filter(|_| len <= 8)?);
    let mask = (1 << (7 * len)) - 1;
    Some(match value & mask {
        _ if id => (value, len),
        size if size == mask => (u64::MAX, len),
        size => (size, len),
    })
}

/// An element: its id, its size and where its content starts.
fn element(b: &[u8], at: usize) -> Option<(u64, u64, usize)> {
    let (id, a) = vint(b.get(at..)?, true)?;
    let (size, c) = vint(b.get(at + a..)?, false)?;
    Some((id, size, at + a + c))
}

#[allow(
    clippy::cast_precision_loss,
    reason = "a scale and a film's length are far under 2^52"
)]
fn matroska(b: &[u8]) -> Option<f64> {
    let mut at = 0;
    loop {
        let (id, size, start) = element(b, at)?;
        if id == SEGMENT {
            at = start;
            continue;
        }
        let end = start.checked_add(usize::try_from(size).ok()?)?;
        if id == CLUSTER {
            return None;
        }
        if id != INFO {
            at = end;
            continue;
        }
        let info = b.get(start..end)?;
        let (mut scale, mut length, mut at) = (1_000_000, None, 0);
        while at < info.len() {
            let (id, size, start) = element(info, at)?;
            at = start.checked_add(usize::try_from(size).ok()?)?;
            let value = info.get(start..at)?;
            match (id, value.len()) {
                (SCALE, 1..=8) => scale = number(value),
                (DURATION, 4) => {
                    length = Some(f64::from(f32::from_be_bytes(value.try_into().ok()?)));
                }
                (DURATION, 8) => length = Some(f64::from_be_bytes(value.try_into().ok()?)),
                _ => {}
            }
        }
        return Some(length? * scale as f64 / 1e9);
    }
}

/// Calls `each` with a box's name, its content and its end, until it breaks. The end can be past the bytes read.
fn boxes<T>(b: &[u8], mut each: impl FnMut(&[u8], &[u8], u64) -> ControlFlow<T>) -> Option<T> {
    let mut at = 0u64;
    loop {
        let rest = b.get(usize::try_from(at).ok()?..)?;
        let (mut size, mut head) = (number(rest.get(..4)?), 8);
        if size == 1 {
            (size, head) = (number(rest.get(8..16)?), 16);
        }
        if size < head as u64 {
            return None;
        }
        let end = at.checked_add(size)?;
        let whole = usize::try_from(size).unwrap_or(usize::MAX).min(rest.len());
        let content = rest.get(head..whole).unwrap_or_default();
        if let ControlFlow::Break(said) = each(rest.get(4..8)?, content, end) {
            return Some(said);
        }
        at = end;
    }
}

#[allow(
    clippy::cast_precision_loss,
    reason = "a film's length is far under 2^52"
)]
fn movie(moov: &[u8]) -> Option<f64> {
    let (mut length, mut fragments) = (None, false);
    boxes(moov, |name, b, _| {
        match name {
            b"mvex" => fragments = true, // its header does not give the whole length then
            b"mvhd" => {
                let (scale, ticks) = if b.first() == Some(&1) {
                    (20..24, 24..32)
                } else {
                    (12..16, 16..20)
                };
                length = b
                    .get(scale)
                    .zip(b.get(ticks))
                    .map(|(s, t)| number(t) as f64 / number(s) as f64);
            }
            _ => {}
        }
        ControlFlow::<()>::Continue(())
    });
    length.filter(|_| !fragments)
}

/// The length the bytes `b` give, which start at `at` in a file of `size` bytes: its start, or where [`Said::From`] said.
pub fn read(b: &[u8], at: u64, size: u64) -> Said {
    let length = if at == 0 && b.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        matroska(b)
    } else if at > 0 || b.get(4..8) == Some(b"ftyp") {
        let mut next = 0;
        let moov = boxes(b, |name, content, end| {
            next = end;
            if name == b"moov" {
                ControlFlow::Break(movie(content))
            } else {
                ControlFlow::Continue(())
            }
        });
        if moov.is_none() && at == 0 && next > b.len() as u64 && next < size {
            return Said::From(next);
        }
        moov.flatten()
    } else {
        None
    };
    match length {
        Some(s) if s.is_finite() && s > 0.0 => Said::Seconds((s * 10.0).round() / 10.0),
        _ => Said::Nothing,
    }
}
