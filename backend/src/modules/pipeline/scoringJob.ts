import {forgetPriority,prioritySelection} from '../attention/rapid.js';
import { prioritizeGroups, reviewPriority } from './reviewPriority.js';
import { excludesFromAnalysis } from './normalBehavior.js';
import { topologyContext } from '../attention/windows.js';
import { IMPACT_POLICY, sourceScope, type SourceInfo } from '../llm/sourceScope.js';
import { createHash } from 'node:crypto';
import { scoringRetries } from './scoringRetries.js';
import { loadScorePolicy } from './systemScore.js';
import { v4 as uuidv4 } from 'uuid';
import type { Knex } from 'knex';
import { localTimestamp } from '../../config/index.js';
import {
  groupTemplateEvents, isAccessCandidate, isShortSort, linkTemplateGroups, reserveLocalPage, lockScoreOwners, TEMPLATE_BATCH,
  type TemplateRepresentative, type TemplateEvent,
} from './dedup.js';
import { accountingCandidate, accountingRepresentative, coversPeak, hasMeasurementLimit, priorZeroCovers, retainZeroPeaks } from './numericTemplates.js';
import { adaptiveNumeric, metricObservation, type MetricObservation } from './adaptiveNumeric.js';
import { localPageStats } from './localPageStats.js';
import { queueVector } from '../features/vectorStore.js';
import { billedUsage, buildScoringPrompt, OpenAiAdapter, type LlmAdapter, type LlmUsageInfo, type ScoreResult } from '../llm/adapter.js';
import { estimateCost } from '../llm/pricing.js';
import { CRITERIA } from '../../types/index.js';
import { resolveAiConfig, resolveCustomPrompts, resolveCriterionGuidelines, resolveTaskModels } from '../llm/aiConfig.js';
import { parseReasoningEffort } from '../llm/reasoning.js';
import { textPrefix } from '../llm/textPrefix.js';
import { loadPrivacyFilterConfig, filterEventForLlm, filterText, hasBrokerLogin, PRIVACY_FILTER_DEFAULTS } from '../llm/llmPrivacyFilter.js';
import { PgEventSource } from '../../services/PgEventSource.js';
import { getDefaultEventSource, getEventSource } from '../../services/eventSourceFactory.js';
import { calibratedOutcome, observedOutcome, withRestartEvidence } from './outcomePolicy.js';
import { readOmfwd } from './omfwd.js';
import { loadNormalBehaviorTemplates, filterNormalBehaviorEvents, matchesNormalBehavior, NORMAL_MATCH_SQL } from './normalBehavior.js';
import { externalProof, normalSkipWritesEnabled, recordNormalSkips, supportsExternalId } from './normalSkip.js';
import { logger } from '../../config/logger.js';
import {
  classifyLlmException,
  shouldPausePipeline,
} from '../llm/llmErrors.js';
import {
  getLlmHealth,
  isLlmPaused,
  recordLlmFailure,
  recordLlmSuccess,
  invalidateTemplateScoreCache,
  legacyScoreRepairDone,
} from '../llm/llmCircuit.js';

// ── Token Optimization config type ──────────────────────────
export interface TokenOptimizationConfig {
  score_cache_enabled: boolean;
  score_cache_ttl_minutes: number;
  severity_filter_enabled: boolean;
  severity_skip_levels: string[];
  severity_default_score: number;
  message_max_length: number;
  scoring_batch_size: number;
  low_score_auto_skip_enabled: boolean;
  low_score_threshold: number;
  low_score_min_scorings: number;
  meta_max_events: number;
  meta_prioritize_high_scores: boolean;
  /** O1: Skip meta-analysis LLM call when all events in window scored 0. */
  skip_zero_score_meta: boolean;
  /** O2: Filter zero-score events from meta-analysis prompt to save tokens. */
  filter_zero_score_meta_events: boolean;
}

const DEFAULT_TOKEN_OPT: TokenOptimizationConfig = {
  score_cache_enabled: true,
  score_cache_ttl_minutes: 360,
  severity_filter_enabled: false,
  severity_skip_levels: ['debug'],
  severity_default_score: 0,
  message_max_length: 512,
  scoring_batch_size: 20,
  low_score_auto_skip_enabled: false,
  low_score_threshold: 0.05,
  low_score_min_scorings: 5,
  meta_max_events: 200,
  meta_prioritize_high_scores: true,
  skip_zero_score_meta: true,
  filter_zero_score_meta_events: true,
};

/** Load token optimization config from app_config, with defaults. */
export async function loadTokenOptConfig(db: Knex): Promise<TokenOptimizationConfig> {
  try {
    const row = await db('app_config').where({ key: 'token_optimization' }).first('value');
    if (!row) return { ...DEFAULT_TOKEN_OPT };
    let parsed = row.value;
    if (typeof parsed === 'string') {
      try { parsed = JSON.parse(parsed); } catch { return { ...DEFAULT_TOKEN_OPT }; }
    }
    // Merge with defaults so any new keys added in future migrations are present
    return { ...DEFAULT_TOKEN_OPT, ...(parsed as Partial<TokenOptimizationConfig>) };
  } catch {
    return { ...DEFAULT_TOKEN_OPT };
  }
}

// ── Helpers ─────────────────────────────────────────────────

// Continuation detection belongs to source-aware ingest reassembly. Short
// standalone lines (OOM, DROP TABLE, UPDATE failed) still require assessment.
function completeScore(value: unknown): value is ScoreResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return CRITERIA.every(({ slug }) => {
    const v = (value as Record<string, unknown>)[slug];
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
  });
}

export function cachedScoreForContext(value: unknown, expected: string): ScoreResult | null {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (!completeScore(value) || (value as ScoreResult & { _context?: string })._context !== expected) return null;
  return value;
}

/** Build an empty (zero) ScoreResult. */
function emptyScoreResult(defaultVal = 0): ScoreResult {
  return {
    it_security: defaultVal,
    performance_degradation: defaultVal,
    failure_prediction: defaultVal,
    anomaly: defaultVal,
    compliance_audit: defaultVal,
    operational_risk: defaultVal,
  };
}

/** Compute the max criterion value from a ScoreResult. */
function maxScore(s: ScoreResult): number {
  return Math.max(
    s.it_security, s.performance_degradation, s.failure_prediction,
    s.anomaly, s.compliance_audit, s.operational_risk,
  );
}

/** Truncate a message to maxLen, appending a marker if truncated. */
function truncateMessage(msg: string, maxLen: number): string {
  if (maxLen <= 0 || msg.length <= maxLen) return msg;
  return textPrefix(msg, maxLen) + ' [...truncated]';
}

/** Default chunk size for fetching unscored events per iteration. */
const DEFAULT_CHUNK_SIZE = 5000;

/** Maximum wall-clock time (ms) for a single scoring job invocation. */
const MAX_SCORING_JOB_MS = 10 * 60 * 1000; // 10 minutes
// Resume after the last attempted system if a time-limited scheduler yields
// in the middle of a round. Diagnostic/manual runs leave the cursor alone.
const lastSystem = new WeakMap<Knex, string>();
// Just a one-turn fairness guard. Pending rows stay in PG with scored_at
// unset and are selected and validated normally, including after a restart.
const deferredTails = new WeakMap<Knex, Set<string>>();

function canPackHistoricalTail(
  group: TemplateRepresentative[], batchSize: number, pageSize: number,
  timestamp: (id: string) => number, now: number, liveFrom?: string,
): boolean {
  if (group.length > batchSize / 2) return false;
  // Only wait if other completed work on the same page freed enough
  // positions to fill this request. One group may own thousands of rows.
  let available = pageSize;
  const cutoff = Math.min(now - 60 * 60_000, liveFrom ? Date.parse(liveFrom) : now);
  for (const rep of group) {
    available -= rep.eventIds.length;
    if (available < batchSize - group.length) return false;
    for (const id of rep.eventIds) {
      const stamp = timestamp(id);
      // Never defer a live group, an unknown age or the last day before
      // the seven-day scoring horizon.
      if (!(stamp >= now - 6 * 86_400_000 && stamp < cutoff)) return false;
    }
  }
  return true;
}

/** The PG source reserves a quarter of a page for the oldest records. Do not
 * let those representatives consume every request before the time slice ends.
 * Reorder complete groups only, never split the ownership of a template. */
export function mixByAge<T extends { eventIds: string[] }>(
  groups: T[], timestamp: (id: string) => number, now: number, liveFrom?: string,
  priority?: (id: string) => ReturnType<typeof reviewPriority>,
): T[] {
  let live: T[] = [], due: T[] = [], history: T[] = [];
  // The PG page places due rows before its oldest reserve. A pass may end
  // after only one request. Share the existing non-live positions between
  // those lanes so an overdue window cannot consume every historical slot.
  const cutoff = now - 15 * 60_000;
  const start = liveFrom ? Date.parse(liveFrom) : NaN;
  for (const g of groups) {
    let newest = -Infinity;
    for (const id of g.eventIds) {
      const value = timestamp(id);
      if (value > newest) newest = value;
      if (newest >= cutoff) break;
    }
    (newest >= cutoff ? live : newest < start ? history : due).push(g);
  }
  if (live.length === groups.length || history.length === groups.length || due.length === groups.length) {
    return priority ? prioritizeGroups(groups, priority) : groups;
  }
  if (priority) {
    live = prioritizeGroups(live, priority);
    due = prioritizeGroups(due, priority);
    history = prioritizeGroups(history, priority);
  }
  const out: T[] = [];
  let l = 0, h = 0, d = 0;
  while (l < live.length || h < history.length || d < due.length) {
    for (let n = 0; n < 3 && l < live.length; n++) out.push(live[l++]);
    if (h < history.length && (h <= d || d === due.length)) out.push(history[h++]);
    else if (d < due.length) out.push(due[d++]);
  }
  return out;
}

