//! Codename: Kaiju's own file (VENDORED.md): when a connection was last heard from, by the clock on the wall. The other
//! clocks here stand still while the machine sleeps, so by them a connection that died meanwhile was just used.

use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// A connection without work and unheard for longer than this slept with the machine: awake, the pool closes one
/// sooner.
const SLEPT_LIMIT: Duration = Duration::from_secs(70);
/// How long a provider has to answer the QUIT of such a connection. Its place in the plan is held meanwhile, and it
/// has probably died.
pub(crate) const SLEPT_QUIT_WAIT: Duration = Duration::from_millis(500);

/// The time of day; a test gives its own.
#[derive(Clone)]
pub(crate) struct WallClock(pub(crate) Arc<dyn Fn() -> SystemTime + Send + Sync>);

impl Default for WallClock {
    fn default() -> Self {
        Self(Arc::new(SystemTime::now))
    }
}

impl fmt::Debug for WallClock {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("WallClock")
    }
}

impl WallClock {
    fn now_ms(&self) -> u64 {
        let since = (self.0)().duration_since(UNIX_EPOCH).unwrap_or_default();
        u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
    }

    /// The connection was heard from now.
    pub(crate) fn stamp(&self, heard: &AtomicU64) {
        heard.store(self.now_ms(), Ordering::Relaxed);
    }

    /// Whether the machine slept since. A clock that was set back says no.
    pub(crate) fn slept(&self, heard: &AtomicU64) -> bool {
        let unheard = self.now_ms().saturating_sub(heard.load(Ordering::Relaxed));
        Duration::from_millis(unheard) > SLEPT_LIMIT
    }
}
