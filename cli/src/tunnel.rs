use crate::{api, args::Tunnel, config::password_hash, proxy::Proxy};
use anyhow::{Context, Result, bail, ensure};
use futures_util::{SinkExt, StreamExt, stream::FuturesUnordered};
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
        handshake::client::Request,
        protocol::{CloseFrame, WebSocketConfig, frame::coding::CloseCode},
    },
};
use url::Url;

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
const HEARTBEAT: Duration = Duration::from_secs(5);
const LEASE: Duration = Duration::from_secs(15);
const HANDSHAKE: Duration = Duration::from_secs(30);

#[derive(Deserialize)]
struct Ready {
    name: String,
    url: String,
    connections: Option<u8>,
    join: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Control {
    Ready(Ready),
    Pong,
    #[serde(other)]
    Traffic,
}

struct Session<'a> {
    server: &'a Url,
    token: HeaderValue,
    options: Tunnel,
    https: bool,
    username: &'static str,
}

fn endpoint(server: &Url, name: Option<&str>, ttl: Option<u64>) -> Result<Url> {
    let mut url = server.join("v1/connect")?;
    let scheme = if server.scheme() == "https" {
        "wss"
    } else {
        "ws"
    };
    url.set_scheme(scheme)
        .map_err(|_| anyhow::anyhow!("invalid server"))?;
    if let Some(name) = name {
        url.query_pairs_mut().append_pair("name", name);
    }
    if let Some(ttl) = ttl {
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
    let session = Session {
        server,
        token,
        options,
        https,
        username: visitor_username(server, &std::env::args_os().next().unwrap_or_default()),
    };
    let mut socket = connect(session.primary_request()?).await?;
    let result = tokio::select! {
        biased;
        result = shutdown() => result,
        result = session.serve(&mut socket) => result,
    };
    // Only close our own primary. A DELETE by name could race a newer session.
    let close = socket.close(Some(CloseFrame {
        code: CloseCode::Normal,
        reason: "stopped".into(),
    }));
    let _ = timeout(Duration::from_secs(1), close).await;
    result
}

async fn connect(request: Request) -> Result<Socket> {
    // A 1 MiB WebSocket text message can expand sixfold through JSON escaping.
    let limits = WebSocketConfig::default()
        .max_frame_size(Some(7 << 20))
        .max_message_size(Some(7 << 20));
    let connect = connect_async_with_config(request, Some(limits), true);
    match timeout(HANDSHAKE, connect)
        .await
        .context("relay connection timed out")?
    {
        Ok((socket, _)) => Ok(socket),
        Err(Error::Http(response)) => Err(api::failure(response.status())),
        Err(error) => Err(error).context("cannot open Picoport control socket"),
    }
}

async fn ready(socket: &mut Socket, requested: Option<&str>) -> Result<Ready> {
    let Some(Message::Text(text)) = timeout(HANDSHAKE, socket.next())
        .await
        .context("relay did not confirm session")?
        .transpose()?
    else {
        bail!("relay disconnected before confirming session");
    };
    // The frame may contain the private key for joining this session.
    let Control::Ready(info) =
        serde_json::from_str(&text).map_err(|_| anyhow::anyhow!("invalid Picoport ready frame"))?
    else {
        bail!("expected Picoport ready frame");
    };
    ensure!(
        requested.is_none_or(|value| value == info.name),
        "unexpected session name"
    );
    ensure!(
        !info.url.contains(char::is_control)
            && matches!(Url::parse(&info.url)?.scheme(), "http" | "https"),
        "invalid public URL"
    );
    Ok(info)
}

impl Session<'_> {
    fn request(&self, name: Option<&str>, ttl: Option<u64>) -> Result<Request> {
        // Always reconnect to the configured control origin, never to the public URL.
        let url = endpoint(self.server, name, ttl)?;
        let mut request = url.as_str().into_client_request()?;
        request
            .headers_mut()
            .insert(AUTHORIZATION, self.token.clone());
        request
            .headers_mut()
            .insert("x-picoport-flow-control", HeaderValue::from_static("1"));
        Ok(request)
    }

    fn primary_request(&self) -> Result<Request> {
        let mut request = self.request(self.options.name.as_deref(), self.options.ttl)?;
        request.headers_mut().insert(
            "x-picoport-connections",
            HeaderValue::from(u16::from(self.options.connections)),
        );
        if self.options.password {
            let mut hash = HeaderValue::from_str(&password_hash(self.username)?)?;
            hash.set_sensitive(true);
            // Keep the v1 header so older relays enforce the visitor password.
            request.headers_mut().insert("x-xpo-password-sha256", hash);
        }
        Ok(request)
    }

    async fn serve(&self, socket: &mut Socket) -> Result<()> {
        let info = ready(socket, self.options.name.as_deref()).await?;
        // The lifetime starts at primary activation, including any secondary handshakes.
        let active = self.group(socket, &info);
        if let Some(seconds) = self.options.ttl {
            timeout(Duration::from_secs(seconds), active)
                .await
                .unwrap_or(Ok(()))
        } else {
            active.await
        }
    }

    async fn group(&self, socket: &mut Socket, info: &Ready) -> Result<()> {
        let primary = relay(socket, &self.options, self.https);
        if self.options.connections == 1 {
            self.announce(&info.url)?;
            return primary.await;
        }
        ensure!(
            info.connections == Some(self.options.connections),
            "relay does not support the requested --connections; upgrade the relay or use --connections 1"
        );
        let key = info
            .join
            .as_deref()
            .context("missing multi-connection session key")?;
        ensure!(
            !key.is_empty() && !info.url.contains(key) && !info.name.contains(key),
            "invalid multi-connection session key"
        );
        let mut key = HeaderValue::from_str(key)?;
        key.set_sensitive(true);
        // Keep the primary heartbeat running during activation. Dropping this
        // group also drops every secondary socket, retry and per-socket Proxy.
        tokio::select! {
            result = primary => result,
            result = self.companions(info, &key) => result,
        }
    }

    async fn join(&self, info: &Ready, key: &HeaderValue) -> Result<Socket> {
        let mut request = self.request(Some(&info.name), None)?;
        request.headers_mut().insert("x-picoport-join", key.clone());
        let mut socket = connect(request).await?;
        let joined = ready(&mut socket, Some(&info.name)).await?;
        ensure!(
            joined.url == info.url
                && joined.connections == info.connections
                && joined.join.is_none(),
            "unexpected secondary session"
        );
        Ok(socket)
    }

    async fn open_secondary(&self, info: &Ready, key: &HeaderValue, retry: bool) -> Result<Socket> {
        if !retry {
            return self.join(info, key).await;
        }
        // Allow a stale connection to expire at the relay. Never recreate the
        // primary, extend its TTL, or retry after the session has gone away.
        for delay in [1, 2, 4, 8, 16] {
            time::sleep(Duration::from_secs(delay)).await;
            if let Ok(socket) = self.join(info, key).await {
                return Ok(socket);
            }
        }
        bail!("secondary connection unavailable")
    }

    async fn companions(&self, info: &Ready, key: &HeaderValue) -> Result<()> {
        let mut opening: FuturesUnordered<_> = (1..self.options.connections)
            .map(|_| self.open_secondary(info, key, false))
            .collect();
        let mut active = FuturesUnordered::new();
        let mut announced = false;
        loop {
            tokio::select! {
                Some(_) = active.next() => {
                    ensure!(announced, "lost a secondary connection during activation");
                    eprintln!("Lost a secondary relay connection. Retrying.");
                    opening.push(self.open_secondary(info, key, true));
                }
                Some(result) = opening.next() => {
                    match result {
                        Ok(mut socket) => {
                            active.push(async move { relay(&mut socket, &self.options, self.https).await });
                            if !announced && opening.is_empty() {
                                self.announce(&info.url)?;
                                announced = true;
                            } else if announced {
                                eprintln!("Secondary relay connection restored.");
                            }
                        }
                        Err(_) if announced => eprintln!("Secondary relay connection unavailable. Continuing at reduced capacity."),
                        Err(error) => return Err(error.context("cannot join the requested parallel tunnel")),
                    }
                }
                // Retry budgets exhausted. The primary still serves visitors.
                else => std::future::pending::<()>().await,
            }
        }
    }

    fn announce(&self, url: &str) -> Result<()> {
        println!("{url}");
        io::stdout().flush()?;
        if !self.options.password {
            eprintln!(
                "Public tunnel to 127.0.0.1:{} (no visitor password). Ctrl+C stops it.",
                self.options.port
            );
        } else {
            eprintln!(
                "Password-protected tunnel to 127.0.0.1:{} (user {}). Ctrl+C stops it.",
                self.options.port, self.username
            );
        }
        Ok(())
    }
}

async fn relay(socket: &mut Socket, options: &Tunnel, https: bool) -> Result<()> {
    // Frame IDs and admission limits are local to a single relay socket.
    let (tx, mut rx) = mpsc::channel(32);
    let mut proxy = Proxy::new(options.port, https, options.inspect, tx)?;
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
        let server = Url::parse("https://picoport.example:8443").unwrap();
        assert_eq!(
            endpoint(&server, Some("player"), Some(20))
                .unwrap()
                .as_str(),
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