const LIVE_BATCH_MS = 80_000;
// Collect a short page of low-priority live templates for a bounded time
// from the oldest input. A later observation can only move the deadline up.
// Never retain an event payload between passes.
export function liveBatchDeadline(
  group: {eventIds: string[]}[],
  events: ReadonlyMap<string, {timestamp: string; received_at?: Date | string; severity?: string}>,
  batchSize: number,
  now: number,
): number {
  if (!group.length || group.length >= batchSize) return now;
  let deadline = now + LIVE_BATCH_MS;
  for (const rep of group) {
    for (const id of rep.eventIds) {
      const event = events.get(id);
      if (!event || !/^(info|debug|notice)$/i.test(event.severity ?? '') || reviewPriority(event)) return now;
      const received = event.received_at ? new Date(event.received_at).getTime() : NaN;
      const stamp = Date.parse(event.timestamp);
      if (!Number.isFinite(received) || !Number.isFinite(stamp) || received > now || stamp > now) return now;
      deadline = Math.min(deadline, Math.min(stamp, received) + LIVE_BATCH_MS);
    }
  }
  return Math.max(now, deadline);
}

/**
 * Per-event scoring job with token optimisation.
 *
 * Processes unscored events by looping in chunks up to maxChunks, if provided. Template deduplication
 * ensures that LLM cost scales with unique message patterns, not raw event
 * count — 100k events with 50 unique patterns = ~3 LLM API calls.
 *
 * Pipeline per chunk:
 * 1. Fetch unscored events (chunked per system).
 * 2. Run dedup / template extraction.
 * 3. Partition templates: severity-skip → cache-hit → low-score-skip → needs LLM.
 * 4. Score remaining via LLM (batched, messages truncated).
 * 5. Write event_scores for ALL templates (cached + LLM).
 * 6. Update template cache columns.
 * Account for each returned provider request before validating or publishing it.
 *
 * The `chunkSize` option controls how many events are fetched per iteration
 * (for memory management). The job loops until no unscored events remain
 * or the time guard (10 min) fires.
 */
