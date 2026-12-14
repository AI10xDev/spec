use super::*;

#[tokio::test]
async fn adaptive_unsafe_claim_storage_fails_closed_without_launch() {
    for unsafe_kind in ["mode", "symlink", "corrupt"] {
        let root = tempfile::tempdir().unwrap();
        let state = fixture(root.path());
        enable(&state, body!({}));
        let id = adaptive(&state).await;
        finished(&state, &id).await;
        let path = root.path().join(format!(".spec-output/handoff-{id}"));
        match unsafe_kind {
            "mode" => fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap(),
            "corrupt" => fs::write(&path, b"{}").unwrap(),
            "symlink" => {
                fs::remove_file(&path).unwrap();
                std::os::unix::fs::symlink(root.path().join("a.md"), &path).unwrap();
            }
            _ => unreachable!(),
        }
        assert!(handoff::dispatch(&state).await.is_err());
        assert_ne!(
            request(
                state.clone(),
                "POST",
                &format!("/api/runs/{id}/approve"),
                body!({})
            )
            .await
            .status(),
            StatusCode::OK
        );
        assert_eq!(
            fs::read_to_string(root.path().join("launches")).unwrap(),
            "builder\n"
        );
    }
}

#[tokio::test]
async fn adaptive_queued_mode_is_captured_not_inherited() {
    let root = tempfile::tempdir().unwrap();
    let state = fixture(root.path());
    enable(&state, body!({}));
    let parent = start(&state).await;
    finished(&state, &parent).await;
    let response = request(state.clone(),"POST",&format!("/api/runs/{parent}/queued-build"),body!({"name":"a.md","revision":read(root.path(),"a.md").ok().unwrap().revision,"handoff_mode":"adaptive"})).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(json(response).await["handoff_mode"], "adaptive");
    queued_builds::dispatch(&state).await.ok().unwrap();
    let builder = recovery::latest(&state, "a.md").ok().unwrap().unwrap();
    assert_ne!(builder, parent);
    finished(&state, &builder).await;
    assert_eq!(ticket(&state, &builder)["mode"], "adaptive");
    handoff::dispatch(&state).await.ok().unwrap();
    let child = ticket(&state, &builder)["child_id"]
        .as_str()
        .unwrap()
        .to_owned();
    finished(&state, &child).await;
    assert_eq!(
        fs::read_to_string(root.path().join("launches")).unwrap(),
        "builder\nbuilder\nintegrator\n"
    );
}

#[tokio::test]
async fn adaptive_stop_before_success_and_pause_before_finalization_revoke() {
    for stop in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let state = fixture(root.path());
        enable(&state, body!({}));
        fs::write(root.path().join("wait"), "").unwrap();
        let id = adaptive(&state).await;
        if stop {
            queued_builds::stop(&state, &id).ok().unwrap();
        } else {
            assert_eq!(
                request(
                    state.clone(),
                    "POST",
                    &format!("/api/runs/{id}/handoff/pause"),
                    body!({})
                )
                .await
                .status(),
                StatusCode::OK
            );
        }
        fs::write(root.path().join("release"), "").unwrap();
        finished(&state, &id).await;
        handoff::dispatch(&state).await.ok().unwrap();
        assert_eq!(ticket(&state, &id)["status"], "paused");
        assert_eq!(
            fs::read_to_string(root.path().join("launches")).unwrap(),
            "builder\n"
        );
    }
}

