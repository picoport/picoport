//! Picoport v1 exchanges. The control socket reader must never block on a slow origin.
mod origin;

use std::collections::HashMap;
use std::time::Duration;

use anyhow::{Result, ensure};
use bytes::{Buf, BufMut, Bytes, BytesMut};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;

use origin::Origin;

const MAX_EXCHANGES: usize = 32;
const MAX_BODY: usize = 8 * 1024 * 1024;
const MAX_CHUNK: usize = 64 * 1024;
const MAX_WS_MESSAGE: usize = 1024 * 1024;
const HEADER_TIMEOUT: Duration = Duration::from_secs(30);

type Headers = Vec<(String, String)>;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Frame {
    Request {
        id: u32,
        method: String,
        path: String,
        headers: Headers,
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
    Running(Job),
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
            } => {
                if self.admit(id)? {
                    self.exchanges.insert(
                        id,
                        Exchange::Receiving(Upload {
                            method,
                            path,
                            headers,
                            body: Vec::new(),
                        }),
                    );
                }
            }
            Frame::End { id } => {
                if let Some(Exchange::Receiving(upload)) = self.exchanges.get_mut(&id) {
                    let request = std::mem::take(upload);
                    let origin = self.origin.clone();
                    let outgoing = self.outgoing.clone();
                    let job = Job(tokio::spawn(async move {
                        if origin.http(id, request, &outgoing).await.is_err() {
                            let _ = outgoing.send(failure(id)).await;
                        }
                    }));
                    self.exchanges.insert(id, Exchange::Running(job));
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
            Exchange::Running(job) | Exchange::WebSocket(job, _) => !job.0.is_finished(),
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
            Some(Exchange::Running(_)) | None => {}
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
            self.exchanges.insert(id, Exchange::Running(job));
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