export async function runPerEventScoringJob(
  db: Knex,
  llm: LlmAdapter,
  options?: { chunkSize?: number; systemId?: string; normalizeSql?: boolean; maxChunks?: number; passMs?: number; prioritizeLive?: boolean; localOnly?: boolean; priorityIds?: string[]; quotaOnly?: boolean; batchLive?: boolean },
): Promise<{ scored: number; templates: number; errors: number; llmPaused: boolean; morePending?: boolean; deferredErrors?: number; batchWakeAt?: number }> {
  const chunkSize = Math.max(1, Math.floor(options?.chunkSize ?? DEFAULT_CHUNK_SIZE));
  const quotaOnly = options?.quotaOnly === true;
  const localOnly = quotaOnly || options?.localOnly === true;
  const maxChunks = localOnly || options?.priorityIds ? 1 : options?.maxChunks === undefined ? Infinity : Math.max(0, Math.floor(options.maxChunks));
  const normalizeSql = options?.normalizeSql ?? false;
  const jobStart = Date.now();
  const sliced = !!options?.passMs && Number.isFinite(options.passMs) && options.passMs > 0;
  const scheduled = !localOnly && sliced && options?.prioritizeLive && !options.systemId;
  const focused = scheduled && options?.priorityIds !== undefined;
  if (options?.priorityIds && !localOnly && (!focused || options.priorityIds.length > 512)) {
    throw new Error('Invalid priority selection');
  }
  const deferred = (scheduled && !focused && deferredTails.get(db)) || new Set<string>();
  if (scheduled && !focused) deferredTails.set(db, deferred);
  const passMs = sliced ? Math.min(MAX_SCORING_JOB_MS, options!.passMs!) : MAX_SCORING_JOB_MS;
  let attempted = false;

  logger.debug(`[${localTimestamp()}] Per-event scoring job started (chunkSize=${chunkSize})`);

  const health = await getLlmHealth(db);
  // An explicitly requested local quota pass cannot turn into a recovery
  // probe. If the pause ends, return control to the normal scheduler.
  if (quotaOnly) {
    if (options?.systemId || health.reason !== 'quota' || !isLlmPaused(health) ||
        Date.parse(health.pause_until!) - Date.now() < 15_000 || !(await legacyScoreRepairDone(db))) {
      return { scored: 0, templates: 0, errors: 0, llmPaused: isLlmPaused(health) };
    }
  } else if (isLlmPaused(health)) {
    logger.warn(
      `[${localTimestamp()}] Per-event scoring skipped: LLM provider paused` +
      `${health.reason ? ` (${health.reason})` : ''} until ${health.pause_until}. ` +
      `Events remain unscored so they can be analysed after the balance/key is restored.`,
    );
    return { scored: 0, templates: 0, errors: 0, llmPaused: true };
  }

  let probePending = !quotaOnly && (health.state === 'paused' || (health.consecutive_failures || 0) > 0);
  // Never consume a provider recovery probe or its cache repair on an idle scan.
  // Fetch once before loading configuration so an empty queue costs one indexed read.
  const idlePage = quotaOnly ? await new PgEventSource(db).getQuotaCandidates(chunkSize)
    : focused && !probePending ? await new PgEventSource(db).getPriorityCandidates(options!.priorityIds!)
    : localOnly && !probePending
    ? await new PgEventSource(db).getIdleCandidates(chunkSize, options?.systemId, options?.priorityIds) : undefined;
  if (focused && probePending) return { scored:0, templates:0, errors:0, llmPaused:false, morePending:true };
  if (focused && idlePage) {
    if (idlePage.length > 512) throw new Error('Ambiguous priority page');
    const order = new Map(options!.priorityIds!.map((id,i)=>[id,i]));
    idlePage.sort((a,b)=>order.get(a.id)!-order.get(b.id)!);
  }
  if ((localOnly || focused) && !idlePage?.length) {
    return { scored: 0, templates: 0, errors: 0, llmPaused: quotaOnly };
  }
  if (probePending && !(await legacyScoreRepairDone(db))) {
    // Older builds could persist outage zeros. Do not consume them before repair.
    const cleared = await invalidateTemplateScoreCache(db);
    logger.info(`[${localTimestamp()}] LLM probe: cleared ${cleared} pre-repair template scores.`);
  }

  // ── Load configs (once per job) ─────────────────────────
  const customPrompts = await resolveCustomPrompts(db);
  const criterionGuidelines = await resolveCriterionGuidelines(db);
  const opt = await loadTokenOptConfig(db);
  const directOutcomes = !customPrompts.scoringSystemPrompt && !Object.keys(criterionGuidelines).length;
  const groupConnections = directOutcomes && !customPrompts.metaSystemPrompt &&
    opt.score_cache_enabled === true && opt.score_cache_ttl_minutes > 0;
  let groupLocalGet: boolean | undefined;
  let guardedForward: boolean | undefined;
  const effectiveScoringPrompt = customPrompts.scoringSystemPrompt
    ?? buildScoringPrompt(Object.keys(criterionGuidelines).length > 0 ? criterionGuidelines : undefined);
  const batchSize = Number.isFinite(opt.scoring_batch_size)
    ? Math.max(1, Math.min(Math.floor(opt.scoring_batch_size), 100))
    : DEFAULT_TOKEN_OPT.scoring_batch_size;

  // Track ES-backed systems once; cache system metadata and source labels
  const liveStarts = new Map<string, string>();
  const recentStarts = new Map<string, string>();
  const liveEnds = new Map<string, number>();
  if (!localOnly && !focused && options?.prioritizeLive && !options.systemId) {
    const { rows } = await db.raw(`
      SELECT j.system_id, min(w.from_ts)::text AS start, max(j.to_ts)::text AS finish,
        min(w.from_ts) FILTER (WHERE j.to_ts>=now()-interval '1 hour')::text AS recent_start
      FROM analysis_jobs j JOIN windows w ON w.id=j.window_id
      WHERE NOT j.held AND NOT j.historical AND j.to_ts>=now()-interval '7 days'
      GROUP BY j.system_id
    `);
    for (const row of rows) {
      liveStarts.set(row.system_id, row.start);
      recentStarts.set(row.system_id, row.recent_start ?? row.start);
      liveEnds.set(row.system_id, Date.parse(row.finish));
    }
  }
  const esSystemIds = new Set<string>();
  const systems = db('monitored_systems').select('*');
  if (idlePage) systems.where('event_source', 'postgresql')
    .whereIn('id', [...new Set(idlePage.map(e => e.system_id))]);
  else if (options?.systemId) systems.where({ id: options.systemId });
  const allSystems = await systems;
  for (const sys of allSystems) {
    if (sys?.event_source === 'elasticsearch') esSystemIds.add(sys.id);
  }

  // Cache per-system metadata and source labels (avoids repeated DB queries in inner loop)
  const privacyConfig = await loadPrivacyFilterConfig(db);
  const taskModels = await resolveTaskModels(db);
  const ai = await resolveAiConfig(db);
  // The scheduler's shared adapter may be reconfigured by another tick.
  // Pin this pass to the same endpoint, key and defaults as its policy hash.
  const scoringAdapter = llm instanceof OpenAiAdapter ? new OpenAiAdapter(ai) : llm;
  // Hash only non-secret policy inputs, once per job. Avoid duplicating
  // templates when descriptions, prompts, model settings or privacy rules change.
  const policyHash = (privacy: typeof privacyConfig) => createHash('sha256').update(JSON.stringify([
    effectiveScoringPrompt, IMPACT_POLICY, taskModels.scoring_model || ai.model, ai.baseUrl,
    taskModels.scoring_reasoning_effort || ai.reasoningEffort, opt.message_max_length,
    privacy, normalizeSql,
    ...(process.env.LOGPULSE_COMPACT_SCORES === '1' && (taskModels.scoring_model?.trim() || ai.model) === 'gpt-6-luna' ? ['compact-scores-v1'] : []),
  ])).digest('hex');
  // Logging and RAG retention do not change filterEventForLlm. Keep default
  // hashes stable and also accept the exact legacy key for the current config.
  const policy = policyHash(privacyConfig.llm_filter_enabled ? {
    ...privacyConfig,
    log_llm_requests: PRIVACY_FILTER_DEFAULTS.log_llm_requests,
    rag_history_retention_days: PRIVACY_FILTER_DEFAULTS.rag_history_retention_days,
  } : PRIVACY_FILTER_DEFAULTS);
  const legacyPolicy = policyHash(privacyConfig);
  type Fingerprint = { context: string; legacy?: string };
  const systemCache = new Map<string, {
    description: string; sourceById: Map<string, SourceInfo>; context: string;
    bySource: Map<string, Fingerprint>; unassigned: Fingerprint;
  }>();
  // A single source lookup retains the exact per-system ordering and policy
  // hash. Do not include the grouping key in the serialized source list.
  const sourcesBySystem = new Map<string, SourceInfo[]>();
  const topology = await topologyContext(db, allSystems.map(s=>s.id));
  const sourceRows = await db('log_sources').whereIn('system_id', allSystems.map(s => s.id))
    .select('system_id', 'id', 'label', db.raw("to_jsonb(log_sources)->>'description' as description")).orderBy('id');
  for (const { system_id, id, label, description } of sourceRows) {
    const source = { id, label, ...(description?.trim() ? { description: description.trim() } : {}) };
    const list = sourcesBySystem.get(system_id);
    if (list) list.push(source);
    else sourcesBySystem.set(system_id, [source]);
  }
  for (const sys of allSystems) {
    const sources = sourcesBySystem.get(sys.id) ?? [];
    const description = (sys.description ?? '') + (topology.get(sys.id) ?? '');
    // Hash both raw identity and the visible specification. A new prompt or
    // changed source note must not reuse scores based on older assumptions.
    const safeDescription = filterText(description, privacyConfig);
    const visible = sources.map(s => [filterText(s.label, privacyConfig), filterText(s.description ?? '', privacyConfig)]);
    const contextFor = (key: string, details: unknown) => createHash('sha256').update(JSON.stringify(
      [key, 'source-context-v1', description, safeDescription, details]
    )).digest('hex');
    // Retry pages span a system. A reusable template belongs to one source.
    // Editing one note must not cause a new paid assessment of its neighbours.
    const fingerprint = (details: unknown): Fingerprint => ({
      context: contextFor(policy, details),
      legacy: policy === legacyPolicy ? undefined : contextFor(legacyPolicy, details),
    });
    systemCache.set(sys.id, {
      description: safeDescription,
      sourceById: new Map(sources.map(s => [s.id, s])),
      context: contextFor(policy, [sources, visible]),
      bySource: new Map(sources.map((s, i) => [s.id, fingerprint([s, visible[i]])])),
      // Missing ownership cannot be scoped to an individual source. Preserve
      // conservative invalidation on source additions, removals and renames.
      unassigned: fingerprint(sources.map(s => [s.id, s.label])),
    });
  }

  // Source notes can define limits inside otherwise small measurement bands.
  // Exclude such sources even when privacy filtering removes their limits.
  let measurementMode: boolean | undefined;
  const measurementSources = new Set<string>();
  const canGroupMeasurements = groupConnections && !customPrompts.ragSystemPrompt &&
    Number.isFinite(opt.score_cache_ttl_minutes) && opt.message_max_length >= 512 &&
    !(opt.severity_filter_enabled && opt.severity_skip_levels?.some(s => s.toLowerCase() === 'info'));
  if (canGroupMeasurements) {
    for (const sys of allSystems) {
      if (sys.event_source !== 'postgresql' || hasMeasurementLimit(sys.description ?? '')) continue;
      for (const src of sourcesBySystem.get(sys.id) ?? []) {
        if (!hasMeasurementLimit(src.label + ' ' + (src.description ?? ''))) measurementSources.add(sys.id + '/' + src.id);
      }
    }
  }
  const eligibleMeasurement = (event:TemplateEvent) => (accountingCandidate(event) || isShortSort(event)) &&
    measurementSources.has(event.system_id + '/' + event.log_source_id) &&
    filterText(event.message, privacyConfig) === event.message;

  const adaptive = canGroupMeasurements && process.env.LOGPULSE_ADAPTIVE_NUMERIC !== '0'
    ? adaptiveNumeric(db) : undefined;
  const metrics = new Map<string,MetricObservation>();
  const repeatedMetrics = new Set<string>();
  const retries = scheduled ? scoringRetries(db) : undefined;
  const retryPolicy = (system: string) => {
    const current = systemCache.get(system);
    return current && JSON.stringify([current.context, batchSize, health.manual_resume_at, health.recovered_at,
      opt.score_cache_enabled, opt.score_cache_ttl_minutes, !!customPrompts.metaSystemPrompt,
      opt.severity_filter_enabled, opt.severity_skip_levels, opt.severity_default_score]);
  };
  // A partial sender list must not discard another sender's retry policy.
  if (!focused) retries?.reconcile(retryPolicy);
  let deferredErrors = 0;
  let totalScored = 0;
  let totalTemplates = 0;
  let totalErrors = 0;
  let totalTokenInput = 0;
  let totalTokenOutput = 0;
  let iterations = 0;
  let llmPaused = quotaOnly;
  let morePending = false;
  let batchWakeAt: number | undefined;
  let previousBatch = '';

  // Both publication paths must apply exactly the same policy. A transaction
  // retry recomputes this plan from its own template snapshot, with no model
  // call, retry bookkeeping or durable progress outside the transaction.
  async function classify(reader: Knex, representatives: TemplateRepresentative[], eventMap: Map<string, any>) {
    // ── 3. Partition templates by optimisation strategy ──────
    const templateIds = representatives.map((r) => r.templateId);
    const contexts = new Map<string, {context:string; legacy?:string}>(representatives.map(rep => {
      const cache = systemCache.get(rep.systemId ?? '')!;
      const owner = cache.bySource.get(eventMap.get(rep.representativeEventId)?.log_source_id) ?? cache.unassigned;
      if (!hasBrokerLogin(rep.representativeMessage, privacyConfig)) return [rep.templateId, owner] as const;
      // Refresh only cached decisions whose model input used to contain
      // Mosquitto login data. The stored template and event IDs do not change.
      const context = createHash('sha256').update('mosquitto-login-v1:' + owner.context).digest('hex');
      return [rep.templateId, {context, legacy:undefined}] as const;
    }));
    const templateMeta = new Map<string, {
      last_scored_at: string | null;
      cached_scores: any;
      score_count: number;
      avg_max_score: number | null;
    }>();

    if (templateIds.length > 0) {
      for (let i = 0; i < templateIds.length; i += 200) {
        const chunk = templateIds.slice(i, i + 200);
        const rows = await reader('message_templates')
          .whereIn('id', chunk)
          .select('id', 'last_scored_at', 'cached_scores', 'score_count', 'avg_max_score');
        for (const r of rows) {
          const { context, legacy } = contexts.get(r.id)!;
          const cached = cachedScoreForContext(r.cached_scores, context)
            ?? (legacy && cachedScoreForContext(r.cached_scores, legacy));
          if (!cached) continue; // legacy, invalid, or scored under a different policy
          templateMeta.set(r.id, {
            last_scored_at: r.last_scored_at,
            cached_scores: cached,
            score_count: Number(r.score_count) || 0,
            avg_max_score: r.avg_max_score != null ? Number(r.avg_max_score) : null,
          });
        }
      }
    }

    const now = Date.now();
    const cacheTtlMs = opt.score_cache_ttl_minutes * 60 * 1000;
    const skipSeverities = new Set(
      (opt.severity_skip_levels ?? []).map((s: string) => s.toLowerCase()),
    );

    const direct: Array<{ rep: TemplateRepresentative; score: ScoreResult }> = [];
    const severitySkipped: Array<{ rep: TemplateRepresentative; score: ScoreResult }> = [];
    const cacheHits: Array<{ rep: TemplateRepresentative; score: ScoreResult }> = [];
    const lowScoreSkipped: Array<{ rep: TemplateRepresentative; score: ScoreResult }> = [];
    const needsScoring: TemplateRepresentative[] = [];
    const adaptiveHits = new Set<string>();

    for (const rep of representatives) {
      const event = eventMap.get(rep.representativeEventId);
      if (directOutcomes) {
        const score = observedOutcome(event?.message, event?.program ?? null);
        if (score && score.it_security === 0 && rep.eventIds.every(id => {
          if (id === rep.representativeEventId) return true;
          const sibling = eventMap.get(id);
          const other = observedOutcome(sibling?.message, sibling?.program ?? null);
          return other && CRITERIA.every(c => score[c.slug] === other[c.slug]);
        })) {
          direct.push({ rep, score });
          continue;
        }
      }
      const severity = String(event?.severity ?? '').toLowerCase();

      if (opt.severity_filter_enabled && severity && skipSeverities.has(severity)) {
        if (quotaOnly) needsScoring.push(rep);
        else severitySkipped.push({ rep, score: emptyScoreResult(opt.severity_default_score) });
        continue;
      }

      // Honor explicit exclusions first. An old model score in the template
      // cache must not override a newly verified status or affect other rows.
      if (guardedForward && !esSystemIds.has(event?.system_id)) {
        const status = readOmfwd(event);
        if (status && rep.eventIds.every(id => {
          const other = readOmfwd(eventMap.get(id));
          return other?.action === status.action && other.state === status.state;
        })) {
          direct.push({ rep, score: { ...emptyScoreResult(), operational_risk: status.state === 'suspended' ? 0.2 : 0 } });
          continue;
        }
      }

      const meta = templateMeta.get(rep.templateId);
      if (meta?.last_scored_at) {
        const ageMs = now - new Date(meta.last_scored_at).getTime();
        // A high prior score or a new extreme requires a new assessment.
        const covered = rep.exactDuration ? maxScore(meta.cached_scores) === 0 : !rep.peak ||
          (maxScore(meta.cached_scores) < 0.2 && coversPeak(meta.cached_scores, rep.peak)) ||
          (maxScore(meta.cached_scores) === 0 && priorZeroCovers(meta.cached_scores, rep.peak, now, cacheTtlMs));
        if (covered && ageMs >= 0 && ageMs < cacheTtlMs) {
          if (opt.score_cache_enabled) {
            cacheHits.push({ rep, score: meta.cached_scores });
            continue;
          }
          // Never suppress indefinitely or fabricate a zero score from a low mean.
          if (opt.low_score_auto_skip_enabled && meta.score_count >= opt.low_score_min_scorings &&
              meta.avg_max_score !== null && meta.avg_max_score < opt.low_score_threshold &&
              maxScore(meta.cached_scores) < opt.low_score_threshold) {
            lowScoreSkipped.push({ rep, score: meta.cached_scores });
            continue;
          }
        }
      }

      // Never overwrite existing assessment evidence or extrapolate a
      // decision across several rows in one transaction. A probe is paid.
      const metric = metrics.get(rep.representativeEventId);
      if (!probePending && rep.eventIds.length === 1 && !meta && metric && !repeatedMetrics.has(metric.key) &&
          adaptive?.covers(metric, now, cacheTtlMs)) {
        cacheHits.push({rep,score:emptyScoreResult()});
        adaptiveHits.add(rep.representativeEventId);
        continue;
      }
      needsScoring.push(rep);
    }

    // Prefer a natural cache miss after cooldown. If the entire page was
    // cached, re-evaluate just one eligible template to verify the provider.
    // Never send direct outcomes or severity exclusions as synthetic probes.
    if (!localOnly && probePending && !needsScoring.length) {
      const probe = cacheHits.shift() ?? lowScoreSkipped.shift();
      if (probe) needsScoring.push(probe.rep);
    }
    logger.debug(
      `[${localTimestamp()}] Token optimisation [iter ${iterations + 1}]: ${representatives.length} templates → ` +
      `${direct.length} outcomes, ${severitySkipped.length} sev-skip, ${cacheHits.length} cache, ` +
      `${lowScoreSkipped.length} low-skip, ${needsScoring.length} LLM`,
    );
    const local = [...direct, ...severitySkipped, ...cacheHits, ...lowScoreSkipped];
    return { representatives, contexts, templateMeta, now, local, direct, cacheHits, adaptiveHits, needsScoring };
  }

  // ── Main loop: keep processing until all events are scored ──
  while (true) {
    // A chunk spans at most chunkSize events per system, as in the legacy API.
    if (iterations >= maxChunks) {
      morePending = true;
      break;
    }
    // Time guard: stop if we've been running too long
    if (Date.now() - jobStart > MAX_SCORING_JOB_MS) {
      morePending = true;
      logger.info(
        `[${localTimestamp()}] Per-event scoring: time guard fired after ${iterations} iterations ` +
        `(${totalScored} events scored). Remaining events will be scored next run.`,
      );
      break;
    }

    // ── 1. Fetch unscored events per system ─────────────────
    let unscoredEvents: any[] = [];
    const fullPages = new Set<string>();

    if (idlePage) {
      // The owner may have been removed or switched to ES since selection.
      unscoredEvents = idlePage.filter(e => systemCache.has(e.system_id));
    } else if (options?.systemId) {
      const sys = allSystems[0];
      const es = sys ? getEventSource(sys, db) : getDefaultEventSource(db);
      unscoredEvents = await es.getUnscoredEvents(options.systemId, chunkSize);
      if (unscoredEvents.length === chunkSize) fullPages.add(options.systemId);
    } else {
      for (const sys of allSystems) {
        if (!sys) continue;
        const es = getEventSource(sys, db);
        const batch = await es.getUnscoredEvents(sys.id, chunkSize, recentStarts.get(sys.id), retries?.excluded(sys.id));
        if (batch.length === chunkSize) fullPages.add(sys.id);
        unscoredEvents.push(...batch);
      }
    }

    if (unscoredEvents.length === 0) break; // All events scored

    const fetchedCount = unscoredEvents.length;
    if (esSystemIds.size) {
      unscoredEvents = unscoredEvents.filter(e => !esSystemIds.has(e.system_id) || supportsExternalId(e.id));
      const unsupported = fetchedCount - unscoredEvents.length;
      if (unsupported) {
        totalErrors += unsupported;
        morePending = true;
        logger.error('Scoring deferred for unsupported ES event IDs', {count:unsupported});
        if (!unscoredEvents.length) break;
      }
    }
    // event_scores still uses a global event_id. Refuse ambiguous ES IDs
    // rather than applying another source's result to both records.
    const seenIds = new Set<string>();
    const collisions = new Set<string>();
    for (const event of unscoredEvents) {
      if (seenIds.has(event.id)) collisions.add(event.id);
      seenIds.add(event.id);
    }
    for (const id of await unavailableIds(db, serializeTargets(unscoredEvents, esSystemIds), true)) {
      collisions.add(id);
    }
    if (collisions.size) {
      totalErrors += collisions.size;
      morePending = true;
      logger.error('Scoring deferred for ambiguous or stale event IDs', { count: collisions.size });
      unscoredEvents = unscoredEvents.filter(e => !collisions.has(e.id));
      if (unscoredEvents.length === 0) break;
    }
    const batchKey = createHash('sha256').update(JSON.stringify(
      unscoredEvents.map(e => [e.system_id, e.id]),
    )).digest('hex');
    if (batchKey === previousBatch) {
      // Even a connector that keeps returning an unchanged page must yield.
      morePending = true;
      totalErrors++;
      break;
    }
    previousBatch = batchKey;

    // ── 1b. Exclude normal-behavior events ──────────────────
    // A page can start minutes after the previous one. An unlocked match
    // only nominates candidates. Never mark it complete on that basis.
    const normalTemplates = await loadNormalBehaviorTemplates(db, options?.systemId);
    if (normalTemplates.length > 0) {
      const { excluded } = filterNormalBehaviorEvents(unscoredEvents, normalTemplates);
      if (excluded.length > 0) {
        const confirmed = await publicationSnapshot(db, trx => publishNormalSkips(trx, excluded, esSystemIds));
        logger.debug(`[${localTimestamp()}] Per-event scoring: ${confirmed.size} events excluded as normal behavior`);
        if (quotaOnly) localPageStats.quota_excluded += confirmed.size;
        // Stale matches return to this same page, in their original order.
        unscoredEvents = unscoredEvents.filter(e => !confirmed.has(e.id));
      }
    }

    if (unscoredEvents.length === 0) {
      // Only non-scorable events in this chunk — loop to check for more
      iterations++;
      if (totalErrors || fetchedCount < chunkSize) break;
      continue;
    }

    // ── 2. Dedup / template extraction ──────────────────────
    if (groupLocalGet === undefined && groupConnections && Number.isFinite(opt.score_cache_ttl_minutes) &&
        opt.message_max_length >= 128 && !(opt.severity_filter_enabled && opt.severity_skip_levels?.some(
          s => s.toLowerCase() === 'info')) &&
        unscoredEvents.some(e => isAccessCandidate(e, opt.message_max_length >= 512))) {
      groupLocalGet = (await loadScorePolicy(db)).mode === 'guarded';
    }
    if (guardedForward === undefined && directOutcomes && !customPrompts.metaSystemPrompt && !customPrompts.ragSystemPrompt &&
        unscoredEvents.some(e => e.program === 'rsyslogd' && !esSystemIds.has(e.system_id) && readOmfwd(e))) {
      guardedForward = groupLocalGet ?? ((await loadScorePolicy(db)).mode === 'guarded');
    }
    metrics.clear();
    repeatedMetrics.clear();
    if (adaptive && measurementSources.size && measurementMode !== false) {
      const seen = new Set<string>();
      for (const event of unscoredEvents) {
        if (!measurementSources.has(event.system_id + '/' + event.log_source_id) ||
            !(event.message.startsWith('Native radio timing: ') || event.message.endsWith('ms.'))) continue;
        const owner = systemCache.get(event.system_id)?.bySource.get(event.log_source_id);
        if (!owner || filterText(event.message,privacyConfig) !== event.message) continue;
        const metric = metricObservation(event,owner.context);
        if (!metric) continue;
        if (seen.has(metric.key)) repeatedMetrics.add(metric.key);
        seen.add(metric.key);
        metrics.set(event.id, metric);
      }
    }
    if (measurementMode === undefined && measurementSources.size && (metrics.size || unscoredEvents.some(eligibleMeasurement))) {
      measurementMode = groupLocalGet ?? guardedForward ?? ((await loadScorePolicy(db)).mode === 'guarded');
    }
    if (!measurementMode) metrics.clear();
    const groups = groupTemplateEvents(unscoredEvents, normalizeSql, groupConnections, esSystemIds,
      groupLocalGet, !!groupLocalGet && opt.message_max_length >= 512, measurementMode ? eligibleMeasurement : undefined);
    const eventMap = new Map(unscoredEvents.map((e: any) => [e.id, e]));
    const expand = (results: Array<{ rep: TemplateRepresentative; score: ScoreResult }>) => {
      const writes: Array<{ eventId: string; scores: ScoreResult }> = [];
      const markers: ScoreTarget[] = [];
      for (const { rep, score } of results) {
        for (const id of rep.eventIds) {
          const event = eventMap.get(id);
          if (!event || event.system_id !== rep.systemId) return undefined;
          let assessed = directOutcomes ? calibratedOutcome(event.message, score, event.program ?? null) : score;
          if (directOutcomes && !customPrompts.metaSystemPrompt && event.message?.includes('restarted') &&
              !(opt.severity_filter_enabled && opt.severity_skip_levels?.some(
                level => level.toLowerCase() === String(event.severity ?? '').toLowerCase()))) {
            assessed = withRestartEvidence(event.message, assessed);
          }
          writes.push({ eventId: id, scores: assessed });
          markers.push(event);
        }
      }
      return { writes, markers };
    };

    const omittedNotes = new Set<string>();
    const omitAcknowledged = (batch: TemplateRepresentative[], skipped: Set<string>) =>
      batch.flatMap(rep => {
        const eventIds = rep.eventIds.filter(id => !skipped.has(id));
        if (!eventIds.length) return [];
        const first = eventIds[0];
        return [{ ...rep, eventIds, occurrenceCount: eventIds.length,
          ...(rep.peak ? accountingRepresentative(eventIds.map(id => eventMap.get(id))) :
            { representativeEventId: first, representativeMessage: eventMap.get(first).message }) }];
      });

    // A bounded page of local PG events can link templates and publish
    // immediate decisions in the same transaction. ES pages, recovery probes,
    // manual work and large scans keep the independent commit path.
    const combine = (localOnly || (scheduled && unscoredEvents.every(e => !esSystemIds.has(e.system_id)))) &&
      opt.score_cache_enabled && !probePending && groups.length <= TEMPLATE_BATCH && unscoredEvents.length <= 1000;
    let plan: Awaited<ReturnType<typeof classify>>;
    const beforeLocal = totalScored;
    let localSkipped = new Set<string>();
    if (combine) {
      const started = performance.now();
      let attempts = 0;
      try {
        const result = await publicationSnapshot(db, async trx => {
          if (attempts++) {
            if (localOnly) localPageStats.retries++;
            else localPageStats.regular_retries++;
          }
          const inserted = new Set<string>();
          const reserved = await reserveLocalPage(trx, groups, inserted);
          const next = await classify(trx, reserved, eventMap);
          const prepared = expand(next.local);
          if (!prepared) throw new Error('Event ownership or status changed');
          const written = await publishLocalPage(trx, unscoredEvents, reserved, prepared.writes, localOnly);
          return { next, written, inserted };
        });
        plan = result.next;
        // Only the winning snapshot is visible to the vector worker. An
        // in-transaction notification could be consumed before the INSERT.
        for (const rep of plan.representatives) {
          queueVector('template', rep.templateId, result.inserted.has(rep.templateId));
        }
        const { marked, skipped, saved, changed } = result.written;
        localSkipped = skipped;
        totalScored += marked;
        forgetPriority(skipped);
        for (const item of plan.local) forgetPriority(item.rep.eventIds);
        const elapsed = Math.round(performance.now() - started);
        if (localOnly) {
          localPageStats.committed++;
          localPageStats.linked += unscoredEvents.length;
          localPageStats.marked += marked;
          localPageStats.acknowledged += skipped.size;
          localPageStats.unscored += unscoredEvents.length - marked - skipped.size;
          localPageStats.publication_ms += elapsed;
          localPageStats.longest_ms = Math.max(localPageStats.longest_ms, elapsed);
          for (const { rep } of plan.cacheHits) {
            for (const id of rep.eventIds) if (!skipped.has(id)) localPageStats.cache_marked++;
          }
        } else {
          localPageStats.regular_combined_pages++;
          localPageStats.regular_combined_events += unscoredEvents.length;
          localPageStats.regular_link_changes += changed;
          localPageStats.regular_saved_updates += saved;
          localPageStats.regular_acknowledged += skipped.size;
          localPageStats.regular_publication_ms += elapsed;
          localPageStats.regular_longest_ms = Math.max(localPageStats.regular_longest_ms, elapsed);
        }
        if (skipped.size) {
          // An ACK after selection must not create a paid request or occupy
          // a position on the invoice. Choose the first remaining sibling.
          plan.needsScoring = omitAcknowledged(plan.needsScoring, skipped);
        }
      } catch (err) {
        if (localOnly) localPageStats.aborted++;
        else localPageStats.regular_aborted++;
        logger.error('Local template and score write failed:', err);
        totalErrors += unscoredEvents.length;
        morePending = true;
        break;
      }
    } else {
      plan = await classify(db, await linkTemplateGroups(db, groups, esSystemIds), eventMap);
    }
    const { representatives, contexts, templateMeta, now, local, needsScoring } = plan;
    const recovering = probePending;
    if (needsScoring.length) probePending = false;

    // Publish completed groups immediately. A slow or failing sender must not
    // keep cache hits and other completed requests invisible to the next worker.
    const publish = async (groups: Array<{ rep: TemplateRepresentative; score: ScoreResult }>,
                           updateCache: boolean, original = false): Promise<boolean> => {
      if (!groups.length) return true;
      const prepared = expand(groups);
      if (!prepared) { totalErrors++; return false; }
      const { writes, markers } = prepared;
      if (!writes.length) {
        totalErrors += groups.length;
        return false;
      }
      let acknowledged: Set<string>;
      try {
        // Never expose a completed event with missing criteria. This also
        // commits valid zero scores without requiring any event_scores rows.
        acknowledged = await publicationSnapshot(db, async trx => {
          await lockScoreOwners(trx, markers.map(event => event.system_id), esSystemIds);
          const skipped = await markEventsScored(trx, markers, esSystemIds);
          await writeBulkEventScores(trx, skipped.size ? writes.filter(w => !skipped.has(w.eventId)) : writes);
          return skipped;
        });
      } catch (err) {
        logger.error('Bulk event score write failed:', err);
        totalErrors += writes.length;
        return false;
      }
      if (!updateCache) localSkipped = acknowledged;
      if (original && adaptive && metrics.size) {
        for (const {rep,score} of groups) {
          const metric = metrics.get(rep.representativeEventId);
          if (!metric || rep.eventIds.length !== 1 || omittedNotes.has(rep.templateId) ||
              acknowledged.has(rep.representativeEventId)) continue;
          localPageStats.adaptive_reviewed++;
          if (adaptive.observe(metric,score,Date.now())) localPageStats.adaptive_learned++;
          if (maxScore(score)>0) localPageStats.adaptive_blocked++;
        }
      }
      totalScored += writes.length - acknowledged.size;
      for (const item of groups) forgetPriority(item.rep.eventIds);
      if (updateCache && writes.length > acknowledged.size) {
        try {
          const fresh = new Map<string, ScoreResult>();
          for (const { rep, score } of groups) {
            if (omittedNotes.has(rep.templateId)) continue;
            if (rep.peak) {
              // Do not keep the peak of an observation withdrawn during the request.
              if (!rep.eventIds.some(id => acknowledged.has(id))) {
                const prior = templateMeta.get(rep.templateId);
                const history = prior?.last_scored_at && maxScore(score) === 0 && maxScore(prior.cached_scores) === 0
                  ? retainZeroPeaks(prior.cached_scores, +new Date(prior.last_scored_at), rep.peak,
                      Date.now(), opt.score_cache_ttl_minutes * 60_000) : [];
                const measured = { ...score, _accounting: rep.peak, ...(history.length ? { _priorPeaks: history } : {}) };
                fresh.set(rep.templateId, measured);
              }
            } else if (!acknowledged.size || rep.eventIds.some(id => !acknowledged.has(id))) fresh.set(rep.templateId, score);
          }
          await batchUpdateTemplateCache(db, fresh, templateMeta, contexts);
        } catch (err) {
          logger.warn(`[${localTimestamp()}] Batch template cache update failed:`, err);
        }
      }
      return true;
    };
    let writable = combine || await publish(local, false);
    if (writable) {
      // Count committed outcomes, not group lookups or pre-publication
      // candidates. Never count exclusions or late ACKs as model savings.
      const recordLocal = (items: typeof local, cache: boolean) => {
        for (const {rep} of items) for (const id of rep.eventIds) {
          if (localSkipped.has(id)) continue;
          if (cache) {
            localPageStats.cache_published++;
            if (plan.adaptiveHits.has(id)) {
              adaptive!.used(metrics.get(id)!);
              localPageStats.adaptive_published++;
            }
            if (rep.peak || rep.exactDuration || plan.adaptiveHits.has(id)) localPageStats.numeric_cache_published++;
          } else localPageStats.direct_published++;
          if (quotaOnly) {
            if (cache) localPageStats.quota_cache++;
            else localPageStats.quota_direct++;
            if (Date.parse(eventMap.get(id)?.timestamp) < jobStart - 900_000) localPageStats.quota_older++;
          }
        }
      };
      recordLocal(plan.cacheHits,true);
      recordLocal(plan.direct,false);
    }
    if (quotaOnly) {
      // No batch planning, deadlines, dispatch, provider state transitions
      // or retries. Only the regular pass ever consumes a model miss.
      if (writable) for (const rep of needsScoring) localPageStats.quota_linked_pending += rep.eventIds.length;
      totalTemplates += representatives.length;
      iterations++;
      break;
    }
    if (!localOnly) {
      localPageStats.regular_pages++;
      localPageStats.regular_events += unscoredEvents.length;
      localPageStats.regular_local_marks += totalScored - beforeLocal;
    } else if (!combine) {
      localPageStats.fallback_pages++;
      localPageStats.fallback_events += unscoredEvents.length;
    }
    if (writable && retries?.size) retries.clear(local.map(item => item.rep));
    let expired = false;

    // Local scans report only a deadline. A normal leader tick will reload
    // configuration, reselect the rows, and validate ownership and cache.
    // Fill a request within one system before splitting batches. Round-robin
    // across systems so a noisy sender cannot monopolize the first pass.
    const batches = new Map<string, TemplateRepresentative[]>();
    for (const rep of needsScoring) {
      if (!rep.systemId) { totalErrors++; continue; }
      const group = batches.get(rep.systemId);
      if (group) group.push(rep);
      else batches.set(rep.systemId, [rep]);
    }
    if (localOnly || (scheduled && options?.batchLive && !recovering)) {
      // Query the retry book read-only on local scans. In particular do not
      // reconcile it against the local scan's partial set of senders.
      const book = scoringRetries(db);
      for (const [id, group] of batches) {
        if (!writable || totalErrors || esSystemIds.has(id) || fullPages.has(id) ||
            book.senderWaiting(id, now) || group.some(r => book.has(r.templateId))) continue;
        // Do not defer any inputs needed by an outstanding live window.
        // Use a strict comparison to cover sub-millisecond partition keys.
        const end = liveEnds.get(id);
        if (end !== undefined && group.some(r => r.eventIds.some(key =>
          !(Date.parse(eventMap.get(key)?.timestamp) > end)))) continue;
        const due = liveBatchDeadline(group, eventMap, batchSize, now);
        // A normal tick can absorb nearby deadlines into the same pass.
        if (!localOnly && due <= now + 5_000) continue;
        batchWakeAt = Math.min(batchWakeAt ?? Infinity, due);
        batches.delete(id);
      }
    }
    if (localOnly) {
      totalTemplates += representatives.length;
      iterations++;
      break;
    }
    if (sliced && !focused && batchSize >= 4) {
      for (const [id, group] of batches) {
        batches.set(id, mixByAge(group, eid => Date.parse(eventMap.get(eid)?.timestamp), now, recentStarts.get(id),
          scheduled ? eid => reviewPriority(eventMap.get(eid)) : undefined));
      }
    }
    for (const id of deferred) if (!batches.has(id)) deferred.delete(id);
    const after = sliced && !focused ? lastSystem.get(db) : undefined;
    if (after && batches.has(after)) {
      for (const [id, group] of [...batches]) {
        batches.delete(id);
        batches.set(id, group);
        if (id === after) break;
      }
    }
    const pages = new Map<string, TemplateRepresentative[][]>();
    if (retries?.size) {
      for (const [systemId, group] of batches) {
        if (retries.senderWaiting(systemId)) {
          batches.delete(systemId);
          morePending = true;
          continue;
        }
        if (!group.some(rep => retries.has(rep.templateId))) continue;
        const ready = retries.pages(group, batchSize);
        if (!ready.length) batches.delete(systemId);
        else pages.set(systemId, ready);
      }
    }
    for (let i = 0; batches.size && writable && !expired && !llmPaused; i += batchSize) {
      for (const [systemId, group] of batches) {
        if (llmPaused || !writable) break;
        // Finish an in-flight request, then yield even within a huge page.
        const elapsedMs = Date.now() - jobStart;
        // If cache preparation used the slice, still permit one request before
        // yielding. Never start a new request after the hard ten-minute guard.
        // Yield at a request boundary when fresh priority work arrived
        // outside this page. Never cancel a paid request or consume another
        // sender's retry. Rotation and the ordinary backlog timer are retained.
        const urgentTurn=scheduled && !focused && attempted && elapsedMs>=4000 &&
          prioritySelection(Date.now()).some(id=>!eventMap.has(id));
        if (elapsedMs >= MAX_SCORING_JOB_MS || (attempted && elapsedMs >= passMs) || urgentTurn) {
          expired = true;
          break;
        }
        const ready = pages.get(systemId);
        let systemBatch = ready ? ready[i / batchSize] : group.slice(i, i + batchSize);
        if (ready ? i / batchSize + 1 >= ready.length : i + batchSize >= group.length) batches.delete(systemId);
        // Refill a short historical tail from the next already-budgeted
        // page. The scheduler retries full pages via morePending. Never
        // postpone the same system twice, read ahead or hold event data.
        // Split retries can produce short pages in the middle of the group.
        if (!ready && (scheduled || iterations + 1 < maxChunks) && !totalErrors &&
            fullPages.has(systemId) && !esSystemIds.has(systemId) && !deferred.has(systemId) &&
            canPackHistoricalTail(systemBatch, batchSize, chunkSize,
              eid => Date.parse(eventMap.get(eid)?.timestamp), now, liveStarts.get(systemId))) {
          deferred.add(systemId);
          continue;
        }
        // A previous request can take seconds. Refresh membership before
        // dispatch, even on a fallback page. Keep provider positions and
        // accounting in the same order. Publication checks once again.
        if (scheduled && (attempted || !combine)) {
          const candidates = systemBatch.flatMap(rep => rep.eventIds.map(id => eventMap.get(id)));
          const input = serializeTargets(candidates, esSystemIds);
          const changed = await unavailableIds(db, input, false);
          if (changed.length) {
            const skipped = new Set(changed);
            const blocked = candidates.filter(e => skipped.has(e.id));
            if ((await unavailableIds(db, serializeTargets(blocked, esSystemIds), false, true)).length) {
              logger.warn('Scheduled request deferred after ownership or status change', { count: skipped.size });
              totalErrors += skipped.size;
              writable = false;
              break;
            }
            const previous = systemBatch.length;
            systemBatch = omitAcknowledged(systemBatch, skipped);
            localPageStats.removed_before_dispatch += skipped.size;
            localPageStats.templates_removed_before_dispatch += previous - systemBatch.length;
            if (!systemBatch.length) continue;
          }
        }
        attempted = true;
        if (sliced && !focused) lastSystem.set(db, systemId);

        let requestStartedAtMs: number | undefined;
        let invalidPaidBatch = false;
        const recordUsage = async (usage: LlmUsageInfo): Promise<boolean> => {
          totalTokenInput += usage.token_input;
          totalTokenOutput += usage.token_output;
          // Usage is incurred even if validation or score publication fails.
          // Commit it separately before either operation. Do not issue more
          // paid requests after a failed usage write.
          try {
            const recorded = await db('llm_usage').insert({
              id: uuidv4(), run_type: 'per_event', model: usage.model || null,
              system_id: db.raw('(SELECT id FROM monitored_systems WHERE id=?)', [systemId]),
              event_count: systemBatch.reduce((n, rep) => n + rep.eventIds.length, 0),
              token_input: usage.token_input, token_output: usage.token_output,
              request_count: usage.request_count,
              cost_estimate: usage.model
                ? estimateCost(usage.token_input, usage.token_output, usage.model, usage.token_cached ?? 0, true)
                : null,
            }).returning('id');
            if (recorded.length !== 1) throw new Error('Usage row was not persisted');
          } catch (err) {
            logger.error('Could not record usage. Stopping event scoring.', err);
            totalErrors += systemBatch.length;
            writable = false;
            return false;
          }
          return true;
        };
        try {
          const cached = systemCache.get(systemId)!;

          const scope = sourceScope(cached.sourceById,
            systemBatch.map(r => eventMap.get(r.representativeEventId)?.log_source_id),
            value => filterText(value, privacyConfig));
          // A decision made without the whole note must not pollute future
          // batches that can fit it. Still retain the assessment of this event.
          const omitted = new Set(scope.entries.filter(e => e.omitted).map(e => e.ref));
          const eventsForLlm = systemBatch.map((r, index) => {
            if (omitted.has(scope.refs[index] ?? '')) omittedNotes.add(r.templateId);
            const event = eventMap.get(r.representativeEventId);
            const raw = {
              message: r.representativeMessage,
              severity: event?.severity,
              host: event?.host,
              source_ip: event?.source_ip,
              program: event?.program,
            };
            const filtered = filterEventForLlm(raw, privacyConfig);
            if ((r.peak || metrics.has(r.representativeEventId)) &&
                (raw.message !== filtered.message || filtered.message.length > opt.message_max_length))
              omittedNotes.add(r.templateId);
            const message = truncateMessage(filtered.message, opt.message_max_length);
            return { ...filtered, message };
          });

          // The concurrent window worker may have exhausted the shared quota
          // since this scoring chunk began. Finish already accepted writes only.
          if (isLlmPaused(await getLlmHealth(db))) {
            llmPaused = true;
            break;
          }
          requestStartedAtMs = Date.now();
          if (ready) retries?.requestStarted(systemBatch[0], ready[i / batchSize + 1]?.[0]);
          localPageStats.sent_groups += systemBatch.length;
          for (const rep of systemBatch) {
            localPageStats.sent_events += rep.eventIds.length;
            if (rep.peak || rep.exactDuration) {
              localPageStats.sent_numeric_groups++;
              localPageStats.sent_numeric_events += rep.eventIds.length;
            }
          }
          const { scores, usage } = await scoringAdapter.scoreEvents(
            eventsForLlm,
            cached.description,
            scope.entries.map(s => s.label),
            {
              sourceScope: scope,
              systemPrompt: effectiveScoringPrompt,
              modelOverride: taskModels.scoring_model || undefined,
              reasoningEffortOverride: taskModels.scoring_reasoning_effort
                ? parseReasoningEffort(taskModels.scoring_reasoning_effort)
                : undefined,
            },
          );

          if (!await recordUsage(usage)) break;

          // Positional results can be shifted by a missing item. Retry the
          // whole ambiguous batch later instead of scoring the wrong event.
          if (scores.length !== systemBatch.length || !systemBatch.every((_, j) => completeScore(scores[j]))) {
            invalidPaidBatch = usage.token_input > 0 || usage.token_output > 0;
            throw new Error('Incomplete or invalid per-event score batch');
          }
          retries?.clear(systemBatch);
          await recordLlmSuccess(db, requestStartedAtMs);
          writable = await publish(systemBatch.map((rep, j) => ({ rep, score: scores[j] })), true,
            usage.request_count > 0 && usage.token_input > 0 && usage.token_output > 0);
          if (writable && !batches.has(systemId)) deferred.delete(systemId);
        } catch (err) {
          // A provider can return usage with unusable or incomplete text.
          const charged = billedUsage(err);
          const saved = !charged || await recordUsage(charged);
          const classified = classifyLlmException(err);
          logger.error(
            `[${localTimestamp()}] Per-event scoring error for system ${systemId} (${classified.kind}): ${classified.message}`,
          );
          if (saved) totalErrors += systemBatch.length;
          if (shouldPausePipeline(classified.kind)) {
            await recordLlmFailure(db, classified, requestStartedAtMs);
            llmPaused = true;
            break;
          }
          if (!saved) break;
          if (retries && (charged || invalidPaidBatch)) {
            // Nothing was published. Preserve all original records and stop
            // this sender for the current pass, without stopping other systems.
            retries.defer(systemId, retryPolicy(systemId)!, systemBatch);
            batches.delete(systemId);
            deferred.delete(systemId);
            deferredErrors += systemBatch.length;
          }
        }
      }
    }

    totalTemplates += representatives.length;
    iterations++;

    // Incomplete responses must not immediately re-enter the same selection loop.
    if (expired || llmPaused || totalErrors > 0 || !writable) {
      morePending = true;
      break;
    }

    // If the DB returned fewer events than requested, the backlog is exhausted
    if (focused || fetchedCount < chunkSize) break;
  }

  const elapsed = Date.now() - jobStart;
  logger.debug(
    `[${localTimestamp()}] Per-event scoring complete in ${elapsed}ms: scored=${totalScored}, ` +
    `templates=${totalTemplates}, errors=${totalErrors}, iterations=${iterations}, ` +
    `tokens=${totalTokenInput + totalTokenOutput}`,
  );

  return { scored: totalScored, templates: totalTemplates, errors: totalErrors, llmPaused, morePending,
    ...(batchWakeAt !== undefined ? { batchWakeAt } : {}),
    ...(deferredErrors ? { deferredErrors } : {}) };
}

