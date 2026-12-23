use crate::{Error, Result, remote::Remote};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    sync::Mutex,
    time::Instant,
};

const MAX_INPUT: usize = 2 * 1024 * 1024;
const MAX_ANSWER: usize = 16 * 1024;
const ERROR: &str = "Remote chat is unavailable. Check SSH and the build host's Azure Astra configuration; no local provider fallback was used.";

#[derive(Default)]
pub struct State {
    capability: Mutex<Option<(String, Instant, bool)>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    version: u8,
    provider: String,
    model: String,
    available: bool,
    #[serde(default)]
    answer: Option<String>,
}

impl State {
    pub async fn available(&self, remote: &Remote) -> bool {
        let identity = remote.identity();
        let mut cache = self.capability.lock().await;
        if let Some((key, checked, available)) = cache.as_ref() {
            let ttl = if *available { 30 } else { 5 };
            if key == &identity && checked.elapsed() < Duration::from_secs(ttl) {
                return *available;
            }
        }
        // This checks configuration only, never makes a paid provider request.
        let available = exchange(remote, None).await.is_ok();
        *cache = Some((identity, Instant::now(), available));
        available
    }

    pub async fn answer(
        &self,
        remote: &Remote,
        instructions: &str,
        messages: &[Value],
    ) -> Result<String> {
        let bytes = serde_json::to_vec(&json!({
            "version": 1, "instructions": instructions, "messages": messages, "max_tokens": 4096,
        }))
        .map_err(|_| unavailable())?;
        if bytes.len() > MAX_INPUT {
            return Err(unavailable());
        }
        let result = exchange(remote, Some(bytes)).await;
        if let Ok(mut cache) = self.capability.try_lock() {
            *cache = Some((remote.identity(), Instant::now(), result.is_ok()));
        }
        result?.answer.ok_or_else(unavailable)
    }
}

fn unavailable() -> Error {
    Error(StatusCode::SERVICE_UNAVAILABLE, ERROR.into())
}

// Axum request cancellation drops this guard as well as the direct SSH child.
struct Group(u32);
impl Drop for Group {
    fn drop(&mut self) {
        let _ = nix::sys::signal::killpg(
            nix::unistd::Pid::from_raw(self.0 as i32),
            nix::sys::signal::Signal::SIGKILL,
        );
    }
}

async fn read(mut pipe: impl AsyncRead + Unpin, limit: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    (&mut pipe)
        .take((limit + 1) as u64)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| unavailable())?;
    if bytes.len() > limit {
        return Err(unavailable());
    }
    Ok(bytes)
}

async fn exchange(remote: &Remote, payload: Option<Vec<u8>>) -> Result<Reply> {
    let probe = payload.is_none();
    let mut child = remote
        .chat_command(probe)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| unavailable())?;
    let group = Group(child.id().ok_or_else(unavailable)?);
    let mut stdin = Some(child.stdin.take().ok_or_else(unavailable)?);
    let stdout = child.stdout.take().ok_or_else(unavailable)?;
    let stderr = child.stderr.take().ok_or_else(unavailable)?;
    let result = tokio::time::timeout(Duration::from_secs(if probe { 15 } else { 65 }), async {
        let (_, out, _) = tokio::try_join!(
            async {
                if let Some(bytes) = payload {
                    let pipe = stdin.as_mut().ok_or_else(unavailable)?;
                    pipe.write_all(format!("SPEC_CHAT_V1 {}\n", bytes.len()).as_bytes())
                        .await
                        .map_err(|_| unavailable())?;
                    pipe.write_all(&bytes).await.map_err(|_| unavailable())?;
                    // Keep stdin open as the remote helper's disconnect/lifetime signal.
                } else {
                    drop(stdin.take());
                }
                Ok(())
            },
            read(stdout, if probe { 1024 } else { MAX_ANSWER * 6 + 1024 }),
            read(stderr, 4096),
        )?;
        if !child.wait().await.map_err(|_| unavailable())?.success() {
            return Err(unavailable());
        }
        let reply: Reply = serde_json::from_slice(&out).map_err(|_| unavailable())?;
        if reply.version != 1
            || reply.provider != "azure"
            || !matches!(
                reply.model.as_str(),
                "gpt-6.3-astra" | "gpt-6.2-astra" | "gpt-6-astra"
            )
            || !reply.available
        {
            return Err(unavailable());
        }
        if probe {
            // A probe must not return inference output, even an explicit null.
            let object: Value = serde_json::from_slice(&out).map_err(|_| unavailable())?;
            if object.get("answer").is_some() {
                return Err(unavailable());
            }
        } else if reply
            .answer
            .as_ref()
            .is_none_or(|s| s.trim().is_empty() || s.len() > MAX_ANSWER)
        {
            return Err(unavailable());
        }
        Ok(reply)
    })
    .await
    .map_err(|_| unavailable())
    .and_then(|r| r);
    drop(stdin);
    drop(group);
    let _ = child.wait().await;
    result
}
