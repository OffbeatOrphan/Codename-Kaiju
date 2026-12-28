//! Ours, not upstream's (`distributor/VENDORED.md`): a size a header states is checked before it is used, and a 7z's
//! header is read in a time that its length sets.

use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use infinidysk_archive::crypt::{BLOCK, Cipher, Derived};
use infinidysk_archive::rar::{Scanner, Step};
use infinidysk_archive::{Error, sevenzip};
use simd_yenc::crc32;

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(format!(
        "{}/tests/fixtures/{name}",
        env!("CARGO_MANIFEST_DIR")
    ))
    .expect("fixture exists")
}

/// A RAR5 number of ten bytes, the longest there is.
fn vint10(n: u64) -> [u8; 10] {
    let mut out = [0; 10];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::try_from((n >> (7 * i)) & 0x7f).expect("7 bits") | 0x80;
    }
    out[9] &= 0x7f;
    out
}

/// Where each header of `aes-5hp.rar` starts once its headers are encrypted, and their key.
fn encrypted_headers(vol: &[u8]) -> (Vec<usize>, Derived) {
    let mut scanner = Scanner::new();
    let (mut at, mut buf) = (0, &vol[..0]);
    let (mut starts, mut key) = (Vec::new(), None);
    // Given only the bytes it asks for, the scanner asks for each header where it starts.
    loop {
        match scanner.next(at as u64, buf).expect("a sound archive") {
            Step::Need { offset, len } => {
                let start = usize::try_from(offset).expect("small");
                let end = (start + usize::try_from(len).expect("small")).min(vol.len());
                if key.is_some() && starts.last() != Some(&start) {
                    starts.push(start);
                }
                (at, buf) = (start, &vol[start..end]);
            }
            Step::Key(kdf) => {
                let derived = kdf.derive("test").expect("its password");
                scanner.add_key(kdf, derived.clone());
                key = Some(derived);
            }
            Step::Entry(_) => {}
            Step::End { .. } => return (starts, key.expect("its headers are encrypted")),
        }
    }
}

/// The volume, with the first block of the encrypted header at `at` reading as `first`.
fn with_first_block(vol: &[u8], at: usize, key: &Derived, first: [u8; BLOCK]) -> Vec<u8> {
    let mut vol = vol.to_vec();
    // CBC: a block's plain bytes are its decryption XOR the IV before it, so the IV sets what it reads as.
    let mut plain: [u8; BLOCK] = vol[at + BLOCK..at + 2 * BLOCK].try_into().expect("a block");
    Cipher::new(&key.key).decrypt(&mut [0; BLOCK], &mut plain);
    for i in 0..BLOCK {
        vol[at + i] = plain[i] ^ first[i];
    }
    vol
}

fn scan(vol: &[u8], key: &Derived) -> Result<(), Error> {
    let mut scanner = Scanner::new();
    loop {
        match scanner.next(0, vol)? {
            Step::Key(kdf) => scanner.add_key(kdf, key.clone()),
            Step::Entry(_) => {}
            Step::Need { .. } | Step::End { .. } => return Ok(()),
        }
    }
}

#[test]
fn an_encrypted_rar5_header_as_long_as_a_number_can_say_is_refused() {
    let vol = fixture("aes-5hp.rar");
    let (starts, key) = encrypted_headers(&vol);
    assert!(starts.len() >= 2, "{starts:?}");
    assert_eq!(scan(&vol, &key), Ok(()));
    // Lengths that no header has, written in the ten bytes a length may take.
    for size in [u64::MAX - 12, u64::MAX] {
        let mut first = [0; BLOCK];
        first[4..14].copy_from_slice(&vint10(size));
        first[14] = 1;
        // The first encrypted header cannot tell such a length from a wrong key; a later one can.
        assert_eq!(
            scan(&with_first_block(&vol, starts[0], &key, first), &key),
            Err(Error::WrongPassword),
            "{size}"
        );
        assert_eq!(
            scan(&with_first_block(&vol, starts[1], &key, first), &key),
            Err(Error::Corrupt {
                offset: starts[1] as u64,
                reason: "header size",
            }),
            "{size} in a later header"
        );
    }
}

/// A 7z that is its header alone, not packed.
fn seven(head: &[u8]) -> Vec<u8> {
    let start = [
        &0u64.to_le_bytes()[..],
        &(head.len() as u64).to_le_bytes(),
        &crc32(0, head).to_le_bytes(),
    ]
    .concat();
    [
        &b"7z\xbc\xaf\x27\x1c\x00\x04"[..],
        &crc32(0, &start).to_le_bytes(),
        &start,
        head,
    ]
    .concat()
}

/// A 7z number of four bytes.
fn num(n: usize) -> Vec<u8> {
    let n = u32::try_from(n).expect("small").to_le_bytes();
    assert_eq!(n[3], 0, "three bytes hold it");
    [&[0xe0][..], &n[..3]].concat()
}

