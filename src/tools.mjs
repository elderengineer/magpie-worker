import fs from 'node:fs';
import path from 'node:path';
import { isBlockedRelativePath, resolveSafePath } from './sandbox.mjs';

const MAX_READ_LINES = 400;
const MAX_READ_BYTES = 32 * 1024;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  'coverage',
  'target',
  '.sbt',
  '.metals',
  '.bloop',
  '.bsp',
  '.cache',
  'out',
  '__pycache__',
  '.venv',
  '.pytest_cache',
]);

export const ACTOR_TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'read',
      description:
        'Read a UTF-8 text file inside the workspace with optional 1-based line bounds. Output is capped at 400 lines / 32 KB.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path from workspace root' },
          start_line: { type: 'integer', description: '1-based start line (inclusive)' },
          end_line: { type: 'integer', description: '1-based end line (inclusive)' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write',
      description:
        'Create a new file (or overwrite an existing file when overwrite=true). Prefer edit for existing files.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path from workspace root' },
          content: { type: 'string', description: 'Full file content' },
          overwrite: {
            type: 'boolean',
            description: 'Must be true to overwrite an existing file',
          },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit',
      description:
        'Replace exact text in an existing file. Must match uniquely unless replace_all=true. Returns nearby lines if old_text is not found.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path from workspace root' },
          old_text: { type: 'string', description: 'Exact text to replace' },
          new_text: { type: 'string', description: 'Replacement text' },
          replace_all: {
            type: 'boolean',
            description: 'Replace every occurrence when true',
          },
        },
        required: ['path', 'old_text', 'new_text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'multi_edit',
      description:
        'Apply an ordered array of exact edits to a single existing file atomically (all-or-nothing). Prefer this over multiple sequential edit calls on the same file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path from workspace root' },
          edits: {
            type: 'array',
            description: 'Ordered edits to apply sequentially in memory before writing',
            items: {
              type: 'object',
              properties: {
                old_text: { type: 'string', description: 'Exact text to replace' },
                new_text: { type: 'string', description: 'Replacement text' },
                replace_all: {
                  type: 'boolean',
                  description: 'Replace every occurrence when true',
                },
              },
              required: ['old_text', 'new_text'],
            },
          },
        },
        required: ['path', 'edits'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search',
      description:
        'Search workspace files by text/regex, or list matching file paths when query is omitted.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search text or regex; omit to list files' },
          dir: {
            type: 'string',
            description: 'Subdirectory relative to workspace root (default ".")',
          },
          glob: {
            type: 'string',
            description: 'Optional glob filter like "**/*.ts" or "src/*.mjs"',
          },
          is_regex: { type: 'boolean', description: 'Treat query as RegExp when true' },
          case_sensitive: { type: 'boolean', description: 'Case-sensitive search when true' },
          max_results: { type: 'integer', description: 'Maximum results to return' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'symbols',
      description:
        'List class/trait/object/enum/def/function/interface declarations with line numbers in a file or directory. Use this before reading large files.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative file or directory path from workspace root (default ".")',
          },
          glob: {
            type: 'string',
            description: 'Optional glob filter when path is a directory, e.g. "**/*.scala"',
          },
          max_results: {
            type: 'integer',
            description: 'Maximum symbol lines to return (default 80, max 200)',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ask_orchestrator',
      description:
        'Pause execution and ask the orchestrator a question when requirements are ambiguous, a premise fails, or you need a shell command/test run.',
      parameters: {
        type: 'object',
        properties: {
          question: {
            type: 'string',
            description: 'Clear, specific question for the orchestrator',
          },
          context: { type: 'string', description: 'Relevant file paths or observations' },
          options: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional choices for the orchestrator',
          },
        },
        required: ['question'],
      },
    },
  },
];

export const VERIFY_TOOL_DEFINITION = {
  type: 'function',
  function: {
    name: 'run_verify',
    description:
      'Run the orchestrator-configured verification command inside a network-isolated read-only-root sandbox (takes no arguments).',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
};

function isBinaryBuffer(buf) {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function globToRegExp(glob) {
  const normalized = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  let regex = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.+/)?';
          i += 3;
          continue;
        }
        regex += '.*';
        i += 2;
        continue;
      }
      regex += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      i += 1;
      continue;
    }
    if ('\\^$.|+()[]{}'.includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
    i += 1;
  }
  regex += '$';
  return new RegExp(regex);
}

