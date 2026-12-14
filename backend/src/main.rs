use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Request, State},
    http::{StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use nix::{
    sys::signal::{Signal, killpg},
    unistd::Pid,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::{Path as FsPath, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::{Duration, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    sync::watch,
};
use tower_http::services::ServeDir;
use uuid::Uuid;

mod ai_settings;
mod analytics;
mod azure_realtime;
mod chat;
mod completion;
mod computeruse;
mod feature_review;
mod handoff;
mod maintenance;
mod memory;
mod opencode_settings;
mod publication;
mod queued_builds;
mod realtime;
mod recovery;
mod recursive;
mod remote;
mod remote_chat;
#[cfg(test)]
mod remote_chat_tests;
mod research;
mod research_settings;
mod run_binding;
mod settings;
mod storage;
mod workflow;
use azure_realtime::AzureRealtime;
use completion::Completion;
use realtime::Realtime;
use remote::Remote;

const MAX_FILE: usize = 2 * 1024 * 1024;
// The existing spec launcher forwards the prompt as one Linux exec argument.
const MAX_BUILD_SPEC: usize = 120 * 1024;
const MAX_OUTPUT: usize = 256 * 1024;
const MAX_RUNS: usize = 16;
const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

#[derive(Clone)]
struct App {
    root: PathBuf,
    token: String,
    remote: Option<Remote>,
    remote_chat: Arc<remote_chat::State>,
    computeruse: Arc<computeruse::Bridge>,
    completion: Option<Completion>,
    research: Arc<research_settings::Store>,
    settings: Arc<settings::Store>,
    storage: Arc<storage::Store>,
    realtime: Option<Realtime>,
    azure_realtime: Option<AzureRealtime>,
    files: Arc<Mutex<()>>,
    jobs: Arc<Mutex<Vec<Job>>>,
    recovered: Arc<Mutex<bool>>,
    recovery_runs: Arc<recovery::RunGates>,
    // Serializes admission and latest-pointer changes, never polling or cancellation.
    recovery_gate: Arc<tokio::sync::Mutex<()>>,
}

impl App {
    fn ai_completion(&self) -> Option<Completion> {
        self.settings
            .completion()
            .or_else(|| self.completion.clone())
    }
}

#[derive(Serialize, Deserialize)]
struct Job {
    id: String,
    name: String,
    status: String,
    output: VecDeque<u8>,
    truncated: bool,
    remote_identity: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    isolated: Option<run_binding::Isolated>,
    recover: bool,
    #[serde(default)]
    repository_save: bool,
    #[serde(default)]
    optimization: bool,
    #[serde(default)]
    memory: Option<memory::Sweep>,
    #[serde(default)]
    stage: Option<String>,
    #[serde(default)]
    snapshot: Option<String>,
    #[serde(default)]
    build_result: Option<remote::BuildResult>,
    #[serde(default)]
    approved_handoff: Option<remote::BuildResult>,
    #[serde(skip, default = "detached_control")]
    stop: watch::Sender<RunControl>,
    #[serde(skip)]
    attached: bool,
    #[serde(skip)]
    dirty: bool,
    #[serde(skip)]
    persistence_error: Option<String>,
}

impl Job {
    fn unresolved(&self) -> bool {
        self.recover || self.attached
    }

    fn blocks(&self, admission: Option<&run_binding::RepositoryAdmission>) -> bool {
        self.unresolved() && !admission.is_some_and(|scope| scope.ignores(self))
    }

    fn repository_batch(&self) -> bool {
        self.isolated
            .as_ref()
            .is_some_and(|b| b.repository_url.is_some())
    }

    fn continuable(&self) -> bool {
        !self.repository_save
            && !self.optimization
            && !self.repository_batch()
            && !publication::terminal(self)
    }
}

fn detached_control() -> watch::Sender<RunControl> {
    watch::channel(RunControl::Detach).0
}

#[derive(Clone, Copy, PartialEq)]
enum RunControl {
    Running,
    Cancel,
    Detach,
}

#[derive(Serialize, Deserialize, Debug)]
struct Document {
    name: String,
    content: String,
    revision: String,
}

#[derive(Deserialize)]
struct Save {
    content: String,
    revision: Option<String>,
}

#[derive(Serialize)]
struct Entry {
    name: String,
    modified: u64,
    bytes: u64,
}

#[derive(Deserialize)]
struct Run {
    name: String,
    revision: String,
    #[serde(default)]
    handoff_mode: handoff::Mode,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Optimize {
    name: String,
    content: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ProjectOptimization {
    project: String,
    spec: Option<Optimize>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum OptimizeRequest {
    Project(ProjectOptimization),
    Optimize(Optimize),
}

#[derive(Deserialize)]
#[serde(default)]
struct Continue {
    message: String,
}

impl Default for Continue {
    fn default() -> Self {
        Self {
            message: CONTINUE_RECOMMENDED.to_owned(),
        }
    }
}

enum RunInput {
    Build(Run),
    Isolated(Run),
    Maintenance(String, maintenance::Cycle),
    Publication(publication::Launch),
    Queued(String),
    RepositorySave(Run),
    Continue(String, String),
    Approve(String),
    Adaptive(String),
    Optimize(Optimize),
    ProjectOptimization(ProjectOptimization),
}

const CONTINUE_RECOMMENDED: &str = "Use the recommended option from your last response and continue within the current stage. Builder feedback is not approval to integrate: continue planning, exploration, and preliminary tests or experiments only. If no recommended option was provided, explain what input is needed rather than guessing.";

#[derive(Serialize, Deserialize)]
struct Output {
    id: String,
    name: String,
    status: String,
    output: String,
    truncated: bool,
    recoverable: bool,
    continuable: bool,
    #[serde(default)]
    stage: Option<String>,
    #[serde(default)]
    report: Option<String>,
    #[serde(default)]
    approvable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    approval_blocker: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    handoff: Option<handoff::Ticket>,
}

#[derive(Serialize)]
struct ActiveRun {
    id: String,
    name: String,
    status: String,
    kind: &'static str,
}

struct Error(StatusCode, String);
type Result<T> = std::result::Result<T, Error>;

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.0, Json(serde_json::json!({"error": self.1}))).into_response()
    }
}

impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        let code = if error.kind() == std::io::ErrorKind::NotFound {
            StatusCode::NOT_FOUND
        } else {
            StatusCode::INTERNAL_SERVER_ERROR
        };
        Self(code, error.to_string())
    }
}

fn invalid(message: &str) -> Error {
    Error(StatusCode::BAD_REQUEST, message.into())
}

fn validate(name: &str) -> Result<()> {
    // Deliberately flat workspace: no path components, dotfiles, or control characters.
    if name.is_empty()
        || name.len() > 180
        || name.starts_with('.')
        || name.trim() != name
        || name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\' | ':'))
    {
        return Err(invalid(
            "Use a filename, not a path or hidden file (maximum 180 bytes)",
        ));
    }
    Ok(())
}

fn read(root: &FsPath, name: &str) -> Result<Document> {
    validate(name)?;
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK)
        .open(root.join(name))?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > MAX_FILE as u64 {
        return Err(invalid(
            "Only regular UTF-8 files up to 2 MiB can be edited",
        ));
    }
    let mut content = String::new();
    (&mut file)
        .take((MAX_FILE + 1) as u64)
        .read_to_string(&mut content)?;
    if content.len() > MAX_FILE || content.contains('\0') {
        return Err(invalid("File is too large or contains NUL bytes"));
    }
    Ok(Document {
        name: name.into(),
        revision: format!("{:x}", Sha256::digest(content.as_bytes())),
        content,
    })
}

