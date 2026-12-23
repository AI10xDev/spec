use crate::tests::{app, json as response_json, request};
use crate::{App, Completion, remote::Remote, remote_chat, router, settings};
use axum::{
    Json, Router,
    body::Body,
    http::{Request, StatusCode},
    routing::post,
};
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tower::ServiceExt;

fn identity() -> Value {
    json!({"version": 1, "provider": "azure", "model": "gpt-6-astra", "available": true})
}

fn input() -> Value {
    json!({"name": "draft.md", "spec": "Current unsaved spec", "unsaved": true,
        "output": null, "messages": [{"role": "user", "content": "What is known?"}]})
}

fn quote(value: &Path) -> String {
    format!("'{}'", value.to_str().unwrap().replace('\'', "'\"'\"'"))
}

fn fixture() -> (tempfile::TempDir, App) {
    let root = tempfile::tempdir().unwrap();
    fs::set_permissions(root.path(), fs::Permissions::from_mode(0o700)).unwrap();
    let workspace = root.path().join("workspace");
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&workspace)
        .unwrap();
    let mut state = app(&workspace);
    let binary = root.path().join("fake-ssh");
    let helper = root.path().join("fixture.py");
    // Never execute or interpret SSH arguments. Only stdin distinguishes calls.
    fs::write(
        &helper,
        r#"import json, os, pathlib, sys, time
root = pathlib.Path(__file__).parent
(root / 'pid').write_text(str(os.getpid()))
header = sys.stdin.buffer.readline(64)
payload = sys.stdin.buffer.read(int(header.split()[1])) if header else b''
kind = 'answer' if payload else 'probe'
(root / 'argv.json').write_text(json.dumps(sys.argv[1:]))
if payload:
    (root / 'payload.json').write_bytes(payload)
with (root / 'calls').open('a') as calls:
    calls.write('A' if payload else 'P')
deadline = time.monotonic() + 8
while payload and (root / 'hold').exists() and time.monotonic() < deadline:
    time.sleep(0.01)
sys.stderr.buffer.write((root / 'stderr').read_bytes())
sys.stderr.buffer.flush()
sys.stdout.buffer.write((root / (kind + '.json')).read_bytes())
sys.stdout.buffer.flush()
sys.exit(int((root / 'exit').read_text()))
"#,
    )
    .unwrap();
    fs::write(&binary, format!(
        "#!/bin/sh\nexec /usr/bin/env -i HOME={} PATH=/usr/bin:/bin /usr/bin/python3 -I {} \"$@\"\n",
        quote(root.path()), quote(&helper),
    )).unwrap();
    fs::set_permissions(&binary, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(root.path().join("probe.json"), identity().to_string()).unwrap();
    let mut answer = identity();
    answer["answer"] = json!("Remote answer\nSecond line");
    fs::write(root.path().join("answer.json"), answer.to_string()).unwrap();
    fs::write(root.path().join("stderr"), "").unwrap();
    fs::write(root.path().join("exit"), "0").unwrap();
    state.remote = Some(Remote {
        binary,
        target: "fixture@host".into(),
        directory: workspace.to_str().unwrap().into(),
        key: None,
    });
    (root, state)
}

fn calls(root: &Path) -> String {
    fs::read_to_string(root.join("calls")).unwrap_or_default()
}

fn profile(endpoint: String, model: &str) -> settings::Profile {
    settings::Profile {
        provider: "huggingface".into(),
        model: model.into(),
        endpoint,
        api_version: String::new(),
        api_key: "fixture-only-secret".into(),
    }
}

fn local(state: &mut App, root: &Path, profile: &settings::Profile) {
    state.completion = Some(Completion::from_profile(profile).unwrap());
    state.settings = Arc::new(
        settings::Store::open(
            root.join("private/profile.json"),
            &state.root,
            &root.join("ui"),
            state.completion.as_ref(),
        )
        .ok()
        .unwrap(),
    );
}

