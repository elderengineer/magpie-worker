import readline from 'node:readline';
import { createActorManager } from './actor.mjs';

const SERVER_INFO = {
  name: 'magpie-worker',
  version: '0.1.0',
};

const MCP_TOOLS = [
  {
    name: 'actor_start',
    description:
      'Start an asynchronous coding actor session inside a workspace directory (no bash access; uses read/write/edit/search/ask_orchestrator). Returns session_id immediately.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Self-contained task brief with target files and acceptance criteria',
        },
        cwd: {
          type: 'string',
          description: 'Absolute path to the target workspace or git worktree',
        },
        model: {
          type: 'string',
          description: 'Optional Magpie model ID override (e.g. group/cheap-first or grok/...)',
        },
        profile: {
          type: 'string',
          description:
            'Optional named profile from ~/.config/magpie-worker/config.json (hot-reloaded)',
        },
        max_steps: {
          type: 'integer',
          description: 'Optional step cap for this round (default 25)',
        },
        context_files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional relative workspace files to preload into Turn 1 context',
        },
        verify_cmd: {
          type: 'string',
          description:
            'Optional verification shell command exposed to the actor as a zero-arg run_verify tool inside a bwrap sandbox',
        },
        verify_timeout_ms: {
          type: 'integer',
          description: 'Optional timeout in milliseconds for run_verify (default 60000)',
        },
      },
      required: ['prompt', 'cwd'],
    },
  },
  {
    name: 'actor_wait',
    description:
      'Wait up to timeout_seconds (1..120, default 45) for an actor session to finish, pause with ask_orchestrator (needs_input), or hit a watchdog state.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Actor session ID returned by actor_start' },
        timeout_seconds: {
          type: 'number',
          description:
            'Max seconds to wait before returning a live heartbeat snapshot (default 45)',
        },
      },
      required: ['session_id'],
    },
  },
  {
    name: 'actor_reply',
    description:
      'Resume an actor session with an answer to pending_question, failing test output, or review feedback while preserving warm context.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Existing actor session ID' },
        message: {
          type: 'string',
          description: 'Answer, test failure output, or follow-up instructions',
        },
        max_steps: { type: 'integer', description: 'Optional step cap for the new round' },
        model: { type: 'string', description: 'Optional model override for the resumed round' },
        profile: {
          type: 'string',
          description: 'Optional named profile override from config.json for the resumed round',
        },
        verify_cmd: {
          type: 'string',
          description: 'Optional verification command override for run_verify (pass "" to disable)',
        },
        verify_timeout_ms: {
          type: 'integer',
          description: 'Optional timeout in milliseconds for run_verify',
        },
      },
      required: ['session_id', 'message'],
    },
  },
  {
    name: 'actor_status',
    description:
      'Inspect a specific actor session snapshot (or list all sessions if session_id is omitted) without blocking.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Optional session ID' },
      },
    },
  },
  {
    name: 'actor_cancel',
    description: 'Abort a running actor session immediately.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Actor session ID to cancel' },
      },
      required: ['session_id'],
    },
  },
  {
    name: 'actor_revert',
    description:
      'Revert files modified or created by an actor session back to pre-session ("session") or pre-last-round ("round") state.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Actor session ID to revert' },
        scope: {
          type: 'string',
          enum: ['session', 'round'],
          description: 'Revert scope: "session" (default) or "round"',
        },
      },
      required: ['session_id'],
    },
  },
];

function writeMessage(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendResult(id, result) {
  writeMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  writeMessage({ jsonrpc: '2.0', id, error: { code, message } });
}

function formatToolResult(payload, isError = false) {
  return {
    content: [
      {
        type: 'text',
        text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2),
      },
    ],
    isError,
  };
}

export function startMcpServer(config = {}) {
  const manager = createActorManager(config);

  async function handleRequest(msg) {
    const hasId =
      Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;

    if (
      !msg ||
      typeof msg !== 'object' ||
      msg.jsonrpc !== '2.0' ||
      typeof msg.method !== 'string'
    ) {
      if (hasId) sendError(msg?.id ?? null, -32600, 'Invalid Request');
      return;
    }

    // Notifications (no id) never get a JSON-RPC response.
    if (!hasId) return;

    const { id, method, params } = msg;

    try {
      switch (method) {
        case 'initialize':
          sendResult(id, {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          });
          return;

        case 'ping':
          sendResult(id, {});
          return;

        case 'tools/list':
          sendResult(id, { tools: MCP_TOOLS });
          return;

        case 'tools/call': {
          const toolName = params?.name;
          const args = params?.arguments ?? {};
          try {
            let result;
            switch (toolName) {
              case 'actor_start':
                result = manager.start(args);
                break;
              case 'actor_wait':
                result = await manager.wait(args);
                break;
              case 'actor_reply':
                result = manager.reply(args);
                break;
              case 'actor_status':
                result = manager.status(args);
                break;
              case 'actor_cancel':
                result = manager.cancel(args);
                break;
              case 'actor_revert':
                result = manager.revert(args);
                break;
              default:
                sendResult(id, formatToolResult(`Unknown tool: ${toolName}`, true));
                return;
            }
            sendResult(id, formatToolResult(result, false));
          } catch (err) {
            sendResult(id, formatToolResult(err?.message || String(err), true));
          }
          return;
        }

        default:
          sendError(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      sendError(id, -32603, err?.message || 'Internal error');
    }
  }

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeMessage({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }
    void handleRequest(parsed);
  });

  const cleanExit = () => {
    manager.shutdown();
    process.exit(0);
  };

  rl.on('close', cleanExit);
  process.on('SIGINT', cleanExit);
  process.on('SIGTERM', cleanExit);
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  startMcpServer();
}
