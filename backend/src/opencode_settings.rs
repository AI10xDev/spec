use crate::{Completion, settings::Profile};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::{
    ffi::OsStr,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{io::AsyncReadExt, process::Command};

const LIMIT: usize = 1024 * 1024;
const SESSION_ERROR: &str = "Could not read the selected OpenCode session model; check SPEC_OPENCODE_SESSION_ID and the local OpenCode database";
const CONFIG_ERROR: &str = "Could not reuse the OpenCode provider configuration; check local API authentication and supported provider routing";

pub async fn from_env() -> Result<Option<Completion>, &'static str> {
    if let Some(session) = std::env::var_os("SPEC_OPENCODE_SESSION_ID")
        .or_else(|| std::env::var_os("OPENCODE_SESSION_ID"))
    {
        return resolve(Some(&session)).await;
    }
    let environment = Completion::from_env()?;
    if environment.is_some()
        || ["SPEC_AI_ENV_FILE", "KIBI_ENV_FILE"]
            .iter()
            .any(|name| std::env::var_os(name).is_some())
    {
        return Ok(environment);
    }
    // Ambient discovery must not prevent opening Settings to choose another provider.
    match resolve(None).await {
        Ok(completion) => Ok(completion),
        Err(error) => {
            eprintln!(
                "OpenCode chat auto-configuration unavailable: {error}. Choose a provider in Settings."
            );
            Ok(None)
        }
    }
}

async fn resolve(session: Option<&OsStr>) -> Result<Option<Completion>, &'static str> {
    let executable = std::env::var_os("SPEC_OPENCODE").unwrap_or_else(|| "opencode".into());
    let selected = if let Some(session) = session {
        let session = session
            .to_str()
            .filter(|s| {
                s.starts_with("ses_")
                    && s.len() > 4
                    && s.len() <= 128
                    && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
            })
            .ok_or(SESSION_ERROR)?;
        let path = command(&executable, &["db", "path"], None)
            .await?
            .ok_or(CONFIG_ERROR)?;
        let path = std::str::from_utf8(&path)
            .map_err(|_| SESSION_ERROR)?
            .trim();
        if !Path::new(path).is_absolute() || path.contains(['\n', '\r', '\0']) {
            return Err(SESSION_ERROR);
        }
        Some(session_model(Path::new(path), session)?)
    } else {
        None
    };
    let config = command(
        &executable,
        &["debug", "config"],
        selected.as_ref().map(|s| s.0.as_path()),
    )
    .await?;
    let Some(config) = config else {
        return if session.is_some() || std::env::var_os("SPEC_OPENCODE").is_some() {
            Err(CONFIG_ERROR)
        } else {
            Ok(None)
        };
    };
    let config: Value = serde_json::from_slice(&config).map_err(|_| CONFIG_ERROR)?;
    let (provider, model) = match selected {
        Some((_, provider, model)) => (provider, model),
        None => match default_model(&config)? {
            Some(model) => model,
            None => return Ok(None),
        },
    };

    let data = std::env::var_os("XDG_DATA_HOME")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|p| PathBuf::from(p).join(".local/share")));
    let auth = if let Some(content) = std::env::var_os("OPENCODE_AUTH_CONTENT") {
        let content = content.to_str().ok_or(CONFIG_ERROR)?;
        if content.len() > LIMIT {
            return Err(CONFIG_ERROR);
        }
        serde_json::from_str(content).map_err(|_| CONFIG_ERROR)?
    } else if let Some(data) = data {
        read_json(&data.join("opencode/auth.json"))?
    } else {
        Value::Null
    };
    let profile = profile(&config, &auth, &provider, &model)?;
    let completion = Completion::from_profile(&profile).map_err(|_| CONFIG_ERROR)?;
    Ok(Some(completion))
}

fn read_json(path: &Path) -> Result<Value, &'static str> {
    match File::open(path) {
        Ok(file) => {
            let mut bytes = Vec::new();
            file.take((LIMIT + 1) as u64)
                .read_to_end(&mut bytes)
                .map_err(|_| CONFIG_ERROR)?;
            if bytes.len() > LIMIT {
                return Err(CONFIG_ERROR);
            }
            serde_json::from_slice(&bytes).map_err(|_| CONFIG_ERROR)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Value::Null),
        Err(_) => Err(CONFIG_ERROR),
    }
}

