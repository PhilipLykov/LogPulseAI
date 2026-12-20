import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';

export const OPENAI_URL = 'https://api.openai.com/v1';
export const DEFAULT_MODEL = 'gpt-6-luna';
export const QUESTION_MODEL = 'gpt-6.2-sol';
export const SUMMARY_ALTERNATIVE = 'gpt-6.1-terra';
export const RECOMMENDED_PROFILE = 'compact';

export const MODEL_PROFILES = [
  { id: RECOMMENDED_PROFILE, label: 'Compact', model: DEFAULT_MODEL,
    scoring_model: DEFAULT_MODEL, meta_model: DEFAULT_MODEL, rag_model: QUESTION_MODEL },
  { id: 'economy', label: 'Luna only', model: DEFAULT_MODEL,
    scoring_model: DEFAULT_MODEL, meta_model: DEFAULT_MODEL, rag_model: DEFAULT_MODEL },
  { id: 'context', label: 'Terra summaries', model: DEFAULT_MODEL,
    scoring_model: DEFAULT_MODEL, meta_model: SUMMARY_ALTERNATIVE, rag_model: QUESTION_MODEL },
] as const;

export function defaultModel(baseUrl: string): string {
  // Preserve the former fallback for custom gateways with no explicit model.
  return baseUrl.replace(/\/+$/, '') === OPENAI_URL ? DEFAULT_MODEL : 'gpt-4o-mini';
}

export class ProfileError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const KEYS = ['openai_model', 'openai_reasoning_effort', 'task_model_config',
  'openai_base_url', 'openai_api_key'];
async function readSettings(db: Knex) {
  const rows = await db('app_config').whereIn('key', KEYS).orderBy('key').select('key', 'value');
  return Object.fromEntries(rows.map(r => [r.key, r.value]));
}

function scalar(value: unknown): string {
  if (typeof value !== 'string') return '';
  if (value.startsWith('"')) {
    try {
      const decoded = JSON.parse(value);
      if (typeof decoded === 'string') return decoded.trim();
    } catch { /* not a JSON string */ }
  }
  return value.trim();
}

type Actor = { actor?: string; ip?: string; user_id?: string; session_id?: string };
type Profile = (typeof MODEL_PROFILES)[number];

