//! Picoport v1 exchanges. The control socket reader must never block on a slow origin.
mod origin;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Result, ensure};
use bytes::{Buf, BufMut, Bytes, BytesMut};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::{Semaphore, mpsc};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;

use origin::Origin;

const MAX_EXCHANGES: usize = 32;
const MAX_BODY: usize = 8 * 1024 * 1024;
const MAX_CHUNK: usize = 64 * 1024;
const MAX_WINDOW: usize = 4 * 1024 * 1024;
const MAX_WS_MESSAGE: usize = 1024 * 1024;
const HEADER_TIMEOUT: Duration = Duration::from_secs(30);
const CREDIT_TIMEOUT: Duration = Duration::from_secs(120);

type Headers = Vec<(String, String)>;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Frame {
    Request {
        id: u32,
        method: String,
        path: String,
        headers: Headers,
        window: Option<usize>,
    },
    Credit {
        id: u32,
        bytes: usize,
    },
    End {
        id: u32,
    },
    Cancel {
        id: u32,
    },
    WsOpen {
        id: u32,
        path: String,
        headers: Headers,
    },
    WsText {
        id: u32,
        text: String,
    },
    WsClose {
        id: u32,
    },
}

#[derive(Default)]
struct Upload {
    method: String,
    path: String,
    headers: Headers,
    body: Vec<u8>,
    window: Option<Arc<ResponseWindow>>,
}

// Only this response's origin job may wait for credit. The shared socket
// reader can always receive cancellation, heartbeat and other stream frames.
struct ResponseWindow {
    capacity: usize,
    credit: Semaphore,
}

impl ResponseWindow {
    fn new(capacity: usize) -> Self {
        Self {
            capacity,
            credit: Semaphore::new(capacity),
        }
    }

    fn grant(&self, bytes: usize) {
        // Only the socket reader replenishes the window. Bound even oversized
        // grants so a malformed frame cannot overflow the semaphore.
        let room = self
            .capacity
            .saturating_sub(self.credit.available_permits());
        self.credit.add_permits(bytes.min(room));
    }

    async fn take(&self, limit: usize) -> Result<usize> {
        // Split an origin chunk at the window boundary. Waiting for the whole
        // chunk could deadlock if the relay batches credits until it drains.
        // An abandoned reader may never send cancel. Only time out while we
        // have payload ready and the relay has granted no space to send it.
        tokio::time::timeout(CREDIT_TIMEOUT, self.credit.acquire())
            .await??
            .forget();
        let extra = (limit - 1).min(self.credit.available_permits());
        if extra != 0 {
            self.credit.try_acquire_many(extra as u32)?.forget();
        }
        Ok(1 + extra)
    }
}

// A dropped JoinHandle normally detaches its task. Never let a disconnected
// session leave jobs running against the local service.
struct Job(JoinHandle<()>);

impl Drop for Job {
    fn drop(&mut self) {
        self.0.abort();
    }
}

enum Exchange {
    Receiving(Upload),
    Running(Job, Option<Arc<ResponseWindow>>),
    WebSocket(Job, mpsc::Sender<Message>),
}

pub struct Proxy {
    origin: Origin,
    outgoing: mpsc::Sender<Message>,
    exchanges: HashMap<u32, Exchange>,
}

impl Proxy {
    pub fn new(
        port: u16,
        https: bool,
        inspect: bool,
        outgoing: mpsc::Sender<Message>,
    ) -> Result<Self> {
        Ok(Self {
            origin: Origin::new(port, https, inspect)?,
            outgoing,
            exchanges: HashMap::new(),
        })
    }