fn default_model(config: &Value) -> Result<Option<(String, String)>, &'static str> {
    if !config.is_object() {
        return Err(CONFIG_ERROR);
    }
    let agent_model = config["default_agent"]
        .as_str()
        .and_then(|agent| config["agent"][agent].get("model"));
    if let Some(model) = agent_model.or_else(|| config.get("model")) {
        let (provider, model) = model
            .as_str()
            .and_then(|m| m.split_once('/'))
            .filter(|(p, m)| !p.is_empty() && !m.is_empty())
            .ok_or(CONFIG_ERROR)?;
        return Ok(Some((provider.into(), model.into())));
    }
    let state = std::env::var_os("XDG_STATE_HOME")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|p| PathBuf::from(p).join(".local/state")));
    let Some(state) = state else { return Ok(None) };
    let state = read_json(&state.join("opencode/model.json"))?;
    // OpenCode records model-picker selections newest first; never scan session history.
    Ok(state["recent"].as_array().and_then(|recent| {
        recent.iter().find_map(|entry| {
            let provider = entry["providerID"].as_str().filter(|v| !v.is_empty())?;
            let model = entry["modelID"].as_str().filter(|v| !v.is_empty())?;
            Some((provider.into(), model.into()))
        })
    }))
}

// Capture credential-bearing CLI output privately, with both time and size limits.
async fn command(
    executable: &OsStr,
    args: &[&str],
    directory: Option<&Path>,
) -> Result<Option<Vec<u8>>, &'static str> {
    let mut command = Command::new(executable);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .kill_on_drop(true);
    if let Some(directory) = directory {
        command.current_dir(directory);
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(CONFIG_ERROR),
    };
    let pid = child.id().ok_or(CONFIG_ERROR)?;
    let result = tokio::time::timeout(Duration::from_secs(10), async {
        let mut bytes = Vec::new();
        child
            .stdout
            .take()
            .ok_or(CONFIG_ERROR)?
            .take((LIMIT + 1) as u64)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| CONFIG_ERROR)?;
        if bytes.len() > LIMIT || !child.wait().await.map_err(|_| CONFIG_ERROR)?.success() {
            return Err(CONFIG_ERROR);
        }
        Ok(Some(bytes))
    })
    .await;
    // Include any helper processes in timeout/output-limit cleanup.
    let _ = nix::sys::signal::killpg(
        nix::unistd::Pid::from_raw(pid as i32),
        nix::sys::signal::Signal::SIGKILL,
    );
    let _ = child.wait().await;
    result.map_err(|_| "OpenCode configuration lookup timed out")?
}

fn session_model(path: &Path, session: &str) -> Result<(PathBuf, String, String), &'static str> {
    let read = || -> rusqlite::Result<(String, String, String)> {
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.busy_timeout(Duration::from_secs(2))?;
        // Older shipped OpenCode databases keep model selection only on user messages.
        let has_model: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('session') WHERE name = 'model')",
            [],
            |row| row.get(0),
        )?;
        let sql = if has_model {
            "SELECT directory, json_extract(model, '$.providerID'), json_extract(model, '$.id'), model IS NOT NULL FROM session WHERE id = ?1"
        } else {
            "SELECT directory, NULL, NULL, 0 FROM session WHERE id = ?1"
        };
        let (directory, provider, model, selected): (String, Option<String>, Option<String>, bool) =
            db.query_row(sql, [session], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })?;
        if selected {
            return Ok((
                directory,
                provider.ok_or(rusqlite::Error::InvalidQuery)?,
                model.ok_or(rusqlite::Error::InvalidQuery)?,
            ));
        }
        // Project only model metadata, never conversation text or tool output.
        let (provider, model) = db.query_row(
            "SELECT json_extract(data, '$.model.providerID'), json_extract(data, '$.model.modelID') FROM message WHERE session_id = ?1 AND json_extract(data, '$.role') = 'user' ORDER BY time_created DESC, id DESC LIMIT 1",
            [session], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )?;
        Ok((directory, provider, model))
    };
    let (directory, provider, model) = read().map_err(|_| SESSION_ERROR)?;
    if !Path::new(&directory).is_absolute()
        || provider.is_empty()
        || model.is_empty()
        || provider.len() > 128
        || model.len() > 256
    {
        return Err(SESSION_ERROR);
    }
    Ok((directory.into(), provider, model))
}

