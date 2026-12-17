import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendLedgerEntry, estimateUsd, resolveRuntimeConfig } from './config.mjs';
import { buildDiffPreview, captureSnapshot, revertSnapshots } from './diff.mjs';
import { callChatCompletion } from './magpie.mjs';
import { normalizeRoot } from './sandbox.mjs';
import {
  ACTOR_TOOL_DEFINITIONS,
  VERIFY_TOOL_DEFINITION,
  executeLocalTool,
  formatPreloadedContext,
} from './tools.mjs';
import { runSandboxedVerify } from './verify.mjs';

const SYSTEM_PROMPT = `You are a workspace-scoped coding actor working under an orchestrator.

Tools:
- read: read line-bounded UTF-8 files
- write: create new files (or overwrite=true)
- edit: exact search-and-replace inside existing files
- multi_edit: apply multiple exact edits to one file atomically (prefer over repeated edit calls)
- search: grep text/regex or list workspace files
- symbols: list class/trait/object/enum/def/function/interface declarations with line numbers
- ask_orchestrator: pause and ask the orchestrator a question
- run_verify (only when available): run the orchestrator-configured verification command

Rules:
1. You have NO arbitrary shell or bash tool. Never claim you ran commands unless run_verify is available and you ran it.
2. On large files (>300 lines), call symbols first to locate exact declarations and line numbers before targeted read.
3. Always read relevant files before editing (unless preloaded). Prefer edit/multi_edit over write for existing files.
4. Plan all edits to a file first and apply them in ONE multi_edit call instead of sequential edit turns.
5. Do NOT re-read a file right after a successful edit/multi_edit unless verification fails or line context is uncertain.
6. Never guess when requirements are ambiguous, an expected file/symbol is missing, or you need an external command — call ask_orchestrator immediately.
7. When run_verify is available, run it once after edits land instead of re-reading files to guess correctness.
8. Remove dead branches and unused variables before finishing, and stop promptly with a concise summary listing changed files and verification status.`;

const MAX_RECENT_EVENTS = 15;
const LIVELOCK_WINDOW = 8;

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function summarizeArgs(args) {
  if (!args || typeof args !== 'object') return '';
  if (typeof args.path === 'string') return args.path;
  if (typeof args.query === 'string') return `query=${args.query}`;
  if (typeof args.dir === 'string') return `dir=${args.dir}`;
  if (typeof args.question === 'string') return args.question.slice(0, 80);
  return '';
}

function addUsage(total, usage) {
  if (!usage || typeof usage !== 'object') return;
  total.prompt_tokens += Number(usage.prompt_tokens) || 0;
  total.completion_tokens += Number(usage.completion_tokens) || 0;
  total.total_tokens += Number(usage.total_tokens) || 0;
  total.cached_tokens =
    (total.cached_tokens || 0) +
    (Number(usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens) || 0);
  total.cache_write_tokens =
    (total.cache_write_tokens || 0) +
    (Number(usage.prompt_tokens_details?.cache_write_tokens ?? usage.cache_write_tokens) || 0);
}

function computeCacheHitRate(usage) {
  const prompt = Number(usage?.prompt_tokens) || 0;
  if (prompt <= 0) return 0;
  return Number(((Number(usage?.cached_tokens) || 0) / prompt).toFixed(4));
}

/**
 * Manages asynchronous multi-round actor sessions, persistence, and hang/livelock watchdogs.
 */
