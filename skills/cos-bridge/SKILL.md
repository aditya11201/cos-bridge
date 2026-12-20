---
name: cos-bridge
description: Control Chat On Steroids chats and broker workers from any local agent on Windows, macOS, Linux, or WSL2 -> Windows.
---

Run the installed CLI with Node 22 or later:

`cos-bridge <command> [--request-file request.json] [--data-dir <CoS userData>] [--no-wsl-fallback]`

From a checkout, use `node bin/cos-bridge.mjs` instead of `cos-bridge`.
Any agent with local shell access can use it, regardless of its model provider.
Data directory discovery covers Windows, macOS, Linux, and WSL2 -> Windows automatically (override with `--data-dir` or `COS_DATA_DIR`).
In WSL2 NAT mode, requests fall back to `powershell.exe` interop without putting the bearer token on argv; `updates` then reads paged events instead of SSE.

Use UTF-8 JSON requests. CoS needs Local control API, Allow actions (for mutations), workers (for broker commands), and its normal ChatGPT connection enabled.
Output is JSON lines; failures exit nonzero (`doctor` exits 0 with `ok: true|false`).

| Command | Request fields. `?` means optional. |
| --- | --- |
| `health`, `status`, `models` | None; capabilities, runtime state, or account-observed ChatGPT models/efforts. |
| `doctor` | None; checks platform, WSL mode, resolved `dataDir`, safe config flags, reachability, and hints. |
| `delegate` | `ownerId, workers:[{label?,task}], context?, projectId?, runId?`. |
| `message` | `ownerId, messages:[{to,text,label?}], runId?`; reuse sleeping workers. |
| `agents`, `reports` | `ownerId, runId?`; compact worker state or unread reports. |
| `ack` | `ownerId, messageIds:[...], runId?`; acknowledge consumed report ids. |
| `sessions` | `limit?`, from 1 to 50, default 20. `cursor?`. |
| `session` | `sessionId`; live state (including `activeTurnId`). |
| `updates` | `sessionId`, `from?`, default 0. `durationMs?`, from 1 to 45000, default 30000. `limit?`, from 1 to 100, default 100. |
| `send` | `id, text, sessionId?, projectId?, interrupt?, model?, reasoningEffort?`; pass `model` and `reasoningEffort` together. |
| `cancel` | `id, dismissUnconfirmed?`; cancel unsent message or retire an unconfirmed tool message. |
| `stop` | `sessionId, turnId`; stop the exact running turn from `session.live.activeTurnId`. |
| `inputs` | `id?`; prefer an exact ordinary message's delivery receipt. |

Persist one lowercase UUID `ownerId` per orchestration task and retain returned run/worker ids; worker names are scoped to their run.
Tasks, context, and worker messages allow up to 4,000 characters (1 to 8 workers per spawn, 1 to 16 messages per batch).
Ordinary `send` allows up to 64,000 characters; event text in `updates` is truncated by CoS (4,000 chars for messages, 2,000 chars for tool text).

Read `reports`, save results, then `ack` their exact ids. Reports repeat until acknowledged.
After an uncertain worker mutation, inspect `agents` and `reports` before retrying.
For ordinary `send` or `cancel`, persist a new lowercase UUID first; inspect `inputs` after failures and never resend unconfirmed delivery.
`interrupt:true` requires consent to stop the current answer.
