# Picoport v1

Set `PICOPORT_SERVER` to the relay’s control origin, for example `https://picoport.example.com`. Local tests set `PICOPORT_SERVER=http://127.0.0.1:8787`. All control requests use `Authorization: Bearer <personal token>`. The token never travels to visitors or the local service. API responses use JSON, including failures `{"error":"..."}`. Names are single lowercase DNS labels matching `^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$`.

| Method and path | Success |
| --- | --- |
| GET /v1/me | `{"user":"alice"}` |
| GET /v1/sessions | `{"sessions":[{"name":"demo","url":"https://picoport-demo.example.com","started":1760000000000}]}` (Unix milliseconds, active sessions owned by caller) |
| DELETE /v1/sessions/demo | `{"stopped":1}` (zero if inactive or unknown) |
| DELETE /v1/sessions | `{"stopped":2}` (all active sessions of caller) |
| GET /v1/connect?name=demo&ttl=7200 | WebSocket upgrade. Both query items optional. TTL is 1–604800 seconds. |

For a password-protected session, the client sends the SHA-256 digest of the UTF-8 visitor password as lowercase hex during the control handshake. The relay accepts `X-Picoport-Password-Sha256` and the original v1 header `X-Xpo-Password-Sha256`. The Rust client sends the latter to support existing relays.

Visitors use HTTP Basic with username `picoport` on new deployments. See the [migration guide](../docs/migration.md#upgrading-from-xpo) for existing relays. Remove visitor credentials before forwarding when this protection is enabled. Reject invalid control credentials (401), ownership conflicts (403), occupied names (409) and invalid options (400) before upgrade. The client never connects over plaintext except to loopback.

## Control WebSocket

Text frames are JSON. First server frame is `{"type":"ready","name":"demo","url":"https://picoport-demo.example.com"}`. The client sends `{"type":"ping"}` every 5 s, the server replies `{"type":"pong"}`. Expire after 15 s without a ping. Close the socket on shutdown or expiry, fail all open requests and never resume an expired session. On server-initiated stop or TTL use normal WebSocket close code 1000. Each connection owns a fresh session identifier independent of the reserved name.

## Multiplexed traffic

Each visitor exchange uses a distinct positive unsigned 32-bit integer `id` allocated by the relay. Header lists are arrays of pairs of strings, allowing repeated headers. Paths always start with / and include the raw query. Origins are fixed by the CLI. Never use an incoming URL or Host to select a destination. Strip hop-by-hop and transport-specific headers at both ends.

| Direction | JSON text frame |
| --- | --- |
| Relay → CLI | `{"type":"request","id":1,"method":"POST","path":"/api?q=1","headers":[["content-type","text/plain"]]}` followed by binary chunks and `{"type":"end","id":1}`, even for empty bodies |
| CLI → relay | `{"type":"response","id":1,"status":200,"headers":[["content-type","text/plain"]]}` followed by binary chunks and `{"type":"end","id":1}` |
| CLI → relay | `{"type":"error","id":1,"message":"origin unavailable"}` for failed exchanges |
| Relay → CLI | `{"type":"cancel","id":1}` to abort an exchange |
| Relay → CLI | `{"type":"ws_open","id":2,"path":"/socket","headers":[]}` (include offered sec-websocket-protocol if present) |
| CLI → relay | `{"type":"ws_ready","id":2,"protocol":null}` (or selected subprotocol string) |
| Either | `{"type":"ws_text","id":2,"text":"hello"}` or `{"type":"ws_close","id":2}` |

Binary frames start with a four-byte big-endian exchange ID. Remaining bytes are an HTTP chunk (up to 64 KiB) or one whole binary WebSocket message (up to 1 MiB) according to exchange type. Body limit 8 MiB per HTTP request. Cap concurrent exchanges at 32 per session. Header deadline 30 s. Late frames for closed exchanges are ignored.

## HTTP response flow control

The CLI advertises support with `X-Picoport-Flow-Control: 1` on the authenticated upgrade. A supporting relay then adds `"window":1048576` to each HTTP `request`. If either signal is absent, use the original v1 exchange without credit messages. Visitor WebSockets and request bodies are unaffected.

The window is an initial byte allowance for the response payload of that ID. The CLI accepts windows from 64 KiB to 4 MiB. Subtract each binary payload length, excluding the ID. Pause that response when it lacks credit. Other streams, cancellation and heartbeats must keep running. Headers and the final `end` frame do not consume credit.

As the visitor drains the response, the relay returns bytes with `{"type":"credit","id":1,"bytes":262144}`. The relay batches grants of at least one quarter of the window. Queued bytes plus outstanding credit must never exceed the window. Discard unused credit on completion or cancellation.

If the CLI has more response data ready but receives no credit for 120 consecutive seconds, it closes that origin response and sends an `error` frame for its ID. This frees the slot even when a visitor disappears without a cancellation. Each new grant allows the stream to progress again and resets the wait. There is no total response deadline. This timer does not run while waiting for the origin to produce data.