/**
 * Bulk-write non-zero event scores. Generates all rows for all events×criteria
 * in one pass, then flushes in chunked multi-row INSERTs (PG max ~6500 params).
 */
async function writeBulkEventScores(
  db: Knex,
  entries: Array<{ eventId: string; scores: ScoreResult }>,
): Promise<void> {
  if (entries.length === 0) return;

  const allRows: Array<[string, string, number, number, string]> = [];
  for (const { eventId, scores } of entries) {
    for (const c of CRITERIA) {
      const score = Number((scores as any)[c.slug]) || 0;
      if (score > 0) {
        allRows.push([uuidv4(), eventId, c.id, score, 'event']);
      }
    }
  }

  if (allRows.length === 0) return;

  const PARAMS_PER_ROW = 5;
  const MAX_PARAMS = 6000;
  const CHUNK = Math.floor(MAX_PARAMS / PARAMS_PER_ROW);

  for (let i = 0; i < allRows.length; i += CHUNK) {
    const chunk = allRows.slice(i, i + CHUNK);
    const placeholders = chunk.map(() => '(?, ?, ?, ?, ?)').join(', ');
    const values = chunk.flatMap((r) => r);
    const inserted = await db.raw(`
      INSERT INTO event_scores (id, event_id, criterion_id, score, score_type)
      VALUES ${placeholders}
    `, values);
    if (inserted.rowCount !== chunk.length) throw new Error('Incomplete event scores');
  }
}