fn save(app: &App, name: &str, input: Save) -> Result<Document> {
    validate(name)?;
    if input.content.len() > MAX_FILE || input.content.contains('\0') {
        return Err(invalid("File is too large or contains NUL bytes"));
    }
    let _guard = app.files.lock().unwrap();
    let current = match read(&app.root, name) {
        Ok(doc) => Some(doc.revision),
        Err(Error(StatusCode::NOT_FOUND, _)) => None,
        Err(error) => return Err(error),
    };
    if current != input.revision {
        return Err(Error(
            StatusCode::CONFLICT,
            "File changed on disk. Reopen it in a new tab or download your edits before reloading."
                .into(),
        ));
    }
    // Revoke before publishing changed text, even if a later save step fails.
    handoff::revoke_file(app, name, &input.content)?;
    let mut temporary = tempfile::NamedTempFile::new_in(&app.root)?;
    temporary.write_all(input.content.as_bytes())?;
    temporary.as_file().sync_all()?;
    temporary
        .persist(app.root.join(name))
        .map_err(|error| Error::from(error.error))?;
    File::open(&app.root)?.sync_all()?;
    read(&app.root, name)
}

async fn authenticate(State(app): State<App>, request: Request, next: Next) -> Response {
    if request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        != Some(format!("Bearer {}", app.token).as_str())
    {
        return Error(
            StatusCode::UNAUTHORIZED,
            "Paste the access token printed by the Rust server".into(),
        )
        .into_response();
    }
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    response
}

async fn list(State(app): State<App>) -> Result<Json<Vec<Entry>>> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(&app.root)? {
        let entry = entry?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if validate(&name).is_err() || !entry.file_type()?.is_file() {
            continue;
        }
        let metadata = entry.metadata()?;
        entries.push(Entry {
            name,
            modified: metadata
                .modified()?
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
            bytes: metadata.len(),
        });
        if entries.len() >= 10_000 {
            break;
        }
    }
    entries.sort_by(|a, b| b.modified.cmp(&a.modified).then(a.name.cmp(&b.name)));
    Ok(Json(entries))
}

async fn load(State(app): State<App>, Path(name): Path<String>) -> Result<Json<Document>> {
    Ok(Json(read(&app.root, &name)?))
}

async fn write(
    State(app): State<App>,
    Path(name): Path<String>,
    Json(input): Json<Save>,
) -> Result<Json<Document>> {
    Ok(Json(save(&app, &name, input)?))
}

fn append(app: &App, id: &str, bytes: &[u8]) {
    let mut jobs = app.jobs.lock().unwrap();
    let Some(job) = jobs.iter_mut().find(|job| job.id == id) else {
        return;
    };
    job.output.extend(bytes);
    job.dirty = true;
    if job.output.len() > MAX_OUTPUT {
        job.output.drain(..job.output.len() - MAX_OUTPUT);
        job.truncated = true;
    }
}

async fn drain(app: App, id: String, mut stream: impl AsyncRead + Unpin) {
    let mut bytes = [0u8; 4096];
    loop {
        match stream.read(&mut bytes).await {
            Ok(0) => break,
            Ok(size) => append(&app, &id, &bytes[..size]),
            Err(error) => {
                append(
                    &app,
                    &id,
                    format!("\n[output read error] {error}\n").as_bytes(),
                );
                break;
            }
        }
    }
}

async fn start(State(app): State<App>, Json(input): Json<Run>) -> Result<Json<serde_json::Value>> {
    start_run(app, RunInput::Build(input)).await
}

async fn start_isolated(
    State(app): State<App>,
    Json(input): Json<Run>,
) -> Result<Json<serde_json::Value>> {
    start_run(app, RunInput::Isolated(input)).await
}

async fn optimize(
    State(app): State<App>,
    Json(input): Json<OptimizeRequest>,
) -> Result<Json<serde_json::Value>> {
    let spec = match &input {
        OptimizeRequest::Project(input) => {
            if input.project.trim().is_empty()
                || input.project.len() > 4096
                || input.project.chars().any(char::is_control)
                || (!FsPath::new(&input.project).is_absolute()
                    && FsPath::new(&input.project)
                        .components()
                        .any(|part| part == std::path::Component::ParentDir))
            {
                return Err(invalid(
                    "Project must be a remote folder path (at most 4096 bytes), without control characters or relative parent traversal",
                ));
            }
            if serde_json::to_vec(input).unwrap().len() > 1024 * 1024 {
                return Err(invalid(
                    "The encoded project and optional spec request must fit within 1 MiB",
                ));
            }
            input.spec.as_ref()
        }
        OptimizeRequest::Optimize(input) => Some(input),
    };
    if let Some(spec) = spec {
        validate(&spec.name)?;
        if spec.content.trim().is_empty()
            || spec.content.contains('\0')
            || spec.content.len() > 1024 * 1024
        {
            return Err(invalid(
                "Specs must be nonempty UTF-8 without NUL bytes and at most 1 MiB",
            ));
        }
    }
    let input = match input {
        OptimizeRequest::Project(input) => RunInput::ProjectOptimization(input),
        OptimizeRequest::Optimize(input) => RunInput::Optimize(input),
    };
    start_run(app, input).await
}

async fn latest_optimization(State(app): State<App>) -> Result<Json<Option<Output>>> {
    let Some(id) = recovery::latest_optimization(&app)? else {
        return Ok(Json(None));
    };
    let Json(output) = output(State(app), Path(id)).await?;
    Ok(Json(Some(output)))
}

