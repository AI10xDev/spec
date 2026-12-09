use super::*;
use serde_json::{Value, json as body};

fn fixture(root: &FsPath) -> App {
    let mut state = app(root);
    let runner = root.join("workflow-runner");
    state.remote = Some(workflow_remote_fixture(root, &runner));
    fs::write(
        &runner,
        r#"#!/bin/bash
if [[ ${1:-} == --workflow-version ]]; then printf 'spec-workflow-v1\n'; exit 0; fi
[[ $# == 1 && -f $1 && $SPEC_BUILD_AUTO == 1 ]] || exit 90
echo builder
if [[ -f "$HOME/hold-build" ]]; then
    touch "$HOME/build-started"
    sleep 60
fi
python3 - <<'PY'
import json, os
with open(os.environ['SPEC_BUILD_RESULT_FILE'], 'x') as output:
    json.dump(dict(version=1, stage=os.environ['SPEC_BUILD_STAGE'], report='Builder fixture report'), output)
PY
"#,
    )
    .unwrap();
    fs::set_permissions(runner, fs::Permissions::from_mode(0o700)).unwrap();
    state
}

async fn build(state: &App, name: &str) -> String {
    let revision = read(&state.root, name).ok().unwrap().revision;
    let response = request(
        state.clone(),
        "POST",
        "/api/runs",
        body!({"name":name, "revision":revision}),
    )
    .await;
    assert_eq!(
        response.status(),
        StatusCode::OK,
        "{}",
        json(response).await
    );
    json(response).await["id"].as_str().unwrap().to_owned()
}

async fn start_optimization(state: &App, input: Value) -> String {
    let response = request(state.clone(), "POST", "/api/optimize", input).await;
    assert_eq!(
        response.status(),
        StatusCode::OK,
        "{}",
        json(response).await
    );
    json(response).await["id"].as_str().unwrap().to_owned()
}

async fn terminal(state: &App, id: &str, status: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let response = request(
                state.clone(),
                "GET",
                &format!("/api/runs/{id}"),
                Value::Null,
            )
            .await;
            assert_eq!(response.status(), StatusCode::OK);
            let output = json(response).await;
            if output["recoverable"] == false {
                assert_eq!(output["status"], status, "{output}");
                return output;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("run did not reach a terminal status within 15 seconds")
}

fn objective(command: &str) -> Value {
    body!({
        "name": "objective.optim",
        "content": format!("\n{}\n", body!({
            "version": 1,
            "objectives": [{
                "name": "throughput",
                "command": ["python3", "-c", command],
                "measure": ["python3", "-c", "from pathlib import Path; p=Path('score'); print(p.read_text() if p.exists() else 0)"],
                "direction": "maximize",
                "absolute_tolerance": 0,
                "relative_tolerance": 0,
                "patience": 2
            }]
        }))
    })
}

#[tokio::test]
async fn optimization_real_python_reports_gains_and_persists_separately_from_builds() {
    for name in ["a.md", "optimization"] {
        let root = tempfile::tempdir().unwrap();
        let state = fixture(root.path());
        assert_eq!(
            json(request(state.clone(), "GET", "/api/optimize", Value::Null).await).await,
            Value::Null
        );
        fs::write(root.path().join(name), "Pending requirement\n").unwrap();
        let build_id = build(&state, name).await;
        let original = terminal(&state, &build_id, "completed").await;
        assert_eq!(original["output"], "builder\n");
        assert_eq!(original["continuable"], true);
        assert_eq!(
            json(request(state.clone(), "GET", "/api/optimize", Value::Null).await).await,
            Value::Null
        );
        let build_directory = root.path().join(format!(".spec-runs/run-{build_id}"));
        let invocation = fs::read(build_directory.join("invocation")).unwrap();
        let log = build_directory.join(format!("{name}.out"));
        assert_eq!(
            invocation,
            format!(
                "{}\0build\0{name}\0{}\0",
                root.path().display(),
                log.display()
            )
            .into_bytes()
        );
        let stored_build =
            fs::read(root.path().join(format!(".spec-output/{build_id}.json"))).unwrap();
        let input = objective(
            "import os; from pathlib import Path; Path('score').write_text(str(min(int(os.environ['SPEC_OPTIM_ITERATION']),2)))",
        );
        fs::write(
            root.path().join(".bash_history"),
            "nohup python3 timelock.py unlock input output &\ncat nohup.out\n",
        )
        .unwrap();

        // The editor document has never been saved, and no root config exists.
        assert!(!fs::read_dir(root.path()).unwrap().any(|entry| {
            entry
                .unwrap()
                .path()
                .extension()
                .is_some_and(|ext| ext == "optim")
        }));
        let id = start_optimization(&state, input.clone()).await;
        let output = terminal(&state, &id, "completed").await;
        assert_eq!(output["name"], "optimization");
        assert_eq!(output["continuable"], false);
        assert!(
            state
                .jobs
                .lock()
                .unwrap()
                .iter()
                .find(|job| job.id == id)
                .unwrap()
                .optimization
        );
        let directory = root.path().join(format!(".spec-runs/run-{id}"));
        assert!(!directory.join("snapshot.md").exists());
        assert!(!directory.join("invocation").exists());
        let report = fs::read_to_string(directory.join("report.jsonl")).unwrap();
        assert_eq!(
            fs::read_to_string(directory.join("progress.log")).unwrap(),
            report
        );
        assert_eq!(output["output"], report);
        assert_eq!(
            fs::read_to_string(directory.join("optimization.out")).unwrap(),
            report
        );
        let events: Vec<Value> = report
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(events[0]["event"], "start");
        let config = PathBuf::from(events[0]["config"].as_str().unwrap());
        assert!(config.is_absolute());
        assert_eq!(config.parent().unwrap(), root.path().join("projects"));
        assert_eq!(config.extension().unwrap(), "optim");
        assert_ne!(config.file_name().unwrap(), input["name"].as_str().unwrap());
        assert_eq!(
            fs::read(&config).unwrap(),
            input["content"].as_str().unwrap().as_bytes()
        );
        let metadata = fs::symlink_metadata(&config).unwrap();
        assert!(metadata.is_file());
        assert_eq!(metadata.permissions().mode() & 0o777, 0o600);
        assert!(!root.path().join(input["name"].as_str().unwrap()).exists());
        assert_eq!(events[0]["project"], root.path().to_str().unwrap());
        assert_eq!(events[0]["filename"], name);
        assert_eq!(events[0]["output"], log.to_str().unwrap());
        assert_eq!(
            events[0]["source"],
            build_directory.join("invocation").to_str().unwrap()
        );
        let iterations: Vec<_> = events
            .iter()
            .filter(|event| event["event"] == "iteration")
            .collect();
        assert_eq!(iterations.len(), 4);
        assert_eq!(
            iterations
                .iter()
                .map(|event| event["gain"].clone())
                .collect::<Vec<_>>(),
            body!([1.0, 1.0, 0.0, 0.0]).as_array().unwrap().clone()
        );
        assert_eq!(
            iterations
                .iter()
                .map(|event| event["marginal_difference"].clone())
                .collect::<Vec<_>>(),
            body!([null, 0.0, -1.0, 0.0]).as_array().unwrap().clone()
        );
        assert_eq!(events.last().unwrap()["outcome"], "converged");
        assert_eq!(
            events.last().unwrap()["objectives"][0]["cumulative_gain"],
            2.0
        );
        let commands = fs::read_to_string(directory.join("commands.log")).unwrap();
        assert!(commands.contains("throughput iteration=0 measure"));
        assert!(commands.contains("throughput iteration=4 command"));
        assert_eq!(
            fs::read(build_directory.join("invocation")).unwrap(),
            invocation
        );
        assert_eq!(
            fs::read(root.path().join(format!(".spec-output/{build_id}.json"))).unwrap(),
            stored_build
        );
        assert_eq!(
            fs::read_to_string(root.path().join(name)).unwrap(),
            "Pending requirement\n"
        );

        let remote = state.remote.clone();
        drop(state);
        let mut fresh = app(root.path());
        fresh.remote = remote;
        assert_eq!(
            json(request(fresh.clone(), "GET", "/api/optimize", Value::Null).await).await,
            output
        );
        assert_eq!(
            json(
                request(
                    fresh.clone(),
                    "GET",
                    &format!("/api/files/{name}/run"),
                    Value::Null
                )
                .await
            )
            .await,
            original
        );
        let response = request(
            fresh.clone(),
            "POST",
            &format!("/api/runs/{id}/continue"),
            body!({}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::CONFLICT);
        assert!(
            json(response).await["error"]
                .as_str()
                .unwrap()
                .contains("completed build")
        );

        // Advancing the build pointer must not replace the optimizer pointer either.
        let next_build = build(&fresh, name).await;
        terminal(&fresh, &next_build, "completed").await;
        let offline = app(root.path());
        assert_eq!(
            json(request(offline.clone(), "GET", "/api/optimize", Value::Null).await).await,
            output
        );
        assert_eq!(
            json(
                request(
                    offline,
                    "GET",
                    &format!("/api/files/{name}/run"),
                    Value::Null
                )
                .await
            )
            .await["id"],
            next_build
        );

        // Reusing the editor name must create a new upload, not overwrite the old one.
        let mut next_input = objective("from pathlib import Path; Path('score').write_text('3')");
        // The 1 MiB config limit is independent of the smaller build snapshot limit.
        let content = next_input["content"].as_str().unwrap();
        next_input["content"] = body!(format!(
            "{content}{}",
            " ".repeat(1024 * 1024 - content.len())
        ));
        let next_id = start_optimization(&fresh, next_input.clone()).await;
        let next_output = terminal(&fresh, &next_id, "completed").await;
        let next_start: Value = serde_json::from_str(
            next_output["output"]
                .as_str()
                .unwrap()
                .lines()
                .next()
                .unwrap(),
        )
        .unwrap();
        let next_config = PathBuf::from(next_start["config"].as_str().unwrap());
        assert_ne!(next_config, config);
        assert_eq!(next_config.parent().unwrap(), root.path().join("projects"));
        assert_eq!(next_config.extension().unwrap(), "optim");
        assert_eq!(
            fs::read(next_config).unwrap(),
            next_input["content"].as_str().unwrap().as_bytes()
        );
        assert_eq!(
            fs::read(config).unwrap(),
            input["content"].as_str().unwrap().as_bytes()
        );
        assert!(!root.path().join(input["name"].as_str().unwrap()).exists());
    }
}

#[tokio::test]
async fn optimization_pointer_preserves_legacy_regular_file_records() {
    let root = tempfile::tempdir().unwrap();
    let state = app(root.path());
    let mut regular = persisted_job(&Uuid::new_v4().to_string(), "0".repeat(64), false);
    regular.name = "optimization".into();
    recovery::persist(&state, &regular).ok().unwrap();
    recovery::set_latest(&state, &regular).ok().unwrap();

    // Records from before Optimize have no optimization flag.
    let mut legacy = serde_json::to_value(&regular).unwrap();
    legacy.as_object_mut().unwrap().remove("optimization");
    let legacy = serde_json::to_vec(&legacy).unwrap();
    let record = root
        .path()
        .join(format!(".spec-output/{}.json", regular.id));
    fs::write(&record, &legacy).unwrap();
    let file_pointer = root.path().join(format!(
        ".spec-output/latest-{:x}",
        Sha256::digest(b"optimization")
    ));
    assert_eq!(fs::read_to_string(&file_pointer).unwrap(), regular.id);
    assert_eq!(
        json(request(app(root.path()), "GET", "/api/optimize", Value::Null).await).await,
        Value::Null
    );

    let mut optimizer = persisted_job(&Uuid::new_v4().to_string(), "0".repeat(64), false);
    optimizer.name = "optimization".into();
    optimizer.optimization = true;
    recovery::persist(&state, &optimizer).ok().unwrap();
    recovery::set_latest(&state, &optimizer).ok().unwrap();
    let optimizer_pointer = root.path().join(".spec-output/latest-optimization");
    assert_eq!(
        fs::read_to_string(&optimizer_pointer).unwrap(),
        optimizer.id
    );
    assert_eq!(fs::read_to_string(&file_pointer).unwrap(), regular.id);
    assert_eq!(fs::read(&record).unwrap(), legacy);
    for (route, id, continuable) in [
        ("/api/files/optimization/run", &regular.id, true),
        ("/api/optimize", &optimizer.id, false),
    ] {
        let response = request(app(root.path()), "GET", route, Value::Null).await;
        assert_eq!(response.status(), StatusCode::OK);
        let output = json(response).await;
        assert_eq!(output["id"], *id);
        assert_eq!(output["continuable"], continuable);
    }

    // A valid ID of the wrong run kind must not cross the namespace boundary.
    fs::write(&optimizer_pointer, &regular.id).unwrap();
    fs::write(&file_pointer, &optimizer.id).unwrap();
    for route in ["/api/optimize", "/api/files/optimization/run"] {
        let response = request(app(root.path()), "GET", route, Value::Null).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(json(response).await["error"], "Latest run kind mismatch");
    }
}

#[tokio::test]
async fn optimization_invalid_uploaded_json_fails_durably_without_root_fallback() {
    let root = tempfile::tempdir().unwrap();
    let state = fixture(root.path());
    fs::write(root.path().join("a.md"), "Pending requirement\n").unwrap();
    let build_id = build(&state, "a.md").await;
    let mut original = terminal(&state, &build_id, "completed").await;
    assert_eq!(original["approvable"], true);
    let valid = objective("from pathlib import Path; Path('fallback-used').touch()");
    let local_config = root.path().join("objective.optim");
    fs::write(&local_config, valid["content"].as_str().unwrap()).unwrap();
    let input = body!({"name": "objective.optim", "content": "{invalid uploaded JSON\n"});
    let id = start_optimization(&state, input.clone()).await;
    let output = terminal(&state, &id, "failed (exit status: 1)").await;
    assert_eq!(output["continuable"], false);
    assert!(
        output["output"]
            .as_str()
            .unwrap()
            .contains("JSONDecodeError")
    );
    let directory = root.path().join(format!(".spec-runs/run-{id}"));
    let report = fs::read_to_string(directory.join("report.jsonl")).unwrap();
    assert_eq!(output["output"], report);
    let events: Vec<Value> = report
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(events[0]["event"], "start");
    let config = PathBuf::from(events[0]["config"].as_str().unwrap());
    assert!(config.is_absolute());
    assert_eq!(config.parent().unwrap(), root.path().join("projects"));
    assert_eq!(
        fs::read(config).unwrap(),
        input["content"].as_str().unwrap().as_bytes()
    );
    let final_event = events.last().unwrap();
    assert_eq!(final_event["event"], "final");
    assert_eq!(final_event["outcome"], "failed");
    assert!(
        final_event["error"]
            .as_str()
            .unwrap()
            .contains("JSONDecodeError")
    );
    assert_eq!(
        fs::read_to_string(local_config).unwrap(),
        valid["content"].as_str().unwrap()
    );
    assert!(!root.path().join("fallback-used").exists());
    assert_eq!(fs::read_to_string(directory.join("status")).unwrap(), "1\n");
    let fresh = app(root.path());
    assert_eq!(
        json(request(fresh.clone(), "GET", "/api/optimize", Value::Null).await).await,
        output
    );
    // Offline recovery preserves the report but cannot authorize a remote handoff.
    original["approvable"] = body!(false);
    original["approval_blocker"] = body!("The execution configuration differs from this Builder's saved configuration. Restore its original SSH target, workspace, key and client, or start a new Builder with the current configuration.");
    assert_eq!(
        json(request(fresh, "GET", "/api/files/a.md/run", Value::Null).await).await,
        original
    );
}

#[tokio::test]
async fn optimization_bad_requests_do_not_create_jobs_or_uploads() {
    let root = tempfile::tempdir().unwrap();
    let state = fixture(root.path());
    let valid = objective("pass");
    for name in [
        "",
        "../objective.optim",
        "/objective.optim",
        "nested/objective.optim",
        "nested\\objective.optim",
        ".hidden.optim",
        "bad:name.optim",
        "bad\nname.optim",
        "bad\0name.optim",
    ] {
        let response = request(
            state.clone(),
            "POST",
            "/api/optimize",
            body!({"name": name, "content": valid["content"]}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "name: {name:?}");
    }
    for content in [
        String::new(),
        " \n\t".into(),
        "{\0}".into(),
        "x".repeat(1024 * 1024 + 1),
        "\u{e9}".repeat(512 * 1024 + 1),
    ] {
        let response = request(
            state.clone(),
            "POST",
            "/api/optimize",
            body!({"name": "objective.optim", "content": content}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
    for input in [
        body!({}),
        body!({"name": "objective.optim"}),
        body!({"content": valid["content"]}),
    ] {
        let response = request(state.clone(), "POST", "/api/optimize", input).await;
        assert!(response.status().is_client_error());
    }
    assert!(state.jobs.lock().unwrap().is_empty());
    assert!(!root.path().join(".spec-runs").exists());
    assert!(!root.path().join("projects").exists());
    assert!(!root.path().join("objective.optim").exists());
    assert_eq!(
        json(request(state, "GET", "/api/optimize", Value::Null).await).await,
        Value::Null
    );
}

#[tokio::test]
async fn performance_validates_project_and_optional_spec_before_launch() {
    let root = tempfile::tempdir().unwrap();
    let state = fixture(root.path());
    for project in [
        "",
        "  ",
        "../other",
        "a/../../other",
        "bad\npath",
        "bad\0path",
    ] {
        let response = request(
            state.clone(),
            "POST",
            "/api/optimize",
            body!({"project": project, "spec": null}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
    for spec in [
        body!({"name": "instructions.opt", "content": ""}),
        body!({"name": "instructions.md", "content": "\0"}),
        body!({"name": "../instructions", "content": "{}"}),
        body!({"name": "instructions", "content": "\"".repeat(600_000)}),
    ] {
        let response = request(
            state.clone(),
            "POST",
            "/api/optimize",
            body!({"project": ".", "spec": spec}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
    // Mixed contracts cannot fall back to the legacy optimizer and ignore the project.
    let response = request(
        state.clone(),
        "POST",
        "/api/optimize",
        body!({"project": ".", "name": "legacy.optim", "content": "{}"}),
    )
    .await;
    assert!(response.status().is_client_error());
    assert!(state.jobs.lock().unwrap().is_empty());
    assert!(!root.path().join(".spec-runs").exists());
}

#[tokio::test]
async fn performance_project_runs_embedded_pipelines_and_recovers_metrics() {
    for spec_name in [
        None,
        Some("instructions.opt"),
        Some("instructions.md"),
        Some("instructions"),
    ] {
        let root = tempfile::tempdir().unwrap();
        let state = fixture(root.path());
        let project = root.path().join("project with spaces;literal");
        fs::create_dir(&project).unwrap();
        fs::create_dir(project.join("curated")).unwrap();
        fs::create_dir(project.join("spec-training")).unwrap();
        // Transport fixtures, not claims of actual Docker or model performance.
        fs::write(project.join("spec-training/environment.py"),
            "def evaluate_directory(**kwargs):\n    return {'score': 1.0, 'tests': ['pass'], 'snapshot_sha256': 'a' * 64}\n").unwrap();
        let binary = project.join("fixture-model");
        fs::write(&binary, r#"#!/usr/bin/python3
import json, pathlib, sys
out = pathlib.Path(sys.argv[-1])
out.mkdir()
metrics = {'accuracy': 0.5, 'mean_nll': 0.7, 'trajectory_exact_match': 0.5,
           'per_trajectory_accuracy': {'episode': 0.5},
           'predictions': {f'step-{i:05}': 0 for i in range(12000)}}
report = {'before': metrics, 'after': metrics,
          'benchmark': {'status': 'not_run', 'reason': 'transport fixture'},
          'validation_nll_improved': False, 'validation_nll_plateau': False,
          'convergence_scope': 'Transport fixture only', 'policy_value_scope': 'No policy value measured'}
(out / 'report.json').write_text(json.dumps(report))
header = json.dumps({'weight': {'dtype': 'F32', 'shape': [1], 'data_offsets': [0, 4]}}).encode()
(out / 'student.safetensors').write_bytes(len(header).to_bytes(8, 'little') + header + b'\0' * 4)
"#).unwrap();
        fs::set_permissions(&binary, fs::Permissions::from_mode(0o700)).unwrap();
        let manifest = body!({
            "pipeline_root": ".",
            "dataset": {"source_dir": "curated", "editable_files": ["solution.py"],
                "test_commands": [["python3", "test_solution.py"]],
                "image": format!("fixture@sha256:{}", "a".repeat(64))},
            "model": {"binary": "fixture-model", "args": ["--fixture"], "timeout_seconds": 10}
        })
        .to_string();
        let spec = match spec_name {
            Some(name) => body!({"name": name, "content": manifest}),
            None => {
                fs::write(project.join("performance.json"), &manifest).unwrap();
                Value::Null
            }
        };
        let id = start_optimization(
            &state,
            body!({"project": "project with spaces;literal", "spec": spec}),
        )
        .await;
        let output = terminal(&state, &id, "completed").await;
        assert_eq!(output["name"], "optimization");
        assert_eq!(output["continuable"], false);
        let directory = root.path().join(format!(".spec-runs/run-{id}"));
        let report = fs::read_to_string(directory.join("report.jsonl")).unwrap();
        let final_event: Value = serde_json::from_str(report.lines().last().unwrap()).unwrap();
        assert_eq!(final_event["outcome"], "completed");
        assert_eq!(final_event["project"], project.to_str().unwrap());
        assert_eq!(final_event["metrics"]["dataset_pipe"]["score"], 1.0);
        assert_eq!(
            final_event["metrics"]["model_pipeline"]["after"]["accuracy"],
            0.5
        );
        assert!(output["output"].as_str().unwrap().contains("stage_metrics"));
        assert!(
            fs::metadata(directory.join("model/report.json"))
                .unwrap()
                .len()
                > MAX_OUTPUT as u64
        );
        assert!(final_event["metrics"]["model_pipeline"]["after"]["predictions"].is_null());
        let (_, recovered, _) = state
            .remote
            .as_ref()
            .unwrap()
            .snapshot(&id, false, "optimization")
            .await
            .unwrap();
        let recovered_final: Value = serde_json::from_slice(
            recovered
                .split(|byte| *byte == b'\n')
                .rfind(|line| !line.is_empty())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(recovered_final, final_event);
        assert!(
            final_event["artifacts"]["model_pipeline"]
                .as_str()
                .unwrap()
                .ends_with("/model/report.json")
        );
        assert!(!directory.join("invocation").exists());
        assert!(!directory.join("snapshot.md").exists());
        if let Some(name) = spec_name {
            assert_eq!(final_event["spec"], name);
            assert!(!project.join(name).exists());
            assert!(!root.path().join(name).exists());
        }
        let mut fresh = app(root.path());
        fresh.remote = state.remote.clone();
        assert_eq!(
            json(request(fresh, "GET", "/api/optimize", Value::Null).await).await,
            output
        );
    }
}

#[tokio::test]
async fn performance_missing_configuration_reports_failure_without_prior_build_discovery() {
    let root = tempfile::tempdir().unwrap();
    let state = fixture(root.path());
    let id = start_optimization(&state, body!({"project": ".", "spec": null})).await;
    let output = terminal(&state, &id, "failed (exit status: 1)").await;
    assert!(
        output["output"]
            .as_str()
            .unwrap()
            .contains("performance.json")
    );
    assert!(output["output"].as_str().unwrap().contains("configuration"));
    assert!(!output["output"].as_str().unwrap().contains("no initial"));
}

#[tokio::test]
async fn project_optimization_keeps_original_poll_cancel_and_restart_contract() {
    let root = tempfile::tempdir().unwrap();
    let state = fixture(root.path());
    let project = root.path().join("legacy-project");
    fs::create_dir_all(project.join("curated")).unwrap();
    fs::create_dir(project.join("spec-training")).unwrap();
    fs::write(
        project.join("spec-training/environment.py"),
        r#"
def evaluate_directory(**kwargs):
    import os, pathlib, time
    assert 'SPEC_EXECUTION_PROFILE' not in os.environ
    assert 'SPEC_EXECUTION_API_KEY' not in os.environ
    pathlib.Path(os.environ['HOME'], 'dataset-started').touch()
    time.sleep(60)
"#,
    )
    .unwrap();
    let binary = project.join("fixture-model");
    fs::write(&binary, "#!/bin/sh\nexit 99\n").unwrap();
    fs::set_permissions(&binary, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(
        project.join("performance.json"),
        body!({
            "pipeline_root": ".",
            "dataset": {"source_dir": "curated", "editable_files": ["solution.py"],
                "test_commands": [["python3", "test_solution.py"]],
                "image": format!("fixture@sha256:{}", "a".repeat(64))},
            "model": {"binary": "fixture-model", "args": ["--fixture"], "timeout_seconds": 10}
        })
        .to_string(),
    )
    .unwrap();
    assert_eq!(
        request(
            state.clone(),
            "PUT",
            "/api/settings",
            body!({
                "provider": "openai", "model": "unused", "endpoint": "https://api.openai.com/v1",
                "apiVersion": "", "apiKey": "must-not-upload"
            })
        )
        .await
        .status(),
        StatusCode::OK
    );
    let input = body!({"project": "legacy-project", "spec": null});
    let id = start_optimization(&state, input.clone()).await;
    wait_for_file(&root.path().join("dataset-started")).await;
    let directory = root.path().join(format!(".spec-runs/run-{id}"));
    assert!(!directory.join("execution-profile.json").exists());
    assert_eq!(state.jobs.lock().unwrap().len(), 1);
    assert!(state.jobs.lock().unwrap()[0].optimization);
    assert!(!root.path().join(".performance-output").exists());
    assert!(!root.path().join(".performance-runs").exists());
    let live = json(
        request(
            state.clone(),
            "GET",
            &format!("/api/runs/{id}"),
            Value::Null,
        )
        .await,
    )
    .await;
    assert_eq!(live["id"], id);
    assert_eq!(live["name"], "optimization");
    assert_eq!(live["continuable"], false);
    assert_eq!(
        request(state.clone(), "POST", "/api/optimize", input.clone())
            .await
            .status(),
        StatusCode::CONFLICT
    );
    detach_and_wait(&state).await;
    let mut fresh = app(root.path());
    fresh.remote = state.remote.clone();
    let latest = json(request(fresh.clone(), "GET", "/api/optimize", Value::Null).await).await;
    assert_eq!(latest["id"], id);
    assert_eq!(latest["status"], "running");
    assert_eq!(latest["recoverable"], true);
    let runs = json(request(fresh.clone(), "GET", "/api/runs", Value::Null).await).await;
    assert_eq!(runs.as_array().unwrap().len(), 1);
    assert_eq!(runs[0]["id"], id);
    assert_eq!(runs[0]["kind"], "optimization");
    assert_eq!(
        request(fresh.clone(), "POST", "/api/optimize", input)
            .await
            .status(),
        StatusCode::CONFLICT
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
        StatusCode::OK
    );
    let cancelled = terminal(&fresh, &id, "cancelled").await;
    assert_eq!(
        fs::read_to_string(directory.join("status")).unwrap(),
        "130\n"
    );
    assert_eq!(
        json(request(app(root.path()), "GET", "/api/optimize", Value::Null).await).await,
        cancelled
    );
    assert_eq!(
        request(fresh, "GET", "/api/performance", Value::Null).await.status(),
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn optimization_remote_disabled_does_not_create_a_job() {
    let root = tempfile::tempdir().unwrap();
    let state = app(root.path());
    assert_eq!(
        json(request(state.clone(), "GET", "/api/optimize", Value::Null).await).await,
        Value::Null
    );
    let response = request(state.clone(), "POST", "/api/optimize", objective("pass")).await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert!(
        json(response).await["error"]
            .as_str()
            .unwrap()
            .contains("Remote execution is disabled")
    );
    assert!(state.jobs.lock().unwrap().is_empty());
    assert!(!root.path().join(".spec-runs").exists());
    assert!(!root.path().join("projects").exists());
}

#[tokio::test]
async fn optimization_mutual_exclusion_restart_and_cancellation_kill_descendants() {
    let root = tempfile::tempdir().unwrap();
    let state = fixture(root.path());
    fs::write(root.path().join("a.md"), "Pending requirement\n").unwrap();
    fs::write(root.path().join("hold-build"), "").unwrap();
    let build_id = build(&state, "a.md").await;
    wait_for_file(&root.path().join("build-started")).await;
    let response = request(state.clone(), "POST", "/api/optimize", objective("pass")).await;
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert_eq!(state.jobs.lock().unwrap().len(), 1);
    assert!(!root.path().join("projects").exists());
    assert_eq!(
        request(
            state.clone(),
            "POST",
            &format!("/api/runs/{build_id}/cancel"),
            body!({})
        )
        .await
        .status(),
        StatusCode::OK
    );
    terminal(&state, &build_id, "cancelled").await;

    let input = objective(
        "import os, subprocess, time; from pathlib import Path; child=subprocess.Popen(['python3','-c','import time; time.sleep(60)']); Path('optimizer-pids').write_text(str(os.getpid())+' '+str(child.pid)); time.sleep(60)",
    );
    let (first, second) = tokio::join!(
        request(state.clone(), "POST", "/api/optimize", input.clone()),
        request(state.clone(), "POST", "/api/optimize", input.clone())
    );
    let (accepted, rejected) = if first.status() == StatusCode::OK {
        (first, second)
    } else {
        (second, first)
    };
    assert_eq!(accepted.status(), StatusCode::OK);
    assert_eq!(rejected.status(), StatusCode::CONFLICT);
    let id = json(accepted).await["id"].as_str().unwrap().to_owned();
    wait_for_file(&root.path().join("optimizer-pids")).await;
    assert_eq!(state.jobs.lock().unwrap().len(), 2);
    assert_eq!(
        fs::read_dir(root.path().join("projects")).unwrap().count(),
        1
    );
    let revision = read(root.path(), "a.md").ok().unwrap().revision;
    assert_eq!(
        request(
            state.clone(),
            "POST",
            "/api/runs",
            body!({"name":"a.md", "revision":revision})
        )
        .await
        .status(),
        StatusCode::CONFLICT
    );

    // Match backend shutdown before reopening the durable job in a fresh App.
    state
        .jobs
        .lock()
        .unwrap()
        .iter()
        .find(|job| job.id == id)
        .unwrap()
        .stop
        .send(RunControl::Detach)
        .unwrap();
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let guard = recovery::run_gate(&state, &id).await;
            if !state
                .jobs
                .lock()
                .unwrap()
                .iter()
                .find(|job| job.id == id)
                .unwrap()
                .attached
            {
                break;
            }
            drop(guard);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let remote = state.remote.clone();
    drop(state);
    let mut fresh = app(root.path());
    fresh.remote = remote;
    let running = json(request(fresh.clone(), "GET", "/api/optimize", Value::Null).await).await;
    assert_eq!(running["id"], id);
    assert_eq!(running["status"], "running");
    assert_eq!(running["recoverable"], true);
    assert_eq!(running["continuable"], false);
    assert!(running["output"].as_str().unwrap().contains("throughput"));
    assert_eq!(
        request(fresh.clone(), "POST", "/api/optimize", input)
            .await
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        request(
            fresh.clone(),
            "POST",
            "/api/runs",
            body!({"name":"a.md", "revision":revision})
        )
        .await
        .status(),
        StatusCode::CONFLICT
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
        StatusCode::OK
    );
    let cancelled = terminal(&fresh, &id, "cancelled").await;
    let directory = root.path().join(format!(".spec-runs/run-{id}"));
    assert_eq!(
        fs::read_to_string(directory.join("status")).unwrap(),
        "130\n"
    );
    assert!(!directory.join("snapshot.md").exists());
    for pid in fs::read_to_string(root.path().join("optimizer-pids"))
        .unwrap()
        .split_whitespace()
    {
        // A killed process can remain a zombie until the container's init reaps it.
        if let Ok(stat) = fs::read_to_string(format!("/proc/{pid}/stat")) {
            assert_eq!(
                stat.split(") ").nth(1).unwrap().chars().next(),
                Some('Z'),
                "child {pid} survived cancellation"
            );
        }
    }
    assert_eq!(
        json(request(app(root.path()), "GET", "/api/optimize", Value::Null).await).await,
        cancelled
    );
}
