//! Durable execution location, not publication authority or stored credentials.
use super::*;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Isolated {
    version: u8,
    source_identity: String,
    checkout_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<Task>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository_url: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Task {
    pub session: String,
    pub base: String,
}

pub(super) struct RepositoryAdmission {
    configured: String,
    pinned_source: String,
    checkout: String,
}

impl RepositoryAdmission {
    // A mismatched fingerprint does not establish completion or prove physical
    // separation (an SSH alias or key might have changed). The pinned source's
    // canonical lease and launcher registry still check the actual worktree.
    // Only detached ordinary builds are eligible for this local exception.
    pub fn ignores(&self, job: &Job) -> bool {
        job.recover
            && !job.attached
            && !job.dirty
            && job.persistence_error.is_none()
            && job.isolated.is_none()
            && !job.repository_save
            && !job.optimization
            && job.remote_identity != self.configured
            && job.remote_identity != self.pinned_source
            && job.remote_identity != self.checkout
    }
}

impl Isolated {
    pub fn new(source: &Remote) -> Self {
        Self {
            version: 1,
            source_identity: source.identity(),
            checkout_id: Uuid::new_v4().to_string(),
            task: None,
            repository_url: None,
        }
    }

    pub fn validate(&self) -> Result<()> {
        if let Some(task) = &self.task {
            recovery::valid_id(&task.session)?;
            if !matches!(task.base.len(), 40 | 64)
                || !task.base.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(invalid("Invalid task base"));
            }
        }
        if let Some(url) = &self.repository_url
            && (self.task.is_none() || recursive::repository_url(url)? != *url)
        {
            return Err(invalid("Invalid GitHub repository binding"));
        }
        recovery::valid_id(&self.checkout_id)?;
        if self.version != 1
            || self.source_identity.len() != 64
            || !self.source_identity.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(invalid("Invalid isolated execution binding"));
        }
        Ok(())
    }

    pub fn checkout_id(&self) -> &str {
        &self.checkout_id
    }

    pub fn source(&self, configured: &Remote) -> Result<Remote> {
        self.validate()?;
        if configured.identity() != self.source_identity {
            return Err(Error(
                StatusCode::BAD_GATEWAY,
                "Remote configuration does not match the saved isolated source".into(),
            ));
        }
        let mut source = configured.clone();
        if let Some(url) = &self.repository_url {
            let key = recursive::repository_revision(url, &self.task.as_ref().unwrap().base);
            source.directory = format!(
                "{}/.spec-isolated/github/{key}",
                configured.directory.trim_end_matches('/')
            );
        }
        Ok(source)
    }

    pub fn resolve(&self, configured: &Remote) -> Result<Remote> {
        let mut remote = self.source(configured)?;
        remote.directory = format!(
            "{}/.spec-isolated/{}",
            remote.directory.trim_end_matches('/'),
            self.checkout_id
        );
        Ok(remote)
    }

    pub fn repository_admission(&self, configured: &Remote) -> Option<RepositoryAdmission> {
        self.repository_url.as_ref()?;
        let source = self.source(configured).ok()?;
        let checkout = self.resolve(configured).ok()?;
        Some(RepositoryAdmission {
            configured: configured.identity(),
            pinned_source: source.identity(),
            checkout: checkout.identity(),
        })
    }
}

pub(super) fn validate(job: &Job) -> Result<()> {
    if let Some(binding) = &job.isolated {
        binding.validate()?;
        if job.repository_save || job.optimization || job.stage.is_none() {
            return Err(invalid("Isolated bindings require staged builds"));
        }
    }
    Ok(())
}

// Every operation on a known run uses this resolver, including terminal log reads.
// A changed host/key/source fails closed, rather than using credentials from disk
// or silently falling back to the current source's run directory.
pub(super) fn remote(app: &App, job: &Job) -> Result<Remote> {
    validate(job)?;
    let source = app.remote.as_ref().ok_or_else(|| {
        Error(
            StatusCode::BAD_GATEWAY,
            "Remote configuration does not match the saved run".into(),
        )
    })?;
    let remote = match &job.isolated {
        Some(binding) => binding.resolve(source)?,
        None => source.clone(),
    };
    if remote.identity() != job.remote_identity {
        return Err(Error(
            StatusCode::BAD_GATEWAY,
            "Remote configuration does not match the saved run".into(),
        ));
    }
    Ok(remote)
}
