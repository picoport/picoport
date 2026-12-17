use crate::{api, args::Tunnel, config::password_hash, proxy::Proxy};
use anyhow::{Context, Result, bail, ensure};
use futures_util::{SinkExt, StreamExt};
use reqwest::header::{AUTHORIZATION, HeaderValue};
use serde::Deserialize;
use std::ffi::OsStr;
use std::io::{self, Write};
use std::path::Path;
use std::time::{Duration, SystemTime};
use tokio::{
    net::TcpStream,
    sync::mpsc,
    time::{self, Instant, MissedTickBehavior, timeout},
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async_with_config,
    tungstenite::{
        Error, Message,
        client::IntoClientRequest,
        protocol::{CloseFrame, WebSocketConfig, frame::coding::CloseCode},
    },
};
use url::Url;

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
const HEARTBEAT: Duration = Duration::from_secs(5);
const LEASE: Duration = Duration::from_secs(15);
const HANDSHAKE: Duration = Duration::from_secs(30);

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Control {
    Ready {
        name: String,
        url: String,
    },
    Pong,
    #[serde(other)]
    Traffic,
}

fn endpoint(server: &Url, options: &Tunnel) -> Result<Url> {
    let mut url = server.join("v1/connect")?;
    let scheme = if server.scheme() == "https" {
        "wss"
    } else {
        "ws"
    };
    url.set_scheme(scheme)
        .map_err(|_| anyhow::anyhow!("invalid server"))?;
    if let Some(name) = &options.name {
        url.query_pairs_mut().append_pair("name", name);
    }
    if let Some(ttl) = options.ttl {
        url.query_pairs_mut().append_pair("ttl", &ttl.to_string());
    }
    Ok(url)
}

fn visitor_username(server: &Url, command: &OsStr) -> &'static str {
    let legacy = Path::new(command).file_stem() == Some(OsStr::new("xpo"))
        || server.domain().and_then(|host| host.split('.').next()) == Some("xpo");
    if legacy { "xpo" } else { "picoport" }
}

pub async fn run(server: &Url, token: HeaderValue, options: Tunnel, https: bool) -> Result<()> {
    let username = visitor_username(server, &std::env::args_os().next().unwrap_or_default());
    let url = endpoint(server, &options)?;
    let mut request = url.as_str().into_client_request()?;
    request.headers_mut().insert(AUTHORIZATION, token);
    // Older relays ignore the offer and omit the per-request byte window.
    request
        .headers_mut()
        .insert("x-picoport-flow-control", HeaderValue::from_static("1"));
    if options.password {
        let mut hash = HeaderValue::from_str(&password_hash(username)?)?;
        hash.set_sensitive(true);
        // Keep the v1 header so older relays enforce the visitor password.
        request.headers_mut().insert("x-xpo-password-sha256", hash);
    }
    // A 1 MiB WebSocket text message can expand sixfold through JSON escaping.
    let limits = WebSocketConfig::default()
        .max_frame_size(Some(7 << 20))
        .max_message_size(Some(7 << 20));
    let connect = connect_async_with_config(request, Some(limits), true);
    let (mut socket, _) = match timeout(HANDSHAKE, connect)
        .await
        .context("relay connection timed out")?
    {
        Ok(pair) => pair,
        Err(Error::Http(response)) => return Err(api::failure(response.status())),
        Err(error) => return Err(error).context("cannot open Picoport control socket"),
    };

    let result = tokio::select! {
        biased;
        result = shutdown() => result,
        result = session(&mut socket, &options, https, username) => result,
    };
    // Only close our own socket. A DELETE by name could race a newer session.
    let close = socket.close(Some(CloseFrame {
        code: CloseCode::Normal,
        reason: "stopped".into(),
    }));
    let _ = timeout(Duration::from_secs(1), close).await;
    result
}

async fn ready(socket: &mut Socket, requested: Option<&str>) -> Result<String> {
    let Some(Message::Text(text)) = socket.next().await.transpose()? else {
        bail!("relay disconnected before confirming session");
    };
    let Control::Ready { name, url } = serde_json::from_str(&text)? else {
        bail!("expected Picoport ready frame");
    };
    ensure!(
        requested.is_none_or(|value| value == name),
        "unexpected session name"
    );
    ensure!(
        !url.contains(char::is_control) && matches!(Url::parse(&url)?.scheme(), "http" | "https"),
        "invalid public URL"
    );
    Ok(url)
}