/**
 * Batch-update template cache columns (last_scored_at, cached_scores, etc.)
 * in a single UPDATE ... FROM (VALUES ...) statement instead of per-template UPDATEs.
 */
async function batchUpdateTemplateCache(
  db: Knex,
  freshScores: Map<string, ScoreResult>,
  templateMeta: Map<string, { score_count: number; avg_max_score: number | null }>,
  contexts: ReadonlyMap<string, { context: string }>,
): Promise<void> {
  if (freshScores.size === 0) return;

  const nowIso = new Date().toISOString();
  const rows: Array<[string, string, string, number, number]> = [];

  for (const [templateId, scoreResult] of freshScores) {
    const ms = maxScore(scoreResult);
    const meta = templateMeta.get(templateId);
    const prevCount = meta?.score_count ?? 0;
    const prevAvg = meta?.avg_max_score ?? 0;
    const newCount = prevCount + 1;
    const newAvg = (prevAvg * prevCount + ms) / newCount;

    rows.push([
      templateId,
      nowIso,
      JSON.stringify({ ...scoreResult, _context: contexts.get(templateId)!.context }),
      newCount,
      Number(newAvg.toFixed(4)),
    ]);
  }

  const PARAMS_PER_ROW = 5;
  const MAX_PARAMS = 6000;
  const CHUNK = Math.floor(MAX_PARAMS / PARAMS_PER_ROW);

  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const placeholders = chunk.map(() => '(?::uuid, ?::timestamptz, ?::jsonb, ?::int, ?::numeric)').join(', ');
    const values = chunk.flatMap((r) => r);
    await db.raw(`
      UPDATE message_templates AS mt
      SET last_scored_at = v.last_scored_at,
          cached_scores  = v.cached_scores,
          score_count    = v.score_count,
          avg_max_score  = v.avg_max_score
      FROM (VALUES ${placeholders})
        AS v(id, last_scored_at, cached_scores, score_count, avg_max_score)
      WHERE mt.id = v.id
    `, values);
  }
}

