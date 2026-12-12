---
name: magpie-orchestrator
description: Orchestrate the external Magpie coding actor (magpie-worker MCP) so Antigravity handles planning, shell verification, and review while the actor handles codebase exploration and file edits.
---

# Magpie Orchestrator

Use `magpie-worker` to offload file exploration, multi-file edits, and test authoring from Gemini to a configurable Magpie model (default `group/cheap-first`, hot-reloadable via `~/.config/magpie-worker/config.json` profiles or overridden per call via `profile` / `model`).

## Division of Labor

- **Antigravity (Orchestrator):**
  - Read only the issue, minimal interfaces, and invariants needed to design the task.
  - Keep tasks tightly scoped: **1 logical change across 1–4 files** (`defaultMaxSteps` is `25` with an automatic `readSpinNudgeSteps: 8` no-edit spin guard; pass `max_steps: 15` only on tight 1-3 file tasks) and pick `profile` by difficulty (`ember` for well-specified edits/tests; `qwen4` or Gemini directly for underspecified architecture or sensitive security/schema paths).
  - Always pass `context_files` for known target files and pass `verify_cmd` whenever tests/typecheck exist (runs as zero-arg `run_verify` inside `bwrap --unshare-net`).
  - Review `diff_preview` directly from `actor_wait`, run final gate checks via `run_command`, and send concrete defects back via `actor_reply` — or roll back cleanly with `actor_revert`.
- **Magpie Actor:**
  - Explores (`search`, `read`) and edits (`write`, `edit`, `multi_edit`) inside `cwd`.
  - Calls `ask_orchestrator` when requirements are ambiguous, a premise fails, or it needs an external command.

## Briefing Checklist (Playbook)

Every `actor_start` brief should include:

1. Exact target paths (preloaded via `context_files`) and acceptance criteria.
2. **Must handle / Edge cases** (3 concrete bullets naming failure modes, error codes, or invariants).
3. Execution discipline: _"Plan all changes to a file first, apply them in one `multi_edit` call, run `run_verify` once (if available), and do not re-read files after successful edits unless verification fails."_

## Workflow

1. **Start:** Call `actor_start({ prompt, cwd, profile?, model?, context_files?, verify_cmd?, max_steps? })`.
   - Prefer a dedicated git worktree path as `cwd` for multi-file changes.
2. **Wait:** Call `actor_wait({ session_id, timeout_seconds: 45 })`.
   - If `status === "running"`, inspect `current_phase`, `seconds_since_last_event`, and `recent_events`, then wait again or `actor_cancel({ session_id })` if stalled.
   - If `status === "needs_input"`, read `pending_question` and answer via `actor_reply({ session_id, message })`, then `actor_wait` again.
   - If `status === "stuck_loop"` or `"stalled_api"`, inspect `error_detail`, `recent_events`, and `diff_preview`; resume via `actor_reply` (optionally switching `profile` / `model`), or `actor_revert` / `actor_cancel`.
3. **1-Turn Diff Review & Rollback:** When `status === "done"`, inspect `diff_preview`, run final checks via Antigravity's `run_command`, and send any concrete defects back into the warm session via `actor_reply`. Use `actor_revert({ session_id, scope: "session" | "round" })` to undo cleanly.
4. **Inspect & Telemetry:** Check `cache_hit_rate`, `usage.cached_tokens`, `est_usd`, and `pruned_reads_count` in `actor_wait`/`actor_status`, and compare models across runs in `~/.config/magpie-worker/ledger.jsonl`.