function findClosestLineSnippet(lines, oldText) {
  const candidates = oldText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .sort((a, b) => b.length - a.length);

  if (candidates.length === 0) return null;

  let bestIndex = -1;
  let bestScore = 0;
  for (const needle of candidates.slice(0, 5)) {
    const lowerNeedle = needle.toLowerCase();
    for (let i = 0; i < lines.length; i += 1) {
      const hay = lines[i];
      if (hay.includes(needle)) {
        bestIndex = i;
        bestScore = needle.length * 2;
        break;
      }
      if (hay.toLowerCase().includes(lowerNeedle) && needle.length > bestScore) {
        bestIndex = i;
        bestScore = needle.length;
      }
    }
    if (bestIndex !== -1 && bestScore >= needle.length * 2) break;
  }

  if (bestIndex === -1) return null;
  const from = Math.max(0, bestIndex - 5);
  const to = Math.min(lines.length - 1, bestIndex + 5);
  const snippet = [];
  for (let i = from; i <= to; i += 1) {
    snippet.push(`L${i + 1}: ${lines[i]}`);
  }
  return { line: bestIndex + 1, snippet: snippet.join('\n') };
}

function handleRead(realRoot, args) {
  const resolved = resolveSafePath(realRoot, args?.path);
  if (!resolved.ok) return { ok: false, error: resolved.error };

  let stat;
  try {
    stat = fs.statSync(resolved.absPath);
  } catch (err) {
    return { ok: false, error: `Cannot stat file: ${err.message}` };
  }
  if (stat.isDirectory()) {
    return { ok: false, error: `Path is a directory, not a file: ${resolved.relPath}` };
  }

  const buf = fs.readFileSync(resolved.absPath);
  if (isBinaryBuffer(buf)) {
    return { ok: false, error: `Refusing to read binary file: ${resolved.relPath}` };
  }

  const text = buf.toString('utf8');
  const lines = text.split(/\r?\n/);
  const totalLines = lines.length;

  const rawStart = Number.isInteger(args?.start_line) ? args.start_line : 1;
  const startLine = Math.max(1, rawStart);
  const rawEnd = Number.isInteger(args?.end_line) ? args.end_line : startLine + MAX_READ_LINES - 1;
  const endLine = Math.min(totalLines, Math.max(startLine, rawEnd), startLine + MAX_READ_LINES - 1);

  if (startLine > totalLines) {
    return {
      ok: true,
      path: resolved.relPath,
      total_lines: totalLines,
      content: '',
      truncated: false,
      note: `Requested start_line ${startLine} is past end of file (${totalLines} lines).`,
    };
  }

  const outLines = [];
  let bytes = 0;
  let truncatedByBytes = false;
  let actualEnd = startLine - 1;

  for (let lineNo = startLine; lineNo <= endLine; lineNo += 1) {
    const formatted = `L${lineNo}: ${lines[lineNo - 1]}`;
    const nextBytes = bytes + Buffer.byteLength(formatted, 'utf8') + 1;
    if (outLines.length > 0 && nextBytes > MAX_READ_BYTES) {
      truncatedByBytes = true;
      break;
    }
    outLines.push(formatted);
    bytes = nextBytes;
    actualEnd = lineNo;
  }

  const truncated = actualEnd < totalLines || truncatedByBytes;
  let content = outLines.join('\n');
  if (truncated) {
    content += `\n[truncated: showed L${startLine}-L${actualEnd} of ${totalLines} total lines]`;
  }

  return {
    ok: true,
    path: resolved.relPath,
    total_lines: totalLines,
    start_line: startLine,
    end_line: actualEnd,
    truncated,
    content,
  };
}

function handleWrite(realRoot, args, touchedFilesSet, onBeforeWrite) {
  if (typeof args?.content !== 'string') {
    return { ok: false, error: 'Invalid arguments: content must be a string' };
  }
  const resolved = resolveSafePath(realRoot, args?.path, { allowMissing: true });
  if (!resolved.ok) return { ok: false, error: resolved.error };

  if (fs.existsSync(resolved.absPath)) {
    const stat = fs.lstatSync(resolved.absPath);
    if (stat.isDirectory()) {
      return { ok: false, error: `Cannot overwrite directory: ${resolved.relPath}` };
    }
    if (args?.overwrite !== true) {
      return {
        ok: false,
        error: `File already exists: ${resolved.relPath}. Use edit, or pass overwrite: true.`,
      };
    }
  }

  onBeforeWrite?.(resolved.relPath);
  fs.mkdirSync(path.dirname(resolved.absPath), { recursive: true });
  fs.writeFileSync(resolved.absPath, args.content, 'utf8');
  touchedFilesSet?.add(resolved.relPath);

  return {
    ok: true,
    path: resolved.relPath,
    bytes: Buffer.byteLength(args.content, 'utf8'),
  };
}