async fn session(socket: &mut Socket, options: &Tunnel, https: bool, username: &str) -> Result<()> {
    let (tx, rx) = mpsc::channel(32);
    let proxy = Proxy::new(options.port, https, options.inspect, tx)?;
    let url = timeout(HANDSHAKE, ready(socket, options.name.as_deref()))
        .await
        .context("relay did not confirm session")??;
    println!("{url}");
    io::stdout().flush()?;
    if !options.password {
        eprintln!(
            "Public tunnel to 127.0.0.1:{} (no visitor password). Ctrl+C stops it.",
            options.port
        );
    } else {
        eprintln!(
            "Password-protected tunnel to 127.0.0.1:{} (user {username}). Ctrl+C stops it.",
            options.port
        );
    }

    // Enforce TTL on the client as well, even while the relay is silent or stalled.
    let active = relay(socket, proxy, rx);
    if let Some(seconds) = options.ttl {
        timeout(Duration::from_secs(seconds), active)
            .await
            .unwrap_or(Ok(()))
    } else {
        active.await
    }
}

async fn relay(
    socket: &mut Socket,
    mut proxy: Proxy,
    mut rx: mpsc::Receiver<Message>,
) -> Result<()> {
    let mut last_pong = (Instant::now(), SystemTime::now());
    let mut heartbeat = time::interval(HEARTBEAT);
    heartbeat.set_missed_tick_behavior(MissedTickBehavior::Skip);
    loop {
        let send = tokio::select! {
            _ = heartbeat.tick() => Some(Message::text(r#"{"type":"ping"}"#)),
            Some(data) = rx.recv() => Some(data),
            incoming = socket.next() => {
                let frame = incoming.context("relay disconnected")??;
                if let Message::Close(reason) = frame {
                    let _ = timeout(Duration::from_secs(1), socket.flush()).await;
                    if let Some(reason) = reason && reason.code != CloseCode::Normal {
                        bail!("relay closed the tunnel ({})", reason.code);
                    }
                    return Ok(());
                }
                // Refuse stale buffered requests after a machine sleep or SIGSTOP.
                check_lease(last_pong)?;
                if let Message::Text(text) = &frame
                    && matches!(serde_json::from_str::<Control>(text)?, Control::Pong)
                {
                    last_pong = (Instant::now(), SystemTime::now());
                } else {
                    proxy.handle(frame)?;
                }
                None
            }
        };
        check_lease(last_pong)?;
        if let Some(message) = send {
            timeout(HEARTBEAT, socket.send(message))
                .await
                .context("relay write timed out")??;
        }
    }
}

fn check_lease((monotonic, wall): (Instant, SystemTime)) -> Result<()> {
    ensure!(
        monotonic.elapsed() < LEASE && wall.elapsed().unwrap_or_default() < LEASE,
        "relay heartbeat expired"
    );
    Ok(())
}

#[cfg(unix)]
async fn shutdown() -> Result<()> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut terminate = signal(SignalKind::terminate())?;
    let mut hangup = signal(SignalKind::hangup())?;
    tokio::select! {
        _ = interrupt.recv() => {},
        _ = terminate.recv() => {},
        _ = hangup.recv() => {},
    }
    Ok(())
}

#[cfg(not(unix))]
async fn shutdown() -> Result<()> {
    Ok(tokio::signal::ctrl_c().await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn visitor_login_matches_the_client_or_legacy_relay() {
        let server = Url::parse("https://picoport.example").unwrap();
        assert_eq!(
            visitor_username(&server, OsStr::new("picoport")),
            "picoport"
        );
        assert_eq!(visitor_username(&server, OsStr::new("/usr/bin/xpo")), "xpo");
        assert_eq!(visitor_username(&server, OsStr::new("xpo.exe")), "xpo");
        let legacy = Url::parse("https://xpo.example").unwrap();
        assert_eq!(visitor_username(&legacy, OsStr::new("picoport")), "xpo");
    }

    #[test]
    fn endpoint_keeps_port_and_parameters() {
        let options = Tunnel {
            port: 8080,
            name: Some("player".into()),
            ttl: Some(20),
            password: false,
            inspect: false,
        };
        let server = Url::parse("https://picoport.example:8443").unwrap();
        assert_eq!(
            endpoint(&server, &options).unwrap().as_str(),
            "wss://picoport.example:8443/v1/connect?name=player&ttl=20"
        );
    }

    #[test]
    fn expiry_checks_both_clocks() {
        let now = Instant::now();
        let wall = SystemTime::now();
        assert!(check_lease((now - LEASE, wall)).is_err());
        assert!(check_lease((now, wall - LEASE)).is_err());
    }
}