fn profile(
    config: &Value,
    auth: &Value,
    provider: &str,
    model: &str,
) -> Result<Profile, &'static str> {
    let (kind, npm, key_env, default_url) = match provider {
        "azure" => ("azure", "@ai-sdk/azure", "AZURE_API_KEY", ""),
        "openai" => (
            "openai",
            "@ai-sdk/openai",
            "OPENAI_API_KEY",
            "https://api.openai.com/v1",
        ),
        "anthropic" => (
            "claude",
            "@ai-sdk/anthropic",
            "ANTHROPIC_API_KEY",
            "https://api.anthropic.com/v1",
        ),
        "openrouter" => (
            "openrouter",
            "@openrouter/ai-sdk-provider",
            "OPENROUTER_API_KEY",
            "https://openrouter.ai/api/v1",
        ),
        _ => {
            return Err(
                "OpenCode session provider is unsupported; choose an API-key provider in workspace Settings",
            );
        }
    };
    if !config.is_object()
        || (!auth.is_null() && !auth.is_object())
        || config
            .get("plugin")
            .is_some_and(|v| v.as_array().is_none_or(|p| !p.is_empty()))
        || config["disabled_providers"]
            .as_array()
            .is_some_and(|v| v.iter().any(|p| p == provider))
        || config["enabled_providers"]
            .as_array()
            .is_some_and(|v| !v.iter().any(|p| p == provider))
    {
        return Err(CONFIG_ERROR);
    }
    let selected = &config["provider"][provider];
    let options = &selected["options"];
    let selected_model = &selected["models"][model];
    let auth = &auth[provider];
    if [selected, options, selected_model, auth]
        .iter()
        .any(|v| !v.is_null() && !v.is_object())
    {
        return Err(CONFIG_ERROR);
    }
    if !auth.is_null() && auth["type"] != "api" {
        return Err(
            "OpenCode session uses unsupported authentication; choose an API-key provider in workspace Settings",
        );
    }
    // Do not reinterpret SDK/plugin routing as a different direct HTTP provider.
    if selected
        .get("npm")
        .is_some_and(|value| value.as_str() != Some(npm))
        || selected_model["provider"]
            .get("npm")
            .is_some_and(|value| value.as_str() != Some(npm))
        || [options, &selected_model["options"]].iter().any(|options| {
            ["useDeploymentBasedUrls", "useCompletionUrls"]
                .iter()
                .any(|name| {
                    options
                        .get(name)
                        .is_some_and(|value| value.as_bool() != Some(false))
                })
        })
        || [
            &options["headers"],
            &selected_model["headers"],
            &selected_model["options"]["headers"],
        ]
        .iter()
        .any(|value| !value.is_null() && value.as_object().is_none_or(|o| !o.is_empty()))
        || selected["whitelist"]
            .as_array()
            .is_some_and(|v| !v.iter().any(|m| m == model))
        || selected["blacklist"]
            .as_array()
            .is_some_and(|v| v.iter().any(|m| m == model))
    {
        return Err(CONFIG_ERROR);
    }
    let key = options.get("apiKey").or_else(|| auth.get("key"));
    let key = match key {
        Some(key) => key.as_str().ok_or(CONFIG_ERROR)?.to_owned(),
        None => {
            let name = match selected.get("env") {
                Some(value) => {
                    let names = value
                        .as_array()
                        .filter(|v| v.len() == 1)
                        .ok_or(CONFIG_ERROR)?;
                    names[0]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .ok_or(CONFIG_ERROR)?
                }
                None => key_env,
            };
            std::env::var(name).map_err(|_| CONFIG_ERROR)?
        }
    };
    let model = match selected_model.get("id") {
        Some(id) => id.as_str().ok_or(CONFIG_ERROR)?,
        None => model,
    };
    let url = options
        .get("baseURL")
        .or_else(|| selected_model["provider"].get("api"))
        .or_else(|| selected.get("api"));
    let mut endpoint = match url {
        Some(url) => url.as_str().ok_or(CONFIG_ERROR)?.to_owned(),
        None if provider == "azure" => {
            let resource = options
                .get("resourceName")
                .or_else(|| auth["metadata"].get("resourceName"));
            let resource = match resource {
                Some(value) => value.as_str().ok_or(CONFIG_ERROR)?.to_owned(),
                None => std::env::var("AZURE_RESOURCE_NAME").map_err(|_| CONFIG_ERROR)?,
            };
            if resource.is_empty()
                || !resource
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
            {
                return Err(CONFIG_ERROR);
            }
            format!("https://{resource}.openai.azure.com/openai/v1")
        }
        None => default_url.to_owned(),
    };
    // OpenCode's Azure SDK uses Responses for resource roots, unlike legacy dotenv routing.
    if provider == "azure" && reqwest::Url::parse(&endpoint).is_ok_and(|url| url.path() == "/") {
        endpoint = format!("{}/openai/v1", endpoint.trim_end_matches('/'));
    }
    let api_version = match options.get("apiVersion") {
        Some(value) => value.as_str().ok_or(CONFIG_ERROR)?.to_owned(),
        None if provider == "azure" => "v1".into(),
        None => String::new(),
    };
    if provider == "azure" && api_version.is_empty() {
        return Err(CONFIG_ERROR);
    }
    Ok(Profile {
        provider: kind.into(),
        model: model.into(),
        endpoint,
        api_version,
        api_key: key,
    })
}
