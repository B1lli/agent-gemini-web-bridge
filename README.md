# agent-gemini-web-bridge

**Let any local AI agent call Gemini Web directly through your logged-in browser — no API key, no OAuth headaches.**

> **这个是用来让本地 Agent 调用网页端 Gemini 的一个工具。**
> 让本机任意 AI Agent（Claude Code / Codex / Antigravity / Cursor / CLI 脚本）直接调用已登录的网页端 Gemini。
> 特别适用于 **本机 Antigravity / Gemini CLI 无法登录、账号风控受限、API 额度耗尽，或需要零额外 API 成本调用 Gemini Ultra / Neon 网页任务模式** 的各类场景。

---

## Why Use This?

- **Works When Local Gemini / Antigravity Can't Sign In**: Reuses your already-signed-in Gemini Web session in [ego-browser](https://ego.dev) (`ego-lite`) — bypasses local IDE/CLI OAuth failures without scraping cookies or stealing tokens.
- **Universal Local Agent Interface**: Works out of the box as a standalone CLI (`scripts/gemini`) **and** as an Agent Skill (`SKILL.md` + `agents/openai.yaml`) for Claude Code, Codex, Antigravity, OpenCode, or custom Python/shell orchestrators.
- **Zero Extra API Cost**: Leverages your existing Gemini Web subscription (e.g., Gemini Ultra / Neon Task mode) with multi-task concurrency.
- **Global Per-User Queue (`limit=9`, `sendLimit=1`)**: Multiple local agents and projects share one SQLite queue (`~/.local/state/gemini-ego/jobs.sqlite3`). Pasting/submitting is strictly serialized (`sendLimit=1`), then the tab is released via sidebar switching so up to `limit` Gemini tasks generate concurrently in the background **without spawning extra tabs**.
- **Fail-Closed Safety Guards**:
  - Verifies browser Profile ID/name, logged-in account markers, Task mode, and target model before pasting.
  - Protects existing drafts and unknown busy chats; never closes user tabs.
  - SHA-256 request idempotency (`--request <uuid>`) prevents duplicate sends across crashes or timeouts.
  - Detects Google reCAPTCHA (`verification`) and Gemini Task handoff consent dialogs (`consent`), immediately handing control back to the user and halting queued sends until resolved (`resolve <job> --confirmed-inactive`).
- **Adaptive Concurrency**: Gemini refuses extra tasks with an ordinary chat reply ("too many running tasks"). The queue recognizes it, shrinks the effective window, cools down and re-queues the refused task. Refusals never count as answers.
- **Fair Scheduling**: Waiting time, bounded priority and per-project slot share decide who goes next, so no project starves.
- **Attachments Both Ways**: `--attach <file>` uploads archives and documents; `--download-dir <dir>` or `download <chat>` saves the files that Gemini returns. With `--download-dir`, a task only completes once its file is saved.
- **Sub-agent Aware**: A task stays `generating` while its sub-agents work. Opening statements are not mistaken for the final answer.
- **12s Read-Only Sidebar Monitor (Fast, Zero-Network Polling)**: Polls the already-rendered sidebar badges (`running` / `needs_input` / `unread` / `idle`) at most once every ~12s via a shared snapshot (`sidebar-state.json`, `0600`) without clicking into in-flight chats or triggering extra Google requests. Immediately harvests conversations as soon as their running badge disappears, and recovers stale/orphan slots safely.
- **Accurate Confirmation & Modal Handling**:
  - Detects Gemini Task sandbox confirmation cards (`<remy-confirmation-card-v2>`) with top priority (`needs_input`) and isolates post-decision replies across multi-container turns.
  - Strictly scoped dismissal of Gemini's `<digital-wellbeing-nudge>` ("Take a break" / "休息一下") overlay without ever touching confirmation cards, consent modals, or reCAPTCHA.
  - **Default-On Cloud Sandbox Confirmation Auto-Approval (`autoApproveSafe`, default `true`)**: Automatically clicks `Allow` / `允许` on Gemini's isolated cloud-sandbox `<remy-confirmation-card-v2>` confirmation cards (up to 10 approvals per job, with atomic lockfile dedup, CAS card re-read, and turn-pointer advance; never touches reCAPTCHA, consent modals, or local host files). Can be disabled explicitly via `config --auto-approve-safe false`, `GEMINI_EGO_AUTO_APPROVE_SAFE=false`, or `config.json`.
- **Self-Recovery**: Crashed or hung pages are released or replaced. An unclear send is looked up on its page, never sent twice, and blocks the queue for at most 5 minutes.
- **Bilingual UI Support**: Works with both English and Chinese Gemini Web interfaces (`Send`/`发送`, `Tasks`/`任务`, `Copy`/`复制`, `Allow`/`允许`, etc.).

---

## Prerequisites

