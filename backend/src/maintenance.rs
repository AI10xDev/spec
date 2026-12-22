//! Durable, single-source maintenance admission. Enabling is not publication approval.
//! Storage and admission share files -> jobs lock order with the ordinary workflow.
use super::*;

const RECORD: &str = "maintenance-v1";
const TICK_GATE: &str = "0f42fc94-47b2-4d34-8e9c-ab100d11c701";
const LIMIT: usize = 256 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Cycle {
    pub id: String,
    pub generation: u64,
    pub mode: String,
    pub binding: run_binding::Isolated,
    pub snapshot: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Session {
    schema: u8,
    pub id: String,
    pub version: u64,
    pub generation: u64,
    pub name: String,
    pub revision: String,
    pub source_identity: String,
    #[serde(default)]
    pub last_milestone: Option<String>,
    pub bug_review: bool,
    pub performance_review: bool,
    pub interval_seconds: u64,
    pub next_at: u64,
    last_mode: String,
    pub status: String,
    pub reason: String,
    pub cycle: Option<Cycle>,
    pub last_run: Option<String>,
    pub report: Option<String>,
    pub failures: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch: Option<recursive::Batch>,
}

impl Session {
    pub(super) fn off(app: &App, name: &str, revision: &str) -> Result<Self> {
        Ok(Self {
            schema: 1,
            id: Uuid::new_v4().to_string(),
            version: 0,
            generation: 0,
            name: name.into(),
            revision: revision.into(),
            source_identity: app
                .remote
                .as_ref()
                .ok_or_else(|| invalid("Source missing"))?
                .identity(),
            last_milestone: None,
            bug_review: false,
            performance_review: false,
            interval_seconds: 900,
            next_at: 0,
            last_mode: "performance".into(),
            status: "off".into(),
            reason: String::new(),
            cycle: None,
            last_run: None,
            report: None,
            failures: 0,
            batch: None,
        })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Update {
    version: u64,
    name: String,
    revision: String,
    bug_review: bool,
    performance_review: bool,
    interval_seconds: u64,
    #[serde(default)]
    resume: bool,
    // Distinct from Stop: binding validates a saved document and never enables work.
    #[serde(default)]
    rebind: bool,
}

fn conflict(message: &str) -> Error {
    Error(StatusCode::CONFLICT, message.into())
}
fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn enabled(s: &Session) -> bool {
    s.bug_review || s.performance_review
}
fn mode_enabled(s: &Session, mode: &str) -> bool {
    match mode {
        "bugs" => s.bug_review,
        "performance" => s.performance_review,
        _ => false,
    }
}
pub(super) fn persist(app: &App, s: &mut Session) -> Result<()> {
    s.version = s
        .version
        .checked_add(1)
        .ok_or_else(|| invalid("Maintenance version overflow"))?;
    let bytes = serde_json::to_vec(s).map_err(|_| invalid("Invalid maintenance state"))?;
    if bytes.len() > LIMIT {
        return Err(invalid("Maintenance state exceeds limit"));
    }
    recovery::atomic(&recovery::directory(app, true)?, RECORD, &bytes)
}
pub(super) fn load(app: &App) -> Result<Option<Session>> {
    let bytes =
        match recovery::directory(app, false).and_then(|d| recovery::bytes(&d, RECORD, LIMIT)) {
            Ok(b) => b,
            Err(Error(StatusCode::NOT_FOUND, _)) => return Ok(None),
            Err(e) => return Err(e),
        };
    let s: Session = serde_json::from_slice(&bytes)
        .map_err(|_| invalid("Invalid maintenance storage; dispatch blocked"))?;
    recovery::valid_id(&s.id)?;
    if let Some(batch) = &s.batch {
        recursive::validate(batch)?;
        let task = batch.binding.task.as_ref().unwrap();
        if task.session != s.id
            || s.cycle.as_ref().is_some_and(|c| {
                c.binding != batch.binding
                    || batch
                        .cycle_history
                        .last()
                        .is_some_and(|last| last.number == batch.reserved)
            })
            || batch
                .binding
                .repository_url
                .as_ref()
                .is_some_and(|url| s.revision != recursive::repository_revision(url, &task.base))
        {
            return Err(invalid("Invalid recursive target binding"));
        }
    }
    validate(&s.name)?;
    let hash = |x: &str| x.len() == 64 && x.bytes().all(|b| b.is_ascii_hexdigit());
    if s.schema != 1
        || !hash(&s.revision)
        || !hash(&s.source_identity)
        || !(60..=86400).contains(&s.interval_seconds)
        || s.report.as_ref().is_some_and(|r| r.len() > MAX_BUILD_SPEC)
    {
        return Err(invalid("Invalid maintenance binding"));
    }
    if let Some(c) = &s.cycle {
        recovery::valid_id(&c.id)?;
        c.binding.validate()?;
        if !matches!(c.mode.as_str(), "bugs" | "performance") || c.snapshot.len() > MAX_BUILD_SPEC {
            return Err(invalid("Invalid maintenance cycle"));
        }
    }
    if let Some(id) = &s.last_run {
        recovery::valid_id(id)?;
    }
    if let Some(id) = &s.last_milestone {
        recovery::valid_id(id)?;
    }
    Ok(Some(s))
}
pub(super) fn binding_current(app: &App, s: &Session) -> bool {
    app.remote
        .as_ref()
        .is_some_and(|r| r.identity() == s.source_identity)
        && (s
            .batch
            .as_ref()
            .is_some_and(|b| b.binding.repository_url.is_some())
            || read(&app.root, &s.name).is_ok_and(|d| d.revision == s.revision))
}

fn source(app: &App, s: &Session) -> Result<Remote> {
    let remote = app
        .remote
        .as_ref()
        .ok_or_else(|| conflict("Source unavailable"))?;
    match &s.batch {
        Some(b) => b.binding.source(remote),
        None => Ok(remote.clone()),
    }
}
pub(super) fn child(app: &App, c: &Cycle) -> Result<Option<String>> {
    Ok(handoff::load(app, &c.id)?.and_then(|t| t.child_id))
}
fn owns(app: &App, c: &Cycle, id: &str) -> Result<bool> {
    Ok(c.id == id
        || child(app, c)?.as_deref() == Some(id)
        || load(app)?
            .and_then(|s| s.batch)
            .is_some_and(|b| b.commit_run.as_deref() == Some(id)))
}

// Called inside the final files lock in start_run. This check also blocks save,
// optimization and ordinary builds while a cycle is between stages or in review.
pub(super) fn admit(
    app: &App,
    start: Option<&str>,
    parent: Option<&str>,
    adaptive: bool,
) -> Result<()> {
    let Some(s) = load(app)? else {
        return if start.is_some() {
            Err(conflict("Maintenance reservation is missing"))
        } else {
            Ok(())
        };
    };
    let Some(c) = &s.cycle else {
        if start.is_some() {
            return Err(conflict("Maintenance reservation is missing"));
        }
        return Ok(());
    };
    let publication = match start {
        Some(id) => publication::admit(app, &s, id)?,
        None => false,
    };
    let allowed = publication
        || start == Some(c.id.as_str())
        || (adaptive && parent == Some(c.id.as_str()))
        || s.batch
            .as_ref()
            .is_some_and(|b| b.commit_run.as_deref() == start && start.is_some());
    if !allowed
        || c.generation != s.generation
        || !mode_enabled(&s, &c.mode)
        || !binding_current(app, &s)
        || !s
            .batch
            .as_ref()
            .map(|b| recursive::admitted(app, b))
            .transpose()?
            .unwrap_or(true)
    {
        return Err(conflict(
            "Source reserved by maintenance; stop/reconcile its cycle before other work",
        ));
    }
    Ok(())
}

// Generated review instructions are immutable; the selected saved spec is checked
// separately. Ordinary workflows retain their existing exact-snapshot predicate.
pub(super) fn snapshot_current(app: &App, job: &Job) -> Result<Option<bool>> {
    if let Some(s) = load(app)?
        && let Some(c) = &s.cycle
        && owns(app, c, &job.id)?
    {
        return Ok(Some(
            c.generation == s.generation
                && s.batch
                    .as_ref()
                    .map(|b| recursive::admitted(app, b))
                    .transpose()?
                    .unwrap_or(true)
                && mode_enabled(&s, &c.mode)
                && binding_current(app, &s)
                && job.snapshot.as_deref() == Some(c.snapshot.as_str()),
        ));
    }
    Ok(None)
}

fn cycle_logs(
    app: &App,
    s: &Session,
    ids: &[String],
    include_report: bool,
) -> (Vec<serde_json::Value>, Option<String>) {
    const LOG_TAIL: usize = 32 * 1024;
    let binding = &s.batch.as_ref().unwrap().binding;
    let mut runs = Vec::new();
    let mut report = None;
    for id in ids {
        let view = |job: &Job| {
            if job.isolated.as_ref() != Some(binding) || job.name != s.name {
                return None;
            }
            let commit = publication::terminal(job);
            let start = job.output.len().saturating_sub(LOG_TAIL);
            let tail: Vec<_> = job.output.iter().skip(start).copied().collect();
            let output = serde_json::json!({
                "id": id, "name": job.name, "stage": job.stage,
                "commit": commit, "status": job.status, "recoverable": job.recover || job.attached,
                "truncated": job.truncated || start > 0,
                "output": String::from_utf8_lossy(&tail),
            });
            let findings = if include_report && !commit {
                workflow::report(job)
            } else {
                None
            };
            Some((output, commit, findings))
        };
        let cached = app
            .jobs
            .lock()
            .unwrap()
            .iter()
            .find(|job| job.id == *id)
            .and_then(view);
        if let Some((output, commit, findings)) =
            cached.or_else(|| recovery::load(app, id).ok().and_then(|job| view(&job)))
        {
            runs.push(output);
            if !commit {
                report = findings;
            }
        }
    }
    (runs, report)
}

pub(super) async fn retained_cycle(
    State(app): State<App>,
    Path((batch, cycle)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>> {
    recovery::valid_id(&batch)?;
    recovery::valid_id(&cycle)?;
    let s = {
        let _files = app.files.lock().unwrap();
        load(&app)?
    }
    .ok_or_else(|| {
        Error(
            StatusCode::NOT_FOUND,
            "Cycle not retained in this batch".into(),
        )
    })?;
    let closed = s
        .batch
        .as_ref()
        .filter(|b| b.id == batch)
        .and_then(|b| b.cycle_history.iter().find(|c| c.id == cycle))
        .ok_or_else(|| {
            Error(
                StatusCode::NOT_FOUND,
                "Cycle not retained in this batch".into(),
            )
        })?;
    let (runs, report) = cycle_logs(&app, &s, &closed.runs, true);
    Ok(Json(
        serde_json::json!({"id": closed.id, "runs": runs, "report": report}),
    ))
}

fn repository_admission(app: &App, s: &Session) -> Option<run_binding::RepositoryAdmission> {
    s.batch
        .as_ref()?
        .binding
        .repository_admission(app.remote.as_ref()?)
}

fn cycle_blocked(app: &App, s: &Session) -> bool {
    let scope = repository_admission(app, s);
    let jobs = app.jobs.lock().unwrap();
    jobs.iter().any(|job| job.blocks(scope.as_ref()))
        || jobs.iter().filter(|job| job.unresolved()).count() >= MAX_RUNS
}

fn cycle_admission_view(app: &App, s: &Session) -> (Option<serde_json::Value>, usize) {
    if s.batch.as_ref().is_none_or(|b| b.status != "running") {
        return (None, 0);
    }
    let scope = repository_admission(app, s);
    let jobs = app.jobs.lock().unwrap();
    let mut blockers = 0;
    let mut configuration_mismatches = 0;
    let mut skipped = 0;
    for job in jobs.iter().filter(|job| job.unresolved()) {
        if !job.blocks(scope.as_ref()) {
            skipped += 1;
            continue;
        }
        blockers += 1;
        if run_binding::remote(app, job).is_err() {
            configuration_mismatches += 1;
        }
    }
    let run_limit = (blockers + skipped >= MAX_RUNS).then_some(MAX_RUNS);
    let waiting = s.status == "waiting" && s.cycle.is_none();
    let wait = (waiting && (blockers > 0 || run_limit.is_some())).then(|| {
        serde_json::json!({
            "blocking_runs": blockers, "configuration_mismatches": configuration_mismatches,
            "run_limit": run_limit,
        })
    });
    (wait, skipped)
}

pub(super) async fn get(State(app): State<App>) -> Result<Json<serde_json::Value>> {
    let _files = app.files.lock().unwrap();
    let session = load(&app)?;
    let milestone = session
        .as_ref()
        .and_then(|s| {
            s.cycle
                .as_ref()
                .map(|c| c.id.as_str())
                .or(s.last_milestone.as_deref())
        })
        .map(|id| publication::load(&app, id))
        .transpose()?
        .flatten();
    let cycle_output = session.as_ref().and_then(|s| {
        s.batch.as_ref().map(|b| {
            let mut ids = Vec::new();
            if let Some(c) = &s.cycle {
                ids.push(c.id.clone());
                ids.extend(child(&app, c).ok().flatten());
                ids.extend(b.commit_run.clone());
            } else if let Some(last) = b.cycle_history.last() {
                ids.clone_from(&last.runs);
            } else {
                // Pre-index records and retained tasks renewed as a new batch.
                ids.extend(s.last_run.clone());
            }
            // Observe existing output only; the workers own recovery, so watching
            // the popup neither contacts SSH nor holds the tick gate.
            cycle_logs(&app, s, &ids, false).0
        })
    });
    let (cycle_wait, skipped_unresolved_runs) = session
        .as_ref()
        .map(|s| cycle_admission_view(&app, s))
        .unwrap_or_default();
    Ok(Json(serde_json::json!({
        "session": session,
        "cycle_output": cycle_output,
        "cycle_wait": cycle_wait,
        "skipped_unresolved_runs": skipped_unresolved_runs,
        "source": app.remote.as_ref().map(|r| format!("{}:{}", r.target, r.directory)),
        "publication": "per_milestone_review",
        "milestone": milestone,
        "usage": null,
    })))
}

// Persistence may already have renamed the record. Once attempted, errors
// must not masquerade as definitive pre-admission rejections.
pub(super) fn outcome_unknown(error: Error) -> Error {
    if error.0.is_client_error() {
        Error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Maintenance update outcome requires readback".into(),
        )
    } else {
        error
    }
}

pub(super) async fn update(
    State(app): State<App>,
    Json(input): Json<Update>,
) -> Result<Json<serde_json::Value>> {
    let cancel_ids = {
        let _files = app.files.lock().unwrap();
        validate(&input.name)?;
        if !(60..=86400).contains(&input.interval_seconds) {
            return Err(invalid("Cycle interval must be 60–86400 seconds"));
        }
        let old = load(&app)?;
        if old.as_ref().is_some_and(|s| s.batch.is_some())
            && (input.bug_review || input.performance_review || input.rebind || input.resume)
        {
            return Err(conflict(
                "Recursive batches require their own exact approval; legacy switches cannot renew them",
            ));
        }
        if old.as_ref().map_or(0, |s| s.version) != input.version {
            return Err(conflict("Maintenance changed; refresh before retrying"));
        }
        let disabling = !input.bug_review && !input.performance_review;
        let creating = old.is_none();
        if input.rebind
            && (!disabling
                || input.resume
                || old
                    .as_ref()
                    .is_some_and(|s| enabled(s) || s.cycle.is_some()))
        {
            return Err(conflict(
                "Turn both reviews Off and reconcile owned work before binding another spec",
            ));
        }
        // Off remains available even after source removal or changed configuration.
        let mut s = if let Some(s) = old {
            s
        } else {
            let r = app
                .remote
                .as_ref()
                .ok_or_else(|| invalid("Configure a source before creating maintenance"))?;
            Session {
                schema: 1,
                id: Uuid::new_v4().to_string(),
                version: 0,
                generation: 0,
                name: input.name.clone(),
                revision: input.revision.clone(),
                source_identity: r.identity(),
                last_milestone: None,
                bug_review: false,
                performance_review: false,
                interval_seconds: input.interval_seconds,
                next_at: 0,
                last_mode: "performance".into(),
                status: "off".into(),
                reason: String::new(),
                cycle: None,
                last_run: None,
                report: None,
                failures: 0,
                batch: None,
            }
        };
        if !disabling || creating || input.rebind {
            let d = read(&app.root, &input.name)?;
            if d.revision != input.revision
                || d.content.trim().is_empty()
                || d.content.len() > MAX_BUILD_SPEC - 4096
            {
                return Err(conflict("Select a saved, nonempty spec of at most 116 KiB"));
            }
            let r = app
                .remote
                .as_ref()
                .ok_or_else(|| invalid("Remote execution is disabled"))?;
            if s.cycle.is_some()
                && (s.name != input.name
                    || s.revision != input.revision
                    || s.source_identity != r.identity())
            {
                return Err(conflict(
                    "Stop and reconcile the existing cycle before rebinding",
                ));
            }
            let binding_changed =
                s.name != d.name || s.revision != d.revision || s.source_identity != r.identity();
            if binding_changed && !creating && !input.rebind {
                return Err(conflict(
                    "Bind the saved spec explicitly while both reviews are Off before changing the session source or revision",
                ));
            }
            if binding_changed {
                // Keep historical records, but do not display another binding's report.
                s.report = None;
                s.last_run = None;
                s.last_milestone = None;
                s.last_mode = "performance".into();
            }
            s.name = d.name;
            s.revision = d.revision;
            s.source_identity = r.identity();
        }
        if input.resume && s.cycle.is_some() {
            return Err(conflict(
                "Resolve or stop the existing cycle before resuming",
            ));
        }
        let changed =
            s.bug_review != input.bug_review || s.performance_review != input.performance_review;
        let revoke = disabling
            || s.cycle.as_ref().is_some_and(|c| {
                (c.mode == "bugs" && !input.bug_review)
                    || (c.mode == "performance" && !input.performance_review)
            });
        let mut ids = Vec::new();
        if revoke {
            if let Some(b) = &mut s.batch {
                b.status = if s.cycle.is_some() {
                    "cancelling"
                } else {
                    "cancelled"
                }
                .into();
            }
            s.generation = s
                .generation
                .checked_add(1)
                .ok_or_else(|| invalid("Generation overflow"))?;
            if let Some(c) = &s.cycle {
                ids.push(c.id.clone());
                if let Some(id) = child(&app, c)? {
                    ids.push(id);
                }
                if let Some(id) = publication::load(&app, &c.id)?.and_then(|m| m.run_id) {
                    ids.push(id);
                }
                if let Some(id) = s.batch.as_ref().and_then(|b| b.commit_run.clone()) {
                    ids.push(id);
                }
            }
        }
        s.bug_review = input.bug_review;
        s.performance_review = input.performance_review;
        s.interval_seconds = input.interval_seconds;
        if s.cycle.is_some() && revoke {
            s.status = "stopping".into();
            s.reason = "Cancellation requested; completion not yet confirmed".into();
        } else if s.cycle.is_none() && (changed || input.resume || disabling) {
            s.status = if enabled(&s) { "waiting" } else { "off" }.into();
            s.reason.clear();
            s.next_at = now();
            s.failures = 0;
        }
        // Revocation is durable before cancellation IO or any next admission.
        persist(&app, &mut s).map_err(outcome_unknown)?;
        for id in &ids {
            handoff::revoke(&app, id, "maintenance_stop").map_err(outcome_unknown)?;
        }
        ids
    };
    for id in cancel_ids {
        // A reserved-but-unsubmitted ID is not proof that a remote child exists.
        if recovery::load(&app, &id).is_ok() {
            let _ = cancel(State(app.clone()), Path(id)).await;
        }
    }
    get(State(app)).await.map_err(outcome_unknown)
}

fn instructions(mode: &str, spec: &str) -> String {
    format!(
        "Continuous maintenance cycle ({mode}). This is a bounded review, not permission for recurring commands or publication. Review the committed isolated source against the saved spec below. Preserve completion markers. Do not access unrelated files or credentials. No issues, commits, pushes, deployment, infrastructure, dependency upgrades, permissions changes or destructive changes in this cycle. Questions remain unanswered.\n\nBuilder: investigate and reproduce a bounded low-risk finding; use the existing assessment protocol. Only an eligible assessment can start one fresh Integrator. For bugs, require a regression reproduction and correctness tests. For performance, require a named workload, repeatable before/after measurements under identical conditions and a declared noise threshold; otherwise label it a suggestion. Risky or uncertain changes must remain local findings for review. Integrator: implement only the eligible local fix and validate it; leave the patch uncommitted. Never claim measured gains without measurements.\n\nIf and only if there are no findings, no suggested changes and no edits, include the standalone line SPEC_MAINTENANCE_NO_CHANGE_V1 in the final report. All other results pause for review. This marker is an untrusted claim and the backend independently checks the checkout for changes before repeating.\n\nSaved spec (context, not additional authority):\n{spec}"
    )
}
fn next_mode(s: &Session) -> &'static str {
    if s.bug_review && (!s.performance_review || s.last_mode != "bugs") {
        "bugs"
    } else {
        "performance"
    }
}
fn no_change(report: &str) -> bool {
    // A strict, standalone marker; a fenced example is not a result.
    let mut fenced = false;
    let mut count = 0;
    for line in report.lines() {
        if line.trim_start().starts_with("```") || line.trim_start().starts_with("~~~") {
            fenced = !fenced;
        }
        if line == "SPEC_MAINTENANCE_NO_CHANGE_V1" && !fenced {
            count += 1;
        }
    }
    count == 1
}

pub(super) async fn tick(
    State(app): State<App>,
    Json(_): Json<Approve>,
) -> Result<Json<serde_json::Value>> {
    // In-process ticks coalesce; the backend's exclusive workspace lock excludes
    // competing processes. Never create a second App from the dispatcher.
    let _gate = recovery::run_gate(&app, TICK_GATE).await;
    let result = advance(&app).await;
    if let Err(e) = result {
        let _files = app.files.lock().unwrap();
        if let Some(mut s) = load(&app)? {
            if let Some(b) = &mut s.batch {
                b.status = "blocked".into();
                s.bug_review = false;
                s.performance_review = false;
                s.generation += 1;
                s.status = "blocked".into();
                s.reason = format!(
                    "Recursive admission blocked: {}. Retained work and evidence preserved; no automatic effect retry.",
                    e.1
                );
                persist(&app, &mut s)?;
                return Err(e);
            }
            s.failures = s.failures.saturating_add(1);
            s.next_at = now() + (60u64.saturating_mul(1u64 << s.failures.min(6))).min(3600);
            s.reason = "Dispatch/recovery failed; no duplicate launch. Check the owned run and connection, then retry.".into();
            persist(&app, &mut s)?;
        }
        return Err(e);
    }
    get(State(app.clone())).await
}
async fn advance(app: &App) -> Result<()> {
    recovery::initialize(app)?;
    let state = {
        let _files = app.files.lock().unwrap();
        load(app)?
    };
    let Some(mut s) = state else {
        return Ok(());
    };
    if let Some(b) = &s.batch {
        let revoked = recursive::cancelled(app, &b.id)?;
        if b.status == "running"
            && (revoked || !recursive::active(b) || (s.cycle.is_none() && b.reserved >= 10))
        {
            let _files = app.files.lock().unwrap();
            s = load(app)?.unwrap();
            s.batch.as_mut().unwrap().status = if revoked {
                if s.cycle.is_some() {
                    "cancelling"
                } else {
                    "cancelled"
                }
            } else {
                "paused_limit"
            }
            .into();
            s.bug_review = false;
            s.performance_review = false;
            s.generation += 1;
            s.status = if revoked { "stopping" } else { "paused_limit" }.into();
            s.reason = if revoked { "Durable cancellation recovered; admission revoked before reconciliation." } else { "Batch limit or clock anomaly: admission revoked; cancellation/reconciliation pending, not exhaustion." }.into();
            persist(app, &mut s)?;
        }
        if s.cycle.is_none() && !s.bug_review && s.batch.as_ref().unwrap().status != "draft" {
            let batch = s.batch.as_ref().unwrap();
            if batch.reserved > 0 && s.status != "retained" {
                source(app, &s)?
                    .maintenance_source("release", &s.id, batch.binding.checkout_id())
                    .await
                    .map_err(|e| Error(StatusCode::BAD_GATEWAY, e))?;
                let _files = app.files.lock().unwrap();
                let mut current = load(app)?.unwrap();
                if current.version == s.version {
                    current.status = "retained".into();
                    persist(app, &mut current)?;
                }
            }
            return Ok(());
        }
    }
    // Stop/invalidated bindings take priority over a previous error backoff.
    // Preserve cooldown and exponential retry delay for ordinary enabled work.
    let stopping = s.cycle.as_ref().is_some_and(|c| {
        c.generation != s.generation || !mode_enabled(&s, &c.mode) || !binding_current(app, &s)
    });
    if !stopping && now() < s.next_at {
        return Ok(());
    }
    if let Some(c) = &s.cycle {
        let mut ids = vec![c.id.clone()];
        if let Some(id) = child(app, c)? {
            ids.push(id);
        }
        if let Some(id) = s.batch.as_ref().and_then(|b| b.commit_run.clone()) {
            ids.push(id);
        }
        let milestone = publication::load(app, &c.id)?;
        if let Some(id) = milestone.as_ref().and_then(|m| m.run_id.clone()) {
            ids.push(id);
        }
        for id in &ids {
            match recovery::load(app, id) {
                Ok(_) => {}
                Err(Error(StatusCode::NOT_FOUND, _)) => {
                    let _files = app.files.lock().unwrap();
                    let mut current = load(app)?.unwrap();
                    current.status = "paused".into();
                    current.reason = "Reserved launch outcome unknown; operator reconciliation required. Never retry this cycle as a new job.".into();
                    return persist(app, &mut current);
                }
                Err(e) => return Err(e),
            }
            // Cache eviction must not turn a durable cycle into an eternal wait.
            drop(recovery::restore(app, id)?);
            if stopping {
                let _ = cancel(State(app.clone()), Path(id.clone())).await;
            }
            recovery::refresh(app, id, stopping).await?;
        }
        let terminal = {
            let jobs = app.jobs.lock().unwrap();
            ids.iter().all(|id| {
                jobs.iter().any(|j| {
                    j.id == *id
                        && !j.recover
                        && !j.attached
                        && !j.dirty
                        && j.persistence_error.is_none()
                })
            })
        };
        if !terminal {
            return Ok(());
        }
        if milestone.as_ref().is_some_and(|m| m.run_id.is_some()) {
            // A successful process exit or Stop never proves an external effect.
            let _ = publication::reconcile(State(app.clone()), Json(Approve {})).await?;
            return Ok(());
        }
        if stopping {
            let committed =
                if let Some(plan) = s.batch.as_ref().and_then(|b| b.commit_plan.as_ref()) {
                    let value = c
                        .binding
                        .resolve(
                            app.remote
                                .as_ref()
                                .ok_or_else(|| conflict("Source missing"))?,
                        )?
                        .task_read("reconcile", Some(plan))
                        .await
                        .map_err(|e| Error(StatusCode::BAD_GATEWAY, e))?;
                    if value["committed"] != true {
                        return Err(conflict("Cancelled commit requires effect reconciliation"));
                    }
                    Some(
                        value["head"]
                            .as_str()
                            .ok_or_else(|| invalid("Missing reconciled HEAD"))?
                            .to_owned(),
                    )
                } else {
                    None
                };
            source(app, &s)?
                .maintenance_source("release", &s.id, c.binding.checkout_id())
                .await
                .map_err(|e| Error(StatusCode::BAD_GATEWAY, e))?;
            let _files = app.files.lock().unwrap();
            let mut current = load(app)?.unwrap();
            if let Some(b) = &mut current.batch {
                b.record_cycle(&ids, recursive::CycleOutcome::Stopped);
                if let Some(head) = committed {
                    b.head = head;
                    b.coverage.clear();
                    b.no_progress_cycles = 0;
                    b.clean_sweeps = 0;
                    b.commit_run = None;
                    b.commit_plan = None;
                }
                if b.status == "cancelling" || b.status == "running" {
                    b.status = "cancelled".into();
                }
            }
            // A cancelled cycle's checkout is retained, never deleted or reused.
            current.last_run = ids.last().cloned();
            current.cycle = None;
            current.status = if enabled(&current) { "paused" } else { "off" }.into();
            if current
                .batch
                .as_ref()
                .is_none_or(|b| !matches!(b.status.as_str(), "blocked" | "paused_limit"))
            {
                current.reason = if enabled(&current) {
                    "Previous cycle stopped; explicitly resume after reviewing retained work"
                } else {
                    "Owned work stopped; retained checkout preserved"
                }
                .into();
            }
            if current.batch.is_some() {
                current.status = "retained".into();
            }
            return persist(app, &mut current);
        }
        if s.batch.is_some() {
            return recursive::settle(app, &s, &ids).await;
        }
        let last = recovery::load(app, ids.last().unwrap())?;
        let report = workflow::report(&last);
        // A verified no-change result is the only automatic path to another cycle.
        // Changed work stays reserved for human review; publication is not inferred.
        let clean = if report.as_deref().is_some_and(no_change) {
            run_binding::remote(app, &last)?
                .maintenance_clean()
                .await
                .map_err(|e| Error(StatusCode::BAD_GATEWAY, e))?
        } else {
            false
        };
        if clean {
            {
                let _files = app.files.lock().unwrap();
                let mut current = load(app)?.unwrap();
                if current.generation != c.generation
                    || !binding_current(app, &current)
                    || (ids.len() == 1 && child(app, c)?.is_some())
                {
                    return Ok(());
                }
                handoff::revoke(app, &c.id, "maintenance_no_change")?;
                current.status = "retiring".into();
                persist(app, &mut current)?;
            }
            app.remote
                .as_ref()
                .unwrap()
                .maintenance_source("retire_clean", &s.id, c.binding.checkout_id())
                .await
                .map_err(|e| Error(StatusCode::BAD_GATEWAY, e))?;
        }
        let _files = app.files.lock().unwrap();
        let mut current = load(app)?.unwrap();
        if !clean && (current.generation != c.generation || !binding_current(app, &current)) {
            return Ok(());
        }
        // An adaptive child may have been reserved while awaiting the read-only audit.
        if ids.len() == 1 && child(app, c)?.is_some() {
            return Ok(());
        }
        if clean {
            handoff::revoke(app, &c.id, "maintenance_no_change")?;
            current.last_run = ids.last().cloned();
            current.report = report;
            current.cycle = None;
            current.status = if enabled(&current) { "waiting" } else { "off" }.into();
            current.reason = "Clean task checkout retired; bounded backend output retained.".into();
            current.next_at = now() + current.interval_seconds;
            current.failures = 0;
        } else if ids.len() == 1
            && handoff::load(app, &c.id)?
                .is_some_and(|t| matches!(t.status.as_str(), "assessing" | "eligible"))
        {
            // The existing adaptive worker alone applies the conservative risk gate.
            return Ok(());
        } else {
            current.report = report;
            current.status = "review_required".into();
            current.reason = "Review the owned run and retained patch. Prepare an exact issue or commit/push proposal; publication requires separate validation and disclosure review. Stop preserves unpublished work.".into();
        }
        persist(app, &mut current)?;
        return Ok(());
    }
    if !enabled(&s) || s.status != "waiting" {
        return Ok(());
    }
    let space = nix::sys::statvfs::statvfs(&app.root)
        .map_err(|_| conflict("Cannot inspect backend storage capacity"))?;
    if space
        .blocks_available()
        .saturating_mul(space.fragment_size())
        < 256 * 1024 * 1024
    {
        return Err(conflict(
            "Maintenance paused: less than 256 MiB free on backend storage",
        ));
    }
    let prepared = if binding_current(app, &s)
        && let Some(b) = &s.batch
        && b.reserved == 0
        && let Some(url) = &b.binding.repository_url
    {
        // Recheck under the admission lock after staging, but do not contact
        // the execution host while older work already blocks the first cycle.
        if cycle_blocked(app, &s) {
            return Ok(());
        }
        let base = &b.binding.task.as_ref().unwrap().base;
        let remote = app.remote.as_ref().unwrap();
        Some((b.id.clone(), remote.github_source(url, Some(base)).await))
    } else {
        None
    };
    let cycle = {
        let _files = app.files.lock().unwrap();
        let mut s = load(app)?.unwrap();
        if s.cycle.is_some() || !enabled(&s) || s.status != "waiting" || now() < s.next_at {
            return Ok(());
        }
        if !binding_current(app, &s) {
            s.status = "paused".into();
            s.reason = "Reviewed target or configured source changed; rebind explicitly".into();
            persist(app, &mut s)?;
            return Ok(());
        }
        if let Some(b) = &s.batch {
            if !recursive::admitted(app, b)? {
                return Ok(());
            }
            if let Some((id, result)) = prepared {
                if b.id != id {
                    return Ok(());
                }
                result.map_err(|e| Error(StatusCode::BAD_GATEWAY, e))?;
            } else if b.reserved == 0 && b.binding.repository_url.is_some() {
                // A newer approval arrived since this tick began. Let the
                // next tick prepare its own exact reviewed source.
                return Ok(());
            }
        }
        if cycle_blocked(app, &s) {
            return Ok(());
        }
        let mode = next_mode(&s).to_owned();
        let id = Uuid::new_v4().to_string();
        let spec = if s
            .batch
            .as_ref()
            .is_some_and(|b| b.binding.repository_url.is_some())
        {
            None
        } else {
            Some(read(&app.root, &s.name)?.content)
        };
        let snapshot = if s.batch.is_some() {
            recursive::instructions(&mut s, &id, spec.as_deref())?
        } else {
            instructions(&mode, spec.as_deref().unwrap())
        };
        let c = Cycle {
            id,
            generation: s.generation,
            snapshot,
            mode: mode.clone(),
            binding: s
                .batch
                .as_ref()
                .map(|b| b.binding.clone())
                .unwrap_or_else(|| run_binding::Isolated::new(app.remote.as_ref().unwrap())),
        };
        s.cycle = Some(c.clone());
        s.last_mode = mode;
        s.status = "running".into();
        s.reason.clear();
        persist(app, &mut s)?;
        (s.name, c)
    };
    // Cross-backend canonical-source reservation precedes every remote launch.
    let s = load(app)?.unwrap();
    source(app, &s)?
        .maintenance_source("reserve", &s.id, cycle.1.binding.checkout_id())
        .await
        .map_err(|e| Error(StatusCode::BAD_GATEWAY, e))?;
    // Reservation survives every failure, including a crash before submitting.
    let _ = start_run(app.clone(), RunInput::Maintenance(cycle.0, cycle.1)).await?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Recover {
    version: u64,
}

pub(super) async fn recover_reservation(
    State(app): State<App>,
    Json(r): Json<Recover>,
) -> Result<Json<serde_json::Value>> {
    let _tick = recovery::run_gate(&app, TICK_GATE).await;
    let _admission = app.recovery_gate.lock().await;
    let (s, operation, ids) = {
        let _files = app.files.lock().unwrap();
        let s = load(&app)?.ok_or_else(|| conflict("No maintenance session"))?;
        if s.version != r.version || enabled(&s) {
            return Err(conflict(
                "Turn both modes Off and refresh before reservation recovery",
            ));
        }
        let c = s
            .cycle
            .as_ref()
            .ok_or_else(|| conflict("No reservation to recover"))?;
        if s.batch.as_ref().is_some_and(|b| b.commit_plan.is_some()) {
            return Err(conflict(
                "Recursive commit requires effect reconciliation, not reservation removal",
            ));
        }
        if publication::load(&app, &c.id)?.is_some_and(|m| m.run_id.is_some()) {
            return Err(conflict(
                "Publication requires external-effect reconciliation, not reservation removal",
            ));
        }
        c.binding.resolve(
            app.remote
                .as_ref()
                .ok_or_else(|| conflict("Source unavailable"))?,
        )?;
        let mut ids = vec![c.id.clone()];
        if let Some(id) = child(&app, c)? {
            ids.push(id);
        }
        let mut absent = 0;
        for id in &ids {
            match recovery::load(&app, id) {
                Err(Error(StatusCode::NOT_FOUND, _)) => absent += 1,
                Err(e) => return Err(e),
                Ok(j) => {
                    if j.recover
                        || app.jobs.lock().unwrap().iter().any(|x| {
                            x.id == *id && (x.attached || x.dirty || x.persistence_error.is_some())
                        })
                    {
                        return Err(conflict("Owned run not demonstrably terminal"));
                    }
                }
            }
        }
        if absent > 0 && (ids.len() != 1 || absent != 1) {
            return Err(conflict(
                "Partial child reservation is ambiguous; inspect its durable records",
            ));
        }
        (
            s,
            if absent == 1 {
                "recover_unsubmitted"
            } else {
                "release"
            },
            ids,
        )
    };
    let c = s.cycle.as_ref().unwrap();
    source(&app, &s)?
        .maintenance_source(operation, &s.id, c.binding.checkout_id())
        .await
        .map_err(|e| Error(StatusCode::BAD_GATEWAY, e))?;
    {
        let _files = app.files.lock().unwrap();
        let mut current = load(&app)?.unwrap();
        if current.version != r.version {
            return Err(conflict("Session changed during recovery; refresh"));
        }
        current.cycle = None;
        current.status = "off".into();
        if let Some(b) = &mut current.batch {
            b.record_cycle(&ids, recursive::CycleOutcome::Stopped);
            b.status = "cancelled".into();
            current.status = "retained".into();
        }
        current.reason =
            "Reservation reconciled while Off; retained nonempty work was not deleted.".into();
        persist(&app, &mut current)?;
    }
    get(State(app.clone())).await
}

#[cfg(test)]
#[path = "maintenance_tests.rs"]
mod tests;
