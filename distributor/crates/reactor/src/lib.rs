//! The Yamata Reactor: one program that prepares and streams a film from Usenet, driven over `control.sock` (CONTRACT.md).

pub mod catalog;
pub mod check_ahead;
pub mod checks;
pub mod config;
pub mod duration;
pub mod gate;
pub mod http_range;
pub mod live;
pub mod login_test;
pub mod names;
pub mod notices;
pub mod nzb;
pub mod prepare;
pub mod repair_hook;
pub mod server;
pub mod state;
pub mod stream;
pub mod types;
pub mod usenet;
pub mod who_waits;
