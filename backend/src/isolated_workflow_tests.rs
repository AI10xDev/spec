use super::*;

#[tokio::test]
async fn isolated_repository_probe_excludes_private_checkouts_but_not_source_edits() {
    let home = tempfile::tempdir().unwrap();
    let mut remote = remote_fixture(home.path(), &home.path().join("unused"));
    let repo = home.path().join("repository");
    fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    remote.directory = repo.display().to_string();
    let artifacts = repo.join(".spec-isolated/cycle");
    fs::create_dir_all(&artifacts).unwrap();
    fs::write(artifacts.join("private-result"), "fixture").unwrap();
    assert!(!remote.repository_status().await.unwrap().dirty);
    fs::write(repo.join("source.txt"), "changed").unwrap();
    assert!(remote.repository_status().await.unwrap().dirty);
}

fn git(root: &FsPath, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .args([
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
        ])
        .args(args)
        .current_dir(root)
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    String::from_utf8(out.stdout).unwrap().trim().into()
}

fn isolated_fixture(root: &FsPath) -> App {
    let state = fixture(root);
    git(root, &["init", "-q"]);
    fs::write(root.join("source.txt"), "committed\n").unwrap();
    git(root, &["add", "source.txt"]);
    git(root, &["commit", "-qm", "fixture"]);
    state
}