function readEditableUtf8File(realRoot, userPath) {
  const resolved = resolveSafePath(realRoot, userPath);
  if (!resolved.ok) return { ok: false, error: resolved.error };

  const stat = fs.statSync(resolved.absPath);
  if (stat.isDirectory()) {
    return { ok: false, error: `Path is a directory: ${resolved.relPath}` };
  }

  const buf = fs.readFileSync(resolved.absPath);
  if (isBinaryBuffer(buf)) {
    return { ok: false, error: `Refusing to edit binary file: ${resolved.relPath}` };
  }

  return { ok: true, resolved, content: buf.toString('utf8') };
}

function applySingleEditInMemory(
  content,
  relPath,
  { old_text: oldText, new_text: newText, replace_all: replaceAll },
) {
  if (typeof oldText !== 'string' || oldText.length === 0) {
    return { ok: false, error: 'Invalid arguments: old_text must be a non-empty string' };
  }
  if (typeof newText !== 'string') {
    return { ok: false, error: 'Invalid arguments: new_text must be a string' };
  }

  const matchOffsets = [];
  let idx = 0;
  while (true) {
    const found = content.indexOf(oldText, idx);
    if (found === -1) break;
    matchOffsets.push(found);
    idx = found + oldText.length;
  }

  if (matchOffsets.length === 0) {
    const lines = content.split(/\r?\n/);
    const hint = findClosestLineSnippet(lines, oldText);
    const hintText = hint
      ? ` Nearest match near L${hint.line}:\n${hint.snippet}`
      : ' No close line match found; read the file first.';
    return {
      ok: false,
      error: `old_text not found in ${relPath}.${hintText}`,
    };
  }

  if (matchOffsets.length > 1 && replaceAll !== true) {
    const lineNumbers = matchOffsets.map(
      (offset) => content.slice(0, offset).split(/\r?\n/).length,
    );
    return {
      ok: false,
      error: `old_text matched ${matchOffsets.length} times in ${relPath} (lines: ${lineNumbers.join(', ')}). Include more surrounding context or pass replace_all: true.`,
    };
  }

  return {
    ok: true,
    updated: content.split(oldText).join(newText),
    replacements: matchOffsets.length,
  };
}

function handleEdit(realRoot, args, touchedFilesSet, onBeforeWrite) {
  const loaded = readEditableUtf8File(realRoot, args?.path);
  if (!loaded.ok) return { ok: false, error: loaded.error };

  const applied = applySingleEditInMemory(loaded.content, loaded.resolved.relPath, args ?? {});
  if (!applied.ok) return { ok: false, error: applied.error };

  onBeforeWrite?.(loaded.resolved.relPath);
  fs.writeFileSync(loaded.resolved.absPath, applied.updated, 'utf8');
  touchedFilesSet?.add(loaded.resolved.relPath);

  return {
    ok: true,
    path: loaded.resolved.relPath,
    replacements: applied.replacements,
  };
}

function handleMultiEdit(realRoot, args, touchedFilesSet, onBeforeWrite) {
  if (!Array.isArray(args?.edits) || args.edits.length === 0) {
    return { ok: false, error: 'Invalid arguments: edits must be a non-empty array' };
  }

  const loaded = readEditableUtf8File(realRoot, args?.path);
  if (!loaded.ok) return { ok: false, error: loaded.error };

  let working = loaded.content;
  let totalReplacements = 0;
  for (let i = 0; i < args.edits.length; i += 1) {
    const step = applySingleEditInMemory(working, loaded.resolved.relPath, args.edits[i] ?? {});
    if (!step.ok) {
      return {
        ok: false,
        failed_index: i,
        error: `Edit #${i} failed (no changes written): ${step.error}`,
      };
    }
    working = step.updated;
    totalReplacements += step.replacements;
  }

  onBeforeWrite?.(loaded.resolved.relPath);
  fs.writeFileSync(loaded.resolved.absPath, working, 'utf8');
  touchedFilesSet?.add(loaded.resolved.relPath);

  return {
    ok: true,
    path: loaded.resolved.relPath,
    applied: args.edits.length,
    total_replacements: totalReplacements,
  };
}

