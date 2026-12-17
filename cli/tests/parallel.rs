//! Exercise the client against a controlled relay, including failures that are
//! difficult to induce with a live Worker. Never read a real Picoport profile.
use anyhow::Result;
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    net::{TcpListener, TcpStream},
    process::{Child, Command},
    time::timeout,
};
use tokio_tungstenite::{
    WebSocketStream, accept_hdr_async,
    tungstenite::{
        Message,
        handshake::server::{Request, Response},
        protocol::{CloseFrame, frame::coding::CloseCode},
    },
};

const KEY: &str = "d1f06636-989f-4efb-965e-163b711bfeaa";
const URL: &str = "https://picoport-demo.example.org";
const WAIT: Duration = Duration::from_secs(8);
type Socket = WebSocketStream<TcpStream>;

async fn launch() -> Result<(TcpListener, Child)> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let child = Command::new(env!("CARGO_BIN_EXE_picoport"))
        .env_clear()
        .env(
            "PICOPORT_SERVER",
            format!("http://{}", listener.local_addr()?),
        )
        .env("PICOPORT_CONFIG_DIR", std::env::temp_dir())
        .env("PICOPORT_TOKEN", "local-test-token")
        .env("PICOPORT_PASSWORD", "test-password")
        .args([
            "http",
            "1234",
            "--password",
            "--ttl",
            "20s",
            "--connections",
            "2",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    Ok((listener, child))
}

async fn accept(listener: &TcpListener, secondary: bool) -> Result<Socket> {
    let (stream, _) = timeout(WAIT, listener.accept()).await??;
    // The size of the error type is dictated by tungstenite's callback trait.
    #[allow(clippy::result_large_err)]
    let check = |req: &Request, response: Response| {
        let headers = req.headers();
        assert_eq!(headers["authorization"], "Bearer local-test-token");
        assert_eq!(headers["x-picoport-flow-control"], "1");
        if secondary {
            assert_eq!(req.uri().query(), Some("name=demo"));
            assert_eq!(headers["x-picoport-join"], KEY);
            assert!(!headers.contains_key("x-xpo-password-sha256"));
            assert!(!headers.contains_key("x-picoport-connections"));
        } else {
            assert_eq!(req.uri().query(), Some("ttl=20"));
            assert_eq!(headers["x-picoport-connections"], "2");
            assert!(headers.contains_key("x-xpo-password-sha256"));
            assert!(!headers.contains_key("x-picoport-join"));
        }
        Ok(response)
    };
    Ok(timeout(WAIT, accept_hdr_async(stream, check)).await??)
}

async fn ready(socket: &mut Socket, primary: bool, url: &str) -> Result<()> {
    let mut frame = json!({"type":"ready", "name":"demo", "url":url, "connections":2});
    if primary {
        frame["join"] = KEY.into();
    }
    socket.send(Message::text(frame.to_string())).await?;
    Ok(())
}

#[tokio::test]
async fn parallel_tunnel_waits_for_join_repairs_a_lost_socket_and_stops_with_primary() -> Result<()>
{
    let (listener, mut child) = launch().await?;
    let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut primary = accept(&listener, false).await?;
    ready(&mut primary, true, URL).await?;
    let mut second = accept(&listener, true).await?;
    assert!(
        timeout(Duration::from_millis(100), output.next_line())
            .await
            .is_err()
    );
    ready(&mut second, false, URL).await?;
    assert_eq!(
        timeout(WAIT, output.next_line()).await??.as_deref(),
        Some(URL)
    );

    drop(second);
    let mut replacement = accept(&listener, true).await?;
    ready(&mut replacement, false, URL).await?;
    let ping = timeout(WAIT, replacement.next()).await?.unwrap()?;
    assert_eq!(ping.to_text()?, r#"{"type":"ping"}"#);
    primary
        .close(Some(CloseFrame {
            code: CloseCode::Normal,
            reason: "stopped".into(),
        }))
        .await?;
    let exit = timeout(WAIT, child.wait_with_output()).await??;
    assert!(exit.status.success());
    assert_eq!(output.next_line().await?, None);
    let diagnostics = String::from_utf8(exit.stderr)?;
    assert!(!diagnostics.contains(KEY));
    assert!(!diagnostics.contains("local-test-token"));
    assert!(!diagnostics.contains("test-password"));
    Ok(())
}

#[tokio::test]
async fn parallel_tunnel_rejects_an_older_relay_before_announcing() -> Result<()> {
    let (listener, child) = launch().await?;
    let mut primary = accept(&listener, false).await?;
    let frame = json!({"type":"ready","name":"demo","url":URL});
    primary.send(Message::text(frame.to_string())).await?;
    let exit = timeout(WAIT, child.wait_with_output()).await??;
    assert!(!exit.status.success());
    assert!(exit.stdout.is_empty());
    assert!(String::from_utf8(exit.stderr)?.contains("--connections"));
    Ok(())
}

#[tokio::test]
async fn parallel_tunnel_rejects_an_unrelated_secondary_without_leaking_secrets() -> Result<()> {
    let (listener, child) = launch().await?;
    let mut primary = accept(&listener, false).await?;
    ready(&mut primary, true, URL).await?;
    let mut second = accept(&listener, true).await?;
    ready(&mut second, false, "https://example.net").await?;
    let exit = timeout(WAIT, child.wait_with_output()).await??;
    assert!(!exit.status.success());
    assert!(exit.stdout.is_empty());
    let diagnostics = String::from_utf8(exit.stderr)?;
    assert!(diagnostics.contains("unexpected secondary session"));
    assert!(!diagnostics.contains(KEY));
    Ok(())
}
