use super::*;

pub(super) fn validate(job: &Job) -> Result<()> {
    run_binding::validate(job)?;
    let Some(stage) = job.stage.as_deref() else {
        if job.snapshot.is_some() || job.build_result.is_some() || job.approved_handoff.is_some() {
            return Err(invalid("Workflow metadata requires an explicit stage"));
        }
        return Ok(());
    };
    if !matches!(stage, "builder" | "integrator")
        || job.repository_save
        || job.optimization
        || job.snapshot.as_ref().is_none_or(|snapshot| {
            snapshot.trim().is_empty() || snapshot.len() > MAX_BUILD_SPEC || snapshot.contains('\0')
        })
        || (stage == "builder" && job.approved_handoff.is_some())
        || (stage == "integrator" && job.approved_handoff.is_none())
    {
        return Err(invalid("Invalid staged build metadata"));
    }
    if let Some(result) = &job.build_result {
        result.validate(stage).map_err(|error| invalid(&error))?;
    }
    if let Some(handoff) = &job.approved_handoff {
        handoff
            .validate("builder")
            .map_err(|error| invalid(&error))?;
    }
    Ok(())
}

pub(super) fn report(job: &Job) -> Option<String> {
    let stage = job.stage.as_deref()?;
    let result = job.build_result.as_ref()?;
    (job.status == "completed" && !job.recover && result.validate(stage).is_ok())
        .then(|| result.report.clone())
}

// Callers hold app.files before app.jobs, so document and queue checks agree
// with admission. Approval retains both locks through child registration.
// Use the same predicates for admission and its explanation. In particular,
// manual builders can need input without having an adaptive handoff ticket.
pub(super) fn approval_blocker(app: &App, job: &Job) -> Result<Option<String>> {
    let reason = readiness_blocker(app, job)?;
    Ok(reason
        .or_else(|| {
            handoff::needs_input(job).then_some(
                "Builder needs input; revise it with the missing answer before implementation.",
            )
        })
        .map(str::to_owned))
}

// Shared durable readiness; semantic input blockers are applied separately so
// the adaptive decision can explain needs_input rather than merely stale admission.
pub(super) fn ready(app: &App, job: &Job) -> Result<bool> {
    Ok(readiness_blocker(app, job)?.is_none())
}

fn readiness_blocker(app: &App, job: &Job) -> Result<Option<&'static str>> {
    if job.stage.as_deref() != Some("builder") {
        return Ok(Some(
            "This is not a staged Builder run. Save & run a new Builder before approval.",
        ));
    }
    if job.attached {
        return Ok(Some(
            "The Builder's SSH attachment is still finalizing. Refresh approval status to recover completion; do not start another run just to recover it.",
        ));
    }
    if job.recover {
        return Ok(Some(
            "Builder completion is unconfirmed. Refresh approval status to retrieve the remote result.",
        ));
    }
    if job.persistence_error.is_some() || job.dirty {
        return Ok(Some(
            "The Builder checkpoint is not durable. Refresh approval status; if it remains blocked, check the server's private run storage and checkpoint errors.",
        ));
    }
    if !handoff::available(app, job)? {
        return Ok(Some(
            "Implementation was already reserved for this Builder. Load the linked Integrator instead of approving again.",
        ));
    }
    if queued_builds::stopped(app, &job.id)? {
        return Ok(Some(
            "Stop was requested for this Builder. Its approval is revoked, even if it later completed. Save & run a new Builder when ready.",
        ));
    }
    if validate(job).is_err() {
        return Ok(Some(
            "The Builder's workflow metadata is invalid. Check the saved run record and staged runner before starting a new Builder.",
        ));
    }
    if report(job).is_none() {
        return Ok(Some(
            "No successful validated Builder report is available. Refresh approval status and check the runner's result publication; log text alone cannot be approved.",
        ));
    }
    if run_binding::remote(app, job).is_err() {
        return Ok(Some(
            "The execution configuration differs from this Builder's saved configuration. Restore its original SSH target, workspace, key and client, or start a new Builder with the current configuration.",
        ));
    }
    match maintenance::snapshot_current(app, job)? {
        Some(true) => {}
        Some(false) => {
            return Ok(Some(
                "This Builder no longer matches the active maintenance cycle. Review the current maintenance status before approving.",
            ));
        }
        None if job.repository_batch() => {
            return Ok(Some(
                "This repository run is no longer owned by an active Performance cycle.",
            ));
        }
        None => match read(&app.root, &job.name) {
            Ok(document) if job.snapshot.as_deref() != Some(document.content.as_str()) => {
                return Ok(Some(
                    "The saved spec differs from the snapshot used by this Builder. Save & run a new Builder for the current spec; refreshing cannot approve changed requirements.",
                ));
            }
            Err(_) => {
                return Ok(Some(
                    "The saved spec cannot be read. Restore access to the original saved file, then refresh approval status.",
                ));
            }
            _ => {}
        },
    }
    if queued_builds::pending(app, &job.id)? {
        return Ok(Some(
            "A saved build is queued for this Builder. Resolve or cancel the queued revision, then refresh approval status.",
        ));
    }
    if !job.repository_batch() && recovery::latest(app, &job.name)?.as_deref() != Some(&job.id) {
        return Ok(Some(
            "This is no longer the latest run for this spec. Load the latest associated output and review that Builder instead.",
        ));
    }
    Ok(None)
}

pub(super) fn require_approval(app: &App, job: &Job) -> Result<()> {
    if handoff::needs_input(job) {
        return Err(Error(
            StatusCode::CONFLICT,
            "Builder needs input; revise it with the missing answer before implementation".into(),
        ));
    }
    if let Some(reason) = approval_blocker(app, job)? {
        return Err(Error(StatusCode::CONFLICT, reason));
    }
    // Re-read the authoritative record before accepting, including its permissions.
    let saved = recovery::load(app, &job.id)?;
    if saved.recover
        || saved.status != "completed"
        || report(&saved) != report(job)
        || saved.snapshot != job.snapshot
        || saved.stage != job.stage
        || saved.remote_identity != job.remote_identity
        || saved.isolated != job.isolated
    {
        return Err(Error(
            StatusCode::CONFLICT,
            "Builder checkpoint is not durable".into(),
        ));
    }
    Ok(())
}

// A successful process exit is insufficient. Transport errors remain unresolved
// for retry; a rejected result is terminal failure, never an approvable report.
pub(super) async fn result(
    remote: &Remote,
    id: &str,
    name: &str,
    stage: Option<&str>,
    status: &mut String,
) -> Option<remote::BuildResult> {
    let stage = stage.filter(|_| status == "completed")?;
    match remote.build_result(id, name).await.and_then(|result| {
        result.validate(stage)?;
        Ok(result)
    }) {
        Ok(result) => Some(result),
        Err(error) => {
            *status = if error.starts_with("invalid ")
                || error == "remote build result response exceeded limit"
                || error
                    .contains("Missing, unsafe, mismatched, or invalid successful build result.")
            {
                format!("failed (invalid or missing build result: {error})")
            } else {
                format!("unknown (build result unavailable: {error})")
            };
            None
        }
    }
}