function handleSearch(realRoot, args) {
  const dirArg = typeof args?.dir === 'string' && args.dir.trim() !== '' ? args.dir : '.';
  const resolved = resolveSafePath(realRoot, dirArg);
  if (!resolved.ok) return { ok: false, error: resolved.error };

  const stat = fs.statSync(resolved.absPath);
  if (!stat.isDirectory()) {
    return { ok: false, error: `Search dir is not a directory: ${resolved.relPath}` };
  }

  const query = typeof args?.query === 'string' ? args.query : '';
  const hasQuery = query.length > 0;
  const isRegex = args?.is_regex === true;
  const caseSensitive = args?.case_sensitive === true;
  const globRe =
    typeof args?.glob === 'string' && args.glob.trim() !== ''
      ? globToRegExp(args.glob.trim())
      : null;

  const maxLimit = hasQuery ? 100 : 200;
  const defaultLimit = hasQuery ? 50 : 100;
  const maxResults = Number.isInteger(args?.max_results)
    ? Math.max(1, Math.min(maxLimit, args.max_results))
    : defaultLimit;

  let matcher = null;
  if (hasQuery) {
    if (isRegex) {
      try {
        matcher = new RegExp(query, caseSensitive ? '' : 'i');
      } catch (err) {
        return { ok: false, error: `Invalid regex query: ${err.message}` };
      }
    } else {
      const needle = caseSensitive ? query : query.toLowerCase();
      matcher = {
        test(line) {
          return (caseSensitive ? line : line.toLowerCase()).includes(needle);
        },
      };
    }
  }

  const results = [];
  let truncated = false;

  function walk(absDir) {
    if (truncated) return;
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (truncated) break;
      if (SKIP_DIRS.has(entry.name)) continue;

      const absChild = path.join(absDir, entry.name);
      const relFromRoot = path.relative(realRoot, absChild);
      if (isBlockedRelativePath(relFromRoot)) continue;

      let realChild;
      try {
        realChild = fs.realpathSync(absChild);
      } catch {
        continue;
      }
      if (realChild !== realRoot && !realChild.startsWith(realRoot + path.sep)) {
        continue;
      }
      const relReal = path.relative(realRoot, realChild);
      if (isBlockedRelativePath(relReal)) continue;

      let childStat;
      try {
        childStat = fs.statSync(realChild);
      } catch {
        continue;
      }

      if (childStat.isDirectory()) {
        if (entry.isSymbolicLink()) continue; // avoid symlink loops during directory walk
        walk(absChild);
        continue;
      }

      if (!childStat.isFile()) continue;

      const relFromSearchDir = path.relative(resolved.absPath, absChild).replace(/\\/g, '/');
      const posixRelFromRoot = relFromRoot.replace(/\\/g, '/');
      if (globRe && !globRe.test(relFromSearchDir) && !globRe.test(posixRelFromRoot)) {
        continue;
      }

      if (!hasQuery) {
        results.push(posixRelFromRoot);
        if (results.length >= maxResults) {
          truncated = true;
          break;
        }
        continue;
      }

      if (childStat.size > MAX_SEARCH_FILE_BYTES) continue;
      let buf;
      try {
        buf = fs.readFileSync(realChild);
      } catch {
        continue;
      }
      if (isBinaryBuffer(buf)) continue;

      const lines = buf.toString('utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        if (matcher.test(lines[i])) {
          results.push(`${posixRelFromRoot}:${i + 1}: ${lines[i].slice(0, 240)}`);
          if (results.length >= maxResults) {
            truncated = true;
            break;
          }
        }
      }
    }
  }

  walk(resolved.absPath);

  return {
    ok: true,
    mode: hasQuery ? 'grep' : 'files',
    count: results.length,
    truncated,
    results,
  };
}

const SYMBOL_DECL_RE =
  /^\s*(?:(?:export\s+|default\s+|public\s+|private(?:\[[^\]]+\])?\s+|protected(?:\[[^\]]+\])?\s+|internal\s+|final\s+|sealed\s+|abstract\s+|open\s+|implicit\s+|inline\s+|override\s+|lazy\s+|static\s+|async\s+|case\s+)*)(?:class|trait|object|enum|opaque\s+type|type|def|function|interface|struct|func|impl|fn)\b/;

