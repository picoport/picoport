use anyhow::{Context, Result, ensure};
use reqwest::{
    Client, Method, StatusCode,
    header::{AUTHORIZATION, HeaderValue},
    redirect::Policy,
};
use serde::{Deserialize, de::DeserializeOwned};
use std::time::Duration;
use url::Url;

pub struct Api<'a> {
    server: &'a Url,
    token: HeaderValue,
    client: Client,
}

#[derive(Deserialize)]
struct Identity {
    user: String,
}

#[derive(Deserialize)]
struct Sessions {
    sessions: Vec<Session>,
}

#[derive(Deserialize)]
pub struct Session {
    pub name: String,
    pub url: String,
}

#[derive(Deserialize)]
struct Stopped {
    stopped: usize,
}

// Avoid printing untrusted response bodies, which may contain secrets or terminal escapes.
pub fn failure(status: StatusCode) -> anyhow::Error {
    let detail = match status {
        StatusCode::UNAUTHORIZED => "invalid token, run `picoport login`",
        StatusCode::FORBIDDEN => "access denied or name reserved by another account",
        StatusCode::CONFLICT => "name already in use",
        StatusCode::NOT_FOUND => "session or endpoint not found",
        StatusCode::TOO_MANY_REQUESTS => "relay limit reached",
        _ => "relay rejected the request",
    };
    anyhow::anyhow!("{status}: {detail}")
}

impl<'a> Api<'a> {
    pub fn new(server: &'a Url, token: HeaderValue) -> Result<Self> {
        let client = Client::builder()
            .redirect(Policy::none())
            .no_proxy()
            .timeout(Duration::from_secs(20))
            .build()?;
        Ok(Self {
            server,
            token,
            client,
        })
    }

    async fn request<T: DeserializeOwned>(&self, method: Method, path: &str) -> Result<T> {
        let response = self
            .client
            .request(method, self.server.join(path)?)
            .header(AUTHORIZATION, self.token.clone())
            .send()
            .await
            .context("cannot reach Picoport control API")?;
        if !response.status().is_success() {
            return Err(failure(response.status()));
        }
        response
            .json()
            .await
            .context("invalid Picoport API response")
    }

    pub async fn whoami(&self) -> Result<String> {
        let identity: Identity = self.request(Method::GET, "v1/me").await?;
        ensure!(!identity.user.contains(char::is_control), "invalid user");
        Ok(identity.user)
    }

    pub async fn list(&self) -> Result<Vec<Session>> {
        let response: Sessions = self.request(Method::GET, "v1/sessions").await?;
        Ok(response.sessions)
    }

    pub async fn stats(&self, name: &str) -> Result<serde_json::Map<String, serde_json::Value>> {
        self.request(Method::GET, &format!("v1/sessions/{name}/metrics"))
            .await
    }

    pub async fn stop(&self, name: Option<&str>) -> Result<usize> {
        let path = match name {
            Some(name) => format!("v1/sessions/{name}"),
            None => "v1/sessions".to_owned(),
        };
        let response: Stopped = self.request(Method::DELETE, &path).await?;
        Ok(response.stopped)
    }
}
