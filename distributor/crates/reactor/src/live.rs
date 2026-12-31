//! `GET /v1/health` and `GET /v1/live`: what the program is doing now, under the older program's names.

use std::collections::BTreeMap;
use std::sync::{Mutex, MutexGuard, PoisonError};

use axum::Json;
use axum::extract::State;
use infinidysk_nntp::ProviderStats;

use crate::checks::Checks;
use crate::login_test::hide;
use crate::state::AppState;
use crate::types::{Health, LiveCopy, LiveNow, PoolHealth, ProviderHealth};

/// The files being prepared or played: whoever works on one keeps its row true and takes it out.
#[derive(Default)]
pub struct Live(Mutex<BTreeMap<String, LiveCopy>>);

impl Live {
    fn rows(&self) -> MutexGuard<'_, BTreeMap<String, LiveCopy>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Changes the file's row, made when it has none.
    pub fn update(&self, file_id: &str, change: impl FnOnce(&mut LiveCopy)) {
        change(
            self.rows()
                .entry(file_id.to_owned())
                .or_insert_with(|| LiveCopy {
                    id: file_id.to_owned(),
                    backend: "kaiju".to_owned(),
                    ..LiveCopy::default()
                }),
        );
    }

    pub fn remove(&self, file_id: &str) {
        self.rows().remove(file_id);
    }
}

pub async fn get_health(State(app): State<AppState>) -> Json<Health> {
    let stats = app.usenet.client().stats();
    let config = app.config();
    let error = |s: &ProviderStats| {
        let said = s.connect_error.as_ref()?.to_string();
        let logins = config.providers.iter().map(|p| &p.login);
        Some(logins.fold(said, hide))
    };
    let rows = app.live.rows();
    Json(Health {
        configured: !config.providers.is_empty(),
        pool: PoolHealth {
            plan: sum(&stats, |s| s.max_connections),
            playback: Checks::connections(&app),
            open: sum(&stats, |s| s.live),
            busy: sum(&stats, |s| s.active),
            login_error: stats.iter().find_map(error),
        },
        providers: stats
            .iter()
            .map(|s| ProviderHealth {
                id: s.key.clone(),
                plan: s.max_connections,
                open: s.live,
                busy: s.active,
                priority: s.priority,
                login_error: error(s).unwrap_or_default(),
            })
            .collect(),
        playing: rows.values().any(|c| c.playing),
        copies: rows.len(),
    })
}

pub async fn get_live(State(app): State<AppState>) -> Json<LiveNow> {
    let stats = app.usenet.client().stats();
    let busy = sum(&stats, |s| s.active);
    Json(LiveNow {
        plan: sum(&stats, |s| s.max_connections),
        open: sum(&stats, |s| s.live),
        busy,
        by_copy: BTreeMap::new(),
        other: busy,
        copies: app.live.rows().values().cloned().collect(),
    })
}

fn sum(stats: &[ProviderStats], of: impl Fn(&ProviderStats) -> usize) -> usize {
    stats.iter().map(of).sum()
}