async fn isolated_start(state: &App, mode: &str) -> String {
    let response = request(
        state.clone(),
        "POST",
        "/api/isolated-runs",
        body!({"name":"a.md", "revision":read(&state.root, "a.md").ok().unwrap().revision,
            "handoff_mode":mode}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    json(response).await["id"].as_str().unwrap().into()
}

fn bound(state: &App, id: &str) -> (Job, Remote) {
    let job = recovery::load(state, id).ok().unwrap();
    let remote = run_binding::remote(state, &job).ok().unwrap();
    (job, remote)
}

#[tokio::test]
async fn isolated_restart_logs_continuation_and_approval_keep_the_checkout() {
    let root = tempfile::tempdir().unwrap();
    let state = isolated_fixture(root.path());
    fs::write(root.path().join("source.txt"), "unrelated dirty work\n").unwrap();
    let id = isolated_start(&state, "manual").await;
    let output = finished(&state, &id).await;
    assert_eq!(output["status"], "completed", "{output}");
    assert_eq!(output["approvable"], true);
    let (parent, remote) = bound(&state, &id);
    assert_eq!(
        fs::read_to_string(FsPath::new(&remote.directory).join("source.txt")).unwrap(),
        "committed\n"
    );
    assert!(git(FsPath::new(&remote.directory), &["remote"]).is_empty());
    assert!(
        !FsPath::new(&remote.directory)
            .join(".bash_aliases")
            .exists()
    );
    assert_eq!(
        fs::read_to_string(root.path().join("source.txt")).unwrap(),
        "unrelated dirty work\n"
    );
    let mut fresh = app(root.path());
    fresh.remote = state.remote.clone();
    let log =
        json(request(fresh.clone(), "GET", "/api/files/a.md/run/log", Value::Null).await).await;
    assert_eq!(log["status"], "completed", "{log}");
    let revised = followup(&fresh, &id, "Explore without publication").await;
    assert_eq!(finished(&fresh, &revised).await["status"], "completed");
    assert_eq!(bound(&fresh, &revised).0.isolated, parent.isolated);
    let response = request(
        fresh.clone(),
        "POST",
        &format!("/api/runs/{revised}/approve"),
        body!({}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let child = json(response).await["id"].as_str().unwrap().to_owned();
    assert_eq!(finished(&fresh, &child).await["stage"], "integrator");
    assert_eq!(bound(&fresh, &child).0.isolated, parent.isolated);
    let next = isolated_start(&fresh, "manual").await;
    assert_eq!(finished(&fresh, &next).await["status"], "completed");
    let historical = json(
        request(
            fresh.clone(),
            "GET",
            &format!("/api/files/a.md/retained-runs/{id}/log"),
            Value::Null,
        )
        .await,
    )
    .await;
    assert_eq!(historical["id"], id);
    let analysis = json(
        request(
            fresh,
            "POST",
            "/api/analytics",
            body!({"name":"a.md", "runId":id}),
        )
        .await,
    )
    .await;
    assert_eq!(analysis["report"]["id"], id);
}

#[tokio::test]
async fn isolated_stop_after_detach_and_restart_uses_bound_remote() {
    let root = tempfile::tempdir().unwrap();
    let state = isolated_fixture(root.path());
    fs::write(root.path().join("wait"), "").unwrap();
    let id = isolated_start(&state, "manual").await;
    wait_for_file(&root.path().join("entered")).await;
    detach_and_wait(&state).await;
    let mut fresh = app(root.path());
    fresh.remote = state.remote.clone();
    let status = json(
        request(
            fresh.clone(),
            "GET",
            &format!("/api/runs/{id}"),
            Value::Null,
        )
        .await,
    )
    .await;
    assert_eq!(status["recoverable"], true);
    let response = request(
        fresh.clone(),
        "POST",
        "/api/runs",
        body!({"name":"a.md", "revision":read(&fresh.root, "a.md").ok().unwrap().revision}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CONFLICT);
    let response = request(
        fresh.clone(),
        "POST",
        &format!("/api/runs/{id}/cancel"),
        body!({}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let stopped = finished(&fresh, &id).await;
    assert_eq!(stopped["status"], "cancelled", "{stopped}");
    assert!(queued_builds::stopped(&fresh, &id).ok().unwrap());
    assert_eq!(
        fs::read_to_string(root.path().join("launches")).unwrap(),
        "builder\n"
    );
}

#[tokio::test]
async fn isolated_adaptive_handoff_uses_checkout_assessment_and_rejects_queue() {
    let root = tempfile::tempdir().unwrap();
    let state = isolated_fixture(root.path());
    fs::write(root.path().join("adaptive-fixture"), "{}").unwrap();
    let id = isolated_start(&state, "adaptive").await;
    assert_eq!(finished(&state, &id).await["status"], "completed");
    let response = request(
        state.clone(),
        "POST",
        &format!("/api/runs/{id}/queued-build"),
        body!({"name":"a.md", "revision":read(&state.root, "a.md").ok().unwrap().revision}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CONFLICT);
    handoff::dispatch(&state).await.ok().unwrap();
    let ticket = handoff::load(&state, &id).ok().unwrap().unwrap();
    let child = ticket
        .child_id
        .expect("checkout-bound assessment must qualify");
    assert_eq!(finished(&state, &child).await["status"], "completed");
    assert_eq!(
        bound(&state, &id).0.isolated,
        bound(&state, &child).0.isolated
    );
}

#[test]
fn isolated_binding_legacy_records_and_invalid_metadata_fail_closed() {
    let root = tempfile::tempdir().unwrap();
    let state = isolated_fixture(root.path());
    let mut job = persisted_job(
        &Uuid::new_v4().to_string(),
        state.remote.as_ref().unwrap().identity(),
        true,
    );
    let legacy = serde_json::to_value(&job).unwrap();
    assert!(legacy.get("isolated").is_none());
    assert!(
        serde_json::from_value::<Job>(legacy)
            .unwrap()
            .isolated
            .is_none()
    );
    let binding = run_binding::Isolated::new(state.remote.as_ref().unwrap());
    job.remote_identity = binding
        .resolve(state.remote.as_ref().unwrap())
        .ok()
        .unwrap()
        .identity();
    job.isolated = Some(binding.clone());
    job.stage = Some("builder".into());
    job.snapshot = Some("fixture".into());
    recovery::persist(&state, &job).ok().unwrap();
    let saved = recovery::load(&state, &job.id).ok().unwrap();
    assert_eq!(saved.isolated, job.isolated);
    assert!(run_binding::remote(&state, &saved).is_ok());
    let mut changed = state.clone();
    changed.remote.as_mut().unwrap().target = "different-host".into();
    assert!(run_binding::remote(&changed, &saved).is_err());
    job.remote_identity = state.remote.as_ref().unwrap().identity();
    assert!(run_binding::remote(&state, &job).is_err());
    for key in ["version", "checkout_id", "source_identity"] {
        let mut value = serde_json::to_value(&binding).unwrap();
        value[key] = if key == "version" {
            body!(2)
        } else {
            body!("../../escape")
        };
        let invalid: run_binding::Isolated = serde_json::from_value(value).unwrap();
        assert!(invalid.resolve(state.remote.as_ref().unwrap()).is_err());
    }
    job.optimization = true;
    assert!(run_binding::validate(&job).is_err());
}

async fn transport(
    source: &Remote,
    checkout: Option<&str>,
) -> (tokio::process::Child, tokio::process::ChildStdin, String) {
    let id = Uuid::new_v4().to_string();
    let mut command = match checkout {
        Some(checkout) => {
            source.isolated_workflow_command(7, &id, "a.md", "", 0, "builder", 0, checkout, 0)
        }
        None => source.workflow_command(7, &id, "a.md", "", 0, "builder", 0, 0),
    };
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    input.write_all(b"fixture").await.unwrap();
    (child, input, id)
}

async fn rejected(source: &Remote, checkout: Option<&str>) {
    let (child, input, _) = transport(source, checkout).await;
    let output = tokio::time::timeout(Duration::from_secs(8), child.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    drop(input);
    assert_eq!(output.status.code(), Some(125), "{output:?}");
}

#[tokio::test]
async fn isolated_source_lock_blocks_both_directions_across_source_aliases() {
    for isolated_first in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let state = isolated_fixture(root.path());
        let source = state.remote.as_ref().unwrap();
        fs::write(root.path().join("wait"), "").unwrap();
        let binding = run_binding::Isolated::new(source);
        let other_binding = run_binding::Isolated::new(source);
        let (child, input, id) =
            transport(source, isolated_first.then_some(binding.checkout_id())).await;
        wait_for_file(&root.path().join("entered")).await;
        let subdir = root.path().join("subdir");
        fs::create_dir(&subdir).unwrap();
        let mut alias = source.clone();
        alias.directory = subdir.display().to_string();
        if isolated_first {
            rejected(&alias, None).await;
            rejected(&alias, Some(other_binding.checkout_id())).await;
        } else {
            rejected(&alias, Some(other_binding.checkout_id())).await;
        }
        let remote = if isolated_first {
            binding.resolve(source).ok().unwrap()
        } else {
            source.clone()
        };
        remote.snapshot(&id, true, "a.md").await.unwrap();
        let output = tokio::time::timeout(Duration::from_secs(8), child.wait_with_output())
            .await
            .unwrap()
            .unwrap();
        drop(input);
        assert_eq!(output.status.code(), Some(130), "{output:?}");
    }
}

#[tokio::test]
async fn isolated_unknown_registry_survives_lock_loss_and_blocks_admission() {
    let root = tempfile::tempdir().unwrap();
    let state = isolated_fixture(root.path());
    let source = state.remote.as_ref().unwrap();
    let registry = root.path().join(".git/spec-harness");
    fs::create_dir(&registry).unwrap();
    fs::set_permissions(&registry, fs::Permissions::from_mode(0o700)).unwrap();
    let pointer = registry.join(format!("run-{}", Uuid::new_v4()));
    fs::write(
        &pointer,
        format!(
            "{}\0isolated\0",
            root.path().join("missing-child").display()
        ),
    )
    .unwrap();
    fs::set_permissions(&pointer, fs::Permissions::from_mode(0o600)).unwrap();
    rejected(source, None).await;
    let binding = run_binding::Isolated::new(source);
    rejected(source, Some(binding.checkout_id())).await;
    assert!(pointer.exists());
    assert!(!root.path().join("launches").exists());
}

#[tokio::test]
async fn isolated_symlink_setup_and_changed_source_base_are_rejected() {
    let root = tempfile::tempdir().unwrap();
    let state = isolated_fixture(root.path());
    let source = state.remote.as_ref().unwrap();
    let outside = tempfile::tempdir().unwrap();
    symlink(outside.path(), root.path().join(".spec-isolated")).unwrap();
    let binding = run_binding::Isolated::new(source);
    rejected(source, Some(binding.checkout_id())).await;
    assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
    fs::remove_file(root.path().join(".spec-isolated")).unwrap();
    let id = isolated_start(&state, "manual").await;
    assert_eq!(finished(&state, &id).await["status"], "completed");
    let (job, _) = bound(&state, &id);
    fs::write(root.path().join("source.txt"), "advanced\n").unwrap();
    git(root.path(), &["add", "source.txt"]);
    git(root.path(), &["commit", "-qm", "advance"]);
    rejected(source, Some(job.isolated.unwrap().checkout_id())).await;
    assert_eq!(
        fs::read_to_string(root.path().join("launches")).unwrap(),
        "builder\n"
    );
}

#[tokio::test]
async fn isolated_symlink_source_is_recoverable_but_replaced_checkout_is_not() {
    let root = tempfile::tempdir().unwrap();
    let alias_parent = tempfile::tempdir().unwrap();
    let mut state = isolated_fixture(root.path());
    let alias = alias_parent.path().join("source");
    symlink(root.path(), &alias).unwrap();
    state.remote.as_mut().unwrap().directory = alias.display().to_string();
    let id = isolated_start(&state, "manual").await;
    assert_eq!(finished(&state, &id).await["status"], "completed");
    let child = followup(&state, &id, "Review same clone").await;
    assert_eq!(finished(&state, &child).await["status"], "completed");
    let (_, remote) = bound(&state, &child);
    let directory = FsPath::new(&remote.directory);
    let moved = directory.with_extension("moved");
    fs::rename(directory, &moved).unwrap();
    symlink(&moved, directory).unwrap();
    assert!(remote.snapshot(&child, false, "a.md").await.is_err());
    assert!(remote.snapshot(&child, true, "a.md").await.is_err());
    assert!(remote.build_result(&child, "a.md").await.is_err());
    assert!(remote.session_id(&child, "a.md").await.is_err());
}

#[tokio::test]
async fn isolated_incomplete_setup_and_configuration_changes_never_fall_back() {
    let root = tempfile::tempdir().unwrap();
    let state = isolated_fixture(root.path());
    let source = state.remote.as_ref().unwrap();
    let binding = run_binding::Isolated::new(source);
    let directory = binding.resolve(source).ok().unwrap().directory;
    fs::create_dir_all(&directory).unwrap();
    for path in [
        FsPath::new(&directory),
        FsPath::new(&directory).parent().unwrap(),
    ] {
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }
    rejected(source, Some(binding.checkout_id())).await;
    assert!(!root.path().join("launches").exists());
    let id = isolated_start(&state, "manual").await;
    assert_eq!(finished(&state, &id).await["status"], "completed");
    let mut job = recovery::load(&state, &id).ok().unwrap();
    job.recover = true; // interrupted local checkpoint / unconfirmed child
    job.status = "unknown".into();
    recovery::persist(&state, &job).ok().unwrap();
    let mut fresh = app(root.path());
    fresh.remote = state.remote.clone();
    fresh.remote.as_mut().unwrap().target = "changed".into();
    let output = json(
        request(
            fresh.clone(),
            "GET",
            &format!("/api/runs/{id}"),
            Value::Null,
        )
        .await,
    )
    .await;
    assert_eq!(output["recoverable"], true);
    assert!(
        output["status"]
            .as_str()
            .unwrap()
            .starts_with("unavailable")
    );
    assert_eq!(
        request(
            fresh.clone(),
            "POST",
            &format!("/api/runs/{id}/cancel"),
            body!({})
        )
        .await
        .status(),
        StatusCode::BAD_GATEWAY
    );
    assert!(queued_builds::stopped(&fresh, &id).ok().unwrap());
    assert_eq!(
        fs::read_to_string(root.path().join("launches")).unwrap(),
        "builder\n"
    );
}
