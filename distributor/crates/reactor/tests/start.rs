//! How the built program starts: its options, and the control socket it makes.
#![allow(clippy::unwrap_used, reason = "a test's helpers may")]

use std::io::{BufRead, BufReader};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// The program with every option it needs, all of them in `folder`. It ends when its stdin closes.
fn command(folder: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_kaiju-distributor"));
    for (option, name) in [
        ("-socket", "control.sock"),
        ("-data", "data"),
        ("-cache", "cache"),
    ] {
        command.arg(option).arg(folder.join(name));
    }
    command.stderr(Stdio::null());
    command
}

#[test]
fn every_option_is_required() {
    let folder = tempfile::tempdir().unwrap();
    let whole = command(folder.path());
    let given: Vec<_> = whole.get_args().collect();
    for (left_out, name) in [(0, "-socket"), (2, "-data"), (4, "-cache")] {
        let mut some = given.clone();
        some.drain(left_out..left_out + 2);
        let ended = Command::new(whole.get_program())
            .args(some)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        let said = String::from_utf8(ended.stderr).unwrap();
        assert!(!ended.status.success(), "it starts without {name}");
        assert!(said.contains(&format!("{name} is required")), "{said}");
    }
}

#[test]
fn nobody_else_can_ever_open_the_socket() {
    // Its mode is read as soon as it is there: one made open and closed after shows in some of these.
    for _ in 0..30 {
        let folder = tempfile::tempdir().unwrap();
        let socket = folder.path().join("control.sock");
        let mut child = command(folder.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let began = Instant::now();
        let mode = loop {
            if let Ok(is) = std::fs::symlink_metadata(&socket) {
                break is.permissions().mode() & 0o777;
            }
            assert!(began.elapsed() < Duration::from_secs(20), "no socket");
        };
        drop(child.stdin.take());
        child.wait().unwrap();
        assert_eq!(mode, 0o600, "{mode:o}");
    }
}

#[test]
fn a_socket_left_behind_is_replaced() {
    let folder = tempfile::tempdir().unwrap();
    let socket = folder.path().join("control.sock");
    drop(UnixListener::bind(&socket).unwrap()); // nobody listens now, and the file stays
    let mut child = command(folder.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut said = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut said)
        .unwrap();
    assert_eq!(said, "ready\n");
    assert!(UnixStream::connect(&socket).is_ok());
    drop(child.stdin.take());
    assert!(child.wait().unwrap().success());
}

#[test]
fn a_file_that_is_no_socket_is_left_alone() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("control.sock");
    std::fs::write(&file, "mine").unwrap();
    let ended = command(folder.path()).stdin(Stdio::null()).status();
    assert!(!ended.unwrap().success());
    assert_eq!(std::fs::read(&file).unwrap(), b"mine");
}

#[test]
fn one_that_fails_once_it_listens_leaves_no_socket() {
    let folder = tempfile::tempdir().unwrap();
    let (nobody_reads, stdout) = std::io::pipe().unwrap();
    drop(nobody_reads);
    let mut child = command(folder.path())
        .stdin(Stdio::piped())
        .stdout(stdout)
        .spawn()
        .unwrap();
    assert!(!child.wait().unwrap().success(), "it could not say ready");
    assert!(!folder.path().join("control.sock").exists());
}

#[test]
fn data_and_cache_folders_are_made_and_tightened_to_0700() {
    let folder = tempfile::tempdir().unwrap();
    let existing = folder.path().join("data");
    std::fs::create_dir(&existing).unwrap();
    std::fs::set_permissions(&existing, std::fs::Permissions::from_mode(0o755)).unwrap();

    let mut child = command(folder.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut said = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut said)
        .unwrap();
    assert_eq!(said, "ready\n");

    for name in ["data", "cache"] {
        let mode = std::fs::symlink_metadata(folder.path().join(name))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o700, "{name}: {mode:o}");
    }
    drop(child.stdin.take());
    assert!(child.wait().unwrap().success());
}
