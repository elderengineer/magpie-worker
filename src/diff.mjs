import fs from 'node:fs';
import path from 'node:path';
import { resolveSafePath } from './sandbox.mjs';

const MAX_LCS_CELLS = 4_000_000;

function splitLines(text) {
  if (text === null || text === undefined || text === '') return [];
  const lines = String(text).split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/**
 * Captures the pre-touch state of relPath in snapshotMap if not already captured.
 */
export function captureSnapshot(realRoot, relPath, snapshotMap) {
  if (!snapshotMap || typeof snapshotMap !== 'object') return;
  if (Object.prototype.hasOwnProperty.call(snapshotMap, relPath)) return;

  const resolved = resolveSafePath(realRoot, relPath, { allowMissing: true });
  if (!resolved.ok) {
    throw new Error(`Cannot snapshot unsafe path ${relPath}: ${resolved.error}`);
  }

  if (fs.existsSync(resolved.absPath)) {
    snapshotMap[relPath] = {
      existed: true,
      content: fs.readFileSync(resolved.absPath, 'utf8'),
    };
  } else {
    snapshotMap[relPath] = {
      existed: false,
      content: null,
    };
  }
}

/**
 * Computes a standard unified diff between beforeText and afterText.
 */
export function computeUnifiedDiff(relPath, beforeText, afterText, { contextLines = 3 } = {}) {
  if (beforeText === afterText) return '';

  const beforeLines = splitLines(beforeText);
  const afterLines = splitLines(afterText);
  const posixPath = relPath.replace(/\\/g, '/');
  const oldHeader = beforeText === null ? '--- /dev/null' : `--- a/${posixPath}`;
  const newHeader = afterText === null ? '+++ /dev/null' : `+++ b/${posixPath}`;

  if (beforeLines.length * afterLines.length > MAX_LCS_CELLS) {
    return `${oldHeader}\n${newHeader}\n@@ large file diff omitted (${beforeLines.length} -> ${afterLines.length} lines) @@`;
  }

  const m = beforeLines.length;
  const n = afterLines.length;
  const stride = n + 1;
  const dp = new Int32Array((m + 1) * stride);

  for (let i = m - 1; i >= 0; i -= 1) {
    const rowOffset = i * stride;
    const nextRowOffset = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (beforeLines[i] === afterLines[j]) {
        dp[rowOffset + j] = 1 + dp[nextRowOffset + j + 1];
      } else {
        const down = dp[nextRowOffset + j];
        const right = dp[rowOffset + j + 1];
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (beforeLines[i] === afterLines[j]) {
      ops.push({ type: ' ', line: beforeLines[i], oldLine: i + 1, newLine: j + 1 });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      ops.push({ type: '-', line: beforeLines[i], oldLine: i + 1, newLine: j + 1 });
      i += 1;
    } else {
      ops.push({ type: '+', line: afterLines[j], oldLine: i + 1, newLine: j + 1 });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ type: '-', line: beforeLines[i], oldLine: i + 1, newLine: j + 1 });
    i += 1;
  }
  while (j < n) {
    ops.push({ type: '+', line: afterLines[j], oldLine: i + 1, newLine: j + 1 });
    j += 1;
  }

  const changeIndices = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx].type !== ' ') changeIndices.push(idx);
  }
  if (changeIndices.length === 0) return '';

  const groups = [];
  let groupStart = Math.max(0, changeIndices[0] - contextLines);
  let groupEnd = Math.min(ops.length - 1, changeIndices[0] + contextLines);

  for (let k = 1; k < changeIndices.length; k += 1) {
    const start = Math.max(0, changeIndices[k] - contextLines);
    const end = Math.min(ops.length - 1, changeIndices[k] + contextLines);
    if (start <= groupEnd + 1) {
      groupEnd = end;
    } else {
      groups.push([groupStart, groupEnd]);
      groupStart = start;
      groupEnd = end;
    }
  }
  groups.push([groupStart, groupEnd]);

  const out = [oldHeader, newHeader];
  for (const [start, end] of groups) {
    const slice = ops.slice(start, end + 1);
    const oldCount = slice.filter((op) => op.type === ' ' || op.type === '-').length;
    const newCount = slice.filter((op) => op.type === ' ' || op.type === '+').length;
    const oldStart = oldCount === 0 ? slice[0].oldLine - 1 : slice[0].oldLine;
    const newStart = newCount === 0 ? slice[0].newLine - 1 : slice[0].newLine;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      out.push(`${op.type}${op.line}`);
    }
  }

  return out.join('\n');
}

/**
 * Builds a unified diff preview across all files recorded in baseSnapshots.
 */
export function buildDiffPreview(realRoot, baseSnapshots, { maxChars = 12000 } = {}) {
  if (!baseSnapshots || typeof baseSnapshots !== 'object') return '';
  const keys = Object.keys(baseSnapshots).sort();
  if (keys.length === 0) return '';

  const parts = [];
  for (const relPath of keys) {
    const snap = baseSnapshots[relPath];
    const resolved = resolveSafePath(realRoot, relPath, { allowMissing: true });
    if (!resolved.ok) continue;

    const beforeText = snap.existed ? snap.content : null;
    const afterText = fs.existsSync(resolved.absPath)
      ? fs.readFileSync(resolved.absPath, 'utf8')
      : null;

    const diff = computeUnifiedDiff(relPath, beforeText, afterText);
    if (diff) parts.push(diff);
  }

  const combined = parts.join('\n');
  if (combined.length <= maxChars) return combined;
  return `${combined.slice(0, maxChars)}\n... [diff truncated]`;
}

/**
 * Reverts files modified or created according to a snapshot map.
 */
export function revertSnapshots(realRoot, snapshots) {
  const restored = [];
  const deleted = [];
  if (!snapshots || typeof snapshots !== 'object') {
    return { restored, deleted };
  }

  for (const relPath of Object.keys(snapshots).sort()) {
    const snap = snapshots[relPath];
    const resolved = resolveSafePath(realRoot, relPath, { allowMissing: true });
    if (!resolved.ok) {
      throw new Error(`Cannot revert unsafe path ${relPath}: ${resolved.error}`);
    }

    if (snap.existed) {
      fs.mkdirSync(path.dirname(resolved.absPath), { recursive: true });
      fs.writeFileSync(resolved.absPath, snap.content ?? '', 'utf8');
      restored.push(relPath);
    } else {
      if (fs.existsSync(resolved.absPath)) {
        fs.rmSync(resolved.absPath, { force: true });
        deleted.push(relPath);
      }
    }
  }

  return { restored, deleted };
}