type ScoreTarget = { id: string; system_id: string; timestamp: string };

// ACK can commit between the ownership check and UPDATE, aborting a
// repeatable-read transaction. Retry an explicitly aborted transaction
// once on a fresh snapshot. The provider call and usage are outside it.
async function publicationSnapshot<T>(db: Knex, write: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
  const attempt = () => db.transaction(write, { isolationLevel: 'repeatable read' });
  try {
    return await attempt();
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) ||
        (error.code !== '40001' && error.code !== '40P01')) throw error;
    return attempt();
  }
}

// One parameter for an entire page. Never pass arbitrary ES IDs to a UUID cast.
// PG timestamps come from timestamp::text to preserve the partition key's microseconds.
// Do not cast the indexed events.id column to text. ES IDs are arbitrary
// strings and only the canonical spelling can collide with a stored PG key.
const pgTargetId = `CASE WHEN NOT t.es OR t.id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                        THEN t.id::uuid END`;
const targets = 'jsonb_to_recordset(?::jsonb) AS t(id text, system_id uuid, stamp timestamptz, es boolean, proof text)';
function serializeTargets(events: ScoreTarget[], esSystems: Set<string>, normal = false): string {
  return JSON.stringify(events.map(e => {
    const es = esSystems.has(e.system_id);
    return {id:e.id, system_id:e.system_id, stamp:e.timestamp, es,
      proof: normal && es ? externalProof(e) : undefined};
  }));
}

