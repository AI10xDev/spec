//! Application-owned authorization, independent of runner tool permissions.
use super::*;

#[cfg(test)]
#[path = "handoff_tests.rs"]
mod tests;

const START: &str = "SPEC_HANDOFF_ASSESSMENT_V1";
const END: &str = "END_SPEC_HANDOFF_ASSESSMENT_V1";
const LIMIT: usize = 16 * 1024;

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, Debug)]
#[serde(rename_all = "snake_case")]
pub(super) enum Mode {
    #[default]
    Manual,
    Adaptive,
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub(super) struct Assessment {
    version: u8,
    policy: u8,
    builder_id: String,
    snapshot_sha256: String,
    readiness: Readiness,
    risk: Risk,
    workspace: String,
    scope: Vec<String>,
    acceptance: Vec<String>,
    checks_planned: Vec<String>,
    checks_observed: Vec<String>,
    defaults: Vec<String>,
    unresolved: Vec<String>,
    side_effects: Vec<Effect>,
    reversible: bool,
    validation_available: bool,
    human_review_required: bool,
}

impl Assessment {
    pub(super) fn proposes_implementation(&self) -> bool {
        !self.scope.is_empty() && !self.acceptance.is_empty()
    }
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Readiness {
    Ready,
    NeedsInput,
}
#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Risk {
    Low,
    Elevated,
    Unknown,
}
#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "snake_case")]
enum Effect {
    Publication,
    Deployment,
    Infrastructure,
    DestructiveData,
    Migration,
    CredentialsOrPermissions,
    PrivateDataTransfer,
    Toolchain,
    ExternalPaidWorkload,
    Unknown,
}

pub(super) fn digest(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

// No log-tail recovery, fence stripping, best-effort JSON or favorable-section selection.
// Deriving Deserialize on structs rejects duplicate fields (including nested schema keys).
pub(super) fn parse(
    report: &str,
    id: &str,
    snapshot: &str,
) -> std::result::Result<Assessment, &'static str> {
    if report.len() > MAX_BUILD_SPEC || report.contains('\0') {
        return Err("invalid_assessment");
    }
    let lines: Vec<_> = report.lines().collect();
    let mut fence: Option<(char, usize)> = None;
    let mut start = None;
    let mut end = None;
    for (index, line) in lines.iter().enumerate() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            let c = trimmed.chars().next().unwrap();
            let n = trimmed.chars().take_while(|x| *x == c).count();
            match fence {
                None => fence = Some((c, n)),
                Some((old, count)) if old == c && n >= count => fence = None,
                _ => {}
            }
        }
        if line.contains(START) || line.contains(END) {
            if fence.is_some() {
                return Err("invalid_assessment");
            }
            if *line == START && start.is_none() && end.is_none() {
                start = Some(index);
            } else if *line == END && start.is_some() && end.is_none() {
                end = Some(index);
            } else {
                return Err("invalid_assessment");
            }
        }
    }
    let (Some(start), Some(end)) = (start, end) else {
        return Err("missing_assessment");
    };
    if end != start + 2 {
        return Err("invalid_assessment");
    }
    let json = lines[start + 1];
    if json.len() > LIMIT {
        return Err("invalid_assessment");
    }
    let a: Assessment = serde_json::from_str(json).map_err(|_| "invalid_assessment")?;
    if a.version != 1 || a.policy != 1 {
        return Err("unsupported_assessment");
    }
    if a.builder_id != id || a.snapshot_sha256 != digest(snapshot) {
        return Err("assessment_binding_mismatch");
    }
    let bounded = |s: &String| !s.trim().is_empty() && s.len() <= 2048 && !s.contains('\0');
    if !bounded(&a.workspace)
        || [
            &a.scope,
            &a.acceptance,
            &a.checks_planned,
            &a.checks_observed,
            &a.defaults,
            &a.unresolved,
        ]
        .iter()
        .any(|list| list.len() > 32 || !list.iter().all(bounded))
        || a.side_effects.len() > 10
    {
        return Err("invalid_assessment");
    }
    Ok(a)
}
fn decision(a: &Assessment) -> (&'static str, &'static str) {
    if a.readiness == Readiness::NeedsInput {
        return ("needs_input", "unanswered_input");
    }
    if a.risk != Risk::Low || !a.side_effects.is_empty() || !a.reversible || a.human_review_required
    {
        return ("awaiting_review", "risk_requires_review");
    }
    if a.scope.is_empty()
        || a.acceptance.is_empty()
        || a.checks_planned.is_empty()
        || a.checks_observed.is_empty()
        || !a.unresolved.is_empty()
        || !a.validation_available
    {
        return ("awaiting_review", "insufficient_evidence");
    }
    ("eligible", "bounded_local_change")
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Ticket {
    version: u8,
    pub mode: Mode,
    pub status: String,
    pub reason: String,
    pub child_id: Option<String>,
    pub authorization: Option<Mode>,
    builder_id: String,
    snapshot_sha256: String,
    report_sha256: Option<String>,
    revoked: bool,
}
fn persist(app: &App, ticket: &Ticket) -> Result<()> {
    recovery::atomic(
        &recovery::directory(app, true)?,
        &format!("handoff-{}", ticket.builder_id),
        &serde_json::to_vec(ticket).unwrap(),
    )
}
pub(super) fn load(app: &App, id: &str) -> Result<Option<Ticket>> {
    recovery::valid_id(id)?;
    let bytes = match recovery::directory(app, false)
        .and_then(|dir| recovery::bytes(&dir, &format!("handoff-{id}"), 4096))
    {
        Ok(bytes) => bytes,
        Err(Error(StatusCode::NOT_FOUND, _)) => return Ok(None),
        Err(e) => return Err(e),
    };
    let t: Ticket =
        serde_json::from_slice(&bytes).map_err(|_| invalid("Invalid handoff storage"))?;
    if t.version != 1
        || t.builder_id != id
        || t.snapshot_sha256.len() != 64
        || t.child_id
            .as_ref()
            .is_some_and(|id| recovery::valid_id(id).is_err())
    {
        return Err(invalid("Invalid handoff binding"));
    }
    Ok(Some(t))
}

// Older backends used "needs_input" for any unresolved item, including notes
// about validation or manual review. Correct the display and explicit claim
// only for the same verified report; never revive automatic intent.
fn review_legacy_input(t: &mut Ticket, job: &Job) {
    if t.mode == Mode::Adaptive
        && t.status == "needs_input"
        && t.reason == "unanswered_input"
        && !t.revoked
        && t.child_id.is_none()
        && t.authorization.is_none()
        && t.builder_id == job.id
        && let (Some(report), Some(snapshot)) = (workflow::report(job), job.snapshot.as_deref())
        && t.snapshot_sha256 == digest(snapshot)
        && t.report_sha256.as_deref() == Some(digest(&report).as_str())
        && let Ok(a) = parse(&report, &job.id, snapshot)
        && a.readiness == Readiness::Ready
        && !a.unresolved.is_empty()
    {
        let (status, reason) = decision(&a);
        t.status = status.into();
        t.reason = reason.into();
    }
}

pub(super) fn view(app: &App, id: &str) -> Result<Option<Ticket>> {
    let mut t = load(app, id)?;
    if t.is_none()
        && let Some(parent) = recovery::load(app, id)?.memory.and_then(|m| m.parent_id)
        && let Some(mut parent_ticket) = load(app, &parent)?
        && parent_ticket.child_id.as_deref() == Some(id)
    {
        parent_ticket.status = "implementation".into();
        parent_ticket.reason = "implementation_run".into();
        parent_ticket.child_id = None;
        return Ok(Some(parent_ticket));
    }
    if let Some(t) = &mut t
        && let Some(child) = &t.child_id
    {
        t.status = match recovery::load(app, child) {
            Ok(_) => "started",
            Err(Error(StatusCode::NOT_FOUND, _)) => "unknown",
            Err(e) => return Err(e),
        }
        .into();
        if t.status == "unknown" {
            t.reason = "launch_interrupted_no_automatic_retry".into();
        }
    }
    if let Some(t) = &mut t
        && t.status == "needs_input"
    {
        review_legacy_input(t, &recovery::load(app, id)?);
    }
    Ok(t)
}
pub(super) fn intent(app: &App, job: &Job, mode: Mode) -> Result<()> {
    if mode != Mode::Adaptive {
        return Ok(());
    }
    persist(
        app,
        &Ticket {
            version: 1,
            mode,
            status: "assessing".into(),
            reason: "awaiting_validated_builder".into(),
            child_id: None,
            authorization: None,
            builder_id: job.id.clone(),
            snapshot_sha256: digest(job.snapshot.as_deref().unwrap()),
            report_sha256: None,
            revoked: false,
        },
    )
}
// All mutation helpers below require files -> jobs locking by their caller.
pub(super) fn revoke(app: &App, id: &str, reason: &str) -> Result<()> {
    if let Some(mut t) = load(app, id)?
        && t.child_id.is_none()
    {
        t.revoked = true;
        t.status = "paused".into();
        t.reason = reason.into();
        persist(app, &t)?;
    }
    Ok(())
}
pub(super) fn revoke_file(app: &App, name: &str, next: &str) -> Result<()> {
    if let Some(id) = recovery::latest(app, name)? {
        let job = recovery::load(app, &id)?;
        let unchanged_maintenance = maintenance::snapshot_current(app, &job)? == Some(true)
            && read(&app.root, name).is_ok_and(|document| document.content == next);
        if !unchanged_maintenance && job.snapshot.as_deref().is_some_and(|s| s != next) {
            revoke(app, &id, "saved_spec_changed")?;
        }
    }
    Ok(())
}
pub(super) fn available(app: &App, job: &Job) -> Result<bool> {
    Ok(load(app, &job.id)?.is_none_or(|t| t.child_id.is_none()))
}
pub(super) fn needs_input(job: &Job) -> bool {
    if let (Some(report), Some(snapshot)) = (workflow::report(job), &job.snapshot) {
        return parse(&report, &job.id, snapshot).is_ok_and(|a| a.readiness == Readiness::NeedsInput);
    }
    false
}
pub(super) fn require_adaptive(app: &App, job: &Job) -> Result<()> {
    let mut t = load(app, &job.id)?.ok_or_else(|| invalid("No adaptive intent"))?;
    if t.mode != Mode::Adaptive || t.revoked || t.child_id.is_some() {
        return Err(Error(
            StatusCode::CONFLICT,
            "Automatic handoff is paused or already claimed".into(),
        ));
    }
    if queued_builds::stopped(app, &job.id)?
        || t.snapshot_sha256 != digest(job.snapshot.as_deref().unwrap_or(""))
        || !workflow::ready(app, job)?
    {
        revoke(app, &job.id, "admission_changed")?;
        return Err(Error(
            StatusCode::CONFLICT,
            "Automatic handoff admission changed".into(),
        ));
    }
    let report = workflow::report(job).unwrap();
    let (mut status, mut reason) = match parse(&report, &job.id, job.snapshot.as_deref().unwrap()) {
        Ok(a) if run_binding::remote(app, job).is_ok_and(|r| a.workspace == r.directory) => {
            decision(&a)
        }
        Ok(_) => ("awaiting_review", "workspace_binding_mismatch"),
        Err(reason) => ("awaiting_review", reason),
    };
    if status == "eligible" && recursive::validate_builder_handoff(app, job, &report).is_err() {
        (status, reason) = ("awaiting_review", "invalid_recursive_report");
    }
    let hash = digest(&report);
    if t.report_sha256.as_ref().is_some_and(|old| old != &hash) {
        revoke(app, &job.id, "report_changed")?;
        return Err(invalid("Handoff report changed"));
    }
    t.report_sha256 = Some(hash);
    t.status = status.into();
    t.reason = reason.into();
    persist(app, &t)?;
    if status != "eligible" {
        return Err(Error(StatusCode::CONFLICT, reason.into()));
    }
    workflow::require_approval(app, job)
}
pub(super) fn claim(app: &App, job: &Job, child: &str, adaptive: bool) -> Result<()> {
    if adaptive {
        require_adaptive(app, job)?;
    }
    let mut t = load(app, &job.id)?.unwrap_or(Ticket {
        version: 1,
        mode: Mode::Manual,
        status: String::new(),
        reason: String::new(),
        child_id: None,
        authorization: None,
        builder_id: job.id.clone(),
        snapshot_sha256: digest(job.snapshot.as_deref().unwrap()),
        report_sha256: None,
        revoked: false,
    });
    review_legacy_input(&mut t, job);
    if t.child_id.is_some() || t.status == "needs_input" {
        return Err(Error(
            StatusCode::CONFLICT,
            "Handoff already claimed or needs input".into(),
        ));
    }
    t.report_sha256 = Some(digest(&workflow::report(job).unwrap()));
    t.child_id = Some(child.into());
    t.authorization = Some(if adaptive {
        Mode::Adaptive
    } else {
        Mode::Manual
    });
    t.status = "dispatching".into();
    t.reason = "durable_launch_claim".into();
    persist(app, &t)
}

pub(super) fn local_failure(app: &App, id: &str) -> Result<()> {
    if let Some(mut t) = load(app, id)?
        && t.authorization == Some(Mode::Manual)
    {
        t.child_id = None;
        t.authorization = None;
        t.status = "paused".into();
        t.reason = "ssh_not_started_manual_retry_available".into();
        t.revoked = true;
        persist(app, &t)?;
    }
    Ok(())
}

pub(super) async fn pause(
    State(app): State<App>,
    Path(id): Path<String>,
    Json(_): Json<Approve>,
) -> Result<Json<Option<Ticket>>> {
    let _files = app.files.lock().unwrap();
    revoke(&app, &id, "paused_by_user")?;
    Ok(Json(view(&app, &id)?))
}

pub(super) async fn dispatch(app: &App) -> Result<()> {
    let ids = {
        let _files = app.files.lock().unwrap();
        let dir = match recovery::directory(app, false) {
            Ok(dir) => dir,
            Err(Error(StatusCode::NOT_FOUND, _)) => return Ok(()),
            Err(e) => return Err(e),
        };
        use std::os::fd::AsRawFd;
        let mut ids = Vec::new();
        for entry in fs::read_dir(format!("/proc/self/fd/{}", dir.as_raw_fd()))? {
            let name = entry?.file_name();
            if let Some(id) = name.to_str().and_then(|s| s.strip_prefix("handoff-"))
                && let Some(t) = load(app, id)?
                && t.mode == Mode::Adaptive
                && !t.revoked
                && t.child_id.is_none()
                && matches!(t.status.as_str(), "assessing" | "eligible")
            {
                ids.push(id.to_owned());
            }
        }
        ids
    };
    for id in ids {
        // Recovery is read-only with respect to authorization; only this worker consumes intent.
        recovery::initialize(app)?;
        {
            let _files = app.files.lock().unwrap();
            let jobs = recovery::restore(app, &id)?;
            let job = jobs.iter().find(|j| j.id == id).unwrap();
            if run_binding::remote(app, job).is_err() {
                revoke(app, &id, "remote_changed")?;
                continue;
            }
        }
        recovery::refresh(app, &id, false).await?;
        let ready = {
            let _files = app.files.lock().unwrap();
            let jobs = recovery::restore(app, &id)?;
            let job = jobs.iter().find(|j| j.id == id).unwrap();
            if run_binding::remote(app, job).is_err() {
                revoke(app, &id, "remote_changed")?;
                false
            } else if job.recover || job.attached || job.dirty || job.persistence_error.is_some() {
                false
            } else if job.status != "completed" {
                revoke(app, &id, "builder_not_successful")?;
                false
            } else {
                true
            }
        };
        if ready {
            let _ = start_run(app.clone(), RunInput::Adaptive(id)).await;
        }
    }
    Ok(())
}