    pub fn handle(&mut self, message: Message) -> Result<()> {
        let frame = match message {
            Message::Text(text) => serde_json::from_str::<Frame>(&text)?,
            Message::Binary(bytes) => return self.binary(bytes),
            _ => return Ok(()),
        };
        match frame {
            Frame::Request {
                id,
                method,
                path,
                headers,
                window,
            } => {
                if self.admit(id)? {
                    if let Some(size) = window
                        && !(MAX_CHUNK..=MAX_WINDOW).contains(&size)
                    {
                        self.reject(id);
                        return Ok(());
                    }
                    self.exchanges.insert(
                        id,
                        Exchange::Receiving(Upload {
                            method,
                            path,
                            headers,
                            body: Vec::new(),
                            window: window.map(|n| Arc::new(ResponseWindow::new(n))),
                        }),
                    );
                }
            }
            Frame::Credit { id, bytes } => {
                if let Some(Exchange::Running(_, Some(window))) = self.exchanges.get(&id) {
                    window.grant(bytes);
                }
            }
            Frame::End { id } => {
                if let Some(Exchange::Receiving(upload)) = self.exchanges.get_mut(&id) {
                    let request = std::mem::take(upload);
                    let window = request.window.clone();
                    let origin = self.origin.clone();
                    let outgoing = self.outgoing.clone();
                    let job = Job(tokio::spawn(async move {
                        if origin.http(id, request, &outgoing).await.is_err() {
                            let _ = outgoing.send(failure(id)).await;
                        }
                    }));
                    self.exchanges.insert(id, Exchange::Running(job, window));
                }
            }
            Frame::WsOpen { id, path, headers } => {
                if self.admit(id)? {
                    let (tx, rx) = mpsc::channel(16);
                    let origin = self.origin.clone();
                    let outgoing = self.outgoing.clone();
                    let job = Job(tokio::spawn(async move {
                        if origin
                            .websocket(id, path, headers, rx, &outgoing)
                            .await
                            .is_err()
                        {
                            let _ = outgoing.send(failure(id)).await;
                        }
                    }));
                    self.exchanges.insert(id, Exchange::WebSocket(job, tx));
                }
            }
            Frame::WsText { id, text } => self.ws_send(id, Message::text(text)),
            Frame::WsClose { id } => self.ws_send(id, Message::Close(None)),
            Frame::Cancel { id } => {
                self.exchanges.remove(&id);
            }
        }
        Ok(())
    }

    fn admit(&mut self, id: u32) -> Result<bool> {
        self.exchanges.retain(|_, exchange| match exchange {
            Exchange::Receiving(_) => true,
            Exchange::Running(job, _) | Exchange::WebSocket(job, _) => !job.0.is_finished(),
        });
        ensure!(
            id != 0 && !self.exchanges.contains_key(&id),
            "invalid or duplicate exchange ID"
        );
        if self.exchanges.len() >= MAX_EXCHANGES {
            self.reject(id);
            return Ok(false);
        }
        Ok(true)
    }

    fn binary(&mut self, mut bytes: Bytes) -> Result<()> {
        ensure!(bytes.len() >= 4, "truncated Picoport packet");
        let id = bytes.get_u32();
        match self.exchanges.get_mut(&id) {
            Some(Exchange::Receiving(request)) => {
                if bytes.len() > MAX_CHUNK || bytes.len() + request.body.len() > MAX_BODY {
                    self.reject(id);
                } else {
                    request.body.extend_from_slice(&bytes);
                }
            }
            Some(Exchange::WebSocket(..)) => self.ws_send(id, Message::Binary(bytes)),
            // A cancellation can race with data already in flight.
            Some(Exchange::Running(..)) | None => {}
        }
        Ok(())
    }

    fn ws_send(&mut self, id: u32, message: Message) {
        if let Some(Exchange::WebSocket(_, tx)) = self.exchanges.get(&id)
            && (message.len() > MAX_WS_MESSAGE || tx.try_send(message).is_err())
        {
            self.reject(id);
        }
    }