#[tokio::test]
async fn remote_chat_only_capability_and_answer_keep_untrusted_text_on_stdin() {
    let (root, state) = fixture();
    for _ in 0..2 {
        let response = request(state.clone(), "GET", "/api/config", Value::Null).await;
        assert_eq!(response.status(), StatusCode::OK);
        let config = response_json(response).await;
        assert_eq!(config["chat"], true);
        assert_eq!(config["completion"], false);
    }
    assert_eq!(calls(root.path()), "P");
    let mut body = input();
    let malicious = "$(touch must-not-run); ' `false` --help";
    body["output"] = json!({"id": malicious, "status": "failed", "output": "Supplied log only", "truncated": false});
    body["spec"] = json!(malicious);
    body["messages"] = json!([
        {"role": "user", "content": "Earlier question"},
        {"role": "assistant", "content": "Earlier answer"},
        {"role": "user", "content": malicious},
    ]);
    let response = request(state.clone(), "POST", "/api/chat", body).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response_json(response).await,
        json!({"answer": "Remote answer\nSecond line", "contextTruncated": false})
    );
    assert_eq!(calls(root.path()), "PA");
    let payload: Value =
        serde_json::from_slice(&fs::read(root.path().join("payload.json")).unwrap()).unwrap();
    assert_eq!(payload["instructions"], crate::chat::PROMPT);
    assert!(
        payload["instructions"]
            .as_str()
            .unwrap()
            .contains("You have no tools")
    );
    assert!(payload.get("tools").is_none());
    let messages = payload["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 4);
    assert_eq!(messages[3], json!({"role": "user", "content": malicious}));
    let context: Value = serde_json::from_str(messages[0]["content"].as_str().unwrap()).unwrap();
    assert_eq!(context["output"]["id"], malicious);
    assert_eq!(context["spec"], malicious);
    assert_eq!(context["unsaved"], true);
    let argv: Vec<String> =
        serde_json::from_slice(&fs::read(root.path().join("argv.json")).unwrap()).unwrap();
    assert!(argv.iter().all(|arg| !arg.contains(malicious)));
    assert!(argv.iter().all(|arg| !arg.contains("Supplied log only")));
    let response = request(state.clone(), "POST", "/api/chat", input()).await;
    assert_eq!(response.status(), StatusCode::OK);
    let next_argv: Vec<String> =
        serde_json::from_slice(&fs::read(root.path().join("argv.json")).unwrap()).unwrap();
    assert_eq!(
        argv, next_argv,
        "client context must not select SSH commands"
    );
    assert!(!root.path().join("must-not-run").exists());
    assert!(state.jobs.lock().unwrap().is_empty());
    assert_eq!(fs::read_dir(&state.root).unwrap().count(), 0);
}

#[tokio::test]
async fn remote_chat_preserves_context_truncation_and_escaped_answer_budget() {
    let (root, state) = fixture();
    let mut body = input();
    body["spec"] = json!("s".repeat(64 * 1024 + 1));
    body["output"] = json!({"id": "displayed-id", "status": "running", "output": "o".repeat(64 * 1024 + 2), "truncated": true});
    // Six wire bytes per decoded byte must fit, not just 16 KiB of JSON.
    let answer = "\u{1}".repeat(16 * 1024);
    let mut wire = identity();
    wire["answer"] = json!(answer);
    fs::write(root.path().join("answer.json"), wire.to_string()).unwrap();
    let response = request(state, "POST", "/api/chat", body).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response_json(response).await,
        json!({"answer": answer, "contextTruncated": true})
    );
    let payload: Value =
        serde_json::from_slice(&fs::read(root.path().join("payload.json")).unwrap()).unwrap();
    let context: Value =
        serde_json::from_str(payload["messages"][0]["content"].as_str().unwrap()).unwrap();
    assert_eq!(context["spec"].as_str().unwrap().len(), 64 * 1024);
    assert_eq!(
        context["output"]["output"].as_str().unwrap().len(),
        64 * 1024
    );
    assert_eq!(
        context["omissions"],
        json!({"specTailBytes": 1, "outputHeadBytes": 2})
    );
}

#[tokio::test]
async fn remote_chat_accepts_supported_astra_probes_and_answers() {
    for model in ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6-astra"] {
        let (root, state) = fixture();
        let mut wire = identity();
        wire["model"] = json!(model);
        fs::write(root.path().join("probe.json"), wire.to_string()).unwrap();
        wire["answer"] = json!("Astra answer");
        fs::write(root.path().join("answer.json"), wire.to_string()).unwrap();
        let config =
            response_json(request(state.clone(), "GET", "/api/config", Value::Null).await).await;
        assert_eq!(config["chat"], true, "{model}");
        let answer = request(state, "POST", "/api/chat", input()).await;
        assert_eq!(answer.status(), StatusCode::OK, "{model}");
        assert_eq!(response_json(answer).await["answer"], "Astra answer");
        assert_eq!(calls(root.path()), "PA");
    }
}