#[tokio::test]
async fn adaptive_changed_report_and_saved_spec_while_waiting_cannot_launch() {
    for action in ["report", "save"] {
        let root = tempfile::tempdir().unwrap();
        let state = fixture(root.path());
        enable(&state, body!({}));
        let id = adaptive(&state).await;
        finished(&state, &id).await;
        {
            let _files = state.files.lock().unwrap();
            let jobs = recovery::restore(&state, &id).ok().unwrap();
            handoff::require_adaptive(&state, jobs.iter().find(|j| j.id == id).unwrap())
                .ok()
                .unwrap();
        }
        let gate = state.recovery_gate.lock().await;
        let cloned = state.clone();
        let dispatch = tokio::spawn(async move { handoff::dispatch(&cloned).await });
        tokio::time::sleep(Duration::from_millis(30)).await;
        if action == "report" {
            let mut jobs = state.jobs.lock().unwrap();
            let job = jobs.iter_mut().find(|j| j.id == id).unwrap();
            job.build_result
                .as_mut()
                .unwrap()
                .report
                .push_str("\nReplacement report");
            recovery::persist(&state, job).ok().unwrap();
        } else {
            save(
                &state,
                "a.md",
                Save {
                    content: "Changed while waiting".into(),
                    revision: Some(read(root.path(), "a.md").ok().unwrap().revision),
                },
            )
            .ok()
            .unwrap();
        }
        drop(gate);
        dispatch.await.unwrap().ok().unwrap();
        assert_eq!(ticket(&state, &id)["status"], "paused");
        assert_eq!(
            fs::read_to_string(root.path().join("launches")).unwrap(),
            "builder\n"
        );
    }
}

