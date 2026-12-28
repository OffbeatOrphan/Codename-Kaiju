//! `POST /v1/login-test`: tries a provider's login, saved or not.

use std::time::Duration;

use axum::Json;
use axum::extract::{Request, State};
use infinidysk_nntp::{Connection, Endpoint, Error};

use crate::config::{check_login, endpoint};
use crate::state::AppState;
use crate::types::{ApiError, LoginTest, MAX_BODY_BYTES, ProviderLogin, read_json};

/// How long a login test waits for a place in its account's plan: as long as the pool's own test waits for one.
const PLACE_WAIT: Duration = Duration::from_secs(5);
/// How long connecting and asking may take altogether, so a held place returns well within a waiting stream's wait.
const TEST_WAIT: Duration = Duration::from_secs(15);
/// How long it waits before it tries again, each time the provider says the account has no free connection.
const AGAIN: [Duration; 3] = [
    Duration::from_millis(250),
    Duration::from_millis(500),
    Duration::from_secs(1),
];

pub async fn post_login_test(
    State(app): State<AppState>,
    request: Request,
) -> Result<Json<LoginTest>, ApiError> {
    let login: ProviderLogin = read_json(request, MAX_BODY_BYTES).await?;
    check_login(&login).map_err(ApiError::bad_request)?;
    // A saved login is tried by its own pool, so the new connection it makes counts in the plan.
    let config = app.config();
    let id_of = |same: fn(&ProviderLogin, &ProviderLogin) -> bool| {
        let found = config.providers.iter().find(|p| same(&p.login, &login));
        found.map(|p| p.id.clone())
    };
    let saved = id_of(|saved, login| saved == login);
    if let Some(id) = saved
        && let Some(tried) = app.usenet.client().retry(&id).await
    {
        return Ok(Json(match tried {
            Ok(()) => LoginTest {
                ok: true,
                code: None,
                message: None,
            },
            Err(why) => LoginTest {
                ok: false,
                code: why.code,
                message: Some(hide(why.why.to_string(), &login)),
            },
        }));
    }
    // A saved account with another password, port or TLS setting has the same plan: its test takes a place of it,
    // held until its connection has closed. Any other login is another account, with a plan of its own.
    let place = match id_of(same_account) {
        Some(id) => match app.usenet.client().place(&id, PLACE_WAIT).await {
            Some(None) => {
                return Ok(Json(LoginTest {
                    ok: false,
                    code: None,
                    message: Some(
                        "Every connection of this account is in use. Try again in a moment.".into(),
                    ),
                }));
            }
            place => place.flatten(),
        },
        None => None,
    };
    let tried = match endpoint(&login) {
        Ok(endpoint) => {
            let nameless = login.username.is_empty();
            match tokio::time::timeout(TEST_WAIT, try_login(&endpoint, place.is_some(), nameless))
                .await
            {
                Ok(tried) => tried,
                Err(_) => Err(Error::Timeout),
            }
        }
        Err(error) => Err(error),
    };
    drop(place);
    Ok(Json(match tried {
        Ok(()) => LoginTest {
            ok: true,
            code: None,
            message: None,
        },
        Err(error) => LoginTest {
            ok: false,
            code: error.reply_code(),
            message: Some(hide(error.connect_problem(), &login)),
        },
    }))
}

/// The same server and the same name, however the rest differs. A server's name is the same in capitals.
fn same_account(saved: &ProviderLogin, login: &ProviderLogin) -> bool {
    saved.host.trim().eq_ignore_ascii_case(login.host.trim()) && saved.username == login.username
}

/// Connects and, when there is no username, asks once before closing.
async fn try_login(endpoint: &Endpoint, in_place: bool, nameless: bool) -> Result<(), Error> {
    let connection = connect(endpoint, in_place).await?;
    ask_once(connection, nameless).await
}

/// A new connection. `in_place`: it is made in the place of one of the account's that has just closed, which the
/// provider may count a while longer, so "no free connection" is tried again a few times.
async fn connect(endpoint: &Endpoint, in_place: bool) -> Result<Connection, Error> {
    let mut again = AGAIN.iter().filter(|_| in_place);
    loop {
        match Connection::connect(endpoint).await {
            Err(Error::ConnectionLimit { .. }) if let Some(wait) = again.next() => {
                tokio::time::sleep(*wait).await;
            }
            tried => return tried,
        }
    }
}

/// Without a username nothing was sent yet, and a server may ask for a login only at the first question: one is asked then.
async fn ask_once(mut connection: Connection, nameless: bool) -> Result<(), Error> {
    let mut refused = None;
    if nameless && let Err(error) = connection.body("login-test@kaiju.invalid").await {
        refused = Some(error).filter(|e| e.reply_code() == Some(480));
    }
    connection.quit().await;
    refused.map_or(Ok(()), Err)
}

/// A server's refusal can repeat the login it was sent.
pub(crate) fn hide(mut text: String, login: &ProviderLogin) -> String {
    let mut secrets = [&login.password, &login.username, &login.host];
    secrets.sort_by_key(|s| std::cmp::Reverse(s.len()));
    for secret in secrets {
        if secret.trim().len() >= 3 {
            text = text.replace(secret.trim(), "[redacted]");
        }
    }
    text
}
