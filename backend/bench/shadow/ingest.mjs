// Import only into a migrated, isolated Knex database. No connector, network or
// scoring state is copied. Each version supplies its own normalize.js namespace.
import { performance } from 'node:perf_hooks';

const BATCH = 400; // Keep every statement well below PostgreSQL's 65,535 parameters.
const textSettings = new Set(['scoring_system_prompt', 'meta_system_prompt',
  ...['it_security', 'performance_degradation', 'failure_prediction', 'anomaly',
    'compliance_audit', 'operational_risk'].map(slug => 'criterion_guide_' + slug),
]);
const scalarSettings = {
  pipeline_config: ['pipeline_min_interval_minutes', 'pipeline_max_interval_minutes', 'window_minutes',
    'scoring_chunk_size', 'scoring_limit_per_run', 'effective_score_meta_weight', 'multiline_reassembly',
    'max_future_drift_seconds', 'max_event_message_length', 'normalize_sql_statements'],
  token_optimization: ['score_cache_enabled', 'score_cache_ttl_minutes', 'severity_filter_enabled',
    'severity_default_score', 'message_max_length', 'scoring_batch_size', 'low_score_auto_skip_enabled',
    'low_score_threshold', 'low_score_min_scorings', 'meta_max_events', 'meta_prioritize_high_scores',
    'skip_zero_score_meta', 'filter_zero_score_meta_events'],
  privacy_config: ['llm_filter_enabled', 'filter_ipv4', 'filter_ipv6', 'filter_email', 'filter_phone',
    'filter_urls', 'filter_user_paths', 'filter_mac_addresses', 'filter_credit_cards', 'filter_passwords',
    'filter_api_keys', 'filter_usernames', 'strip_host_field', 'strip_program_field',
    'log_llm_requests', 'rag_history_retention_days'],
};

