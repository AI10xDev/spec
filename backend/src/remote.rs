use sha2::{Digest, Sha256};
use std::{fs, os::unix::fs::PermissionsExt, path::PathBuf, process::Stdio, time::Duration};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

#[cfg(test)]
#[path = "continuation_remote_tests.rs"]
mod continuation_remote_tests;

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BuildResult {
    pub version: u8,
    pub stage: String,
    pub report: String,
}

impl BuildResult {
    pub fn validate(&self, expected_stage: &str) -> Result<(), String> {
        if self.version != 1
            || !matches!(expected_stage, "builder" | "integrator")
            || self.stage != expected_stage
            || self.report.trim().is_empty()
            || self.report.len() > 120 * 1024
        {
            return Err("invalid build result version, stage, or report".into());
        }
        Ok(())
    }
}

#[derive(serde::Serialize)]
pub struct RepositoryStatus {
    pub connected: bool,
    pub dirty: bool,
    pub directory: Option<String>,
    pub model: &'static str,
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct RetainedRun {
    pub id: String,
    pub modified: i64,
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct RetainedRuns {
    pub runs: Vec<RetainedRun>,
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

#[derive(Clone)]
pub struct Remote {
    pub binary: PathBuf,
    pub target: String,
    pub directory: String,
    pub key: Option<PathBuf>,
    pub performance: bool,
}

impl Remote {
    pub fn from_env() -> Result<Option<Self>, Box<dyn std::error::Error>> {
        if std::env::var_os("SPEC_COMMAND").is_some() {
            return Err("SPEC_COMMAND is no longer supported. Run the web server locally and configure SPEC_SSH_TARGET and SPEC_SSH_WORKSPACE for remote spec build.".into());
        }
        let target = std::env::var("SPEC_SSH_TARGET").ok();
        let directory = std::env::var("SPEC_SSH_WORKSPACE").ok();
        let key = std::env::var_os("SPEC_SSH_KEY").map(PathBuf::from);
        let binary = std::env::var_os("SPEC_SSH_BINARY").map(PathBuf::from);
        if target.is_none() && directory.is_none() && key.is_none() && binary.is_none() {
            return Ok(None);
        }
        let remote = Self {
            binary: binary.unwrap_or_else(|| "/usr/bin/ssh".into()),
            target: target.ok_or("Set SPEC_SSH_TARGET to user@host or a trusted SSH host alias")?,
            directory: directory.ok_or("Set SPEC_SSH_WORKSPACE to an absolute remote directory")?,
            key,
            performance: false,
        };
        remote.validate()?;
        Ok(Some(remote))
    }

    pub fn is_wss(&self) -> bool {
        self.target.starts_with("wss://")
    }

    pub fn wss_from_env() -> Result<Option<Self>, Box<dyn std::error::Error>> {
        let Some(target) = std::env::var("SPEC_WSS_URL").ok() else {
            return Ok(None);
        };
        let remote = Self {
            target,
            directory: std::env::var("SPEC_WSS_WORKSPACE").map_err(|_| "Set SPEC_WSS_WORKSPACE to the bridge workspace")?,
            binary: std::env::var_os("SPEC_WSS_PYTHON").map(PathBuf::from).ok_or("Set SPEC_WSS_PYTHON to the absolute Python interpreter with websockets installed")?,
            key: Some(std::env::var_os("SPEC_WSS_TOKEN_FILE").map(PathBuf::from).ok_or("Set SPEC_WSS_TOKEN_FILE to a private service credential file")?),
            performance: false,
        };
        remote.validate()?;
        Ok(Some(remote))
    }

    fn operation(&self, mut request: serde_json::Value, script: String) -> Command {
        if !self.is_wss() {
            return self.ssh(script);
        }
        request["performance"] = self.performance.into();
        request["workspace"] = self.directory.clone().into();
        if request.get("upload").is_none() {
            request["upload"] = 0.into();
        }
        let mut command = Command::new(&self.binary);
        command
            .args([
                "-I",
                "-B",
                "-c",
                include_str!("wss-client.py"),
                &request.to_string(),
            ])
            .env("SPEC_BRIDGE_URL", &self.target)
            .env("SPEC_BRIDGE_TOKEN_FILE", self.key.as_ref().unwrap());
        command
    }

    pub fn validate(&self) -> Result<(), Box<dyn std::error::Error>> {
        if self.is_wss() {
            let url = reqwest::Url::parse(&self.target).map_err(|_| "Invalid WSS URL")?;
            if url.scheme() != "wss"
                || url.host_str().is_none()
                || !url.username().is_empty()
                || url.password().is_some()
                || url.query().is_some()
                || url.fragment().is_some()
                || url.path() != "/bridge"
                || !self.directory.starts_with('/')
                || self.directory.chars().any(char::is_control)
                || !self.binary.is_absolute()
                || !self.binary.is_file()
                || self.key.as_ref().is_none_or(|key| !key.is_absolute())
            {
                return Err("WSS requires a credential-free wss://host[:port]/bridge URL, absolute workspace, Python and token file paths".into());
            }
            return Ok(());
        }
        if self.target.is_empty()
            || self.target.starts_with('-')
            || !self
                .target
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_.-@:[]".contains(&c))
        {
            return Err("SPEC_SSH_TARGET must be user@host or an SSH host alias, not shell syntax or options".into());
        }
        if !self.directory.starts_with('/') || self.directory.chars().any(char::is_control) {
            return Err(
                "SPEC_SSH_WORKSPACE must be an absolute remote directory (no ~ expansion)".into(),
            );
        }
        if !self.binary.is_absolute()
            || !self.binary.is_file()
            || fs::metadata(&self.binary)?.permissions().mode() & 0o111 == 0
        {
            return Err("SPEC_SSH_BINARY must be an absolute executable SSH client path".into());
        }
        if let Some(key) = &self.key {
            if !key.is_absolute() {
                return Err("SPEC_SSH_KEY must be an absolute local private-key file path. Use \"$HOME/.ssh/key\" rather than \"~/.ssh/key\", or unset SPEC_SSH_KEY to use SSH config/ssh-agent.".into());
            }
            let metadata = fs::metadata(key).map_err(|error| {
                format!(
                    "Cannot access SPEC_SSH_KEY local file {}: {error}. Set it to an existing key on this computer, or unset SPEC_SSH_KEY to use SSH config/ssh-agent.",
                    key.display()
                )
            })?;
            if !metadata.is_file() {
                return Err(format!(
                    "SPEC_SSH_KEY must be a local private-key file, not a directory or special file: {}",
                    key.display()
                ).into());
            }
            fs::File::open(key).map_err(|error| {
                format!(
                    "Cannot read SPEC_SSH_KEY local file {}: {error}",
                    key.display()
                )
            })?;
        }
        Ok(())
    }

    pub fn identity(&self) -> String {
        let mut digest = Sha256::new();
        // Preserve persisted spec identities while separating Performance recovery.
        if self.performance {
            digest.update(b"performance\0");
        }
        digest.update(
            serde_json::to_vec(&(&self.binary, &self.target, &self.directory, &self.key)).unwrap(),
        );
        format!("{:x}", digest.finalize())
    }

    fn scoped_script(&self, script: &str) -> String {
        if self.performance {
            // Storage is independent; physical repository locks are not.
            script.replace(".spec-runs", ".performance-runs")
        } else {
            script.to_owned()
        }
    }

    fn ssh(&self, script: String) -> Command {
        let mut command = Command::new(&self.binary);
        command.args([
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "StdinNull=no",
            "-o",
            "ForkAfterAuthentication=no",
            "-o",
            "SessionType=default",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "ConnectTimeout=10",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=2",
            "-o",
            "ClearAllForwardings=yes",
            "-o",
            "ForwardAgent=no",
            "-o",
            "ForwardX11=no",
            "-o",
            "PermitLocalCommand=no",
            "-o",
            "ControlMaster=no",
            "-o",
            "ControlPath=none",
            "-o",
            "RemoteCommand=none",
        ]);
        if let Some(key) = &self.key {
            command
                .arg("-i")
                .arg(key)
                .args(["-o", "IdentitiesOnly=yes"]);
        }
        // SSH joins remote arguments as shell code. Quote each operator-controlled
        // value; document content travels only over stdin, never in this command.
        command.arg("--").arg(&self.target).arg(script);
        command
    }

    pub fn command(&self, bytes: usize, id: &str, name: &str) -> Command {
        self.build_command(bytes, id, name, "build", "", 0)
    }

    pub fn repository_command(&self, bytes: usize, id: &str, name: &str) -> Command {
        self.build_command(bytes, id, name, "repository-save", "", 0)
    }

    pub fn optimization_command(
        &self,
        bytes: usize,
        id: &str,
        name: &str,
        config_bytes: usize,
    ) -> Command {
        self.build_command(bytes, id, name, "optimize", "", config_bytes)
    }

    pub fn project_search_command(&self) -> Command {
        self.operation(serde_json::json!({"op": "search", "upload": -1}), format!(
            "bash --noprofile --norc -c {} -- {} {}",
            quote("export PATH=\"$HOME/.local/bin:$HOME/.bun/bin:${PATH:-/usr/local/bin:/usr/bin:/bin}\"; exec timeout --signal=TERM --kill-after=2s 45s python3 -I -B -c \"$1\" \"$2\""),
            quote(include_str!("project-search.py")),
            quote(&self.directory),
        ))
    }

    pub fn computeruse_command(&self) -> Command {
        self.operation(
            serde_json::json!({"op": "computeruse", "upload": -1}),
            format!(
                "python3 -I -B -c {}",
                quote(include_str!("computeruse-file.py")),
            ),
        )
    }

    pub fn continuation_command(
        &self,
        bytes: usize,
        id: &str,
        name: &str,
        session_id: &str,
    ) -> Command {
        self.build_command(bytes, id, name, "continue", session_id, 0)
    }

    fn build_command(
        &self,
        bytes: usize,
        id: &str,
        name: &str,
        mode: &str,
        session_id: &str,
        config_bytes: usize,
    ) -> Command {
        self.execution_command(bytes, id, name, mode, session_id, config_bytes, 0)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn execution_command(
        &self,
        bytes: usize,
        id: &str,
        name: &str,
        mode: &str,
        session_id: &str,
        config_bytes: usize,
        profile_bytes: usize,
    ) -> Command {
        self.staged_command(
            bytes,
            id,
            name,
            mode,
            session_id,
            config_bytes,
            profile_bytes,
            if matches!(mode, "build" | "continue") {
                "builder"
            } else {
                ""
            },
            0,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn workflow_command(
        &self,
        bytes: usize,
        id: &str,
        name: &str,
        session_id: &str,
        profile_bytes: usize,
        stage: &str,
        handoff_bytes: usize,
    ) -> Command {
        self.staged_command(
            bytes,
            id,
            name,
            if session_id.is_empty() {
                "build"
            } else {
                "continue"
            },
            session_id,
            0,
            profile_bytes,
            stage,
            handoff_bytes,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn staged_command(
        &self,
        bytes: usize,
        id: &str,
        name: &str,
        mode: &str,
        session_id: &str,
        config_bytes: usize,
        profile_bytes: usize,
        stage: &str,
        handoff_bytes: usize,
    ) -> Command {
        self.operation(
            serde_json::json!({"op": "start", "bytes": bytes, "id": id, "name": name,
            "mode": mode, "session": session_id, "config_bytes": config_bytes,
            "profile_bytes": profile_bytes, "stage": stage, "handoff_bytes": handoff_bytes,
            "upload": bytes + config_bytes + profile_bytes + handoff_bytes}),
            format!(
                "bash -c {} -- {} {} {} {} {} {} {} {} {} {} {} {} {} {}",
                quote(&format!(
                    "[[ $7 {} performance ]] || exit 125\n{}",
                    if self.performance { "==" } else { "!=" },
                    include_str!("remote-build.bash"),
                )),
                quote(&self.directory),
                bytes,
                quote(&if self.performance {
                    // Execute the pinned lock selection without changing the retained upload.
                    include_str!("remote-alias.bash")
                        .replace("performance-request.json", "performance-launch.json")
                } else {
                    include_str!("remote-alias.bash").to_owned()
                }),
                quote(include_str!("remote-supervisor.bash")),
                quote(id),
                quote(name),
                quote(mode),
                quote(include_str!("remote-repository.bash")),
                quote(session_id),
                config_bytes,
                profile_bytes,
                quote(include_str!("remote-provider.bash")),
                quote(stage),
                quote(&handoff_bytes.to_string()),
            ),
        )
    }

    pub async fn build_result(&self, id: &str, name: &str) -> Result<BuildResult, String> {
        if self.performance {
            return Err("Performance does not produce staged build results".into());
        }
        let mut child = self
            .operation(
                serde_json::json!({"op": "result", "id": id, "name": name}),
                format!(
                    "timeout --kill-after=1s 10s python3 -I -B -c {} {} {} {}",
                    quote(include_str!("remote-result.py")),
                    quote(&self.directory),
                    quote(id),
                    quote(name),
                ),
            )
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| e.to_string())?;
        let pid = child.id().unwrap();
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let result = tokio::time::timeout(Duration::from_secs(15), async {
            async fn read(
                pipe: impl tokio::io::AsyncRead + Unpin,
                limit: usize,
            ) -> Result<Vec<u8>, String> {
                let mut bytes = Vec::new();
                pipe.take((limit + 1) as u64)
                    .read_to_end(&mut bytes)
                    .await
                    .map_err(|e| e.to_string())?;
                if bytes.len() > limit {
                    return Err("remote build result response exceeded limit".into());
                }
                Ok(bytes)
            }
            let (out, err) =
                tokio::try_join!(read(stdout, 120 * 1024 * 6 + 1024), read(stderr, 4096))?;
            let exit = child.wait().await.map_err(|e| e.to_string())?;
            if !exit.success() {
                return Err(format!(
                    "remote build result lookup {exit}: {}",
                    String::from_utf8_lossy(&err).trim()
                ));
            }
            let value: BuildResult = serde_json::from_slice(&out)
                .map_err(|_| "invalid remote build result".to_owned())?;
            value.validate(&value.stage)?;
            Ok(value)
        })
        .await
        .unwrap_or_else(|_| Err("remote build result lookup timed out".into()));
        if result.is_err() {
            let _ = nix::sys::signal::killpg(
                nix::unistd::Pid::from_raw(pid as i32),
                nix::sys::signal::Signal::SIGKILL,
            );
            let _ = child.kill().await;
        }
        result
    }

    pub async fn session_id(&self, id: &str, name: &str) -> Result<String, String> {
        let mut child = self
            .operation(
                serde_json::json!({"op": "session", "id": id, "name": name}),
                format!(
                    "timeout --kill-after=1s 10s bash --noprofile --norc -c {} -- {} {} {}",
                    quote(&self.scoped_script(include_str!("remote-session.bash"))),
                    quote(&self.directory),
                    quote(id),
                    quote(name),
                ),
            )
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| e.to_string())?;
        let pid = child.id().unwrap();
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let result = tokio::time::timeout(Duration::from_secs(15), async {
            // Abort on either limit without waiting for the other pipe to close.
            let (out, err) = tokio::try_join!(
                async {
                    let mut out = Vec::new();
                    stdout
                        .take(129)
                        .read_to_end(&mut out)
                        .await
                        .map_err(|e| e.to_string())?;
                    if out.len() > 128 {
                        return Err("remote session response exceeded limit".to_owned());
                    }
                    Ok(out)
                },
                async {
                    let mut err = Vec::new();
                    stderr
                        .take(4097)
                        .read_to_end(&mut err)
                        .await
                        .map_err(|e| e.to_string())?;
                    if err.len() > 4096 {
                        return Err("remote session response exceeded limit".to_owned());
                    }
                    Ok(err)
                }
            )?;
            let exit = child.wait().await.map_err(|e| e.to_string())?;
            if !exit.success() {
                return Err(format!(
                    "remote session lookup {exit}: {}",
                    String::from_utf8_lossy(&err).trim()
                ));
            }
            let text = std::str::from_utf8(&out).map_err(|_| "invalid remote session ID")?;
            let session = text.strip_suffix('\n').ok_or("invalid remote session ID")?;
            let suffix = session
                .strip_prefix("ses_")
                .ok_or("invalid remote session ID")?;
            if suffix.is_empty() || !suffix.bytes().all(|b| b.is_ascii_alphanumeric()) {
                return Err("invalid remote session ID".into());
            }
            Ok(session.to_owned())
        })
        .await
        .unwrap_or_else(|_| Err("remote session lookup timed out".to_owned()));
        if result.is_err() {
            let _ = nix::sys::signal::killpg(
                nix::unistd::Pid::from_raw(pid as i32),
                nix::sys::signal::Signal::SIGKILL,
            );
            let _ = child.kill().await;
        }
        result
    }

    pub async fn repository_status(&self) -> Result<RepositoryStatus, String> {
        let mut child = self
            .operation(
                serde_json::json!({"op": "repository"}),
                format!(
                    "timeout --kill-after=1s 10s bash --noprofile --norc -c {} -- {}",
                    quote(include_str!("remote-repository.bash")),
                    quote(&self.directory),
                ),
            )
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| e.to_string())?;
        let pid = child.id().unwrap();
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let result = tokio::time::timeout(Duration::from_secs(15), async {
            let mut out = Vec::new();
            let mut err = Vec::new();
            let mut stdout = stdout.take(16385);
            let mut stderr = stderr.take(4097);
            let (a, b) = tokio::join!(stdout.read_to_end(&mut out), stderr.read_to_end(&mut err));
            a.map_err(|e| e.to_string())?;
            b.map_err(|e| e.to_string())?;
            if out.len() > 16384 || err.len() > 4096 {
                return Err("remote repository response exceeded limit".into());
            }
            let exit = child.wait().await.map_err(|e| e.to_string())?;
            if !exit.success() {
                return Err(format!(
                    "remote repository status {exit}: {}",
                    String::from_utf8_lossy(&err).trim()
                ));
            }
            let text = std::str::from_utf8(&out).map_err(|_| "invalid repository response")?;
            let parts: Vec<_> = text.split('\0').collect();
            if parts.len() != 3 || !parts[2].is_empty() {
                return Err("invalid repository response".into());
            }
            let (connected, dirty) = match parts[0] {
                "SPEC-REPOSITORY-1 0 0" if parts[1].is_empty() => (false, false),
                "SPEC-REPOSITORY-1 1 0" if parts[1].starts_with('/') => (true, false),
                "SPEC-REPOSITORY-1 1 1" if parts[1].starts_with('/') => (true, true),
                _ => return Err("invalid repository response".into()),
            };
            Ok(RepositoryStatus {
                connected,
                dirty,
                directory: connected.then(|| parts[1].to_owned()),
                model: "azure/gpt-6-sol",
            })
        })
        .await
        .unwrap_or_else(|_| Err("remote repository status timed out".to_owned()));
        if result.is_err() {
            let _ = nix::sys::signal::killpg(
                nix::unistd::Pid::from_raw(pid as i32),
                nix::sys::signal::Signal::SIGKILL,
            );
            let _ = child.kill().await;
        }
        result
    }

    pub async fn retained<T: serde::de::DeserializeOwned>(
        &self,
        name: &str,
        id: Option<&str>,
        full_report: bool,
    ) -> Result<T, String> {
        if self.performance {
            return Err("Performance does not discover retained spec runs".into());
        }
        let limit = if id.is_some() {
            (if full_report {
                super::analytics::MAX_REPORT
            } else {
                super::MAX_OUTPUT
            }) * 6
                + 120 * 1024 * 6
                + 4096
        } else {
            16384
        };
        let mut child = self
            .operation(serde_json::json!({"op": "retained", "id": id.unwrap_or(""), "name": name, "full": full_report}), format!(
                "timeout --kill-after=1s 10s python3 -I -c {} {} {} {} {}",
                quote(include_str!("remote-retained.py")),
                quote(&self.directory),
                quote(name),
                quote(id.unwrap_or("")),
                if full_report { "full" } else { "tail" },
            ))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| e.to_string())?;
        let pid = child.id().unwrap();
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let result = tokio::time::timeout(Duration::from_secs(15), async {
            async fn read(
                pipe: impl tokio::io::AsyncRead + Unpin,
                limit: usize,
            ) -> Result<Vec<u8>, String> {
                let mut bytes = Vec::new();
                pipe.take((limit + 1) as u64)
                    .read_to_end(&mut bytes)
                    .await
                    .map_err(|e| e.to_string())?;
                if bytes.len() > limit {
                    return Err("remote retained response exceeded limit".to_owned());
                }
                Ok(bytes)
            }
            let (out, err) = tokio::try_join!(read(stdout, limit), read(stderr, 4096))?;
            let exit = child.wait().await.map_err(|e| e.to_string())?;
            if !exit.success() {
                return Err(format!(
                    "remote retained lookup {exit}: {}",
                    String::from_utf8_lossy(&err).trim()
                ));
            }
            serde_json::from_slice(&out).map_err(|_| "invalid remote retained response".to_owned())
        })
        .await
        .unwrap_or_else(|_| Err("remote retained lookup timed out".to_owned()));
        if result.is_err() {
            let _ = nix::sys::signal::killpg(
                nix::unistd::Pid::from_raw(pid as i32),
                nix::sys::signal::Signal::SIGKILL,
            );
            let _ = child.kill().await;
        }
        result
    }

    pub async fn snapshot(
        &self,
        id: &str,
        cancel: bool,
        name: &str,
    ) -> Result<(String, Vec<u8>, bool), String> {
        let mut child = self
            .operation(
                serde_json::json!({"op": "snapshot", "id": id, "name": name, "cancel": cancel}),
                format!(
                    "bash -c {} -- {} {} {} {}",
                    quote(&self.scoped_script(include_str!("remote-recover.bash"))),
                    quote(&self.directory),
                    quote(id),
                    if cancel { "cancel" } else { "snapshot" },
                    quote(name),
                ),
            )
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| e.to_string())?;
        let pid = child.id().unwrap();
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let result = tokio::time::timeout(Duration::from_secs(15), async {
            let mut out = Vec::new();
            let mut err = Vec::new();
            let mut stdout = stdout.take((super::MAX_OUTPUT + 129) as u64);
            let mut stderr = stderr.take(4097);
            let (a, b) = tokio::join!(stdout.read_to_end(&mut out), stderr.read_to_end(&mut err),);
            a.map_err(|e| e.to_string())?;
            b.map_err(|e| e.to_string())?;
            if out.len() > super::MAX_OUTPUT + 128 || err.len() > 4096 {
                return Err("remote recovery response exceeded limit".into());
            }
            let exit = child.wait().await.map_err(|e| e.to_string())?;
            if !exit.success() {
                if exit.code() == Some(255) {
                    return Err(format!(
                        "SSH log recovery exited with status 255; the remote run's exit status was not retrieved. Check SSH connectivity, authentication, and host-key verification. {}",
                        String::from_utf8_lossy(&err).trim()
                    ));
                }
                return Err(format!(
                    "remote recovery {exit}: {}",
                    String::from_utf8_lossy(&err).trim()
                ));
            }
            let end = out
                .iter()
                .position(|b| *b == b'\n')
                .ok_or("missing recovery header")?;
            let header = std::str::from_utf8(&out[..end]).map_err(|_| "invalid recovery header")?;
            let parts: Vec<_> = header.split(' ').collect();
            if parts.len() != 3 || parts[0] != "SPEC-RUN-1" || !["0", "1"].contains(&parts[2]) {
                return Err("invalid recovery header".into());
            }
            let status = match parts[1] {
                "running" => "running".into(),
                "unknown" => "unknown (remote status unavailable)".into(),
                "0" => "completed".into(),
                "124" => "timed out".into(),
                "130" => "cancelled".into(),
                code => match code.parse::<u8>() {
                    Ok(value) if value.to_string() == code => format!("failed (exit status: {value})"),
                    _ => return Err("invalid remote status".into()),
                },
            };
            let truncated = parts[2] == "1";
            let bytes = out[end + 1..].to_vec();
            if bytes.len() > super::MAX_OUTPUT {
                return Err("remote output exceeded limit".into());
            }
            Ok((status, bytes, truncated))
        })
        .await
        .unwrap_or_else(|_| Err("remote recovery timed out".to_owned()));
        if result.is_err() {
            let _ = nix::sys::signal::killpg(
                nix::unistd::Pid::from_raw(pid as i32),
                nix::sys::signal::Signal::SIGKILL,
            );
            let _ = child.kill().await;
        }
        result
    }
}

fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}