    fn reject(&mut self, id: u32) {
        let websocket = matches!(self.exchanges.remove(&id), Some(Exchange::WebSocket(..)));
        // A WebSocket has no response deadline after its handshake. If the
        // tunnel is backpressured, keep its slot until we can report closure.
        if let Err(mpsc::error::TrySendError::Full(error)) = self.outgoing.try_send(failure(id))
            && websocket
        {
            let tx = self.outgoing.clone();
            let job = Job(tokio::spawn(async move {
                let _ = tx.send(error).await;
            }));
            self.exchanges.insert(id, Exchange::Running(job, None));
        }
    }
}

fn failure(id: u32) -> Message {
    // Origin errors may contain private URLs, header values or client paths.
    Message::text(json!({"type":"error","id":id,"message":"origin unavailable"}).to_string())
}

fn packet(id: u32, data: &[u8]) -> Message {
    let mut buf = BytesMut::with_capacity(data.len() + 4);
    buf.put_u32(id);
    buf.extend_from_slice(data);
    Message::Binary(buf.freeze())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{net::TcpListener, time::timeout};

    fn request(id: u32) -> Message {
        Message::text(
            json!({
                "type":"request", "id":id, "method":"POST", "path":"/", "headers":[]
            })
            .to_string(),
        )
    }

    fn windowed(id: u32, window: usize) -> Message {
        Message::text(
            json!({
                "type":"request", "id":id, "method":"GET", "path":"/", "headers":[], "window":window
            })
            .to_string(),
        )
    }

    #[test]
    fn invalid_response_windows_fail_only_the_affected_exchange() -> Result<()> {
        let (out, mut replies) = mpsc::channel(4);
        let mut proxy = Proxy::new(1, false, false, out)?;
        proxy.handle(windowed(1, MAX_WINDOW))?;
        for size in [0, MAX_CHUNK - 1, MAX_WINDOW + 1] {
            proxy.handle(windowed(2, size))?;
            assert_eq!(replies.try_recv()?, failure(2));
        }
        assert!(proxy.exchanges.contains_key(&1));
        Ok(())
    }

    #[tokio::test]
    async fn credit_is_bounded_and_splits_frames_at_byte_boundaries() -> Result<()> {
        use futures_util::FutureExt;
        let window = ResponseWindow::new(MAX_CHUNK);
        assert_eq!(window.take(13).await?, 13);
        assert_eq!(window.take(MAX_CHUNK).await?, MAX_CHUNK - 13);
        assert!(window.take(1).now_or_never().is_none());
        window.grant(usize::MAX);
        assert_eq!(window.take(MAX_CHUNK).await?, MAX_CHUNK);
        assert!(window.take(1).now_or_never().is_none());
        Ok(())
    }

    #[tokio::test(start_paused = true)]
    async fn only_continuous_credit_starvation_times_out() -> Result<()> {
        use tokio::time::{Instant, sleep};

        let window = ResponseWindow::new(MAX_CHUNK);
        assert_eq!(window.take(MAX_CHUNK).await?, MAX_CHUNK);

        // A slow reader that continues to make progress may outlive the deadline.
        for _ in 0..2 {
            let (result, ()) = tokio::join!(window.take(MAX_CHUNK), async {
                sleep(CREDIT_TIMEOUT - Duration::from_secs(1)).await;
                window.grant(1);
            });
            assert_eq!(result?, 1);
        }

        let start = Instant::now();
        let err = window.take(1).await.unwrap_err();
        assert!(err.is::<tokio::time::error::Elapsed>());
        assert!(start.elapsed() >= CREDIT_TIMEOUT);
        Ok(())
    }

    #[tokio::test]
    async fn stalled_reader_reports_failure_closes_origin_and_releases_slot() -> Result<()> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::time::{pause, resume};

        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let (out, mut replies) = mpsc::channel(32);
        let mut proxy = Proxy::new(listener.local_addr()?.port(), false, false, out)?;
        let deadline = Duration::from_secs(3);
        proxy.handle(windowed(1, MAX_CHUNK))?;
        proxy.handle(Message::text(r#"{"type":"end","id":1}"#))?;
        let (mut socket, _) = timeout(deadline, listener.accept()).await??;
        let mut buf = [0; 1024];
        assert!(timeout(deadline, socket.read(&mut buf)).await?? > 0);
        // Keep the response incomplete. Only the credit timeout can end it.
        socket
            .write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Length: 262144\r\n\r\n")
            .await?;
        socket.write_all(&vec![7; MAX_CHUNK + 1]).await?;
        let response = timeout(deadline, replies.recv()).await?.unwrap();
        assert!(response.is_text());
        let mut received = 0;
        while received < MAX_CHUNK {
            let frame = timeout(deadline, replies.recv()).await?.unwrap();
            assert!(frame.is_binary());
            received += frame.len() - 4;
        }
        assert_eq!(received, MAX_CHUNK);
        pause();
        let error = timeout(CREDIT_TIMEOUT + deadline, replies.recv()).await?;
        resume();
        assert_eq!(error, Some(failure(1)));
        assert_eq!(timeout(deadline, socket.read(&mut buf)).await??, 0);
        for id in 2..=MAX_EXCHANGES as u32 + 1 {
            proxy.handle(request(id))?;
        }
        assert!(!proxy.exchanges.contains_key(&1));
        assert_eq!(proxy.exchanges.len(), MAX_EXCHANGES);
        assert!(replies.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn blocked_response_allows_legacy_requests_credit_and_cancellation() -> Result<()> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        async fn read_body(replies: &mut mpsc::Receiver<Message>, id: u32, length: usize) {
            let mut received = 0;
            while received < length {
                let Some(Message::Binary(mut chunk)) = replies.recv().await else {
                    panic!("expected response bytes");
                };
                assert_eq!(chunk.get_u32(), id);
                assert!(chunk.iter().all(|&b| b == 7));
                received += chunk.len();
            }
            assert_eq!(received, length);
        }

        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let (out, mut replies) = mpsc::channel(32);
        let mut proxy = Proxy::new(listener.local_addr()?.port(), false, false, out)?;
        let deadline = Duration::from_secs(3);
        let size = MAX_CHUNK + 17;
        for id in [1, 2] {
            // Exchange 1 stalls at 64 KiB. Exchange 2 emulates an older relay
            // and must finish even while the first one is out of credit.
            proxy.handle(if id == 1 {
                windowed(id, MAX_CHUNK)
            } else {
                request(id)
            })?;
            proxy.handle(Message::text(json!({"type":"end","id":id}).to_string()))?;
            let (mut socket, _) = timeout(deadline, listener.accept()).await??;
            let mut request = vec![0; 1024];
            assert!(timeout(deadline, socket.read(&mut request)).await?? > 0);
            let headers =
                format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {size}\r\n\r\n");
            socket.write_all(headers.as_bytes()).await?;
            socket.write_all(&vec![7; size]).await?;
            let response = timeout(deadline, replies.recv()).await?.unwrap();
            let response: serde_json::Value = serde_json::from_str(response.to_text()?)?;
            assert_eq!(response["type"], "response");
            assert_eq!(response["id"], id);
            let expected = if id == 1 { MAX_CHUNK } else { size };
            timeout(deadline, read_body(&mut replies, id, expected)).await?;
        }
        let end = timeout(deadline, replies.recv()).await?.unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(end.to_text()?)?,
            json!({"type":"end","id":2})
        );
        proxy.handle(Message::text(r#"{"type":"credit","id":1,"bytes":7}"#))?;
        timeout(deadline, read_body(&mut replies, 1, 7)).await?;
        proxy.handle(Message::text(r#"{"type":"cancel","id":1}"#))?;
        proxy.handle(Message::text(r#"{"type":"credit","id":1,"bytes":10}"#))?;
        drop(proxy);
        assert_eq!(timeout(deadline, replies.recv()).await?, None);
        Ok(())
    }

    #[test]
    fn upload_limit_and_late_packets_are_isolated_to_one_exchange() -> Result<()> {
        let (out, mut replies) = mpsc::channel(4);
        let mut proxy = Proxy::new(1, false, false, out)?;
        proxy.handle(request(1))?;
        proxy.handle(request(2))?;
        let chunk = packet(1, &vec![0; MAX_CHUNK]);
        for _ in 0..MAX_BODY / MAX_CHUNK {
            proxy.handle(chunk.clone())?;
        }
        assert!(replies.is_empty());
        proxy.handle(packet(1, &[1]))?;
        assert_eq!(replies.try_recv()?, failure(1));
        proxy.handle(packet(1, b"late data"))?;
        proxy.handle(Message::text(r#"{"type":"end","id":1}"#))?;
        proxy.handle(packet(2, b"ok"))?;
        assert!(matches!(proxy.exchanges.get(&2), Some(Exchange::Receiving(r)) if r.body == b"ok"));
        assert_eq!(proxy.exchanges.len(), 1);
        assert!(replies.is_empty());
        Ok(())
    }

    #[test]
    fn framing_admission_and_cancellation() -> Result<()> {
        let (out, mut replies) = mpsc::channel(4);
        let mut proxy = Proxy::new(1, false, false, out)?;
        assert_eq!(
            packet(0x10203040, &[8]),
            Message::binary(vec![16, 32, 48, 64, 8])
        );
        assert!(proxy.handle(Message::binary(vec![1, 2, 3])).is_err());
        assert!(proxy.handle(request(0)).is_err());

        for id in 1..=MAX_EXCHANGES as u32 {
            proxy.handle(request(id))?;
        }
        proxy.handle(request(100))?;
        assert_eq!(replies.try_recv()?, failure(100));
        proxy.handle(Message::text(r#"{"type":"cancel","id":1}"#))?;
        proxy.handle(request(101))?;
        assert!(proxy.exchanges.contains_key(&101));
        Ok(())
    }

    #[tokio::test]
    async fn overloaded_socket_signals_failure_when_the_relay_resumes() -> Result<()> {
        let (out, mut replies) = mpsc::channel(1);
        out.try_send(packet(1, b"busy"))?;
        let mut proxy = Proxy::new(1, false, false, out)?;
        let (tx, _rx) = mpsc::channel(1);
        let job = Job(tokio::spawn(std::future::pending()));
        proxy.exchanges.insert(2, Exchange::WebSocket(job, tx));
        proxy.handle(packet(2, b"first"))?;
        proxy.handle(packet(2, b"overflow"))?;
        assert_eq!(replies.try_recv()?, packet(1, b"busy"));
        assert_eq!(
            timeout(Duration::from_secs(2), replies.recv()).await?,
            Some(failure(2))
        );
        Ok(())
    }

    #[tokio::test]
    async fn cancellation_and_disconnect_drop_open_origin_sockets() -> Result<()> {
        use tokio::io::AsyncReadExt;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let (out, _replies) = mpsc::channel(4);
        for cancel in [true, false] {
            let mut proxy = Proxy::new(port, false, false, out.clone())?;
            proxy.handle(request(1))?;
            proxy.handle(Message::text(r#"{"type":"end","id":1}"#))?;
            let deadline = Duration::from_secs(3);
            let (mut socket, _) = timeout(deadline, listener.accept()).await??;
            let mut request = vec![0; 5];
            timeout(deadline, socket.read_exact(&mut request)).await??;
            assert_eq!(request, b"POST ");
            if cancel {
                proxy.handle(Message::text(r#"{"type":"cancel","id":1}"#))?;
            } else {
                drop(proxy);
            }
            timeout(deadline, socket.read_to_end(&mut request)).await??;
        }
        Ok(())
    }
}
