import fs from 'node:fs';
import path from 'node:path';

const BLOCKED_BASENAME_PATTERNS = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx)$/i,
  /^(id_rsa|id_ed25519|vault\.yml|byok-secrets\.json)$/i,
];

function isInsideRoot(realRoot, targetPath) {
  return targetPath === realRoot || targetPath.startsWith(realRoot + path.sep);
}

/**
 * Validates that cwd exists and is a directory, returning its canonical realpath.
 */
export function normalizeRoot(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '' || cwd.includes('\0')) {
    throw new Error('Invalid workspace cwd: must be a non-empty path');
  }
  const resolved = path.resolve(cwd);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    throw new Error(`Workspace cwd does not exist: ${resolved} (${err.message})`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Workspace cwd is not a directory: ${resolved}`);
  }
  return fs.realpathSync(resolved);
}

/**
 * Checks whether a workspace-relative path points to a blocked secret or .git path.
 */
export function isBlockedRelativePath(relPath) {
  if (!relPath || relPath === '.') return false;
  const parts = relPath.split(/[\\/]+/).filter(Boolean);
  if (parts.includes('.git')) return true;
  const base = parts[parts.length - 1];
  if (!base) return false;
  return BLOCKED_BASENAME_PATTERNS.some((re) => re.test(base));
}

/**
 * Resolves a user/model-supplied path safely inside realRoot, rejecting escapes,
 * symlinks pointing outside realRoot, and blocked secret/.git paths.
 */
export function resolveSafePath(realRoot, userPath, { allowMissing = false } = {}) {
  if (typeof userPath !== 'string' || userPath.trim() === '' || userPath.includes('\0')) {
    return { ok: false, error: 'Invalid path: must be a non-empty string' };
  }

  const candidate = path.resolve(realRoot, userPath);
  if (!isInsideRoot(realRoot, candidate)) {
    return { ok: false, error: `Path escapes workspace root: ${userPath}` };
  }

  const relCandidate = path.relative(realRoot, candidate);
  if (isBlockedRelativePath(relCandidate)) {
    return { ok: false, error: `Access blocked for sensitive/internal path: ${relCandidate}` };
  }

  let lstat;
  try {
    lstat = fs.lstatSync(candidate);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      return { ok: false, error: `Cannot inspect path ${userPath}: ${err.message}` };
    }
    lstat = null;
  }

  if (lstat) {
    let realTarget;
    try {
      realTarget = fs.realpathSync(candidate);
    } catch (err) {
      return { ok: false, error: `Cannot resolve realpath for ${userPath}: ${err.message}` };
    }
    if (!isInsideRoot(realRoot, realTarget)) {
      return { ok: false, error: `Symlink target escapes workspace root: ${userPath}` };
    }
    const relTarget = path.relative(realRoot, realTarget);
    if (isBlockedRelativePath(relTarget)) {
      return { ok: false, error: `Access blocked for sensitive/internal target: ${relTarget}` };
    }
    return { ok: true, absPath: realTarget, relPath: relCandidate || '.' };
  }

  if (!allowMissing) {
    return { ok: false, error: `Path does not exist: ${userPath}` };
  }

  // Walk upward to the nearest existing ancestor and verify its realpath stays inside realRoot.
  let ancestor = path.dirname(candidate);
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }

  let realAncestor;
  try {
    realAncestor = fs.realpathSync(ancestor);
  } catch (err) {
    return { ok: false, error: `Cannot resolve parent directory for ${userPath}: ${err.message}` };
  }
  if (!isInsideRoot(realRoot, realAncestor)) {
    return { ok: false, error: `Parent directory symlink escapes workspace root: ${userPath}` };
  }

  const tailFromAncestor = path.relative(ancestor, candidate);
  const absTarget = path.join(realAncestor, tailFromAncestor);
  if (!isInsideRoot(realRoot, absTarget)) {
    return { ok: false, error: `Resolved target escapes workspace root: ${userPath}` };
  }

  return { ok: true, absPath: absTarget, relPath: relCandidate };
}
