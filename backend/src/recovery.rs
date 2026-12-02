use super::*;
use std::{collections::HashMap, os::unix::fs::MetadataExt};

// VecDeque bytes use up to four JSON bytes each; snapshot, result and handoff
// strings can each expand sixfold through JSON escaping.
const MAX_RECORD: usize = MAX_OUTPUT * 4 + 192 * 1024 + MAX_BUILD_SPEC * 6 * 3;

#[derive(Default)]
pub(super) struct RunGates(Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>);

pub(super) async fn run_gate(app: &App, id: &str) -> tokio::sync::OwnedMutexGuard<()> {
    let gate = {
        let mut gates = app.recovery_runs.0.lock().unwrap();
        // Keep gates with holders or waiters, without retaining every historical ID.
        gates.retain(|_, gate| Arc::strong_count(gate) > 1);
        gates.entry(id.to_owned()).or_default().clone()
    };
    gate.lock_owned().await
}

pub(super) fn valid_id(id: &str) -> Result<()> {
    if !Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id) {
        return Err(invalid("Invalid run ID"));
    }
    Ok(())
}

// Anchor all subsequent access to the opened directory, not a re-resolved path.
// The workspace is already protected by the server's exclusive lock.
pub(super) fn directory(app: &App, create: bool) -> Result<File> {
    let path = app.root.join(if app.performance {
        ".performance-output"
    } else {
        ".spec-output"
    });
    if create {
        match fs::DirBuilder::new().mode(0o700).create(&path) {
            Ok(()) => {
                File::open(&app.root)?.sync_all()?;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.into()),
        }
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_DIRECTORY | nix::libc::O_NOFOLLOW)
        .open(path)?;
    private(&file.metadata()?, true)?;
    Ok(file)
}

fn private(metadata: &fs::Metadata, directory: bool) -> Result<()> {
    if metadata.uid() != unsafe { nix::libc::geteuid() }
        || metadata.permissions().mode() & 0o777 != if directory { 0o700 } else { 0o600 }
        || (!directory && (!metadata.is_file() || metadata.nlink() != 1))
    {
        return Err(Error(StatusCode::INTERNAL_SERVER_ERROR,
            "Run storage must be owned, private (0700 directory, 0600 regular files), and not linked".into()));
    }
    Ok(())
}

fn path(directory: &File, name: &str) -> PathBuf {
    use std::os::fd::AsRawFd;
    PathBuf::from(format!("/proc/self/fd/{}", directory.as_raw_fd())).join(name)
}

pub(super) fn bytes(directory: &File, name: &str, limit: usize) -> Result<Vec<u8>> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK)
        .open(path(directory, name))?;
    let metadata = file.metadata()?;
    private(&metadata, false)?;
    if metadata.len() > limit as u64 {
        return Err(invalid("Run record exceeds size limit"));
    }
    let mut bytes = Vec::new();
    file.take((limit + 1) as u64).read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(invalid("Run record exceeds size limit"));
    }
    Ok(bytes)
}

