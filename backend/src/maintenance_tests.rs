use super::*;
use crate::tests::{app, json, request};
use serde_json::{Value, json as body};

fn fixture(root: &FsPath) -> App {
    let mut a = app(root);
    a.remote = Some(Remote {
        binary: "/usr/bin/ssh".into(),
        target: "fixture.invalid".into(),
        directory: "/fixture".into(),
        key: None,
    });
    fs::write(root.join("a.md"), "Review source\n").unwrap();
    a
}
async fn put(a: &App, version: u64, bugs: bool, perf: bool) -> Response {
    request(a.clone(), "PUT", "/api/maintenance/sessions", body!({
        "version": version, "name":"a.md", "revision": read(&a.root,"a.md").ok().unwrap().revision,
        "bug_review":bugs, "performance_review":perf, "interval_seconds":900
    })).await
}

async fn bind(a: &App, version: u64, name: &str, revision: &str) -> Response {
    request(
        a.clone(),
        "PUT",
        "/api/maintenance/sessions",
        body!({
            "version":version,"name":name,"revision":revision,"rebind":true,
            "bug_review":false,"performance_review":false,"interval_seconds":900
        }),
    )
    .await
}

#[tokio::test]
async fn maintenance_off_rebind_validates_and_persists_the_selected_spec() {
    let dir = tempfile::tempdir().unwrap();
    let a = fixture(dir.path());
    assert_eq!(put(&a, 0, false, false).await.status(), StatusCode::OK);
    let old = load(&a).ok().unwrap().unwrap();
    fs::write(a.root.join("b.md"), "Second saved spec\n").unwrap();
    let b = read(&a.root, "b.md").ok().unwrap();
    assert_eq!(
        bind(&a, old.version, "b.md", &b.revision).await.status(),
        StatusCode::OK
    );
    let saved = load(&a).ok().unwrap().unwrap();
    assert_eq!(saved.name, "b.md");
    assert_eq!(saved.revision, b.revision);
    assert_eq!(saved.id, old.id);
    assert_eq!(saved.status, "off");
    assert!(saved.generation > old.generation);
    assert!(a.jobs.lock().unwrap().is_empty());
    assert_eq!(
        bind(&a, old.version, "a.md", &old.revision).await.status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        bind(&a, saved.version, "a.md", &b.revision).await.status(),
        StatusCode::CONFLICT
    );
    let fresh = fixture(dir.path());
    assert_eq!(load(&fresh).ok().unwrap().unwrap().name, "b.md");
}

#[tokio::test]
async fn maintenance_first_binding_winner_stays_off_and_rejects_late_version_zero_writes() {
    let dir = tempfile::tempdir().unwrap();
    let a = fixture(dir.path());
    fs::write(a.root.join("b.md"), "Second saved spec\n").unwrap();
    let first = read(&a.root, "a.md").ok().unwrap();
    let second = read(&a.root, "b.md").ok().unwrap();
    assert_eq!(
        bind(&a, 0, "b.md", &second.revision).await.status(),
        StatusCode::OK
    );
    assert_eq!(
        bind(&a, 0, "a.md", &first.revision).await.status(),
        StatusCode::CONFLICT
    );
    assert_eq!(put(&a, 0, false, true).await.status(), StatusCode::CONFLICT);
    let session = load(&a).ok().unwrap().unwrap();
    assert_eq!(session.version, 1);
    assert_eq!(session.name, "b.md");
    assert_eq!(session.revision, second.revision);
    assert!(!session.bug_review && !session.performance_review);
    assert!(a.jobs.lock().unwrap().is_empty());
}

#[tokio::test]
async fn maintenance_enable_readback_failure_does_not_report_a_definitive_rejection() {
    let dir = tempfile::tempdir().unwrap();
    let a = fixture(dir.path());
    // The older PUT contract allows first creation and enable in one request.
    assert_eq!(put(&a, 0, false, true).await.status(), StatusCode::OK);
    assert!(load(&a).ok().unwrap().unwrap().performance_review);
    assert_eq!(put(&a, 1, false, false).await.status(), StatusCode::OK);

    // A corrupt historical milestone affects readback, not admission.
    let mut s = load(&a).ok().unwrap().unwrap();
    let id = Uuid::new_v4().to_string();
    s.last_milestone = Some(id.clone());
    persist(&a, &mut s).ok().unwrap();
    recovery::atomic(
        &recovery::directory(&a, true).ok().unwrap(),
        &format!("publication-{id}"),
        b"not json",
    )
    .ok()
    .unwrap();
    let response = put(&a, s.version, false, true).await;
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(
        json(response).await["error"],
        "Maintenance update outcome requires readback"
    );
    let saved = load(&a).ok().unwrap().unwrap();
    assert_eq!(saved.version, s.version + 1);
    assert!(saved.performance_review);
    assert!(a.jobs.lock().unwrap().is_empty());
}

