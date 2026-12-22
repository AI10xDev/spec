use super::*;

#[test]
fn recursive_repository_admission_skips_only_detached_foreign_builds() {
    let configured = Remote {
        binary: "/usr/bin/ssh".into(),
        target: "fixture".into(),
        directory: "/home/fixture/project".into(),
        key: None,
    };
    let mut binding = run_binding::Isolated::new(&configured);
    assert!(binding.repository_admission(&configured).is_none());
    binding.repository_url = Some("https://github.com/ai10xdev/spec".into());
    binding.task = Some(run_binding::Task {
        session: Uuid::new_v4().to_string(),
        base: "a".repeat(40),
    });
    let scope = binding.repository_admission(&configured).unwrap();
    let id = Uuid::new_v4().to_string();
    let foreign = "b".repeat(64);
    let mut job = persisted_job(&id, foreign.clone(), true);
    assert!(job.blocks(None));
    assert!(!job.blocks(Some(&scope)));
    for remote in [
        configured.clone(),
        binding.source(&configured).ok().unwrap(),
        binding.resolve(&configured).ok().unwrap(),
    ] {
        job.remote_identity = remote.identity();
        assert!(job.blocks(Some(&scope)));
    }
    job.remote_identity = foreign;
    let flags: [fn(&mut Job, bool); 4] = [
        |j, value| j.attached = value,
        |j, value| j.dirty = value,
        |j, value| j.repository_save = value,
        |j, value| j.optimization = value,
    ];
    for attr in flags {
        attr(&mut job, true);
        assert!(job.blocks(Some(&scope)));
        attr(&mut job, false);
    }
    job.persistence_error = Some("Uncheckpointed run".into());
    assert!(job.blocks(Some(&scope)));
    job.persistence_error = None;
    job.isolated = Some(run_binding::Isolated::new(&configured));
    assert!(job.blocks(Some(&scope)));
}

#[tokio::test]
async fn recursive_cancel_tombstone_is_authoritative_after_pre_checkpoint_crash() {
    let root = tempfile::tempdir().unwrap();
    let a = recursive_fixture(root.path(), 0);
    let d = draft(&a, &Uuid::new_v4().to_string()).await;
    approve(&a, &d).await;
    let s = maintenance::load(&a).ok().unwrap().unwrap();
    let b = s.batch.as_ref().unwrap();
    assert_eq!(
        finished(&a, &s.cycle.as_ref().unwrap().id).await["status"],
        "completed"
    );
    // Simulate Stop's tombstone fsync succeeding, followed by a process crash
    // before the session checkpoint. No response/optimistic state is relied on.
    recovery::atomic(
        &recovery::directory(&a, true).ok().unwrap(),
        &format!("batch-cancel-{}", b.id),
        b"cancelled",
    )
    .ok()
    .unwrap();
    assert!(!recursive::admitted(&a, b).ok().unwrap());
    assert_eq!(
        maintenance::load(&a)
            .ok()
            .unwrap()
            .unwrap()
            .batch
            .unwrap()
            .status,
        "running"
    );
    let mut restarted = app(root.path());
    restarted.remote = a.remote.clone();
    tick(&restarted).await;
    let v = view(&restarted).await;
    assert_eq!(v["session"]["batch"]["status"], "cancelled");
    assert_eq!(v["session"]["batch"]["completed"], 0);
    assert!(v["session"]["cycle"].is_null());
    assert_eq!(
        v["session"]["batch"]["cycle_history"][0]["outcome"],
        "stopped"
    );
    assert_eq!(
        fs::read_to_string(root.path().join("launches"))
            .unwrap()
            .lines()
            .count(),
        1
    );
}

#[tokio::test]
async fn recursive_scope_feedback_revokes_without_renewing_authority() {
    let root = tempfile::tempdir().unwrap();
    let a = recursive_fixture(root.path(), 0);
    let d = draft(&a, &Uuid::new_v4().to_string()).await;
    let r = request(a.clone(), "POST", "/api/maintenance/recursive/feedback", body!({"id":d["session"]["batch"]["id"],"version":d["session"]["version"],"message_id":Uuid::new_v4().to_string(),"text":"Review a different scope","scope_change":true})).await;
    assert_eq!(r.status(), StatusCode::OK);
    let v = view(&a).await;
    assert_eq!(v["session"]["batch"]["status"], "cancelled");
    assert_eq!(
        v["session"]["batch"]["feedback"].as_array().unwrap().len(),
        1
    );
    assert_eq!(v["session"]["batch"]["reserved"], 0);
    assert!(!root.path().join("launches").exists());
}

