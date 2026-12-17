//! Translate a relay exchange into exactly one request to the selected port.
use std::time::{Duration, Instant};

use anyhow::{Result, ensure};
use futures_util::{SinkExt, StreamExt};
use reqwest::{
    Client, Method, Url,
    header::{self, HeaderMap, HeaderName, HeaderValue},
    redirect::Policy,
};
use serde_json::json;
use tokio::{sync::mpsc, time::timeout};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{Message, client::IntoClientRequest, protocol::WebSocketConfig},
};

use super::{HEADER_TIMEOUT, Headers, MAX_CHUNK, MAX_WS_MESSAGE, Upload, packet};

#[derive(Clone)]
pub(super) struct Origin {
    port: u16,
    https: bool,
    inspect: bool,
    client: Client,
}

impl Origin {
    pub(super) fn new(port: u16, https: bool, inspect: bool) -> Result<Self> {
        ensure!(port != 0, "invalid origin port");
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .build()?;
        Ok(Self {
            port,
            https,
            inspect,
            client,
        })
    }

    fn url(&self, path: &str, websocket: bool) -> Result<Url> {
        // Never join an untrusted relative URL. A leading // would replace
        // the authority. Require an origin-form request target.
        ensure!(
            path.starts_with('/')
                && !path.starts_with("//")
                && !path.contains(['\\', '#'])
                && !path.chars().any(char::is_control),
            "invalid request target"
        );
        let protocol = if websocket { "ws" } else { "http" };
        let tls = if self.https { "s" } else { "" };
        Ok(Url::parse(&format!(
            "{protocol}{tls}://127.0.0.1:{}{path}",
            self.port
        ))?)
    }

    pub(super) async fn http(
        &self,
        id: u32,
        upload: Upload,
        outgoing: &mpsc::Sender<Message>,
    ) -> Result<()> {
        let start = Instant::now();
        let method = Method::from_bytes(upload.method.as_bytes())?;
        ensure!(
            !matches!(method, Method::CONNECT | Method::TRACE),
            "unsupported method"
        );
        let mut headers = request_headers(upload.headers, false)?;
        headers.insert(
            header::ACCEPT_ENCODING,
            HeaderValue::from_static("identity"),
        );
        let request = self
            .client
            .request(method.clone(), self.url(&upload.path, false)?)
            .headers(headers)
            .body(upload.body);

        let mut response = timeout(HEADER_TIMEOUT, request.send()).await??;
        let status = response.status().as_u16();
        let headers = response_headers(response.headers());
        if self.inspect {
            // Paths often include access keys. Never log paths, queries or headers.
            eprintln!("#{id} {method} {status} {}ms", start.elapsed().as_millis());
        }
        outgoing
            .send(Message::text(
                json!({
                    "type":"response", "id":id, "status":status, "headers":headers
                })
                .to_string(),
            ))
            .await?;
        while let Some(bytes) = response.chunk().await? {
            let mut remaining = bytes.as_ref();
            while !remaining.is_empty() {
                let limit = remaining.len().min(MAX_CHUNK);
                let count = match &upload.window {
                    Some(window) => window.take(limit).await?,
                    None => limit,
                };
                let (chunk, tail) = remaining.split_at(count);
                outgoing.send(packet(id, chunk)).await?;
                remaining = tail;
            }
        }
        outgoing
            .send(Message::text(json!({"type":"end","id":id}).to_string()))
            .await?;
        Ok(())
    }

    pub(super) async fn websocket(
        &self,
        id: u32,
        path: String,
        headers: Headers,
        mut incoming: mpsc::Receiver<Message>,
        outgoing: &mpsc::Sender<Message>,
    ) -> Result<()> {
        let url = self.url(&path, true)?;
        let mut request = url.as_str().into_client_request()?;
        request
            .headers_mut()
            .extend(request_headers(headers, true)?);
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_WS_MESSAGE))
            .max_frame_size(Some(MAX_WS_MESSAGE));
        let (mut socket, response) = timeout(
            HEADER_TIMEOUT,
            connect_async_with_config(request, Some(config), true),
        )
        .await??;

        let protocol = response
            .headers()
            .get(header::SEC_WEBSOCKET_PROTOCOL)
            .map(HeaderValue::to_str)
            .transpose()?;
        if self.inspect {
            eprintln!("#{id} WS 101");
        }
        outgoing
            .send(Message::text(
                json!({
                    "type":"ws_ready", "id":id, "protocol":protocol
                })
                .to_string(),
            ))
            .await?;

        loop {
            tokio::select! {
                input = incoming.recv() => match input {
                    Some(Message::Close(_)) | None => {
                        timeout(Duration::from_secs(1), socket.close(None)).await??;
                        return Ok(());
                    }
                    Some(msg) => timeout(HEADER_TIMEOUT, socket.send(msg)).await??,
                },
                output = socket.next() => match output.transpose()? {
                    Some(Message::Binary(data)) => outgoing.send(packet(id, &data)).await?,
                    Some(Message::Text(text)) => {
                        let frame = json!({"type":"ws_text", "id":id, "text":text.as_str()});
                        outgoing.send(Message::text(frame.to_string())).await?;
                    }
                    Some(Message::Close(_)) | None => {
                        let _ = timeout(Duration::from_secs(1), socket.flush()).await;
                        outgoing.send(Message::text(json!({"type":"ws_close", "id":id}).to_string())).await?;
                        return Ok(());
                    }
                    // Handle ping/pong locally. Tungstenite queues the reply.
                    _ => timeout(HEADER_TIMEOUT, socket.flush()).await??,
                }
            }
        }
    }
}

