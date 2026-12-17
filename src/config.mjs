import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG_PATH = path.join(
  os.homedir(),
  '.config',
  'magpie-worker',
  'config.json',
);

export const DEFAULT_LEDGER_PATH = path.join(
  os.homedir(),
  '.config',
  'magpie-worker',
  'ledger.jsonl',
);

function pickNonEmptyString(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim() !== '') return val.trim();
  }
  return '';
}

function pickFiniteNumber(...values) {
  for (const val of values) {
    if (val === undefined || val === null || val === '') continue;
    const num = Number(val);
    if (Number.isFinite(num)) return num;
  }
  return undefined;
}

/**
 * Resolves runtime configuration freshly on every call (hot-reload), merging:
 * explicit override > selected profile > config.json > staticConfig > process.env > defaults.
 */
export function resolveRuntimeConfig({
  staticConfig = {},
  profileName = null,
  modelOverride = null,
} = {}) {
  const configPath =
    staticConfig.configPath ?? process.env.ACTOR_CONFIG_PATH ?? DEFAULT_CONFIG_PATH;
  const ledgerPath =
    staticConfig.ledgerPath ?? process.env.ACTOR_LEDGER_PATH ?? DEFAULT_LEDGER_PATH;

  let fileCfg = {};
  if (configPath && fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8');
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        fileCfg = parsed;
      }
    } catch (err) {
      throw new Error(`Invalid JSON in actor config ${configPath}: ${err.message}`);
    }
  }

  const profiles = fileCfg.profiles && typeof fileCfg.profiles === 'object' ? fileCfg.profiles : {};
  const requestedProfile =
    typeof profileName === 'string' && profileName.trim() !== '' ? profileName.trim() : null;
  const activeProfileName =
    requestedProfile ??
    (typeof fileCfg.defaultProfile === 'string' && fileCfg.defaultProfile.trim() !== ''
      ? fileCfg.defaultProfile.trim()
      : null) ??
    (typeof staticConfig.defaultProfile === 'string' && staticConfig.defaultProfile.trim() !== ''
      ? staticConfig.defaultProfile.trim()
      : null);

  let profileCfg = {};
  if (activeProfileName) {
    if (!Object.prototype.hasOwnProperty.call(profiles, activeProfileName)) {
      if (requestedProfile) {
        const available = Object.keys(profiles).join(', ') || '(none)';
        throw new Error(
          `Unknown actor profile "${requestedProfile}". Available profiles: ${available}`,
        );
      }
    } else {
      profileCfg = profiles[activeProfileName] || {};
    }
  }

  const apiKey = pickNonEmptyString(
    profileCfg.apiKey,
    fileCfg.apiKey,
    staticConfig.apiKey,
    process.env.MAGPIE_API_KEY,
    'magpie',
  );

  const baseUrl = pickNonEmptyString(
    profileCfg.baseUrl,
    fileCfg.baseUrl,
    staticConfig.baseUrl,
    process.env.ACTOR_BASE_URL,
    'http://127.0.0.1:3425/v1',
  );

  const model = pickNonEmptyString(
    modelOverride,
    profileCfg.model,
    fileCfg.model,
    staticConfig.defaultModel,
    process.env.ACTOR_MODEL,
    'group/cheap-first',
  );

  const fallbackModel = pickNonEmptyString(
    profileCfg.fallbackModel,
    fileCfg.fallbackModel,
    staticConfig.fallbackModel,
    process.env.ACTOR_FALLBACK_MODEL,
  );

  const idleTimeoutMs = pickFiniteNumber(
    profileCfg.idleTimeoutMs,
    fileCfg.idleTimeoutMs,
    staticConfig.idleTimeoutMs,
    staticConfig.requestTimeoutMs,
    process.env.ACTOR_IDLE_TIMEOUT_MS,
    process.env.ACTOR_REQUEST_TIMEOUT_MS,
    25000,
  );

  const totalTimeoutMs = pickFiniteNumber(
    profileCfg.totalTimeoutMs,
    fileCfg.totalTimeoutMs,
    staticConfig.totalTimeoutMs,
    process.env.ACTOR_TOTAL_TIMEOUT_MS,
    300000,
  );

  const maxRetries = pickFiniteNumber(
    profileCfg.maxRetries,
    fileCfg.maxRetries,
    staticConfig.maxRetries,
    process.env.ACTOR_MAX_RETRIES,
    3,
  );

  const backoffBaseMs = pickFiniteNumber(
    profileCfg.backoffBaseMs,
    fileCfg.backoffBaseMs,
    staticConfig.backoffBaseMs,
    500,
  );

  const defaultMaxSteps = pickFiniteNumber(
    profileCfg.defaultMaxSteps,
    fileCfg.defaultMaxSteps,
    staticConfig.defaultMaxSteps,
    process.env.ACTOR_MAX_STEPS,
    25,
  );

  const pruneThresholdChars = pickFiniteNumber(
    profileCfg.pruneThresholdChars,
    fileCfg.pruneThresholdChars,
    staticConfig.pruneThresholdChars,
    process.env.ACTOR_PRUNE_THRESHOLD_CHARS,
    80000,
  );

  const readSpinNudgeSteps = pickFiniteNumber(
    profileCfg.readSpinNudgeSteps,
    fileCfg.readSpinNudgeSteps,
    staticConfig.readSpinNudgeSteps,
    process.env.ACTOR_READ_SPIN_NUDGE_STEPS,
    6,
  );

  const readSpinEscalateNudges = pickFiniteNumber(
    profileCfg.readSpinEscalateNudges,
    fileCfg.readSpinEscalateNudges,
    staticConfig.readSpinEscalateNudges,
    process.env.ACTOR_READ_SPIN_ESCALATE_NUDGES,
    2,
  );

  const pricing = profileCfg.pricing ?? fileCfg.pricing ?? staticConfig.pricing ?? null;

  const extraBody = {
    ...(fileCfg.extraBody && typeof fileCfg.extraBody === 'object' ? fileCfg.extraBody : {}),
    ...(profileCfg.extraBody && typeof profileCfg.extraBody === 'object'
      ? profileCfg.extraBody
      : {}),
  };

  return {
    apiKey,
    baseUrl,
    model,
    fallbackModel,
    idleTimeoutMs,
    totalTimeoutMs,
    maxRetries,
    backoffBaseMs,
    defaultMaxSteps,
    pruneThresholdChars,
    readSpinNudgeSteps,
    readSpinEscalateNudges,
    pricing,
    extraBody: Object.keys(extraBody).length > 0 ? extraBody : null,
    profile: activeProfileName,
    configPath,
    ledgerPath,
  };
}

