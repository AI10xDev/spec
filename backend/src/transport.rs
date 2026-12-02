//! Operator-configured adapters; preference affects only new independent runs.
use super::*;

pub struct Store {
    file: settings::PrivateFile,
    selected: Mutex<String>,
    pub remotes: Vec<Remote>,
    disabled: bool,
}

impl Store {
    pub fn open(file: settings::PrivateFile, remotes: Vec<Remote>, disabled: bool) -> Result<Self> {
        let selected = match file.load()? {
            Some(bytes) => serde_json::from_slice::<String>(&bytes)
                .map_err(|_| invalid("Invalid execution preference"))?,
            None => std::env::var("SPEC_EXECUTION_TRANSPORT").unwrap_or_else(|_| "wss".into()),
        };
        if !matches!(selected.as_str(), "wss" | "ssh") {
            return Err(invalid("Execution transport must be wss or ssh"));
        }
        Ok(Self {
            file,
            selected: Mutex::new(selected),
            remotes,
            disabled,
        })
    }
    pub fn selected(&self) -> Option<Remote> {
        if self.disabled {
            return None;
        }
        let selected = self.selected.lock().unwrap();
        self.remotes
            .iter()
            .find(|r| r.is_wss() == (*selected == "wss"))
            .cloned()
    }
    fn view(&self) -> serde_json::Value {
        let selected = self.selected.lock().unwrap().clone();
        serde_json::json!({"selected": selected, "disabled": self.disabled,
        "options": (["wss", "ssh"].map(|kind| {
            let remote = self.remotes.iter().find(|r| r.is_wss() == (kind == "wss"));
            serde_json::json!({"kind": kind, "configured": remote.is_some() && !self.disabled,
                "target": remote.map(|r| &r.target), "workspace": remote.map(|r| &r.directory)})
        }))})
    }
}

impl App {
    pub fn selected_app(&self) -> Self {
        let mut app = self.clone();
        if let Some(store) = &self.transports {
            app.remote = store.selected();
            if let Some(remote) = &mut app.remote {
                remote.performance = self.performance;
            }
        }
        app
    }
    pub fn remote_for_identity(&self, identity: &str) -> Option<Remote> {
        let candidates = self
            .transports
            .as_ref()
            .filter(|s| !s.disabled)
            .map(|s| s.remotes.clone())
            .unwrap_or_else(|| self.remote.iter().cloned().collect());
        candidates
            .into_iter()
            .map(|mut r| {
                r.performance = self.performance;
                r
            })
            .find(|r| r.identity() == identity)
    }
    pub fn bound_app(&self, id: &str) -> Result<Self> {
        let job = recovery::load(self, id)?;
        let mut app = self.clone();
        app.remote = self
            .remote_for_identity(&job.remote_identity)
            .or_else(|| self.remote.clone());
        Ok(app)
    }
}

pub async fn get(State(app): State<App>) -> Json<serde_json::Value> {
    Json(
        app.transports
            .as_ref()
            .map(|s| s.view())
            .unwrap_or_else(|| serde_json::json!({"selected":"wss","disabled":true,"options":[]})),
    )
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    selected: String,
}
pub async fn put(
    State(app): State<App>,
    Json(input): Json<Selection>,
) -> Result<Json<serde_json::Value>> {
    if !matches!(input.selected.as_str(), "wss" | "ssh") {
        return Err(invalid("Choose wss or ssh"));
    }
    let store = app
        .transports
        .as_ref()
        .ok_or_else(|| invalid("Execution selection unavailable"))?;
    // Selection deliberately does not connect, execute, migrate or cancel work.
    let mut selected = store.selected.lock().unwrap();
    store
        .file
        .persist(&serde_json::to_vec(&input.selected).unwrap())?;
    *selected = input.selected;
    drop(selected);
    Ok(Json(store.view()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn selection_is_private_durable_nonexecuting_and_keeps_both_identities() {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let mut app = crate::tests::app(&workspace);
        let ssh = Remote {
            binary: "/usr/bin/false".into(),
            target: "fixture@host".into(),
            directory: "/vm".into(),
            key: None,
            performance: false,
        };
        let wss = Remote {
            binary: "/usr/bin/python3".into(),
            target: "wss://vm.example/bridge".into(),
            directory: "/vm".into(),
            key: Some("/private/token".into()),
            performance: false,
        };
        let ssh_identity = ssh.identity();
        let wss_identity = wss.identity();
        app.settings
            .execution_file()
            .persist(br#""wss""#)
            .ok()
            .unwrap();
        app.transports = Some(Arc::new(
            Store::open(
                app.settings.execution_file(),
                vec![ssh.clone(), wss.clone()],
                false,
            )
            .ok()
            .unwrap(),
        ));
        assert!(app.selected_app().remote.unwrap().is_wss());
        let _ = put(
            State(app.clone()),
            Json(Selection {
                selected: "ssh".into(),
            }),
        )
        .await
        .ok()
        .unwrap();
        assert!(!app.selected_app().remote.unwrap().is_wss());
        assert_eq!(
            app.remote_for_identity(&ssh_identity).unwrap().identity(),
            ssh_identity
        );
        assert_eq!(
            app.remote_for_identity(&wss_identity).unwrap().identity(),
            wss_identity
        );
        let reopened = Store::open(app.settings.execution_file(), vec![ssh, wss], false)
            .ok()
            .unwrap();
        assert!(!reopened.selected().unwrap().is_wss());
        assert!(app.jobs.lock().unwrap().is_empty());
        assert!(!workspace.join(".spec-output").exists());
        assert!(
            put(
                State(app),
                Json(Selection {
                    selected: "https://evil.example".into()
                })
            )
            .await
            .is_err()
        );
    }

    #[test]
    fn snapshot_utf8_suffix_is_not_replaced_before_completion() {
        assert_eq!(output_text(b"hello \xe2\x82"), "hello ");
        assert_eq!(output_text(b"hello \xe2\x82\xac"), "hello €");
        assert_eq!(output_text(b"\xffhello \xe2\x82"), "�hello ");
    }
}