function collectSymbolsFromFile(absPath, relPath, results, maxResults) {
  let stat;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.size > MAX_SEARCH_FILE_BYTES) return false;
  let buf;
  try {
    buf = fs.readFileSync(absPath);
  } catch {
    return false;
  }
  if (isBinaryBuffer(buf)) return false;

  const lines = buf.toString('utf8').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (SYMBOL_DECL_RE.test(lines[i])) {
      results.push(`${relPath}:${i + 1}: ${lines[i].trim().slice(0, 180)}`);
      if (results.length >= maxResults) return true;
    }
  }
  return false;
}

function handleSymbols(realRoot, args) {
  const pathArg = typeof args?.path === 'string' && args.path.trim() !== '' ? args.path : '.';
  const resolved = resolveSafePath(realRoot, pathArg);
  if (!resolved.ok) return { ok: false, error: resolved.error };

  const stat = fs.statSync(resolved.absPath);
  const maxResults = Number.isInteger(args?.max_results)
    ? Math.max(1, Math.min(200, args.max_results))
    : 80;
  const globRe =
    typeof args?.glob === 'string' && args.glob.trim() !== ''
      ? globToRegExp(args.glob.trim())
      : null;

  const results = [];
  let truncated = false;

  if (stat.isFile()) {
    truncated = collectSymbolsFromFile(resolved.absPath, resolved.relPath, results, maxResults);
  } else if (stat.isDirectory()) {
    function walk(absDir) {
      if (truncated) return;
      let entries;
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (truncated) break;
        if (SKIP_DIRS.has(entry.name)) continue;
        const absChild = path.join(absDir, entry.name);
        const relFromRoot = path.relative(realRoot, absChild);
        if (isBlockedRelativePath(relFromRoot)) continue;
        let realChild;
        try {
          realChild = fs.realpathSync(absChild);
        } catch {
          continue;
        }
        if (realChild !== realRoot && !realChild.startsWith(realRoot + path.sep)) continue;
        const relReal = path.relative(realRoot, realChild);
        if (isBlockedRelativePath(relReal)) continue;

        let childStat;
        try {
          childStat = fs.statSync(realChild);
        } catch {
          continue;
        }
        if (childStat.isDirectory()) {
          if (entry.isSymbolicLink()) continue;
          walk(absChild);
          continue;
        }
        if (!childStat.isFile()) continue;
        const posixRel = relFromRoot.replace(/\\/g, '/');
        if (globRe && !globRe.test(posixRel)) continue;
        if (collectSymbolsFromFile(realChild, posixRel, results, maxResults)) {
          truncated = true;
          break;
        }
      }
    }
    walk(resolved.absPath);
  } else {
    return { ok: false, error: `Unsupported path type: ${resolved.relPath}` };
  }

  return {
    ok: true,
    path: resolved.relPath,
    count: results.length,
    truncated,
    results,
  };
}

/**
 * Preloads safe context files into a compact prompt block for Turn 1.
 */
export function formatPreloadedContext(realRoot, contextFiles) {
  if (!Array.isArray(contextFiles) || contextFiles.length === 0) {
    return { text: '', loaded: [], skipped: [] };
  }

  const sections = [];
  const loaded = [];
  const skipped = [];
  const seen = new Set();

  for (const rawPath of contextFiles) {
    if (typeof rawPath !== 'string' || rawPath.trim() === '') continue;
    const key = rawPath.trim();
    if (seen.has(key)) continue;
    seen.add(key);

    const res = handleRead(realRoot, { path: key });
    if (!res.ok) {
      skipped.push({ path: key, error: res.error });
      continue;
    }
    loaded.push(res.path);
    sections.push(`#### ${res.path} (${res.total_lines} lines)\n\`\`\`\n${res.content}\n\`\`\``);
  }

  const text =
    sections.length > 0 ? `\n\n### Preloaded Context Files\n${sections.join('\n\n')}` : '';

  return { text, loaded, skipped };
}

/**
 * Executes one local workspace-jailed tool call.
 */
export function executeLocalTool(realRoot, name, args, touchedFilesSet, options = {}) {
  const { onBeforeWrite } = options;
  switch (name) {
    case 'read':
      return handleRead(realRoot, args);
    case 'write':
      return handleWrite(realRoot, args, touchedFilesSet, onBeforeWrite);
    case 'edit':
      return handleEdit(realRoot, args, touchedFilesSet, onBeforeWrite);
    case 'multi_edit':
      return handleMultiEdit(realRoot, args, touchedFilesSet, onBeforeWrite);
    case 'search':
      return handleSearch(realRoot, args);
    case 'symbols':
      return handleSymbols(realRoot, args);
    default:
      return { ok: false, error: `Unknown local tool: ${name}` };
  }
}
