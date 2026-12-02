//! Browser relay. A ticket grants read-only observation of exactly one run.
//! All mutations stay on existing authenticated HTTP admission/approval routes.
use super::*;
use axum::extract::ws::{Message, WebSocketUpgrade};
use axum::http::HeaderMap;
use std::collections::HashMap;
use std::time::Instant;

struct Ticket {
    id: String,
    performance: bool,
    origin: String,
    expires: Instant,
}
pub struct Tickets(Mutex<HashMap<String, Ticket>>, Arc<tokio::sync::Semaphore>);
impl Default for Tickets {
    fn default() -> Self {
        Self(Mutex::default(), Arc::new(tokio::sync::Semaphore::new(64)))
    }
}

impl Tickets {
    fn take(&self, token: &str, origin: &str) -> Option<Ticket> {
        self.0
            .lock()
            .unwrap()
            .remove(token)
            .filter(|ticket| ticket.expires > Instant::now() && ticket.origin == origin)
    }
}

fn origin(headers: &HeaderMap) -> Result<String> {
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|h| h.to_str().ok())
        .ok_or_else(|| invalid("Origin required"))?;
    let host = headers
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .ok_or_else(|| invalid("Host required"))?;
    let parsed = reqwest::Url::parse(origin).map_err(|_| invalid("Invalid origin"))?;
    if parsed.origin().ascii_serialization() != origin
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(invalid("Invalid origin"));
    }
    let authority = match parsed.port() {
        Some(port) => format!("{}:{port}", parsed.host_str().unwrap_or("")),
        None => parsed.host_str().unwrap_or("").to_owned(),
    };
    let local =
        matches!(parsed.host_str(), Some("127.0.0.1" | "localhost")) && parsed.scheme() == "http";
    let configured = std::env::var("SPEC_PUBLIC_ORIGIN")
        .is_ok_and(|expected| expected == origin && parsed.scheme() == "https");
    if host != authority || !(local || configured) {
        return Err(Error(
            StatusCode::FORBIDDEN,
            "Socket origin/host rejected".into(),
        ));
    }
    Ok(origin.into())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Subscribe {
    id: String,
    #[serde(default)]
    performance: bool,
}

pub async fn ticket(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<Subscribe>,
) -> Result<Json<serde_json::Value>> {
    let origin = origin(&headers)?;
    recovery::valid_id(&input.id)?;
    let scope = if input.performance {
        app.performance_app()
    } else {
        app.clone()
    };
    recovery::load(&scope, &input.id)?;
    let mut tickets = app.events.0.lock().unwrap();
    tickets.retain(|_, ticket| ticket.expires > Instant::now());
    if tickets.len() >= 128 {
        return Err(Error(
            StatusCode::TOO_MANY_REQUESTS,
            "Socket ticket limit".into(),
        ));
    }
    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    tickets.insert(
        token.clone(),
        Ticket {
            id: input.id,
            performance: input.performance,
            origin,
            expires: Instant::now() + Duration::from_secs(20),
        },
    );
    Ok(Json(serde_json::json!({"ticket": token, "expiresIn": 20})))
}

pub async fn upgrade(
    State(app): State<App>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<Response> {
    let origin = origin(&headers)?;
    let permit = app
        .events
        .1
        .clone()
        .try_acquire_owned()
        .map_err(|_| Error(StatusCode::TOO_MANY_REQUESTS, "Socket limit".into()))?;
    Ok(ws.max_message_size(1024).max_frame_size(1024).on_upgrade(move |mut socket| async move {
        let _permit = permit;
        let first = tokio::time::timeout(Duration::from_secs(5), socket.recv()).await;
        let token = match first {
            Ok(Some(Ok(Message::Text(text)))) => serde_json::from_str::<serde_json::Value>(&text).ok()
                .filter(|v| v.as_object().is_some_and(|o| o.len() == 1)).and_then(|v| v["ticket"].as_str().map(str::to_owned)),
            _ => None,
        };
        let ticket = token.and_then(|token| app.events.take(&token, &origin));
        let Some(ticket) = ticket else { return };
        let app = if ticket.performance { app.performance_app() } else { app };
        let mut sequence = 0u64;
        let mut ping = Instant::now();
        let mut pong = Instant::now();
        let mut previous = String::new();
        loop {
            let snapshot = match output(State(app.clone()), Path(ticket.id.clone())).await {
                Ok(Json(output)) => serde_json::json!({"type": "snapshot", "transport": app.bound_app(&ticket.id).ok().and_then(|a| a.remote).map(|r| if r.is_wss() { "wss" } else { "ssh" }), "run": output}),
                Err(_) => serde_json::json!({"type": "unavailable", "id": ticket.id}),
            };
            let current = snapshot.to_string();
            if current != previous {
                sequence += 1;
                let message = serde_json::json!({"sequence": sequence, "snapshot": snapshot}).to_string();
                if !matches!(tokio::time::timeout(Duration::from_secs(2), socket.send(Message::Text(message.into()))).await, Ok(Ok(()))) { break; }
                previous = current;
            }
            if pong.elapsed() > Duration::from_secs(45) { break; }
            if ping.elapsed() > Duration::from_secs(15) {
                if !matches!(tokio::time::timeout(Duration::from_secs(2), socket.send(Message::Ping(Vec::new().into()))).await, Ok(Ok(()))) { break; }
                ping = Instant::now();
            }
            tokio::select! {
                message = socket.recv() => match message {
                    Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => { pong = Instant::now(); },
                    _ => break, // No control commands or tool approvals over output sockets.
                },
                _ = tokio::time::sleep(Duration::from_millis(650)) => {},
            }
        }
        let _ = tokio::time::timeout(Duration::from_secs(1), socket.send(Message::Close(None))).await;
    }).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tickets_expire_are_origin_bound_and_are_consumed_once() {
        let tickets = Tickets::default();
        for (token, expires) in [
            ("valid", Instant::now() + Duration::from_secs(20)),
            ("expired", Instant::now() - Duration::from_secs(1)),
            ("wrong-origin", Instant::now() + Duration::from_secs(20)),
        ] {
            tickets.0.lock().unwrap().insert(
                token.into(),
                Ticket {
                    id: "run".into(),
                    performance: false,
                    origin: "http://localhost:4780".into(),
                    expires,
                },
            );
        }
        assert!(tickets.take("valid", "http://localhost:4780").is_some());
        assert!(tickets.take("valid", "http://localhost:4780").is_none());
        assert!(tickets.take("expired", "http://localhost:4780").is_none());
        assert!(
            tickets
                .take("wrong-origin", "http://localhost:4781")
                .is_none()
        );
        assert!(
            tickets
                .take("wrong-origin", "http://localhost:4780")
                .is_none()
        );
    }

    #[test]
    fn origin_and_host_must_match_exactly() {
        let mut headers = HeaderMap::new();
        headers.insert(header::ORIGIN, "http://localhost:4780".parse().unwrap());
        headers.insert(header::HOST, "localhost:4780".parse().unwrap());
        assert!(origin(&headers).is_ok());
        headers.insert(header::HOST, "attacker.example".parse().unwrap());
        assert!(origin(&headers).is_err());
        headers.insert(header::ORIGIN, "null".parse().unwrap());
        assert!(origin(&headers).is_err());
    }
}
