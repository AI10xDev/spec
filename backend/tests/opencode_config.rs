use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt},
    process::Command,
};

const STORE_KEY: &str = "fixture-secret-store";
const CONFIG_KEY: &str = "fixture-secret-config";
const ENV_KEY: &str = "fixture-secret-exported";
const SAVED_KEY: &str = "fixture-secret-saved";
const DOTENV: &str = "AZURE_OPENAI_ENDPOINT=https://dotenv.invalid/openai/v1\nAZURE_OPENAI_API_KEY=fixture-secret-dotenv\nDEPLOYMENT_NAME=dotenv-model\n";

fn private_dir(path: &Path) {
    fs::create_dir_all(path).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

struct Fixture {
    root: tempfile::TempDir,
    server_dir: PathBuf,
    session_dir: PathBuf,
    db: PathBuf,
    executable: PathBuf,
    config: PathBuf,
    auth: PathBuf,
    settings: PathBuf,
}

impl Fixture {
    fn new(legacy: bool) -> Self {
        let root = tempfile::tempdir().unwrap();
        private_dir(root.path());
        for dir in [
            "server",
            "session project",
            "workspace",
            "ui",
            "bin",
            "private",
            "home",
            "data",
            "data/opencode",
        ] {
            private_dir(&root.path().join(dir));
        }
        let fixture = Self {
            server_dir: root.path().join("server"),
            session_dir: root.path().join("session project"),
            db: root.path().join("opencode.db"),
            executable: root.path().join("bin/opencode"),
            config: root.path().join("config.json"),
            auth: root.path().join("data/opencode/auth.json"),
            settings: root.path().join("private/profile.json"),
            root,
        };
        let db = Connection::open(&fixture.db).unwrap();
        db.execute_batch(
            "CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT NOT NULL,
                 time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
             CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
                 time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);",
        )
        .unwrap();
        if !legacy {
            db.execute_batch("ALTER TABLE session ADD COLUMN model TEXT;")
                .unwrap();
        }
        db.execute(
            "INSERT INTO session (id, directory, time_created, time_updated) VALUES (?1, ?2, 1, 1)",
            params!["ses_selected", fixture.session_dir.to_str().unwrap()],
        )
        .unwrap();
        if !legacy {
            fixture.model(json!({"providerID":"openai", "id":"selected-model"}));
        }
        fixture.config(json!({"provider":{"openai":{"options":{
            "baseURL":"https://openai.invalid/v1"
        }}}}));
        fixture.auth(json!({"openai":{"type":"api", "key":STORE_KEY}}));
        fs::write(
            &fixture.executable,
            r#"#!/bin/sh
set -eu
[ "$#" -eq 2 ] || exit 90
printf '%s\n' 'fixture-secret-child-stderr' >&2
case "$1 $2" in
  'db path')
    [ "$PWD" = "$FIXTURE_SERVER_DIR" ] || exit 91
    printf '%s\n' 'db path' >> "$FIXTURE_CALLS"
    [ "${FIXTURE_FAIL:-}" != db ] || exit 92
    if [ -n "${FIXTURE_HANG:-}" ]; then
      /bin/sleep 60 &
      printf '%s\n' "$!" > "$FIXTURE_HANG"
      exit 0
    fi
    if [ -n "${FIXTURE_DB_OUTPUT:-}" ]; then
      /bin/cat "$FIXTURE_DB_OUTPUT"
    else
      printf '%s\n' "$FIXTURE_DB"
    fi
    ;;
  'debug config')
    [ "$PWD" = "$FIXTURE_SESSION_DIR" ] || exit 93
    printf '%s\n' 'debug config' >> "$FIXTURE_CALLS"
    [ "${FIXTURE_FAIL:-}" != config ] || exit 94
    /bin/cat "$FIXTURE_CONFIG"
    ;;
  *) exit 95 ;;