/**
 * event_scores has no system_id. Any additional owner, even outside this page
 * or the 7-day horizon, makes an ID unusable. Check before linking templates
 * and again in the publication transaction after the potentially long API call.
 * New ES hits need not have metadata until linked by dedup (or filtered out).
 */
async function unavailableIds(
  db: Knex, input: string, allowNewEs: boolean, ignoreAck = false,
  existing?: Map<string, { template: string | null; acknowledged: boolean }>,
): Promise<string[]> {
  const sources = `
    FROM ${targets}
    LEFT JOIN monitored_systems m ON m.id=t.system_id
    LEFT JOIN events e ON e.id=${pgTargetId}
    LEFT JOIN es_event_metadata x ON x.es_event_id=t.id`;
  const invalid = `m.id IS NULL OR COALESCE(m.event_source,'postgresql') <>
            CASE WHEN t.es THEN 'elasticsearch' ELSE 'postgresql' END
       OR (t.es AND x.system_id IS NULL AND NOT ?::boolean)
       OR (NOT t.es AND e.id IS NULL)
       OR (e.id IS NOT NULL AND (t.es OR e.system_id<>t.system_id OR e."timestamp" IS DISTINCT FROM t.stamp
           OR e.scored_at IS NOT NULL))
       OR (x.system_id IS NOT NULL AND (NOT t.es OR x.system_id<>t.system_id OR x.scored_at IS NOT NULL
           OR (x.event_timestamp IS NOT NULL AND x.event_timestamp IS DISTINCT FROM t.stamp)))
       OR (NOT ?::boolean AND (e.acknowledged_at IS NOT NULL OR x.acknowledged_at IS NOT NULL))
       OR EXISTS (SELECT FROM event_scores s WHERE s.event_id=t.id AND s.score_type='event')`;
  if (!existing) {
    const { rows } = await db.raw(`SELECT DISTINCT t.id AS unavailable_id ${sources} WHERE ${invalid}`,
      [input, allowNewEs, ignoreAck]);
    return rows.map((row: { unavailable_id: string }) => row.unavailable_id);
  }
  // On the second check retain only exceptional rows. A previous link can
  // belong to a retry, an explicit rescore or a different grouping policy.
  const { rows } = await db.raw(`
    SELECT * FROM (
      SELECT t.id AS unavailable_id, e.template_id, e.acknowledged_at IS NOT NULL AS acknowledged,
        (${invalid}) AS blocked ${sources}
    ) checked WHERE blocked OR acknowledged OR template_id IS NOT NULL
  `, [allowNewEs, ignoreAck, input]);
  const blocked: string[] = [];
  for (const row of rows) {
    if (row.blocked) blocked.push(row.unavailable_id);
    else existing.set(row.unavailable_id, { template: row.template_id, acknowledged: row.acknowledged });
  }
  return blocked;
}