#[tokio::test]
async fn maintenance_rebind_cannot_stop_and_retarget_an_enabled_session() {
    let dir = tempfile::tempdir().unwrap();
    let a = fixture(dir.path());
    assert_eq!(put(&a, 0, true, false).await.status(), StatusCode::OK);
    let before = load(&a).ok().unwrap().unwrap();
    fs::write(a.root.join("b.md"), "Second saved spec\n").unwrap();
    let b = read(&a.root, "b.md").ok().unwrap();
    assert_eq!(
        bind(&a, before.version, "b.md", &b.revision).await.status(),
        StatusCode::CONFLICT
    );
    let after = load(&a).ok().unwrap().unwrap();
    assert_eq!(after.version, before.version);
    assert_eq!(after.name, "a.md");
    assert!(after.bug_review);
}

#[tokio::test]
async fn maintenance_off_binding_rejects_missing_empty_and_stale_documents() {
    let dir = tempfile::tempdir().unwrap();
    let a = fixture(dir.path());
    fs::write(a.root.join("empty.md"), "").unwrap();
    let empty = read(&a.root, "empty.md").ok().unwrap();
    for (name, revision) in [
        ("missing.md", empty.revision.as_str()),
        ("empty.md", empty.revision.as_str()),
        ("a.md", "stale"),
    ] {
        assert_ne!(bind(&a, 0, name, revision).await.status(), StatusCode::OK);
        assert!(load(&a).ok().unwrap().is_none());
    }
    assert!(a.jobs.lock().unwrap().is_empty());
}

#[tokio::test]
async fn maintenance_off_rebinding_never_discards_a_reserved_cycle() {
    let dir = tempfile::tempdir().unwrap();
    let a = fixture(dir.path());
    assert_eq!(put(&a, 0, false, false).await.status(), StatusCode::OK);
    let mut s = load(&a).ok().unwrap().unwrap();
    let id = Uuid::new_v4().to_string();
    s.cycle = Some(Cycle {
        id: id.clone(),
        generation: s.generation,
        mode: "bugs".into(),
        binding: run_binding::Isolated::new(a.remote.as_ref().unwrap()),
        snapshot: "reserved".into(),
    });
    persist(&a, &mut s).ok().unwrap();
    fs::write(a.root.join("b.md"), "Second saved spec\n").unwrap();
    let b = read(&a.root, "b.md").ok().unwrap();
    assert_eq!(
        bind(&a, s.version, "b.md", &b.revision).await.status(),
        StatusCode::CONFLICT
    );
    let after = load(&a).ok().unwrap().unwrap();
    assert_eq!(after.version, s.version);
    assert_eq!(after.cycle.unwrap().id, id);
}

#[tokio::test]
async fn maintenance_nonstopping_cycle_keeps_ordinary_error_backoff() {
    let dir = tempfile::tempdir().unwrap();
    let a = fixture(dir.path());
    assert_eq!(put(&a, 0, true, false).await.status(), StatusCode::OK);
    let mut s = load(&a).ok().unwrap().unwrap();
    s.cycle = Some(Cycle {
        id: Uuid::new_v4().to_string(),
        generation: s.generation,
        mode: "bugs".into(),
        binding: run_binding::Isolated::new(a.remote.as_ref().unwrap()),
        snapshot: "reserved".into(),
    });
    s.next_at = now() + 3600;
    s.status = "running".into();
    s.failures = 6;
    persist(&a, &mut s).ok().unwrap();
    assert!(advance(&a).await.is_ok());
    let after = load(&a).ok().unwrap().unwrap();
    assert_eq!(after.version, s.version);
    assert_eq!(after.status, "running");
    assert!(a.jobs.lock().unwrap().is_empty());
}

#[tokio::test]
async fn defaults_off_persisted_modes_and_cas_survive_restart() {
    let dir = tempfile::tempdir().unwrap();
    let a = fixture(dir.path());
    let v = json(request(a.clone(), "GET", "/api/maintenance/sessions", Value::Null).await).await;
    assert!(v["session"].is_null());
    assert_eq!(v["publication"], "per_milestone_review");
    assert!(v["usage"].is_null());
    assert_eq!(put(&a, 0, true, false).await.status(), StatusCode::OK);
    assert_eq!(put(&a, 0, false, true).await.status(), StatusCode::CONFLICT);
    let b = fixture(dir.path());
    let s = load(&b).ok().unwrap().unwrap();
    assert!(s.bug_review);
    assert!(!s.performance_review);
    assert_eq!(
        put(&b, s.version, true, true).await.status(),
        StatusCode::OK
    );
    let s = load(&b).ok().unwrap().unwrap();
    assert!(s.bug_review && s.performance_review);
    assert_eq!(next_mode(&s), "bugs");
    let mut s = s;
    s.last_mode = "bugs".into();
    assert_eq!(next_mode(&s), "performance");
}

