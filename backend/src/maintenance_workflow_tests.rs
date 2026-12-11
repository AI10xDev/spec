use super::*;
#[path = "publication_workflow_tests.rs"]
mod publication_workflow_tests;
#[path = "recursive_workflow_tests.rs"]
mod recursive_workflow_tests;

fn maintenance_fixture(root: &FsPath) -> App {
    let state = fixture(root);
    for args in [
        vec!["init", "-q"],
        vec!["add", "a.md"],
        vec![
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-qm",
            "base",
        ],
    ] {
        assert!(
            std::process::Command::new("git")
                .args(args)
                .current_dir(root)
                .status()
                .unwrap()
                .success()
        );
    }
    state
}
async fn view(a: &App) -> Value {
    json(request(a.clone(), "GET", "/api/maintenance/sessions", Value::Null).await).await
}
async fn modes(a: &App, bugs: bool, perf: bool) {
    let v = view(a).await;
    let response = request(
        a.clone(),
        "PUT",
        "/api/maintenance/sessions",
        body!({
            "version":v["session"]["version"].as_u64().unwrap_or(0), "name":"a.md",
            "revision":read(&a.root,"a.md").ok().unwrap().revision,
            "bug_review":bugs,"performance_review":perf,"interval_seconds":60
        }),
    )
    .await;
    assert_eq!(
        response.status(),
        StatusCode::OK,
        "{}",
        json(response).await
    );
}
async fn tick(a: &App) {
    let response = request(a.clone(), "POST", "/api/maintenance/tick", body!({})).await;
    assert_eq!(
        response.status(),
        StatusCode::OK,
        "{}",
        json(response).await
    );
}

#[tokio::test]
async fn maintenance_stop_reconciles_after_restart_despite_future_backoff() {
    let dir = tempfile::tempdir().unwrap();
    let a = maintenance_fixture(dir.path());
    modes(&a, true, false).await;
    tick(&a).await;
    let id = view(&a).await["session"]["cycle"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(finished(&a, &id).await["status"], "completed");
    let mut s = maintenance::load(&a).ok().unwrap().unwrap();
    s.next_at = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 3600;
    s.failures = 6;
    maintenance::persist(&a, &mut s).ok().unwrap();
    modes(&a, false, false).await;
    let mut restarted = app(dir.path());
    restarted.remote = a.remote.clone();
    tick(&restarted).await;
    let v = view(&restarted).await;
    assert_eq!(v["session"]["status"], "off");
    assert!(v["session"]["cycle"].is_null());
    assert!(
        !dir.path()
            .join(".git/spec-harness/maintenance-owner.json")
            .exists()
    );
    assert_eq!(
        fs::read_to_string(dir.path().join("launches")).unwrap(),
        "builder\n"
    );
}

#[tokio::test]
async fn maintenance_future_gap_still_blocks_new_cycle_admission() {
    let dir = tempfile::tempdir().unwrap();
    let a = maintenance_fixture(dir.path());
    modes(&a, true, false).await;
    let mut s = maintenance::load(&a).ok().unwrap().unwrap();
    s.next_at = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 3600;
    maintenance::persist(&a, &mut s).ok().unwrap();
    tick(&a).await;
    assert!(view(&a).await["session"]["cycle"].is_null());
    assert!(!dir.path().join("launches").exists());
}

#[tokio::test]
async fn maintenance_duplicate_ticks_stop_and_restart_cancel_only_owned_work() {
    let dir = tempfile::tempdir().unwrap();
    let a = maintenance_fixture(dir.path());
    fs::write(dir.path().join("wait"), "").unwrap();
    modes(&a, true, false).await;
    tokio::join!(tick(&a), tick(&a));
    wait_for_file(&dir.path().join("entered")).await;
    assert_eq!(
        fs::read_to_string(dir.path().join("launches")).unwrap(),
        "builder\n"
    );
    let id = view(&a).await["session"]["cycle"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let ordinary = request(
        a.clone(),
        "POST",
        "/api/runs",
        body!({"name":"a.md", "revision":read(&a.root,"a.md").ok().unwrap().revision}),
    )
    .await;
    assert_eq!(ordinary.status(), StatusCode::CONFLICT);
    modes(&a, false, false).await;
    assert_eq!(finished(&a, &id).await["status"], "cancelled");
    let mut b = app(dir.path());
    b.remote = a.remote.clone();
    tick(&b).await;
    tick(&b).await;
    let v = view(&b).await;
    assert_eq!(v["session"]["status"], "off");
    assert!(v["session"]["cycle"].is_null());
    assert_eq!(
        fs::read_to_string(dir.path().join("launches")).unwrap(),
        "builder\n"
    );
    assert_eq!(
        fs::read_to_string(dir.path().join("a.md")).unwrap(),
        "Original immutable spec\n"
    );
}

#[tokio::test]
async fn maintenance_eligible_local_implementation_stops_at_review_not_publication() {
    let dir = tempfile::tempdir().unwrap();
    let a = maintenance_fixture(dir.path());
    fs::write(dir.path().join("adaptive-fixture"), "{}").unwrap();
    modes(&a, true, true).await;
    tick(&a).await;
    let id = view(&a).await["session"]["cycle"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(finished(&a, &id).await["status"], "completed");
    let document = read(&a.root, "a.md").ok().unwrap();
    save(
        &a,
        "a.md",
        Save {
            content: document.content,
            revision: Some(document.revision),
        },
    )
    .ok()
    .unwrap();
    // Saving identical source text must not revoke a generated cycle snapshot.
    assert_eq!(
        handoff::load(&a, &id).ok().unwrap().unwrap().status,
        "assessing"
    );
    handoff::dispatch(&a).await.ok().unwrap();
    let child = handoff::load(&a, &id)
        .ok()
        .unwrap()
        .unwrap()
        .child_id
        .unwrap();
    assert_eq!(finished(&a, &child).await["stage"], "integrator");
    tick(&a).await;
    assert_eq!(view(&a).await["session"]["status"], "review_required");
    tick(&a).await;
    assert_eq!(
        fs::read_to_string(dir.path().join("launches")).unwrap(),
        "builder\nintegrator\n"
    );
    assert_eq!(view(&a).await["publication"], "per_milestone_review");
}

#[tokio::test]
async fn maintenance_no_change_requires_clean_checkout_and_schedules_without_empty_commit() {
    let dir = tempfile::tempdir().unwrap();
    let a = maintenance_fixture(dir.path());
    let runner = dir.path().join("workflow-runner");
    let script = fs::read_to_string(&runner).unwrap().replace(
        "report = 'Validated report: ' + open(sys.argv[3]).read()",
        "report = 'SPEC_MAINTENANCE_NO_CHANGE_V1'",
    );
    fs::write(&runner, script).unwrap();
    modes(&a, true, true).await;
    tick(&a).await;
    let id = view(&a).await["session"]["cycle"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(finished(&a, &id).await["status"], "completed");
    // Reconcile from durable records even when output browsing evicted the cache.
    a.jobs.lock().unwrap().clear();
    tick(&a).await;
    let v = view(&a).await;
    assert_eq!(v["session"]["status"], "waiting");
    assert!(v["session"]["cycle"].is_null());
    assert!(v["session"]["next_at"].as_u64().unwrap() > 0);
    tick(&a).await;
    assert_eq!(
        fs::read_to_string(dir.path().join("launches")).unwrap(),
        "builder\n"
    );
    assert_eq!(
        handoff::load(&a, &id).ok().unwrap().unwrap().reason,
        "maintenance_no_change"
    );
}
