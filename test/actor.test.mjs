import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createActorManager } from '../src/actor.mjs';
import { normalizeRoot, resolveSafePath } from '../src/sandbox.mjs';
import { executeLocalTool } from '../src/tools.mjs';
import { formatLedgerReport, summarizeLedger } from '../scripts/ledger-report.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_PATH = path.resolve(__dirname, '../src/mcp-server.mjs');
const TEST_ENV_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-test-env-'));
process.env.ACTOR_CONFIG_PATH = path.join(TEST_ENV_DIR, 'no-config.json');
process.env.ACTOR_LEDGER_PATH = path.join(TEST_ENV_DIR, 'ledger.jsonl');

after(() => {
  fs.rmSync(TEST_ENV_DIR, { recursive: true, force: true });
});

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startMockServer(handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = raw;
    }
    await handler(req, res, body);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe('sandbox & local tools', () => {
  let root;
  let outsideDir;

  before(() => {
    root = makeTempDir('oa-ws-');
    outsideDir = makeTempDir('oa-out-');

    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git', 'config'), '[core]\n', 'utf8');
    fs.writeFileSync(path.join(root, '.env'), 'SECRET=1\n', 'utf8');
    fs.writeFileSync(path.join(root, '.env.local'), 'SECRET=2\n', 'utf8');
    fs.writeFileSync(path.join(root, 'secret.pem'), 'KEY\n', 'utf8');

    fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'index.js'), 'matchme\n', 'utf8');

    fs.writeFileSync(path.join(outsideDir, 'outside.txt'), 'nope\n', 'utf8');
    fs.symlinkSync(path.join(outsideDir, 'outside.txt'), path.join(root, 'escape-link.txt'));

    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'src', 'app.js'),
      [
        'export function greet(name) {',
        '  const msg = "hello";',
        '  return `${msg} ${name}`;',
        '}',
        '',
        'export function duplicate() {',
        '  return 1;',
        '}',
        '',
        'export function duplicateAgain() {',
        '  return 1;',
        '}',
      ].join('\n'),
      'utf8',
    );
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it('1. path jail blocks ../, escaping symlinks, .git, .env*, and .pem', () => {
    const realRoot = normalizeRoot(root);

    assert.equal(resolveSafePath(realRoot, '../outside.txt').ok, false);
    assert.equal(resolveSafePath(realRoot, 'escape-link.txt').ok, false);
    assert.equal(resolveSafePath(realRoot, '.git/config').ok, false);
    assert.equal(resolveSafePath(realRoot, '.env').ok, false);
    assert.equal(resolveSafePath(realRoot, '.env.local').ok, false);
    assert.equal(resolveSafePath(realRoot, 'secret.pem').ok, false);

    const allowed = resolveSafePath(realRoot, 'src/app.js');
    assert.equal(allowed.ok, true);
    assert.equal(allowed.relPath, path.join('src', 'app.js'));
  });

  it('2. read, write, edit (exact/multi/miss), and search behave cleanly', () => {
    const realRoot = normalizeRoot(root);
    const touched = new Set();

    // read with line bounds
    const r = executeLocalTool(
      realRoot,
      'read',
      { path: 'src/app.js', start_line: 1, end_line: 3 },
      touched,
    );
    assert.equal(r.ok, true);
    assert.match(r.content, /^L1: export function greet/);
    assert.match(r.content, /L3: /);

    // write new file + overwrite guard
    const w1 = executeLocalTool(
      realRoot,
      'write',
      { path: 'src/new.txt', content: 'abc\n' },
      touched,
    );
    assert.equal(w1.ok, true);
    assert.ok(touched.has(path.join('src', 'new.txt')));

    const w2 = executeLocalTool(
      realRoot,
      'write',
      { path: 'src/new.txt', content: 'xyz\n' },
      touched,
    );
    assert.equal(w2.ok, false);
    assert.match(w2.error, /overwrite: true/);

    const w3 = executeLocalTool(
      realRoot,
      'write',
      { path: 'src/new.txt', content: 'xyz\n', overwrite: true },
      touched,
    );
    assert.equal(w3.ok, true);

    // edit multiple match reports line numbers
    const eMulti = executeLocalTool(
      realRoot,
      'edit',
      { path: 'src/app.js', old_text: '  return 1;', new_text: '  return 2;' },
      touched,
    );
    assert.equal(eMulti.ok, false);
    assert.match(eMulti.error, /matched 2 times/);
    assert.match(eMulti.error, /lines: 7, 11/);

    // edit miss returns nearest snippet
    const eMiss = executeLocalTool(
      realRoot,
      'edit',
      { path: 'src/app.js', old_text: '    const msg = "HELLO";', new_text: 'const msg = "hi";' },
      touched,
    );
    assert.equal(eMiss.ok, false);
    assert.match(eMiss.error, /Nearest match near L2:/);
    assert.match(eMiss.error, /L2:   const msg = "hello";/);

    // edit exact match succeeds
    const eOk = executeLocalTool(
      realRoot,
      'edit',
      { path: 'src/app.js', old_text: '  const msg = "hello";', new_text: '  const msg = "hi";' },
      touched,
    );
    assert.equal(eOk.ok, true);
    assert.equal(eOk.replacements, 1);

    // search: list files skips .git, node_modules, .env
    const sFiles = executeLocalTool(realRoot, 'search', {}, touched);
    assert.equal(sFiles.ok, true);
    assert.equal(sFiles.mode, 'files');
    assert.ok(sFiles.results.includes('src/app.js'));
    assert.ok(
      !sFiles.results.some(
        (p) => p.includes('.git') || p.includes('node_modules') || p.includes('.env'),
      ),
    );

    // search: literal grep
    const sGrep = executeLocalTool(
      realRoot,
      'search',
      { query: 'const msg = "hi"', glob: 'src/*.js' },
      touched,
    );
    assert.equal(sGrep.ok, true);
    assert.equal(sGrep.count, 1);
    assert.match(sGrep.results[0], /^src\/app\.js:2:/);

    // search: regex grep
    const sRegex = executeLocalTool(
      realRoot,
      'search',
      { query: 'duplicate(Again)?\\(\\)', is_regex: true },
      touched,
    );
    assert.equal(sRegex.ok, true);
    assert.equal(sRegex.count, 2);
  });
});

