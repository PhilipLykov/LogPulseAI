import { excludesFromAnalysis } from '../pipeline/normalBehavior.js';
import { v4 as uuidv4, v5 as uuidv5 } from 'uuid';
import type { Knex } from 'knex';
import type { FastifyRequest } from 'fastify';
import { getActorName } from '../../middleware/audit.js';
import { CRITERIA } from '../../types/index.js';
import { logger } from '../../config/logger.js';
import { getEventSource } from '../../services/eventSourceFactory.js';
import type { LlmAdapter } from '../llm/adapter.js';
import { getLlmHealth, isLlmPaused } from '../llm/llmCircuit.js';
import { isLlmRequestError } from '../llm/llmErrors.js';
import { metaAnalyzeWindow, WindowNotReadyError, WindowRulesChangedError } from '../pipeline/metaAnalyze.js';
import { filterNormalBehaviorEvents, loadNormalBehaviorTemplates, NOT_NORMAL_SQL } from '../pipeline/normalBehavior.js';

const resource = 'manual_report';
const started = 'manual_report_started';
const joined = 'manual_report_joined';
const finished = 'manual_report_finished';
const timeoutSeconds = 15 * 60;

export function reportOwner(request: FastifyRequest) {
  if (request.currentUser?.id) return 'user:' + request.currentUser.id;
  if (request.apiKey?.id) return 'key:' + request.apiKey.id;
  return null;
}

type Period = { id: string; system_id: string; from_ts: string; to_ts: string };
type Audit = {
  resource_type: string; resource_id: string; actor: string; ip: string;
  user_id?: string; session_id?: string;
};

export function validRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
}

// A receipt is an indexed lookup, never an authorization token. Scope the
// name to the authenticated principal and the canonical system UUID. Keep
// the random report window ID independent of client input.
function receiptId(owner: string, system: string, requestId: string) {
  return uuidv5(JSON.stringify(['logpulse.manual-report.v1',owner,system,requestId]), uuidv5.URL);
}

async function receiptWindow(db: Knex, receipt: string, owner: string, system: string): Promise<string | null> {
  const a = await db('audit_log').where({id:receipt,resource_type:resource})
    .whereIn('action',[started,joined]).first('resource_id','details');
  return a?.details?.owner === owner && a.details.system_id === system ? a.resource_id : null;
}

// Only owner IDs, counts and outcome codes go into the existing immutable
// audit trail. No event text, summaries, API credentials or provider errors.
// A missing completion after a restart cannot block a system indefinitely.
export async function reserveReport(
  db: Knex, request: FastifyRequest, systemId: string,
  period: number | ((tx: Knex.Transaction) => Promise<{ reeval_window_days: number; reeval_max_events: number }>),
  requestId?: string, expectedDays?: number,
) {
  const owner = reportOwner(request);
  if (!owner) throw new Error('Missing authenticated principal');
  if (requestId !== undefined && !validRequestId(requestId)) throw new Error('Invalid report request ID');
  const id = uuidv4();
  const audit: Audit = {
    resource_type: resource, resource_id: id, actor: getActorName(request) ?? owner, ip: request.ip,
    user_id: request.currentUser?.id, session_id: request.currentSession?.id,
  };
  return db.transaction(async trx => {
    // Serialize only reservations. Do not keep a transaction or DB connection
    // open during provider requests or while waiting for scheduled scoring.
    const system = await trx('monitored_systems').where({id:systemId}).forNoKeyUpdate().first();
    if (!system) return {kind:'missing'} as const;
    const receipt = requestId && receiptId(owner,system.id,requestId);
    if (receipt) {
      const existing = await receiptWindow(trx,receipt,owner,system.id);
      if (existing) return {kind:'existing',id:existing} as const;
    }
    // Existing receipts always take precedence over newer configuration.
    // For new requests read the period under the reservation lock. A stale
    // confirmation must not start (or join) a more expensive report.
    const { reeval_window_days: days, reeval_max_events: maxEvents } = typeof period === 'number'
      ? { reeval_window_days: period, reeval_max_events: 500 }
      : await period(trx);
    if (expectedDays !== undefined && expectedDays !== days) return {kind:'period_changed'} as const;
    const details = JSON.stringify({owner,system_id:system.id});
    const current = await trx('windows as w')
      .join('audit_log as a', 'a.resource_id', trx.raw('w.id::text'))
      .where({'w.system_id':system.id,'w.trigger':'manual','a.resource_type':resource,'a.action':started})
      .whereRaw("w.created_at > now() - ? * interval '1 second'",[timeoutSeconds])
      .whereNotExists(trx('audit_log as f').select('f.id')
        .where({'f.resource_type':resource,'f.action':finished}).whereRaw('f.resource_id=a.resource_id'))
      .first('w.id','a.details', 'w.from_ts', 'w.to_ts');
    if (current) {
      if (current.details.owner !== owner) return {kind:'busy'} as const;
      if (expectedDays !== undefined &&
          new Date(current.to_ts).getTime() - new Date(current.from_ts).getTime() !== Math.round(expectedDays * 86400000)) {
        return {kind:'busy'} as const;
      }
      // Two tabs may join one running job under distinct request IDs.
      // Persist the second receipt so it also survives a lost HTTP reply.
      if (receipt) await trx('audit_log').insert({...audit,resource_id:current.id,id:receipt,action:joined,details});
      return {kind:'existing',id:current.id} as const;
    }
    const now = Date.now();
    const window: Period = { id, system_id: system.id, from_ts: new Date(now-days*86400000).toISOString(),
      to_ts: new Date(now).toISOString() };
    await trx('windows').insert({...window, trigger:'manual'});
    // Anchor the eligibility revision to the reservation, not to the end
    // of the (up to three minute) scoring wait. Never store rule contents.
    const [start] = await trx('audit_log').insert({...audit, id:receipt || uuidv4(), action:started, details})
      .returning(trx.raw(revisionSql+' AS revision',revisionBindings(window)));
    return {kind:'new', window, audit, system, maxEvents, revision:start.revision as string} as const;
  });
}