async fn continue_recommended(
    State(app): State<App>,
    Path(id): Path<String>,
    Json(input): Json<Continue>,
) -> Result<Json<serde_json::Value>> {
    if input.message.trim().is_empty()
        || input.message.contains('\0')
        || input.message.len() > 16 * 1024
    {
        return Err(invalid(
            "Feedback must be nonempty after trimming, NUL-free, and at most 16 KiB of UTF-8",
        ));
    }
    start_run(app, RunInput::Continue(id, input.message)).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Approve {}

async fn approve(
    State(app): State<App>,
    Path(id): Path<String>,
    Json(_input): Json<Approve>,
) -> Result<Json<serde_json::Value>> {
    recovery::initialize(&app)?;
    {
        let _files = app.files.lock().unwrap();
        let jobs = recovery::restore(&app, &id)?;
        workflow::require_approval(&app, jobs.iter().find(|job| job.id == id).unwrap())?;
    }
    start_run(app, RunInput::Approve(id)).await
}

async fn repository(State(app): State<App>) -> Result<Json<serde_json::Value>> {
    let status = match &app.remote {
        Some(remote) => remote
            .repository_status()
            .await
            .map_err(|error| Error(StatusCode::BAD_GATEWAY, error))?,
        None => remote::RepositoryStatus {
            connected: false,
            dirty: false,
            directory: None,
            model: "azure/gpt-6-sol",
        },
    };
    let mut status = serde_json::json!(status);
    if let Some(profile) = app.settings.profile() {
        status["model"] = format!("{}/{}", profile.provider, profile.model).into();
    }
    Ok(Json(status))
}

async fn repository_save(
    State(app): State<App>,
    Json(input): Json<Run>,
) -> Result<Json<serde_json::Value>> {
    start_run(app, RunInput::RepositorySave(input)).await
}

async fn start_run(app: App, input: RunInput) -> Result<Json<serde_json::Value>> {
    let queued_parent = match &input {
        RunInput::Queued(id) => Some(id.clone()),
        _ => None,
    };
    // Capture once per admission; never persist credentials with the job or snapshot.
    let project_optimization = matches!(&input, RunInput::ProjectOptimization(_));
    // The original fixed project pipelines do not use model-provider credentials.
    let profile = if project_optimization {
        None
    } else {
        app.settings.profile()
    };
    let profile_bytes = profile
        .as_ref()
        .map(serde_json::to_vec)
        .transpose()
        .map_err(|_| invalid("Cannot encode execution provider settings"))?
        .unwrap_or_default();
    if profile_bytes.len() > 65536 {
        return Err(invalid("Execution provider settings exceed 64 KiB"));
    }
    let repository_save = matches!(&input, RunInput::RepositorySave(_));
    let optimization = project_optimization || matches!(&input, RunInput::Optimize(_));
    let source_remote = app.remote.as_ref().ok_or_else(|| Error(
        if repository_save { StatusCode::FORBIDDEN } else { StatusCode::BAD_REQUEST },
        "Remote execution is disabled. Set SPEC_SSH_TARGET and SPEC_SSH_WORKSPACE on the local Rust server, then restart it.".into(),
    ))?;
    let maintenance_id = match &input {
        RunInput::Maintenance(_, cycle) => Some(cycle.id.clone()),
        RunInput::Publication(launch) => Some(launch.id.clone()),
        _ => None,
    };
    let mut isolated = match &input {
        RunInput::Maintenance(_, cycle) => Some(cycle.binding.clone()),
        RunInput::Publication(launch) => Some(launch.binding.clone()),
        RunInput::Isolated(_) => Some(run_binding::Isolated::new(source_remote)),
        _ => None,
    };
    // Select a parent's durable location before any continuation lookup or launch.
    let mut remote = source_remote.clone();
    if let RunInput::Continue(id, _) | RunInput::Approve(id) | RunInput::Adaptive(id) = &input {
        let parent = recovery::load(&app, id)?;
        if publication::terminal(&parent) {
            return Err(Error(StatusCode::CONFLICT, "Publication invocations are terminal; reconcile the exact milestone, never continue or replay it".into()));
        }
        if parent.repository_batch() && !matches!(&input, RunInput::Adaptive(_)) {
            return Err(Error(
                StatusCode::CONFLICT,
                "Repository runs can only continue through their authorized Performance batch"
                    .into(),
            ));
        }
        remote = run_binding::remote(&app, &parent).map_err(|e| {
            if e.0 == StatusCode::BAD_GATEWAY {
                Error(StatusCode::CONFLICT, e.1)
            } else {
                e
            }
        })?;
        isolated = parent.isolated;
    } else if let Some(binding) = &isolated {
        remote = binding.resolve(source_remote)?;
    }
    let isolated_source = isolated
        .as_ref()
        .map(|b| b.source(source_remote))
        .transpose()?;
    let repository_admission = isolated
        .as_ref()
        .and_then(|b| b.repository_admission(source_remote));
    let blocks = |job: &Job| job.blocks(repository_admission.as_ref());
    recovery::initialize(&app)?;
    let pending: Vec<_> = app
        .jobs
        .lock()
        .unwrap()
        .iter()
        .filter(|job| {
            blocks(job)
                && ((job.recover && !job.attached) || (job.attached && job.stop.is_closed()))
        })
        .map(|job| job.id.clone())
        .collect();
    for id in pending {
        recovery::refresh(&app, &id, false).await?;
    }
    let _parent_guard = match &queued_parent {
        Some(id) => Some(recovery::run_gate(&app, id).await),
        None => None,
    };
    if let Some(id) = &queued_parent {
        drop(recovery::restore(&app, id)?);
        // Terminal, detached parents are absent from the recovery scan above.
        // Retry their final checkpoint under the run gate before admission.
        recovery::checkpoint(&app, id);
        let ready_name = {
            let jobs = recovery::restore(&app, id)?;
            let parent = jobs.iter().find(|job| job.id == *id).unwrap();
            (!parent.recover
                && !parent.attached
                && parent.persistence_error.is_none()
                && parent.status == "completed"
                && parent.remote_identity == remote.identity())
            .then(|| parent.name.clone())
        };
        if let Some(name) = ready_name {
            // A disconnected remote must leave the snapshot waiting, rather
            // than consume its one launch attempt. Stop does not wait on this IO.
            let (status, _, _) = remote
                .snapshot(id, false, &name)
                .await
                .map_err(|error| Error(StatusCode::BAD_GATEWAY, error))?;
            if status != "completed" {
                return Ok(Json(serde_json::json!({"waiting": true})));
            }
        }
    }
    let _recovery_guard = app.recovery_gate.lock().await;
    let parent_id = match &input {
        RunInput::Continue(id, _) | RunInput::Approve(id) | RunInput::Adaptive(id) => {
            Some(id.clone())
        }
        _ => None,
    };
    let adaptive = matches!(&input, RunInput::Adaptive(_));
    let approval = matches!(&input, RunInput::Approve(_) | RunInput::Adaptive(_));
    let mut handoff_mode = match &input {
        RunInput::Build(input) | RunInput::Isolated(input) => input.handoff_mode,
        RunInput::Maintenance(..) => handoff::Mode::Adaptive,
        _ => handoff::Mode::Manual,
    };
    let mut stage = (!repository_save && !optimization).then(|| "builder".to_owned());
    let mut snapshot = None;
    let mut approved_handoff = None;
    let mut optimization_spec = String::new();
    let mut queued_id = None;
    let mut continued_revision = None;
    let (name, content, session_id) = match input {
        RunInput::Publication(launch) => {
            queued_id = Some(launch.id);
            stage = Some("integrator".into());
            approved_handoff = Some(remote::BuildResult {
                version: 1,
                stage: "builder".into(),
                report: if launch.local {
                    recursive::ENVELOPE
                } else {
                    publication::ENVELOPE
                }
                .into(),
            });
            (launch.name, launch.snapshot, None)
        }
        RunInput::Maintenance(name, cycle) => {
            queued_id = Some(cycle.id);
            (name, cycle.snapshot, None)
        }
        RunInput::Queued(id) => {
            let Some((name, content, child_id)) = queued_builds::prepare(&app, &id)? else {
                return Ok(Json(serde_json::json!({"waiting": true})));
            };
            queued_id = Some(child_id);
            handoff_mode = queued_builds::mode(&app, &id)?;
            (name, content, None)
        }
        RunInput::ProjectOptimization(input) => {
            optimization_spec = serde_json::to_string(&input).unwrap();
            let support = serde_json::to_string(include_str!("optimize.py")).unwrap();
            let snapshot = format!(
                "import sys, types\noptimize = types.ModuleType('optimize')\noptimize.__file__ = __file__\nsys.modules['optimize'] = optimize\nexec({support}, optimize.__dict__)\n{}",
                include_str!("performance.py")
            );
            ("optimization".into(), snapshot, None)
        }
        RunInput::Optimize(input) => {
            optimization_spec = input.content;
            (
                "optimization".into(),
                include_str!("optimize.py").into(),
                None,
            )
        }
        RunInput::Build(input) | RunInput::Isolated(input) | RunInput::RepositorySave(input) => {
            let document = read(&app.root, &input.name)?;
            if document.revision != input.revision {
                return Err(Error(
                    StatusCode::CONFLICT,
                    "Save your current revision before running".into(),
                ));
            }
            if document.content.trim().is_empty() {
                return Err(invalid("Cannot run an empty spec"));
            }
            if document.content.len() > MAX_BUILD_SPEC {
                return Err(invalid(
                    "spec build supports snapshots up to 120 KiB; larger files can still be edited and saved",
                ));
            }
            (document.name, document.content, None)
        }
        RunInput::Continue(id, message) => {
            {
                let _files = app.files.lock().unwrap();
                handoff::revoke(&app, &id, "builder_feedback")?;
                if handoff::load(&app, &id)?.is_some_and(|t| t.child_id.is_some()) {
                    return Err(Error(
                        StatusCode::CONFLICT,
                        "Handoff already started; load the linked Integrator".into(),
                    ));
                }
            }
            let name = {
                let jobs = recovery::restore(&app, &id)?;
                let job = jobs.iter().find(|job| job.id == id).unwrap();
                if job.recover
                    || job.attached
                    || job.status != "completed"
                    || job.repository_save
                    || job.optimization
                    || job.persistence_error.is_some()
                    || job.dirty
                {
                    return Err(Error(StatusCode::CONFLICT, "Only a completed build can be continued. Wait for completion or load its output before retrying.".into()));
                }
                if job.remote_identity != remote.identity() {
                    return Err(Error(
                        StatusCode::CONFLICT,
                        "Remote configuration does not match the saved run".into(),
                    ));
                }
                workflow::validate(job)?;
                if job.stage.is_none() || workflow::report(job).is_none() {
                    return Err(Error(StatusCode::CONFLICT, "A validated stage result and original snapshot are required before continuing; start a new builder for legacy runs".into()));
                }
                stage = job.stage.clone();
                snapshot = job.snapshot.clone();
                approved_handoff = job.approved_handoff.clone();
                job.name.clone()
            };
            // The latest pointer is advanced before launch under this same gate.
            // Retrying an old button/request cannot submit another continuation.
            if recovery::latest(&app, &name)?.as_deref() != Some(&id) {
                return Err(Error(
                    StatusCode::CONFLICT,
                    "This run is no longer the latest build. Load its output before continuing."
                        .into(),
                ));
            }
            let session = remote
                .session_id(&id, &name)
                .await
                .map_err(|error| Error(StatusCode::BAD_GATEWAY, error))?;
            {
                let mut jobs = recovery::restore(&app, &id)?;
                let parent = jobs.iter_mut().find(|job| job.id == id).unwrap();
                let metadata = parent.memory.get_or_insert(memory::Sweep {
                    started_at: None,
                    finished_at: None,
                    parent_id: None,
                    session_id: None,
                    spec_revision: None,
                    report: None,
                });
                metadata.session_id = Some(session.clone());
                continued_revision = metadata.spec_revision.clone();
                recovery::persist(&app, parent)?;
            }
            (name, message, Some(session))
        }
        RunInput::Approve(id) | RunInput::Adaptive(id) => {
            let _files = app.files.lock().unwrap();
            let jobs = recovery::restore(&app, &id)?;
            let job = jobs.iter().find(|job| job.id == id).unwrap();
            if job.isolated != isolated || job.remote_identity != remote.identity() {
                return Err(Error(
                    StatusCode::CONFLICT,
                    "Execution binding changed before approval".into(),
                ));
            }
            if adaptive {
                handoff::require_adaptive(&app, job)?;
            }
            workflow::require_approval(&app, job)?;
            stage = Some("integrator".into());
            snapshot = job.snapshot.clone();
            approved_handoff = job.build_result.clone();
            (job.name.clone(), job.snapshot.clone().unwrap(), None)
        }
    };
    if stage.is_some() && snapshot.is_none() {
        snapshot = Some(content.clone());
    }
    // Continuations keep feedback and requirements separate. A fresh rollover
    // session has no transcript, and approval is bound to the original spec.
    let original_snapshot = if session_id.is_some() {
        snapshot.as_deref().unwrap_or("").to_owned()
    } else {
        String::new()
    };
    let handoff_bytes = approved_handoff
        .as_ref()
        .map(serde_json::to_vec)
        .transpose()
        .map_err(|_| invalid("Cannot encode approved builder handoff"))?
        .unwrap_or_default();
    // Only pinned GitHub batches can exclude an older, detached ordinary
    // build here. The remote launcher still enforces the canonical lease;
    // nothing about the older build's completion or recoverability changes.
    {
        let jobs = app.jobs.lock().unwrap();
        let mut blockers = jobs.iter().filter(|job| {
            blocks(job)
                && (queued_parent.is_some()
                    || isolated.is_some()
                    || job.isolated.is_some()
                    || repository_save
                    || optimization
                    || job.repository_save
                    || job.optimization)
        });
        if let Some(job) = blockers.next() {
            return Err(Error(
                StatusCode::CONFLICT,
                format!(
                    "This repository has {} active or unresolved conflicting run(s). Blocking run: {:?} (run {}, status: {}). Open Active runs and load its output to check remote status before retrying. Unavailable status does not prove completion.",
                    1 + blockers.count(),
                    job.name,
                    job.id,
                    job.status,
                ),
            ));
        }
    }
    if repository_save {
        let status = remote
            .repository_status()
            .await
            .map_err(|error| Error(StatusCode::BAD_GATEWAY, error))?;
        if !status.connected || !status.dirty {
            return Err(Error(
                StatusCode::CONFLICT,
                "Repository save requires a connected Git worktree with unsaved changes".into(),
            ));
        }
    }
    let id = queued_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    let (stop, mut stopped) = watch::channel(RunControl::Running);
    {
        let _files = app.files.lock().unwrap();
        maintenance::admit(
            &app,
            maintenance_id.as_deref(),
            parent_id.as_deref(),
            adaptive,
        )?;
        if maintenance_id.is_some() {
            match recovery::load(&app, &id) {
                Err(Error(StatusCode::NOT_FOUND, _)) => {}
                Err(e) => return Err(e),
                Ok(_) => {
                    return Err(Error(
                        StatusCode::CONFLICT,
                        "Maintenance ID already submitted; reconcile instead of retrying".into(),
                    ));
                }
            }
        }
        let mut jobs = if approval {
            // Recheck under files -> jobs and retain both locks until the new
            // latest run is durable. Save and enqueue cannot invalidate approval.
            let parent = parent_id.as_deref().unwrap();
            let jobs = recovery::restore(&app, parent)?;
            workflow::require_approval(&app, jobs.iter().find(|job| job.id == parent).unwrap())?;
            jobs
        } else {
            app.jobs.lock().unwrap()
        };
        if let Some(job) = jobs.iter().find(|job| job.name == name && blocks(job)) {
            return Err(Error(
                StatusCode::CONFLICT,
                format!(
                    "A run is active or its remote status is unresolved for this file (run {}, status: {}). Open Active runs to load its output or explicitly stop it before retrying.",
                    job.id, job.status
                ),
            ));
        }
        if jobs.iter().filter(|job| job.unresolved()).count() >= MAX_RUNS {
            return Err(Error(
                StatusCode::CONFLICT,
                format!(
                    "The {MAX_RUNS}-run limit was reached. Open Active runs to check output and remote status. Wait for a run to finish or explicitly stop one before retrying."
                ),
            ));
        }
        if approval {
            let parent = parent_id.as_deref().unwrap();
            handoff::claim(
                &app,
                jobs.iter().find(|j| j.id == parent).unwrap(),
                &id,
                adaptive,
            )?;
        }
        if !approval
            && maintenance_id.is_none()
            && queued_parent.is_none()
            && session_id.is_none()
            && handoff_mode == handoff::Mode::Adaptive
            && read(&app.root, &name)?.content != content
        {
            return Err(Error(
                StatusCode::CONFLICT,
                "Saved spec changed before adaptive admission".into(),
            ));
        }
        if jobs.len() >= 32 {
            let index = jobs
                .iter()
                .position(|job| !job.recover && !job.attached)
                .unwrap();
            jobs.remove(index);
        }
        if let Some(parent) = &queued_parent {
            queued_builds::claim(&app, parent, &id)?;
        }
        let mut job = Job {
            id: id.clone(),
            name: name.clone(),
            status: "running".into(),
            output: VecDeque::new(),
            truncated: false,
            stop,
            remote_identity: remote.identity(),
            isolated: isolated.clone(),
            recover: true,
            repository_save,
            optimization,
            stage: stage.clone(),
            snapshot,
            build_result: None,
            approved_handoff,
            memory: (!repository_save && !optimization).then(|| memory::Sweep {
                started_at: Some(memory::now()),
                finished_at: None,
                parent_id: parent_id.clone().or_else(|| queued_parent.clone()),
                session_id: session_id.clone(),
                spec_revision: if session_id.is_some() {
                    continued_revision
                } else {
                    Some(format!("{:x}", Sha256::digest(content.as_bytes())))
                },
                report: None,
            }),
            attached: true,
            dirty: false,
            persistence_error: None,
        };
        // Persist the job before intent; an orphaned intent must never authorize work.
        recovery::persist(&app, &job)?;
        handoff::intent(&app, &job, handoff_mode)?;
        // The durable ID and latest-file pointer must exist before SSH can launch.
        if let Err(error) = recovery::set_latest(&app, &job) {
            job.status = "failed to persist latest run; SSH was not started".into();
            job.recover = false;
            job.attached = false;
            if let Some(memory) = &mut job.memory {
                memory.finished_at = Some(memory::now());
            }
            recovery::persist(&app, &job)?;
            return Err(error);
        }
        jobs.push(job);
    }
    // All operations use the same fixed adapter and durable output/status protocol.
    let mode = if session_id.is_some() {
        "continue"
    } else if repository_save {
        "repository-save"
    } else if optimization {
        "optimize"
    } else {
        "build"
    };
    let mut command = if let Some(binding) = &isolated {
        let source = isolated_source.as_ref().unwrap();
        if let Some(task) = &binding.task {
            source.recursive_command(
                content.len(),
                &id,
                &name,
                session_id.as_deref().unwrap_or(""),
                profile_bytes.len(),
                stage.as_deref().unwrap(),
                handoff_bytes.len(),
                binding.checkout_id(),
                &serde_json::to_string(task).unwrap(),
                original_snapshot.len(),
            )
        } else {
            source.isolated_workflow_command(
                content.len(),
                &id,
                &name,
                session_id.as_deref().unwrap_or(""),
                profile_bytes.len(),
                stage.as_deref().unwrap(),
                handoff_bytes.len(),
                binding.checkout_id(),
                original_snapshot.len(),
            )
        }
    } else if let Some(stage) = &stage {
        remote.workflow_command(
            content.len(),
            &id,
            &name,
            session_id.as_deref().unwrap_or(""),
            profile_bytes.len(),
            stage,
            handoff_bytes.len(),
            original_snapshot.len(),
        )
    } else if !profile_bytes.is_empty() {
        remote.execution_command(
            content.len(),
            &id,
            &name,
            mode,
            session_id.as_deref().unwrap_or(""),
            optimization_spec.len(),
            profile_bytes.len(),
        )
    } else if let Some(session) = &session_id {
        remote.continuation_command(content.len(), &id, &name, session)
    } else if repository_save {
        remote.repository_command(content.len(), &id, &name)
    } else if optimization {
        remote.optimization_command(content.len(), &id, &name, optimization_spec.len())
    } else {
        remote.command(content.len(), &id, &name)
    };
    let child = command
        .current_dir(&app.root)
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn();
    let mut child = match child {
        Ok(child) => child,
        Err(error) => {
            let _files = app.files.lock().unwrap();
            let mut jobs = app.jobs.lock().unwrap();
            let job = jobs.iter_mut().find(|job| job.id == id).unwrap();
            job.status = format!("failed to start SSH ({error})");
            job.recover = false;
            job.attached = false;
            if let Some(memory) = &mut job.memory {
                memory.finished_at = Some(memory::now());
            }
            recovery::persist(&app, job)?;
            // No SSH process started, so the original session is safe to retry.
            if let Some(parent_id) = &parent_id {
                recovery::set_latest(&app, &recovery::load(&app, parent_id)?)?;
                handoff::local_failure(&app, parent_id)?;
            }
            return Err(error.into());
        }
    };
    let mut stdin = child.stdin.take().unwrap();
    let pid = child.id().unwrap();
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let response = Json(serde_json::json!({ "id": id }));
    drop(_recovery_guard);
    tokio::spawn(async move {
        append(
            &app,
            &id,
            if session_id.is_some() {
                b"[started] Submitting feedback within the same stage and session. Builder feedback is not integration approval.\n"
            } else if adaptive {
                b"[started] Adaptive authorization: fresh Integrator for the assessed immutable snapshot. No human approval or persistent tool grant was inferred.\n"
            } else if stage.as_deref() == Some("integrator") {
                b"[started] Explicitly approved integration in a fresh session using the original spec snapshot and approved builder handoff.\n"
            } else if repository_save {
                b"[started] remote repository save over SSH with the saved snapshot as context and the existing repository workflow. Output and logs only.\n"
            } else if project_optimization {
                b"[started] Running dataset_pipe and model_pipeline for the explicit remote project. Stage metrics and artifact paths follow. Stop run cancels.\n"
            } else if optimization {
                b"[started] Uploading the editor spec to remote ~/projects and optimizing the latest detached build using its absolute path. No iteration or time limit; Stop run cancels. Progress and gain reports follow.\n"
            } else if handoff_mode == handoff::Mode::Adaptive {
                b"[started] Auto when safe: Builder assessment, then at most one fresh Integrator if eligible. Questions remain unanswered; Stop or Pause revokes pending dispatch.\n"
            } else {
                b"[started] Builder planning, exploration, and preliminary tests or experiments using the saved snapshot. Integration requires explicit user approval of the final builder report.\n"
            },
        );
        // EOF only detaches. Stop sends a distinct control byte after the entire
        // snapshot/feedback, optimization spec, profile, handoff, and original spec.
        let mut control = stopped.clone();
        let mut upload = tokio::spawn(async move {
            stdin.write_all(content.as_bytes()).await?;
            stdin.write_all(optimization_spec.as_bytes()).await?;
            stdin.write_all(&profile_bytes).await?;
            stdin.write_all(&handoff_bytes).await?;
            stdin.write_all(original_snapshot.as_bytes()).await?;
            drop(profile_bytes);
            let _ = control.changed().await;
            if *control.borrow() == RunControl::Cancel {
                stdin.write_all(b"C").await?;
                stdin.flush().await?;
                // Keep the attachment alive for its final output/status.
                std::future::pending::<()>().await;
            }
            Ok::<_, std::io::Error>(())
        });
        let out = tokio::spawn(drain(app.clone(), id.clone(), stdout));
        let err = tokio::spawn(drain(app.clone(), id.clone(), stderr));
        let mut checkpoint = tokio::time::interval(Duration::from_secs(1));
        let mut status = loop {
            break tokio::select! {
                result = child.wait() => match result {
                    Ok(exit) if exit.success() => "completed".to_owned(),
                    Ok(exit) if exit.code() == Some(124) => "timed out".to_owned(),
                    Ok(exit) if exit.code() == Some(130) => "cancelled".to_owned(),
                    Ok(exit) if exit.code() == Some(255) => "detached (SSH exit status: 255; remote completion unconfirmed)".to_owned(),
                    Ok(exit) => format!("failed ({exit})"),
                    Err(error) => format!("failed ({error})"),
                },
                _ = stopped.changed() => if *stopped.borrow() == RunControl::Cancel { "cancelled" } else { "detached" }.into(),
                _ = &mut upload => "detached (input closed)".into(),
                _ = checkpoint.tick() => {
                    recovery::checkpoint(&app, &id);
                    continue;
                }
            };
        };
        // Give explicit cancellation time to reach the supervisor and confirm it.
        if status == "cancelled" {
            match tokio::time::timeout(Duration::from_secs(3), child.wait()).await {
                Ok(Ok(exit)) if exit.code() == Some(130) => {}
                Ok(Ok(exit)) if exit.success() => status = "completed".into(),
                _ => {
                    status = "detached (cancellation unconfirmed)".into();
                    append(&app, &id, b"\n[warning] Cancellation was not confirmed; remote work may still be running. Load its output and retry Stop run.\n");
                }
            }
        }
        upload.abort();
        if status != "completed" && status != "cancelled" && status != "timed out" {
            append(&app, &id, b"\n[remote] SSH attachment ended; this does not cancel remote work. Use Load nohup output to restore the spec's session log/status before retrying.\n");
        }
        // Reap the local SSH process group as well.
        let _ = killpg(Pid::from_raw(pid as i32), Signal::SIGKILL);
        let _ = child.wait().await;
        for mut task in [out, err] {
            if tokio::time::timeout(Duration::from_secs(2), &mut task)
                .await
                .is_err()
            {
                task.abort();
            }
        }
        append(&app, &id, format!("\n[{status}]\n").as_bytes());
        let _guard = recovery::run_gate(&app, &id).await;
        if let Some(job) = app.jobs.lock().unwrap().iter_mut().find(|job| job.id == id) {
            // A concurrent disk-log read may already have persisted authoritative
            // terminal evidence. Local SSH teardown must not overwrite it.
            if job.recover {
                job.status = if stage.is_some() && status == "completed" {
                    "verifying stage result".into()
                } else {
                    status
                };
            }
            job.attached = false;
            job.dirty = true;
        }
        recovery::checkpoint(&app, &id);
        // An SSH exit alone is not authoritative remote completion evidence.
        // Retry explicit Stop through recovery: attachment teardown may have
        // killed the control reader before it forwarded the cancellation byte.
        let cancel = *stopped.borrow() == RunControl::Cancel;
        if let Err(error) = recovery::refresh_locked(&app, &id, cancel).await {
            eprintln!("Run {id} recovery: {}", error.1);
        }
    });
    Ok(response)
}

async fn active_runs(State(app): State<App>) -> Result<Json<Vec<ActiveRun>>> {
    // Listing must work without source files or SSH, including after a restart.
    // Only an explicit output check can change an unresolved run's remote status.
    recovery::initialize(&app)?;
    let mut runs: Vec<_> = app
        .jobs
        .lock()
        .unwrap()
        .iter()
        .filter(|job| job.recover || job.attached)
        .map(|job| ActiveRun {
            id: job.id.clone(),
            name: job.name.clone(),
            status: job.status.clone(),
            kind: if job.optimization {
                "optimization"
            } else if job.repository_save {
                "repository-save"
            } else {
                "build"
            },
        })
        .collect();
    runs.sort_by(|a, b| a.name.cmp(&b.name).then(a.id.cmp(&b.id)));
    Ok(Json(runs))
}

async fn output(State(app): State<App>, Path(id): Path<String>) -> Result<Json<Output>> {
    recovery::initialize(&app)?;
    drop(recovery::restore(&app, &id)?);
    recovery::refresh(&app, &id, false).await?;
    let _files = app.files.lock().unwrap();
    let jobs = app.jobs.lock().unwrap();
    let job = jobs
        .iter()
        .find(|job| job.id == id)
        .ok_or_else(|| Error(StatusCode::NOT_FOUND, "Run not found".into()))?;
    let approval_blocker = workflow::approval_blocker(&app, job)?;
    Ok(Json(Output {
        id: job.id.clone(),
        name: job.name.clone(),
        status: job.status.clone(),
        output: String::from_utf8_lossy(&job.output.iter().copied().collect::<Vec<_>>())
            .into_owned(),
        truncated: job.truncated,
        recoverable: job.recover || (job.stage.is_some() && job.attached),
        continuable: job.continuable(),
        stage: job.stage.clone(),
        report: workflow::report(job),
        approvable: approval_blocker.is_none(),
        approval_blocker,
        handoff: handoff::view(&app, &job.id)?,
    }))
}

async fn latest_output(
    State(app): State<App>,
    Path(name): Path<String>,
) -> Result<Json<Option<Output>>> {
    validate(&name)?;
    let Some(id) = recovery::latest(&app, &name)? else {
        return Ok(Json(None));
    };
    let Json(output) = output(State(app), Path(id)).await?;
    Ok(Json(Some(output)))
}

async fn output_log(
    State(app): State<App>,
    Path(name): Path<String>,
) -> Result<Json<Option<Output>>> {
    let Some(id) = recovery::latest(&app, &name)? else {
        return Ok(Json(None));
    };
    let _guard = recovery::run_gate(&app, &id).await;
    drop(recovery::restore(&app, &id)?);
    let job = recovery::load(&app, &id)?;
    let remote = run_binding::remote(&app, &job)?;
    let (mut status, bytes, truncated) = match remote.snapshot(&id, false, &name).await {
        Ok(snapshot) => snapshot,
        Err(error) => {
            // A missing or rejected remote log must not hide output we already have.
            let _files = app.files.lock().unwrap();
            let jobs = app.jobs.lock().unwrap();
            let cached = jobs.iter().find(|job| job.id == id).unwrap_or(&job);
            let approval_blocker = workflow::approval_blocker(&app, cached)?;
            return Ok(Json(Some(Output {
                id,
                name,
                status: format!("unavailable ({error})"),
                output: String::from_utf8_lossy(&cached.output.iter().copied().collect::<Vec<_>>())
                    .into_owned(),
                truncated: cached.truncated,
                recoverable: cached.recover || (cached.stage.is_some() && cached.attached),
                continuable: cached.continuable(),
                stage: cached.stage.clone(),
                report: workflow::report(cached),
                approvable: approval_blocker.is_none(),
                approval_blocker,
                handoff: handoff::view(&app, &cached.id)?,
            })));
        }
    };
    let result = workflow::result(&remote, &id, &name, job.stage.as_deref(), &mut status).await;
    let terminal = status != "running" && !status.starts_with("unknown");
    let observed_at = memory::now();
    let session_id = if terminal
        && !job.repository_save
        && !job.optimization
        && job
            .memory
            .as_ref()
            .is_some_and(|memory| job.recover || memory.session_id.is_none())
    {
        remote.session_id(&id, &name).await.ok()
    } else {
        None
    };
    let (status, recoverable, report, approval_blocker) = {
        // Completed entries can be evicted while SSH is in flight. Restore and
        // retain the cache guard through publication, as ordinary output reads do.
        let _files = app.files.lock().unwrap();
        let mut jobs = recovery::restore(&app, &id)?;
        let cached = jobs.iter_mut().find(|job| job.id == id).unwrap();
        if terminal {
            // Keep disk-view bytes separate, but persist confirmed completion so
            // admission does not depend on another successful SSH connection.
            let previous_status = cached.status.clone();
            let previous_recover = cached.recover;
            let previous_memory = cached.memory.clone();
            let previous_result = cached.build_result.clone();
            if cached.recover {
                cached.status = status.clone();
                cached.build_result = result;
            }
            memory::capture(cached, &bytes, truncated);
            if let Some(memory) = &mut cached.memory {
                memory.finished_at.get_or_insert(observed_at);
                if session_id.is_some() {
                    memory.session_id = session_id;
                }
            }
            cached.recover = false;
            if let Err(error) = recovery::persist(&app, cached) {
                cached.status = previous_status;
                cached.recover = previous_recover;
                cached.memory = previous_memory;
                cached.build_result = previous_result;
                cached.persistence_error = Some(error.1.clone());
                cached.dirty = true;
                return Err(error);
            }
            cached.dirty = false;
            cached.persistence_error = None;
        }
        if !cached.recover {
            // The remote run is done; finish local attachment teardown without
            // cancelling remote work. Admission still waits on attached=true.
            if cached.attached && cached.stop.send(RunControl::Detach).is_err() {
                cached.attached = false;
            }
            (
                cached.status.clone(),
                cached.stage.is_some() && cached.attached,
                workflow::report(cached),
                workflow::approval_blocker(&app, cached)?,
            )
        } else {
            (
                status,
                true,
                None,
                workflow::approval_blocker(&app, cached)?,
            )
        }
    };
    // A disk snapshot must not replace the buffer an attached SSH stream is appending to.
    Ok(Json(Some(Output {
        id,
        name,
        recoverable,
        status,
        output: String::from_utf8_lossy(&bytes).into_owned(),
        truncated,
        continuable: job.continuable(),
        stage: job.stage.clone(),
        report,
        approvable: approval_blocker.is_none(),
        approval_blocker,
        handoff: handoff::view(&app, &job.id)?,
    })))
}

async fn cancel(State(app): State<App>, Path(id): Path<String>) -> Result<Json<serde_json::Value>> {
    recovery::initialize(&app)?;
    let queue_error = queued_builds::stop(&app, &id).err().map(|error| error.1);
    if let Some(error) = &queue_error {
        eprintln!("Run {id} queued build revocation: {error}");
    }
    // Queue persistence must never prevent an attempt to stop actual work.
    let result = async {
        {
            let jobs = recovery::restore(&app, &id)?;
            let job = jobs
                .iter()
                .find(|job| job.id == id)
                .ok_or_else(|| Error(StatusCode::NOT_FOUND, "Run not found".into()))?;
            if job.attached && job.stop.send(RunControl::Cancel).is_ok() {
                return Ok(());
            }
        }
        recovery::refresh(&app, &id, true).await
    }
    .await;
    if let Err(mut error) = result {
        if let Some(queue_error) = queue_error {
            error.1 = format!(
                "{}; queued build revocation also failed: {queue_error}",
                error.1
            );
        }
        return Err(error);
    }
    let mut response = serde_json::json!({"ok": true});
    if let Some(error) = queue_error {
        response["queue_error"] = error.into();
    }
    Ok(Json(response))
}

fn retained_remote(app: &App, name: &str) -> Result<Remote> {
    read(&app.root, name)?;
    let remote = app.remote.as_ref().ok_or_else(|| {
        Error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Remote execution is disabled".into(),
        )
    })?;
    if let Some(id) = recovery::latest(app, name)? {
        return run_binding::remote(app, &recovery::load(app, &id)?);
    }
    Ok(remote.clone())
}

