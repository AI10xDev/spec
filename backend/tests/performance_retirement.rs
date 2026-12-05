use std::{fs, os::unix::fs::PermissionsExt, process::Stdio, time::Duration};
use tokio::{io::AsyncBufReadExt, process::Command};

#[tokio::test]
async fn retired_api_is_404_with_real_static_fallback_and_never_calls_ssh() {
    for configured in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("workspace");
        let ui = root.path().join("ui");
        fs::create_dir(&ui).unwrap();
        fs::write(ui.join("index.html"), "fixture UI").unwrap();
        let marker = root.path().join("ssh-called");
        let ssh = root.path().join("ssh");
        fs::write(
            &ssh,
            format!(
                "#!/bin/sh\n/usr/bin/touch '{}'\nexit 99\n",
                marker.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&ssh, fs::Permissions::from_mode(0o700)).unwrap();
        let mut command = Command::new(env!("CARGO_BIN_EXE_spec"));
        command
            .env_clear()
            .current_dir(root.path())
            .env("HOME", root.path())
            .env("SPEC_WORKSPACE", &workspace)
            .env("SPEC_UI_DIR", &ui)
            .env("SPEC_AI_ENV_FILE", "/dev/null")
            .env("SPEC_PORT", "0")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if configured {
            command
                .env("SPEC_SSH_BINARY", &ssh)
                .env("SPEC_SSH_TARGET", "fixture")
                .env("SPEC_SSH_WORKSPACE", root.path());
        }
        let mut child = command.spawn().unwrap();
        let mut lines = tokio::io::BufReader::new(child.stdout.take().unwrap()).lines();
        let line = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let (base, token) = line
            .strip_prefix("Spec: ")
            .unwrap()
            .split_once("#token=")
            .unwrap();
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        assert_eq!(
            client.get(base).send().await.unwrap().text().await.unwrap(),
            "fixture UI"
        );
        assert_eq!(
            client
                .get(format!("{base}api/files"))
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        for route in [
            "api/performance",
            "api/performance/runs",
            "api/performance/runs/retired-id",
            "api/performance/runs/retired-id/cancel",
            "api/projects/search",
        ] {
            for method in [reqwest::Method::GET, reqwest::Method::POST] {
                let response = client
                    .request(method.clone(), format!("{base}{route}"))
                    .bearer_auth(token)
                    .json(&serde_json::json!({"project":".","query":"fixture"}))
                    .send()
                    .await
                    .unwrap();
                assert_eq!(response.status(), 404, "{method} {route}");
            }
        }
        assert!(!marker.exists());
        for path in [".spec-runs", ".performance-runs", ".performance-output"] {
            assert!(!workspace.join(path).exists());
        }
        child.kill().await.unwrap();
    }
}
