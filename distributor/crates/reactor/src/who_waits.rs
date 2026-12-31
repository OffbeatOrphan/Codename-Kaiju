//! Who waits for a Prepare: the lane it was asked for in, and the press that raises it.

use std::convert::Infallible;

use tokio::sync::watch;
use tokio::time::Instant;

use crate::types::Lane;

/// How many of the Prepares under way a viewer waits for.
#[derive(Clone, Debug)]
pub struct Pressed(watch::Sender<usize>);

impl Default for Pressed {
    fn default() -> Self {
        Self(watch::Sender::new(0))
    }
}

impl Pressed {
    #[must_use]
    pub fn any(&self) -> bool {
        *self.0.borrow() > 0
    }

    /// Comes when a viewer waits for none.
    async fn over(&self) {
        // An error only when the sender is gone, which `self` holds.
        let _ = self.0.subscribe().wait_for(|count| *count == 0).await;
    }
}

struct Counted<'a>(&'a Pressed);

impl<'a> Counted<'a> {
    fn new(pressed: &'a Pressed) -> Self {
        pressed.0.send_modify(|count| *count += 1);
        Self(pressed)
    }
}

impl Drop for Counted<'_> {
    fn drop(&mut self) {
        self.0.0.send_modify(|count| *count -= 1);
    }
}

/// Shared by all the work of one Prepare, which looks here each time it asks for something. Raised is for good.
#[derive(Clone, Debug)]
pub struct WhoWaits {
    lane: Lane,
    /// Since when a viewer waits.
    since: watch::Sender<Option<Instant>>,
    pressed: Pressed,
}

impl WhoWaits {
    /// Work asked for at `began`, among others of which some are `pressed`. In [`Lane::Blocking`] a viewer waits from then
    /// on.
    #[must_use]
    pub fn new(lane: Lane, began: Instant, pressed: &Pressed) -> Self {
        let since = (lane == Lane::Blocking).then_some(began);
        Self {
            lane,
            since: watch::Sender::new(since),
            pressed: pressed.clone(),
        }
    }

    /// The lane to ask in now.
    #[must_use]
    pub fn lane(&self) -> Lane {
        if self.since.borrow().is_some() {
            Lane::Blocking
        } else {
            self.lane
        }
    }

    /// A viewer waits for it from now on. A second press changes nothing.
    pub fn raise(&self) {
        self.since.send_if_modified(|since| {
            let first = since.is_none();
            since.get_or_insert_with(Instant::now);
            first
        });
    }

    /// Comes once a viewer waits, and says since when.
    pub async fn raised(&self) -> Instant {
        let mut hears = self.since.subscribe();
        let since = hears.wait_for(Option::is_some).await;
        match since.ok().and_then(|since| *since) {
            Some(since) => since,
            // Not while `self` holds the sender.
            None => std::future::pending().await,
        }
    }

    /// Counts it among the pressed ones from the press on, for as long as this is awaited. Never comes.
    pub async fn count(&self) -> Infallible {
        self.raised().await;
        let _counted = Counted::new(&self.pressed);
        std::future::pending().await
    }

    /// Whether a viewer waits for another one, and not for this.
    #[must_use]
    pub fn goes_after(&self) -> bool {
        self.lane() != Lane::Blocking && self.pressed.any()
    }

    /// Comes when no viewer waits for another one.
    pub async fn others_first(&self) {
        self.pressed.over().await;
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use futures_util::FutureExt;

    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_press_raises_for_good_and_the_first_one_counts() {
        let began = Instant::now();
        let who = WhoWaits::new(Lane::Background, began, &Pressed::default());
        assert_eq!(who.lane(), Lane::Background);
        let also = who.clone();
        let hears = tokio::spawn(async move { also.raised().await });
        for _ in 0..2 {
            tokio::time::advance(Duration::from_secs(1)).await;
            who.raise();
        }
        assert_eq!(who.lane(), Lane::Blocking);
        assert_eq!(hears.await.expect("heard"), began + Duration::from_secs(1));
    }

    #[tokio::test(start_paused = true)]
    async fn a_pressed_copy_is_waited_for_from_its_start() {
        let began = Instant::now();
        let who = WhoWaits::new(Lane::Blocking, began, &Pressed::default());
        tokio::time::advance(Duration::from_secs(1)).await;
        who.raise();
        assert_eq!((who.lane(), who.raised().await), (Lane::Blocking, began));
    }

    #[tokio::test]
    async fn work_nobody_waits_for_goes_after_a_pressed_one_until_that_ends() {
        let pressed = Pressed::default();
        let of = |lane| WhoWaits::new(lane, Instant::now(), &pressed);
        let (early, late) = (of(Lane::Background), of(Lane::Background));
        let mut lasts = Box::pin(late.count());
        assert!((&mut lasts).now_or_never().is_none());
        assert!(!early.goes_after(), "nobody pressed yet");
        late.raise();
        assert!((&mut lasts).now_or_never().is_none());
        assert!(early.goes_after() && !late.goes_after());
        assert!(early.others_first().now_or_never().is_none());
        drop(lasts);
        assert!(!early.goes_after());
        assert!(early.others_first().now_or_never().is_some());
    }
}