const errors = {
  pending: 'Some events have not been scored yet. Wait for scheduled scoring and try again.',
  outside_scoring_horizon: 'Some unscored events are older than the 7-day automatic scoring window. '
    + 'In Settings → Dashboard, set “Re-evaluate time window (days)” to 7 or fewer, save and run the report again. '
    + 'This setting applies to all systems. Ask an administrator if needed.',
  paused: 'The AI provider is paused. Retry after recovery.',
  external: 'The external source cannot provide a complete set of up to 10,000 events. Choose a shorter period.',
  changed: 'Eligible events changed during analysis. Retry the report.',
  expired: 'Manual report timed out. Retry the report.',
  provider: 'The AI provider could not complete the report. Retry later.',
  failed: 'The manual report could not be completed.',
};

function eligiblePg(db: Knex, window: Period) {
  return db('events as e').where('e.system_id',window.system_id)
    .where('e.timestamp','>=',window.from_ts).where('e.timestamp','<',window.to_ts)
    .whereNull('e.acknowledged_at')
    .whereRaw(NOT_NORMAL_SQL);
}

type Reservation = Extract<Awaited<ReturnType<typeof reserveReport>>, {kind:'new'}>;

// ACK and Undo commit their audit rows in the same transaction as the event
// change. Count both, so even a swap that preserves the eligible count is
// visible. A partial purge can leave the window in place. Count overlapping
// logged deletions too (inclusive deletion bounds vs. half-open reports).
// Compare applicable rules without persisting their text here.
const revisionSql = `jsonb_build_array(
  (SELECT count(*) FROM audit_log
    WHERE action IN ('event_acknowledge','event_unacknowledge','event_acknowledge_group','event_unacknowledge_group','events_bulk_delete')
      AND (details->>'system_id' IS NULL OR lower(details->>'system_id') = lower(?))
      AND CASE WHEN action='events_bulk_delete' THEN
        coalesce(nullif(details->>'from','')::timestamptz < ?::timestamptz, true)
        AND coalesce(nullif(details->>'to','')::timestamptz >= ?::timestamptz, true)
        ELSE true END),
  (SELECT jsonb_agg(jsonb_build_array(id,pattern,pattern_regex,host_pattern,program_pattern) ORDER BY id)
    FROM normal_behavior_templates WHERE enabled AND ${excludesFromAnalysis('normal_behavior_templates')} AND (system_id IS NULL OR system_id = ?))
)::text`;

function revisionBindings(w: Period) {
  return [w.system_id,w.to_ts,w.from_ts,w.system_id];
}