esac
"#,
        )
        .unwrap();
        fs::set_permissions(&fixture.executable, fs::Permissions::from_mode(0o700)).unwrap();
        fixture
    }

    fn model(&self, model: Value) {
        Connection::open(&self.db)
            .unwrap()
            .execute(
                "UPDATE session SET model = ?1 WHERE id = 'ses_selected'",
                [model.to_string()],
            )
            .unwrap();
    }

    fn config(&self, config: Value) {
        fs::write(&self.config, config.to_string()).unwrap();
    }

    fn auth(&self, auth: Value) {
        fs::write(&self.auth, auth.to_string()).unwrap();
    }

    fn server(&self) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_spec"));
        command
            .env_clear()
            .current_dir(&self.server_dir)
            .env("HOME", self.root.path().join("home"))
            .env("XDG_DATA_HOME", self.root.path().join("data"))
            .env("XDG_STATE_HOME", self.root.path().join("state"))
            .env("PATH", self.root.path().join("bin"))
            .env("SPEC_WORKSPACE", self.root.path().join("workspace"))
            .env("SPEC_UI_DIR", self.root.path().join("ui"))
            .env("SPEC_SETTINGS_FILE", &self.settings)
            .env("SPEC_AI_ENV_FILE", "/dev/null")
            .env("SPEC_PORT", "0")
            .env("SPEC_OPENCODE_SESSION_ID", "ses_selected")
            .env("SPEC_OPENCODE", &self.executable)
            .env("FIXTURE_SERVER_DIR", &self.server_dir)
            .env("FIXTURE_SESSION_DIR", &self.session_dir)
            .env("FIXTURE_DB", &self.db)
            .env("FIXTURE_CONFIG", &self.config)
            .env("FIXTURE_CALLS", self.root.path().join("calls"))
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        command
    }

    fn automatic(&self) -> Command {
        let mut command = self.server();
        command
            .env_remove("SPEC_OPENCODE_SESSION_ID")
            .env_remove("SPEC_AI_ENV_FILE")
            .env_remove("SPEC_OPENCODE")
            .env("FIXTURE_SESSION_DIR", &self.server_dir);
        command
    }

    fn assert_calls(&self, expected: &str) {
        let path = self.root.path().join("calls");
        let actual = if path.exists() {
            fs::read_to_string(path).unwrap()
        } else {
            String::new()
        };
        assert_eq!(actual, expected);
    }
}

fn assert_sanitized(text: &str) {
    assert!(
        !text.contains("fixture-secret"),
        "credential or CLI stderr leaked"
    );
    assert!(
        !text.contains("fixture-sensitive"),
        "untrusted input leaked"
    );
}