function object(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function settingRows(settings) {
  const rows = [];
  for (const { key: input, value } of settings) {
    // aiConfig.ts reads criterion_guide_<slug> in both releases.
    const key = input.replace(/^criterion_guideline_/, 'criterion_guide_');
    if (textSettings.has(key) && typeof value === 'string') {
      rows.push({ key, value: JSON.stringify(value) });
      continue;
    }
    if (!Object.hasOwn(scalarSettings, key)) continue;
    const obj = object(value);
    if (!obj) throw new Error('Invalid shadow configuration: ' + key);
    const safe = {};
    for (const name of scalarSettings[key]) {
      const v = obj[name];
      if (typeof v === 'boolean' || Number.isFinite(v)) safe[name] = v;
    }
    if (key === 'pipeline_config' && ['blend', 'guarded'].includes(obj.effective_score_mode)) {
      safe.effective_score_mode = obj.effective_score_mode;
    }
    if (key === 'token_optimization' && Array.isArray(obj.severity_skip_levels)) {
      safe.severity_skip_levels = obj.severity_skip_levels.filter(v => typeof v === 'string');
    }
    if (key === 'privacy_config' && Array.isArray(obj.custom_patterns)) {
      safe.custom_patterns = obj.custom_patterns
        .filter(v => typeof v?.pattern === 'string' && typeof v.replacement === 'string')
        .map(({ pattern, replacement }) => ({ pattern, replacement }));
    }
    rows.push({ key, value: JSON.stringify(safe) });
  }
  return rows;
}

// Widths from 018_events_partitioning. A bad optional raw representation must
// not abort an entire frame when the original stored event is usable.
const widths = { severity: 32, host: 255, source_ip: 45, service: 255, facility: 64,
  program: 255, trace_id: 128, span_id: 128, external_id: 255 };

function fromRaw(saved, timestamp, normalizer) {
  const source = object(saved.raw);
  if (!source) return null;
  // Most API rows have only leftover metadata in raw. Never manufacture a
  // severity comparison by injecting the already normalized message into it.
  const entry = { ...source, timestamp };
  normalizer.flattenECS?.(entry);
  const original = entry.message ?? entry.short_message ?? entry.msg ?? entry.body;
  if (typeof original !== 'string' || !original.trim()) return null;
  if (saved.message?.includes('***REDACTED***') && saved.message !== original) return null;
  let parsed;
  try {
    parsed = normalizer.normalizeEntry(entry);
  } catch {
    // Legacy normalizers can reject malformed structured metadata.
    return null;
  }
  if (typeof parsed?.message !== 'string' || !parsed.message.trim() || parsed.message.includes('\0')) return null;
  for (const [field, max] of Object.entries(widths)) {
    const v = parsed[field];
    if (v != null && (typeof v !== 'string' || v.includes('\0') ||
        (v.length > max && [...v].length > max))) return null;
  }
  return parsed;
}

const time = value => value instanceof Date ? value.toISOString() : value;

function prepare(saved, normalizer) {
  const { id, system_id, log_source_id } = saved;
  const timestamp = time(saved.timestamp);
  if (!id || !system_id || !log_source_id || !timestamp) throw new Error('Incomplete shadow event identity');
  const parsed = fromRaw(saved, timestamp, normalizer);
  const row = {
    id, system_id, log_source_id, timestamp, received_at: time(saved.received_at) ?? timestamp,
    message: (parsed ?? saved).message, severity: (parsed ?? saved).severity ?? null,
  };
  for (const key of Object.keys(widths)) {
    if (key !== 'severity') row[key] = parsed?.[key] ?? saved[key] ?? null;
  }
  // Use only the projected fields. Never replay raw blobs, connector IDs,
  // the production hash or prior scoring metadata into the shadow databases.
  row.normalized_hash = normalizer.computeNormalizedHash(row, { system_id, log_source_id });
  return { row, raw: parsed !== null };
}

async function upsert(tx, table, rows, key, columns) {
  const unique = [...new Map(rows.map(row => [row[key], row])).values()];
  for (let i = 0; i < unique.length; i += BATCH) {
    await tx(table).insert(unique.slice(i, i + BATCH)).onConflict(key).merge(columns);
  }
}

/** raw and fallback count successful inserts only, excluding overlap and hash collisions. */
export async function ingest(db, frame, normalizer) {
  const started = performance.now();
  if (typeof normalizer?.normalizeEntry !== 'function' || typeof normalizer.computeNormalizedHash !== 'function') {
    throw new TypeError('Missing shadow normalization functions');
  }
  const { systems = [], sources = [], settings = [], events = [] } = frame;
  let inserted = 0, raw = 0;
  await db.transaction(async tx => {
    await upsert(tx, 'monitored_systems', systems.map(({ id, name, description }) =>
      ({ id, name, description: description ?? '' })), 'id', ['name', 'description']);
    await upsert(tx, 'log_sources', sources.map(({ id, system_id, label }) =>
      ({ id, system_id, label, selector: '{}' })), 'id', ['system_id', 'label']);
    await upsert(tx, 'app_config', settingRows(settings), 'key', ['value']);
    for (let i = 0; i < events.length; i += BATCH) {
      const batch = events.slice(i, i + BATCH).map(event => prepare(event, normalizer));
      const byDelivery = new Map();
      for (const item of batch) {
        const key = item.row.id.toLowerCase() + ':' + item.row.normalized_hash;
        if (!byDelivery.has(key)) byDelivery.set(key, item.raw);
      }
      // Both (id, timestamp) and (normalized_hash, timestamp) are unique.
      // Replaying the same delivery must never overwrite an existing score.
      const accepted = await tx('events').insert(batch.map(item => item.row))
        .onConflict().ignore().returning(['id', 'normalized_hash']);
      inserted += accepted.length;
      for (const row of accepted) if (byDelivery.get(row.id + ':' + row.normalized_hash)) raw++;
    }
  }).catch(error => {
    // Knex errors can embed the entire SQL batch, including private log text.
    const code = /^[A-Z0-9]{5}$/.test(error?.code) ? error.code : 'SHADOW_IMPORT';
    throw Object.assign(new Error('Shadow frame import failed (' + code + ')'), { code });
  });
  return { inserted, raw, fallback: inserted - raw, skipped: events.length - inserted, ms: performance.now() - started };
}
