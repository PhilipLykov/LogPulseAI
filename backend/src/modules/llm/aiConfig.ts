import type { Knex } from 'knex';
import { defaultModel, OPENAI_URL, QUESTION_MODEL } from './modelProfiles.js';
import {
  DEFAULT_REASONING_EFFORT,
  parseReasoningEffort,
  parseTaskReasoningOverride,
  type ReasoningEffortSetting,
} from './reasoning.js';

/**
 * Resolved AI configuration, reading from app_config (DB) first,
 * then falling back to environment variables.
 *
 * Values set via the UI (stored in app_config) take precedence over
 * env vars. This allows runtime configuration without restarting.
 */
export interface AiConfig {
  apiKey: string;
  model: string;
  baseUrl: string;
  /** How hard reasoning models should think. auto = omit the API field. */
  reasoningEffort: ReasoningEffortSetting;
}

export interface CustomPrompts {
  /** Custom scoring system prompt. undefined = use built-in default. */
  scoringSystemPrompt?: string;
  /** Custom meta-analysis system prompt. undefined = use built-in default. */
  metaSystemPrompt?: string;
  /** Custom RAG (Ask Question) system prompt. undefined = use built-in default. */
  ragSystemPrompt?: string;
}

/**
 * Per-criterion guideline overrides.
 * Keys are criterion slugs (it_security, performance_degradation, etc.)
 * Values are custom guideline text. undefined = use built-in default.
 */
export type CriterionGuidelines = Partial<Record<string, string>>;

// ── In-memory caches — avoid hitting DB on every LLM call ────
const CACHE_TTL_MS = 30_000; // 30 seconds

export function configCache<T>(load: (db: Knex) => Promise<T>, ttlMs = CACHE_TTL_MS) {
  type Entry = { expires: number; result: Promise<T> };
  let entries = new WeakMap<Knex, Entry>();
  async function resolve(db: Knex): Promise<T> {
    for (;;) {
      const generation = entries;
      const now = Date.now();
      let entry = generation.get(db);
      if (!entry || now >= entry.expires) {
        entry = { expires: now + ttlMs, result: load(db) };
        generation.set(db, entry);
      }
      try {
        const value = await entry.result;
        // A save/reset or a newer load can overtake this read. All waiters
        // must then join the current read, even if the old one succeeded.
        if (entries.get(db) === entry) return value;
      } catch (err) {
        if (generation !== entries || (entries.has(db) && entries.get(db) !== entry)) continue;
        entries.delete(db);
        throw err;
      }
    }
  }
  return { resolve, clear() { entries = new WeakMap(); } };
}

const aiConfig = configCache(loadAiConfig);
const prompts = configCache(loadCustomPrompts);
const guidelines = configCache(loadCriterionGuidelines);
const taskModels = configCache(loadTaskModels);

export const resolveAiConfig = aiConfig.resolve;
export const resolveCustomPrompts = prompts.resolve;
export const resolveCriterionGuidelines = guidelines.resolve;

export function resolveTaskModels(db: Knex): Promise<TaskModelConfig> {
  // Keep the existing fallback, but a failed query must not replace the
  // operator's model choices in the cache for the next 30 seconds.
  return taskModels.resolve(db).catch(() => TASK_MODEL_DEFAULTS);
}

// ── AI Config resolution ─────────────────────────────────────

/**
 * Resolve the current AI configuration.
 * Priority: app_config table → environment variables → defaults.
 */
async function loadAiConfig(db: Knex): Promise<AiConfig> {
  const rows = await db('app_config')
    .whereIn('key', ['openai_api_key', 'openai_model', 'openai_base_url', 'openai_reasoning_effort'])
    .select('key', 'value');

  const dbValues: Record<string, string> = {};
  for (const row of rows) {
    let val = row.value;
    // Only unwrap legacy quoted settings. Numeric model IDs are still text.
    if (typeof val === 'string' && val.startsWith('"')) {
      try { val = JSON.parse(val); } catch { /* use as-is */ }
    }
    if (typeof val === 'string' && val.trim() !== '') {
      dbValues[row.key] = val;
    }
  }

  const baseUrl = (dbValues.openai_base_url || process.env.OPENAI_BASE_URL?.trim() || OPENAI_URL).replace(/\/+$/, '');
  return {
    apiKey: dbValues['openai_api_key'] ?? process.env.OPENAI_API_KEY ?? '',
    model: dbValues.openai_model?.trim() || process.env.OPENAI_MODEL?.trim() || defaultModel(baseUrl),
    baseUrl,
    reasoningEffort: parseReasoningEffort(
      dbValues['openai_reasoning_effort'] ?? process.env.OPENAI_REASONING_EFFORT ?? DEFAULT_REASONING_EFFORT,
    ),
  };
}

