# How many viewers can one Picoport URL serve?

On a single Apple M1 Max test machine, **32 simulated viewers** passed both simultaneous page-start trials. **63 simulated viewers** passed two shorter transport trials with much lighter page traffic. The main difference is the number of images requested at startup. A real network adds another constraint. With a simulated 100 Mbit/s upload and 40 ms round trip, six viewers passed and seven failed.

These measurements cover a specific page with four simultaneous 720p streams. They do not predict the capacity of an individual Cloudflare deployment. Separate clients, the public Internet, production resource limits and a shared office uplink can all change the result.

## Repeat the test

Install the development dependencies with `make install-dev`. Use stable Rust, Node 22.19 or later and the checked-in dependency locks. From the project root, run any of the following. The target builds the release CLI in an isolated directory. The test only connects to loopback, uses fresh local credentials and never accepts a remote destination. The JSON report goes to stdout and progress to stderr.

```sh
make load LOAD_ARGS="--connections 1 --viewers 1,4,6,7,8 --seconds 10" > single.json

make load LOAD_ARGS="--connections 4 --viewers 4,5,6,7 --seconds 10 --burst --distinct-peers --stagger-ms 50 --uplink-mbps 100 --rtt-ms 40" > home.json

make load LOAD_ARGS="--connections 8 --viewers 16,24,32,40,48 --seconds 10 --burst --distinct-peers" > burst.json

make load LOAD_ARGS="--connections 8 --viewers 56,63,64 --seconds 14 --distinct-peers" > transport.json

make load LOAD_ARGS="--connections 8 --viewers 24 --seconds 55 --burst --stagger-ms 50 --distinct-peers" > sustained.json
```

Use `node tests/load.mjs --help` for all options. On macOS or Linux, a test with hundreds of local sockets may require raising the file descriptor limit for the test shell. The heavy trials can saturate a laptop. Start at the low end and avoid concurrent benchmarks. Failures to serve the simulated viewers are recorded as data. Check `results[].passed`, including intermediate stages. A process exit code of zero only confirms the measurement finished.

## What a viewer does

- A temporary HTTP server supplies deterministic byte ranges at 2.96, 3.62, 5.76 and 3.16 Mbit/s per viewer. A viewer requires all four responses. The generator paces data in 80 ms intervals and the reader verifies every byte, HTTP 206 and Content-Range.
- The transport profile sends six 16 KiB probes for the whole group after 350 ms. The page-start profile (`--burst`) sends six per viewer at arrival. Both continue sending periodic probes. The small probes model the number of requests. Actual poster sizes and browser prefetching vary.
- `--distinct-peers` supplies simulated source addresses. The relay's session peak peer count helps verify that the test environment kept these hints. `--stagger-ms` spaces out page starts. All media must overlap. The overlap field measures the common interval from the latest first byte to the earliest final byte. A missing stream makes it zero.
- `--uplink-mbps` limits the sum of all CLI-to-relay WebSocket traffic. `--rtt-ms` adds delay in both directions. A zero value disables the corresponding restriction. Local TCP shaping omits packet loss, TLS, WAN congestion control and viewer last-mile delays.
- A stage passes if each video gets its first byte within 2 s, no reader runs out of data after a 1 s starting buffer, all HTTP probes return the right data in 1 s or less, and the tunnel serves another probe within 2 s with no media left open. Where metrics are available, the harness also checks channel count and empty active and waiting counters. The harness stops escalating if recovery fails.
- The throughput column averages the payload over the entire stage including startup and staggered arrivals. The fairness index compares normalized delivered rates across viewers. It can be high even when everyone is slow. Always check underruns and failures.

## Local results

Measured on 17 December 2026 on macOS ARM64, Apple M1 Max, 64 GiB RAM, Node 22.19.0, Rust stable 1.95.0 and local Wrangler/workerd. The origin, relay, optimized Rust client and load generator shared the same machine. The [69 recorded stages](load-results.csv) include failed trials. All recovered, with at most 129 ms measured between the end of the probes and the recovery check completing. This says nothing about how long an abandoned reader can occupy a slot.

### Transport profile