fn request_headers(headers: Headers, ws: bool) -> Result<HeaderMap> {
    let mut map = HeaderMap::new();
    for (name, value) in headers {
        // Fetch Headers use ByteString. Round-trip opaque header bytes even
        // when they are not valid UTF-8.
        let bytes = value
            .chars()
            .map(|ch| u8::try_from(ch as u32))
            .collect::<Result<Vec<_>, _>>()?;
        map.try_append(
            HeaderName::from_bytes(name.as_bytes())?,
            HeaderValue::from_bytes(&bytes)?,
        )?;
    }
    strip_transport(&mut map, ws);
    Ok(map)
}

fn response_headers(headers: &HeaderMap) -> Headers {
    let mut headers = headers.clone();
    strip_transport(&mut headers, false);
    headers
        .iter()
        .map(|(name, value)| {
            (
                name.to_string(),
                value.as_bytes().iter().copied().map(char::from).collect(),
            )
        })
        .collect()
}

fn strip_transport(headers: &mut HeaderMap, ws: bool) {
    // Connection may nominate additional hop-by-hop fields.
    let extra: Vec<_> = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .filter_map(|name| HeaderName::from_bytes(name.trim().as_bytes()).ok())
        .collect();
    for name in extra {
        headers.remove(name);
    }
    headers.retain(|name, _| {
        let name = name.as_str();
        if name.starts_with("sec-websocket-") {
            return ws && name == "sec-websocket-protocol";
        }
        !name.starts_with("x-picoport-")
            && !name.starts_with("x-xpo-")
            && !matches!(
                name,
                "connection"
                    | "proxy-connection"
                    | "keep-alive"
                    | "proxy-authenticate"
                    | "proxy-authorization"
                    | "te"
                    | "trailer"
                    | "transfer-encoding"
                    | "upgrade"
                    | "host"
                    | "content-length"
                    | "expect"
            )
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authority_is_fixed_and_raw_query_survives() -> Result<()> {
        let origin = Origin::new(8080, true, false)?;
        for path in [
            "https://example.com/",
            "example.org",
            "//example.com",
            "/\\example.com",
            "/\r\nHost: foo",
            "relative",
            "/foo#bar",
        ] {
            assert!(origin.url(path, false).is_err());
            assert!(origin.url(path, true).is_err());
        }
        assert_eq!(
            origin.url("/api?q=1+2&q=%2F%2F", false)?.as_str(),
            "https://127.0.0.1:8080/api?q=1+2&q=%2F%2F"
        );
        assert_eq!(
            origin.url("/hmr?token=z", true)?.as_str(),
            "wss://127.0.0.1:8080/hmr?token=z"
        );
        Ok(())
    }

    #[test]
    fn preserves_websocket_protocol_but_regenerates_handshake() -> Result<()> {
        let headers = request_headers(
            [
                ("HOST", "external.example"),
                ("Connection", "upgrade, X-Remove"),
                ("X-Remove", "value"),
                ("Upgrade", "websocket"),
                ("content-length", "55"),
                ("transfer-encoding", "chunked"),
                ("Origin", "https://picoport-demo.example"),
                ("X-Forwarded-Host", "picoport-demo.example"),
                ("Sec-WebSocket-Key", "old"),
                ("Sec-WebSocket-Protocol", "vite-hmr"),
                ("Sec-WebSocket-Extensions", "permessage-deflate"),
                ("X-Xpo-Password-Sha256", "private"),
                ("X-Picoport-Password-Sha256", "private"),
            ]
            .into_iter()
            .map(|(k, v)| (k.into(), v.into()))
            .collect(),
            true,
        )?;
        assert_eq!(headers.len(), 3);
        assert_eq!(headers["sec-websocket-protocol"], "vite-hmr");
        assert_eq!(headers["origin"], "https://picoport-demo.example");
        assert_eq!(headers["x-forwarded-host"], "picoport-demo.example");
        Ok(())
    }

    #[test]
    fn repeated_header_bytes_survive_and_newlines_are_rejected() -> Result<()> {
        let pairs = vec![
            ("set-cookie".into(), "a=élève".into()),
            ("set-cookie".into(), "b=x".into()),
        ];
        let map = request_headers(pairs.clone(), false)?;
        assert_eq!(map["set-cookie"].as_bytes(), b"a=\xe9l\xe8ve");
        assert_eq!(response_headers(&map), pairs);
        assert!(request_headers(vec![("name".into(), "a\r\nb".into())], false).is_err());
        Ok(())
    }
}