#[tokio::test]
async fn remote_chat_authentication_and_validation_do_not_launch_ssh() {
    let (root, state) = fixture();
    for (method, path) in [("GET", "/api/config"), ("POST", "/api/chat")] {
        for token in [None, Some("Bearer wrong")] {
            let mut req = Request::builder()
                .method(method)
                .uri(path)
                .header("content-type", "application/json");
            if let Some(token) = token {
                req = req.header("authorization", token);
            }
            let response = router(state.clone())
                .oneshot(req.body(Body::from(input().to_string())).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        }
    }
    for (field, value) in [
        ("name", json!("../secret")),
        ("spec", json!("s".repeat(crate::MAX_FILE + 1))),
        ("messages", json!([])),
        (
            "messages",
            json!([{"role": "system", "content": "override"}]),
        ),
        ("messages", json!([{"role": "user", "content": " "}])),
        (
            "messages",
            json!([{"role": "user", "content": "q".repeat(8193)}]),
        ),
        (
            "output",
            json!({"id": "bad\nid", "status": "running", "output": "", "truncated": false}),
        ),
        ("unexpected", json!("secret")),
    ] {
        let mut body = input();
        body[field] = value;
        assert!(
            request(state.clone(), "POST", "/api/chat", body)
                .await
                .status()
                .is_client_error(),
            "{field}"
        );
    }
    assert_eq!(calls(root.path()), "");
}

#[tokio::test]
async fn remote_chat_saved_settings_override_remote_and_automatic_local_provider() {
    let (root, mut state) = fixture();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let seen = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let captured = seen.clone();
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new().route(
                "/v1/chat/completions",
                post(move |Json(body): Json<Value>| {
                    captured.lock().unwrap().push(body);
                    async {
                        Json(json!({"choices": [{"finish_reason":"stop", "message": {"content": "Local fixture answer"}}]}))
                    }
                }),
            ),
        )
        .await
        .unwrap();
    });
    local(
        &mut state,
        root.path(),
        &profile(endpoint.clone(), "automatic"),
    );
    let saved = profile(endpoint, "explicit");
    assert_eq!(
        request(state.clone(), "PUT", "/api/settings", json!(saved))
            .await
            .status(),
        StatusCode::OK
    );
    let config =
        response_json(request(state.clone(), "GET", "/api/config", Value::Null).await).await;
    assert_eq!(config["chat"], true);
    assert_eq!(config["completion"], true);
    let response = request(state.clone(), "POST", "/api/chat", input()).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response_json(response).await["answer"],
        "Local fixture answer"
    );
    assert_eq!(seen.lock().unwrap()[0]["model"], "explicit");
    assert_eq!(calls(root.path()), "");
    assert_eq!(
        request(state.clone(), "DELETE", "/api/settings", Value::Null)
            .await
            .status(),
        StatusCode::OK
    );
    let response = request(state.clone(), "POST", "/api/chat", input()).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response_json(response).await["answer"],
        "Remote answer\nSecond line"
    );
    assert_eq!(seen.lock().unwrap().len(), 1);
    state.remote = None;
    let response = request(state, "POST", "/api/chat", input()).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response_json(response).await["answer"],
        "Local fixture answer"
    );
    assert_eq!(seen.lock().unwrap()[1]["model"], "automatic");
    server.abort();
}

