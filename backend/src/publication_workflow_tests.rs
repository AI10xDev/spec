use super::*;

async fn reviewed_fixture(root: &FsPath) -> App {
    let a = maintenance_fixture(root);
    fs::write(root.join("adaptive-fixture"), "{}").unwrap();
    modes(&a, true, false).await;
    tick(&a).await;
    let id = view(&a).await["session"]["cycle"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(finished(&a, &id).await["status"], "completed");
    handoff::dispatch(&a).await.ok().unwrap();
    let child = handoff::load(&a, &id)
        .ok()
        .unwrap()
        .unwrap()
        .child_id
        .unwrap();
    assert_eq!(finished(&a, &child).await["status"], "completed");
    let job = recovery::load(&a, &child).ok().unwrap();
    let checkout = run_binding::remote(&a, &job).ok().unwrap();
    fs::write(
        FsPath::new(&checkout.directory).join("a.md"),
        "Reviewed local patch\n",
    )
    .unwrap();
    tick(&a).await;
    a
}
async fn proposal(a: &App) -> Value {
    let v = view(a).await;
    let response=request(a.clone(),"POST","/api/maintenance/proposal",body!({
        "version":v["session"]["version"],"repository":"AI10xDev/fixture","branch":"main","login":"AI10x",
        "action":"commit_push","title":"Reviewed fixture fix","body":"Fixture evidence only"
    })).await;
    assert_eq!(
        response.status(),
        StatusCode::OK,
        "{}",
        json(response).await
    );
    json(response).await
}
async fn decision(a: &App, v: &Value, action: &str, checked: bool) -> Response {
    request(a.clone(),"POST","/api/maintenance/review",body!({"version":v["session"]["version"],"review_hash":v["milestone"]["review_hash"],"decision":action,"validated":checked,"disclosure_reviewed":checked})).await
}

#[tokio::test]
async fn publication_exact_review_is_distinct_consumed_and_supervised() {
    let root = tempfile::tempdir().unwrap();
    let a = reviewed_fixture(root.path()).await;
    let v = proposal(&a).await;
    assert_eq!(v["milestone"]["status"], "awaiting_review");
    assert_eq!(
        fs::read_to_string(root.path().join("launches")).unwrap(),
        "builder\nintegrator\n"
    );
    assert_eq!(
        decision(&a, &v, "approve", false).await.status(),
        StatusCode::BAD_REQUEST
    );
    let (one, two) = tokio::join!(
        decision(&a, &v, "approve", true),
        decision(&a, &v, "approve", true)
    );
    let response = if one.status() == StatusCode::OK {
        assert_eq!(two.status(), StatusCode::CONFLICT);
        one
    } else {
        assert_eq!(one.status(), StatusCode::CONFLICT);
        two
    };
    assert_eq!(
        response.status(),
        StatusCode::OK,
        "{}",
        json(response).await
    );
    let result = json(response).await;
    let id = result["milestone"]["run_id"].as_str().unwrap();
    let finished_publication = finished(&a, id).await;
    assert_eq!(finished_publication["stage"], "integrator");
    assert_eq!(finished_publication["continuable"], false);
    let continuation = request(
        a.clone(),
        "POST",
        &format!("/api/runs/{id}/continue"),
        body!({"message":"Retry publication"}),
    )
    .await;
    assert_eq!(continuation.status(), StatusCode::CONFLICT);
    let job = recovery::load(&a, id).ok().unwrap();
    let snapshot = job.snapshot.unwrap();
    assert!(snapshot.contains("--reviewed-publication"));
    assert!(snapshot.contains("one-time command reviews"));
    assert!(snapshot.contains("AI10xDev/fixture"));
    assert_eq!(
        decision(&a, &v, "approve", true).await.status(),
        StatusCode::CONFLICT
    );
    // The fake runner never calls GitHub. Its successful exit is NOT publication evidence.
    let response = request(a.clone(), "POST", "/api/maintenance/reconcile", body!({})).await;
    assert_ne!(response.status(), StatusCode::OK);
    assert_ne!(view(&a).await["milestone"]["status"], "published");
    assert_eq!(
        fs::read_to_string(root.path().join("a.md")).unwrap(),
        "Original immutable spec\n"
    );
}

#[tokio::test]
async fn publication_changed_patch_rejection_revision_and_off_never_publish() {
    let root = tempfile::tempdir().unwrap();
    let a = reviewed_fixture(root.path()).await;
    let v = proposal(&a).await;
    let c = maintenance::load(&a).ok().unwrap().unwrap().cycle.unwrap();
    let remote = c.binding.resolve(a.remote.as_ref().unwrap()).ok().unwrap();
    fs::write(
        FsPath::new(&remote.directory).join("a.md"),
        "Changed after review\n",
    )
    .unwrap();
    assert_eq!(
        decision(&a, &v, "approve", true).await.status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        decision(&a, &v, "request_changes", false).await.status(),
        StatusCode::OK
    );
    let newer = proposal(&a).await;
    assert_ne!(
        newer["milestone"]["review_hash"],
        v["milestone"]["review_hash"]
    );
    assert_eq!(
        decision(&a, &newer, "reject", false).await.status(),
        StatusCode::OK
    );
    let final_proposal = proposal(&a).await;
    modes(&a, false, false).await;
    assert_eq!(
        decision(&a, &final_proposal, "approve", true)
            .await
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        fs::read_to_string(root.path().join("launches")).unwrap(),
        "builder\nintegrator\n"
    );
}

#[tokio::test]
async fn maintenance_source_lease_blocks_another_backend_between_stages() {
    let root = tempfile::tempdir().unwrap();
    let a = maintenance_fixture(root.path());
    modes(&a, true, false).await;
    tick(&a).await;
    let id = view(&a).await["session"]["cycle"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(finished(&a, &id).await["status"], "completed");
    let other = tempfile::tempdir().unwrap();
    let mut b = app(other.path());
    b.remote = a.remote.clone();
    fs::write(other.path().join("a.md"), "Another backend\n").unwrap();
    let result = request(
        b.clone(),
        "POST",
        "/api/runs",
        body!({"name":"a.md","revision":read(&b.root,"a.md").ok().unwrap().revision}),
    )
    .await;
    assert_eq!(result.status(), StatusCode::OK);
    let foreign = json(result).await["id"].as_str().unwrap().to_owned();
    assert!(
        finished(&b, &foreign).await["status"]
            .as_str()
            .unwrap()
            .starts_with("failed")
    );
    assert_eq!(
        fs::read_to_string(root.path().join("launches")).unwrap(),
        "builder\n"
    );
}

#[tokio::test]
async fn maintenance_unsubmitted_recovery_requires_off_and_proof() {
    let root = tempfile::tempdir().unwrap();
    let a = maintenance_fixture(root.path());
    modes(&a, true, false).await;
    let mut s = maintenance::load(&a).ok().unwrap().unwrap();
    let c = maintenance::Cycle {
        id: Uuid::new_v4().to_string(),
        generation: s.generation,
        mode: "bugs".into(),
        binding: run_binding::Isolated::new(a.remote.as_ref().unwrap()),
        snapshot: "reserved".into(),
    };
    s.cycle = Some(c.clone());
    maintenance::persist(&a, &mut s).ok().unwrap();
    a.remote
        .as_ref()
        .unwrap()
        .maintenance_source("reserve", &s.id, c.binding.checkout_id())
        .await
        .unwrap();
    let response = request(
        a.clone(),
        "POST",
        "/api/maintenance/recover-reservation",
        body!({"version":s.version}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CONFLICT);
    modes(&a, false, false).await;
    let v = view(&a).await;
    let response = request(
        a.clone(),
        "POST",
        "/api/maintenance/recover-reservation",
        body!({"version":v["session"]["version"]}),
    )
    .await;
    assert_eq!(
        response.status(),
        StatusCode::OK,
        "{}",
        json(response).await
    );
    assert!(view(&a).await["session"]["cycle"].is_null());
    assert!(!root.path().join("launches").exists());
}