// Use the same test before dispatch and in the final publication statement.
// No lock or transaction is held across a model call. A timeout can admit a
// replacement job, so its predecessor must not return to a successful state.
function invalidReason(db: Knex, {window:w,revision}: Reservation) {
  return db.raw(`CASE
    WHEN EXISTS (SELECT 1 FROM audit_log WHERE resource_type=? AND resource_id=? AND action=?
      AND at <= now() - ? * interval '1 second') THEN 'expired'
    WHEN NOT EXISTS (SELECT 1 FROM windows WHERE id=? AND system_id=? AND trigger='manual'
      AND from_ts=? AND to_ts=? AND created_at > now() - ? * interval '1 second')
      OR (${revisionSql}) <> ? THEN 'changed'
    END`, [resource,w.id,started,timeoutSeconds,w.id,w.system_id,w.from_ts,w.to_ts,timeoutSeconds,
      ...revisionBindings(w),revision]);
}

async function checkReservation(db: Knex, job: Reservation): Promise<'expired'|'changed'|null> {
  const { rows } = await db.raw('SELECT ? AS reason',[invalidReason(db,job)]);
  return rows[0].reason;
}

const reportClock = {
  now: () => Date.now(),
  sleep: (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms).unref(); }),
};

async function scoringBlocker(db: Knex, w: Period, clock = reportClock) {
  // The oldest eligible unscored event determines whether waiting can help.
  // A long report period alone says nothing about the age of pending work.
  const pending = await eligiblePg(db,w).whereNull('e.scored_at').orderBy('e.timestamp').first('e.timestamp');
  if (!pending) return null;
  return new Date(pending.timestamp).getTime() < clock.now() - 7*86400000
    ? 'outside_scoring_horizon' : 'pending';
}

async function waitForScoringOutcome(db: Knex, w: Period, clock = reportClock) {
  // One producer, fixed end of period. No pool lease between checks.
  const deadline = clock.now() + 180_000;
  for (;;) {
    const blocker = await scoringBlocker(db,w,clock);
    const remaining = deadline - clock.now();
    if (blocker !== 'pending' || remaining <= 0) return blocker;
    await clock.sleep(Math.min(10_000, remaining));
  }
}

export async function waitForScoring(db: Knex, w: Period, clock = reportClock) {
  return (await waitForScoringOutcome(db,w,clock)) === null;
}

async function analyze(db: Knex, llm: LlmAdapter, job: Reservation, maxEvents: number, clock: typeof reportClock) {
  const {window:w, system} = job;
  if (isLlmPaused(await getLlmHealth(db))) return {failure:'paused'};
  const external = system.event_source === 'elasticsearch';
  let externalCount = 0;
  if (external) {
    const source = getEventSource(system,db);
    const count = await source.countEventsInTimeRange(w.system_id,w.from_ts,w.to_ts);
    if (count > 10000) return {failure:'external'};
    const rows = await source.getEventsInTimeRange(w.system_id,w.from_ts,w.to_ts,{limit:10000});
    if (rows.length!==count || new Set(rows.map(e=>e.id)).size!==count) return {failure:'external'};
    const templates = await loadNormalBehaviorTemplates(db,w.system_id);
    externalCount = filterNormalBehaviorEvents(rows,templates).filtered.filter(e=>!e.acknowledged_at).length;
  } else {
    const failure = await waitForScoringOutcome(db,w,clock);
    if (failure) return {failure:await checkReservation(db,job) ?? failure};
  }
  if (isLlmPaused(await getLlmHealth(db))) return {failure:'paused'};
  const changed = await checkReservation(db,job);
  if (changed) return {failure:changed};
  // Reading a long period can itself race an ACK, Undo or rule edit.
  // Check after refreshing provider settings, just before the real call.
  let cancelled: 'changed'|'expired'|'paused'|'failed'|null = null;
  const canDispatch = async () => {
    try {
      cancelled = isLlmPaused(await getLlmHealth(db)) ? 'paused' : await checkReservation(db,job);
    } catch {
      cancelled = 'failed';
    }
    return !cancelled;
  };
  const snapshot = await metaAnalyzeWindow(db,llm,w.id,{
    excludeAcknowledged:true,resetContext:true,historical:true,maxEvents,canDispatch,
  })
    .catch(async err => {
      if (err instanceof WindowRulesChangedError) return {failure:'changed'};
      // A late arrival or Undo can introduce old pending work after the wait.
      if (!external && err instanceof WindowNotReadyError) return {
        failure:await checkReservation(db,job) ?? await scoringBlocker(db,w,clock) ?? 'changed',
      };
      throw err;
    });
  if (cancelled) return {failure:cancelled};
  if (snapshot && 'failure' in snapshot) return snapshot;
  if (!snapshot || (external && externalCount !== snapshot.active + (snapshot.unassessed ?? 0))) return {failure:'changed'};
  const {active} = snapshot;
  const coverage = snapshot.unassessed ? {unassessed_count:snapshot.unassessed} : {};
  const rows = await db('effective_scores').where({system_id:w.system_id,window_id:w.id});
  if (active===0 && rows.length===0) return {event_count:0,...coverage};
  if (!active || rows.length!==CRITERIA.length) return {failure:'changed'};
  const scores: Record<string,{effective:number;meta:number;max_event:number}> = {};
  for (const c of CRITERIA) {
    const row = rows.find(r=>Number(r.criterion_id)===c.id);
    if (!row || [row.effective_value,row.meta_score,row.max_event_score].some(v=>
      v==null || !Number.isFinite(Number(v)) || Number(v)<0 || Number(v)>1)) return {failure:'failed'};
    scores[c.slug]={effective:Number(row.effective_value),meta:Number(row.meta_score),max_event:Number(row.max_event_score)};
  }
  return {event_count:active,scores,...coverage};
}

