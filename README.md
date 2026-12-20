# CoS bridge

Cross-platform CLI and agent skill for controlling [Chat On Steroids](https://github.com/totec448-spec/chat-on-steroids) via its Local control API on **Windows, macOS, Linux, and WSL2 -> Windows**.

Any local agent, bot, or script that can run shell commands can inspect sessions, select account-observed models, start/stop chats, manage broker workers, and collect reports. The CLI has **zero runtime dependencies** and requires **Node 22 or later**.

## Install & quick start

```sh
npm install -g github:abdulsalamgs/cos-bridge
cos-bridge --help
cos-bridge doctor
cos-bridge health
cos-bridge delegate --request-file job.json
```

From a local checkout, use `node bin/cos-bridge.mjs` instead of `cos-bridge`.

Requests use UTF-8 JSON files. Commands write JSON lines to stdout and exit nonzero on failure (`doctor` exits `0` and reports `ok: true|false` so callers can inspect diagnostics directly).

## CoS prerequisites

In Chat On Steroids:
1. Complete normal ChatGPT connection setup (browser extension paired and tunnel connected).
2. Enable **Settings -> General -> For developers -> Local control API**.
3. Enable **Allow actions** to send/cancel messages, stop active turns, or control workers.
4. Enable **workers** in CoS to use `delegate`, `message`, `agents`, `reports`, and `ack`. (Note: CoS worker spawning also requires `command`, `create`, and `edit` capabilities.)

The CLI reads the per-launch `endpoint.json` and `token` from CoS's user data folder. It does not need a separate API key.

## Cross-platform data directory & WSL2 -> Windows

Override detection anytime with `--data-dir <path>` or `COS_DATA_DIR`.

Default lookup order:
- **Windows:** `%APPDATA%\chat-on-steroids`
- **macOS:** `~/Library/Application Support/chat-on-steroids`
- **Linux:** `$XDG_CONFIG_HOME/chat-on-steroids` or `~/.config/chat-on-steroids`
- **WSL2 -> Windows:** When no native Linux `control-api/endpoint.json` exists, the CLI checks `%APPDATA%` via WSL interop (`cmd.exe` + `wslpath`), then scans `/mnt/c/Users/*/AppData/Roaming/chat-on-steroids` (skipping `All Users`, `Default`, `Default User`, and `Public`).

### WSL2 networking modes
- **Mirrored mode (recommended):** With `networkingMode=mirrored` and `hostAddressLoopback=true` in `.wslconfig`, the CLI connects directly to `http://127.0.0.1:<port>` with full SSE streaming (`updates`).
- **NAT mode fallback:** When direct `127.0.0.1` returns `ECONNREFUSED` on a `/mnt/<drive>/...` data directory, the CLI falls back to `powershell.exe` interop so Windows reads `token` and calls its own loopback directly. The token is never placed in argv or stdout, and `updates` degrades cleanly to paged `/v1/sessions/{id}/events`. Pass `--no-wsl-fallback` or set `COS_BRIDGE_NO_WSL_FALLBACK=1` to disable this fallback.

## Commands

Run `cos-bridge --help` or read the [cos-bridge skill](skills/cos-bridge/SKILL.md) for exact request fields:
- Diagnostics: `health`, `status`, `models`, `doctor`, `log`
- Chats & events: `sessions`, `session`, `updates`, `send` (with optional `model` + `reasoningEffort`), `inputs`, `cancel`, `stop`
- Broker workers: `delegate`, `message`, `agents`, `reports`, `ack`, `swarm`

## Responsible use

CoS connects local tools through MCP while its companion extension observes and automates the ChatGPT browser UI. This is **not** a public ChatGPT automation API, and provider terms restrict automated or programmatic extraction of data/output. Review CoS's [responsible-use notice](https://github.com/totec448-spec/chat-on-steroids#responsible-use-and-provider-rules) before running automated workflows.

## Development

```sh
npm ci
npm run check
npm test
```

The original client code and tests came from [CoS PR #1435](https://github.com/totec448-spec/chat-on-steroids/pull/1435) and [abdulsalamgs/cos-bridge](https://github.com/abdulsalamgs/cos-bridge). Licensed under MIT; see `LICENSE`.
