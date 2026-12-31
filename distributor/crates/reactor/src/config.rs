//! `POST /v1/config`: every provider, number, cap and limit, checked whole before any of it is used.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::extract::{Request, State};
use infinidysk_nntp::{
    Credentials, Downloads, Endpoint, Error, Pool, PoolConfig, Provider, TlsMode, background_most,
};

use crate::state::AppState;
use crate::types::{
    AccountType, ApiError, Config, Configured, MAX_BODY_BYTES, ProviderLogin, ProviderSpec,
    Settings, read_json,
};
use crate::usenet::{Carries, Usenet};

pub(crate) const NNTP_TIMEOUT: Duration = Duration::from_secs(10);
const IDLE: Duration = Duration::from_secs(60);
const MAX_CONNECTIONS: usize = 1000;

pub async fn post_config(
    State(app): State<AppState>,
    request: Request,
) -> Result<Json<Configured>, ApiError> {
    let config: Config = read_json(request, MAX_BODY_BYTES).await?;
    check(&config).map_err(ApiError::bad_request)?;
    let _one_at_a_time = app.configuring.lock().await;
    let old = app.config();
    let connections = connections(&config);
    let carries = Carries::of(&config.settings);
    // The same providers keep their open connections.
    if old.providers != config.providers || Carries::of(&old.settings) != carries {
        connect(&app.usenet, &config)
            .map_err(|_| ApiError::bad_request("a provider's host is not a server's name"))?;
    }
    app.set_config(config.clone());
    app.prepares.configure(&config).await;
    app.streams.configure(&config).await;
    app.checks.configure();
    tracing::info!(
        "config applied: {} provider(s), {connections} connection(s)",
        config.providers.len()
    );
    Ok(Json(Configured {
        providers: config.providers.len(),
        connections,
    }))
}

fn connections(config: &Config) -> usize {
    config.providers.iter().map(|p| p.connections).sum()
}

/// Every request goes to the providers of `config` from now on.
pub(crate) fn connect(usenet: &Usenet, config: &Config) -> Result<(), Error> {
    let carries = Carries::of(&config.settings);
    let pools = pools(config, connections(config), carries)?;
    usenet.set_providers(pools, background_connections(&config.providers), carries);
    Ok(())
}

pub(crate) fn endpoint(login: &ProviderLogin) -> Result<Endpoint, Error> {
    let tls = match (login.tls, login.verify_tls) {
        (false, _) => TlsMode::Plain,
        (true, true) => TlsMode::Verified,
        (true, false) => TlsMode::Unverified,
    };
    let credentials = (!login.username.is_empty()).then(|| Credentials {
        username: login.username.clone(),
        password: login.password.clone(),
    });
    Endpoint::new(
        login.host.trim(),
        login.port,
        tls,
        credentials,
        NNTP_TIMEOUT,
    )
}

/// A blank name is no name: two unnamed providers must never count as one backbone.
fn backbone(spec: &ProviderSpec) -> Option<String> {
    let name = spec.backbone.as_deref()?.trim();
    (!name.is_empty()).then(|| name.to_owned())
}

fn priority(spec: &ProviderSpec) -> u32 {
    spec.priority
        .unwrap_or_else(|| u32::from(spec.account_type == AccountType::Block))
}

/// So many connections work nobody waits for leaves to a press: as many as stay open after a Prepare.
const LEFT_TO_A_PRESS: usize = 12;

/// How many connections of a plan work nobody waits for may use, counted as its pool does: without the places a plan keeps
/// free. A plan too small for [`LEFT_TO_A_PRESS`] and as many for that work leaves a press one.
const fn background_of(plan: usize) -> usize {
    let but_one = background_most(plan);
    let rest = (but_one + 1).saturating_sub(LEFT_TO_A_PRESS);
    if rest >= LEFT_TO_A_PRESS {
        rest
    } else {
        but_one
    }
}

