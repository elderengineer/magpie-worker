# magpie-worker

Zero-dependency Node.js Stdio MCP server exposing a Pi-style workspace-jailed coding actor (`read`, `write`, `edit`, `multi_edit`, `search`, `ask_orchestrator`, plus opt-in `run_verify`), asynchronous execution, warm multi-round sessions, pre-touch unified diffs + `actor_revert`, SSE streaming watchdogs, hot-reload profiles, and a JSONL telemetry ledger.

This is an Antigravity-facing adaptation of [`elderengineer/openrouter-actor`](https://github.com/elderengineer/openrouter-actor) at commit `4f8a82e82d96275c1990f9ffcc6dd54444384fd0`. It keeps the actor’s MCP tools and workspace behavior, but sends Chat Completions requests to the local Magpie gateway rather than OpenRouter. A copy also lives in Bookette’s `.agents/magpie-worker/` directory; this repository is the standalone distribution.

All arbitrary shell execution remains inside Antigravity's native `run_command` sandbox unless the orchestrator explicitly supplies a fixed `verify_cmd` (exposed to the actor only as a zero-argument `run_verify` tool inside `bwrap --unshare-net`).

## Prerequisites

- **Node.js >= 22** (zero external npm dependencies)
- **Linux `bubblewrap` (`bwrap`)** — required only if using opt-in `verify_cmd` / `run_verify`
- **Local Magpie gateway** at `http://127.0.0.1:3425/v1`; the bearer defaults to `magpie` and can be overridden through `MAGPIE_API_KEY`

## Install (Antigravity / MCP Agents)

1. **Clone the repository:**
   ```bash
   git clone https://github.com/elderengineer/magpie-worker.git
   cd magpie-worker
   ```

2. **Register the MCP server** in `~/.gemini/config/mcp_config.json` (merge under `mcpServers` if the file already exists). The default `MAGPIE_API_KEY` is `magpie`; override it here only for a different local gateway token:
   ```json
   {
     "mcpServers": {
       "magpie-worker": {
         "command": "node",
         "args": ["/ABS/PATH/TO/magpie-worker/src/mcp-server.mjs"],
         "env": {
           "MAGPIE_API_KEY": "magpie",
           "ACTOR_MODEL": "group/cheap-first",
           "ACTOR_FALLBACK_MODEL": "",
           "ACTOR_BASE_URL": "http://127.0.0.1:3425/v1"
         }
       }
     }
   }
   ```
3. **Optionally copy the orchestrator skill** into Antigravity’s skill directory (or into a project’s `.agents/skills/`):
   ```bash
   mkdir -p ~/.gemini/config/skills/magpie-orchestrator
   cp skills/magpie-orchestrator/SKILL.md ~/.gemini/config/skills/magpie-orchestrator/SKILL.md
   ```
4. **Create `~/.config/magpie-worker/config.json`** for named model profiles (hot-reloaded on every `actor_start` and `actor_reply` — **no MCP restart needed**):
   ```json
   {
     "defaultProfile": "cheap",
     "profiles": {
       "cheap": {
         "model": "group/cheap-first"
       },
       "grok": {
         "model": "grok/grok-4.7"
       },
       "claude": {
         "model": "claude/claude-sonnet-5-5"
       }
     }
   }
   ```
5. **Verify & reload:**
   ```bash
   cd magpie-worker
   npm test
   MAGPIE_API_KEY=magpie npm run probe
   ```
   Then restart/reload `magpie-worker` once in Antigravity (**Customizations > Installed > `magpie-worker` > `⋮` > Restart**, or **IDE `...` > MCP Servers**, or `/mcp` in CLI).

## Switching Models

- **Via profile:** pass `profile: "claude"` (or `"grok"`) to `actor_start` / `actor_reply`, or edit `defaultProfile` in `~/.config/magpie-worker/config.json` (hot-reloaded).
- **Via explicit model override:** pass `model: "claude/..."` on `actor_start` or `actor_reply`.
- **Via env fallback:** `ACTOR_MODEL` and `ACTOR_FALLBACK_MODEL` in `~/.gemini/config/mcp_config.json`.

## Key Features

- **SSE Streaming & Per-Chunk Idle Watchdog:** Uses `stream: true` with `idleTimeoutMs` (default `25s`, reset on every chunk/keep-alive) and `totalTimeoutMs` (default `300s`), exposing live `current_phase` (`waiting_api`, `reasoning`, `generating_text`, `generating_tool_call`, `running_tool`, `running_verify`, `idle`).
- **Token & Rate-Limit Compression:**
  - `context_files` on `actor_start` preloads safe files into Turn 1.
  - `multi_edit` applies an ordered batch of edits to one file atomically.
  - Cache-friendly stale-read pruning preserves the KV-cache prefix below `ACTOR_PRUNE_THRESHOLD_CHARS` (default `80000` chars) and collapses superseded `read` outputs once context grows past the threshold (`pruned_reads_count`).
- **Prompt Caching & Sticky Routing:** Sends `x-session-id` for Magpie sticky provider routing, accumulates `usage.cached_tokens` / `cache_write_tokens` and `cache_hit_rate`, and supports `cachedInputPerM` in `pricing` for accurate `est_usd`.
- **Pre-Touch Snapshots, Unified Diff & `actor_revert`:** Snapshots files before first write/edit, returns `diff_preview` in `actor_wait`/`actor_status`, and reverts cleanly (`scope: "session" | "round"`).
- **Opt-In `bwrap` `run_verify`:** Pass `verify_cmd` (e.g. `"npm test"`) to `actor_start` or `actor_reply` so the actor can run a zero-argument `run_verify` tool inside `bwrap --unshare-net` with read-only `/` and stripped env (no `MAGPIE_API_KEY` or secrets).
- **JSONL Telemetry Ledger:** Appends per-round outcomes, step counts, `edit_misses`, `ask_count`, `usage`, and `est_usd` to `~/.config/magpie-worker/ledger.jsonl`.

## Environment Variables

| Variable                      | Default                                | Description                                                                                                                                                   |
| :---------------------------- | :------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `MAGPIE_API_KEY`              | `magpie`                               | Magpie bearer token                                                                                                                                           |
| `ACTOR_CONFIG_PATH`           | `~/.config/magpie-worker/config.json`  | Hot-reloaded JSON config & profiles path                                                                                                                      |
| `ACTOR_LEDGER_PATH`           | `~/.config/magpie-worker/ledger.jsonl` | Telemetry JSONL ledger path                                                                                                                                   |
| `ACTOR_MODEL`                 | `group/cheap-first`                    | Default Magpie model ID                                                                                                                                       |
| `ACTOR_FALLBACK_MODEL`        | `""`                                   | Optional fallback model used after `429`/`503` retries exhaust                                                                                                |
| `ACTOR_BASE_URL`              | `http://127.0.0.1:3425/v1`             | OpenAI-compatible Chat Completions base URL                                                                                                                   |
| `ACTOR_IDLE_TIMEOUT_MS`       | `25000`                                | Per-chunk/keep-alive idle timeout before `stalled_api`                                                                                                        |
| `ACTOR_TOTAL_TIMEOUT_MS`      | `300000`                               | Hard max duration per model request before `stalled_api`                                                                                                      |
| `ACTOR_MAX_RETRIES`           | `3`                                    | Max retry attempts on `429`/`502`/`503`/`504`                                                                                                                 |
| `ACTOR_MAX_STEPS`             | `25`                                   | Default step cap per round before returning `stuck_loop`                                                                                                      |
| `ACTOR_PRUNE_THRESHOLD_CHARS` | `80000`                                | Min serialized `messages` chars before pruning superseded reads (preserves KV cache on shorter runs)                                                          |
| `ACTOR_READ_SPIN_NUDGE_STEPS` | `8`                                    | Consecutive read-only (`read`/`search`) steps before an `[orchestrator nudge]` user message is appended asking the actor to start implementing (`0` disables) |
| `ACTOR_STATE_DIR`             | `<tmpdir>/magpie-worker-sessions`      | Directory where session JSON state is persisted                                                                                                               |

## Exposed MCP Tools

- `actor_start({ prompt, cwd, model?, profile?, max_steps?, context_files?, verify_cmd?, verify_timeout_ms? })`
- `actor_wait({ session_id, timeout_seconds? })`
- `actor_reply({ session_id, message, max_steps?, model?, profile?, verify_cmd?, verify_timeout_ms? })`
- `actor_status({ session_id? })`
- `actor_cancel({ session_id })`
- `actor_revert({ session_id, scope? })`
