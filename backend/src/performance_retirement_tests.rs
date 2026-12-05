use super::*;
use serde_json::json as body;

#[tokio::test]
async fn retired_routes_are_not_registered_and_cannot_execute() {
    for configured in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let mut state = app(root.path());
        let marker = root.path().join("ssh-called");
        if configured {
            let binary = root.path().join("fake-ssh");
            fs::write(
                &binary,
                format!("#!/bin/sh\ntouch '{}'\nexit 99\n", marker.display()),
            )
            .unwrap();
            fs::set_permissions(&binary, fs::Permissions::from_mode(0o700)).unwrap();
            state.remote = Some(Remote {
                binary,
                target: "fixture".into(),
                directory: root.path().display().to_string(),
                key: None,
            });
        }
        let id = Uuid::new_v4();
        for path in [
            "/api/performance".into(),
            "/api/performance/runs".into(),
            format!("/api/performance/runs/{id}"),
            format!("/api/performance/runs/{id}/cancel"),
            "/api/projects/search".into(),
        ] {
            for method in ["GET", "POST"] {
                assert_eq!(
                    request(
                        state.clone(),
                        method,
                        &path,
                        body!({"project":".","query":"fixture"})
                    )
                    .await
                    .status(),
                    StatusCode::NOT_FOUND,
                    "{method} {path}"
                );
            }
        }
        assert!(!marker.exists());
        for path in [
            ".spec-output",
            ".performance-output",
            ".spec-runs",
            ".performance-runs",
        ] {
            assert!(!root.path().join(path).exists(), "created {path}");
        }
        assert!(state.jobs.lock().unwrap().is_empty());
    }
}

#[test]
fn retired_launch_mode_is_rejected_before_creating_artifacts() {
    let root = tempfile::tempdir().unwrap();
    let output = std::process::Command::new("bash")
        .args([
            "--noprofile",
            "--norc",
            "-c",
            include_str!("remote-build.bash"),
            "--",
        ])
        .arg(root.path())
        .args([
            "0",
            "",
            "",
            &Uuid::new_v4().to_string(),
            "performance",
            "performance",
        ])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(125));
    assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
}