| Configuration | Exchanges | Available to media | Highest passing viewer count | First failed count |
| --- | ---: | ---: | ---: | ---: |
| Previous client and relay, one channel | 32 | 32 | 6 | 7 |
| One channel | 32 | 28 | 7 | 8 |
| Two channels | 64 | 60 | 15 | 16 |
| Four channels | 128 | 124 | 31 | 32 |
| Eight channels | 256 | 252 | 63 | 64 |

In the previous build, the seven viewers could receive all their videos, but two page probes failed. Reserving four slots lets the page remain usable. Each viewer needs four simultaneous media slots. The ceiling for this workload is therefore `floor((32 × connected channels − 4) / 4)`. It assumes no other long-running traffic. In the 14 s repeat at 63 viewers, all 252 streams overlapped for 13.6 s. The first-byte p95 was 435 ms. Adding a 64th viewer caused four HTTP 503 media responses and some streams ran out of data.

### Full page starts

At eight channels, 32 simultaneous page starts passed both the 6 s and 10 s trials. Forty passed once and failed once. A single 42-viewer trial passed. At 44 and 48 viewers, the queue overflowed. Forty-two is an isolated result, and 32 is the highest repeated success in this profile. With arrivals 50 ms apart, four channels sustained 31 viewers for an 8 s trial, then rejected four media requests at 32. The eight-channel staggered test failed at 48 even without HTTP errors due to underruns. More sockets cannot make the test machine process data faster.

A separate 55 s run with 24 viewers, eight channels and starts 50 ms apart completed 96 streams and 198 short probes with no failures. The streams overlapped for 53.95 s. This short run does not establish long-term reliability.

### Limited upload

Four channels, 10 s per viewer, six small assets per viewer, 50 ms between arrivals, 40 ms simulated round trip.

| Aggregate upload | Highest pass | First failure | Required media rate at the passing point |
| ---: | ---: | ---: | ---: |
| 50 Mbit/s | 3 | 4 | 46.5 Mbit/s |
| 100 Mbit/s | 6 | 7 | 93 Mbit/s |
| 200 Mbit/s | 12 | 13 | 186 Mbit/s |

Allow extra headroom for variable bitrate, control messages, images, competing traffic and seeks. Measure the actual available upload separately. Changing the number of channels does not multiply the uplink.

### Browser cross-check

An independent local check used the original four-video page, four relay channels and separate Chromium contexts on the same host. Every context had four videos advancing at least five seconds over the 6.5 s sample. At two, four and eight contexts, all media returned 206 and no active exchanges remained two seconds after closing the pages. At eight contexts Chromium dropped 301 of 11,355 frames (2.65%). Decoder load and the relay shared the same hardware. The synthetic harness does not measure video decoding and includes no private media.

## Reading the CSV

Rows named `reference32` use the previous client and Worker. Early runs beginning with `p1-` are exploratory. Use `final32`, `final64`, `final128` and `p1-256-repeat` for the transport boundary checks with distinct peers. The other rows cover arrival patterns, longer playback and the shared upload budgets. Zero in an uplink or RTT column means no artificial restriction. Empty cells indicate instrumentation that was unavailable in earlier runs. A zero in `pass` means at least one check failed, even if `healthy` equals `viewers`. The table records the input parameters needed for reruns.

## Rollout and fallback

Deploy the Worker first in an isolated test environment with the checked-in compatibility flags, including `enable_request_signal`. If using a private Wrangler configuration, copy the flags into that configuration. Confirm disconnect delivery through the full Worker and Durable Object path, including a departure before headers. Local tests verify handling of a delivered abort signal and mid-response cancellation. In local development, the proxy did not always propagate a pre-header disconnect. The 30 s header deadline remains the fallback. Check private session statistics, a password-protected preview and an older one-channel client before changing the shared relay.

Start with two channels and watch aggregate counters, startup delay and origin bandwidth. Dropping back to one channel requires a reconnect. Retain the same name, access settings, origin and applicable expiry. Rolling back a shared Worker can interrupt other sessions. Coordinate that change and reconnect affected clients in single-channel mode.