pub(super) fn atomic(directory: &File, name: &str, bytes: &[u8]) -> Result<()> {
    // Refuse unsafe pre-existing destinations rather than silently repairing them.
    match fs::symlink_metadata(path(directory, name)) {
        Ok(metadata) => private(&metadata, false)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    let mut temp = tempfile::NamedTempFile::new_in(path(directory, ""))?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    temp.persist(path(directory, name))
        .map_err(|e| Error::from(e.error))?;
    directory.sync_all()?;
    Ok(())
}

pub(super) fn persist(app: &App, job: &Job) -> Result<()> {
    valid_id(&job.id)?;
    let directory = directory(app, true)?;
    let data = serde_json::to_vec(job)
        .map_err(|e| Error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if data.len() > MAX_RECORD {
        return Err(invalid("Run record exceeds size limit"));
    }
    atomic(&directory, &format!("{}.json", job.id), &data)?;
    // SQLite is a rebuildable index. Its availability must never prevent run
    // admission or cancellation after the authoritative JSON was committed.
    memory::schedule(app, job);
    Ok(())
}

fn latest_name(app: &App, name: &str, optimization: bool) -> String {
    if app.performance {
        "latest-performance".into()
    } else if optimization {
        "latest-optimization".into()
    } else {
        // Preserve the pointer names of existing regular-file runs.
        format!("latest-{:x}", Sha256::digest(name.as_bytes()))
    }
}

pub(super) fn set_latest(app: &App, job: &Job) -> Result<()> {
    atomic(
        &directory(app, true)?,
        &latest_name(app, &job.name, job.optimization),
        job.id.as_bytes(),
    )
}

pub(super) fn latest(app: &App, name: &str) -> Result<Option<String>> {
    latest_run(app, name, false)
}

pub(super) fn latest_optimization(app: &App) -> Result<Option<String>> {
    latest_run(app, "optimization", true)
}

fn latest_run(app: &App, name: &str, optimization: bool) -> Result<Option<String>> {
    validate(name)?;
    let result = (|| {
        bytes(
            &directory(app, false)?,
            &latest_name(app, name, optimization),
            36,
        )
    })();
    let data = match result {
        Ok(data) => data,
        Err(Error(StatusCode::NOT_FOUND, _)) => return Ok(None),
        Err(e) => return Err(e),
    };
    let id = String::from_utf8(data).map_err(|_| invalid("Invalid latest run record"))?;
    valid_id(&id)?;
    let job = load(app, &id).map_err(|e| {
        Error(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Latest run record could not be read: {}", e.1),
        )
    })?;
    if job.name != name {
        return Err(invalid("Latest run filename mismatch"));
    }
    if job.optimization != optimization {
        return Err(invalid("Latest run kind mismatch"));
    }
    Ok(Some(id))
}

pub(super) fn load(app: &App, id: &str) -> Result<Job> {
    valid_id(id)?;
    let data = bytes(&directory(app, false)?, &format!("{id}.json"), MAX_RECORD)?;
    let mut job: Job =
        serde_json::from_slice(&data).map_err(|e| invalid(&format!("Invalid run record: {e}")))?;
    validate(&job.name)?;
    if job.id != id
        || job.output.len() > MAX_OUTPUT
        || job.status.len() > 8192
        || job.remote_identity.len() != 64
        || !job.remote_identity.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(invalid("Invalid run record"));
    }
    workflow::validate(&job)?;
    // Never trust staged completion without the durable private result.
    if job.stage.is_some() && job.status == "completed" && job.build_result.is_none() {
        job.recover = true;
    }
    if job.recover {
        job.status = "detached (backend restarted)".into();
    }
    Ok(job)
}

pub(super) fn initialize(app: &App) -> Result<()> {
    let mut initialized = app.recovered.lock().unwrap();
    if *initialized {
        return Ok(());
    }
    let directory = match directory(app, false) {
        Ok(dir) => dir,
        Err(Error(StatusCode::NOT_FOUND, _)) => {
            *initialized = true;
            return Ok(());
        }
        Err(e) => return Err(e),
    };
    let mut pending = Vec::new();
    for entry in fs::read_dir(path(&directory, ""))? {
        let entry = entry?;
        let filename = entry.file_name();
        let Some(id) = filename
            .to_str()
            .and_then(|name| name.strip_suffix(".json"))
        else {
            continue;
        };
        let job = load(app, id)?;
        if job.recover {
            if pending.len() >= 32 {
                return Err(invalid("Too many unresolved persisted runs"));
            }
            pending.push(job);
        }
    }
    let mut jobs = app.jobs.lock().unwrap();
    for job in pending {
        if !jobs.iter().any(|existing| existing.id == job.id) {
            jobs.push(job);
        }
    }
    *initialized = true;
    Ok(())
}

// Keep restoration and the caller's state capture atomic with cache eviction.
pub(super) fn restore<'a>(app: &'a App, id: &str) -> Result<std::sync::MutexGuard<'a, Vec<Job>>> {
    valid_id(id)?;
    let mut jobs = app.jobs.lock().unwrap();
    if !jobs.iter().any(|job| job.id == id) {
        let job = load(app, id)?;
        if jobs.len() >= 32
            && let Some(index) = jobs.iter().position(|job| !job.recover && !job.attached)
        {
            jobs.remove(index);
        }
        jobs.push(job);
    }
    Ok(jobs)
}

pub(super) fn checkpoint(app: &App, id: &str) {
    let mut jobs = app.jobs.lock().unwrap();
    if let Some(job) = jobs.iter_mut().find(|job| job.id == id)
        && job.dirty
    {
        if !app.performance {
            let bytes: Vec<_> = job.output.iter().copied().collect();
            memory::capture(job, &bytes, job.truncated);
        }
        match persist(app, job) {
            Ok(()) => {
                job.dirty = false;
                job.persistence_error = None;
            }
            Err(e) => {
                eprintln!("Run {id} persistence: {}", e.1);
                job.persistence_error = Some(e.1);
            }
        }
    }
}