async function verifyCatalog(baseUrl: string, key: string, profile: Profile) {
  let url: URL;
  try { url = new URL(baseUrl.replace(/\/+$/, '') + '/models'); }
  catch { throw new ProfileError(400, 'Invalid provider URL.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new ProfileError(400, 'Profile verification requires an HTTPS provider URL without credentials or query parameters. Manual configuration remains available.');
  }
  if (!key) throw new ProfileError(409, 'Configure a provider key before activating a profile.');
  // No redirects, prompts, logs, token generation or automatic fallback to another endpoint.
  let catalog: unknown;
  try {
    const res = await fetch(url, {
      headers: { Authorization: 'Bearer ' + key }, redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new ProfileError(502, 'Model catalog check failed (HTTP ' + res.status + '). Settings unchanged.');
    }
    catalog = await res.json();
  } catch (e) {
    if (e instanceof ProfileError) throw e;
    throw new ProfileError(502, 'Could not read the provider model catalog. Settings unchanged.');
  }
  const models = (catalog as { data?: unknown })?.data;
  if (!Array.isArray(models)) throw new ProfileError(502, 'Expected a model list. Settings unchanged.');
  const listed = new Set(models.map(m => m?.id));
  const required = new Set([profile.model, profile.scoring_model, profile.meta_model, profile.rag_model]);
  const missing = [...required].filter(id => !listed.has(id));
  if (missing.length) throw new ProfileError(409, 'Provider did not list ' + missing.join(', ') + '. Settings unchanged.');
}

/** Reads the current endpoint and key in process. Never returns, saves or logs either.
 *  The caller invalidates process-local settings caches after a successful write. */
export async function activateModelProfile(
  db: Knex, id: unknown, actor: Actor, options: { onlyLegacy?: boolean; checkOnly?: boolean } = {},
) {
  const profile = MODEL_PROFILES.find(p => p.id === id);
  if (!profile) throw new ProfileError(400, 'Unknown model profile.');
  const before = await readSettings(db);
  const base = scalar(before.openai_base_url) || process.env.OPENAI_BASE_URL?.trim() || OPENAI_URL;
  const key = scalar(before.openai_api_key) || process.env.OPENAI_API_KEY || '';
  const current = scalar(before.openai_model) || process.env.OPENAI_MODEL?.trim() || defaultModel(base);
  let previous = before.task_model_config ?? {};
  if (typeof previous === 'string') {
    try { previous = JSON.parse(previous); }
    catch { throw new ProfileError(409, 'Unexpected existing task configuration.'); }
  }
  if (!previous || typeof previous !== 'object' || Array.isArray(previous)) {
    throw new ProfileError(409, 'Unexpected existing task configuration.');
  }
  if (options.onlyLegacy) {
    const allowed = new Set(['', 'gpt-4o-mini', 'gpt-5.6-luna', DEFAULT_MODEL]);
    if (![current, scalar(previous.scoring_model), scalar(previous.meta_model)].every(m => allowed.has(m))
        || !(allowed.has(scalar(previous.rag_model)) || previous.rag_model === QUESTION_MODEL || previous.rag_model === SUMMARY_ALTERNATIVE)) {
      throw new ProfileError(409, 'Unexpected custom models. Review the task settings before applying a profile.');
    }
  }
  await verifyCatalog(base, key, profile);
  if (options.checkOnly) return profile;
  const tasks = {
    ...previous,
    // Empty means inherit. Keep the global selector effective for identical tasks.
    scoring_model: '', meta_model: profile.meta_model === profile.model ? '' : profile.meta_model,
    rag_model: profile.rag_model === profile.model ? '' : profile.rag_model,
    scoring_reasoning_effort: '', meta_reasoning_effort: '', rag_reasoning_effort: '',
  };
  await db.transaction(async trx => {
    // No network calls under the lock. Cover absent keys and concurrent config edits, too.
    await trx.raw("SET LOCAL lock_timeout = '1500ms'");
    await trx.raw('LOCK TABLE app_config IN SHARE ROW EXCLUSIVE MODE');
    if (JSON.stringify(await readSettings(trx)) !== JSON.stringify(before)) {
      throw new ProfileError(409, 'AI settings changed during verification. Reload and retry.');
    }
    const updates = [
      {key: 'openai_model', value: JSON.stringify(profile.model)},
      {key: 'openai_reasoning_effort', value: JSON.stringify('auto')},
      {key: 'task_model_config', value: JSON.stringify(tasks)},
    ];
    await trx('app_config').insert(updates).onConflict('key').merge(['value']);
    await trx('audit_log').insert({
      id: randomUUID(), actor: actor.actor ?? 'LogPulse', action: 'ai_config_update',
      resource_type: 'ai_config', details: JSON.stringify({
        profile: profile.id, fields: updates.map(x => x.key), previous: {
          model: current, scoring_model: scalar(previous.scoring_model),
          meta_model: scalar(previous.meta_model), rag_model: scalar(previous.rag_model),
          reasoning_effort: scalar(before.openai_reasoning_effort) || process.env.OPENAI_REASONING_EFFORT || 'auto',
          scoring_reasoning_effort: scalar(previous.scoring_reasoning_effort),
          meta_reasoning_effort: scalar(previous.meta_reasoning_effort),
          rag_reasoning_effort: scalar(previous.rag_reasoning_effort),
        },
      }), ip: actor.ip ?? null, user_id: actor.user_id ?? null, session_id: actor.session_id ?? null,
    });
  });
  return profile;
}