#[tokio::test]
async fn recursive_unanswered_question_blocks_and_preserves_report_for_feedback() {
    let root = tempfile::tempdir().unwrap();
    let a = recursive_fixture(root.path(), 0);
    fs::write(root.path().join("fixture-question"), "").unwrap();
    let d = draft(&a, &Uuid::new_v4().to_string()).await;
    approve(&a, &d).await;
    let id = view(&a).await["session"]["cycle"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(finished(&a, &id).await["status"], "completed");
    handoff::dispatch(&a).await.ok().unwrap();
    let response = request(a.clone(), "POST", "/api/maintenance/tick", body!({})).await;
    assert_eq!(response.status(), StatusCode::CONFLICT);
    let v = view(&a).await;
    assert_eq!(v["session"]["batch"]["status"], "blocked");
    assert_eq!(v["session"]["batch"]["clean_sweeps"], 0);
    assert!(
        v["session"]["report"]
            .as_str()
            .unwrap()
            .contains("Which boundary behavior is intended?")
    );
    assert_eq!(
        fs::read_to_string(root.path().join("launches"))
            .unwrap()
            .lines()
            .count(),
        1
    );
}

#[tokio::test]
async fn recursive_builder_with_planned_files_cannot_dispatch_an_integrator() {
    let root = tempfile::tempdir().unwrap();
    let a = recursive_fixture(root.path(), 1);
    fs::write(root.path().join("fixture-planned-paths"), "").unwrap();
    let d = draft(&a, &Uuid::new_v4().to_string()).await;
    approve(&a, &d).await;
    let id = view(&a).await["session"]["cycle"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(finished(&a, &id).await["status"], "completed");
    handoff::dispatch(&a).await.ok().unwrap();
    let ticket = handoff::load(&a, &id).ok().flatten().unwrap();
    assert_eq!(ticket.status, "awaiting_review");
    assert_eq!(ticket.reason, "invalid_recursive_report");
    assert!(ticket.child_id.is_none());
    let response = request(a.clone(), "POST", "/api/maintenance/tick", body!({})).await;
    assert_eq!(response.status(), StatusCode::CONFLICT);
    let state = view(&a).await;
    assert_eq!(state["session"]["batch"]["status"], "blocked");
    assert!(
        state["session"]["reason"]
            .as_str()
            .unwrap()
            .contains("Builder reported implementation paths")
    );
    assert!(
        state["session"]["report"]
            .as_str()
            .unwrap()
            .contains("source.txt")
    );
    assert_eq!(
        fs::read_to_string(root.path().join("launches")).unwrap(),
        "builder\n"
    );
}

#[tokio::test]
async fn recursive_tenth_reserved_cycle_never_admits_an_eleventh() {
    let root = tempfile::tempdir().unwrap();
    let a = recursive_fixture(root.path(), 0);
    let d = draft(&a, &Uuid::new_v4().to_string()).await;
    approve(&a, &d).await;
    settle_cycle(&a).await;
    let mut s = maintenance::load(&a).ok().unwrap().unwrap();
    s.batch.as_mut().unwrap().reserved = 10;
    maintenance::persist(&a, &mut s).ok().unwrap();
    tick(&a).await;
    let v = view(&a).await;
    assert_eq!(v["session"]["batch"]["status"], "paused_limit");
    assert!(v["session"]["cycle"].is_null());
    assert_eq!(
        fs::read_to_string(root.path().join("launches"))
            .unwrap()
            .lines()
            .count(),
        1
    );
}

#[tokio::test]
async fn recursive_no_progress_stops_across_restart_without_false_exhaustion() {
    let root = tempfile::tempdir().unwrap();
    let a = recursive_fixture(root.path(), 0);
    fs::write(root.path().join("fixture-stall"), "").unwrap();
    let d = draft(&a, &Uuid::new_v4().to_string()).await;
    approve(&a, &d).await;
    settle_cycle(&a).await;
    assert_eq!(view(&a).await["session"]["batch"]["no_progress_cycles"], 1);

    let mut restarted = app(root.path());
    restarted.remote = a.remote.clone();
    tick(&restarted).await;
    settle_cycle(&restarted).await;
    tick(&restarted).await;
    let v = view(&restarted).await;
    assert_eq!(v["session"]["status"], "retained");
    assert_eq!(v["session"]["batch"]["status"], "stalled");
    assert_eq!(v["session"]["batch"]["clean_sweeps"], 0);
    assert_eq!(v["session"]["batch"]["completed"], 2);
    assert_eq!(v["session"]["batch"]["head"], d["session"]["batch"]["head"]);
    assert!(!v["session"]["bug_review"].as_bool().unwrap());
    assert!(!v["session"]["performance_review"].as_bool().unwrap());
    tick(&restarted).await;
    assert_eq!(
        fs::read_to_string(root.path().join("launches")).unwrap(),
        "builder\nbuilder\n"
    );
}

#[tokio::test]
async fn recursive_feedback_is_durable_not_approval_and_does_not_reset_budget() {
    let root = tempfile::tempdir().unwrap();
    let a = recursive_fixture(root.path(), 0);
    let d = draft(&a, &Uuid::new_v4().to_string()).await;
    let id = d["session"]["batch"]["id"].clone();
    let message_id = Uuid::new_v4().to_string();
    let body = body!({"id":id,"version":d["session"]["version"],"message_id":message_id,"text":"Inspect boundaries"});
    assert_eq!(
        request(
            a.clone(),
            "POST",
            "/api/maintenance/recursive/feedback",
            body.clone()
        )
        .await
        .status(),
        StatusCode::OK
    );
    assert!(!root.path().join("launches").exists());
    assert_eq!(
        request(
            a.clone(),
            "POST",
            "/api/maintenance/recursive/feedback",
            body
        )
        .await
        .status(),
        StatusCode::CONFLICT
    );
    let v = view(&a).await;
    assert_eq!(
        v["session"]["batch"]["feedback"].as_array().unwrap().len(),
        1
    );
    approve(&a, &v).await;
    settle_cycle(&a).await;
    let before = view(&a).await;
    assert_eq!(before["session"]["batch"]["feedback"][0]["consumed"], true);
    let r=request(a.clone(),"POST","/api/maintenance/recursive/feedback",body!({"id":id,"version":before["session"]["version"],"message_id":Uuid::new_v4().to_string(),"text":"More boundary evidence"})).await;
    assert_eq!(r.status(), StatusCode::OK);
    let after = view(&a).await;
    assert_eq!(
        after["session"]["batch"]["deadline"],
        before["session"]["batch"]["deadline"]
    );
    assert_eq!(
        after["session"]["batch"]["reserved"],
        before["session"]["batch"]["reserved"]
    );
    assert_eq!(after["session"]["batch"]["clean_sweeps"], 0);
    assert_eq!(
        request(
            a.clone(),
            "POST",
            "/api/maintenance/recursive/cancel",
            body!({"id":id})
        )
        .await
        .status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn recursive_draft_source_failure_is_tagged_before_admission() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = maintenance_fixture(dir.path());
    a.remote.as_mut().unwrap().binary = "/bin/false".into();
    for target in [
        body!({"name":"a.md", "revision":read(&a.root, "a.md").ok().unwrap().revision}),
        body!({"repository_url":"https://github.com/ai10xdev/spec"}),
    ] {
        let mut payload = body!({"id": Uuid::new_v4().to_string(), "version": 0,
        "scope": ["Fixture correctness"], "author_name": "Fixture", "author_email": "fixture@example.invalid"});
        payload
            .as_object_mut()
            .unwrap()
            .extend(target.as_object().unwrap().clone());
        let response = request(a.clone(), "POST", "/api/maintenance/recursive/draft", payload).await;
        assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(
            json(response).await["code"],
            "recursive_draft_source_unavailable"
        );
        assert!(maintenance::load(&a).ok().unwrap().is_none());
        assert!(a.jobs.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn recursive_changed_saved_revision_cannot_approve_a_draft() {
    let root = tempfile::tempdir().unwrap();
    let a = recursive_fixture(root.path(), 0);
    let d = draft(&a, &Uuid::new_v4().to_string()).await;
    fs::write(root.path().join("a.md"), "Changed saved spec").unwrap();
    let r = request(
        a.clone(),
        "POST",
        "/api/maintenance/recursive/approve",
        body!({"id":d["session"]["batch"]["id"],"version":d["session"]["version"]}),
    )
    .await;
    assert_eq!(r.status(), StatusCode::CONFLICT);
    assert!(!root.path().join("launches").exists());
}

fn recursive_fixture(root: &FsPath, fixes: u8) -> App {
    let a = maintenance_fixture(root);
    fs::write(root.join("source.txt"), "0").unwrap();
    for args in [
        vec!["add", "source.txt"],
        vec![
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-qm",
            "source fixture",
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
    fs::write(root.join("fixture-fixes"), fixes.to_string()).unwrap();
    fs::write(root.join("workflow-runner"), r#"#!/bin/bash
set -eu
if [[ ${1:-} == --workflow-version ]]; then printf 'spec-workflow-v1\n'; exit; fi
printf '%s\n' "$SPEC_BUILD_STAGE" >> "$HOME/launches"
printf 'ses_fixture\n' > "$SPEC_BUILD_SESSION_FILE"
python3 - "$1" <<'PY'
import json, os, sys
from pathlib import Path
snapshot=Path(sys.argv[1]).read_text()
stage=os.environ['SPEC_BUILD_STAGE']
if snapshot.startswith('Server-generated batch-bound local commit only.'):
    req=json.loads(snapshot.split('REQUEST_JSON\n')[1].split('\nHELPER_PYTHON')[0])
    helper=snapshot.split('HELPER_PYTHON\n```python\n')[1].rsplit('\n```',1)[0]
    ns={'__name__':'fixture_task'}; exec(helper,ns)
    result=ns['commit'](Path.cwd(),req['plan'])
    report=json.dumps(result)
else:
    r=json.loads(snapshot.split('SPEC_RECURSIVE_REPORT_V1\n')[1].split('\n')[0])
    r['complete']=not (Path(os.environ['HOME'])/'fixture-stall').exists()
    for c in r['coverage']: c.update(complete=r['complete'],evidence=['Synthetic fixture verification: source integer parsed'])
    count=int(Path('source.txt').read_text())
    target=int((Path(os.environ['HOME'])/'fixture-fixes').read_text())
    if stage=='integrator' and count < target:
        Path('source.txt').write_text(str(count+1)); r['files']=['source.txt']
        r['hypotheses']=[dict(id='fixture-'+str(count+1),severity='moderate',claim='Synthetic fixture increment',disposition='resolved',evidence=['Synthetic integer fixture validated'])]
    if stage=='builder' and (Path(os.environ['HOME'])/'fixture-planned-paths').exists():
        r['files']=['source.txt']
    if (Path(os.environ['HOME'])/'fixture-question').exists():
        r['questions']=['Which boundary behavior is intended?']; r['validated']=False
    report='SPEC_RECURSIVE_REPORT_V1\n'+json.dumps(r)+'\nEND_SPEC_RECURSIVE_REPORT_V1'
    if stage=='builder' and count < target:
        instructions=Path(os.environ['SPEC_BUILD_INSTRUCTIONS_FILE']).read_text()
        assessment=json.loads(instructions.split('SPEC_HANDOFF_ASSESSMENT_V1\n')[1].split('\n')[0])
        assessment.update(risk='low',scope=['Synthetic integer fix'],acceptance=['Increment source integer'],checks_planned=['Parse integer'],checks_observed=['Parsed fixture integer'],side_effects=[],reversible=True,validation_available=True,human_review_required=False)
        report+='\nSPEC_HANDOFF_ASSESSMENT_V1\n'+json.dumps(assessment)+'\nEND_SPEC_HANDOFF_ASSESSMENT_V1'
Path(os.environ['SPEC_BUILD_RESULT_FILE']).write_text(json.dumps({'version':1,'stage':stage,'report':report}))
PY
"#).unwrap();
    a
}
async fn draft(a: &App, id: &str) -> Value {
    let v = view(a).await;
    let r=request(a.clone(),"POST","/api/maintenance/recursive/draft",body!({"id":id,"version":v["session"]["version"].as_u64().unwrap_or(0),"name":"a.md","revision":read(&a.root,"a.md").ok().unwrap().revision,"scope":["Fixture correctness"],"author_name":"Fixture","author_email":"fixture@example.invalid"})).await;
    assert_eq!(r.status(), StatusCode::OK, "{}", json(r).await);
    view(a).await
}
async fn approve(a: &App, v: &Value) {
    let r = request(
        a.clone(),
        "POST",
        "/api/maintenance/recursive/approve",
        body!({"id":v["session"]["batch"]["id"],"version":v["session"]["version"]}),
    )
    .await;
    assert_eq!(r.status(), StatusCode::OK, "{}", json(r).await);
}
async fn settle_cycle(a: &App) {
    let v = view(a).await;
    let id = v["session"]["cycle"]["id"].as_str().unwrap().to_owned();
    assert_eq!(finished(a, &id).await["status"], "completed");
    handoff::dispatch(a).await.ok().unwrap();
    if let Some(child) = handoff::load(a, &id).ok().unwrap().and_then(|x| x.child_id) {
        assert_eq!(finished(a, &child).await["status"], "completed");
        // A tick can read its list of jobs before the adaptive worker claims
        // the Integrator. It must not settle (and drop) that cycle as Builder-only.
        let s = maintenance::load(a).ok().flatten().unwrap();
        recursive::settle(a, &s, std::slice::from_ref(&id))
            .await
            .ok()
            .unwrap();
        assert_eq!(view(a).await["session"]["cycle"]["id"], id);
    }
    tick(a).await;
    if let Some(commit) = view(a).await["session"]["batch"]["commit_run"]
        .as_str()
        .map(str::to_owned)
    {
        assert_eq!(finished(a, &commit).await["status"], "completed");
        tick(a).await;
    }
}
#[tokio::test]
async fn recursive_two_cumulative_commits_then_two_clean_sweeps_retained_after_restart() {
    let root = tempfile::tempdir().unwrap();
    let a = recursive_fixture(root.path(), 2);
    let source_head = std::process::Command::new("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(root.path())
        .output()
        .unwrap()
        .stdout;
    let d = draft(&a, &Uuid::new_v4().to_string()).await;
    approve(&a, &d).await;
    let first_id = view(&a).await["session"]["cycle"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut heads = Vec::new();
    for n in 0..4 {
        if n > 0 {
            tick(&a).await;
        }
        settle_cycle(&a).await;
        if n == 0 {
            let s = maintenance::load(&a).ok().unwrap().unwrap();
            assert!(s.batch.as_ref().unwrap().coverage.is_empty());
            let status = root
                .path()
                .join(".spec-isolated")
                .join(s.batch.as_ref().unwrap().binding.checkout_id())
                .join(format!(".spec-runs/run-{first_id}/status"));
            fs::File::open(status)
                .unwrap()
                .set_times(fs::FileTimes::new().set_modified(UNIX_EPOCH + Duration::from_secs(1)))
                .unwrap();
        }
        heads.push(
            view(&a).await["session"]["batch"]["head"]
                .as_str()
                .unwrap()
                .to_owned(),
        );
    }
    assert_ne!(heads[0], heads[1]);
    assert_eq!(heads[1], heads[3]);
    let s = maintenance::load(&a).ok().unwrap().unwrap();
    let b = s.batch.as_ref().unwrap();
    assert_eq!(b.status, "exhausted");
    assert_eq!(b.reserved, 4);
    assert_eq!(b.completed, 4);
    assert_eq!(b.clean_sweeps, 2);
    assert_eq!(
        b.cycle_history.iter().map(|c| c.number).collect::<Vec<_>>(),
        [1, 2, 3, 4]
    );
    let checkout = root
        .path()
        .join(".spec-isolated")
        .join(b.binding.checkout_id());
    assert_eq!(
        fs::read_to_string(checkout.join("source.txt")).unwrap(),
        "2"
    );
    assert!(
        checkout
            .join(format!(".spec-runs/run-{first_id}/result.json"))
            .exists(),
        "Old pinned evidence was pruned by a subsequent actual launcher invocation"
    );
    assert_eq!(
        fs::read_to_string(root.path().join("source.txt")).unwrap(),
        "0"
    );
    assert_eq!(
        source_head,
        std::process::Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(root.path())
            .output()
            .unwrap()
            .stdout
    );
    let mut restarted = app(root.path());
    restarted.remote = a.remote.clone();
    let retained_path = format!("/api/maintenance/recursive/{}/cycles/{first_id}", b.id);
    let retained = request(restarted.clone(), "GET", &retained_path, Value::Null).await;
    assert_eq!(retained.status(), StatusCode::OK);
    let retained = json(retained).await;
    assert_eq!(retained["id"], first_id);
    assert_eq!(retained["runs"][0]["stage"], "builder");
    assert_eq!(retained["runs"][1]["stage"], "integrator");
    assert_eq!(retained["runs"][2]["commit"], true);
    assert!(
        retained["report"]
            .as_str()
            .unwrap()
            .contains("Synthetic fixture increment")
    );
    tick(&restarted).await;
    assert!(checkout.join(".spec-runs/task-v1.json").exists());
    assert!(
        root.path()
            .join(".git/spec-harness")
            .join(format!("retained-{}", b.binding.checkout_id()))
            .exists()
    );
    assert!(
        !root
            .path()
            .join(".git/spec-harness/maintenance-owner.json")
            .exists()
    );
    assert_eq!(view(&restarted).await["session"]["status"], "retained");
    let launches = fs::read_to_string(root.path().join("launches")).unwrap();
    assert_eq!(launches.lines().count(), 8);
    // Duplicate approval never renews authority or launches another batch.
    let response = request(
        restarted.clone(),
        "POST",
        "/api/maintenance/recursive/approve",
        body!({"id":b.id,"version":s.version}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CONFLICT);
    // An explicit new batch retains cumulative task HEAD and monotonic generation.
    let renewed = draft(&restarted, &Uuid::new_v4().to_string()).await;
    assert_eq!(renewed["session"]["batch"]["head"], b.head);
    assert_eq!(
        renewed["session"]["batch"]["binding"]["checkout_id"],
        b.binding.checkout_id()
    );
    assert!(renewed["session"]["generation"].as_u64().unwrap() > s.generation);
    assert_eq!(renewed["session"]["batch"]["reserved"], 0);
    assert!(renewed["session"]["batch"].get("cycle_history").is_none());
    assert_eq!(
        request(restarted.clone(), "GET", &retained_path, Value::Null)
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    let reused = request(restarted.clone(), "POST", "/api/maintenance/recursive/draft",
        body!({"id":b.id,"version":renewed["session"]["version"],"name":"a.md","revision":read(&restarted.root,"a.md").ok().unwrap().revision,"scope":["Fixture correctness"],"author_name":"Fixture","author_email":"fixture@example.invalid"})).await;
    assert_eq!(reused.status(), StatusCode::CONFLICT);
    approve(&restarted, &renewed).await;
    settle_cycle(&restarted).await;
    tick(&restarted).await;
    settle_cycle(&restarted).await;
    tick(&restarted).await;
    assert_eq!(
        view(&restarted).await["session"]["batch"]["status"],
        "exhausted"
    );
    assert_eq!(
        fs::read_to_string(checkout.join("source.txt")).unwrap(),
        "2"
    );
}
#[tokio::test]
async fn recursive_cancel_tombstone_blocks_a_late_draft_without_a_session() {
    let root = tempfile::tempdir().unwrap();
    let a = recursive_fixture(root.path(), 0);
    let id = Uuid::new_v4().to_string();
    assert_eq!(
        request(
            a.clone(),
            "POST",
            "/api/maintenance/recursive/cancel",
            body!({"id":id})
        )
        .await
        .status(),
        StatusCode::OK
    );
    let response=request(a.clone(),"POST","/api/maintenance/recursive/draft",body!({"id":id,"version":0,"name":"a.md","revision":read(&a.root,"a.md").ok().unwrap().revision,"scope":["Fixture correctness"],"author_name":"Fixture","author_email":"fixture@example.invalid"})).await;
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert!(!root.path().join("launches").exists());
}
#[tokio::test]
async fn recursive_expiry_survives_restart_and_blocks_new_admission() {
    let root = tempfile::tempdir().unwrap();
    let a = recursive_fixture(root.path(), 0);
    let d = draft(&a, &Uuid::new_v4().to_string()).await;
    approve(&a, &d).await;
    settle_cycle(&a).await;
    let mut s = maintenance::load(&a).ok().unwrap().unwrap();
    let b = s.batch.as_mut().unwrap();
    b.started = recursive::now() - 3601;
    b.deadline = b.started + 3600;
    b.clock = b.started;
    maintenance::persist(&a, &mut s).ok().unwrap();
    let mut restarted = app(root.path());
    restarted.remote = a.remote.clone();
    tick(&restarted).await;
    let v = view(&restarted).await;
    assert_eq!(v["session"]["batch"]["status"], "paused_limit");
    assert!(v["session"]["cycle"].is_null());
    assert_eq!(
        fs::read_to_string(root.path().join("launches"))
            .unwrap()
            .lines()
            .count(),
        1
    );
}
