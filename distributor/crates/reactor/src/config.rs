//! `POST /v1/config`: every provider, number, cap and limit, checked whole before any of it is used.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::extract::{Request, State};
use infinidysk_nntp::{
    Credentials, Downloads, Endpoint, Error, Pool, PoolConfig, Provider, TlsMode,
};

use crate::state::AppState;
use crate::types::{
    AccountType, ApiError, Config, Configured, MAX_BODY_BYTES, ProviderLogin, ProviderSpec,
    Settings, read_json,
};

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
    let connections = config.providers.iter().map(|p| p.connections).sum();
    let depth = config.settings.piece_inflight;
    // The same providers keep their open connections.
    if old.providers != config.providers || old.settings.piece_inflight != depth {
        let pools = pools(&config, connections)
            .map_err(|_| ApiError::bad_request("a provider's host is not a server's name"))?;
        app.usenet
            .set_providers(pools, background_slots(&config.providers, depth));
    }
    app.set_config(config.clone());
    app.prepares.configure(&config).await;
    app.streams.configure(&config).await;
    tracing::info!(
        "config applied: {} provider(s), {connections} connection(s)",
        config.providers.len()
    );
    Ok(Json(Configured {
        providers: config.providers.len(),
        connections,
    }))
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

/// The requests nobody waits for that the providers asked first take at once: a pool of 4 connections or more keeps one
/// connection's worth of its places free for a player.
fn background_slots(providers: &[ProviderSpec], depth: usize) -> usize {
    let first = providers.iter().map(priority).min();
    providers
        .iter()
        .filter(|spec| Some(priority(spec)) == first)
        .map(|spec| (spec.connections - usize::from(spec.connections >= 4)) * depth)
        .sum()
}

fn pools(config: &Config, connections: usize) -> Result<Vec<Provider>, Error> {
    let depth = config.settings.piece_inflight;
    let downloads = Downloads::new(connections * depth);
    config
        .providers
        .iter()
        .map(|spec| {
            let limits = PoolConfig {
                max_connections: spec.connections,
                pipeline_depth: depth,
                idle_timeout: IDLE,
                min_connections: 0,
            };
            Ok(Provider {
                pool: Pool::new(endpoint(&spec.login)?, limits, Arc::clone(&downloads))?,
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
    within("gate_threshold", s.gate_threshold, 300, 2000)?;
    within("send_threshold", s.send_threshold, 100, s.gate_threshold)?;
    within("slow_copy_sec", s.slow_copy_sec, 1.0, 10.0)?;
    within("gate_wait_sec", s.gate_wait_sec, 1.0, 10.0)?;
    within("retry_late_sec", s.retry_late_sec, 0.1, 10.0)?;
    within("silent_provider_sec", s.silent_provider_sec, 0.2, 30.0)?;
    within("big_hole_pieces", s.big_hole_pieces, 1, 100)
}
