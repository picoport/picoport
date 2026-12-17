# Picoport v1

Set `PICOPORT_SERVER` to the relay’s control origin, for example `https://picoport.example.com`. Local tests set `PICOPORT_SERVER=http://127.0.0.1:8787`. All control requests use `Authorization: Bearer <personal token>`. The token never travels to visitors or the local service. API responses use JSON, including failures `{"error":"..."}`. Names are single lowercase DNS labels matching `^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$`.

| Method and path | Success |
| --- | --- |
| GET /v1/me | `{"user":"alice"}` |
| GET /v1/sessions/NAME/metrics | Current session counters for the owner. Missing or foreign session returns 404. |
| GET /v1/sessions | `{"sessions":[{"name":"demo","url":"https://picoport-demo.example.com","started":1760000000000}]}` (Unix milliseconds, active sessions owned by caller) |
| DELETE /v1/sessions/demo | `{"stopped":1}` (zero if inactive or unknown) |
| DELETE /v1/sessions | `{"stopped":2}` (all active sessions of caller) |
| GET /v1/connect?name=demo&ttl=7200 | WebSocket upgrade. Both query items optional. TTL is 1–604800 seconds. |

For a password-protected session, the client sends the SHA-256 digest of the UTF-8 visitor password as lowercase hex during the control handshake. The relay accepts `X-Picoport-Password-Sha256` and the original v1 header `X-Xpo-Password-Sha256`. The Rust client sends the latter to support existing relays.

Visitors use HTTP Basic with username `picoport` on new deployments. See the [migration guide](../docs/migration.md#upgrading-from-xpo) for existing relays. Remove visitor credentials before forwarding when this protection is enabled. Reject invalid control credentials (401), ownership conflicts (403), occupied names (409) and invalid options (400) before upgrade. The client never connects over plaintext except to loopback.

## Control WebSocket

Text frames are JSON. First server frame is `{"type":"ready","name":"demo","url":"https://picoport-demo.example.com"}`. The client sends `{"type":"ping"}` every 5 s, the server replies `{"type":"pong"}`. Expire after 15 s without a ping. Close the socket on shutdown or expiry, fail all open requests and never resume an expired session. On server-initiated stop or TTL use normal WebSocket close code 1000. Each primary connection owns a fresh session identifier independent of the reserved name.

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

Binary frames start with a four-byte big-endian exchange ID. Remaining bytes are an HTTP chunk (up to 64 KiB) or one whole binary WebSocket message (up to 1 MiB) according to exchange type. Body limit 8 MiB per HTTP request. Cap concurrent exchanges at 32 per channel. IDs are local to a channel. Header deadline 30 s. Late frames for closed exchanges are ignored.

## HTTP response flow control

The CLI advertises support with `X-Picoport-Flow-Control: 1` on the authenticated upgrade. A supporting relay then adds an initial byte allowance such as `"window":1048576` to each HTTP `request`. If either signal is absent, use the original v1 exchange without credit messages. Visitor WebSockets and request bodies are unaffected.

The window is an initial byte allowance for the response payload of that ID. The CLI accepts windows from 64 KiB to 4 MiB. Subtract each binary payload length, excluding the ID. Pause that response when it lacks credit. Other streams, cancellation and heartbeats must keep running. Headers and the final `end` frame do not consume credit.

As the visitor drains the response, the relay returns bytes with `{"type":"credit","id":1,"bytes":262144}`. The relay batches grants of at least one quarter of the window. Queued bytes plus outstanding credit must never exceed the window. Discard unused credit on completion or cancellation.

If the CLI has more response data ready but receives no credit for 120 consecutive seconds, it closes that origin response and sends an `error` frame for its ID. This frees the slot even when a visitor disappears without a cancellation. Each new grant allows the stream to progress again and resets the wait. There is no total response deadline. This timer does not run while waiting for the origin to produce data.

## Parallel transport

The client sends `X-Picoport-Connections: N` on the primary upgrade. The default is 1. Values 2–8 require flow control. For N > 1, the primary `ready` adds the numeric `connections` and an unpredictable, session-specific `join` secret. The client authenticates N−1 additional upgrades to the configured control origin, using the confirmed name, `X-Picoport-Flow-Control: 1` and `X-Picoport-Join`. Never place the join value in a URL, log, metric or visitor response. Secondary `ready` frames repeat the same name, URL and count and omit the secret. An unsupported parallel request fails explicitly.

A secondary belongs to the same user and live session. It cannot change the TTL or password or provision a hostname. The client announces the URL after all requested channels are ready. Each channel owns its own ping, pong, IDs, 32 exchanges and cancellation frames. Losing the primary stops the session. A failed secondary interrupts only its own exchanges. The client retries that channel after successive delays of 1, 2, 4, 8 and 16 seconds and continues at reduced capacity if all attempts fail. No requests are replayed.

## Scheduling and pressure

- Dispatch each new request to an available channel with the fewest active exchanges. Four slots per tunnel are reserved for traffic other than GET requests with `Range` or `Sec-Fetch-Dest: video` or `audio`. The classification is a hint. It cannot predict the response length.
- Up to 64 bodyless GET/HEAD requests may wait for 750 ms. At most 60 of those places accept media reads. Prefer visitors with fewer active exchanges, in arrival order for ties. Reject overflow with `503 Tunnel busy` and `Retry-After: 1`. Writes and upgrades never enter this queue.
- With N negotiated channels, the maximum new window is `floor(16 / N) × 64 KiB`. After 75% occupancy, or after four active exchanges from the same visitor when others are present, halve it, rounding down to a multiple of 64 KiB with a minimum of 64 KiB. At most 32 MiB of initial window space can be outstanding across admitted streams. Other memory includes runtime buffers, request data, WebSockets and response tails. Legacy clients without flow control use a single channel and the original 4 MiB per-response buffer.
- When visitors compete, distribute ready credit grants in rounds with a 128 KiB allowance per visitor. Subtract the actual granted bytes, carrying debt while backlogged. The edge replaces visitor-provided scheduling keys. The relay groups by the source address in memory only, so shared networks may share a turn. Grants regulate the order of transmission and cannot guarantee identical network rates.
- Cancel eligible reads on a disconnect signal or a cancelled stream. The relay also checks blocked response windows at five-second intervals. It reclaims a window after 120 seconds without consumption when full or unable to replenish the initial credit. Quiet origins and application WebSockets do not use this timer.
- `stats` counts current channels, capacity, reserved slots, active and bulk exchanges, and waiting reads. Session counters track admissions, completions, peak concurrency, peak active peer groups, queued, rejected, cancelled, stalled, timed out and failed exchanges, and HTTP payload bytes received by the relay. They exclude paths, addresses and headers. A completed HTTP exchange only confirms the relay has finished receiving the response. Playback quality must be measured separately.
