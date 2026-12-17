use anyhow::{Context, Result, ensure};
use reqwest::header::HeaderValue;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::io::{self, IsTerminal};
use std::path::{Path, PathBuf};
use url::{Host, Url};

const DEFAULT_SERVER: Option<&str> = option_env!("PICOPORT_DEFAULT_SERVER");

pub struct Config {
    pub server: Url,
    credentials: PathBuf,
    keep_empty_profile: bool,
}

// A deliberately empty value must never fall back to another token or server.
fn setting(name: &str) -> Option<OsString> {
    env::var_os(format!("PICOPORT_{name}")).or_else(|| env::var_os(format!("XPO_{name}")))
}

fn env_value(name: &str) -> Result<Option<String>> {
    setting(name)
        .map(|value| {
            value
                .into_string()
                .map_err(|_| anyhow::anyhow!("PICOPORT_{name} must contain UTF-8 text"))
        })
        .transpose()
}

fn control_url(value: &str) -> Result<Url> {
    let url = Url::parse(value).context("invalid PICOPORT_SERVER")?;
    let local = match url.host() {
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        Some(Host::Domain("localhost")) => true,
        _ => false,
    };
    ensure!(
        url.scheme() == "https" || (url.scheme() == "http" && local),
        "PICOPORT_SERVER requires HTTPS except on loopback"
    );
    ensure!(
        url.username().is_empty()
            && url.password().is_none()
            && url.path() == "/"
            && url.query().is_none()
            && url.fragment().is_none(),
        "PICOPORT_SERVER must be a bare origin without credentials, path, query or fragment"
    );
    Ok(url)
}

fn read_secret(prompt: &str) -> Result<String> {
    if io::stdin().is_terminal() {
        Ok(rpassword::prompt_password(prompt)?)
    } else {
        let mut line = String::new();
        io::stdin().read_line(&mut line)?;
        Ok(line.trim_end_matches(['\n', '\r']).to_owned())
    }
}

pub fn password_hash(username: &str) -> Result<String> {
    let password = match env_value("PASSWORD")? {
        Some(value) => value,
        None => read_secret(&format!("Visitor password (username {username}): "))?,
    };
    ensure!(!password.is_empty(), "visitor password cannot be empty");
    Ok(format!("{:x}", Sha256::digest(password.as_bytes())))
}

pub fn bearer(token: &str) -> Result<HeaderValue> {
    ensure!(
        !token.is_empty() && token.bytes().all(|c| c.is_ascii_graphic()),
        "expected a nonempty ASCII token without whitespace"
    );
    let mut value = HeaderValue::from_str(&format!("Bearer {token}"))?;
    value.set_sensitive(true);
    Ok(value)
}

impl Config {
    pub fn load() -> Result<Self> {
        let server = control_url(
            env_value("SERVER")?
                .as_deref()
                .or(DEFAULT_SERVER)
                .context("set PICOPORT_SERVER to your relay's control origin")?,
        )?;
        if let Some(path) = setting("CONFIG_DIR") {
            ensure!(!path.is_empty(), "PICOPORT_CONFIG_DIR cannot be empty");
            return Ok(Self {
                server,
                credentials: PathBuf::from(path).join("credentials.json"),
                keep_empty_profile: false,
            });
        }
        let root = dirs::config_dir().context("set PICOPORT_CONFIG_DIR for this environment")?;
        Self::default_profile(server, &root)
    }

    fn default_profile(server: Url, root: &Path) -> Result<Self> {
        let current = root.join("picoport/credentials.json");
        let legacy = root.join("xpo/credentials.json");
        // Continue using a legacy profile in place. If both files exist, keep
        // the Picoport file on logout so an older token cannot become active.
        let use_current = current.try_exists()?;
        let has_legacy = legacy.try_exists()?;
        Ok(Self {
            server,
            credentials: if has_legacy && !use_current {
                legacy
            } else {
                current
            },
            keep_empty_profile: use_current && has_legacy,
        })
    }