/// How many connections' worth of requests nobody waits for the providers asked first take at once.
pub(crate) fn background_connections(providers: &[ProviderSpec]) -> usize {
    let first = providers.iter().map(priority).min();
    providers
        .iter()
        .filter(|spec| Some(priority(spec)) == first)
        .map(|spec| background_of(spec.connections))
        .sum()
}

fn pools(config: &Config, connections: usize, carries: Carries) -> Result<Vec<Provider>, Error> {
    let downloads = Downloads::new(connections * carries.places());
    config
        .providers
        .iter()
        .map(|spec| {
            let limits = PoolConfig {
                max_connections: spec.connections,
                pipeline_depth: carries.downloads,
                idle_timeout: IDLE,
                min_connections: 0,
            };
            Ok(Provider {
                pool: Pool::new(endpoint(&spec.login)?, limits, Arc::clone(&downloads))?
                    .with_questions(carries.questions)?,
                key: spec.id.clone(),
                name: spec.id.clone(),
                priority: priority(spec),
                backbone: backbone(spec),
            })
        })
        .collect()
}

pub(crate) fn check_login(login: &ProviderLogin) -> Result<(), String> {
    if login.host.trim().is_empty() {
        return Err("host is required".into());
    }
    if login.port == 0 {
        return Err("port must be in 1..65535".into());
    }
    Ok(())
}

fn check(config: &Config) -> Result<(), String> {
    let mut ids = HashSet::new();
    for spec in &config.providers {
        check_login(&spec.login)?;
        if spec.id.trim().is_empty() || !ids.insert(&spec.id) {
            return Err("each provider needs an id of its own".into());
        }
        within("connections", spec.connections, 1, MAX_CONNECTIONS)?;
    }
    check_settings(&config.settings)?;
    let l = &config.limits;
    if [l.max_prepares, l.max_streams, l.max_streams_per_biome].contains(&Some(0)) {
        return Err("a limit must be at least 1, or null for none".into());
    }
    Ok(())
}

fn within<T: Copy + PartialOrd + std::fmt::Display>(
    name: &str,
    v: T,
    lo: T,
    hi: T,
) -> Result<(), String> {
    if v >= lo && v <= hi {
        Ok(())
    } else {
        Err(format!("{name} must be in {lo}..{hi}"))
    }
}

/// The same bounds as `src/config/distributorSettings.ts`.
fn check_settings(s: &Settings) -> Result<(), String> {
    within("piece_inflight", s.piece_inflight, 1, 20)?;
    within("stat_inflight", s.stat_inflight, 1, 100)?;
    within("check_ahead_inflight", s.check_ahead_inflight, 4, 1000)?;
    within("gate_threshold", s.gate_threshold, 300, 2000)?;
    within("slow_copy_sec", s.slow_copy_sec, 1.0, 10.0)?;
    within("gate_wait_sec", s.gate_wait_sec, 1.0, 10.0)?;
    within("retry_late_sec", s.retry_late_sec, 0.1, 10.0)?;
    within("silent_provider_sec", s.silent_provider_sec, 0.2, 30.0)?;
    within("big_hole_pieces", s.big_hole_pieces, 1, 100)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn spec(connections: usize, priority: u32) -> ProviderSpec {
        serde_json::from_value(json!({"id": "one", "host": "h", "port": 119, "tls": false, "username": "",
                                      "password": "", "connections": connections, "priority": priority}))
        .expect("a provider")
    }

    #[test]
    fn background_work_leaves_out_the_free_places_and_twelve_for_a_press() {
        for (plan, background) in [
            (1, 1),
            (3, 3),
            (4, 3),
            (10, 8),
            (20, 17),
            (25, 22),
            (26, 12),
            (50, 33),
            (100, 83),
        ] {
            assert_eq!(
                background_connections(&[spec(plan, 0)]),
                background,
                "{plan}"
            );
        }
        let several = [spec(100, 0), spec(20, 0), spec(50, 1)];
        assert_eq!(background_connections(&several), 83 + 17);
    }
}