/**
 * Computes estimated USD cost when pricing { inputPerM, outputPerM, cachedInputPerM? } is available.
 */
export function estimateUsd(usage, pricing) {
  if (!usage || !pricing) return null;
  if (pricing.inputPerM === undefined || pricing.inputPerM === null) return null;
  if (pricing.outputPerM === undefined || pricing.outputPerM === null) return null;

  const prompt = Number(usage.prompt_tokens) || 0;
  const cached = Math.min(prompt, Number(usage.cached_tokens) || 0);
  const uncached = Math.max(0, prompt - cached);
  const cachedRate =
    pricing.cachedInputPerM !== undefined && pricing.cachedInputPerM !== null
      ? Number(pricing.cachedInputPerM)
      : Number(pricing.inputPerM);

  const inputCost =
    (uncached / 1_000_000) * Number(pricing.inputPerM) + (cached / 1_000_000) * cachedRate;
  const outputCost =
    ((Number(usage.completion_tokens) || 0) / 1_000_000) * Number(pricing.outputPerM);
  const total = inputCost + outputCost;
  if (!Number.isFinite(total)) return null;
  return Number(total.toFixed(6));
}

/**
 * Appends one telemetry entry to ledger.jsonl without throwing on non-fatal IO errors.
 */
export function appendLedgerEntry(ledgerPath, entry) {
  if (!ledgerPath) return;
  try {
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch (err) {
    process.stderr.write(`[magpie-worker] Failed to write ledger entry: ${err.message}\n`);
  }
}