fn retained_run_remote(app: &App, name: &str, id: &str) -> Result<Remote> {
    read(&app.root, name)?;
    if app.remote.is_none() {
        return Err(Error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Remote execution is disabled".into(),
        ));
    }
    match recovery::load(app, id) {
        Ok(job) if job.name == name => run_binding::remote(app, &job),
        Ok(_) => Err(invalid("Retained run filename mismatch")),
        Err(Error(StatusCode::NOT_FOUND, _)) => retained_remote(app, name),
        Err(e) => Err(e),
    }
}

async fn retained_runs(
    State(app): State<App>,
    Path(name): Path<String>,
) -> Result<Json<remote::RetainedRuns>> {
    let remote = retained_remote(&app, &name)?;
    remote
        .retained(&name, None, false)
        .await
        .map(Json)
        .map_err(|error| Error(StatusCode::BAD_GATEWAY, error))
}

async fn retained_log(
    State(app): State<App>,
    Path((name, id)): Path<(String, String)>,
) -> Result<Json<Output>> {
    if !Uuid::parse_str(&id).is_ok_and(|uuid| uuid.to_string() == id) {
        return Err(invalid("Invalid run ID"));
    }
    let remote = retained_run_remote(&app, &name, &id)?;
    remote
        .retained(&name, Some(&id), false)
        .await
        .map(Json)
        .map_err(|error| Error(StatusCode::BAD_GATEWAY, error))
}