/** Flush all caches so next resolve reads from DB. */
export function invalidateAiConfigCache(): void {
  aiConfig.clear();
  prompts.clear();
  guidelines.clear();
  taskModels.clear();
}

// ── Per-task model overrides ──────────────────────────────────

export interface TaskModelConfig {
  /** Model for per-event scoring. Empty = use global model. */
  scoring_model: string;
  /** Model for meta-analysis. Empty = use global model. */
  meta_model: string;
  /** Model for RAG / Ask AI. Empty = use global model. */
  rag_model: string;
  /** Reasoning level for scoring. Empty = use the global reasoning level. */
  scoring_reasoning_effort: string;
  /** Reasoning level for meta-analysis. Empty = use the global reasoning level. */
  meta_reasoning_effort: string;
  /** Reasoning level for Ask AI. Empty = use the global reasoning level. */
  rag_reasoning_effort: string;
}

export const TASK_MODEL_DEFAULTS: TaskModelConfig = {
  scoring_model: '',
  meta_model: '',
  rag_model: '',
  scoring_reasoning_effort: '',
  meta_reasoning_effort: '',
  rag_reasoning_effort: '',
};

function sanitizeTaskModelConfig(raw: unknown): TaskModelConfig {
  const src = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
  return {
    scoring_model: typeof src.scoring_model === 'string' ? src.scoring_model : '',
    meta_model: typeof src.meta_model === 'string' ? src.meta_model : '',
    rag_model: typeof src.rag_model === 'string' ? src.rag_model : '',
    scoring_reasoning_effort: parseTaskReasoningOverride(src.scoring_reasoning_effort),
    meta_reasoning_effort: parseTaskReasoningOverride(src.meta_reasoning_effort),
    rag_reasoning_effort: parseTaskReasoningOverride(src.rag_reasoning_effort),
  };
}

/**
 * Resolve per-task model overrides from app_config.
 * Returns empty strings for unset models (= use global model).
 */
async function loadTaskModels(db: Knex): Promise<TaskModelConfig> {
  // Only a genuinely unconfigured, first-party installation gets a separate
  // question model. Existing global choices and task overrides retain precedence.
  const row = await db('app_config').where({ key: 'task_model_config' }).first('value');
  if (!row) {
    const ai = await resolveAiConfig(db);
    const globalModel = await db('app_config').where({ key: 'openai_model' }).first('value');
    const explicit = process.env.OPENAI_MODEL?.trim() || String(globalModel?.value ?? '').trim();
    return !explicit && ai.baseUrl === OPENAI_URL
      ? { ...TASK_MODEL_DEFAULTS, rag_model: QUESTION_MODEL } : TASK_MODEL_DEFAULTS;
  }
  const raw = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
  return sanitizeTaskModelConfig(raw);
}

// ── Custom system prompt resolution ─────────────────────────

/**
 * Resolve custom system prompts from app_config.
 * Returns undefined for each prompt that is not set (= use default).
 */
async function loadCustomPrompts(db: Knex): Promise<CustomPrompts> {
  const rows = await db('app_config')
    .whereIn('key', ['scoring_system_prompt', 'meta_system_prompt', 'rag_system_prompt'])
    .select('key', 'value');

  const result: CustomPrompts = {};
  for (const row of rows) {
    // pg already decoded the jsonb string. JSON inside the text, including
    // quoted strings, is part of the user's prompt.
    const val = row.value;
    if (typeof val === 'string' && val.trim() !== '') {
      if (row.key === 'scoring_system_prompt') result.scoringSystemPrompt = val;
      if (row.key === 'meta_system_prompt') result.metaSystemPrompt = val;
      if (row.key === 'rag_system_prompt') result.ragSystemPrompt = val;
    }
  }

  return result;
}

// ── Per-criterion scoring guidelines ─────────────────────────

const CRITERION_GUIDE_PREFIX = 'criterion_guide_';

const CRITERION_SLUGS = [
  'it_security',
  'performance_degradation',
  'failure_prediction',
  'anomaly',
  'compliance_audit',
  'operational_risk',
] as const;

/**
 * Resolve per-criterion guideline overrides from app_config.
 * Returns only slugs that have custom overrides set.
 */
async function loadCriterionGuidelines(db: Knex): Promise<CriterionGuidelines> {
  const keys = CRITERION_SLUGS.map((s) => `${CRITERION_GUIDE_PREFIX}${s}`);
  const rows = await db('app_config')
    .whereIn('key', keys)
    .select('key', 'value');

  const result: CriterionGuidelines = {};
  for (const row of rows) {
    const val = row.value;
    if (typeof val === 'string' && val.trim() !== '') {
      const slug = row.key.replace(CRITERION_GUIDE_PREFIX, '');
      result[slug] = val;
    }
  }

  return result;
}

/** Invalidate the criterion guidelines cache. */
export function invalidateCriterionGuidelinesCache(): void {
  guidelines.clear();
}
