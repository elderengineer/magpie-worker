import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createActorManager } from '../src/actor.mjs';

process.env.MAGPIE_API_KEY ||= 'magpie';

const tempWs = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-worker-probe-'));
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-worker-probe-state-'));
const samplePath = path.join(tempWs, 'math.mjs');

fs.writeFileSync(
  samplePath,
  ['export function formatPrice(amount) {', '  return `$${amount}`;', '}', ''].join('\n'),
  'utf8',
);

const manager = createActorManager({ stateDir });

try {
  const model = process.env.ACTOR_MODEL || 'group/cheap-first';
  console.log(`Starting live probe in ${tempWs} with model=${model}`);

  const started = manager.start({
    cwd: tempWs,
    model,
    prompt:
      'Update formatPrice in math.mjs to round decimals, but call ask_orchestrator first to ask whether to round to 2 decimal places or whole dollars before editing.',
  });

  let snap = await manager.wait({ session_id: started.session_id, timeout_seconds: 90 });
  console.log('Round 1 snapshot:', {
    status: snap.status,
    used_model: snap.used_model,
    step_count: snap.step_count,
    pending_question: snap.pending_question,
    error_detail: snap.error_detail,
  });

  if (snap.status === 'needs_input') {
    console.log('Actor asked:', snap.pending_question?.question);
    manager.reply({
      session_id: started.session_id,
      message: 'Round to 2 decimal places using Number(amount).toFixed(2).',
    });
    snap = await manager.wait({ session_id: started.session_id, timeout_seconds: 90 });
    console.log('Round 2 snapshot:', {
      status: snap.status,
      used_model: snap.used_model,
      step_count: snap.step_count,
      touched_files: snap.touched_files,
      usage: snap.usage,
      final_summary: snap.final_summary,
      error_detail: snap.error_detail,
    });
  }

  console.log('\nResulting math.mjs:\n' + fs.readFileSync(samplePath, 'utf8'));
} finally {
  manager.shutdown();
  fs.rmSync(tempWs, { recursive: true, force: true });
  fs.rmSync(stateDir, { recursive: true, force: true });
}
