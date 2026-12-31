//! Codename: Kaiju's own file (VENDORED.md): how much one connection carries at once. A question whether an article is
//! there (STAT) is answered in one line and a download (BODY) is not, so more questions than downloads fit. Both take
//! places of one pot, so who goes first and what is kept free count the same for both.

use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use tokio::sync::Semaphore;

use crate::Error;
use crate::pool::{Command, Pool, Request, effective_admission};
use crate::proof::free_places;

/// The places of one connection that carries `downloads` or `questions` at once: the least number both divide.
#[must_use]
pub const fn places(downloads: usize, questions: usize) -> usize {
    let (mut a, mut b) = (downloads, questions);
    while b != 0 {
        (a, b) = (b, a % b);
    }
    match downloads.checked_div(a) {
        Some(times) => times * questions,
        None => 0,
    }
}

/// How many connections of a plan of `plan` work that nobody waits for may use at once: those that may be open, less the
/// one a pool leaves to a player.
#[must_use]
pub const fn background_most(plan: usize) -> usize {
    let (open, reserve) = effective_admission(plan - free_places(plan), 1);
    open - reserve
}

/// What one connection carries at once: so many downloads, or so many questions, or some of both.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Room {
    downloads: usize,
    questions: usize,
}

impl Room {
    pub(crate) const fn new(downloads: usize, questions: usize) -> Self {
        Self {
            downloads,
            questions,
        }
    }

    pub(crate) const fn places(self) -> usize {
        places(self.downloads, self.questions)
    }

    /// The places one request takes, whatever its size.
    pub(crate) const fn cost(self, command: Command) -> usize {
        match command {
            Command::Body => self.places() / self.downloads,
            Command::Stat => self.places() / self.questions,
        }
    }

    /// The most requests of one kind.
    pub(crate) fn most(self) -> usize {
        self.downloads.max(self.questions)
    }

    /// Places already held by an optional popped `head` request plus those still in `sent`.
    fn taken(self, head: Option<Command>, sent: &VecDeque<Request>) -> usize {
        head.map_or(0, |command| self.cost(command))
            + sent.iter().map(|r| self.cost(r.command)).sum::<usize>()
    }

    /// Whether `next` may be sent while the answers to `sent` are still to come.
    pub(crate) fn fits(self, sent: &VecDeque<Request>, next: Command) -> bool {
        self.taken(None, sent) + self.cost(next) <= self.places()
    }

    /// Whether `next` fits alongside an optional popped `head` request and those still in `sent`.
    pub(crate) fn fits_more(
        self,
        head: Option<Command>,
        sent: &VecDeque<Request>,
        next: Command,
    ) -> bool {
        self.taken(head, sent) + self.cost(next) <= self.places()
    }

    /// Whether at least one more request could fit alongside `head` and `sent`.
    pub(crate) fn has_room(self, head: Option<Command>, sent: &VecDeque<Request>) -> bool {
        let smallest = self.cost(Command::Body).min(self.cost(Command::Stat));
        self.taken(head, sent) + smallest <= self.places()
    }
}

/// What is asked of one connection, sent or still in line for it.
pub(crate) struct Line {
    /// The places taken.
    pub(crate) taken: AtomicUsize,
    /// One for each question it carries at once. While most connections are dead, what was asked of them comes to the few
    /// that are left, and requests are sent in the order they came: so the questions past these wait beside the line, and
    /// a film's piece never waits behind them.
    turns: Semaphore,
}

impl Line {
    pub(crate) fn new(room: Room) -> Arc<Self> {
        Arc::new(Self {
            taken: AtomicUsize::new(0),
            turns: Semaphore::new(room.questions),
        })
    }
}

/// The places a request takes on its connection until this is dropped, sent or still in line for it.
pub(crate) struct Taken {
    line: Arc<Line>,
    places: usize,
    /// Whether it has one of the line's turns.
    turn: bool,
}

impl Taken {
    /// None yet.
    pub(crate) fn on(line: &Arc<Line>) -> Self {
        Self {
            line: Arc::clone(line),
            places: 0,
            turn: false,
        }
    }

    /// Takes `places`, once.
    pub(crate) fn take(&mut self, places: usize) {
        if self.places == 0 {
            self.line.taken.fetch_add(places, Ordering::Relaxed);
            self.places = places;
        }
    }

    /// Waits until fewer questions are in line than the connection carries.
    pub(crate) async fn wait_turn(&mut self) {
        if !self.turn
            && let Ok(turn) = self.line.turns.acquire().await
        {
            turn.forget();
            self.turn = true;
        }
    }

    /// Its caller asks elsewhere: the next question may come.
    pub(crate) fn end_turn(&mut self) {
        if std::mem::take(&mut self.turn) {
            self.line.turns.add_permits(1);
        }
    }
}

impl Drop for Taken {
    fn drop(&mut self) {
        self.end_turn();
        self.line.taken.fetch_sub(self.places, Ordering::Relaxed);
    }
}

impl Pool {
    /// Sends up to `questions` STATs down a connection, where it else sends as many as BODYs. For a new pool, before
    /// anything is asked of it. A budget it shares counts in [`places`], as its own does from now on.
    pub fn with_questions(mut self, questions: usize) -> Result<Self, Error> {
        if questions == 0 {
            return Err(Error::InvalidArgument("pool config"));
        }
        self.room = Room::new(self.pipeline_depth(), questions);
        let (cap, reserve) = effective_admission(self.max_connections(), self.room.places());
        self.admission().update_limits(cap, reserve);
        Ok(self)
    }
}
