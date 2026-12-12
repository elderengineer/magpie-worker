import fs from 'node:fs';
import { DEFAULT_LEDGER_PATH } from '../src/config.mjs';

function finiteNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

function createBucket() {
  return {
    runs: 0,
    done: 0,
    needs_input: 0,
    stuck_loop: 0,
    stalled_api: 0,
    errors: 0,
    reverted: 0,
    total_edit_misses: 0,
    total_prompt_tokens: 0,
    total_cached_tokens: 0,
    total_completion_tokens: 0,
    _steps: 0,
    _estUsd: 0,
  };
}

function addEntry(bucket, entry) {
  bucket.runs += 1;

  const outcome = entry.outcome || entry.status || '';
  if (outcome === 'done') bucket.done += 1;
  else if (outcome === 'needs_input') bucket.needs_input += 1;
  else if (outcome === 'stuck_loop') bucket.stuck_loop += 1;
  else if (outcome === 'stalled_api') bucket.stalled_api += 1;
  else if (outcome === 'error' || outcome === 'errors') bucket.errors += 1;
  else if (outcome === 'reverted') bucket.reverted += 1;

  bucket._steps += finiteNumber(
    entry.total_steps ?? entry.steps ?? entry.step_count ?? entry.stepCount ?? 0,
  );

  bucket.total_edit_misses += finiteNumber(
    entry.total_edit_misses ??
      entry.edit_misses ??
      entry.edit_miss_count ??
      entry.edit_misses_count ??
      0,
  );

  const usage = entry.usage && typeof entry.usage === 'object' ? entry.usage : {};
  bucket.total_prompt_tokens += finiteNumber(usage.prompt_tokens ?? entry.prompt_tokens ?? 0);

  const cachedRaw =
    usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? entry.cached_tokens ?? 0;
  bucket.total_cached_tokens += finiteNumber(cachedRaw);

  bucket.total_completion_tokens += finiteNumber(
    usage.completion_tokens ?? entry.completion_tokens ?? 0,
  );

  if (Number.isFinite(entry.est_usd)) bucket._estUsd += entry.est_usd;
}

function finalizeBucket(bucket) {
  return {
    runs: bucket.runs,
    done: bucket.done,
    needs_input: bucket.needs_input,
    stuck_loop: bucket.stuck_loop,
    stalled_api: bucket.stalled_api,
    errors: bucket.errors,
    reverted: bucket.reverted,
    avg_steps: bucket.runs > 0 ? Number((bucket._steps / bucket.runs).toFixed(2)) : 0,
    total_edit_misses: bucket.total_edit_misses,
    total_prompt_tokens: bucket.total_prompt_tokens,
    total_cached_tokens: bucket.total_cached_tokens,
    cache_hit_rate:
      bucket.total_prompt_tokens > 0
        ? Number((bucket.total_cached_tokens / bucket.total_prompt_tokens).toFixed(4))
        : 0,
    total_completion_tokens: bucket.total_completion_tokens,
    total_est_usd: Number(bucket._estUsd.toFixed(6)),
  };
}

export function summarizeLedger(jsonlText) {
  const text = typeof jsonlText === 'string' ? jsonlText : String(jsonlText ?? '');
  const overallBucket = createBucket();
  const byModelBuckets = new Map();
  let skipped_lines = 0;

  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;

    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      skipped_lines += 1;
      continue;
    }

    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      skipped_lines += 1;
      continue;
    }

    const modelKey = entry.used_model || entry.model || 'unknown';
    if (!byModelBuckets.has(modelKey)) byModelBuckets.set(modelKey, createBucket());

    addEntry(overallBucket, entry);
    addEntry(byModelBuckets.get(modelKey), entry);
  }

  const by_model = {};
  for (const [model, bucket] of byModelBuckets) {
    by_model[model] = finalizeBucket(bucket);
  }

  return {
    overall: finalizeBucket(overallBucket),
    by_model,
    skipped_lines,
  };
}

export function formatLedgerReport(summary) {
  const overall = summary?.overall ?? {};
  const byModel = summary?.by_model ?? {};
  const skippedLines = summary?.skipped_lines ?? 0;

  const lines = [];
  lines.push('Ledger Summary');
  lines.push('==============');
  lines.push(`Runs: ${overall.runs ?? 0}`);
  lines.push(`Done: ${overall.done ?? 0}`);
  lines.push(`Needs Input: ${overall.needs_input ?? 0}`);
  lines.push(`Stuck Loop: ${overall.stuck_loop ?? 0}`);
  lines.push(`Stalled API: ${overall.stalled_api ?? 0}`);
  lines.push(`Errors: ${overall.errors ?? 0}`);
  lines.push(`Reverted: ${overall.reverted ?? 0}`);
  lines.push(`Avg Steps: ${overall.avg_steps ?? 0}`);
  lines.push(`Edit Misses: ${overall.total_edit_misses ?? 0}`);
  lines.push(`Prompt Tokens: ${overall.total_prompt_tokens ?? 0}`);
  lines.push(`Cached Tokens: ${overall.total_cached_tokens ?? 0}`);
  lines.push(`Cache Hit Rate: ${overall.cache_hit_rate ?? 0}`);
  lines.push(`Completion Tokens: ${overall.total_completion_tokens ?? 0}`);
  lines.push(`Est USD: ${Number(overall.total_est_usd ?? 0).toFixed(6)}`);
  lines.push(`Skipped Lines: ${skippedLines}`);
  lines.push('');
  lines.push('By Model:');

  const headers = [
    'Model',
    'Runs',
    'Done',
    'Needs Input',
    'Stuck Loop',
    'Stalled API',
    'Errors',
    'Reverted',
    'Avg Steps',
    'Edit Misses',
    'Prompt Tokens',
    'Cached Tokens',
    'Cache Hit Rate',
    'Completion Tokens',
    'Est USD',
  ];

  const rows = Object.entries(byModel).map(([model, bucket]) => [
    model,
    String(bucket.runs ?? 0),
    String(bucket.done ?? 0),
    String(bucket.needs_input ?? 0),
    String(bucket.stuck_loop ?? 0),
    String(bucket.stalled_api ?? 0),
    String(bucket.errors ?? 0),
    String(bucket.reverted ?? 0),
    String(bucket.avg_steps ?? 0),
    String(bucket.total_edit_misses ?? 0),
    String(bucket.total_prompt_tokens ?? 0),
    String(bucket.total_cached_tokens ?? 0),
    String(bucket.cache_hit_rate ?? 0),
    String(bucket.total_completion_tokens ?? 0),
    Number(bucket.total_est_usd ?? 0).toFixed(6),
  ]);

  if (rows.length === 0) {
    lines.push('(no data)');
    return lines.join('\n');
  }

  const widths = headers.map((header, i) =>
    Math.max(header.length, ...rows.map((row) => row[i].length)),
  );
  const formatRow = (row) =>
    row
      .map((cell, i) => String(cell).padEnd(widths[i]))
      .join('  ')
      .trimEnd();

  lines.push(formatRow(headers));
  lines.push(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) lines.push(formatRow(row));

  return lines.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const ledgerPath = process.argv[2] || process.env.ACTOR_LEDGER_PATH || DEFAULT_LEDGER_PATH;
  if (!fs.existsSync(ledgerPath)) {
    console.log(`No ledger found at ${ledgerPath}`);
  } else {
    const content = fs.readFileSync(ledgerPath, 'utf8');
    console.log(formatLedgerReport(summarizeLedger(content)));
  }
}