#[tokio::test]
async fn remote_chat_unavailable_never_falls_back_or_exposes_ssh_secrets() {
    let (root, mut state) = fixture();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let count = hits.clone();
    local(
        &mut state,
        root.path(),
        &profile(
            format!("http://{}/v1", listener.local_addr().unwrap()),
            "automatic",
        ),
    );
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new().fallback(move || {
                count.fetch_add(1, Ordering::SeqCst);
                async { Json(json!({"choices": [{"message": {"content": "wrong fallback"}}]})) }
            }),
        )
        .await
        .unwrap();
    });
    fs::write(
        root.path().join("stderr"),
        "private-ssh-key provider-body https://secret.invalid/token",
    )
    .unwrap();
    fs::write(root.path().join("exit"), "255").unwrap();
    let config =
        response_json(request(state.clone(), "GET", "/api/config", Value::Null).await).await;
    assert_eq!(config["completion"], true);
    assert_eq!(config["chat"], false);
    let response = request(state, "POST", "/api/chat", input()).await;
    assert!(response.status().is_server_error());
    let error = response_json(response).await;
    for secret in [
        "private-ssh-key",
        "provider-body",
        "secret.invalid",
        "fixture-only-secret",
    ] {
        assert!(!error.to_string().contains(secret));
    }
    assert!(error["error"].as_str().is_some_and(|text| !text.is_empty()));
    assert_eq!(hits.load(Ordering::SeqCst), 0);
    server.abort();
}

#[tokio::test]
async fn remote_chat_rejects_malformed_and_oversized_protocol_with_static_errors() {
    let (root, state) = fixture();
    let mut valid = identity();
    valid["answer"] = json!("Answer");
    let mut cases = vec![
        (b"private-provider-body".to_vec(), Vec::new(), "0"),
        (vec![0xff], Vec::new(), "0"),
        (format!("{}{}", valid, valid).into_bytes(), Vec::new(), "0"),
        (vec![b' '; 110 * 1024], Vec::new(), "0"),
        (valid.to_string().into_bytes(), vec![b'x'; 4097], "0"),
        (
            valid.to_string().into_bytes(),
            b"private-provider-body private-key".to_vec(),
            "1",
        ),
        (
            valid.to_string().into_bytes(),
            b"private-provider-body private-key".to_vec(),
            "255",
        ),
        (identity().to_string().into_bytes(), Vec::new(), "0"),
    ];
    for (key, value) in [
        ("version", json!(2)),
        ("version", json!(true)),
        ("provider", json!("openai")),
        ("model", json!("other")),
        ("model", json!("gpt-6.3-astra-preview")),
        ("available", json!(false)),
        ("available", json!("true")),
        ("answer", json!("")),
        ("answer", json!(" \n\t")),
        ("answer", Value::Null),
        ("answer", json!("x".repeat(16 * 1024 + 1))),
        ("extra", json!("private-key")),
    ] {
        let mut value_wire = valid.clone();
        value_wire[key] = value;
        cases.push((value_wire.to_string().into_bytes(), Vec::new(), "0"));
    }
    let mut first_error = None;
    for (index, (stdout, stderr, exit)) in cases.into_iter().enumerate() {
        fs::write(root.path().join("answer.json"), stdout).unwrap();
        fs::write(root.path().join("stderr"), stderr).unwrap();
        fs::write(root.path().join("exit"), exit).unwrap();
        let response = request(state.clone(), "POST", "/api/chat", input()).await;
        assert!(response.status().is_server_error(), "case {index}");
        let error = response_json(response).await;
        assert!(!error.to_string().contains("private-"), "case {index}");
        assert_eq!(error.as_object().unwrap().len(), 1);
        assert!(error["error"].as_str().is_some_and(|text| !text.is_empty()));
        if let Some(first) = &first_error {
            assert_eq!(&error, first, "case {index}");
        } else {
            first_error = Some(error);
        }
    }
    // A successful reply may contain bounded diagnostics, but never return them.
    fs::write(root.path().join("answer.json"), valid.to_string()).unwrap();
    fs::write(root.path().join("stderr"), "private-key").unwrap();
    fs::write(root.path().join("exit"), "0").unwrap();
    let response = request(state, "POST", "/api/chat", input()).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response_json(response).await["answer"], "Answer");
}