fn router(app: App) -> Router {
    Router::new()
        .route("/api/isolated-runs", post(start_isolated))
        .route(
            "/api/maintenance/sessions",
            get(maintenance::get).put(maintenance::update),
        )
        .route("/api/maintenance/tick", post(maintenance::tick))
        .route("/api/maintenance/recursive/draft", post(recursive::draft))
        .route(
            "/api/maintenance/recursive/approve",
            post(recursive::approve),
        )
        .route(
            "/api/maintenance/recursive/feedback",
            post(recursive::feedback),
        )
        .route("/api/maintenance/recursive/cancel", post(recursive::stop))
        .route(
            "/api/maintenance/recursive/{batch}/cycles/{cycle}",
            get(maintenance::retained_cycle),
        )
        .route(
            "/api/maintenance/proposal",
            post(publication::propose).layer(DefaultBodyLimit::max(16 * 1024)),
        )
        .route(
            "/api/maintenance/review",
            post(publication::review).layer(DefaultBodyLimit::max(4096)),
        )
        .route("/api/maintenance/reconcile", post(publication::reconcile))
        .route(
            "/api/maintenance/recover-reservation",
            post(maintenance::recover_reservation),
        )
        .route("/api/computeruse", get(computeruse::status))
        .route("/api/computeruse/file", get(computeruse::file))
        .route("/api/computeruse/push", post(computeruse::push))
        .route("/api/computeruse/pull", post(computeruse::pull))
        .route("/api/computeruse/run", post(computeruse::run))
        .route(
            "/api/computeruse/runs/{id}/cancel",
            post(computeruse::cancel),
        )
        .route(
            "/api/config",
            get(|State(app): State<App>| async move {
                let completion = app.ai_completion().is_some();
                let chat = if app.settings.completion().is_some() {
                    true
                } else if let Some(remote) = &app.remote {
                    app.remote_chat.available(remote).await
                } else {
                    completion
                };
                Json(serde_json::json!({
                    "execution": app.remote.is_some(),
                    "computeruse": app.computeruse.config.is_some(),
                    "completion": completion,
                    "chat": chat,
                    "realtime": app.realtime.is_some(),
                    "azureRealtime": app.azure_realtime.is_some(),
                }))
            }),
        )
        .route(
            "/api/settings",
            get(settings::get)
                .put(settings::put)
                .delete(settings::delete)
                .layer(DefaultBodyLimit::max(settings::MAX_BODY)),
        )
        .route(
            "/api/settings/research",
            get(research_settings::get)
                .put(research_settings::put)
                .delete(research_settings::delete)
                .layer(DefaultBodyLimit::max(research_settings::MAX_BODY)),
        )
        .route("/api/files", get(list))
        .route(
            "/api/settings/storage",
            get(storage::get)
                .put(storage::put)
                .delete(storage::delete)
                .layer(DefaultBodyLimit::max(storage::MAX_BODY)),
        )
        .route(
            "/api/settings/storage/upload",
            post(storage::upload).layer(DefaultBodyLimit::max(storage::MAX_BODY)),
        )
        .route("/api/analytics", post(analytics::report))
        .route(
            "/api/research",
            get(research::status)
                .post(research::research)
                .layer(DefaultBodyLimit::max(research::MAX_BODY)),
        )
        .route(
            "/api/feature-review",
            get(feature_review::status)
                .post(feature_review::review)
                .layer(DefaultBodyLimit::max(feature_review::MAX_BODY)),
        )
        .route(
            "/api/memory/graphql",
            post(memory::graphql).layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .route(
            "/api/realtime",
            post(realtime::call).layer(DefaultBodyLimit::max(realtime::MAX_BODY)),
        )
        .route(
            "/api/realtime/azure",
            post(azure_realtime::call).layer(DefaultBodyLimit::max(realtime::MAX_BODY)),
        )
        .route(
            "/api/chat",
            post(chat::chat).layer(DefaultBodyLimit::max(chat::MAX_BODY)),
        )
        .route(
            "/api/completions",
            post(completion::complete)
                .layer(DefaultBodyLimit::max(completion::MAX_PREFIX * 6 + 1024)),
        )
        .route("/api/files/{name}", get(load).put(write))
        .route("/api/files/{name}/run", get(latest_output))
        .route("/api/files/{name}/run/log", get(output_log))
        .route("/api/files/{name}/retained-runs", get(retained_runs))
        .route(
            "/api/files/{name}/retained-runs/{id}/log",
            get(retained_log),
        )
        .route("/api/runs", get(active_runs).post(start))
        .route("/api/queued-builds", get(queued_builds::list))
        .route(
            "/api/runs/{id}/queued-build",
            post(queued_builds::enqueue).delete(queued_builds::delete),
        )
        .route("/api/optimize", get(latest_optimization).post(optimize))
        .route("/api/repository", get(repository))
        .route("/api/repository/save", post(repository_save))
        .route("/api/runs/{id}", get(output))
        .route("/api/runs/{id}/cancel", post(cancel))
        .route("/api/runs/{id}/continue", post(continue_recommended))
        .route("/api/runs/{id}/approve", post(approve))
        .route("/api/runs/{id}/handoff/pause", post(handoff::pause))
        .layer(DefaultBodyLimit::max(MAX_FILE * 6 + 1024))
        .route_layer(middleware::from_fn_with_state(app.clone(), authenticate))
        .with_state(app)
}

async fn detach_and_wait(app: &App) {
    tokio::join!(computeruse::shutdown(app), async {
        let groups = [&app.jobs];
        for jobs in groups {
            for job in jobs.lock().unwrap().iter() {
                // Server shutdown is not a user request to cancel remote work.
                let _ = job.stop.send_if_modified(|control| {
                    if *control == RunControl::Cancel {
                        false
                    } else {
                        *control = RunControl::Detach;
                        true
                    }
                });
            }
        }
        for _ in 0..100 {
            if groups
                .iter()
                .all(|jobs| !jobs.lock().unwrap().iter().any(|job| job.attached))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    });
}

#[tokio::main]
async fn main() -> std::result::Result<(), Box<dyn std::error::Error>> {
    let root =
        PathBuf::from(std::env::var("SPEC_WORKSPACE").unwrap_or_else(|_| "../workspace".into()));
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&root)?;
    let root = root.canonicalize()?;
    // Do not silently change permissions on an existing directory chosen by the user.
    if fs::metadata(&root)?.permissions().mode() & 0o022 != 0 {
        return Err("Workspace must not be writable by group/others".into());
    }
    let lock = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK)
        .open(root.join(".spec.lock"))?;
    if !lock.metadata()?.is_file() {
        return Err("Workspace lock must be a regular file".into());
    }
    let _lock = nix::fcntl::Flock::lock(lock, nix::fcntl::FlockArg::LockExclusiveNonblock)
        .map_err(|(_, error)| format!("Workspace is already served: {error}"))?;
    let remote = Remote::from_env()?;
    let computeruse = Arc::new(computeruse::Bridge::new(computeruse::Config::from_env(
        remote.as_ref(),
    )?));
    let completion = opencode_settings::from_env().await;
    let ui = std::env::var("SPEC_UI_DIR").unwrap_or_else(|_| "../frontend/dist".into());
    let settings = Arc::new(settings::Store::from_env(
        &root,
        FsPath::new(&ui),
        completion.as_ref().ok().and_then(Option::as_ref),
    )?);
    // A saved profile overrides invalid text environment settings, but without one
    // startup must still fail rather than silently disabling a configured provider.
    let completion = match completion {
        Ok(completion) => completion,
        Err(_) if settings.profile().is_some() => None,
        Err(error) => return Err(error.into()),
    };
    let realtime = Realtime::from_env()?;
    let storage = Arc::new(
        storage::Store::open(settings.storage_file())
            .map_err(|_| "Could not open private storage settings")?,
    );
    let azure_realtime = AzureRealtime::from_env().unwrap_or_else(|error| {
        eprintln!("Azure Realtime voice disabled: {error}. Text chat configuration is unchanged.");
        None
    });
    let app = App {
        root,
        token: format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple()),
        remote,
        remote_chat: Arc::default(),
        computeruse,
        completion,
        research: Arc::new(research_settings::Store::open(
            settings.research_file(),
            research::Research::from_env().unwrap_or_else(|error| {
                eprintln!("Deep research environment key disabled: {error}");
                None
            }),
        )),
        settings,
        storage,
        realtime,
        azure_realtime,
        files: Arc::new(Mutex::new(())),
        jobs: Arc::new(Mutex::new(Vec::new())),
        recovered: Arc::new(Mutex::new(false)),
        recovery_runs: Arc::default(),
        recovery_gate: Arc::new(tokio::sync::Mutex::new(())),
    };
    let port: u16 = std::env::var("SPEC_PORT")
        .unwrap_or_else(|_| "4780".into())
        .parse()?;
    let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await?;
    println!(
        "Spec: http://127.0.0.1:{}/#token={}",
        listener.local_addr()?.port(),
        app.token
    );
    println!("Workspace: {}", app.root.display());
    if app.remote.is_some() && app.settings.profile().is_none() {
        println!(
            "Session chat: remote build host (Azure Astra); configuration checked when opening the workspace. Local ghost text: {}.",
            if app.ai_completion().is_some() {
                "enabled"
            } else {
                "disabled"
            }
        );
    } else if app.ai_completion().is_some() {
        println!("AI chat and ghost text: enabled");
    } else {
        println!(
            "AI chat and ghost text: disabled. No usable text provider was configured or discovered in local OpenCode. Choose a provider in Settings or configure the server environment and restart; see .env.example."
        );
    }
    if app.azure_realtime.is_some() {
        println!("Azure Realtime voice: enabled");
    } else {
        println!(
            "Azure Realtime voice: disabled. Set AZURE_OPENAI_REALTIME_ENDPOINT, AZURE_OPENAI_REALTIME_API_KEY, and AZURE_OPENAI_REALTIME_DEPLOYMENT in the local server environment, .env, or SPEC_AZURE_REALTIME_ENV_FILE. Then restart the server and reload."
        );
    }
    if app.remote.is_some() {
        eprintln!(
            "WARNING: SSH spec build requests automatic tool approval (SPEC_BUILD_AUTO=1) with remote user privileges. Only run trusted specs."
        );
    }
    let queue_worker = queued_builds::spawn(app.clone());
    let recursive_worker = recursive::spawn(app.clone());
    let server = router(app.clone())
        .fallback(move |request: Request| {
            let ui = ui.clone();
            async move {
                // Unknown APIs are not static files (nor method-not-allowed UI requests).
                if request.uri().path().starts_with("/api/") {
                    return StatusCode::NOT_FOUND.into_response();
                }
                match ServeDir::new(ui).try_call(request).await {
                    Ok(response) => response.into_response(),
                    Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
                }
            }
        })
        .layer(middleware::from_fn(
            |request: Request, next: Next| async move {
                let mut response = next.run(request).await;
                for (key, value) in [
                    ("x-content-type-options", "nosniff"),
                    ("referrer-policy", "no-referrer"),
                    ("content-security-policy", CSP),
                ] {
                    response
                        .headers_mut()
                        .insert(header::HeaderName::from_static(key), value.parse().unwrap());
                }
                response
            },
        ));
    axum::serve(listener, server)
        .with_graceful_shutdown(async move {
            let mut term =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).unwrap();
            tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = term.recv() => {} }
            queue_worker.abort();
            recursive_worker.abort();
            let _ = queue_worker.await;
            detach_and_wait(&app).await;
        })
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod memory_tests;

#[cfg(test)]
mod remote_tests;