describe('actor manager & watchdogs', () => {
  it('3. multi-round ask_orchestrator + sibling tool_call_id safety + actor_reply lands edit', async () => {
    const ws = makeTempDir('oa-t3-');
    const stateDir = makeTempDir('oa-s3-');
    fs.writeFileSync(path.join(ws, 'price.js'), 'export const formatPrice = (n) => n;\n', 'utf8');

    const seenRequests = [];
    let turn = 0;
    const mock = await startMockServer((_req, res, body) => {
      seenRequests.push(body);
      turn += 1;

      if (turn === 1) {
        // Return ask_orchestrator PLUS a sibling tool call after it to test orphan protection
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: body.model,
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'tc_ask_1',
                      type: 'function',
                      function: {
                        name: 'ask_orchestrator',
                        arguments: JSON.stringify({
                          question: 'Round to 2 decimals or whole dollars?',
                          options: ['2 decimals', 'whole dollars'],
                        }),
                      },
                    },
                    {
                      id: 'tc_sibling_2',
                      type: 'function',
                      function: {
                        name: 'read',
                        arguments: JSON.stringify({ path: 'price.js' }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      if (turn === 2) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: body.model,
            usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'tc_edit_1',
                      type: 'function',
                      function: {
                        name: 'edit',
                        arguments: JSON.stringify({
                          path: 'price.js',
                          old_text: 'export const formatPrice = (n) => n;',
                          new_text: 'export const formatPrice = (n) => Number(n).toFixed(2);',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: body.model,
          usage: { prompt_tokens: 25, completion_tokens: 6, total_tokens: 31 },
          choices: [
            {
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: 'Updated price.js to round to 2 decimal places.',
              },
            },
          ],
        }),
      );
    });

    try {
      const manager = createActorManager({ baseUrl: mock.baseUrl, apiKey: 'test-key', stateDir });
      const started = manager.start({ prompt: 'Update formatPrice', cwd: ws });
      const snap1 = await manager.wait({ session_id: started.session_id, timeout_seconds: 5 });

      assert.equal(snap1.status, 'needs_input');
      assert.equal(snap1.pending_question.question, 'Round to 2 decimals or whole dollars?');

      manager.reply({ session_id: started.session_id, message: 'Round to 2 decimals.' });
      const snap2 = await manager.wait({ session_id: started.session_id, timeout_seconds: 5 });

      assert.equal(snap2.status, 'done');
      assert.deepEqual(snap2.touched_files, ['price.js']);
      assert.equal(snap2.usage.total_tokens, 74);

      const content = fs.readFileSync(path.join(ws, 'price.js'), 'utf8');
      assert.match(content, /toFixed\(2\)/);

      // Verify request 2 has tool responses for BOTH tc_ask_1 and tc_sibling_2 (no orphaned tool_call_id)
      const req2ToolIds = seenRequests[1].messages
        .filter((m) => m.role === 'tool')
        .map((m) => m.tool_call_id)
        .sort();
      assert.deepEqual(req2ToolIds, ['tc_ask_1', 'tc_sibling_2']);
    } finally {
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('4. follow-up actor_reply after done preserves warm context and applies second edit', async () => {
    const ws = makeTempDir('oa-t4-');
    const stateDir = makeTempDir('oa-s4-');
    fs.writeFileSync(path.join(ws, 'calc.js'), 'export const add = (a, b) => a + b;\n', 'utf8');

    let turn = 0;
    let sawFollowUpHistory = false;
    const mock = await startMockServer((_req, res, body) => {
      turn += 1;
      if (turn === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 't1',
                      type: 'function',
                      function: {
                        name: 'edit',
                        arguments: JSON.stringify({
                          path: 'calc.js',
                          old_text: 'export const add = (a, b) => a + b;',
                          new_text: 'export const add = (a, b) => Number(a) + Number(b);',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      if (turn === 2) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Added Number coercion.' } }],
          }),
        );
        return;
      }

      if (turn === 3) {
        sawFollowUpHistory =
          body.messages.some(
            (m) => m.role === 'assistant' && m.content === 'Added Number coercion.',
          ) && body.messages.some((m) => m.role === 'user' && m.content === 'Also export sub');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 't2',
                      type: 'function',
                      function: {
                        name: 'edit',
                        arguments: JSON.stringify({
                          path: 'calc.js',
                          old_text: 'export const add = (a, b) => Number(a) + Number(b);',
                          new_text:
                            'export const add = (a, b) => Number(a) + Number(b);\nexport const sub = (a, b) => Number(a) - Number(b);',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Added sub export.' } }],
        }),
      );
    });

    try {
      const manager = createActorManager({ baseUrl: mock.baseUrl, apiKey: 'k', stateDir });
      const { session_id } = manager.start({ prompt: 'Coerce numbers in add', cwd: ws });
      const snap1 = await manager.wait({ session_id, timeout_seconds: 5 });
      assert.equal(snap1.status, 'done');

      manager.reply({ session_id, message: 'Also export sub' });
      const snap2 = await manager.wait({ session_id, timeout_seconds: 5 });
      assert.equal(snap2.status, 'done');
      assert.equal(sawFollowUpHistory, true);
      assert.match(fs.readFileSync(path.join(ws, 'calc.js'), 'utf8'), /export const sub/);
    } finally {
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('5. API stall detection triggers stalled_api on hung server', async () => {
    const ws = makeTempDir('oa-t5-');
    const stateDir = makeTempDir('oa-s5-');

    const openSockets = [];
    const mock = await startMockServer((req, _res) => {
      openSockets.push(req.socket);
      // Intentionally never respond
    });

    try {
      const manager = createActorManager({
        baseUrl: mock.baseUrl,
        apiKey: 'k',
        stateDir,
        requestTimeoutMs: 120,
      });
      const { session_id } = manager.start({ prompt: 'Hang test', cwd: ws });
      const snap = await manager.wait({ session_id, timeout_seconds: 5 });
      assert.equal(snap.status, 'stalled_api');
      assert.match(snap.error_detail, /timed out/i);
    } finally {
      for (const s of openSockets) s.destroy();
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('6. livelock detection stops 3 identical repeated tool calls as stuck_loop', async () => {
    const ws = makeTempDir('oa-t6-');
    const stateDir = makeTempDir('oa-s6-');
    fs.writeFileSync(path.join(ws, 'a.txt'), 'hello\n', 'utf8');

    const mock = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: `tc_${Math.random().toString(36).slice(2, 8)}`,
                    type: 'function',
                    function: {
                      name: 'read',
                      arguments: JSON.stringify({ path: 'a.txt' }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      );
    });

    try {
      const manager = createActorManager({ baseUrl: mock.baseUrl, apiKey: 'k', stateDir });
      const { session_id } = manager.start({ prompt: 'Loop test', cwd: ws });
      const snap = await manager.wait({ session_id, timeout_seconds: 5 });
      assert.equal(snap.status, 'stuck_loop');
      assert.match(snap.error_detail, /Repeated identical tool call 3 times/);
      assert.equal(snap.step_count, 3);
    } finally {
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('7. 429 retry + fallbackModel switches cleanly when primary stays rate-limited', async () => {
    const ws = makeTempDir('oa-t7-');
    const stateDir = makeTempDir('oa-s7-');

    const modelsCalled = [];
    const mock = await startMockServer((_req, res, body) => {
      modelsCalled.push(body.model);
      if (body.model === 'primary:free') {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
        res.end(JSON.stringify({ error: { message: 'rate limited' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: body.model,
          choices: [{ message: { role: 'assistant', content: 'Handled by fallback.' } }],
        }),
      );
    });

    try {
      const manager = createActorManager({
        baseUrl: mock.baseUrl,
        apiKey: 'k',
        stateDir,
        defaultModel: 'primary:free',
        fallbackModel: 'fallback:paid',
        maxRetries: 2,
        backoffBaseMs: 5,
      });
      const { session_id } = manager.start({ prompt: 'Fallback test', cwd: ws });
      const snap = await manager.wait({ session_id, timeout_seconds: 5 });
      assert.equal(snap.status, 'done');
      assert.equal(snap.used_model, 'fallback:paid');
      assert.deepEqual(modelsCalled, [
        'primary:free',
        'primary:free',
        'primary:free',
        'fallback:paid',
      ]);
    } finally {
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('8. actor_cancel aborts an in-flight stalled request promptly', async () => {
    const ws = makeTempDir('oa-t8-');
    const stateDir = makeTempDir('oa-s8-');

    const openSockets = [];
    let requestArrived;
    const arrivedPromise = new Promise((r) => {
      requestArrived = r;
    });

    const mock = await startMockServer((req, _res) => {
      openSockets.push(req.socket);
      requestArrived();
    });

    try {
      const manager = createActorManager({
        baseUrl: mock.baseUrl,
        apiKey: 'k',
        stateDir,
        requestTimeoutMs: 30000,
      });
      const { session_id } = manager.start({ prompt: 'Cancel test', cwd: ws });
      await arrivedPromise;

      const t0 = Date.now();
      const cancelled = manager.cancel({ session_id });
      const waited = await manager.wait({ session_id, timeout_seconds: 5 });
      const elapsed = Date.now() - t0;

      assert.equal(cancelled.status, 'cancelled');
      assert.equal(waited.status, 'cancelled');
      assert.ok(elapsed < 1000, `Expected fast cancel, took ${elapsed}ms`);
    } finally {
      for (const s of openSockets) s.destroy();
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('10. SSE streaming assembles fragmented tool_calls deltas, keep-alives, and final usage into a real edit', async () => {
    const ws = makeTempDir('oa-t10-');
    const stateDir = makeTempDir('oa-s10-');
    fs.writeFileSync(path.join(ws, 'greeting.txt'), 'hello world\n', 'utf8');

    const editArgs = JSON.stringify({
      path: 'greeting.txt',
      old_text: 'hello world',
      new_text: 'hello streaming',
    });
    // Split the JSON arguments into three fragments so the client must concatenate them.
    const argsA = editArgs.slice(0, 14);
    const argsB = editArgs.slice(14, 42);
    const argsC = editArgs.slice(42);

    const sseChunk = (payload) => `data: ${JSON.stringify(payload)}\n`;
    const sseLines = [
      ': keep-alive\n',
      '\n',
      sseChunk({
        model: 'test-model',
        choices: [{ delta: { role: 'assistant', content: '' }, finish_reason: null }],
      }),
      '\n',
      sseChunk({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_edit_1',
                  type: 'function',
                  function: { name: 'edit', arguments: argsA },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      }),
      '\n',
      ': keep-alive\n',
      '\n',
      sseChunk({
        choices: [
          {
            delta: { tool_calls: [{ index: 0, function: { arguments: argsB } }] },
            finish_reason: null,
          },
        ],
      }),
      '\n',
      sseChunk({
        choices: [
          {
            delta: { tool_calls: [{ index: 0, function: { arguments: argsC } }] },
            finish_reason: 'tool_calls',
          },
        ],
      }),
      '\n',
      sseChunk({
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
        choices: [],
      }),
      '\n',
      'data: [DONE]\n',
      '\n',
    ];

    let turn = 0;
    const mock = await startMockServer(async (_req, res, body) => {
      turn += 1;
      if (turn === 1) {
        assert.equal(body.stream, true);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        for (const line of sseLines) {
          res.write(line);
          await new Promise((r) => setTimeout(r, 5));
        }
        res.end();
        return;
      }
      // Turn 2: final plain-text answer (also streamed).
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(
        'data: {"choices":[{"delta":{"content":"Applied streaming edit."},"finish_reason":"stop"}]}\n\n',
      );
      res.write(
        'data: {"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5},"choices":[]}\n\n',
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });

    try {
      const manager = createActorManager({ baseUrl: mock.baseUrl, apiKey: 'k', stateDir });
      const { session_id } = manager.start({ prompt: 'Stream an edit', cwd: ws });
      const snap = await manager.wait({ session_id, timeout_seconds: 10 });

      assert.equal(snap.status, 'done');
      assert.equal(snap.current_phase, 'idle');
      assert.equal(snap.final_summary, 'Applied streaming edit.');
      assert.equal(snap.usage.total_tokens, 23);
      assert.deepEqual(snap.touched_files, ['greeting.txt']);
      assert.equal(fs.readFileSync(path.join(ws, 'greeting.txt'), 'utf8'), 'hello streaming\n');
    } finally {
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('11. SSE chunks spaced 60ms apart (total ~300ms) succeed under idleTimeoutMs: 120', async () => {
    const ws = makeTempDir('oa-t11-');
    const stateDir = makeTempDir('oa-s11-');

    const chunkLines = [
      'data: {"choices":[{"delta":{"content":"Hel"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{"content":"lo "},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{"content":"stream"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{"content":"ing"},"finish_reason":"stop"}]}\n\n',
      'data: {"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2},"choices":[]}\n\n',
    ];

    const mock = await startMockServer(async (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      for (const line of chunkLines) {
        await new Promise((r) => setTimeout(r, 60));
        res.write(line);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });

    try {
      const manager = createActorManager({
        baseUrl: mock.baseUrl,
        apiKey: 'k',
        stateDir,
        idleTimeoutMs: 120,
      });
      const { session_id } = manager.start({ prompt: 'Slow stream test', cwd: ws });
      const snap = await manager.wait({ session_id, timeout_seconds: 10 });

      // Total stream time (~300ms) exceeds the 120ms idle window, but each gap is 60ms so
      // the per-chunk idle watchdog must not fire.
      assert.equal(snap.status, 'done');
      assert.equal(snap.final_summary, 'Hello streaming');
      assert.equal(snap.usage.total_tokens, 2);
    } finally {
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('12. SSE mid-stream stall aborts cleanly as stalled_api under idleTimeoutMs: 120', async () => {
    const ws = makeTempDir('oa-t12-');
    const stateDir = makeTempDir('oa-s12-');

    const openSockets = [];
    const mock = await startMockServer((req, res) => {
      openSockets.push(req.socket);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write('data: {"choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\n');
      // Intentionally hang: never end the response.
    });

    try {
      const manager = createActorManager({
        baseUrl: mock.baseUrl,
        apiKey: 'k',
        stateDir,
        idleTimeoutMs: 120,
      });
      const { session_id } = manager.start({ prompt: 'Stall test', cwd: ws });
      const snap = await manager.wait({ session_id, timeout_seconds: 10 });

      assert.equal(snap.status, 'stalled_api');
      assert.equal(snap.current_phase, 'idle');
      assert.match(snap.error_detail, /timed out/i);
    } finally {
      for (const s of openSockets) s.destroy();
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('13. multi_edit applies atomically, leaves disk untouched on partial failure, and context_files preloads safe files while blocking .env', async () => {
    const ws = makeTempDir('oa-t13-');
    const stateDir = makeTempDir('oa-s13-');
    fs.writeFileSync(path.join(ws, '.env'), 'SECRET=topsecret\n', 'utf8');
    fs.writeFileSync(
      path.join(ws, 'mod.js'),
      ['export const a = 1;', 'export const b = 2;', 'export const c = 3;'].join('\n'),
      'utf8',
    );

    const realRoot = normalizeRoot(ws);
    const touched = new Set();

    // Partial failure: first edit matches, second edit misses -> disk untouched.
    const failRes = executeLocalTool(
      realRoot,
      'multi_edit',
      {
        path: 'mod.js',
        edits: [
          { old_text: 'export const a = 1;', new_text: 'export const a = 10;' },
          { old_text: 'export const MISSING = 99;', new_text: 'export const d = 4;' },
        ],
      },
      touched,
    );
    assert.equal(failRes.ok, false);
    assert.equal(failRes.failed_index, 1);
    assert.match(fs.readFileSync(path.join(ws, 'mod.js'), 'utf8'), /export const a = 1;/);
    assert.equal(touched.size, 0);

    // Full success via actor with context_files preloading
    let seenUserPrompt = '';
    let turn = 0;
    const mock = await startMockServer((_req, res, body) => {
      turn += 1;
      if (turn === 1) {
        seenUserPrompt = body.messages.find((m) => m.role === 'user')?.content || '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'me_1',
                      type: 'function',
                      function: {
                        name: 'multi_edit',
                        arguments: JSON.stringify({
                          path: 'mod.js',
                          edits: [
                            { old_text: 'export const a = 1;', new_text: 'export const a = 10;' },
                            { old_text: 'export const c = 3;', new_text: 'export const c = 30;' },
                          ],
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Updated a and c.' } }],
        }),
      );
    });

    try {
      const manager = createActorManager({ baseUrl: mock.baseUrl, apiKey: 'k', stateDir });
      const started = manager.start({
        prompt: 'Update mod.js',
        cwd: ws,
        context_files: ['mod.js', '.env'],
      });
      assert.deepEqual(started.preloaded_files, ['mod.js']);
      assert.equal(started.skipped_context_files.length, 1);
      assert.equal(started.skipped_context_files[0].path, '.env');

      const snap = await manager.wait({ session_id: started.session_id, timeout_seconds: 5 });
      assert.equal(snap.status, 'done');
      assert.deepEqual(snap.preloaded_files, ['mod.js']);
      assert.match(seenUserPrompt, /Preloaded Context Files/);
      assert.match(seenUserPrompt, /L1: export const a = 1;/);
      assert.doesNotMatch(seenUserPrompt, /topsecret/);

      const updated = fs.readFileSync(path.join(ws, 'mod.js'), 'utf8');
      assert.match(updated, /export const a = 10;/);
      assert.match(updated, /export const c = 30;/);
    } finally {
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('14. stale-read pruning collapses superseded read tool payloads and increments pruned_reads_count', async () => {
    const ws = makeTempDir('oa-t14-');
    const stateDir = makeTempDir('oa-s14-');
    fs.writeFileSync(path.join(ws, 'data.txt'), 'line1\nline2\n', 'utf8');

    const capturedTurnMessages = [];
    let turn = 0;
    const mock = await startMockServer((_req, res, body) => {
      capturedTurnMessages.push(body.messages);
      turn += 1;

      if (turn === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'r1',
                      type: 'function',
                      function: { name: 'read', arguments: JSON.stringify({ path: 'data.txt' }) },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      if (turn === 2) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'e1',
                      type: 'function',
                      function: {
                        name: 'edit',
                        arguments: JSON.stringify({
                          path: 'data.txt',
                          old_text: 'line1',
                          new_text: 'LINE_ONE',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      if (turn === 3) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'r2',
                      type: 'function',
                      function: { name: 'read', arguments: JSON.stringify({ path: 'data.txt' }) },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Done after re-read.' } }],
        }),
      );
    });

    try {
      // With pruneThresholdChars: 0, superseded read r1 is pruned immediately.
      const manager = createActorManager({
        baseUrl: mock.baseUrl,
        apiKey: 'k',
        stateDir,
        pruneThresholdChars: 0,
      });
      const { session_id } = manager.start({ prompt: 'Read, edit, re-read', cwd: ws });
      const snap = await manager.wait({ session_id, timeout_seconds: 5 });

      assert.equal(snap.status, 'done');
      assert.equal(snap.pruned_reads_count, 1);

      // By turn 4, tool message r1 must have been collapsed to the pruned stub while r2 stays intact.
      const turn4Tools = capturedTurnMessages[3].filter((m) => m.role === 'tool');
      const r1Payload = JSON.parse(turn4Tools.find((m) => m.tool_call_id === 'r1').content);
      const r2Payload = JSON.parse(turn4Tools.find((m) => m.tool_call_id === 'r2').content);

      assert.equal(r1Payload.pruned, true);
      assert.equal(r1Payload.content, undefined);
      assert.match(r2Payload.content, /LINE_ONE/);

      // With default 80k threshold on a small run, prefix stays immutable (0 pruned) to preserve KV cache.
      turn = 0;
      capturedTurnMessages.length = 0;
      fs.writeFileSync(path.join(ws, 'data.txt'), 'line1\nline2\n', 'utf8');
      const cachedManager = createActorManager({ baseUrl: mock.baseUrl, apiKey: 'k', stateDir });
      const { session_id: sid2 } = cachedManager.start({ prompt: 'Read, edit, re-read', cwd: ws });
      const snap2 = await cachedManager.wait({ session_id: sid2, timeout_seconds: 5 });
      assert.equal(snap2.status, 'done');
      assert.equal(snap2.pruned_reads_count, 0);
      const cachedTurn4Tools = capturedTurnMessages[3].filter((m) => m.role === 'tool');
      const r1Unpruned = JSON.parse(cachedTurn4Tools.find((m) => m.tool_call_id === 'r1').content);
      assert.equal(r1Unpruned.pruned, undefined);
      assert.match(r1Unpruned.content, /line1/);
    } finally {
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('15. diff_preview includes unified diff hunks and actor_revert restores original files and deletes new ones', async () => {
    const ws = makeTempDir('oa-t15-');
    const stateDir = makeTempDir('oa-s15-');
    fs.writeFileSync(path.join(ws, 'existing.js'), 'const x = 1;\nconst y = 2;\n', 'utf8');

    let turn = 0;
    const mock = await startMockServer((_req, res) => {
      turn += 1;
      if (turn === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'd_edit',
                      type: 'function',
                      function: {
                        name: 'edit',
                        arguments: JSON.stringify({
                          path: 'existing.js',
                          old_text: 'const x = 1;',
                          new_text: 'const x = 42;',
                        }),
                      },
                    },
                    {
                      id: 'd_write',
                      type: 'function',
                      function: {
                        name: 'write',
                        arguments: JSON.stringify({
                          path: 'created.js',
                          content: 'export const created = true;\n',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Edited and created files.' } }],
        }),
      );
    });

    try {
      const manager = createActorManager({ baseUrl: mock.baseUrl, apiKey: 'k', stateDir });
      const { session_id } = manager.start({ prompt: 'Edit existing and create new', cwd: ws });
      const snap = await manager.wait({ session_id, timeout_seconds: 5 });

      assert.equal(snap.status, 'done');
      assert.match(snap.diff_preview, /--- a\/existing\.js/);
      assert.match(snap.diff_preview, /\+\+\+ b\/existing\.js/);
      assert.match(snap.diff_preview, /@@/);
      assert.match(snap.diff_preview, /-const x = 1;/);
      assert.match(snap.diff_preview, /\+const x = 42;/);
      assert.match(snap.diff_preview, /--- \/dev\/null/);
      assert.match(snap.diff_preview, /\+\+\+ b\/created\.js/);

      const rev = manager.revert({ session_id });
      assert.equal(rev.ok, true);
      assert.deepEqual(rev.restored, ['existing.js']);
      assert.deepEqual(rev.deleted, ['created.js']);
      assert.equal(
        fs.readFileSync(path.join(ws, 'existing.js'), 'utf8'),
        'const x = 1;\nconst y = 2;\n',
      );
      assert.equal(fs.existsSync(path.join(ws, 'created.js')), false);
    } finally {
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('16. opt-in bwrap run_verify executes in sandbox, strips MAGPIE_API_KEY, and blocks writes outside cwd', async () => {
    const ws = makeTempDir('oa-t16-ws-');
    const outsideDir = makeTempDir('oa-t16-out-');
    const stateDir = makeTempDir('oa-s16-');
    fs.writeFileSync(
      path.join(ws, 'check.mjs'),
      'console.log("KEY=" + (process.env.MAGPIE_API_KEY || "UNSET"));\n',
      'utf8',
    );

    const observedVerifyResults = [];
    let turn = 0;
    const mock = await startMockServer((_req, res, body) => {
      turn += 1;
      if (turn === 1) {
        assert.ok(body.tools.some((t) => t.function?.name === 'run_verify'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'v1',
                      type: 'function',
                      function: { name: 'run_verify', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      const verifyToolMsg = body.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'v1');
      if (verifyToolMsg) {
        observedVerifyResults.push(JSON.parse(verifyToolMsg.content));
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Verified inside bwrap.' } }],
        }),
      );
    });

    try {
      const manager = createActorManager({
        baseUrl: mock.baseUrl,
        apiKey: 'super-secret-magpie-key',
        stateDir,
      });

      const outsideTarget = path.join(outsideDir, 'escaped.txt');
      const cmd = `node check.mjs && (touch "${outsideTarget}" 2>/dev/null && echo "OUTSIDE_WRITE_OK" || echo "OUTSIDE_WRITE_BLOCKED")`;
      const { session_id } = manager.start({
        prompt: 'Run verification',
        cwd: ws,
        verify_cmd: cmd,
      });

      const snap = await manager.wait({ session_id, timeout_seconds: 10 });
      assert.equal(snap.status, 'done');
      assert.equal(observedVerifyResults.length, 1);
      assert.equal(observedVerifyResults[0].ok, true);
      assert.equal(observedVerifyResults[0].exit_code, 0);
      assert.match(observedVerifyResults[0].output, /KEY=UNSET/);
      assert.doesNotMatch(observedVerifyResults[0].output, /super-secret-magpie-key/);
      assert.match(observedVerifyResults[0].output, /OUTSIDE_WRITE_BLOCKED/);
      assert.equal(fs.existsSync(outsideTarget), false);
    } finally {
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('17. hot-reload config.json, model profiles, and JSONL telemetry ledger work without restart', async () => {
    const ws = makeTempDir('oa-t17-ws-');
    const stateDir = makeTempDir('oa-s17-');
    const cfgDir = makeTempDir('oa-cfg17-');
    const configPath = path.join(cfgDir, 'config.json');
    const ledgerPath = path.join(cfgDir, 'ledger.jsonl');

    fs.writeFileSync(
      configPath,
      JSON.stringify({
        defaultProfile: 'alpha',
        profiles: {
          alpha: {
            model: 'model-alpha',
            pricing: { inputPerM: 1.0, outputPerM: 2.0 },
          },
          beta: {
            model: 'model-beta',
            pricing: { inputPerM: 0.5, outputPerM: 1.5 },
          },
        },
      }),
      'utf8',
    );

    const seenModels = [];
    const mock = await startMockServer((_req, res, body) => {
      seenModels.push(body.model);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: body.model,
          usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
          choices: [{ message: { role: 'assistant', content: `Done with ${body.model}` } }],
        }),
      );
    });

    try {
      const manager = createActorManager({
        baseUrl: mock.baseUrl,
        apiKey: 'k',
        stateDir,
        configPath,
        ledgerPath,
      });

      // Run 1 uses defaultProfile "alpha"
      const s1 = manager.start({ prompt: 'Run 1', cwd: ws });
      assert.equal(s1.profile, 'alpha');
      assert.equal(s1.model, 'model-alpha');
      const snap1 = await manager.wait({ session_id: s1.session_id, timeout_seconds: 5 });
      assert.equal(snap1.status, 'done');
      assert.equal(snap1.est_usd, 0.002);

      // Edit config.json on disk WITHOUT recreating manager -> hot-reload!
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          defaultProfile: 'beta',
          profiles: {
            alpha: { model: 'model-alpha', pricing: { inputPerM: 1.0, outputPerM: 2.0 } },
            beta: { model: 'model-beta-v2', pricing: { inputPerM: 2.0, outputPerM: 4.0 } },
          },
        }),
        'utf8',
      );

      const s2 = manager.start({ prompt: 'Run 2', cwd: ws });
      assert.equal(s2.profile, 'beta');
      assert.equal(s2.model, 'model-beta-v2');
      const snap2 = await manager.wait({ session_id: s2.session_id, timeout_seconds: 5 });
      assert.equal(snap2.status, 'done');
      assert.equal(snap2.est_usd, 0.004);

      assert.deepEqual(seenModels, ['model-alpha', 'model-beta-v2']);

      const ledgerLines = fs
        .readFileSync(ledgerPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(ledgerLines.length, 2);
      assert.equal(ledgerLines[0].profile, 'alpha');
      assert.equal(ledgerLines[0].outcome, 'done');
      assert.equal(ledgerLines[0].est_usd, 0.002);
      assert.equal(ledgerLines[1].profile, 'beta');
      assert.equal(ledgerLines[1].used_model, 'model-beta-v2');
      assert.equal(ledgerLines[1].est_usd, 0.004);
    } finally {
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(cfgDir, { recursive: true, force: true });
    }
  });

  it('19. actor_cancel aborts a mid-stream hung SSE connection promptly via reader.cancel()', async () => {
    const ws = makeTempDir('oa-t19-');
    const stateDir = makeTempDir('oa-s19-');

    const openSockets = [];
    let chunkSent;
    const chunkPromise = new Promise((r) => {
      chunkSent = r;
    });

    const mock = await startMockServer((req, res) => {
      openSockets.push(req.socket);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write('data: {"choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\n');
      chunkSent();
      // Hang mid-stream without ending response
    });

    try {
      const manager = createActorManager({
        baseUrl: mock.baseUrl,
        apiKey: 'k',
        stateDir,
        idleTimeoutMs: 30000,
      });
      const { session_id } = manager.start({ prompt: 'Cancel SSE mid-stream', cwd: ws });
      await chunkPromise;
      await new Promise((r) => setTimeout(r, 30));

      const t0 = Date.now();
      const cancelled = manager.cancel({ session_id });
      const waited = await manager.wait({ session_id, timeout_seconds: 5 });
      const elapsed = Date.now() - t0;

      assert.equal(cancelled.status, 'cancelled');
      assert.equal(waited.status, 'cancelled');
      assert.ok(elapsed < 1000, `Expected fast mid-stream SSE cancel, took ${elapsed}ms`);
    } finally {
      for (const s of openSockets) s.destroy();
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('20. handles mid-stream SSE chunk.error fallback, truncated empty SSE error, x-session-id, and cachedInputPerM telemetry', async () => {
    const ws = makeTempDir('oa-t20-');
    const stateDir = makeTempDir('oa-s20-');
    const cfgDir = makeTempDir('oa-cfg20-');
    const ledgerPath = path.join(cfgDir, 'ledger.jsonl');

    // Part A: SSE chunk.error 429 triggers fallback; fallback returns cached_tokens usage + x-session-id verified
    const seenSessionHeaders = [];
    const mockA = await startMockServer((req, res, body) => {
      seenSessionHeaders.push(req.headers['x-session-id']);
      if (body.model === 'primary:free') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write('data: {"error":{"code":429,"message":"upstream busy"}}\n\n');
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(
        'data: {"choices":[{"delta":{"content":"Fallback OK"},"finish_reason":"stop"}]}\n\n',
      );
      res.write(
        'data: {"usage":{"prompt_tokens":1000,"completion_tokens":100,"total_tokens":1100,"prompt_tokens_details":{"cached_tokens":800,"cache_write_tokens":50}},"choices":[]}\n\n',
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });

    // Part B: Empty truncated SSE stream (only keep-alive, no [DONE], no deltas) -> INVALID_RESPONSE error
    const mockB = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(': keep-alive\n\n');
      res.end();
    });

    try {
      const managerA = createActorManager({
        baseUrl: mockA.baseUrl,
        apiKey: 'k',
        stateDir,
        ledgerPath,
        defaultModel: 'primary:free',
        fallbackModel: 'fallback:paid',
        maxRetries: 0,
        pricing: { inputPerM: 1.0, cachedInputPerM: 0.1, outputPerM: 2.0 },
      });

      const sA = managerA.start({ prompt: 'Test SSE error fallback + caching', cwd: ws });
      const snapA = await managerA.wait({ session_id: sA.session_id, timeout_seconds: 5 });

      assert.equal(snapA.status, 'done');
      assert.equal(snapA.final_summary, 'Fallback OK');
      assert.equal(snapA.used_model, 'fallback:paid');
      assert.equal(snapA.usage.cached_tokens, 800);
      assert.equal(snapA.usage.cache_write_tokens, 50);
      assert.equal(snapA.cache_hit_rate, 0.8);
      // 200 uncached @ $1/M ($0.0002) + 800 cached @ $0.1/M ($0.00008) + 100 out @ $2/M ($0.0002) = $0.00048
      assert.equal(snapA.est_usd, 0.00048);
      assert.deepEqual(seenSessionHeaders, [sA.session_id, sA.session_id]);

      const ledgerEntries = fs
        .readFileSync(ledgerPath, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      assert.equal(ledgerEntries[0].cache_hit_rate, 0.8);
      assert.equal(ledgerEntries[0].est_usd, 0.00048);

      const managerB = createActorManager({
        baseUrl: mockB.baseUrl,
        apiKey: 'k',
        stateDir,
        ledgerPath,
      });
      const sB = managerB.start({ prompt: 'Test truncated empty SSE', cwd: ws });
      const snapB = await managerB.wait({ session_id: sB.session_id, timeout_seconds: 5 });
      assert.equal(snapB.status, 'error');
      assert.match(snapB.error_detail, /ended without output or \[DONE\]/);
    } finally {
      await mockA.close();
      await mockB.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(cfgDir, { recursive: true, force: true });
    }
  });

  it('21. summarizeLedger aggregates multi-model metrics, cache_hit_rate, est_usd, and skips malformed lines', () => {
    const entries = [
      {
        used_model: 'model-a',
        outcome: 'done',
        total_steps: 4,
        edit_misses: 1,
        usage: { prompt_tokens: 1000, completion_tokens: 200, cached_tokens: 500 },
        est_usd: 0.0015,
      },
      {
        used_model: 'model-a',
        outcome: 'needs_input',
        total_steps: 2,
        edit_misses: 2,
        usage: { prompt_tokens: 1000, completion_tokens: 100, cached_tokens: 250 },
        est_usd: 0.0025,
      },
      {
        used_model: 'model-a',
        outcome: 'error',
        total_steps: 1,
        edit_misses: 0,
        usage: { prompt_tokens: 500, completion_tokens: 50, cached_tokens: 0 },
        est_usd: 0.0005,
      },
      {
        used_model: 'model-b',
        outcome: 'stuck_loop',
        total_steps: 6,
        edit_misses: 3,
        usage: { prompt_tokens: 2000, completion_tokens: 400, cached_tokens: 1000 },
        est_usd: null,
      },
      { used_model: 'model-b', outcome: 'stalled_api', total_steps: 3 },
      {
        model: 'model-b',
        outcome: 'done',
        total_steps: 4,
        edit_misses: 1,
        usage: { prompt_tokens: 1000, completion_tokens: 100, cached_tokens: 750 },
        est_usd: 0.001,
      },
      {
        outcome: 'reverted',
        total_steps: 5,
        edit_misses: 0,
        usage: { prompt_tokens: 500, completion_tokens: 50, cached_tokens: 500 },
        est_usd: 0.001,
      },
    ];
    const jsonl = ['', ...entries.map((e) => JSON.stringify(e)), '{not json', ''].join('\n');

    const summary = summarizeLedger(jsonl);

    assert.equal(summary.skipped_lines, 1);
    assert.equal(summary.overall.runs, 7);
    assert.equal(summary.overall.done, 2);
    assert.equal(summary.overall.needs_input, 1);
    assert.equal(summary.overall.stuck_loop, 1);
    assert.equal(summary.overall.stalled_api, 1);
    assert.equal(summary.overall.errors, 1);
    assert.equal(summary.overall.reverted, 1);
    assert.equal(summary.overall.avg_steps, 3.57);
    assert.equal(summary.overall.total_edit_misses, 7);
    assert.equal(summary.overall.total_prompt_tokens, 6000);
    assert.equal(summary.overall.total_cached_tokens, 3000);
    assert.equal(summary.overall.cache_hit_rate, 0.5);
    assert.equal(summary.overall.total_completion_tokens, 900);
    assert.equal(summary.overall.total_est_usd, 0.0065);
    assert.ok(Number.isFinite(summary.overall.total_est_usd));
    assert.ok(Number.isFinite(summary.overall.cache_hit_rate));

    assert.equal(summary.by_model['model-a'].runs, 3);
    assert.equal(summary.by_model['model-a'].done, 1);
    assert.equal(summary.by_model['model-a'].needs_input, 1);
    assert.equal(summary.by_model['model-a'].errors, 1);
    assert.equal(summary.by_model['model-a'].avg_steps, 2.33);
    assert.equal(summary.by_model['model-a'].total_edit_misses, 3);
    assert.equal(summary.by_model['model-a'].total_prompt_tokens, 2500);
    assert.equal(summary.by_model['model-a'].cache_hit_rate, 0.3);
    assert.equal(summary.by_model['model-a'].total_est_usd, 0.0045);

    assert.equal(summary.by_model['model-b'].runs, 3);
    assert.equal(summary.by_model['model-b'].done, 1);
    assert.equal(summary.by_model['model-b'].stuck_loop, 1);
    assert.equal(summary.by_model['model-b'].stalled_api, 1);
    assert.equal(summary.by_model['model-b'].avg_steps, 4.33);
    assert.equal(summary.by_model['model-b'].total_prompt_tokens, 3000);
    assert.equal(summary.by_model['model-b'].total_cached_tokens, 1750);
    assert.equal(summary.by_model['model-b'].cache_hit_rate, 0.5833);
    assert.equal(summary.by_model['model-b'].total_completion_tokens, 500);
    assert.equal(summary.by_model['model-b'].total_est_usd, 0.001);
    assert.ok(Number.isFinite(summary.by_model['model-b'].total_est_usd));

    assert.equal(summary.by_model.unknown.runs, 1);
    assert.equal(summary.by_model.unknown.reverted, 1);
    assert.equal(summary.by_model.unknown.cache_hit_rate, 1);
    assert.equal(summary.by_model.unknown.total_est_usd, 0.001);

    assert.equal(summarizeLedger('').overall.runs, 0);
    assert.equal(summarizeLedger('').overall.avg_steps, 0);
    assert.equal(summarizeLedger('not json\n\n').skipped_lines, 1);

    const report = formatLedgerReport(summary);
    assert.match(report, /Ledger Summary/);
    assert.match(report, /model-a/);
    assert.match(report, /model-b/);
    assert.match(report, /unknown/);
    assert.match(report, /6000/);
    assert.match(report, /Skipped Lines: 1/);
  });

  it('22. readSpinNudgeSteps injects a user nudge after N consecutive read-only steps, resets on edit, and supports 0 to disable', async () => {
    // Part A: nudges after 3 consecutive read-only steps, then an edit resets the counter.
    const ws = makeTempDir('oa-t22aw-');
    const stateDir = makeTempDir('oa-s22a-');
    fs.writeFileSync(path.join(ws, 'a.txt'), 'alpha\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'b.txt'), 'bravo\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'c.txt'), 'charlie\n', 'utf8');

    let turnA = 0;
    let turn4LastMessage = null;
    const mockA = await startMockServer((_req, res, body) => {
      turnA += 1;
      if (turnA === 4) {
        turn4LastMessage = body.messages[body.messages.length - 1] ?? null;
      }
      const send = (finishReason, message) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: body.model,
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            choices: [{ finish_reason: finishReason, message }],
          }),
        );
      };
      const toolCall = (id, name, args) =>
        send('tool_calls', {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
          ],
        });

      if (turnA === 1) return toolCall('tc22_read_a', 'read', { path: 'a.txt' });
      if (turnA === 2) return toolCall('tc22_read_b', 'read', { path: 'b.txt' });
      if (turnA === 3) return toolCall('tc22_read_c', 'read', { path: 'c.txt' });
      if (turnA === 4) {
        return toolCall('tc22_edit_a', 'edit', {
          path: 'a.txt',
          old_text: 'alpha',
          new_text: 'ALPHA',
        });
      }
      return send('stop', { role: 'assistant', content: 'Finished after editing a.txt.' });
    });

    try {
      const manager = createActorManager({
        baseUrl: mockA.baseUrl,
        apiKey: 'k',
        stateDir,
        readSpinNudgeSteps: 3,
      });
      const started = manager.start({ prompt: 'Explore the files, then edit a.txt', cwd: ws });
      const snap = await manager.wait({ session_id: started.session_id, timeout_seconds: 5 });

      assert.equal(turn4LastMessage?.role, 'user');
      assert.match(turn4LastMessage?.content ?? '', /\[orchestrator nudge\]/);
      assert.equal(snap.status, 'done');
      assert.equal(snap.read_spin_nudges_sent, 1);
      assert.ok(snap.recent_events.some((e) => e.type === 'read_spin_nudge'));
      assert.match(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), /ALPHA/);
    } finally {
      await mockA.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }

    // Part B: explicit 0 disables nudging entirely.
    const wsB = makeTempDir('oa-t22b-');
    const stateDirB = makeTempDir('oa-s22b-');
    const filesB = ['a.txt', 'b.txt', 'c.txt', 'd.txt'];
    for (const [idx, file] of filesB.entries()) {
      fs.writeFileSync(path.join(wsB, file), `content-${idx}\n`, 'utf8');
    }

    let turnB = 0;
    let nudgeSeen = false;
    const mockB = await startMockServer((_req, res, body) => {
      turnB += 1;
      if (
        Array.isArray(body?.messages) &&
        body.messages.some(
          (m) =>
            m?.role === 'user' &&
            typeof m.content === 'string' &&
            m.content.includes('[orchestrator nudge]'),
        )
      ) {
        nudgeSeen = true;
      }
      const send = (finishReason, message) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: body.model,
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            choices: [{ finish_reason: finishReason, message }],
          }),
        );
      };
      const toolCall = (id, name, args) =>
        send('tool_calls', {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
          ],
        });

      if (turnB >= 1 && turnB <= 4) {
        return toolCall(`tc22b_read_${turnB}`, 'read', { path: filesB[turnB - 1] });
      }
      return send('stop', { role: 'assistant', content: 'Finished reading all files.' });
    });

    try {
      const managerB = createActorManager({
        baseUrl: mockB.baseUrl,
        apiKey: 'k',
        stateDir: stateDirB,
        readSpinNudgeSteps: 0,
      });
      const startedB = managerB.start({ prompt: 'Read all files', cwd: wsB });
      const snapB = await managerB.wait({ session_id: startedB.session_id, timeout_seconds: 5 });

      assert.equal(snapB.status, 'done');
      assert.equal(snapB.read_spin_nudges_sent, 0);
      assert.equal(nudgeSeen, false);
      assert.ok(!snapB.recent_events.some((e) => e.type === 'read_spin_nudge'));
    } finally {
      await mockB.close();
      fs.rmSync(wsB, { recursive: true, force: true });
      fs.rmSync(stateDirB, { recursive: true, force: true });
    }
  });
});

describe('Stdio MCP server E2E', () => {
  it('9. handles initialize -> tools/list -> actor_start -> actor_wait -> actor_reply -> actor_wait', async () => {
    const ws = makeTempDir('oa-mcp-ws-');
    const stateDir = makeTempDir('oa-mcp-st-');
    fs.writeFileSync(path.join(ws, 'hello.txt'), 'world\n', 'utf8');

    let turn = 0;
    const mock = await startMockServer((_req, res) => {
      turn += 1;
      if (turn === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'ask_mcp_1',
                      type: 'function',
                      function: {
                        name: 'ask_orchestrator',
                        arguments: JSON.stringify({ question: 'Which greeting?' }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      if (turn === 2) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'edit_mcp_1',
                      type: 'function',
                      function: {
                        name: 'edit',
                        arguments: JSON.stringify({
                          path: 'hello.txt',
                          old_text: 'world',
                          new_text: 'antigravity',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Updated hello.txt.' } }],
        }),
      );
    });

    const child = spawn(process.execPath, [MCP_SERVER_PATH], {
      env: {
        ...process.env,
        MAGPIE_API_KEY: 'test-key',
        ACTOR_BASE_URL: mock.baseUrl,
        ACTOR_MODEL: 'group/cheap-first',
        ACTOR_STATE_DIR: stateDir,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const rl = readline.createInterface({ input: child.stdout });
    const pending = new Map();
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    });

    let nextId = 1;
    function rpc(method, params) {
      const id = nextId++;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    }

    try {
      const init = await rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      });
      assert.equal(init.result.serverInfo.name, 'magpie-worker');

      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
      );

      const list = await rpc('tools/list', {});
      const toolNames = list.result.tools.map((t) => t.name);
      assert.deepEqual(toolNames, [
        'actor_start',
        'actor_wait',
        'actor_reply',
        'actor_status',
        'actor_cancel',
        'actor_revert',
      ]);

      const startRes = await rpc('tools/call', {
        name: 'actor_start',
        arguments: { prompt: 'Update hello.txt', cwd: ws },
      });
      const started = JSON.parse(startRes.result.content[0].text);
      assert.equal(started.status, 'running');

      const wait1Res = await rpc('tools/call', {
        name: 'actor_wait',
        arguments: { session_id: started.session_id, timeout_seconds: 5 },
      });
      const snap1 = JSON.parse(wait1Res.result.content[0].text);
      assert.equal(snap1.status, 'needs_input');
      assert.equal(snap1.pending_question.question, 'Which greeting?');

      await rpc('tools/call', {
        name: 'actor_reply',
        arguments: { session_id: started.session_id, message: 'Use antigravity' },
      });

      const wait2Res = await rpc('tools/call', {
        name: 'actor_wait',
        arguments: { session_id: started.session_id, timeout_seconds: 5 },
      });
      const snap2 = JSON.parse(wait2Res.result.content[0].text);
      assert.equal(snap2.status, 'done');
      assert.equal(fs.readFileSync(path.join(ws, 'hello.txt'), 'utf8'), 'antigravity\n');
    } finally {
      child.stdin.end();
      await new Promise((resolve) => child.once('exit', resolve));
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('18. exposes all 6 tools and supports actor_revert over Stdio JSON-RPC', async () => {
    const ws = makeTempDir('oa-mcp18-ws-');
    const stateDir = makeTempDir('oa-mcp18-st-');
    fs.writeFileSync(path.join(ws, 'note.txt'), 'before\n', 'utf8');

    let turn = 0;
    const mock = await startMockServer((_req, res) => {
      turn += 1;
      if (turn === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'e18',
                      type: 'function',
                      function: {
                        name: 'edit',
                        arguments: JSON.stringify({
                          path: 'note.txt',
                          old_text: 'before',
                          new_text: 'after',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Updated note.txt.' } }],
        }),
      );
    });

    const child = spawn(process.execPath, [MCP_SERVER_PATH], {
      env: {
        ...process.env,
        MAGPIE_API_KEY: 'test-key',
        ACTOR_BASE_URL: mock.baseUrl,
        ACTOR_MODEL: 'group/cheap-first',
        ACTOR_STATE_DIR: stateDir,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const rl = readline.createInterface({ input: child.stdout });
    const pending = new Map();
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    });

    let nextId = 1;
    function rpc(method, params) {
      const id = nextId++;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    }

    try {
      await rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
      );

      const list = await rpc('tools/list', {});
      assert.deepEqual(
        list.result.tools.map((t) => t.name),
        [
          'actor_start',
          'actor_wait',
          'actor_reply',
          'actor_status',
          'actor_cancel',
          'actor_revert',
        ],
      );

      const startRes = await rpc('tools/call', {
        name: 'actor_start',
        arguments: { prompt: 'Edit note.txt', cwd: ws },
      });
      const started = JSON.parse(startRes.result.content[0].text);

      const waitRes = await rpc('tools/call', {
        name: 'actor_wait',
        arguments: { session_id: started.session_id, timeout_seconds: 5 },
      });
      const snap = JSON.parse(waitRes.result.content[0].text);
      assert.equal(snap.status, 'done');
      assert.equal(fs.readFileSync(path.join(ws, 'note.txt'), 'utf8'), 'after\n');

      const revertRes = await rpc('tools/call', {
        name: 'actor_revert',
        arguments: { session_id: started.session_id, scope: 'session' },
      });
      const rev = JSON.parse(revertRes.result.content[0].text);
      assert.equal(rev.ok, true);
      assert.deepEqual(rev.restored, ['note.txt']);
      assert.equal(fs.readFileSync(path.join(ws, 'note.txt'), 'utf8'), 'before\n');
    } finally {
      child.stdin.end();
      await new Promise((resolve) => child.once('exit', resolve));
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe('actor reliability upgrades', () => {
  it('23. symbols extracts Scala/TS/Go declarations and search skips target/ and .sbt/', () => {
    const ws = makeTempDir('oa-sym23-');
    try {
      fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
      fs.mkdirSync(path.join(ws, 'target', 'scala-3'), { recursive: true });
      fs.mkdirSync(path.join(ws, '.sbt'), { recursive: true });
      fs.writeFileSync(
        path.join(ws, 'src', 'Example.scala'),
        'package demo\nopaque type Sats = Long\nfinal class Foo(x: Int) {\n  def bar(y: String): Unit = ()\n}\n',
        'utf8',
      );
      fs.writeFileSync(path.join(ws, 'target', 'scala-3', 'Generated.scala'), 'class SkipMe\n', 'utf8');
      fs.writeFileSync(path.join(ws, '.sbt', 'cached.scala'), 'class SkipSbt\n', 'utf8');

      const symRes = executeLocalTool(ws, 'symbols', { path: 'src/Example.scala' }, new Set());
      assert.equal(symRes.ok, true);
      assert.equal(symRes.count, 3);
      assert.ok(symRes.results.some((r) => r.includes('src/Example.scala:2: opaque type Sats = Long')));
      assert.ok(symRes.results.some((r) => r.includes('src/Example.scala:3: final class Foo')));
      assert.ok(symRes.results.some((r) => r.includes('src/Example.scala:4: def bar')));

      const searchRes = executeLocalTool(ws, 'search', { query: 'Skip' }, new Set());
      assert.equal(searchRes.ok, true);
      assert.equal(searchRes.count, 0);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it('24. disjoint read slices are preserved while overlapping and post-edit reads are pruned', async () => {
    const ws = makeTempDir('oa-prune24-');
    const stateDir = makeTempDir('oa-prune24-st-');
    const lines = Array.from({ length: 60 }, (_, i) => `line ${i + 1} ${'x'.repeat(20)}`).join('\n');
    fs.writeFileSync(path.join(ws, 'big.txt'), `${lines}\n`, 'utf8');

    let step = 0;
    let sawLine1PreservedAfterDisjointRead = false;
    const mock = await startMockServer(async (_req, res, body) => {
      step += 1;
      if (step === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'r1',
                      type: 'function',
                      function: {
                        name: 'read',
                        arguments: JSON.stringify({ path: 'big.txt', start_line: 1, end_line: 20 }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }
      if (step === 2) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'r2',
                      type: 'function',
                      function: {
                        name: 'read',
                        arguments: JSON.stringify({ path: 'big.txt', start_line: 21, end_line: 40 }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }
      if (step === 3) {
        const toolMsgs = body.messages.filter((m) => m.role === 'tool');
        sawLine1PreservedAfterDisjointRead = toolMsgs.some(
          (m) => m.tool_call_id === 'r1' && !m.content.includes('"pruned":true'),
        );
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'e1',
                      type: 'function',
                      function: {
                        name: 'edit',
                        arguments: JSON.stringify({
                          path: 'big.txt',
                          old_text: 'line 1 ',
                          new_text: 'LINE 1 ',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'done' } }] }));
    });

    const mgr = createActorManager({
      stateDir,
      baseUrl: mock.baseUrl,
      apiKey: 'k',
      defaultModel: 'm-primary',
      pruneThresholdChars: 1,
    });
    try {
      const started = mgr.start({ prompt: 'Read slices then edit', cwd: ws });
      const snap = await mgr.wait({ session_id: started.session_id, timeout_seconds: 5 });
      assert.equal(snap.status, 'done');
      assert.equal(sawLine1PreservedAfterDisjointRead, true);
      assert.equal(snap.pruned_reads_count, 2);
    } finally {
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('25. STALLED_API retries once and fails over to fallbackModel when primary keeps stalling', async () => {
    const ws = makeTempDir('oa-stall25-');
    const stateDir = makeTempDir('oa-stall25-st-');
    const seenModels = [];
    const mock = await startMockServer(async (_req, res, body) => {
      seenModels.push(body.model);
      if (body.model === 'primary-hangs') {
        // Never send headers -> triggers idleTimeoutMs (STALLED_API)
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'fallback-ok',
          choices: [{ message: { role: 'assistant', content: 'Recovered via fallback.' } }],
        }),
      );
    });

    const mgr = createActorManager({
      stateDir,
      baseUrl: mock.baseUrl,
      apiKey: 'k',
      defaultModel: 'primary-hangs',
      fallbackModel: 'fallback-ok',
      idleTimeoutMs: 100,
      totalTimeoutMs: 250,
      maxRetries: 2,
      backoffBaseMs: 20,
    });
    try {
      const started = mgr.start({ prompt: 'Ping', cwd: ws });
      const snap = await mgr.wait({ session_id: started.session_id, timeout_seconds: 5 });
      assert.equal(snap.status, 'done');
      assert.equal(snap.used_model, 'fallback-ok');
      assert.deepEqual(seenModels, ['primary-hangs', 'primary-hangs', 'fallback-ok']);
    } finally {
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('26. readSpinEscalateNudges escalates to fallbackModel or pauses with needs_input and resumes on reply', async () => {
    const ws = makeTempDir('oa-spin26-');
    const stateDir = makeTempDir('oa-spin26-st-');
    fs.writeFileSync(path.join(ws, 'a.txt'), 'hello\n', 'utf8');
    let n = 0;
    const mock = await startMockServer(async (_req, res, body) => {
      n += 1;
      if (n <= 4) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: `r_${n}`,
                      type: 'function',
                      function: {
                        name: 'read',
                        arguments: JSON.stringify({ path: 'a.txt', start_line: n, end_line: n }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }
      assert.ok(body.messages.some((m) => m.role === 'user' && m.content.includes('Narrowed to a.txt')));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Resumed!' } }] }));
    });

    const mgr = createActorManager({
      stateDir,
      baseUrl: mock.baseUrl,
      apiKey: 'k',
      defaultModel: 'cheap-only',
      readSpinNudgeSteps: 2,
      readSpinEscalateNudges: 2,
    });
    try {
      const started = mgr.start({ prompt: 'Do work', cwd: ws });
      const snap1 = await mgr.wait({ session_id: started.session_id, timeout_seconds: 5 });
      assert.equal(snap1.status, 'needs_input');
      assert.equal(snap1.read_spin_nudges_sent, 2);

      mgr.reply({ session_id: started.session_id, message: 'Narrowed to a.txt' });
      const snap2 = await mgr.wait({ session_id: started.session_id, timeout_seconds: 5 });
      assert.equal(snap2.status, 'done');
      assert.equal(snap2.final_summary, 'Resumed!');
    } finally {
      await mock.close();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