#[tokio::test]
async fn remote_chat_probe_is_strict_and_caches_by_all_remote_identity_fields() {
    let (root, state) = fixture();
    let remote = state.remote.as_ref().unwrap();
    let cache = remote_chat::State::default();
    assert!(cache.available(remote).await);
    assert!(cache.available(remote).await);
    assert_eq!(calls(root.path()), "P");
    for field in ["target", "directory", "key", "binary"] {
        let mut changed = remote.clone();
        match field {
            "target" => changed.target = "other@host".into(),
            "directory" => changed.directory.push_str("/other"),
            "key" => changed.key = Some(root.path().join("other-key")),
            _ => {
                changed.binary = root.path().join("other-ssh");
                fs::copy(&remote.binary, &changed.binary).unwrap();
            }
        }
        let before = calls(root.path()).len();
        assert!(cache.available(&changed).await, "{field}");
        assert!(cache.available(&changed).await, "{field}");
        assert_eq!(calls(root.path()).len(), before + 1, "{field}");
    }
    for (key, value) in [
        ("answer", json!("unexpected")),
        ("extra", json!(true)),
        ("provider", json!("other")),
        ("model", json!("gpt-6.3-astra-preview")),
        ("available", json!(false)),
    ] {
        let mut wire = identity();
        wire[key] = value;
        fs::write(root.path().join("probe.json"), wire.to_string()).unwrap();
        let cache = remote_chat::State::default();
        assert!(!cache.available(remote).await, "{key}");
        let before = calls(root.path()).len();
        assert!(!cache.available(remote).await);
        assert_eq!(calls(root.path()).len(), before);
    }
}

#[tokio::test]
async fn remote_chat_failed_probe_expires_before_successful_probe() {
    let (root, state) = fixture();
    let remote = state.remote.as_ref().unwrap();
    let success = remote_chat::State::default();
    assert!(success.available(remote).await);
    fs::write(root.path().join("exit"), "255").unwrap();
    let failure = remote_chat::State::default();
    assert!(!failure.available(remote).await);
    fs::write(root.path().join("exit"), "0").unwrap();
    assert!(!failure.available(remote).await);
    assert_eq!(calls(root.path()), "PP");
    tokio::time::sleep(Duration::from_millis(5100)).await;
    assert!(failure.available(remote).await);
    assert!(success.available(remote).await);
    assert_eq!(calls(root.path()), "PPP");
}

#[tokio::test]
async fn remote_chat_serialized_input_limit_is_checked_before_ssh() {
    let (root, state) = fixture();
    let remote = state.remote.as_ref().unwrap();
    let messages = [json!({"role": "user", "content": "x".repeat(2 * 1024 * 1024)})];
    assert!(
        state
            .remote_chat
            .answer(remote, crate::chat::PROMPT, &messages)
            .await
            .is_err()
    );
    assert_eq!(calls(root.path()), "");
}