- macOS / Linux with Python 3.10+ and Node.js 18+
- `ego-browser` (`ego-lite`) installed and signed into [Gemini Web](https://gemini.google.com/app) in a browser profile

## Installation

Clone into your agent skills directory (for example `~/.codex/skills/agent-gemini-web-bridge` or `~/.gemini/config/skills/agent-gemini-web-bridge`):

```bash
git clone https://github.com/B1lli/agent-gemini-web-bridge.git ~/.codex/skills/agent-gemini-web-bridge
chmod +x ~/.codex/skills/agent-gemini-web-bridge/scripts/gemini
```

## Configuration

Copy `config.example.json` to `~/.config/agent-gemini-web-bridge/config.json` and match your `ego-browser` profile:

```bash
mkdir -p ~/.config/agent-gemini-web-bridge
cp ~/.codex/skills/agent-gemini-web-bridge/config.example.json ~/.config/agent-gemini-web-bridge/config.json
```

```json
{
  "baseUrl": "https://gemini.google.com/app",
  "profileId": "Default",
  "profileName": "",
  "accountMatch": ["Ultra"],
  "model": "Neon",
  "requireTaskMode": true,
  "autoApproveSafe": true
}
```

| Field | Env Var Override | Default | Description |
|---|---|---|---|
| `baseUrl` | `GEMINI_EGO_BASE_URL` | `https://gemini.google.com/app` | Gemini base URL (use `https://gemini.google.com/u/1/app` for a secondary Google account) |
| `profileId` | `GEMINI_EGO_PROFILE_ID` | `Default` | Target `ego-browser` profile ID |
| `profileName` | `GEMINI_EGO_PROFILE_NAME` | `""` | Optional exact profile display name guard |
| `accountMatch` | `GEMINI_EGO_ACCOUNT_MATCH` | `["Ultra"]` | Required substrings (comma-separated in env) in Gemini's account menu; set `[]` to skip tier/name checks |
| `model` | `GEMINI_EGO_MODEL` | `Neon` | Target model label to select/verify; set `""` to skip model switching |
| `requireTaskMode` | `GEMINI_EGO_TASK_MODE` | `true` | Enforce Gemini Task mode (`true`/`false`) |
| `autoApproveSafe` | `GEMINI_EGO_AUTO_APPROVE_SAFE` | `true` | Auto-approve Gemini cloud-sandbox `<remy-confirmation-card-v2>` prompts (`true` by default; set `false` to require manual clicks) |

## Usage

```bash
g="$HOME/.codex/skills/agent-gemini-web-bridge/scripts/gemini"

# Read-only check of available task spaces in the configured profile
"$g" diagnose

# List loaded sidebar conversations
"$g" list

# Send a new task synchronously (default --wait 300s)
req="$(uuidgen)"
"$g" send --request "$req" --wait 300 <<'EOF'
Summarize the key trade-offs of SQLite WAL mode.
EOF

# Enqueue multiple concurrent tasks from any local agent or script
r1="$(uuidgen)"; r2="$(uuidgen)"
"$g" send --request "$r1" --enqueue <<'EOF'
Task 1 prompt...
EOF
"$g" send --request "$r2" --enqueue <<'EOF'
Task 2 prompt...
EOF

"$g" queue
"$g" job "$r1" --wait 300
"$g" job "$r2" --wait 300

# Send an archive and save the returned files
"$g" send --request "$(uuidgen)" --attach /abs/path/batch.zip --download-dir /abs/path/out --wait 600 <<'EOF'
Unpack the archive, follow RUNBOOK.md and return result.zip
EOF
"$g" download "$chat_id" --out /abs/path/out

# Follow up in an existing conversation
"$g" send "$chat_id" --request "$(uuidgen)" --wait 300 <<'EOF'
Follow-up question...
EOF

# Adjust max concurrent active jobs (default 9, hard cap 14)
"$g" config --limit 6

# Toggle automatic approval of Gemini cloud-sandbox confirmation cards (default true)
"$g" config --auto-approve-safe false

# Trigger a single read-only sidebar status scan (throttled to ~60s)
"$g" scan

# Inspect or clear a verification/consent monitor gate after manual browser resolution
"$g" gate
"$g" gate --clear --confirmed-resolved

# Resume a paused or needs_input job after user decision / enabling auto-approve
"$g" resume "$req"

# Resolve a blocked job (uncertain / verification / consent / paused) after manual browser check
"$g" resolve "$req" --confirmed-inactive
```

## Architecture

```
Any Local AI Agent (Claude Code / Codex / Antigravity / Cursor / CLI)
   │  (stdin prompt + --request UUID)
   ▼
scripts/gemini  ──► ~/.local/state/gemini-ego/jobs.sqlite3 (0700 private state)
   │  (detached per-job worker + flock)
   ▼
ego-browser nodejs + scripts/browser.js
   ├─► Serial native paste & turn receipt capture (sendLimit=1, 3s guard)
   ├─► Sidebar switch & release tab (single-tab reuse, never closes user tabs)
   └─► Parallel background generation & polling up to `limit` slots
```

## Running Tests

The offline regression suite runs in an isolated temporary `HOME` with a local stub `ego-browser` — zero live browser traffic:

```bash
./tests/run            # core regression
./tests/run-scheduler  # scheduling, rate limits, recovery, attachments
```

## License

MIT