#[tokio::test]
async fn corrupt_symlinked_or_public_storage_fails_closed() {
    let dir = tempfile::tempdir().unwrap();
    let a = fixture(dir.path());
    assert_eq!(put(&a, 0, true, false).await.status(), StatusCode::OK);
    let path = a.root.join(".spec-output").join(RECORD);
    fs::write(&path, "{}").unwrap();
    assert!(load(&a).is_err());
    fs::remove_file(&path).unwrap();
    std::os::unix::fs::symlink(a.root.join("a.md"), &path).unwrap();
    assert!(load(&a).is_err());
    fs::remove_file(&path).unwrap();
    fs::write(&path, "{}").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(load(&a).is_err());
}

#[tokio::test]
async fn off_remains_available_after_source_disappears_and_never_launches() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = fixture(dir.path());
    assert_eq!(put(&a, 0, true, true).await.status(), StatusCode::OK);
    let s = load(&a).ok().unwrap().unwrap();
    a.remote = None;
    fs::remove_file(a.root.join("a.md")).unwrap();
    let response = request(
        a.clone(),
        "PUT",
        "/api/maintenance/sessions",
        body!({
            "version":s.version,"name":s.name,"revision":s.revision,
            "bug_review":false,"performance_review":false,"interval_seconds":900
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(load(&a).ok().unwrap().unwrap().status, "off");
    assert!(advance(&a).await.is_ok());
    assert!(a.jobs.lock().unwrap().is_empty());
}

#[tokio::test]
async fn reserved_unknown_child_blocks_duplicate_and_ordinary_admission() {
    let dir = tempfile::tempdir().unwrap();
    let a = fixture(dir.path());
    assert_eq!(put(&a, 0, true, false).await.status(), StatusCode::OK);
    let mut s = load(&a).ok().unwrap().unwrap();
    let c = Cycle {
        id: Uuid::new_v4().to_string(),
        generation: s.generation,
        mode: "bugs".into(),
        binding: run_binding::Isolated::new(a.remote.as_ref().unwrap()),
        snapshot: "bounded".into(),
    };
    s.cycle = Some(c.clone());
    persist(&a, &mut s).ok().unwrap();
    assert!(admit(&a, None, None, false).is_err());
    assert!(admit(&a, Some(&c.id), None, false).is_ok());
    // Enabling the independent performance switch does not revoke a bug cycle.
    assert_eq!(
        put(&a, s.version, true, true).await.status(),
        StatusCode::OK
    );
    assert!(admit(&a, Some(&c.id), None, false).is_ok());
    assert!(advance(&a).await.is_ok());
    assert_eq!(load(&a).ok().unwrap().unwrap().status, "paused");
    assert!(advance(&a).await.is_ok());
    assert!(a.jobs.lock().unwrap().is_empty());
    assert_eq!(
        put(&a, load(&a).ok().unwrap().unwrap().version, false, false)
            .await
            .status(),
        StatusCode::OK
    );
    assert!(admit(&a, Some(&c.id), None, false).is_err());
    assert!(admit(&a, None, Some(&c.id), true).is_err());
}

#[tokio::test]
async fn saved_spec_change_pauses_before_any_submission() {
    let dir = tempfile::tempdir().unwrap();
    let a = fixture(dir.path());
    assert_eq!(put(&a, 0, true, false).await.status(), StatusCode::OK);
    fs::write(a.root.join("a.md"), "New spec").unwrap();
    assert!(advance(&a).await.is_ok());
    assert_eq!(load(&a).ok().unwrap().unwrap().status, "paused");
    assert!(a.jobs.lock().unwrap().is_empty());
}

#[test]
fn no_change_marker_is_strict_and_instructions_preserve_spec() {
    assert!(no_change("Summary\nSPEC_MAINTENANCE_NO_CHANGE_V1\n"));
    assert!(!no_change("```\nSPEC_MAINTENANCE_NO_CHANGE_V1\n```"));
    assert!(!no_change(
        "SPEC_MAINTENANCE_NO_CHANGE_V1\nSPEC_MAINTENANCE_NO_CHANGE_V1"
    ));
    assert!(!no_change(&instructions("bugs", "# Completed\nPending")));
    assert!(instructions("performance", "# Completed\nPending").ends_with("# Completed\nPending"));
}