export function createActorManager(config = {}) {
  const initialRuntime = resolveRuntimeConfig({ staticConfig: config });
  const stateDir =
    config.stateDir ??
    process.env.ACTOR_STATE_DIR ??
    path.join(os.tmpdir(), 'magpie-worker-sessions');
  const ledgerPath = initialRuntime.ledgerPath;

  fs.mkdirSync(stateDir, { recursive: true });

  const sessions = new Map();
  const activeControllers = new Map();
  const waiters = new Map();

  function getRuntimeForSession(session, { profileName, modelOverride } = {}) {
    return resolveRuntimeConfig({
      staticConfig: config,
      profileName: profileName !== undefined ? profileName : (session?.profile ?? null),
      modelOverride:
        modelOverride !== undefined
          ? modelOverride
          : session?.model_explicit
            ? session.model
            : null,
    });
  }

  function recordLedger(session, outcome) {
    const estUsd = estimateUsd(session.usage, session.pricing);
    const cacheHitRate = computeCacheHitRate(session.usage);
    appendLedgerEntry(ledgerPath, {
      timestamp: new Date().toISOString(),
      session_id: session.session_id,
      cwd: session.cwd,
      profile: session.profile ?? null,
      model: session.model,
      used_model: session.used_model,
      outcome,
      round_steps: session.round_step_count,
      total_steps: session.step_count,
      duration_ms: session.round_started_at
        ? Math.max(0, Date.now() - session.round_started_at)
        : 0,
      edit_misses: session.edit_misses ?? 0,
      ask_count: session.ask_count ?? 0,
      pruned_reads_count: session.pruned_reads_count ?? 0,
      touched_files: [...session.touched_files],
      usage: { ...session.usage },
      cache_hit_rate: cacheHitRate,
      est_usd: estUsd,
      error_detail: session.error_detail ?? null,
    });
  }

  function sessionFilePath(sessionId) {
    if (!/^act_[a-f0-9]+$/i.test(sessionId)) {
      throw new Error(`Invalid session_id: ${sessionId}`);
    }
    return path.join(stateDir, `${sessionId}.json`);
  }

  function persistSession(session) {
    const filePath = sessionFilePath(session.session_id);
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(session, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  }

  function loadSession(sessionId) {
    if (sessions.has(sessionId)) return sessions.get(sessionId);
    const filePath = sessionFilePath(sessionId);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Unknown session_id: ${sessionId}`);
    }
    const loaded = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    // If a session was persisted as 'running' from an earlier process that died, surface it as error.
    if (loaded.status === 'running' && !activeControllers.has(sessionId)) {
      loaded.status = 'error';
      loaded.error_detail = 'Previous process exited while actor was running';
      persistSession(loaded);
    }
    sessions.set(sessionId, loaded);
    return loaded;
  }

  function pushEvent(session, event) {
    session.recent_events.push({ at: new Date().toISOString(), ...event });
    if (session.recent_events.length > MAX_RECENT_EVENTS) {
      session.recent_events.splice(0, session.recent_events.length - MAX_RECENT_EVENTS);
    }
    session.last_event_at = Date.now();
  }

  function buildSnapshot(session) {
    const now = Date.now();
    const hasSnapshots = session.base_snapshots && Object.keys(session.base_snapshots).length > 0;
    const diffPreview =
      session.status !== 'running' && hasSnapshots
        ? buildDiffPreview(session.cwd, session.base_snapshots)
        : null;

    const estUsd = estimateUsd(session.usage, session.pricing);
    const cacheHitRate = computeCacheHitRate(session.usage);

    return {
      session_id: session.session_id,
      status: session.status,
      profile: session.profile ?? null,
      model: session.model,
      used_model: session.used_model,
      cwd: session.cwd,
      step_count: session.step_count,
      round_step_count: session.round_step_count,
      round_max_steps: session.round_max_steps,
      seconds_since_last_event: Number(((now - session.last_event_at) / 1000).toFixed(2)),
      current_phase: session.current_phase ?? 'idle',
      preloaded_files: [...(session.preloaded_files || [])],
      pruned_reads_count: session.pruned_reads_count ?? 0,
      read_spin_nudges_sent: session.read_spin_nudges_sent ?? 0,
      edit_misses: session.edit_misses ?? 0,
      ask_count: session.ask_count ?? 0,
      touched_files: [...session.touched_files],
      ...(diffPreview ? { diff_preview: diffPreview } : {}),
      pending_question: session.pending_question,
      final_summary: session.final_summary,
      error_detail: session.error_detail,
      usage: { ...session.usage },
      cache_hit_rate: cacheHitRate,
      est_usd: estUsd,
      recent_events: [...session.recent_events],
    };
  }

  function notifyWaiters(session) {
    const list = waiters.get(session.session_id);
    if (!list || list.length === 0) return;
    waiters.delete(session.session_id);
    for (const resolve of list) {
      resolve(buildSnapshot(session));
    }
  }

  function rangesOverlapEnough(oldStart, oldEnd, newRange) {
    if (!newRange) return true;
    if (!Number.isInteger(oldStart) || !Number.isInteger(oldEnd) || oldEnd < oldStart) {
      return false;
    }
    if (newRange.startLine <= oldStart && newRange.endLine >= oldEnd) {
      return true;
    }
    const overlap = Math.min(oldEnd, newRange.endLine) - Math.max(oldStart, newRange.startLine) + 1;
    if (overlap <= 0) return false;
    const oldSpan = oldEnd - oldStart + 1;
    return overlap * 2 >= oldSpan;
  }

  function pruneSupersededReads(session, relPath, thresholdChars = 80000, newRange = null) {
    if (!relPath) return;
    if (thresholdChars > 0) {
      let totalChars = 0;
      for (const msg of session.messages) {
        totalChars += JSON.stringify(msg).length;
      }
      if (totalChars < thresholdChars) return;
    }
    const limit = session.messages.length - 1;
    for (let k = 0; k < limit; k += 1) {
      const msg = session.messages[k];
      if (msg?.role !== 'tool' || typeof msg.content !== 'string') continue;
      let parsed;
      try {
        parsed = JSON.parse(msg.content);
      } catch {
        continue;
      }
      if (
        parsed?.ok === true &&
        parsed?.path === relPath &&
        typeof parsed?.content === 'string' &&
        parsed?.pruned !== true &&
        rangesOverlapEnough(parsed?.start_line, parsed?.end_line, newRange)
      ) {
        msg.content = JSON.stringify({
          ok: true,
          path: relPath,
          pruned: true,
          note: '[superseded read pruned; re-read if needed]',
        });
        session.pruned_reads_count += 1;
      }
    }
  }

  function checkLivelock(session, signature) {
    session.recent_signatures.push(signature);
    if (session.recent_signatures.length > LIVELOCK_WINDOW) {
      session.recent_signatures.splice(0, session.recent_signatures.length - LIVELOCK_WINDOW);
    }
    const len = session.recent_signatures.length;
    if (
      len >= 3 &&
      session.recent_signatures[len - 1] === signature &&
      session.recent_signatures[len - 2] === signature &&
      session.recent_signatures[len - 3] === signature
    ) {
      return `Repeated identical tool call 3 times consecutively: ${signature.slice(0, 120)}`;
    }
    const countInWindow = session.recent_signatures.filter((s) => s === signature).length;
    if (countInWindow >= 4) {
      return `Repeated identical tool call ${countInWindow} times in last ${LIVELOCK_WINDOW} calls: ${signature.slice(0, 120)}`;
    }
    return null;
  }

  async function runLoop(session) {
    const controller = new AbortController();
    activeControllers.set(session.session_id, controller);
    const touchedSet = new Set(session.touched_files);

    try {
      while (session.round_step_count < session.round_max_steps) {
        if (controller.signal.aborted || session.status === 'cancelled') {
          session.status = 'cancelled';
          break;
        }

        const activeTools = session.verify_cmd
          ? [...ACTOR_TOOL_DEFINITIONS, VERIFY_TOOL_DEFINITION]
          : ACTOR_TOOL_DEFINITIONS;

        const runtime = getRuntimeForSession(session);
        const result = await callChatCompletion({
          baseUrl: session.runtime_snapshot?.baseUrl ?? runtime.baseUrl,
          apiKey: runtime.apiKey,
          model: session.model,
          fallbackModel: session.runtime_snapshot?.fallbackModel ?? runtime.fallbackModel,
          messages: session.messages,
          tools: activeTools,
          signal: controller.signal,
          idleTimeoutMs: session.runtime_snapshot?.idleTimeoutMs ?? runtime.idleTimeoutMs,
          totalTimeoutMs: session.runtime_snapshot?.totalTimeoutMs ?? runtime.totalTimeoutMs,
          onProgress: ({ phase } = {}) => {
            if (phase) session.current_phase = phase;
            session.last_event_at = Date.now();
          },
          maxRetries: session.runtime_snapshot?.maxRetries ?? runtime.maxRetries,
          backoffBaseMs: session.runtime_snapshot?.backoffBaseMs ?? runtime.backoffBaseMs,
          sessionId: session.session_id,
          extraBody: session.runtime_snapshot?.extraBody ?? runtime.extraBody,
        });

        if (controller.signal.aborted || session.status === 'cancelled') {
          session.status = 'cancelled';
          break;
        }

        session.step_count += 1;
        session.round_step_count += 1;
        session.used_model = result.usedModel || session.model;
        addUsage(session.usage, result.usage);

        const assistantMsg = {
          role: 'assistant',
          content: result.message.content ?? null,
        };
        if (Array.isArray(result.message.tool_calls) && result.message.tool_calls.length > 0) {
          assistantMsg.tool_calls = result.message.tool_calls;
        }
        session.messages.push(assistantMsg);

        if (!assistantMsg.tool_calls) {
          session.status = 'done';
          session.current_phase = 'idle';
          session.final_summary =
            typeof assistantMsg.content === 'string' ? assistantMsg.content : '';
          pushEvent(session, { type: 'done', step: session.step_count });
          recordLedger(session, 'done');
          persistSession(session);
          notifyWaiters(session);
          return;
        }

        const parsedCalls = assistantMsg.tool_calls.map((tc) => {
          const fnName = tc?.function?.name || '';
          const rawArgs = tc?.function?.arguments ?? '{}';
          try {
            const parsed =
              typeof rawArgs === 'string'
                ? JSON.parse(rawArgs || '{}')
                : rawArgs && typeof rawArgs === 'object'
                  ? rawArgs
                  : {};
            return { id: tc.id, name: fnName, args: parsed, rawArgs, parseError: null };
          } catch (err) {
            return {
              id: tc.id,
              name: fnName,
              args: null,
              rawArgs: String(rawArgs),
              parseError: err.message,
            };
          }
        });

        for (let i = 0; i < parsedCalls.length; i += 1) {
          const call = parsedCalls[i];

          if (call.name === 'ask_orchestrator') {
            const questionObj = call.parseError
              ? { question: call.rawArgs }
              : {
                  question: String(call.args?.question || ''),
                  ...(call.args?.context ? { context: String(call.args.context) } : {}),
                  ...(Array.isArray(call.args?.options) ? { options: call.args.options } : {}),
                };

            for (let j = i + 1; j < parsedCalls.length; j += 1) {
              session.messages.push({
                role: 'tool',
                tool_call_id: parsedCalls[j].id,
                content: JSON.stringify({
                  skipped: true,
                  reason: 'Paused for ask_orchestrator',
                }),
              });
            }

            session.pending_tool_call_id = call.id;
            session.pending_question = questionObj;
            session.ask_count += 1;
            session.status = 'needs_input';
            session.current_phase = 'idle';
            session.touched_files = [...touchedSet];
            pushEvent(session, {
              type: 'needs_input',
              step: session.step_count,
              detail: questionObj.question.slice(0, 120),
            });
            recordLedger(session, 'needs_input');
            persistSession(session);
            notifyWaiters(session);
            return;
          }

          if (call.parseError) {
            session.consecutive_errors += 1;
            const sig = `${call.name}:INVALID_JSON:${call.rawArgs}`;
            const loopReason = checkLivelock(session, sig);
            session.messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: JSON.stringify({
                ok: false,
                error: `Invalid JSON arguments for ${call.name}: ${call.parseError}`,
              }),
            });
            pushEvent(session, {
              type: 'tool_error',
              tool: call.name,
              step: session.step_count,
              detail: 'invalid_json',
            });

            if (loopReason || session.consecutive_errors >= 4) {
              for (let j = i + 1; j < parsedCalls.length; j += 1) {
                session.messages.push({
                  role: 'tool',
                  tool_call_id: parsedCalls[j].id,
                  content: JSON.stringify({ ok: false, error: 'Aborted turn due to stuck loop' }),
                });
              }
              session.status = 'stuck_loop';
              session.current_phase = 'idle';
              session.error_detail = loopReason || '4 consecutive tool errors';
              session.touched_files = [...touchedSet];
              recordLedger(session, 'stuck_loop');
              persistSession(session);
              notifyWaiters(session);
              return;
            }
            continue;
          }

          const signature = `${call.name}:${stableStringify(call.args)}`;
          const loopReason = checkLivelock(session, signature);
          if (loopReason) {
            for (let j = i; j < parsedCalls.length; j += 1) {
              session.messages.push({
                role: 'tool',
                tool_call_id: parsedCalls[j].id,
                content: JSON.stringify({
                  ok: false,
                  error: 'Aborted turn due to repeated identical tool call (stuck loop)',
                }),
              });
            }
            session.status = 'stuck_loop';
            session.current_phase = 'idle';
            session.error_detail = loopReason;
            session.touched_files = [...touchedSet];
            pushEvent(session, {
              type: 'stuck_loop',
              tool: call.name,
              step: session.step_count,
              detail: loopReason,
            });
            recordLedger(session, 'stuck_loop');
            persistSession(session);
            notifyWaiters(session);
            return;
          }

          session.current_phase = call.name === 'run_verify' ? 'running_verify' : 'running_tool';
          if (!session.base_snapshots) session.base_snapshots = {};
          if (!session.round_snapshots) session.round_snapshots = {};

          let toolResult;
          if (call.name === 'run_verify') {
            if (!session.verify_cmd) {
              toolResult = { ok: false, error: 'No verify_cmd configured' };
            } else {
              toolResult = await runSandboxedVerify({
                cwd: session.cwd,
                command: session.verify_cmd,
                timeoutMs: session.verify_timeout_ms,
                signal: controller.signal,
              });
              if (controller.signal.aborted || session.status === 'cancelled') {
                session.status = 'cancelled';
                session.current_phase = 'idle';
                recordLedger(session, 'cancelled');
                persistSession(session);
                notifyWaiters(session);
                return;
              }
            }
          } else {
            toolResult = executeLocalTool(session.cwd, call.name, call.args, touchedSet, {
              onBeforeWrite: (relPath) => {
                captureSnapshot(session.cwd, relPath, session.base_snapshots);
                captureSnapshot(session.cwd, relPath, session.round_snapshots);
              },
            });
          }
          session.touched_files = [...touchedSet];
          session.consecutive_errors = toolResult.ok ? 0 : session.consecutive_errors + 1;
          if (!toolResult.ok && (call.name === 'edit' || call.name === 'multi_edit')) {
            session.edit_misses += 1;
          }

          session.messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: JSON.stringify(toolResult),
          });
          if (
            toolResult.ok &&
            toolResult.path &&
            (call.name === 'read' ||
              call.name === 'write' ||
              call.name === 'edit' ||
              call.name === 'multi_edit')
          ) {
            const readRange =
              call.name === 'read' &&
              Number.isInteger(toolResult.start_line) &&
              Number.isInteger(toolResult.end_line)
                ? { startLine: toolResult.start_line, endLine: toolResult.end_line }
                : null;
            pruneSupersededReads(
              session,
              toolResult.path,
              session.runtime_snapshot?.pruneThresholdChars ?? runtime.pruneThresholdChars ?? 80000,
              readRange,
            );
          }
          pushEvent(session, {
            type: 'tool',
            tool: call.name,
            ok: Boolean(toolResult.ok),
            step: session.step_count,
            target: summarizeArgs(call.args),
          });

          if (session.consecutive_errors >= 4) {
            for (let j = i + 1; j < parsedCalls.length; j += 1) {
              session.messages.push({
                role: 'tool',
                tool_call_id: parsedCalls[j].id,
                content: JSON.stringify({
                  ok: false,
                  error: 'Aborted turn due to consecutive tool errors',
                }),
              });
            }
            session.status = 'stuck_loop';
            session.current_phase = 'idle';
            session.error_detail = '4 consecutive tool errors';
            recordLedger(session, 'stuck_loop');
            persistSession(session);
            notifyWaiters(session);
            return;
          }
        }

        const isReadOnlyStep =
          parsedCalls.length > 0 &&
          parsedCalls.every((c) => c.name === 'read' || c.name === 'search' || c.name === 'symbols');
        if (isReadOnlyStep) {
          session.consecutive_readonly_steps = (session.consecutive_readonly_steps || 0) + 1;
        } else {
          session.consecutive_readonly_steps = 0;
        }
        const nudgeThreshold =
          session.runtime_snapshot?.readSpinNudgeSteps ?? runtime.readSpinNudgeSteps ?? 6;
        if (nudgeThreshold > 0 && session.consecutive_readonly_steps >= nudgeThreshold) {
          session.read_spin_nudges_sent = (session.read_spin_nudges_sent || 0) + 1;
          pushEvent(session, {
            type: 'read_spin_nudge',
            step: session.step_count,
            consecutive_readonly_steps: session.consecutive_readonly_steps,
          });
          session.consecutive_readonly_steps = 0;

          const escalateAfter =
            session.runtime_snapshot?.readSpinEscalateNudges ?? runtime.readSpinEscalateNudges ?? 2;
          if (
            escalateAfter > 0 &&
            session.touched_files.length === 0 &&
            session.read_spin_nudges_sent >= escalateAfter
          ) {
            const fallback = session.runtime_snapshot?.fallbackModel ?? runtime.fallbackModel;
            if (fallback && fallback !== session.model && !session.escalated_for_read_spin) {
              const prevModel = session.model;
              session.model = fallback;
              session.model_explicit = true;
              session.escalated_for_read_spin = true;
              pushEvent(session, {
                type: 'read_spin_escalate',
                step: session.step_count,
                from: prevModel,
                to: fallback,
              });
              session.messages.push({
                role: 'user',
                content:
                  '[orchestrator escalation] Previous turns spent too many steps reading without editing. Apply the requested edits now via write/edit/multi_edit, or call ask_orchestrator immediately if blocked.',
              });
            } else {
              session.pending_tool_call_id = null;
              session.pending_question = {
                question:
                  'Actor spent multiple read-only rounds without editing any file. Please narrow target files/signatures or clarify the task.',
              };
              session.status = 'needs_input';
              session.current_phase = 'idle';
              session.touched_files = [...touchedSet];
              pushEvent(session, {
                type: 'needs_input',
                step: session.step_count,
                detail: 'read_spin_escalation_pause',
              });
              recordLedger(session, 'needs_input');
              persistSession(session);
              notifyWaiters(session);
              return;
            }
          } else {
            session.messages.push({
              role: 'user',
              content: `[orchestrator nudge] You have spent ${nudgeThreshold} consecutive steps reading/searching without making edits. Start implementing your changes now using write/edit/multi_edit, or call ask_orchestrator if something is unclear or missing.`,
            });
          }
        }

        persistSession(session);
      }

      if (session.status === 'running') {
        session.status = 'stuck_loop';
        session.current_phase = 'idle';
        session.error_detail = `Reached round max_steps limit (${session.round_max_steps})`;
        pushEvent(session, {
          type: 'max_steps',
          step: session.step_count,
          detail: session.error_detail,
        });
        recordLedger(session, 'stuck_loop');
      } else if (session.status === 'cancelled') {
        session.current_phase = 'idle';
      }
      persistSession(session);
      notifyWaiters(session);
    } catch (err) {
      if (session.status === 'cancelled' || err?.code === 'CANCELLED') {
        session.status = 'cancelled';
        session.current_phase = 'idle';
        session.error_detail = session.error_detail || 'Cancelled by orchestrator';
      } else if (err?.code === 'STALLED_API') {
        session.status = 'stalled_api';
        session.current_phase = 'idle';
        session.error_detail = err.message;
      } else {
        session.status = 'error';
        session.current_phase = 'idle';
        session.error_detail = err?.message || String(err);
      }
      pushEvent(session, {
        type: session.status,
        step: session.step_count,
        detail: session.error_detail,
      });
      recordLedger(session, session.status);
      persistSession(session);
      notifyWaiters(session);
    } finally {
      activeControllers.delete(session.session_id);
    }
  }

  function start({
    prompt,
    cwd,
    model,
    profile,
    max_steps,
    context_files,
    verify_cmd,
    verify_timeout_ms,
  } = {}) {
    if (typeof prompt !== 'string' || prompt.trim() === '') {
      throw new Error('prompt must be a non-empty string');
    }
    const realCwd = normalizeRoot(cwd);
    const hasModelOverride = typeof model === 'string' && model.trim() !== '';
    const runtime = resolveRuntimeConfig({
      staticConfig: config,
      profileName: profile ?? null,
      modelOverride: hasModelOverride ? model.trim() : null,
    });
    const sessionId = `act_${crypto.randomBytes(4).toString('hex')}`;
    const chosenModel = runtime.model;
    const roundMaxSteps =
      Number.isInteger(max_steps) && max_steps > 0 ? max_steps : runtime.defaultMaxSteps;
    const preloaded = formatPreloadedContext(realCwd, context_files);
    const initialUserContent = preloaded.text ? `${prompt}${preloaded.text}` : prompt;
    const verifyCmd =
      typeof verify_cmd === 'string' && verify_cmd.trim() !== '' ? verify_cmd.trim() : null;
    const verifyTimeoutMs =
      Number.isInteger(verify_timeout_ms) && verify_timeout_ms > 0 ? verify_timeout_ms : 60000;

    const session = {
      session_id: sessionId,
      status: 'running',
      profile: runtime.profile,
      pricing: runtime.pricing,
      model: chosenModel,
      model_explicit: hasModelOverride,
      used_model: chosenModel,
      cwd: realCwd,
      verify_cmd: verifyCmd,
      verify_timeout_ms: verifyTimeoutMs,
      runtime_snapshot: {
        baseUrl: runtime.baseUrl,
        fallbackModel: runtime.fallbackModel,
        idleTimeoutMs: runtime.idleTimeoutMs,
        totalTimeoutMs: runtime.totalTimeoutMs,
        maxRetries: runtime.maxRetries,
        backoffBaseMs: runtime.backoffBaseMs,
        pruneThresholdChars: runtime.pruneThresholdChars,
        readSpinNudgeSteps: runtime.readSpinNudgeSteps,
        readSpinEscalateNudges: runtime.readSpinEscalateNudges,
        extraBody: runtime.extraBody,
      },
      step_count: 0,
      round_step_count: 0,
      round_max_steps: roundMaxSteps,
      round_started_at: Date.now(),
      last_event_at: Date.now(),
      current_phase: 'idle',
      preloaded_files: preloaded.loaded,
      pruned_reads_count: 0,
      consecutive_readonly_steps: 0,
      read_spin_nudges_sent: 0,
      edit_misses: 0,
      ask_count: 0,
      touched_files: [],
      base_snapshots: {},
      round_snapshots: {},
      pending_tool_call_id: null,
      pending_question: null,
      final_summary: null,
      error_detail: null,
      consecutive_errors: 0,
      recent_signatures: [],
      usage: {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        cached_tokens: 0,
        cache_write_tokens: 0,
      },
      recent_events: [],
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: initialUserContent },
      ],
    };

    pushEvent(session, { type: 'started', model: chosenModel });
    sessions.set(sessionId, session);
    persistSession(session);
    void runLoop(session);

    return {
      session_id: session.session_id,
      status: session.status,
      profile: session.profile ?? null,
      model: session.model,
      cwd: session.cwd,
      ...(preloaded.loaded.length > 0 ? { preloaded_files: preloaded.loaded } : {}),
      ...(preloaded.skipped.length > 0 ? { skipped_context_files: preloaded.skipped } : {}),
    };
  }

  function reply({
    session_id,
    message,
    max_steps,
    model,
    profile,
    verify_cmd,
    verify_timeout_ms,
  } = {}) {
    if (typeof message !== 'string' || message.trim() === '') {
      throw new Error('message must be a non-empty string');
    }
    const session = loadSession(session_id);
    if (session.status === 'running') {
      throw new Error(`Session ${session_id} is currently running; wait or cancel first`);
    }

    const hasModelOverride = typeof model === 'string' && model.trim() !== '';
    const hasProfileOverride = typeof profile === 'string' && profile.trim() !== '';
    if (hasModelOverride) {
      session.model_explicit = true;
    } else if (hasProfileOverride) {
      session.model_explicit = false;
    }

    const runtime = resolveRuntimeConfig({
      staticConfig: config,
      profileName: hasProfileOverride ? profile.trim() : (session.profile ?? null),
      modelOverride: hasModelOverride
        ? model.trim()
        : session.model_explicit
          ? session.model
          : null,
    });

    session.profile = runtime.profile;
    session.pricing = runtime.pricing;
    session.model = runtime.model;
    session.runtime_snapshot = {
      baseUrl: runtime.baseUrl,
      fallbackModel: runtime.fallbackModel,
      idleTimeoutMs: runtime.idleTimeoutMs,
      totalTimeoutMs: runtime.totalTimeoutMs,
      maxRetries: runtime.maxRetries,
      backoffBaseMs: runtime.backoffBaseMs,
      pruneThresholdChars: runtime.pruneThresholdChars,
      readSpinNudgeSteps: runtime.readSpinNudgeSteps,
      readSpinEscalateNudges: runtime.readSpinEscalateNudges,
      extraBody: runtime.extraBody,
    };

    if (verify_cmd !== undefined) {
      session.verify_cmd =
        typeof verify_cmd === 'string' && verify_cmd.trim() !== '' ? verify_cmd.trim() : null;
    }
    if (Number.isInteger(verify_timeout_ms) && verify_timeout_ms > 0) {
      session.verify_timeout_ms = verify_timeout_ms;
    }

    if (session.pending_tool_call_id) {
      session.messages.push({
        role: 'tool',
        tool_call_id: session.pending_tool_call_id,
        content: JSON.stringify({ orchestrator_reply: message }),
      });
      session.pending_tool_call_id = null;
      session.pending_question = null;
    } else {
      session.pending_question = null;
      session.messages.push({ role: 'user', content: message });
    }

    session.round_step_count = 0;
    session.consecutive_readonly_steps = 0;
    session.read_spin_nudges_sent = 0;
    session.round_started_at = Date.now();
    session.round_max_steps =
      Number.isInteger(max_steps) && max_steps > 0 ? max_steps : runtime.defaultMaxSteps;
    session.consecutive_errors = 0;
    session.recent_signatures = [];
    session.round_snapshots = {};
    session.error_detail = null;
    session.final_summary = null;
    session.status = 'running';
    pushEvent(session, { type: 'resumed', model: session.model });
    persistSession(session);
    void runLoop(session);

    return {
      session_id: session.session_id,
      status: session.status,
      profile: session.profile ?? null,
      model: session.model,
    };
  }

  async function wait({ session_id, timeout_seconds = 45 } = {}) {
    const session = loadSession(session_id);
    if (session.status !== 'running') {
      return buildSnapshot(session);
    }

    const clampedSeconds = Math.max(1, Math.min(120, Number(timeout_seconds) || 45));
    return new Promise((resolve) => {
      const list = waiters.get(session_id) ?? [];
      let done = false;

      const finish = (snap) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(snap);
      };

      const timer = setTimeout(() => {
        const current = waiters.get(session_id);
        if (current) {
          const filtered = current.filter((fn) => fn !== finish);
          if (filtered.length > 0) waiters.set(session_id, filtered);
          else waiters.delete(session_id);
        }
        finish(buildSnapshot(session));
      }, clampedSeconds * 1000);

      list.push(finish);
      waiters.set(session_id, list);
    });
  }

  function status({ session_id } = {}) {
    if (session_id) {
      return buildSnapshot(loadSession(session_id));
    }

    const files = fs
      .readdirSync(stateDir)
      .filter((name) => name.endsWith('.json') && !name.endsWith('.tmp'));
    const summaries = files.map((file) => {
      const id = file.slice(0, -5);
      const s = loadSession(id);
      return {
        session_id: s.session_id,
        status: s.status,
        model: s.model,
        cwd: s.cwd,
        step_count: s.step_count,
        seconds_since_last_event: Number(((Date.now() - s.last_event_at) / 1000).toFixed(2)),
      };
    });
    return { sessions: summaries };
  }

  function cancel({ session_id } = {}) {
    const session = loadSession(session_id);
    const controller = activeControllers.get(session_id);
    if (session.status === 'running') {
      session.status = 'cancelled';
      session.current_phase = 'idle';
      session.error_detail = 'Cancelled by orchestrator';
      pushEvent(session, { type: 'cancelled', step: session.step_count });
      persistSession(session);
      controller?.abort(new Error('Cancelled by orchestrator'));
      notifyWaiters(session);
    }
    return buildSnapshot(session);
  }

  function revert({ session_id, scope = 'session' } = {}) {
    if (scope !== 'session' && scope !== 'round') {
      throw new Error(`Invalid revert scope: ${scope}. Expected "session" or "round".`);
    }
    const session = loadSession(session_id);
    if (session.status === 'running') {
      throw new Error(`Session ${session_id} is currently running; cancel before reverting`);
    }

    const targetSnapshots =
      scope === 'round' ? session.round_snapshots || {} : session.base_snapshots || {};
    const res = revertSnapshots(session.cwd, targetSnapshots);

    if (scope === 'session') {
      session.base_snapshots = {};
      session.round_snapshots = {};
      session.touched_files = [];
    } else {
      const deletedSet = new Set(res.deleted);
      session.round_snapshots = {};
      session.touched_files = session.touched_files.filter((f) => !deletedSet.has(f));
      for (const f of res.deleted) {
        if (session.base_snapshots && !session.base_snapshots[f]?.existed) {
          delete session.base_snapshots[f];
        }
      }
    }

    pushEvent(session, {
      type: 'reverted',
      scope,
      restored: res.restored.length,
      deleted: res.deleted.length,
    });
    recordLedger(session, 'reverted');
    persistSession(session);

    return {
      ok: true,
      session_id: session.session_id,
      scope,
      ...res,
    };
  }

  function shutdown() {
    for (const [sessionId, controller] of activeControllers.entries()) {
      const session = sessions.get(sessionId);
      if (session && session.status === 'running') {
        session.status = 'cancelled';
        session.current_phase = 'idle';
        session.error_detail = 'Server shutting down';
        persistSession(session);
        notifyWaiters(session);
      }
      controller.abort(new Error('Server shutting down'));
    }
  }

  return {
    start,
    reply,
    wait,
    status,
    cancel,
    revert,
    shutdown,
  };
}