export async function completeReport(db:Knex, llm:LlmAdapter, job:Reservation, maxEvents:number, clock=reportClock) {
  const outcome = await analyze(db,llm,job,maxEvents,clock).catch(err=>({
    failure:err instanceof WindowNotReadyError ? 'pending' : isLlmRequestError(err) ? 'provider' : 'failed',
  }));
  // Snapshot the six numbers here. A later ACK recalculation can change the
  // materialized effective_scores, but must not change the result of this job.
  // Publish the check and result in one SQL statement. The number of events
  // comes from the evidence snapshot. Late arrivals belong to a later report.
  const details = 'failure' in outcome ? JSON.stringify(outcome) : db.raw(`(
    SELECT CASE WHEN reason IS NULL THEN ?::jsonb ELSE jsonb_build_object('failure',reason) END
    FROM (SELECT ? AS reason) checked
  )`, [JSON.stringify(outcome),invalidReason(db,job)]);
  // A lost INSERT response is ambiguous. Repeat only the completion write,
  // using one immutable key for this window, never the billable operation.
  const id = uuidv5('logpulse.manual-report.finished.v1:'+job.window.id,uuidv5.URL);
  const publish = () => db('audit_log').insert({...job.audit,id,action:finished,details})
    .onConflict('id').ignore().returning('details');
  const [record] = await publish().catch(() => publish());
  const reason = record?.details?.failure;
  if (reason) logger.warn('Manual report did not complete', {window:job.window.id,reason});
}

export async function reportStatus(db:Knex, owner:string|null, systemId:string, jobId:string) {
  if (!owner) return null;
  if (jobId.startsWith('request-')) {
    const requestId = jobId.slice('request-'.length);
    if (!validRequestId(requestId)) return null;
    const id = await receiptWindow(db,receiptId(owner,systemId,requestId),owner,systemId);
    if (!id) return null;
    jobId = id;
  }
  const records = await db('audit_log').where({resource_type:resource,resource_id:jobId})
    .select('action','details',db.raw('FLOOR(EXTRACT(EPOCH FROM (now()-at)))::int AS elapsed'));
  const start = records.find(r=>r.action===started);
  if (start?.details?.owner!==owner || start.details.system_id!==systemId) return null;
  const result = records.find(r=>r.action===finished)?.details;
  if (!result) return start.elapsed >= timeoutSeconds
    ? {status:'error',error:errors.expired}
    : {status:'processing',elapsed_seconds:Math.max(0,start.elapsed)};
  if (result.failure) return {status:'error',error:errors[result.failure as keyof typeof errors] ?? errors.failed};
  const report = await db('windows as w').join('meta_results as m','m.window_id','w.id')
    .where({'w.system_id':systemId,'w.id':jobId,'w.trigger':'manual'})
    .first('w.from_ts as window_from','w.to_ts as window_to','m.summary');
  if (!report) return null;
  return {status:'done',window_id:result.event_count ? jobId : null,...report,
    event_count:result.event_count,scores:result.scores ?? {},
    ...(result.unassessed_count ? {unassessed_count:result.unassessed_count} : {}),
    message:result.unassessed_count ? 'Mark as OK previously excluded some events from scoring. Only assessed events are included.'
      : result.event_count ? 'Manual report complete.' : 'No eligible events in this period.'};
}
