//! `GET /v1/notices`: stays open, one JSON line for each hole found in a playing film.

use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::header;
use axum::response::{IntoResponse, Response};
use futures_util::StreamExt;
use tokio::sync::broadcast::{self, error::RecvError};

use crate::state::AppState;
use crate::types::Notice;

/// A reader this far behind misses the oldest ones; it never holds up the others.
const KEPT: usize = 64;

pub struct Notices(broadcast::Sender<Notice>);

impl Default for Notices {
    fn default() -> Self {
        Self(broadcast::channel(KEPT).0)
    }
}

impl Notices {
    /// Tells everyone listening now.
    pub fn send(&self, notice: Notice) {
        let _ = self.0.send(notice);
    }
}

pub async fn get_notices(State(app): State<AppState>) -> Response {
    let heard = app.notices.0.subscribe();
    let lines = futures_util::stream::unfold(heard, |mut heard| async {
        loop {
            match heard.recv().await {
                Ok(notice) => {
                    let mut line = serde_json::to_vec(&notice).unwrap_or_default();
                    line.push(b'\n');
                    return Some((Ok::<_, std::convert::Infallible>(Bytes::from(line)), heard));
                }
                Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => return None,
            }
        }
    });
    let stop = app.stop.clone();
    let body = Body::from_stream(lines.take_until(stop.cancelled_owned()));
    let headers = [
        (header::CONTENT_TYPE, "application/x-ndjson"),
        (header::CACHE_CONTROL, "no-cache"),
    ];
    (headers, body).into_response()
}