async fn adaptive(state: &App) -> String {
    let response = request(state.clone(), "POST", "/api/runs", body!({"name":"a.md", "revision":read(&state.root,"a.md").ok().unwrap().revision, "handoff_mode":"adaptive"})).await;
    assert_eq!(response.status(), StatusCode::OK);
    json(response).await["id"].as_str().unwrap().into()
}
fn enable(state: &App, overrides: Value) {
    fs::write(state.root.join("adaptive-fixture"), overrides.to_string()).unwrap();
}
fn ticket(state: &App, id: &str) -> Value {
    serde_json::to_value(handoff::view(state, id).ok().unwrap().unwrap()).unwrap()
}
#[tokio::test]
async fn adaptive_real_backend_dispatch_is_fresh_exactly_once_and_restart_safe() {
    let root = tempfile::tempdir().unwrap();
    let state = fixture(root.path());
    enable(&state, body!({}));
    let id = adaptive(&state).await;
    let parent = finished(&state, &id).await;
    assert_eq!(parent["handoff"]["mode"], "adaptive");
    assert!(recovery::latest(&state, "a.md").ok().unwrap().as_deref() == Some(&id)); // GET never dispatches
    let mut restarted = app(root.path());
    restarted.remote = state.remote.clone();
    let (a, b) = tokio::join!(handoff::dispatch(&restarted), handoff::dispatch(&restarted));
    assert!(a.is_ok() && b.is_ok());
    let t = ticket(&restarted, &id);
    assert_eq!(t["status"], "started");
    assert_eq!(t["authorization"], "adaptive");
    let child = t["child_id"].as_str().unwrap();
    let output = finished(&restarted, child).await;
    assert_eq!(output["stage"], "integrator");
    assert_eq!(output["status"], "completed");
    assert_eq!(output["handoff"]["authorization"], "adaptive");
    assert_eq!(output["handoff"]["status"], "implementation");
    assert_eq!(output["handoff"]["reason"], "implementation_run");
    assert!(output["handoff"]["child_id"].is_null());
    let dir = root.path().join(format!(".spec-runs/run-{child}"));
    assert_eq!(
        fs::read_to_string(dir.join("received-session")).unwrap(),
        ""
    );
    assert_eq!(
        fs::read_to_string(dir.join("received")).unwrap(),
        "Original immutable spec\n"
    );
    let received: Value =
        serde_json::from_slice(&fs::read(dir.join("received-handoff")).unwrap()).unwrap();
    assert_eq!(received["report"], parent["report"]);
    assert_eq!(
        recovery::load(&restarted, child)
            .ok()
            .unwrap()
            .memory
            .unwrap()
            .parent_id
            .as_deref(),
        Some(id.as_str())
    );
    handoff::dispatch(&restarted).await.ok().unwrap();
    assert_eq!(
        fs::read_to_string(root.path().join("launches")).unwrap(),
        "builder\nintegrator\n"
    );
    let pause = json(
        request(
            restarted.clone(),
            "POST",
            &format!("/api/runs/{id}/handoff/pause"),
            body!({}),
        )
        .await,
    )
    .await;
    assert_eq!(pause["child_id"], child);
    assert_eq!(pause["status"], "started");
    assert_eq!(
        request(
            restarted.clone(),
            "POST",
            &format!("/api/runs/{id}/approve"),
            body!({})
        )
        .await
        .status(),
        StatusCode::CONFLICT
    );
    let instructions = fs::read_to_string(
        root.path()
            .join(format!(".spec-runs/run-{id}/instructions")),
    )
    .unwrap();
    assert!(instructions.contains("Questions are not auto-answered"));
    assert!(instructions.contains("not a sandbox or safety guarantee"));
    assert!(instructions.contains("Builder uses Astra 6.2; Integrator uses Sol 6.2"));
    assert!(instructions.contains("optional read-only Astra 6.2 supervisor"));
}
#[tokio::test]
async fn adaptive_manual_legacy_and_ineligible_assessments_do_not_dispatch() {
    for (mode, overrides, expected) in [
        ("manual", Some(body!({})), "manual"),
        ("adaptive", None, "awaiting_review"),
        (
            "adaptive",
            Some(body!({"risk":"elevated"})),
            "awaiting_review",
        ),
        (
            "adaptive",
            Some(body!({"validation_available":false})),
            "awaiting_review",
        ),
        (
            "adaptive",
            Some(body!({"human_review_required":true})),
            "awaiting_review",
        ),
        (
            "adaptive",
            Some(
                body!({"readiness":"needs_input", "unresolved":["Which target? A or B? Cannot choose the product scope."]}),
            ),
            "needs_input",
        ),
        ("adaptive", Some(body!({"policy":2})), "awaiting_review"),
        (
            "adaptive",
            Some(body!({"workspace":"/wrong"})),
            "awaiting_review",
        ),
    ] {
        let root = tempfile::tempdir().unwrap();
        let state = fixture(root.path());
        if let Some(overrides) = overrides {
            enable(&state, overrides);
        }
        let id = if mode == "adaptive" {
            adaptive(&state).await
        } else {
            start(&state).await
        };
        finished(&state, &id).await;
        handoff::dispatch(&state).await.ok().unwrap();
        assert_eq!(
            fs::read_to_string(root.path().join("launches")).unwrap(),
            "builder\n"
        );
        if mode == "adaptive" {
            assert_eq!(ticket(&state, &id)["status"], expected);
        } else {
            assert!(handoff::load(&state, &id).ok().unwrap().is_none());
        }
        if expected == "needs_input" {
            assert_eq!(
                request(
                    state.clone(),
                    "POST",
                    &format!("/api/runs/{id}/approve"),
                    body!({})
                )
                .await
                .status(),
                StatusCode::CONFLICT
            );
            request(
                state.clone(),
                "POST",
                &format!("/api/runs/{id}/handoff/pause"),
                body!({}),
            )
            .await;
            assert_eq!(
                request(
                    state.clone(),
                    "POST",
                    &format!("/api/runs/{id}/approve"),
                    body!({})
                )
                .await
                .status(),
                StatusCode::CONFLICT
            );
        }
    }
}
#[tokio::test]
async fn ready_builder_with_unresolved_validation_allows_only_explicit_approval() {
    for mode in ["manual", "adaptive", "legacy-adaptive"] {
        let root = tempfile::tempdir().unwrap();
        let state = fixture(root.path());
        enable(
            &state,
            body!({"unresolved":["Run browser checks in an equipped environment.", "Separate approval is required; no product input is needed."]}),
        );
        let id = if mode == "manual" {
            start(&state).await
        } else {
            adaptive(&state).await
        };
        let completed = finished(&state, &id).await;
        if mode == "legacy-adaptive" {
            let mut saved =
                serde_json::to_value(handoff::load(&state, &id).ok().flatten().unwrap()).unwrap();
            saved["status"] = body!("needs_input");
            saved["reason"] = body!("unanswered_input");
            saved["report_sha256"] = body!(handoff::digest(completed["report"].as_str().unwrap()));
            recovery::atomic(
                &recovery::directory(&state, false).ok().unwrap(),
                &format!("handoff-{id}"),
                &serde_json::to_vec(&saved).unwrap(),
            )
            .ok()
            .unwrap();
        }

        let mut restarted = app(root.path());
        restarted.remote = state.remote.clone();
        handoff::dispatch(&restarted).await.ok().unwrap();
        let output = finished(&restarted, &id).await;
        assert_eq!(output["approvable"], true, "{mode}");
        assert!(output.get("approval_blocker").is_none(), "{mode}: {output}");
        if mode != "manual" {
            assert_eq!(output["handoff"]["status"], "awaiting_review", "{mode}");
            assert_eq!(output["handoff"]["reason"], "insufficient_evidence", "{mode}");
        }
        if mode == "legacy-adaptive" {
            assert_eq!(
                handoff::load(&restarted, &id).ok().flatten().unwrap().status,
                "needs_input",
                "readback must not mutate the old ticket or reactivate automatic intent",
            );
        }
        assert_eq!(
            fs::read_to_string(root.path().join("launches")).unwrap(),
            "builder\n",
            "{mode}"
        );

        let response = request(
            restarted.clone(),
            "POST",
            &format!("/api/runs/{id}/approve"),
            body!({}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK, "{mode}");
        let child = json(response).await["id"].as_str().unwrap().to_owned();
        assert_eq!(finished(&restarted, &child).await["stage"], "integrator");
        assert_eq!(ticket(&restarted, &id)["authorization"], "manual");
        assert_eq!(
            fs::read_to_string(root.path().join("launches")).unwrap(),
            "builder\nintegrator\n",
            "{mode}"
        );
    }
}

#[tokio::test]
async fn adaptive_revocation_does_not_resurrect_after_restore_or_restart() {
    for action in ["pause", "stop", "save", "queue", "remote"] {
        let root = tempfile::tempdir().unwrap();
        let mut state = fixture(root.path());
        enable(&state, body!({}));
        let id = adaptive(&state).await;
        finished(&state, &id).await;
        match action {
            "pause" => {
                assert_eq!(
                    request(
                        state.clone(),
                        "POST",
                        &format!("/api/runs/{id}/handoff/pause"),
                        body!({})
                    )
                    .await
                    .status(),
                    StatusCode::OK
                );
            }
            "stop" => {
                queued_builds::stop(&state, &id).ok().unwrap();
            }
            "save" => {
                let original = read(root.path(), "a.md").ok().unwrap();
                let changed = save(
                    &state,
                    "a.md",
                    Save {
                        content: "Changed".into(),
                        revision: Some(original.revision),
                    },
                )
                .ok()
                .unwrap();
                save(
                    &state,
                    "a.md",
                    Save {
                        content: original.content,
                        revision: Some(changed.revision),
                    },
                )
                .ok()
                .unwrap();
            }
            "queue" => {
                let response = request(state.clone(),"POST",&format!("/api/runs/{id}/queued-build"),body!({"name":"a.md","revision":read(root.path(),"a.md").ok().unwrap().revision})).await;
                assert_eq!(response.status(), StatusCode::OK);
                request(
                    state.clone(),
                    "DELETE",
                    &format!("/api/runs/{id}/queued-build"),
                    body!({}),
                )
                .await;
            }
            "remote" => {
                state.remote.as_mut().unwrap().target = "other-host".into();
            }
            _ => unreachable!(),
        }
        handoff::dispatch(&state).await.ok().unwrap();
        let mut restarted = app(root.path());
        restarted.remote = Some(remote_fixture(
            root.path(),
            &root.path().join("workflow-runner"),
        ));
        handoff::dispatch(&restarted).await.ok().unwrap();
        assert_eq!(ticket(&restarted, &id)["status"], "paused", "{action}");
        assert_eq!(
            fs::read_to_string(root.path().join("launches")).unwrap(),
            "builder\n"
        );
    }
}
#[tokio::test]
async fn adaptive_claim_before_registration_is_unknown_and_never_retried() {
    let root = tempfile::tempdir().unwrap();
    let state = fixture(root.path());
    enable(&state, body!({}));
    let id = adaptive(&state).await;
    finished(&state, &id).await;
    let child = Uuid::new_v4().to_string();
    {
        let _files = state.files.lock().unwrap();
        let job = recovery::load(&state, &id).ok().unwrap();
        handoff::claim(&state, &job, &child, true).ok().unwrap();
    }
    let mut restarted = app(root.path());
    restarted.remote = state.remote.clone();
    handoff::dispatch(&restarted).await.ok().unwrap();
    assert_eq!(ticket(&restarted, &id)["status"], "unknown");
    assert_eq!(ticket(&restarted, &id)["child_id"], child);
    assert_eq!(
        request(
            restarted.clone(),
            "POST",
            &format!("/api/runs/{id}/approve"),
            body!({})
        )
        .await
        .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        fs::read_to_string(root.path().join("launches")).unwrap(),
        "builder\n"
    );
}
#[tokio::test]
async fn adaptive_manual_worker_race_has_one_winner_and_pause_is_strict() {
    let root = tempfile::tempdir().unwrap();
    let state = fixture(root.path());
    enable(&state, body!({}));
    let id = adaptive(&state).await;
    finished(&state, &id).await;
    assert_eq!(
        request(
            state.clone(),
            "POST",
            &format!("/api/runs/{id}/handoff/pause"),
            body!({"approve":true})
        )
        .await
        .status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    let path = format!("/api/runs/{id}/approve");
    let (_worker, manual) = tokio::join!(
        handoff::dispatch(&state),
        request(state.clone(), "POST", &path, body!({}))
    );
    assert!(matches!(
        manual.status(),
        StatusCode::OK | StatusCode::CONFLICT
    ));
    let child = ticket(&state, &id)["child_id"].as_str().unwrap().to_owned();
    finished(&state, &child).await;
    assert_eq!(
        fs::read_to_string(root.path().join("launches")).unwrap(),
        "builder\nintegrator\n"
    );
}
#[tokio::test]
async fn adaptive_pause_wins_while_dispatch_waits_and_feedback_defaults_manual() {
    let root = tempfile::tempdir().unwrap();
    let state = fixture(root.path());
    enable(&state, body!({}));
    let id = adaptive(&state).await;
    finished(&state, &id).await;
    let gate = state.recovery_gate.lock().await;
    let cloned = state.clone();
    let dispatch = tokio::spawn(async move { handoff::dispatch(&cloned).await });
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(
        request(
            state.clone(),
            "POST",
            &format!("/api/runs/{id}/handoff/pause"),
            body!({})
        )
        .await
        .status(),
        StatusCode::OK
    );
    drop(gate);
    dispatch.await.unwrap().ok().unwrap();
    assert_eq!(ticket(&state, &id)["status"], "paused");
    let revised = followup(&state, &id, "Clarify acceptance").await;
    finished(&state, &revised).await;
    assert!(handoff::load(&state, &revised).ok().unwrap().is_none());
    handoff::dispatch(&state).await.ok().unwrap();
    assert_eq!(
        fs::read_to_string(root.path().join("launches")).unwrap(),
        "builder\nbuilder\n"
    );
}
