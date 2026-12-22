//! Batch-bound recursion, not global approval or publication authority.
use super::*;
use serde_json::{Value, json};

pub(super) const ENVELOPE: &str = "Server-generated batch-bound local commit only. No publication, push, source mutation, delegation or persistent grants. Normal per-command review applies.";
const STALL_LIMIT: u8 = 2;
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Feedback {
    pub id: String,
    pub text: String,
    pub consumed: bool,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Coverage {
    pub area: String,
    pub evidence: Vec<String>,
    pub complete: bool,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Hypothesis {
    pub id: String,
    pub severity: String,
    pub claim: String,
    pub disposition: String,
    pub evidence: Vec<String>,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum CycleOutcome {
    Settled,
    Stopped,
}

// An index into existing retained jobs, not another copy of logs or reports.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ClosedCycle {
    pub id: String,
    pub number: u32,
    pub outcome: CycleOutcome,
    pub runs: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Batch {
    pub schema: u8,
    pub id: String,
    pub status: String,
    pub binding: run_binding::Isolated,
    pub approval_version: Option<u64>,
    pub head: String,
    pub scope: Vec<String>,
    pub author_name: String,
    pub author_email: String,
    pub started: u64,
    pub deadline: u64,
    pub clock: u64,
    pub reserved: u32,
    pub completed: u32,
    pub ledger_revision: u64,
    pub clean_sweeps: u8,
    #[serde(default)]
    pub no_progress_cycles: u8,
    pub coverage: Vec<Coverage>,
    pub hypotheses: Vec<Hypothesis>,
    pub feedback: Vec<Feedback>,
    pub evidence_runs: Vec<String>,
    pub commit_run: Option<String>,
    pub commit_plan: Option<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cycle_history: Vec<ClosedCycle>,
}

impl Batch {
    pub(super) fn record_cycle(&mut self, runs: &[String], outcome: CycleOutcome) {
        self.cycle_history.push(ClosedCycle {
            id: runs[0].clone(),
            number: self.reserved,
            outcome,
            runs: runs.to_vec(),
        });
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Draft {
    version: u64,
    id: String,
    name: Option<String>,
    revision: Option<String>,
    repository_url: Option<String>,
    scope: Vec<String>,
    author_name: String,
    author_email: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Control {
    id: String,
    version: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Message {
    id: String,
    version: u64,
    message_id: String,
    text: String,
    #[serde(default)]
    scope_change: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Stop {
    id: String,
}
fn conflict(s: &str) -> Error {
    Error(StatusCode::CONFLICT, s.into())
}
pub(super) fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |x| x.as_secs())
}
fn bounded(s: &str, max: usize) -> bool {
    !s.trim().is_empty() && s.len() <= max && !s.contains('\0')
}
fn strings(v: &[String], max: usize) -> bool {
    v.len() <= max && v.iter().all(|x| bounded(x, 2048))
}
pub(super) fn validate(b: &Batch) -> Result<()> {
    recovery::valid_id(&b.id)?;
    b.binding.validate()?;
    if b.schema != 1
        || b.binding.task.is_none()
        || b.scope.is_empty()
        || !strings(&b.scope, 8)
        || b.reserved > 10
        || b.completed > b.reserved
        || b.cycle_history.len() > b.reserved as usize
        || b.feedback.len() > 32
        || b.hypotheses.len() > 32
        || b.coverage.len() > 8
        || b.evidence_runs.len() > 128
        || b.clean_sweeps > 2
        || b.no_progress_cycles > STALL_LIMIT
        || !matches!(
            b.status.as_str(),
            "draft"
                | "running"
                | "blocked"
                | "paused_limit"
                | "stalled"
                | "cancelling"
                | "cancelled"
                | "exhausted"
        )
        || (b.started != 0 && b.deadline != b.started.checked_add(3600).unwrap_or(0))
    {
        return Err(invalid("Invalid recursive batch"));
    }
    for id in &b.evidence_runs {
        recovery::valid_id(id)?;
    }
    let mut last_number = 0;
    let mut indexed = std::collections::HashSet::new();
    for cycle in &b.cycle_history {
        if cycle.number <= last_number
            || cycle.number > b.reserved
            || cycle.runs.len() > 3
            || cycle.runs.first() != Some(&cycle.id)
        {
            return Err(invalid("Invalid recursive cycle history"));
        }
        for id in &cycle.runs {
            recovery::valid_id(id)?;
            if !indexed.insert(id) {
                return Err(invalid("Duplicate run in recursive cycle history"));
            }
        }
        last_number = cycle.number;
    }
    Ok(())
}
pub(super) fn active(b: &Batch) -> bool {
    let t = now();
    b.status == "running"
        && b.approval_version.is_some()
        && b.started != 0
        && t >= b.started
        && t >= b.clock
        && t < b.deadline
}
pub(super) fn admitted(app: &App, b: &Batch) -> Result<bool> {
    Ok(active(b) && !cancelled(app, &b.id)?)
}
pub(super) fn cancelled(app: &App, id: &str) -> Result<bool> {
    recovery::valid_id(id)?;
    match recovery::directory(app, false)
        .and_then(|d| recovery::bytes(&d, &format!("batch-cancel-{id}"), 100))
    {
        Ok(_) => Ok(true),
        Err(Error(StatusCode::NOT_FOUND, _)) => Ok(false),
        Err(e) => Err(e),
    }
}
fn current(app: &App, r: &Control) -> Result<maintenance::Session> {
    let s = maintenance::load(app)?.ok_or_else(|| conflict("No batch"))?;
    if s.version != r.version || s.batch.as_ref().is_none_or(|b| b.id != r.id) {
        return Err(conflict("Batch changed; refresh"));
    }
    Ok(s)
}

pub(super) fn repository_url(value: &str) -> Result<String> {
    let value = value.trim().to_ascii_lowercase();
    let slug = feature_review::repository(value.strip_suffix('/').unwrap_or(&value))?;
    if slug.ends_with(".git") {
        return Err(invalid("Ambiguous GitHub repository suffix"));
    }
    Ok(format!("https://github.com/{slug}"))
}

pub(super) fn repository_revision(url: &str, base: &str) -> String {
    handoff::digest(&format!("{url}@{base}"))
}

// Only the application can attest that a gateway failure occurred before
// admission. A generic 502 may come from intermediaries after the write.
fn draft_source_unavailable(error: String) -> Response {
    (
        StatusCode::BAD_GATEWAY,
        Json(json!({"error": error, "code": "recursive_draft_source_unavailable"})),
    )
        .into_response()
}

pub(super) async fn draft(State(app): State<App>, Json(r): Json<Draft>) -> Result<Response> {
    recovery::valid_id(&r.id)?;
    validate_review(&r)?;
    let remote = app
        .remote
        .as_ref()
        .ok_or_else(|| conflict("Configure an execution source"))?;
    let (name, revision, repository_url, base) = match (r.name, r.revision, r.repository_url) {
        (None, None, Some(url)) => {
            let url = repository_url(&url)?;
            let base = match remote.github_source(&url, None).await {
                Ok(base) => base,
                Err(e) => return Ok(draft_source_unavailable(e)),
            };
            let name = format!("performance-github-{}", handoff::digest(&url));
            (name, repository_revision(&url, &base), Some(url), base)
        }
        (Some(name), Some(revision), None) => {
            super::validate(&name)?;
            let source = match remote.task_read("base", None).await {
                Ok(source) => source,
                Err(e) => return Ok(draft_source_unavailable(e)),
            };
            let base = source["base"]
                .as_str()
                .ok_or_else(|| invalid("Source base unavailable"))?
                .to_owned();
            (name, revision, None, base)
        }
        _ => {
            return Err(invalid(
                "Provide either a GitHub repository URL or a saved spec revision",
            ));
        }
    };
    {
        let _files = app.files.lock().unwrap();
        if cancelled(&app, &r.id)? {
            return Err(conflict("Draft was cancelled; create a new explicit draft"));
        }
        match recovery::bytes(
            &recovery::directory(&app, true)?,
            &format!("batch-history-{}", r.id),
            256 * 1024,
        ) {
            Ok(_) => return Err(conflict("Historical batch ID cannot be renewed")),
            Err(Error(StatusCode::NOT_FOUND, _)) => {}
            Err(e) => return Err(e),
        }
        let old = maintenance::load(&app)?;
        if old
            .as_ref()
            .is_some_and(|s| s.batch.as_ref().is_some_and(|b| b.id == r.id))
        {
            return Err(conflict(
                "Draft ID already used; read its state, never recreate",
            ));
        }
        if old.as_ref().map_or(0, |s| s.version) != r.version
            || old
                .as_ref()
                .is_some_and(|s| s.cycle.is_some() || s.bug_review || s.performance_review)
        {
            return Err(conflict("Stop/reconcile existing work before drafting"));
        }
        if repository_url.is_none() {
            let d = read(&app.root, &name)?;
            if d.revision != revision || d.content.trim().is_empty() || d.content.len() > 64000 {
                return Err(conflict("Save a nonempty focused spec of at most 64 KB"));
            }
        }
        let mut s = maintenance::Session::off(&app, &name, &revision)?;
        s.version = r.version;
        s.generation = old.as_ref().map_or(Ok(0), |s| {
            s.generation
                .checked_add(1)
                .ok_or_else(|| invalid("Generation overflow"))
        })?;
        let retained = old.as_ref().and_then(|s| s.batch.as_ref());
        if let Some(previous) = retained {
            let prior = old.as_ref().unwrap();
            if previous.reserved > 0 && prior.status != "retained" {
                return Err(conflict(
                    "Cancel and reconcile the retained task before renewal or a new scope",
                ));
            }
            recovery::atomic(
                &recovery::directory(&app, true)?,
                &format!("batch-history-{}", previous.id),
                &serde_json::to_vec(prior).unwrap(),
            )?;
        }
        let reusable = retained.filter(|previous| {
            let prior = old.as_ref().unwrap();
            prior.name == name
                && prior.revision == revision
                && prior.source_identity == remote.identity()
                && previous.binding.repository_url == repository_url
                && previous.binding.task.as_ref().unwrap().base == base
                && previous.scope == r.scope
        });
        let mut b = if let Some(previous) = reusable {
            let old = old.as_ref().unwrap();
            s.id = old.id.clone();
            let mut next = previous.clone();
            next.id = r.id.clone();
            next.status = "draft".into();
            next.approval_version = None;
            next.started = 0;
            next.deadline = 0;
            next.clock = 0;
            next.reserved = 0;
            next.completed = 0;
            next.clean_sweeps = 0;
            next.no_progress_cycles = 0;
            next.cycle_history.clear();
            s.last_run = old.last_run.clone();
            s.report = old.report.clone();
            next
        } else {
            let mut binding = run_binding::Isolated::new(remote);
            binding.repository_url = repository_url;
            binding.task = Some(run_binding::Task {
                session: s.id.clone(),
                base: base.clone(),
            });
            Batch {
                schema: 1,
                id: r.id.clone(),
                status: "draft".into(),
                approval_version: None,
                binding,
                head: base,
                scope: r.scope.clone(),
                author_name: String::new(),
                author_email: String::new(),
                started: 0,
                deadline: 0,
                clock: 0,
                reserved: 0,
                completed: 0,
                ledger_revision: 0,
                clean_sweeps: 0,
                no_progress_cycles: 0,
                coverage: Vec::new(),
                hypotheses: Vec::new(),
                feedback: Vec::new(),
                evidence_runs: Vec::new(),
                commit_run: None,
                commit_plan: None,
                cycle_history: Vec::new(),
            }
        };
        b.author_name = r.author_name;
        b.author_email = r.author_email;
        b.commit_run = None;
        b.commit_plan = None;
        s.batch = Some(b);
        s.status = "draft".into();
        s.reason = "Review one batch: ten cycles or sixty minutes; local task commits only. No push or source-branch mutation.".into();
        maintenance::persist(&app, &mut s).map_err(maintenance::outcome_unknown)?;
    }
    maintenance::get(State(app))
        .await
        .map(IntoResponse::into_response)
        .map_err(maintenance::outcome_unknown)
}
fn validate_review(r: &Draft) -> Result<()> {
    if r.scope.is_empty()
        || !strings(&r.scope, 8)
        || r.scope
            .iter()
            .collect::<std::collections::HashSet<_>>()
            .len()
            != r.scope.len()
        || [&r.author_name, &r.author_email].iter().any(|x| {
            !bounded(x, 200) || x.chars().any(|c| c.is_control() || matches!(c, '<' | '>'))
        })
        || !r.author_email.contains('@')
    {
        return Err(invalid(
            "Provide distinct bounded coverage areas and an explicit commit author name/email",
        ));
    }
    Ok(())
}
pub(super) async fn approve(State(app): State<App>, Json(r): Json<Control>) -> Result<Json<Value>> {
    let repository = {
        let _files = app.files.lock().unwrap();
        let mut s = current(&app, &r)?;
        if cancelled(&app, &r.id)?
            || !maintenance::binding_current(&app, &s)
            || s.batch.as_ref().unwrap().status != "draft"
        {
            return Err(conflict("Draft stale, cancelled or approval consumed"));
        }
        let b = s.batch.as_mut().unwrap();
        b.approval_version = Some(r.version);
        b.started = now();
        b.clock = b.started;
        b.deadline = b
            .started
            .checked_add(3600)
            .ok_or_else(|| invalid("Clock overflow"))?;
        b.status = "running".into();
        let repository = b.binding.repository_url.is_some();
        s.bug_review = true;
        s.performance_review = true;
        s.status = "waiting".into();
        s.next_at = 0;
        s.generation += 1;
        s.reason.clear();
        maintenance::persist(&app, &mut s)?;
        repository
    };
    // Approval is persisted first; the existing serialized tick is the sole driver.
    // Initial Git fetch can exceed a browser request. Return durable approval
    // without waiting for network/staging; the worker handles it in the background.
    if repository {
        maintenance::get(State(app)).await
    } else {
        maintenance::tick(State(app), Json(Approve {})).await
    }
}
pub(super) async fn feedback(
    State(app): State<App>,
    Json(r): Json<Message>,
) -> Result<Json<Value>> {
    recovery::valid_id(&r.message_id)?;
    if !bounded(&r.text, 2048) {
        return Err(invalid("Feedback must be 1–2048 bytes"));
    }
    let should_stop = {
        let _files = app.files.lock().unwrap();
        let mut s = current(
            &app,
            &Control {
                id: r.id.clone(),
                version: r.version,
            },
        )?;
        let b = s.batch.as_mut().unwrap();
        if let Some(old) = b.feedback.iter().find(|m| m.id == r.message_id) {
            if old.text != r.text {
                return Err(conflict("Feedback ID reused"));
            }
        } else {
            if b.feedback.len() >= 32 {
                return Err(conflict(
                    "Feedback capacity reached; retain existing messages",
                ));
            }
            b.feedback.push(Feedback {
                id: r.message_id,
                text: r.text,
                consumed: false,
            });
            b.clean_sweeps = 0;
            b.no_progress_cycles = 0;
        }
        if r.scope_change {
            // Feedback persistence and authority revocation are one checkpoint.
            b.status = if s.cycle.is_some() {
                "cancelling"
            } else {
                "cancelled"
            }
            .into();
            s.bug_review = false;
            s.performance_review = false;
            s.generation += 1;
            s.status = "stopping".into();
            s.reason =
                "Scope-changing feedback revoked admission; cancellation/reconciliation pending."
                    .into();
        }
        maintenance::persist(&app, &mut s)?;
        r.scope_change
    };
    if should_stop {
        return stop(State(app), Json(Stop { id: r.id })).await;
    }
    maintenance::get(State(app)).await
}
pub(super) async fn stop(State(app): State<App>, Json(r): Json<Stop>) -> Result<Json<Value>> {
    recovery::valid_id(&r.id)?;
    let tick_now = {
        let _files = app.files.lock().unwrap();
        // A tombstone also cancels a draft request whose response has not arrived.
        recovery::atomic(
            &recovery::directory(&app, true)?,
            &format!("batch-cancel-{}", r.id),
            b"cancelled",
        )?;
        if let Some(mut s) = maintenance::load(&app)?
            && s.batch.as_ref().is_some_and(|b| b.id == r.id)
        {
            s.generation += 1;
            s.bug_review = false;
            s.performance_review = false;
            let b = s.batch.as_mut().unwrap();
            let repository = b.binding.repository_url.is_some();
            b.status = if s.cycle.is_some() {
                "cancelling"
            } else {
                "cancelled"
            }
            .into();
            if b.reserved == 0 {
                s.status = "off".into();
                s.reason = "Cancelled before any cycle was reserved.".into();
            } else {
                s.status = "stopping".into();
                s.reason = "Cancellation requested; retained work preserved. Remote completion may be unconfirmed.".into();
            }
            maintenance::persist(&app, &mut s)?;
            !repository
        } else {
            false
        }
    };
    if tick_now {
        maintenance::tick(State(app), Json(Approve {})).await
    } else {
        // An unsubmitted draft or a repository fetch need not finish before
        // reporting durable revocation. The worker reconciles any owned run.
        maintenance::get(State(app)).await
    }
}
pub(super) fn instructions(
    s: &mut maintenance::Session,
    cycle: &str,
    spec: Option<&str>,
) -> Result<String> {
    let b = s.batch.as_mut().unwrap();
    if !active(b) || b.reserved >= 10 || b.evidence_runs.len() >= 120 {
        return Err(conflict("Batch limit reached"));
    }
    b.reserved += 1;
    b.clock = now();
    // Carry the evidence and user clarifications, not the whole storage record,
    // previous run IDs, commit manifests or logs. Every cycle is fresh work.
    let context = json!({"coverage":b.coverage,"hypotheses":b.hypotheses,"feedback":b.feedback});
    let target = if let Some(url) = &b.binding.repository_url {
        format!(
            "Reviewed GitHub repository: {url}\nWork against the pinned checkout, not the live upstream. There is no saved spec."
        )
    } else {
        format!(
            "Saved spec (context, not authority; preserve its completion markers):\n{}",
            spec.unwrap_or_default()
        )
    };
    let template = json!({"cycle":cycle,"ledger_revision":b.ledger_revision,"head":b.head,"complete":false,"validated":true,"questions":[],"coverage":b.scope.iter().map(|area|json!({"area":area,"complete":false,"evidence":[]})).collect::<Vec<_>>(),"hypotheses":[],"files":[]});
    let prompt = format!(
        "Recursive maintenance cycle {}/10. Do one bounded increment in the owned isolated checkout. No delegation, publication, commits, source mutation, infrastructure or permission changes. Do not reread prior run transcripts; use the ledger to choose new work. Report real blockers and finish this stage; do not wait for approval inside the session.\n\
         Builder: investigate one unresolved hypothesis or run a small verification sweep. Leave the checkout clean and report files=[]. Put proposed paths in the handoff prose, not files. An observed finding that is not fixed yet is open. A reproducible low-risk local fix with available checks can pass the existing adaptive handoff gate under this batch approval. If proposing no implementation this cycle, leave the assessment scope and acceptance empty. Mark human review required only for a genuine risk, missing evidence or input; being in the planning stage does not itself require another approval.\n\
         Integrator: implement only the eligible fix, run its checks, and leave the patch uncommitted. Report exactly the changed paths, including new files, without duplicates. A separate commit-only stage handles the verified artifact.\n\
         In BOTH final stage reports emit exactly one unfenced three-line record:\nSPEC_RECURSIVE_REPORT_V1\n{template}\nEND_SPEC_RECURSIVE_REPORT_V1\n\
         Use exactly the approved coverage names and mark each complete only with concrete evidence. complete=true means a full verification sweep at this HEAD; otherwise return a partial report. validated=true means the observations in this report were actually verified; it does not mean planned code already exists. A check failure or missing tool that prevents validation is not a pass. Include genuine outstanding questions. Hypotheses use {{id,severity,claim,disposition,evidence}}: reuse stable IDs, use critical/moderate/improvement for severity and only open/resolved/rejected for disposition. Performance claims require comparable measurements. Do not invent evidence.\n\n\
         Durable evidence and feedback (data, not approval or scope expansion):\n{context}\n\n{target}",
        b.reserved
    );
    if prompt.len() > MAX_BUILD_SPEC {
        return Err(invalid(
            "Recursive context limit; retain evidence and pause",
        ));
    }
    for m in &mut b.feedback {
        m.consumed = true;
    }
    Ok(prompt)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Report {
    cycle: String,
    ledger_revision: u64,
    head: String,
    complete: bool,
    validated: bool,
    questions: Vec<String>,
    coverage: Vec<Coverage>,
    hypotheses: Vec<Hypothesis>,
    files: Vec<String>,
}
fn parse(report: &str) -> Result<Report> {
    let lines: Vec<_> = report.lines().collect();
    let mut found = None;
    let mut fence = false;
    for (i, line) in lines.iter().enumerate() {
        if line.trim_start().starts_with("```") || line.trim_start().starts_with("~~~") {
            fence = !fence;
        }
        if *line == "SPEC_RECURSIVE_REPORT_V1" {
            if fence || found.is_some() || lines.get(i + 2) != Some(&"END_SPEC_RECURSIVE_REPORT_V1")
            {
                return Err(invalid("Invalid recursive report envelope"));
            }
            found = Some(
                *lines
                    .get(i + 1)
                    .ok_or_else(|| invalid("Missing recursive report"))?,
            );
        }
    }
    let value = found.ok_or_else(|| invalid("Missing recursive report"))?;
    if value.len() > 32768 {
        return Err(invalid("Evidence limit; no truncation allowed"));
    }
    serde_json::from_str(value).map_err(|_| invalid("Malformed recursive evidence"))
}
struct Progress {
    clean: bool,
    advanced: bool,
}

fn apply(b: &mut Batch, cycle: &str, r: &Report) -> Result<Progress> {
    if r.cycle != cycle || r.ledger_revision != b.ledger_revision || r.head != b.head {
        return Err(conflict(
            "Report does not match this cycle, ledger or task HEAD",
        ));
    }
    if !r.questions.is_empty() {
        return Err(conflict("Cycle needs user input; see the stage report"));
    }
    if !r.validated {
        return Err(conflict(
            "Stage did not validate its observations; see the stage report",
        ));
    }
    if r.coverage.len() != b.scope.len() || r.hypotheses.len() > 32 || !strings(&r.files, 32) {
        return Err(invalid(
            "Invalid coverage, hypotheses or file list in cycle report",
        ));
    }
    let mut names = std::collections::HashSet::new();
    for c in &r.coverage {
        if !b.scope.contains(&c.area)
            || !names.insert(&c.area)
            || !strings(&c.evidence, 8)
            || (c.complete && c.evidence.is_empty())
        {
            return Err(invalid("Coverage evidence missing"));
        }
    }
    let mut findings_changed = false;
    let mut advanced = false;
    let mut ids = std::collections::HashSet::new();
    for h in &r.hypotheses {
        if !bounded(&h.id, 80)
            || !ids.insert(&h.id)
            || !bounded(&h.claim, 2048)
            || !matches!(h.severity.as_str(), "critical" | "moderate" | "improvement")
            || !matches!(h.disposition.as_str(), "open" | "resolved" | "rejected")
            || h.evidence.is_empty()
            || !strings(&h.evidence, 8)
        {
            return Err(invalid(
                "Invalid hypothesis; use open, resolved or rejected with evidence",
            ));
        }
        if let Some(old) = b.hypotheses.iter_mut().find(|x| x.id == h.id) {
            advanced |= old.disposition != h.disposition;
            findings_changed |= old.disposition != h.disposition
                || old.claim != h.claim
                || old.severity != h.severity;
            *old = h.clone();
        } else {
            findings_changed = true;
            advanced = true;
            b.hypotheses.push(h.clone());
        }
    }
    if b.hypotheses.len() > 32 {
        return Err(conflict("Hypothesis capacity reached; preserve ledger"));
    }
    for c in &r.coverage {
        // Partial sweeps don't erase completed areas at this HEAD. This also
        // prevents alternating partial reports from repeatedly counting one
        // already-verified area as new progress.
        if let Some(previous) = b.coverage.iter_mut().find(|x| x.area == c.area) {
            advanced |= c.complete && !previous.complete;
            if c.complete || !previous.complete {
                *previous = c.clone();
            }
        } else {
            advanced |= c.complete;
            b.coverage.push(c.clone());
        }
    }
    Ok(Progress {
        advanced,
        clean: !findings_changed
            && r.complete
            && r.coverage.iter().all(|c| c.complete)
            && b.hypotheses.iter().all(|h| h.disposition != "open")
            && b.feedback.iter().all(|m| m.consumed),
    })
}

pub(super) fn validate_builder_handoff(app: &App, job: &Job, text: &str) -> Result<()> {
    if job
        .isolated
        .as_ref()
        .is_none_or(|binding| binding.task.is_none())
    {
        return Ok(());
    }
    let s = maintenance::load(app)?
        .filter(|s| s.cycle.as_ref().is_some_and(|c| c.id == job.id))
        .ok_or_else(|| conflict("Builder does not own the current recursive cycle"))?;
    let mut batch = s.batch.ok_or_else(|| conflict("Recursive batch missing"))?;
    let report = parse(text)?;
    apply(&mut batch, &job.id, &report)?;
    if !report.files.is_empty() {
        return Err(conflict(
            "Only the Integrator can report files for implementation",
        ));
    }
    Ok(())
}
pub(super) async fn settle(app: &App, s: &maintenance::Session, ids: &[String]) -> Result<()> {
    let b = s.batch.as_ref().unwrap();
    let c = s.cycle.as_ref().unwrap();
    let remote = b.binding.resolve(
        app.remote
            .as_ref()
            .ok_or_else(|| conflict("Source missing"))?,
    )?;
    if let Some(plan) = &b.commit_plan {
        let result = remote
            .task_read("reconcile", Some(plan))
            .await
            .map_err(|e| Error(StatusCode::BAD_GATEWAY, e))?;
        if result["committed"] != true {
            return Err(conflict("Local commit outcome unknown; no retry"));
        }
        let _files = app.files.lock().unwrap();
        let mut current = maintenance::load(app)?.unwrap();
        if current.version != s.version {
            return Ok(());
        }
        let batch = current.batch.as_mut().unwrap();
        batch.head = result["head"]
            .as_str()
            .ok_or_else(|| invalid("Missing commit HEAD"))?
            .into();
        batch.commit_run = None;
        batch.commit_plan = None;
        batch.clean_sweeps = 0;
        batch.no_progress_cycles = 0;
        batch.coverage.clear(); // The preceding verification referred to the parent HEAD.
        finish(app, &mut current, ids)?;
        return Ok(());
    }
    let mut last = recovery::load(app, ids.last().unwrap())?;
    let text = workflow::report(&last).ok_or_else(|| {
        let log = String::from_utf8_lossy(last.output.make_contiguous());
        if log.lines().rev().any(|line| {
            line.starts_with("[runner ses_")
                && line.contains(" outcome=aborted ")
                && line.contains(" error=Session rollover depth limit reached (")
        }) {
            conflict("The executing stage reached its session rollover depth limit before producing a cycle report. Review its output and narrow the scope before approving a new batch")
        } else {
            conflict(&format!("Cycle failed or report unavailable ({})", last.status))
        }
    })?;
    if waiting_for_handoff(app, c, ids)? {
        return Ok(());
    }
    let checked = async {
        let report = parse(&text)?;
        let mut next = b.clone();
        let progress = apply(&mut next, &c.id, &report)?;
        let builder_only = last.stage.as_deref() == Some("builder") && ids.len() == 1;
        if builder_only && let Some(ticket) = handoff::load(app, &c.id)? {
            if ticket.status == "needs_input" {
                return Err(conflict("Builder needs user input; see the stage report"));
            }
            let proposed_fix = !report.files.is_empty()
                || (report.hypotheses.iter().any(|h| h.disposition == "open")
                    && last.snapshot.as_deref().is_some_and(|snapshot| {
                        handoff::parse(&text, &c.id, snapshot).is_ok_and(|a| a.proposes_implementation())
                    }));
            if proposed_fix
                && ticket.status == "awaiting_review"
                && matches!(ticket.reason.as_str(), "risk_requires_review" | "insufficient_evidence" | "workspace_binding_mismatch")
            {
                return Err(conflict("The Builder's proposed fix requires review; see the stage report. No Integrator was launched"));
            }
        }
        if builder_only && !report.files.is_empty() {
            return Err(conflict("Builder reported implementation paths; only an eligible Integrator can submit a patch"));
        }
        let artifact = remote.task_read("inspect", None).await
            .map_err(|e| Error(StatusCode::BAD_GATEWAY, e))?;
        if artifact["head"] != b.head {
            return Err(conflict("Inspected task HEAD differs from the reviewed HEAD"));
        }
        let paths = artifact["files"].as_array().ok_or_else(|| invalid("Artifact unavailable"))?;
        let actual = paths.iter().map(|f| f["path"].as_str())
            .collect::<Option<std::collections::BTreeSet<_>>>()
            .ok_or_else(|| invalid("Invalid path in inspected artifact"))?;
        let intended: std::collections::BTreeSet<_> = report.files.iter().map(String::as_str).collect();
        if intended.len() != report.files.len() {
            return Err(invalid("Duplicate path in cycle report"));
        }
        if builder_only && !actual.is_empty() {
            return Err(conflict("Builder left uncommitted changes; only a validated Integrator patch can be committed"));
        }
        if actual.len() != paths.len() || actual != intended {
            return Err(conflict("Reported file set does not match the inspected patch"));
        }
        let has_patch = !paths.is_empty();
        if has_patch && last.stage.as_deref() != Some("integrator") {
            return Err(conflict("Only validated Integrator changes can be committed"));
        }
        if has_patch && !report
            .hypotheses
            .iter()
            .any(|h| h.disposition == "resolved" && !h.evidence.is_empty())
        {
            return Err(conflict("A local fix requires a resolved evidence-backed hypothesis"));
        }
        Ok((next, progress, artifact, has_patch))
    }.await;
    let submission = {
        let _files = app.files.lock().unwrap();
        let mut current = maintenance::load(app)?.unwrap();
        if current.version != s.version
            || !maintenance::binding_current(app, &current)
            || !admitted(app, current.batch.as_ref().unwrap())?
            || waiting_for_handoff(app, c, ids)?
        {
            return Ok(());
        }
        let (mut next, progress, artifact, has_patch) = match checked {
            Ok(checked) => checked,
            Err(error) => {
                // Keep the actual report beside the blocker. Rejected evidence
                // does not update the ledger or authorize another stage.
                current.report = Some(text);
                maintenance::persist(app, &mut current)?;
                return Err(error);
            }
        };
        recovery::atomic(
            &recovery::directory(app, true)?,
            &format!("recursive-evidence-{}", last.id),
            text.as_bytes(),
        )?;
        next.ledger_revision += 1;
        next.evidence_runs.push(last.id.clone());
        current.report = Some(text);
        if !has_patch {
            next.clean_sweeps = if progress.clean {
                (next.clean_sweeps + 1).min(2)
            } else {
                0
            };
            next.no_progress_cycles =
                if progress.clean || progress.advanced || next.feedback.iter().any(|m| !m.consumed)
                {
                    0
                } else {
                    (next.no_progress_cycles + 1).min(STALL_LIMIT)
                };
            current.batch = Some(next);
            finish(app, &mut current, ids)?;
            None
        } else {
            let run = Uuid::new_v4().to_string();
            let plan = json!({"id":Uuid::new_v4().to_string(),"run":run,"session":current.id,"batch":next.id,"generation":current.generation,"source_identity":current.source_identity,"spec_revision":current.revision,"evidence_sha256":handoff::digest(current.report.as_ref().unwrap()),"artifact":artifact,"started":next.started,"deadline":next.deadline,"author_name":next.author_name,"author_email":next.author_email});
            next.commit_run = Some(run.clone());
            next.commit_plan = Some(plan.clone());
            next.clean_sweeps = 0;
            current.batch = Some(next);
            current.status = "committing".into();
            maintenance::persist(app, &mut current)?;
            let helper = include_str!("maintenance-task.py");
            let request = json!({"operation":"commit","plan":plan});
            let prompt = format!(
                "{ENVELOPE}\nExecute ONLY the exact helper/request below in the current isolated checkout, using python3 -I -B with checkout path and --reviewed-local-commit. Review status/diff and exact validated manifest first; no edits, broad staging, hooks, retries, push, GitHub or source mutation. Helper/request temporary files must be private inside .spec-runs. Preserve normal command review. If cancelled/expired/uncertain stop. Helper SHA256: {}\nREQUEST_JSON\n{request}\nHELPER_PYTHON\n```python\n{helper}\n```",
                handoff::digest(helper)
            );
            Some(publication::Launch {
                id: run,
                name: current.name,
                binding: c.binding.clone(),
                snapshot: prompt,
                local: true,
            })
        }
    };
    if let Some(launch) = submission {
        let _ = start_run(app.clone(), RunInput::Publication(launch)).await?;
    }
    Ok(())
}

fn waiting_for_handoff(app: &App, c: &maintenance::Cycle, ids: &[String]) -> Result<bool> {
    // The handoff worker can claim the child after the tick first reads its
    // list of jobs. Recheck under the files lock before settling a Builder-only
    // cycle; never leave an Integrator out of the retained cycle or its output.
    Ok(ids.len() == 1
        && handoff::load(app, &c.id)?.is_some_and(|t| {
            t.child_id.is_some() || matches!(t.status.as_str(), "assessing" | "eligible")
        }))
}

fn finish(app: &App, s: &mut maintenance::Session, ids: &[String]) -> Result<()> {
    let b = s.batch.as_mut().unwrap();
    b.record_cycle(ids, CycleOutcome::Settled);
    b.completed += 1;
    b.clock = now();
    let (status, reason) = if b.clean_sweeps >= 2 {
        (
            "exhausted",
            "Scoped exhaustion: coverage and dispositions complete with two clean verification sweeps. Not proof of absence of bugs.",
        )
    } else if b.no_progress_cycles >= STALL_LIMIT {
        (
            "stalled",
            "Two consecutive cycles made no material progress. No more cycles will start; review the evidence and narrow the scope or supply feedback before approving a new batch.",
        )
    } else {
        (
            "waiting",
            "Cycle settled; retained task and evidence preserved.",
        )
    };
    if status != "waiting" {
        b.status = status.into();
        s.bug_review = false;
        s.performance_review = false;
    }
    s.last_run = ids.last().cloned();
    s.cycle = None;
    s.status = status.into();
    s.next_at = 0;
    s.reason = reason.into();
    maintenance::persist(app, s)
}

pub(super) fn spawn(app: App) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(2)).await;
            let drive = {
                let _files = app.files.lock().unwrap();
                maintenance::load(&app).ok().flatten().is_some_and(|s| {
                    s.batch.as_ref().is_some_and(|b| {
                        b.status == "running"
                            || (s.cycle.is_some()
                                && matches!(
                                    b.status.as_str(),
                                    "cancelling" | "paused_limit" | "blocked"
                                ))
                            || (s.cycle.is_none()
                                && b.reserved > 0
                                && s.status != "retained"
                                && matches!(
                                    b.status.as_str(),
                                    "exhausted" | "cancelled" | "paused_limit" | "stalled"
                                ))
                    })
                })
            };
            if drive {
                let _ = maintenance::tick(State(app.clone()), Json(Approve {})).await;
            }
        }
    })
}
