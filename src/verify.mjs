import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeRoot } from './sandbox.mjs';

const SENSITIVE_HOME_SUBDIRS = ['.aws', '.ssh', '.gnupg', '.config', '.gemini'];
const BWRAP_BIN = '/usr/bin/bwrap';

function truncateOutput(text, maxChars) {
  if (text.length <= maxChars) return text;
  const headLen = Math.floor(maxChars * 0.3);
  const tailLen = Math.max(0, maxChars - headLen - 40);
  const omitted = text.length - headLen - tailLen;
  return `${text.slice(0, headLen)}\n... [${omitted} chars omitted] ...\n${text.slice(text.length - tailLen)}`;
}

function isSameOrAncestor(candidate, target) {
  return target === candidate || target.startsWith(candidate + path.sep);
}

/**
 * Runs an orchestrator-configured verification command inside a network-isolated bwrap sandbox.
 */
export async function runSandboxedVerify({
  cwd,
  command,
  timeoutMs = 60000,
  maxOutputChars = 8000,
  signal,
} = {}) {
  if (typeof command !== 'string' || command.trim() === '') {
    return {
      ok: false,
      exit_code: null,
      timed_out: false,
      duration_ms: 0,
      output: 'No verify_cmd configured',
    };
  }

  let realCwd;
  try {
    realCwd = normalizeRoot(cwd);
  } catch (err) {
    return {
      ok: false,
      exit_code: null,
      timed_out: false,
      duration_ms: 0,
      output: err.message,
    };
  }

  const clampedTimeout = Math.max(1000, Math.min(300000, Number(timeoutMs) || 60000));
  const args = [
    '--unshare-net',
    '--die-with-parent',
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--bind',
    realCwd,
    realCwd,
    '--chdir',
    realCwd,
  ];

  const home = os.homedir();
  for (const sub of SENSITIVE_HOME_SUBDIRS) {
    const rawPath = path.join(home, sub);
    if (!fs.existsSync(rawPath)) continue;
    let realSensitive = rawPath;
    try {
      realSensitive = fs.realpathSync(rawPath);
    } catch {
      // Keep rawPath check
    }
    if (isSameOrAncestor(rawPath, realCwd) || isSameOrAncestor(realSensitive, realCwd)) {
      continue;
    }
    args.push('--tmpfs', rawPath);
  }

  args.push('--', '/bin/sh', '-c', command);

  const startedAt = Date.now();
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(BWRAP_BIN, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
        env: {
          PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
          HOME: '/tmp',
          TMPDIR: '/tmp',
          NODE_ENV: 'test',
          CI: 'true',
        },
      });
    } catch (err) {
      resolve({
        ok: false,
        sandbox_error: true,
        exit_code: null,
        timed_out: false,
        duration_ms: Date.now() - startedAt,
        output: `bwrap sandbox failed: ${err.message}`,
      });
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    const maxBufferBytes = Math.max(maxOutputChars * 4, 64 * 1024);

    function collect(chunk) {
      if (totalBytes >= maxBufferBytes) return;
      chunks.push(chunk);
      totalBytes += chunk.length;
    }

    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);

    let timedOut = false;
    let settled = false;

    function killGroup() {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already exited
        }
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, clampedTimeout);

    function onAbort() {
      killGroup();
    }
    if (signal?.aborted) {
      killGroup();
    } else {
      signal?.addEventListener('abort', onAbort, { once: true });
    }

    function finish(payload) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(payload);
    }

    child.on('error', (err) => {
      finish({
        ok: false,
        sandbox_error: true,
        exit_code: null,
        timed_out: false,
        duration_ms: Date.now() - startedAt,
        output: `bwrap sandbox failed: ${err.message}`,
      });
    });

    child.on('close', (code) => {
      const combined = Buffer.concat(chunks).toString('utf8');
      const output = truncateOutput(combined, maxOutputChars);
      finish({
        ok: code === 0 && !timedOut && !signal?.aborted,
        exit_code: code,
        timed_out: timedOut,
        duration_ms: Date.now() - startedAt,
        output,
      });
    });
  });
}
