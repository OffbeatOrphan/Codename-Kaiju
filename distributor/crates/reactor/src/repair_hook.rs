//! Where repaired articles come from. Nothing is repaired today: [`NoopRepair`].

use std::sync::Arc;

use infinidysk_nntp::{ArticleFuture, Body, RepairKey};

pub trait RepairLookup: Send + Sync {
    /// `None` at once when there is no repair for the article: the provider is asked. A reader also asks only to learn
    /// whether there is one, and drops the answer: the work belongs in the future.
    fn lookup(self: Arc<Self>, key: RepairKey<'_>) -> Option<ArticleFuture<'_, Option<Body>>>;
}

pub struct NoopRepair;

impl RepairLookup for NoopRepair {
    fn lookup(self: Arc<Self>, _key: RepairKey<'_>) -> Option<ArticleFuture<'_, Option<Body>>> {
        None
    }
}

/// The lookup as the shared client asks it, below every reader.
pub fn for_client(repairs: Arc<dyn RepairLookup>) -> infinidysk_nntp::RepairLookup {
    Box::new(move |key| Arc::clone(&repairs).lookup(key))
}