pub(super) async fn refresh(app: &App, id: &str, cancel: bool) -> Result<()> {
    // Serialize network reads through publication for this run only. Admission,
    // attached streams and cancellation of other runs never wait on its remote IO.
    let _guard = run_gate(app, id).await;
    refresh_locked(app, id, cancel).await
}

// Caller holds this run's gate, including when finalizing its SSH attachment.
pub(super) async fn refresh_locked(app: &App, id: &str, cancel: bool) -> Result<()> {
    let retry = app
        .jobs
        .lock()
        .unwrap()
        .iter()
        .any(|job| job.id == id && job.persistence_error.is_some());
    if retry {
        checkpoint(app, id);
    }
    let (identity, name, stage) = {
        let mut jobs = app.jobs.lock().unwrap();
        let Some(job) = jobs.iter_mut().find(|job| job.id == id) else {
            // A resolved run may have been evicted while this refresh was queued.
            return Ok(());
        };
        if let Some(error) = &job.persistence_error {
            return Err(Error(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Run persistence failed: {error}"),
            ));
        }
        if job.attached && job.stop.is_closed() {
            // Losing local control says nothing about remote completion. Preserve
            // verified terminal evidence; otherwise recover through a snapshot.
            job.attached = false;
            if job.recover {
                job.status = "detached (local control closed)".into();
            }
            job.dirty = true;
            match persist(app, job) {
                Ok(()) => {
                    job.dirty = false;
                    job.persistence_error = None;
                }
                Err(error) => {
                    job.persistence_error = Some(error.1.clone());
                    return Err(error);
                }
            }
        }
        if job.attached || !job.recover {
            return Ok(());
        }
        (
            job.remote_identity.clone(),
            job.name.clone(),
            job.stage.clone(),
        )
    };
    let remote = app.remote_for_identity(&identity);
    let mut snapshot = match &remote {
        Some(remote) if remote.identity() == identity => remote.snapshot(id, cancel, &name).await,
        _ => Err("remote configuration does not match the saved run".into()),
    };
    if cancel && let Err(error) = &snapshot {
        return Err(Error(StatusCode::BAD_GATEWAY, error.clone()));
    }
    let result = if let (Some(remote), Ok((status, _, _))) = (&remote, &mut snapshot) {
        workflow::result(remote, id, &name, stage.as_deref(), status).await
    } else {
        None
    };
    // Session metadata is optional: an absent capture must not obscure verified
    // terminal status or prevent recovery of builds from older launchers.
    let observed_at = memory::now();
    let needs_session = app.jobs.lock().unwrap().iter().any(|job| {
        job.id == id
            && !app.performance
            && !job.repository_save
            && !job.optimization
            && job
                .memory
                .as_ref()
                .is_some_and(|memory| memory.session_id.is_none())
    });
    let session_id = if needs_session
        && snapshot
            .as_ref()
            .is_ok_and(|(status, _, _)| status != "running" && !status.starts_with("unknown"))
    {
        match &remote {
            Some(remote) => remote.session_id(id, &name).await.ok(),
            None => None,
        }
    } else {
        None
    };
    let mut jobs = app.jobs.lock().unwrap();
    let Some(job) = jobs.iter_mut().find(|job| job.id == id) else {
        return Ok(());
    };
    if job.attached || !job.recover || job.remote_identity != identity {
        return Ok(());
    }
    let before = (
        job.status.clone(),
        job.output.clone(),
        job.truncated,
        job.recover,
    );
    match snapshot {
        Ok((status, bytes, truncated)) => {
            if let Some(result) = result {
                job.build_result = Some(result);
                job.dirty = true;
            }
            if !app.performance {
                memory::capture(job, &bytes, truncated);
            }
            job.recover = status == "running" || status.starts_with("unknown");
            job.status = status;
            job.output = bytes.into();
            job.truncated = truncated;
            if let Some(memory) = &mut job.memory {
                if !job.recover && memory.finished_at.is_none() {
                    memory.finished_at = Some(observed_at);
                    job.dirty = true;
                }
                if session_id.is_some() {
                    memory.session_id = session_id;
                    job.dirty = true;
                }
            }
        }
        Err(error) => job.status = format!("unavailable ({error})"),
    }
    if before
        != (
            job.status.clone(),
            job.output.clone(),
            job.truncated,
            job.recover,
        )
        || job.dirty
    {
        job.dirty = true;
        match persist(app, job) {
            Ok(()) => {
                job.dirty = false;
                job.persistence_error = None;
            }
            Err(error) => {
                job.persistence_error = Some(error.1.clone());
                return Err(error);
            }
        }
    }
    Ok(())
}
