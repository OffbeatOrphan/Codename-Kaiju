//! The routes of `control.sock`, each handed to the module that answers it.

use axum::Router;
use axum::http::{StatusCode, header};
use axum::middleware::map_response;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};

use crate::state::AppState;
use crate::types::ApiError;
use crate::{catalog, checks, config, live, login_test, notices, prepare, stream};

pub fn router(app: AppState) -> Router {
    Router::new()
        .route("/v1/health", get(live::get_health))
        .route("/v1/live", get(live::get_live))
        .route("/v1/notices", get(notices::get_notices))
        .route("/v1/config", post(config::post_config))
        .route("/v1/login-test", post(login_test::post_login_test))
        .route("/v1/prepare", post(prepare::post_prepare))
        .route("/v1/prepared", get(catalog::get_prepared))
        .route("/v1/jobs/{id}", delete(prepare::delete_job))
        .route("/v1/jobs/{id}/raise", post(prepare::post_raise))
        .route("/v1/stream/{fileId}", get(stream::get_stream)) // HEAD too
        .route(
            "/v1/check/{fileId}",
            post(checks::post_check).delete(checks::delete_check),
        )
        .route("/v1/cache/clear", post(stream::post_clear))
        .fallback(async || ApiError::new(StatusCode::NOT_FOUND, "not_found", "not found"))
        .method_not_allowed_fallback(async || {
            ApiError::new(
                StatusCode::METHOD_NOT_ALLOWED,
                "method_not_allowed",
                "method not allowed",
            )
        })
        .layer(map_response(json_refusal))
        .with_state(app)
}

/// axum refuses an address it cannot read (`Path`, `Query`) in plain text, before the handler runs.
async fn json_refusal(answer: Response) -> Response {
    let plain = answer
        .headers()
        .get(header::CONTENT_TYPE)
        .is_some_and(|is| is.as_bytes().starts_with(b"text/plain"));
    if answer.status() == StatusCode::BAD_REQUEST && plain {
        return ApiError::bad_request("a part of the address is missing or cannot be read")
            .into_response();
    }
    answer
}