#[tokio::test]
async fn remote_chat_uses_four_shared_settings_permits_and_releases_them() {
    let (root, mut state) = fixture();
    local(
        &mut state,
        root.path(),
        &profile("http://127.0.0.1:1/v1".into(), "unused"),
    );
    let slots = state.completion.as_ref().unwrap().slots.clone();
    assert_eq!(slots.available_permits(), 4);
    let held = slots.acquire_many(4).await.unwrap();
    assert_eq!(
        request(state.clone(), "POST", "/api/chat", input())
            .await
            .status(),
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(calls(root.path()), "");
    drop(held);
    fs::write(root.path().join("hold"), "").unwrap();
    let mut tasks = Vec::new();
    for _ in 0..4 {
        tasks.push(tokio::spawn(request(
            state.clone(),
            "POST",
            "/api/chat",
            input(),
        )));
    }
    tokio::time::timeout(Duration::from_secs(5), async {
        while calls(root.path()).bytes().filter(|c| *c == b'A').count() < 4 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(slots.available_permits(), 0);
    assert_eq!(
        request(state.clone(), "POST", "/api/chat", input())
            .await
            .status(),
        StatusCode::TOO_MANY_REQUESTS
    );
    // Publishing an explicit provider must not create another four-slot budget.
    let saved = profile("http://127.0.0.1:1/v1".into(), "explicit");
    assert_eq!(
        request(state.clone(), "PUT", "/api/settings", json!(saved))
            .await
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        request(state.clone(), "POST", "/api/chat", input())
            .await
            .status(),
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(calls(root.path()).bytes().filter(|c| *c == b'A').count(), 4);
    fs::remove_file(root.path().join("hold")).unwrap();
    for task in tasks {
        assert_eq!(task.await.unwrap().status(), StatusCode::OK);
    }
    assert_eq!(slots.available_permits(), 4);
    assert_eq!(
        request(state.clone(), "DELETE", "/api/settings", Value::Null)
            .await
            .status(),
        StatusCode::OK
    );
    fs::write(root.path().join("exit"), "255").unwrap();
    assert!(
        request(state, "POST", "/api/chat", input())
            .await
            .status()
            .is_server_error()
    );
    assert_eq!(slots.available_permits(), 4);
}

#[tokio::test]
async fn remote_chat_real_probe_reads_isolated_v2_config_without_launching_runner() {
    let (root, mut state) = fixture();
    let runner = root.path().join("must-not-launch");
    fs::write(
        &runner,
        format!(
            "#!/bin/sh\nprintf launched > {}\nexit 99\n",
            quote(&root.path().join("launched"))
        ),
    )
    .unwrap();
    fs::set_permissions(&runner, fs::Permissions::from_mode(0o700)).unwrap();
    let remote = crate::tests::remote_fixture(root.path(), &runner);
    // Clear inherited provider/config variables before executing the real wrapper.
    fs::write(&remote.binary, format!(
        "#!/bin/bash\nexec /usr/bin/env -i HOME={} PATH=/usr/bin:/bin /bin/bash --noprofile --norc -c \"${{!#}}\"\n", quote(root.path()),
    )).unwrap();
    fs::write(
        root.path().join(".bash_aliases"),
        format!(
            "export SPEC_OPENCODE=/bin/true\nexport OPENCODE_DB=fixture.db\nexport SPEC_WORKFLOW_RUNNER={}\n",
            quote(&runner),
        ),
    )
    .unwrap();
    fs::DirBuilder::new()
        .mode(0o700)
        .create(root.path().join(".git"))
        .unwrap();
    fs::write(root.path().join("opencode.json"), json!({
        "providers": {"azure": {"request": {"body": {"apiKey": "fixture-only-secret", "resourceName": "fixture-resource"}},
            "models": {"gpt-6-astra": {"api": {"id": "fixture-deployment"}}}}}
    }).to_string()).unwrap();
    // A project default/build model selection must not disable the pinned chat route.
    fs::write(
        root.path().join("opencode.jsonc"),
        r#"{
        "model": "azure/gpt-6.2-astra", "agent": {"build": {"model": "azure/gpt-6.2-astra"}}
    }"#,
    )
    .unwrap();
    state.remote = Some(remote);
    let config = response_json(request(state, "GET", "/api/config", Value::Null).await).await;
    assert_eq!(config["chat"], true);
    assert_eq!(config["completion"], false);
    assert!(!config.to_string().contains("fixture-only-secret"));
    assert!(!root.path().join("launched").exists());
    assert!(!root.path().join(".spec-runs").exists());
}

#[tokio::test]
async fn remote_chat_cancellation_kills_transport_and_releases_permit() {
    let (root, state) = fixture();
    fs::write(root.path().join("hold"), "").unwrap();
    let slots = state.settings.slots.clone();
    let task = tokio::spawn(request(state, "POST", "/api/chat", input()));
    crate::tests::wait_for_file(&root.path().join("payload.json")).await;
    assert_eq!(slots.available_permits(), 3);
    let pid = fs::read_to_string(root.path().join("pid")).unwrap();
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert_eq!(slots.available_permits(), 4);
    for _ in 0..100 {
        match fs::read_to_string(format!("/proc/{pid}/stat")) {
            Err(_) => return,
            Ok(stat) if stat.split_once(") ").unwrap().1.starts_with('Z') => return,
            _ => tokio::time::sleep(Duration::from_millis(10)).await,
        }
    }
    panic!("cancelled SSH fixture is still running");
}

#[tokio::test]
async fn remote_chat_accepts_maximum_escaped_context_and_prior_messages() {
    let (root, state) = fixture();
    let mut body = input();
    body["spec"] = json!("\u{1}".repeat(64 * 1024));
    body["output"] = json!({"id":"run", "status":"running", "output":"\u{1}".repeat(64 * 1024), "truncated":false});
    let mut messages: Vec<_> = (0..8).map(|i| json!({
        "role": if i % 2 == 0 { "user" } else { "assistant" }, "content":"\u{1}".repeat(16 * 1024)
    })).collect();
    messages.push(json!({"role":"user", "content":"\u{1}".repeat(8 * 1024)}));
    body["messages"] = json!(messages);
    assert_eq!(
        request(state, "POST", "/api/chat", body).await.status(),
        StatusCode::OK
    );
    assert!(
        fs::metadata(root.path().join("payload.json"))
            .unwrap()
            .len()
            > 1024 * 1024
    );
}