async fn running(
    fixture: &Fixture,
    mut command: Command,
    expected: Option<(&str, &str, &str)>,
) -> Value {
    let mut child = command.spawn().unwrap();
    let mut stdout = tokio::io::BufReader::new(child.stdout.take().unwrap());
    let mut line = String::new();
    let count = tokio::time::timeout(Duration::from_secs(15), stdout.read_line(&mut line))
        .await
        .expect("server startup timed out")
        .unwrap();
    if count == 0 {
        let output = child.wait_with_output().await.unwrap();
        panic!(
            "server failed to start: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let (url, token) = line
        .trim_end()
        .strip_prefix("Spec: ")
        .unwrap()
        .split_once("/#token=")
        .unwrap();
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let mut settings = Value::Null;
    for route in ["config", "settings"] {
        let response = client
            .get(format!("{url}/api/{route}"))
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        let text = response.text().await.unwrap();
        assert_sanitized(&text);
        let value: Value = serde_json::from_str(&text).unwrap();
        if route == "config" {
            assert_eq!(value["chat"], expected.is_some());
            assert_eq!(value["completion"], expected.is_some());
        } else {
            settings = value;
        }
    }
    assert!(
        settings.get("apiKey").is_none(),
        "API must omit the key field"
    );
    assert_eq!(settings["hasApiKey"], expected.is_some());
    if let Some((provider, model, key)) = expected {
        assert_eq!(settings["provider"], provider);
        assert_eq!(settings["model"], model);
        // Omitting apiKey retains the active credential, allowing a local-only
        // precedence assertion without exposing it in the API or calling a provider.
        let response = client
            .put(format!("{url}/api/settings"))
            .bearer_auth(token)
            .json(&json!({
                "provider":provider, "model":model,
                "endpoint":settings["endpoint"], "apiVersion":settings["apiVersion"]
            }))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        assert_sanitized(&response.text().await.unwrap());
        let saved: Value = serde_json::from_slice(&fs::read(&fixture.settings).unwrap()).unwrap();
        assert!(saved["apiKey"] == key, "wrong credential selected");
    } else {
        assert_eq!(settings["source"], "none");
    }
    child.kill().await.unwrap();
    let mut remaining = String::new();
    stdout.read_to_string(&mut remaining).await.unwrap();
    assert_sanitized(&remaining);
    let mut stderr = String::new();
    child
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut stderr)
        .await
        .unwrap();
    assert_sanitized(&stderr);
    settings
}

async fn fails(fixture: &Fixture, mut command: Command) -> String {
    let output = tokio::time::timeout(Duration::from_secs(15), command.output())
        .await
        .expect("invalid configuration must fail startup")
        .unwrap();
    assert!(!output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(!stdout.contains("Spec: "), "server must not silently start");
    assert_sanitized(&stdout);
    assert_sanitized(&stderr);
    assert!(!stderr.contains(fixture.root.path().to_str().unwrap()));
    assert!(
        !stderr.trim().is_empty(),
        "startup must explain the failure"
    );
    assert!(
        stderr.len() < 1024,
        "startup error must be bounded and static"
    );
    stderr
}

#[tokio::test]
async fn exact_session_and_model_alias_override_newer_sessions_and_dotenv() {
    let f = Fixture::new(false);
    f.model(json!({"providerID":"azure", "id":"local-alias"}));
    f.config(json!({"provider":{"azure":{
        "options":{"baseURL":"https://azure.invalid/openai/v1", "apiKey":CONFIG_KEY,
                   "apiVersion":"2025-04-01-preview"},
        "models":{"local-alias":{"id":"selected-deployment"}}
    }}}));
    let db = Connection::open(&f.db).unwrap();
    db.execute(
        "INSERT INTO session VALUES ('ses_newer', ?1, 999, 999, ?2)",
        params![
            f.root.path().join("unrelated").to_str().unwrap(),
            json!({"providerID":"openai", "id":"wrong-newer-model"}).to_string()
        ],
    )
    .unwrap();
    // Even a newer user message must not replace a non-null session.model.
    db.execute("INSERT INTO message VALUES ('msg_newer', 'ses_selected', 999, 999, ?1)",
        [json!({"role":"user", "model":{"providerID":"openai", "modelID":"wrong-message-model"}}).to_string()]).unwrap();
    drop(db);
    let before = fs::read(&f.db).unwrap();
    fs::write(f.server_dir.join(".env"), DOTENV).unwrap();
    let mut command = f.server();
    command.env_remove("SPEC_AI_ENV_FILE");
    let view = running(
        &f,
        command,
        Some(("azure", "selected-deployment", CONFIG_KEY)),
    )
    .await;
    assert_eq!(view["endpoint"], "https://azure.invalid/openai/v1");
    assert_eq!(view["apiVersion"], "2025-04-01-preview");
    assert_eq!(
        fs::read(&f.db).unwrap(),
        before,
        "resolver must not modify SQLite"
    );
    f.assert_calls("db path\ndebug config\n");
}

#[tokio::test]
async fn legacy_and_null_model_use_last_user_message_with_id_tiebreak() {
    for legacy in [true, false] {
        let f = Fixture::new(legacy);
        let db = Connection::open(&f.db).unwrap();
        if !legacy {
            db.execute("UPDATE session SET model = NULL", []).unwrap();
        }
        for (id, session, time, role, model) in [
            ("msg_zz", "ses_selected", 1, "user", "wrong-old"),
            ("msg_a", "ses_selected", 20, "user", "wrong-tie"),
            ("msg_z", "ses_selected", 20, "user", "last-user-model"),
            (
                "msg_assistant",
                "ses_selected",
                99,
                "assistant",
                "wrong-assistant",
            ),
            ("msg_other", "ses_unrelated", 100, "user", "wrong-session"),
        ] {
            db.execute(
                "INSERT INTO message VALUES (?1, ?2, ?3, ?3, ?4)",
                params![
                    id,
                    session,
                    time,
                    json!({"role":role, "model":{"providerID":"openai", "modelID":model}})
                        .to_string()
                ],
            )
            .unwrap();
        }
        drop(db);
        running(
            &f,
            f.server(),
            Some(("openai", "last-user-model", STORE_KEY)),
        )
        .await;
        f.assert_calls("db path\ndebug config\n");
    }
}

#[tokio::test]
async fn selector_alias_explicit_precedence_and_default_executable() {
    for explicit in [false, true] {
        let f = Fixture::new(false);
        let mut command = f.server();
        command.env_remove("SPEC_OPENCODE");
        if explicit {
            command.env("OPENCODE_SESSION_ID", "ses_fixture-sensitive-wrong");
        } else {
            command
                .env_remove("SPEC_OPENCODE_SESSION_ID")
                .env("OPENCODE_SESSION_ID", "ses_selected");
        }
        running(&f, command, Some(("openai", "selected-model", STORE_KEY))).await;
        f.assert_calls("db path\ndebug config\n");
    }
}

#[tokio::test]
async fn explicit_empty_env_file_disables_automatic_discovery() {
    let f = Fixture::new(false);
    let mut command = f.server();
    command.env_remove("SPEC_OPENCODE_SESSION_ID");
    running(&f, command, None).await;
    f.assert_calls("");
}

#[tokio::test]
async fn builtin_providers_and_config_store_exported_key_precedence() {
    for (provider, mapped, env) in [
        ("azure", "azure", "AZURE_API_KEY"),
        ("openai", "openai", "OPENAI_API_KEY"),
        ("anthropic", "claude", "ANTHROPIC_API_KEY"),
        ("openrouter", "openrouter", "OPENROUTER_API_KEY"),
    ] {
        for source in ["config", "store", "environment"] {
            let f = Fixture::new(false);
            f.model(json!({"providerID":provider, "id":"selected-model"}));
            let base = match provider {
                "azure" => "/openai/v1",
                "openrouter" => "/api/v1",
                _ => "/v1",
            };
            let mut options = json!({"baseURL":format!("https://{provider}.invalid{base}")});
            if source == "config" {
                options["apiKey"] = json!(CONFIG_KEY);
            }
            f.config(json!({"provider":{(provider):{"options":options}}}));
            f.auth(if source == "environment" {
                json!({})
            } else {
                json!({(provider):{"type":"api", "key":STORE_KEY}})
            });
            let expected_key = match source {
                "config" => CONFIG_KEY,
                "store" => STORE_KEY,
                _ => ENV_KEY,
            };
            let mut command = f.server();
            command.env(env, ENV_KEY);
            running(&f, command, Some((mapped, "selected-model", expected_key))).await;
        }
    }
}

#[tokio::test]
async fn home_auth_fallback_and_azure_resource_name() {
    let f = Fixture::new(false);
    for dir in [
        "home/.local",
        "home/.local/share",
        "home/.local/share/opencode",
    ] {
        private_dir(&f.root.path().join(dir));
    }
    f.model(json!({"providerID":"azure", "id":"deployment"}));
    f.config(json!({"provider":{"azure":{"options":{"resourceName":"fixture-resource"}}}}));
    fs::write(
        f.root.path().join("home/.local/share/opencode/auth.json"),
        json!({"azure":{"type":"api", "key":STORE_KEY}}).to_string(),
    )
    .unwrap();
    let mut command = f.server();
    command.env_remove("XDG_DATA_HOME");
    let view = running(&f, command, Some(("azure", "deployment", STORE_KEY))).await;
    assert!(
        view["endpoint"]
            .as_str()
            .unwrap()
            .starts_with("https://fixture-resource.openai.azure.com")
    );
}

#[tokio::test]
async fn unknown_explicit_session_never_falls_back_to_alias_or_dotenv() {
    let f = Fixture::new(false);
    fs::write(f.server_dir.join(".env"), DOTENV).unwrap();
    let mut errors = Vec::new();
    for id in ["ses_fixture_sensitive_one", "ses_fixture_sensitive_two"] {
        let mut command = f.server();
        command
            .env_remove("SPEC_AI_ENV_FILE")
            .env("SPEC_OPENCODE_SESSION_ID", id)
            .env("OPENCODE_SESSION_ID", "ses_selected");
        errors.push(fails(&f, command).await);
    }
    assert_eq!(
        errors[0], errors[1],
        "error must not depend on untrusted session IDs"
    );
    f.assert_calls("db path\ndb path\n");
}

#[tokio::test]
async fn unsupported_provider_and_oauth_never_fall_back_to_dotenv() {
    for case in ["unsupported", "oauth"] {
        let f = Fixture::new(false);
        fs::write(f.server_dir.join(".env"), DOTENV).unwrap();
        if case == "unsupported" {
            f.model(json!({"providerID":"fixture-sensitive-provider", "id":"selected-model"}));
            f.config(json!({"provider":{"fixture-sensitive-provider":{"options":{
                "baseURL":"https://custom.invalid/v1", "apiKey":CONFIG_KEY
            }}}}));
        } else {
            f.auth(
                json!({"openai":{"type":"oauth", "access":"fixture-secret-access",
                "refresh":"fixture-secret-refresh", "expires":9999999999999u64}}),
            );
        }
        let mut command = f.server();
        command.env_remove("SPEC_AI_ENV_FILE");
        fails(&f, command).await;
    }
}

#[tokio::test]
async fn malformed_session_config_auth_and_missing_database_fail_safely() {
    for case in [
        "model-json",
        "model-shape",
        "config-json",
        "auth-json",
        "missing-db",
        "no-user",
    ] {
        let f = Fixture::new(false);
        match case {
            "model-json" => {
                Connection::open(&f.db)
                    .unwrap()
                    .execute(
                        "UPDATE session SET model = 'fixture-sensitive-invalid-json'",
                        [],
                    )
                    .unwrap();
            }
            "model-shape" => {
                f.model(json!({"providerID":"openai", "id":{"fixture-sensitive":"bad"}}))
            }
            "config-json" => fs::write(&f.config, "{fixture-secret-invalid-json").unwrap(),
            "auth-json" => fs::write(&f.auth, "{fixture-secret-invalid-json").unwrap(),
            "missing-db" => fs::remove_file(&f.db).unwrap(),
            "no-user" => {
                Connection::open(&f.db)
                    .unwrap()
                    .execute("UPDATE session SET model = NULL", [])
                    .unwrap();
            }
            _ => unreachable!(),
        }
        fails(&f, f.server()).await;
        if case == "missing-db" {
            assert!(
                !f.db.exists(),
                "read-only lookup must not create a database"
            );
        }
    }
}

#[tokio::test]
async fn cli_failures_do_not_leak_child_stderr() {
    for step in ["db", "config"] {
        let f = Fixture::new(false);
        let mut command = f.server();
        command.env("FIXTURE_FAIL", step);
        fails(&f, command).await;
        f.assert_calls(if step == "db" {
            "db path\n"
        } else {
            "db path\ndebug config\n"
        });
    }
}

#[tokio::test]
async fn cli_stdout_over_one_mib_is_rejected_even_when_otherwise_valid() {
    for step in ["db", "config"] {
        let f = Fixture::new(false);
        let mut command = f.server();
        let mut output = " ".repeat(1024 * 1024 + 1);
        if step == "db" {
            output.push_str(f.db.to_str().unwrap());
            output.push('\n');
            let path = f.root.path().join("oversized-db-output");
            fs::write(&path, output).unwrap();
            command.env("FIXTURE_DB_OUTPUT", path);
        } else {
            output.push_str(&fs::read_to_string(&f.config).unwrap());
            fs::write(&f.config, output).unwrap();
        }
        fails(&f, command).await;
    }
}

#[tokio::test]
async fn saved_settings_override_valid_or_invalid_bound_session() {
    for case in ["valid", "unknown", "unsupported", "oauth", "malformed"] {
        let f = Fixture::new(false);
        fs::write(
            &f.settings,
            json!({
                "provider":"openrouter", "model":"saved-model",
                "endpoint":"https://saved.invalid/api/v1", "apiVersion":"", "apiKey":SAVED_KEY
            })
            .to_string(),
        )
        .unwrap();
        fs::set_permissions(&f.settings, fs::Permissions::from_mode(0o600)).unwrap();
        let mut command = f.server();
        match case {
            "unknown" => {
                command.env("SPEC_OPENCODE_SESSION_ID", "ses_fixture-sensitive-missing");
            }
            "unsupported" => {
                f.model(json!({"providerID":"fixture-sensitive-provider", "id":"model"}))
            }
            "oauth" => f.auth(json!({"openai":{"type":"oauth", "access":"fixture-secret-oauth"}})),
            "malformed" => fs::write(&f.config, "fixture-secret-invalid-json").unwrap(),
            _ => {}
        }
        let view = running(&f, command, Some(("openrouter", "saved-model", SAVED_KEY))).await;
        assert_eq!(view["source"], "settings");
        assert_eq!(view["endpoint"], "https://saved.invalid/api/v1");
    }
}

#[tokio::test]
async fn auth_content_overrides_disk_and_custom_key_environment_is_respected() {
    let f = Fixture::new(false);
    let mut command = f.server();
    command.env(
        "OPENCODE_AUTH_CONTENT",
        json!({"openai":{"type":"api", "key":ENV_KEY}}).to_string(),
    );
    running(&f, command, Some(("openai", "selected-model", ENV_KEY))).await;

    let f = Fixture::new(false);
    f.config(json!({"provider":{"openai":{"env":["PROJECT_KEY"]}}}));
    f.auth(json!({}));
    let mut command = f.server();
    command
        .env("PROJECT_KEY", ENV_KEY)
        .env("OPENAI_API_KEY", "fixture-secret-wrong-default");
    running(&f, command, Some(("openai", "selected-model", ENV_KEY))).await;

    for auth in [
        "{fixture-secret-invalid".to_string(),
        json!({"openai":{"type":"oauth", "access":"fixture-secret-oauth"}}).to_string(),
    ] {
        let f = Fixture::new(false);
        let mut command = f.server();
        command.env("OPENCODE_AUTH_CONTENT", auth);
        fails(&f, command).await;
    }
}

#[tokio::test]
async fn unsupported_routing_plugins_and_blank_overrides_fail_closed() {
    for config in [
        json!({"plugin":["fixture-plugin"]}),
        json!({"provider":{"openai":{"npm":"@ai-sdk/openai-compatible"}}}),
        json!({"provider":{"openai":{"options":{"headers":{"x-key":CONFIG_KEY}}}}}),
        json!({"provider":{"openai":{"options":{"apiKey":""}}}}),
        json!({"provider":{"openai":{"models":{"selected-model":{"headers":{"x-key":CONFIG_KEY}}}}}}),
        json!({"provider":{"openai":{"models":{"selected-model":{"options":{"useCompletionUrls":true}}}}}}),
        json!({"provider":{"openai":{"options":{"useDeploymentBasedUrls":true}}}}),
        json!({"disabled_providers":["openai"]}),
        json!({"enabled_providers":["azure"]}),
    ] {
        let f = Fixture::new(false);
        f.config(config);
        fails(&f, f.server()).await;
    }
    let f = Fixture::new(false);
    let mut command = f.server();
    command
        .env("SPEC_OPENCODE_SESSION_ID", "")
        .env("OPENCODE_SESSION_ID", "ses_selected");
    fails(&f, command).await;
    f.assert_calls("");
}

#[tokio::test]
async fn timeout_kills_descendant_holding_cli_stdout_open() {
    let f = Fixture::new(false);
    let pid_file = f.root.path().join("descendant.pid");
    let mut command = f.server();
    command.env("FIXTURE_HANG", &pid_file);
    let error = fails(&f, command).await;
    assert!(error.contains("timed out"));
    let pid = fs::read_to_string(pid_file).unwrap();
    // A reparented child can briefly remain a zombie before init reaps it.
    let stat = fs::read_to_string(format!("/proc/{}/stat", pid.trim()));
    assert!(stat.is_err() || stat.unwrap().split_once(") ").unwrap().1.starts_with('Z'));
}

#[tokio::test]
async fn automatic_configured_model_needs_no_session_or_database() {
    let f = Fixture::new(false);
    fs::remove_file(&f.db).unwrap();
    f.config(json!({"model":"openai/display-name", "provider":{"openai":{
        "models":{"display-name":{"id":"api-model"}}
    }}}));
    running(&f, f.automatic(), Some(("openai", "api-model", STORE_KEY))).await;
    f.assert_calls("debug config\n");
    assert!(!f.db.exists());
}

#[tokio::test]
async fn automatic_default_agent_model_takes_precedence() {
    let f = Fixture::new(false);
    f.config(
        json!({"default_agent":"helper", "agent":{"helper":{"model":"openai/agent-model"}},
        "model":"azure/wrong-model"}),
    );
    running(
        &f,
        f.automatic(),
        Some(("openai", "agent-model", STORE_KEY)),
    )
    .await;
    f.assert_calls("debug config\n");
}

#[tokio::test]
async fn automatic_recent_model_uses_xdg_or_home_without_scanning_sessions() {
    for xdg in [true, false] {
        let f = Fixture::new(false);
        fs::remove_file(&f.db).unwrap();
        let state = f.root.path().join(if xdg {
            "state/opencode"
        } else {
            "home/.local/state/opencode"
        });
        private_dir(&state);
        fs::write(
            state.join("model.json"),
            json!({"recent":[
                {"bad":"entry"},
                {"providerID":"openai", "modelID":"recent-model"},
                {"providerID":"openai", "modelID":"older-model"}
            ]})
            .to_string(),
        )
        .unwrap();
        let mut command = f.automatic();
        if !xdg {
            command.env_remove("XDG_STATE_HOME");
        }
        running(&f, command, Some(("openai", "recent-model", STORE_KEY))).await;
        f.assert_calls("debug config\n");
        assert!(!f.db.exists());
    }
}

#[tokio::test]
async fn automatic_configured_model_does_not_read_recent_state() {
    let f = Fixture::new(false);
    f.config(json!({"model":"openai/configured-model"}));
    let state = f.root.path().join("state/opencode");
    private_dir(&state);
    fs::write(state.join("model.json"), "fixture-secret-malformed-state").unwrap();
    running(
        &f,
        f.automatic(),
        Some(("openai", "configured-model", STORE_KEY)),
    )
    .await;
}

#[tokio::test]
async fn automatic_unavailable_configuration_keeps_editor_and_settings_accessible() {
    for case in [
        "no-model",
        "no-cli",
        "bad-config",
        "bad-state",
        "oversized-state",
        "unsupported",
        "oauth",
    ] {
        let f = Fixture::new(false);
        match case {
            "no-cli" => fs::remove_file(&f.executable).unwrap(),
            "bad-config" => fs::write(&f.config, "fixture-secret-malformed-config").unwrap(),
            "bad-state" | "oversized-state" => {
                let state = f.root.path().join("state/opencode");
                private_dir(&state);
                fs::write(
                    state.join("model.json"),
                    if case == "bad-state" {
                        "fixture-secret-malformed-state".into()
                    } else {
                        " ".repeat(1024 * 1024 + 1)
                    },
                )
                .unwrap();
            }
            "unsupported" => f.config(json!({"model":"unsupported/model"})),
            "oauth" => {
                f.config(json!({"model":"openai/model"}));
                f.auth(json!({"openai":{"type":"oauth", "access":"fixture-secret-oauth"}}));
            }
            _ => {}
        }
        running(&f, f.automatic(), None).await;
        f.assert_calls(if case == "no-cli" {
            ""
        } else {
            "debug config\n"
        });
    }
}

#[tokio::test]
async fn azure_environment_and_saved_settings_override_automatic_selection() {
    let f = Fixture::new(false);
    f.config(json!({"model":"openai/automatic-model"}));
    fs::write(f.server_dir.join(".env"), DOTENV).unwrap();
    running(
        &f,
        f.automatic(),
        Some(("azure", "dotenv-model", "fixture-secret-dotenv")),
    )
    .await;
    f.assert_calls("");

    let f = Fixture::new(false);
    f.config(json!({"model":"openai/automatic-model"}));
    fs::write(
        &f.settings,
        json!({"provider":"openai", "model":"saved-model",
        "endpoint":"https://api.openai.com/v1", "apiVersion":"", "apiKey":SAVED_KEY})
        .to_string(),
    )
    .unwrap();
    fs::set_permissions(&f.settings, fs::Permissions::from_mode(0o600)).unwrap();
    let view = running(
        &f,
        f.automatic(),
        Some(("openai", "saved-model", SAVED_KEY)),
    )
    .await;
    assert_eq!(view["source"], "settings");
}
