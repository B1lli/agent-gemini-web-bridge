# gemini-ego

A safe, queued CLI & AI Agent Skill for driving **Gemini Web** through [ego-browser](https://ego.dev) (`ego-lite`), featuring a per-user SQLite job queue, single-tab reuse, serial paste with parallel generation, idempotent request deduplication, and fail-closed safety guards.

## Key Features

- **Global Per-User Queue (`limit=9`, `sendLimit=1`)**: Multiple projects or agent sessions share one SQLite queue (`~/.local/state/gemini-ego/jobs.sqlite3`). Submissions are serialized (`sendLimit=1`), then the tab is immediately released via sidebar navigation so up to `limit` Gemini tasks generate concurrently in the background without spawning extra browser tabs.
- **Zero-Duplicate Idempotency**: Every submission accepts a caller-supplied `--request <uuid>` fingerprinted with SHA-256 over `(conversation_id, message)`. Crashes or disconnects never cause blind re-sends.
- **Single-Tab Reuse & Draft Protection**: Reuses an existing idle Gemini tab in your configured browser profile; refuses to overwrite drafts, interrupt unknown active chats, or close user tabs.
- **Fail-Closed Safety Gates**:
  - Verifies browser profile ID/name, logged-in account markers, Task mode, and target model before pasting.
  - Detects Google verification/reCAPTCHA (`verification`) and Gemini Task handoff consent dialogs (`consent`), immediately handing the browser back to the user and halting queued sends until explicitly resolved (`resolve <job> --confirmed-inactive`).
  - Verifies exact pasted text and unobstructed send button before clicking once, then waits up to 45s for a durable turn receipt.
- **Bilingual UI Support**: Works with both English and Chinese Gemini Web interfaces (`Send`/`发送`, `Tasks`/`任务`, `Copy`/`复制`, etc.).
- **Agent Skill Ready**: Includes `SKILL.md` and `agents/openai.yaml` for Codex, Claude Code, Antigravity, and other Agent Skills runtimes.

## Prerequisites

- macOS / Linux with Python 3.10+ and Node.js 18+
- `ego-browser` (`ego-lite`) installed and signed into Gemini in a browser profile

## Installation

Clone into your skills directory (e.g. `~/.codex/skills/gemini-ego` or `~/.gemini/config/skills/gemini-ego`):

```bash
git clone https://github.com/B1lli/gemini-ego.git ~/.codex/skills/gemini-ego
chmod +x ~/.codex/skills/gemini-ego/scripts/gemini
```

## Configuration

Copy `config.example.json` to `~/.config/gemini-ego/config.json` and adjust to match your `ego-browser` profile:

```bash
mkdir -p ~/.config/gemini-ego
cp ~/.codex/skills/gemini-ego/config.example.json ~/.config/gemini-ego/config.json
```

```json
{
  "baseUrl": "https://gemini.google.com/app",
  "profileId": "Default",
  "profileName": "",
  "accountMatch": ["Ultra"],
  "model": "Neon",
  "requireTaskMode": true
}
```

| Field | Env Var Override | Default | Description |
|---|---|---|---|
| `baseUrl` | `GEMINI_EGO_BASE_URL` | `https://gemini.google.com/app` | Gemini base URL (use `https://gemini.google.com/u/1/app` for secondary Google accounts) |
| `profileId` | `GEMINI_EGO_PROFILE_ID` | `Default` | Target `ego-browser` profile ID |
| `profileName` | `GEMINI_EGO_PROFILE_NAME` | `""` | Optional exact profile display name guard |
| `accountMatch` | `GEMINI_EGO_ACCOUNT_MATCH` | `["Ultra"]` | Substrings (comma-separated in env) that must appear in Gemini's account menu; set `[]` to skip tier/name matching |
| `model` | `GEMINI_EGO_MODEL` | `Neon` | Target model label to select/verify; set `""` to skip model switching |
| `requireTaskMode` | `GEMINI_EGO_TASK_MODE` | `true` | Enforce Gemini Task mode (`true`/`false`) |

## Usage

```bash
g="$HOME/.codex/skills/gemini-ego/scripts/gemini"

# Inspect available task spaces in the configured profile (read-only)
"$g" diagnose

# List loaded sidebar conversations
"$g" list

# Send a new task synchronously (default --wait 300s)
req="$(uuidgen)"
"$g" send --request "$req" --wait 300 <<'EOF'
Summarize the key trade-offs of SQLite WAL mode.
EOF

# Enqueue multiple concurrent tasks and collect them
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

# Follow up in an existing conversation
"$g" send "$chat_id" --request "$(uuidgen)" --wait 300 <<'EOF'
Follow-up question...
EOF

# Adjust max concurrent active jobs (default 9)
"$g" config --limit 6

# Resolve a blocked job (uncertain / verification / consent / paused) after manual inspection
"$g" resolve "$req" --confirmed-inactive
```

## Architecture

```
Caller / Agent
   │  (stdin prompt + --request UUID)
   ▼
scripts/gemini  ──► ~/.local/state/gemini-ego/jobs.sqlite3 (0700 private state)
   │  (detached per-job worker + flock)
   ▼
ego-browser nodejs + scripts/browser.js
   ├─► Serial paste & receipt capture (sendLimit=1, 3s post-paste guard)
   ├─► Sidebar switch & release tab (never opens extra tabs, never closes user tabs)
   └─► Parallel generation polling up to `limit` slots
```

## Running Tests

The offline regression suite runs inside an isolated temporary `HOME` with a local stub `ego-browser` — zero live browser traffic:

```bash
./tests/run
```

## License

MIT