    pub fn token(&self, login: bool) -> Result<String> {
        if let Some(token) = env_value("TOKEN")? {
            return Ok(token);
        }
        if login {
            return read_secret("Personal token: ");
        }
        self.read()?
            .remove(self.server.as_str())
            .context("run `picoport login` or set PICOPORT_TOKEN")
    }

    // Always scope stored credentials to the exact origin, including its port.
    fn read(&self) -> Result<BTreeMap<String, String>> {
        let meta = match fs::symlink_metadata(&self.credentials) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
            Err(e) => return Err(e.into()),
        };
        ensure!(meta.is_file(), "credentials must be a regular file");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            ensure!(
                meta.permissions().mode() & 0o077 == 0,
                "credentials must be private (chmod 600)"
            );
        }
        serde_json::from_slice(&fs::read(&self.credentials)?).context("invalid credentials file")
    }

    pub fn save(&self, token: Option<String>) -> Result<()> {
        let mut entries = self.read()?;
        if let Some(value) = token {
            entries.insert(self.server.to_string(), value);
        } else if entries.remove(self.server.as_str()).is_none() {
            return Ok(());
        } else if entries.is_empty() && !self.keep_empty_profile {
            return Ok(fs::remove_file(&self.credentials)?);
        }
        let parent = self
            .credentials
            .parent()
            .context("invalid credentials path")?;
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.recursive(true).create(parent)?;
        let mut file = tempfile::NamedTempFile::new_in(parent)?;
        serde_json::to_writer(&mut file, &entries)?;
        file.as_file().sync_all()?;
        file.persist(&self.credentials)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_values_are_valid_and_redacted() {
        assert!(bearer("foo\r\nAuthorization: bar").is_err());
        assert!(bearer("").is_err());
        let token = bearer("do-not-log").unwrap();
        assert!(token.is_sensitive());
        assert!(!format!("{token:?}").contains("do-not-log"));
    }

    #[test]
    fn rejects_insecure_and_ambiguous_origins() {
        for value in [
            "https://example.com",
            "http://127.0.0.1:8787",
            "http://[::1]:8000",
            "http://localhost",
        ] {
            assert!(control_url(value).is_ok());
        }
        for value in [
            "http://example.com",
            "http://localhost.invalid",
            "https://x:pass@example.com",
            "https://example.com/foo",
            "https://example.com?token",
            "ws://localhost",
        ] {
            assert!(control_url(value).is_err());
        }
    }

    #[test]
    fn default_profile_reuses_existing_credentials_without_copying() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let root = directory.path();
        let load = || Config::default_profile(control_url("https://a.example")?, root);
        let current = load()?;
        assert_eq!(current.credentials, root.join("picoport/credentials.json"));

        let legacy = Config {
            credentials: root.join("xpo/credentials.json"),
            ..load()?
        };
        legacy.save(Some("legacy".into()))?;
        assert_eq!(load()?.read()?["https://a.example/"], "legacy");
        load()?.save(Some("rotated".into()))?;
        assert_eq!(legacy.read()?["https://a.example/"], "rotated");
        assert!(!current.credentials.exists());

        // A pre-existing profile under each name must not make logout reversible.
        current.save(Some("current".into()))?;
        assert_eq!(load()?.read()?["https://a.example/"], "current");
        load()?.save(None)?;
        assert!(load()?.read()?.is_empty());
        assert_eq!(legacy.read()?["https://a.example/"], "rotated");
        Ok(())
    }

    #[test]
    fn credentials_are_private_and_scoped_by_origin() {
        let directory = tempfile::tempdir().unwrap();
        let mut cfg = Config {
            server: control_url("https://a.example").unwrap(),
            credentials: directory.path().join("private/credentials.json"),
            keep_empty_profile: false,
        };
        cfg.save(Some("one".into())).unwrap();
        cfg.server = control_url("https://b.example").unwrap();
        assert!(!cfg.read().unwrap().contains_key(cfg.server.as_str()));
        cfg.save(Some("two".into())).unwrap();
        cfg.save(None).unwrap();
        assert_eq!(cfg.read().unwrap()["https://a.example/"], "one");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&cfg.credentials, fs::Permissions::from_mode(0o644)).unwrap();
            assert!(cfg.read().is_err());
        }
    }
}