fn repeated(what: [u8; 2], times: usize) -> impl Iterator<Item = u8> {
    std::iter::repeat_n(what, times).flatten()
}

/// The Reactor's limit for a 7z's header and what is kept of it.
const REACTORS: usize = 32 << 20;
/// The time a header of these tests may take: each is read in a fraction of it.
const SOON: Duration = Duration::from_secs(6);

/// Reads a 7z that is `head` alone, on a thread of its own, and waits `SOON` for it.
fn read_soon(limit: usize, head: &[u8]) -> Result<Vec<sevenzip::Entry>, Error> {
    let archive = seven(head);
    let (done, said) = mpsc::channel();
    thread::spawn(move || {
        let _ = done.send(sevenzip::Reader::with_limit(limit).next(0, &archive));
    });
    let said = said
        .recv_timeout(SOON)
        .expect("a header is read in a time that its length sets");
    match said? {
        sevenzip::Step::Done(entries) => Ok(entries),
        step => panic!("the whole archive was given: {step:?}"),
    }
}

fn corrupt(reason: &'static str) -> Result<Vec<sevenzip::Entry>, Error> {
    Err(Error::Corrupt { offset: 32, reason })
}

#[test]
fn a_7z_gives_its_substreams_checksums_once() {
    // One folder of one coder, cut in two substreams of no bytes, and their checksums.
    let once = [1, 4, 7, 11, 1, 0, 1, 0, 12, 0, 0, 8, 13, 2, 9, 0, 10, 1];
    let sums = [0; 8];
    let head = [&once[..], &sums, &[0, 0, 0]].concat();
    assert_eq!(read_soon(REACTORS, &head), Ok(Vec::new()));
    // The checksums a second time.
    let head = [&once[..], &sums, &[10, 1, 0, 0, 0]].concat();
    assert_eq!(
        read_soon(REACTORS, &head),
        corrupt("unknown substreams property")
    );
}

#[test]
fn a_7z_describes_its_substreams_once_in_a_list_of_streams() {
    // One folder without a coder, and its substreams as they are without a word of them.
    let once = [1, 4, 7, 11, 1, 0, 0, 12, 0, 8, 0];
    let head = [&once[..], &[0, 0]].concat();
    assert_eq!(read_soon(REACTORS, &head), Ok(Vec::new()));
    // The substreams a second time.
    let head = [&once[..], &[8, 0, 0, 0]].concat();
    assert_eq!(
        read_soon(REACTORS, &head),
        corrupt("unknown streams property")
    );
}

/// Which files are empty may be said more than once: reading that takes as long as the words are, not as long as the
/// list of files times them.
#[test]
fn which_files_of_a_7z_are_empty_is_read_in_a_time_that_its_length_sets() {
    let (files, more) = (120_000, 1_200_000);
    // Files that all have a stream, so none can be an empty file.
    let mut head = vec![1, 5];
    head.extend(num(files));
    head.extend(repeated([15, 0], more));
    head.extend([0, 0]);
    assert_eq!(
        read_soon(REACTORS, &head),
        corrupt("more files than streams")
    );
}

/// Where a folder's packed streams start is known from the folder before it.
#[test]
fn the_folders_of_a_7z_are_placed_in_a_time_that_their_number_sets() {
    let folders = 250_000;
    // Each folder has one coder and one packed stream of no bytes.
    let mut head = vec![1, 4, 6, 0];
    head.extend(num(folders));
    head.push(9);
    head.extend(vec![0; folders]);
    head.extend([0, 7, 11]);
    head.extend(num(folders));
    head.push(0);
    head.extend(repeated([1, 0], folders));
    head.push(12);
    head.extend(vec![0; folders]);
    head.extend([0, 0, 0]);
    // More folders than the Reactor's limit lets it keep: the reader's own limit.
    assert_eq!(read_soon(256 << 20, &head), Ok(Vec::new()));
}

#[test]
fn each_folder_of_a_7z_starts_where_the_packed_streams_before_it_end() {
    // Three stored folders of 5, 7 and 11 bytes, and a file in each.
    let mut head = vec![1, 4, 6, 0, 3, 9, 5, 7, 11, 0, 7, 11, 3, 0];
    head.extend([1, 1, 0].repeat(3));
    head.extend([12, 5, 7, 11, 0, 0, 5, 3, 0x11, 13, 0]);
    head.extend("a\0b\0c\0".encode_utf16().flat_map(u16::to_le_bytes));
    head.extend([0, 0]);
    let found: Vec<_> = read_soon(REACTORS, &head)
        .expect("a sound header")
        .into_iter()
        .map(|e| (e.name, e.data))
        .collect();
    assert_eq!(
        found,
        [
            ("a".to_owned(), Some(32..37)),
            ("b".to_owned(), Some(37..44)),
            ("c".to_owned(), Some(44..55)),
        ]
    );
}