/** The idle scan expects fresh rows. A scheduled scan can also revisit a
 * template without changing its link. Only count actual changes. */
async function publishLocalPage(
  trx: Knex.Transaction,
  events: ScoreTarget[],
  groups: TemplateRepresentative[],
  writes: Array<{eventId: string; scores: ScoreResult}>,
  onlyNew: boolean,
) {
  const existing = new Map<string, { template: string | null; acknowledged: boolean }>();
  const input = serializeTargets(events, new Set());
  if ((await unavailableIds(trx, input, false, true, existing)).length) {
    throw new Error('Event ownership or status changed');
  }
  const byEvent = new Map<string, string>();
  for (const group of groups) {
    for (const id of group.eventIds) byEvent.set(id, group.templateId);
  }
  const ready = new Set(writes.map(w => w.eventId));
  if (byEvent.size !== events.length || ready.size !== writes.length) throw new Error('Duplicate local target');
  const skipped = new Set<string>();
  const links = [];
  let changed = 0, saved = 0;
  for (const e of events) {
    const current = existing.get(e.id);
    const prior = current?.template ?? null;
    const tpl = byEvent.get(e.id);
    if (!tpl || (onlyNew && prior)) throw new Error('Unexpected local template link');
    if (current?.acknowledged) skipped.add(e.id);
    const mark = ready.has(e.id) && !current?.acknowledged;
    // No event write for a deferred, already linked miss. Its eligibility
    // was still checked above, including collisions outside this page.
    if (prior === tpl && !mark) continue;
    if (prior !== tpl) {
      changed++;
      if (mark) saved++;
    }
    links.push({ eid: e.id, stamp: e.timestamp, sys: e.system_id, prior, tpl, mark });
  }
  const accepted = skipped.size ? writes.filter(w => !skipped.has(w.eventId)) : writes;
  if (links.length) {
    const { rows } = await trx.raw(`
      WITH linked AS (
        UPDATE events e SET template_id=v.tpl,
          scored_at=CASE WHEN v.mark AND e.acknowledged_at IS NULL THEN now() END
        FROM jsonb_to_recordset(?::jsonb) AS v(eid uuid, stamp timestamptz, sys uuid, prior uuid, tpl uuid, mark bool)
        WHERE e.id=v.eid AND e."timestamp"=v.stamp AND v.sys IS NOT NULL AND v.tpl IS NOT NULL
          AND e.system_id IS NOT DISTINCT FROM v.sys AND e.template_id IS NOT DISTINCT FROM v.prior
          AND e.scored_at IS NULL
        RETURNING e.template_id, e.scored_at, v.prior IS DISTINCT FROM e.template_id AS changed
      ), totals AS (
        SELECT template_id, count(*)::int AS n FROM linked WHERE changed GROUP BY template_id
      ), counted AS (
        UPDATE message_templates t SET occurrence_count=t.occurrence_count+totals.n,
          last_seen_at=greatest(t.last_seen_at,now())
        FROM totals WHERE t.id=totals.template_id RETURNING totals.n
      )
      SELECT (SELECT coalesce(sum(n),0)::int FROM counted) AS linked, count(*)::int AS updated,
        count(*) FILTER (WHERE scored_at IS NOT NULL)::int AS marked
      FROM linked
    `, [JSON.stringify(links)]);
    const row = rows[0];
    if (row.linked !== changed || row.updated !== links.length || row.marked !== accepted.length) {
      throw new Error('Incomplete local template links or markers');
    }
  } else if (accepted.length) {
    throw new Error('Missing score targets');
  }
  await writeBulkEventScores(trx, accepted);
  return { marked: accepted.length, skipped, changed, saved };
}

// Lock systems first, then applicable rules, then write markers. Never hold
// those locks over an ES or model request. Retry recomputes the matches.
async function publishNormalSkips(
  trx: Knex.Transaction,
  candidates: Array<ScoreTarget & { message: string; host?: string; program?: string }>,
  esSystems: Set<string>,
): Promise<Set<string>> {
  const owners = [...new Set(candidates.map(e => e.system_id))];
  await lockScoreOwners(trx, owners, esSystems);
  const rules = await loadNormalBehaviorTemplates(trx, undefined, owners);
  const confirmed = new Set<string>();
  const pg = [];
  for (const e of candidates) {
    const rule = matchesNormalBehavior(e.message, rules, e.system_id, e.host, e.program);
    if (!rule) continue;
    if (esSystems.has(e.system_id)) confirmed.add(e.id);
    else pg.push({event:e,rule:rule.id});
  }
  // Check a single JS hit in PG first. A legacy expression may agree in
  // JS only. Retry *only* those mismatches against other JS matches, in
  // bounded pages. Do not suppress on two different half-matches.
  type Nominee = {id:string; stamp:string; sys:string; rule:string};
  const confirm = async (page:Nominee[]) => {
    const {rows}=await trx.raw(`
      SELECT e.id FROM jsonb_to_recordset(?::jsonb) AS t(id uuid, stamp timestamptz, sys uuid, rule uuid)
      JOIN events e ON e.id=t.id AND e."timestamp"=t.stamp AND e.system_id IS NOT DISTINCT FROM t.sys
      JOIN normal_behavior_templates n ON n.id=t.rule
      WHERE n.enabled AND ${excludesFromAnalysis('n')} AND (n.system_id IS NULL OR n.system_id=e.system_id) AND ${NORMAL_MATCH_SQL}
    `,[JSON.stringify(page)]);
    for (const row of rows) confirmed.add(row.id);
  };
  for (let i = 0; i < pg.length; i += 5000) {
    const page=pg.slice(i,i+5000);
    await confirm(page.map(({event:e,rule})=>({id:e.id,stamp:e.timestamp,sys:e.system_id,rule})));
    if (rules.length < 2) continue;
    let alternates:Nominee[]=[];
    for (const {event:e,rule} of page) {
      if (confirmed.has(e.id)) continue;
      for (const other of rules) {
        if (other.id===rule || !matchesNormalBehavior(e.message,[other],e.system_id,e.host,e.program)) continue;
        alternates.push({id:e.id,stamp:e.timestamp,sys:e.system_id,rule:other.id});
        if (alternates.length===5000) {
          await confirm(alternates);
          alternates=[];
          if (confirmed.has(e.id)) break;
        }
      }
    }
    if (alternates.length) await confirm(alternates);
  }
  if (confirmed.size) {
    await markEventsScored(trx, candidates.filter(e => confirmed.has(e.id)), esSystems, 'normal');
  }
  return confirmed;
}

// Caller holds lockScoreOwners for this batch.
async function markEventsScored(
  trx: Knex, events: ScoreTarget[], esSystems: Set<string>, reason: 'assessed'|'normal' = 'assessed',
): Promise<Set<string>> {
  const normal = reason === 'normal';
  const allowNewEs = normal;
  const record = normal && events.length > 0 && await normalSkipWritesEnabled(trx);
  const acknowledged = new Set<string>();
  for (let i = 0; i < events.length; i += 5000) {
    let chunk = events.slice(i, i + 5000);
    let input = serializeTargets(chunk, esSystems, normal);
    const changed = await unavailableIds(trx, input, allowNewEs);
    if (changed.length) {
      // Only an ACK may remove a row from publication. Recheck the changed
      // IDs on this same snapshot without the ACK predicate. Any additional
      // conflict (even on an ACKed row) still invalidates the transaction.
      for (const id of changed) acknowledged.add(id);
      const blocked = chunk.filter(e => acknowledged.has(e.id));
      if ((await unavailableIds(trx, serializeTargets(blocked, esSystems), allowNewEs, true)).length) {
        throw new Error('Event ownership or status changed');
      }
      chunk = chunk.filter(e => !acknowledged.has(e.id));
      if (!chunk.length) continue;
      input = serializeTargets(chunk, esSystems, normal);
    }
    const { rows } = await trx.raw(`
      WITH selected AS MATERIALIZED (SELECT * FROM ${targets}), pg_marks AS (
        UPDATE events e SET scored_at=now() FROM selected t
        -- A replay can share one timestamp across tens of thousands of IDs.
        -- Keep the PK as the lookup, and check system ownership as a residual
        -- predicate to avoid a quadratic scan on (system_id, timestamp).
        WHERE NOT t.es AND e.id=${pgTargetId} AND e."timestamp"=t.stamp
          AND t.system_id IS NOT NULL AND e.system_id IS NOT DISTINCT FROM t.system_id
          AND e.scored_at IS NULL AND e.acknowledged_at IS NULL
        RETURNING ${normal ? 'e.id,e.system_id,e.timestamp,e.scored_at' : '1'}
      ), es_marks AS (
        INSERT INTO es_event_metadata AS x (system_id,es_event_id,event_timestamp,scored_at)
        SELECT system_id,id,stamp,now() FROM selected WHERE es
        ON CONFLICT (system_id,es_event_id) DO UPDATE
        SET scored_at=EXCLUDED.scored_at, event_timestamp=COALESCE(x.event_timestamp,EXCLUDED.event_timestamp)
        WHERE x.scored_at IS NULL AND x.acknowledged_at IS NULL
        RETURNING ${normal ? 'x.es_event_id,x.system_id,x.event_timestamp,x.scored_at' : '1'}
      )
      ${record ? recordNormalSkips :
        'SELECT ((SELECT count(*) FROM pg_marks)+(SELECT count(*) FROM es_marks))::int AS marked'}
    `, [input]);
    if (rows[0].marked !== chunk.length) throw new Error('Incomplete event score markers');
  }
  return acknowledged;
}
