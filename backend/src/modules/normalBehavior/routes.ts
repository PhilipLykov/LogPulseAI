import type { FastifyInstance } from 'fastify';
import type { Knex } from 'knex';
import { ruleVersion as version, ruleAudit } from './ruleAudit.js';
import { Worker } from 'node:worker_threads';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../../db/index.js';
import { requireAuth } from '../../middleware/auth.js';
import { PERMISSIONS } from '../../middleware/permissions.js';
import { writeAuditLog, getActorName } from '../../middleware/audit.js';
import { localTimestamp } from '../../config/index.js';
import {
  NORMAL_MATCH_SQL,
  generateNormalPattern,
  ensureRegexPattern,
} from '../pipeline/normalBehavior.js';
import { parseAttentionPolicy } from '../attention/routes.js';
import { queueEffectiveScoreRecalc } from '../events/recalcQueue.js';
import { logger } from '../../config/logger.js';

type EventInput = {
  event_id?: string;
  event_system_id?: string;
  system_id?: string | null;
  message?: string;
  host?: string;
  program?: string;
};
type StoredEvent = {
  id: string; message: string; system_id: string;
  host: string | null; program: string | null;
};
const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);

// PG keys include a timestamp. A UUID alone need not identify one row,
// and ES can use the same spelling. Re-check the selection on each save.
async function resolveEvent(db: Knex, input: EventInput): Promise<
  { event?: StoredEvent } | { code: number; error: string }
> {
  if ([input.host,input.program,input.message].some(value =>
    value != null && (typeof value !== 'string' || value.includes('\0')))) {
    return { code: 400, error: 'Invalid example fields.' };
  }
  const { event_id, event_system_id, system_id } = input;
  if (event_id == null && event_system_id === undefined) return {};
  if (!isUuid(event_id) || (event_system_id !== undefined && !isUuid(event_system_id))
      || (system_id != null && !isUuid(system_id))) {
    return { code: 400, error: 'Invalid event or system ID.' };
  }
  const owner = (event_system_id ?? system_id)?.toLowerCase();
  if (system_id && owner !== system_id.toLowerCase()) {
    return { code: 400, error: 'Select the event’s own system or a global rule.' };
  }
  const id = event_id.toLowerCase();
  const query = db('events as e').join('monitored_systems as s', 's.id', 'e.system_id')
    .where('e.id',id).select('e.id','e.message','e.system_id','e.host','e.program','s.event_source')
    .limit(2);
  if (owner) query.where('e.system_id',owner);
  else {
    // Legacy previews can lack any system ID. Check both stores in the
    // same snapshot and keep the indexed ES identifier as plain text.
    query.select(db.raw('EXISTS (SELECT 1 FROM es_event_metadata WHERE es_event_id IN (?, ?)) AS external_id',
      [event_id,id]));
  }
  const rows = await query;
  if (!rows.length) return { code: 404, error: 'Event not found' };
  const event = rows[0];
  if (rows.length !== 1 || event.external_id) {
    return { code: 409, error: 'Ambiguous event ID. Select a unique event in its source system.' };
  }
  if (event.event_source !== 'postgresql') return { code: 404, error: 'Event not found' };
  if ((input.host != null && input.host !== event.host) ||
      (input.program != null && input.program !== event.program) ||
      (input.message != null && input.message !== event.message)) {
    return { code: 409, error: 'Event details changed. Select the event again.' };
  }
  return { event };
}

// Both JavaScript scoring and PostgreSQL queries must be able to use the rule.
// Syntax accepted by RegExp (e.g. {256}) may fail in PostgreSQL with 2201B.
function validatedPatterns(fields: Record<string, unknown>) {
  const patterns: string[] = [];
  for (const [field, value] of Object.entries(fields)) {
    if (field === 'message' && (typeof value !== 'string' || !value.trim())) {
      return 'Message pattern cannot be empty.';
    }
    if (value == null || value === '') continue;
    if (typeof value !== 'string' || value.length > 4000 || value.includes('\0')) {
      return 'Invalid ' + field + ' pattern. Use up to 4000 characters.';
    }
    // Ignore literal backslashes first (e.g. Windows paths). PostgreSQL
    // consumes a variable number of hex digits after \x, JS exactly two.
    // POSIX bracket expressions may compile in JS as unrelated literals.
    const escapes = value.replace(/\\\\/g, '_');
    if (/\\[bByYmMAZaeU]|\\x(?![\da-fA-F]{2}(?![\da-fA-F]))/.test(escapes) ||
        /\[[^\]]*\[(?::[^:\]]+:|\.[^\]]+\.|=[^\]]+=)\]/.test(escapes.replace(/\\./gs, '_'))) {
      return 'Incompatible ' + field + ' pattern. Use explicit characters, ranges, ^ and $.';
    }
    try {
      new RegExp(value, 'i');
      patterns.push(value);
    } catch (err) {
      if (err instanceof SyntaxError) {
        return 'Invalid ' + field + ' pattern. Check JavaScript and PostgreSQL regex syntax.';
      }
      throw err;
    }
  }
  return patterns;
}

async function probePatterns(trx: Knex, patterns: string[]) {
  await trx.raw('SELECT ' + patterns.map(() => "''::text ~* ?::text").join(', '),patterns);
}

// A top-level empty branch, ^ or $ alone matches every input. Check the
// syntax without running the expression. Keep literal pipes, classes,
// optional subgroups and ^$ (only the empty string) distinct.
function emptyRuleBranch(pattern: string): boolean {
  if (!pattern.includes('|')) return pattern === '^' || pattern === '$';
  let start = 0, depth = 0, inClass = false;
  const unconditional = (end: number) => end === start ||
    (end === start + 1 && (pattern[start] === '^' || pattern[start] === '$'));
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') { i++; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') inClass = true;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === '|' && depth === 0) {
      if (unconditional(i)) return true;
      start = i + 1;
    }
  }
  return start > 0 && unconditional(pattern.length);
}

async function patternError(db: Knex, fields: Record<string, unknown>) {
  const patterns = validatedPatterns(fields);
  if (typeof patterns === 'string') return patterns;
  if (!patterns.length) return;
  // Write guard only. Operators can still inspect the impact of old masks.
  if (patterns.some(emptyRuleBranch)) {
    return 'An empty alternative or a lone anchor matches every value. Add the missing expression or use \\| for a literal pipe.';
  }
  try {
    await db.transaction(async trx => {
      await trx.raw("SET LOCAL statement_timeout = '500ms'");
      await probePatterns(trx,patterns);
    });
  } catch (err) {
    if (['2201B','57014'].includes((err as {code?:string}).code ?? '')) {
      return 'Invalid or excessively complex PostgreSQL pattern.';
    }
    throw err;
  }
}

type Mask = {
  system_id: string | null;
  pattern_regex: string;
  host_pattern: string | null;
  program_pattern: string | null;
};

// Impact is an explicit simulation. Never turn an omitted/invalid scope into
// a global scan or allow an untrusted key to select SQL, a limit or a period.
function impactMask(input: unknown): Mask | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const body = input as Record<string,unknown>;
  if (Object.keys(body).some(k => !['system_id','pattern','pattern_format','host_pattern','program_pattern'].includes(k))) return;
  const {system_id,pattern,pattern_format,host_pattern,program_pattern} = body;
  if ((system_id !== null && !isUuid(system_id)) || pattern_format !== 'regex' ||
      typeof pattern !== 'string' || pattern.length > 4000 ||
      (host_pattern !== null && (typeof host_pattern !== 'string' || host_pattern.length > 4000)) ||
      (program_pattern !== null && (typeof program_pattern !== 'string' || program_pattern.length > 4000))) return;
  return {
    system_id:system_id?.toLowerCase() ?? null, pattern_regex:pattern,
    host_pattern:host_pattern?.trim() ? host_pattern : null,
    program_pattern:program_pattern?.trim() ? program_pattern : null,
  };
}

function impactBudget() {
  let active = 0;
  let recent: Array<{who:string;at:number}> = [];
  return (who: string) => {
    const at = performance.now();
    recent = recent.filter(r => at - r.at < 60_000);
    if (active >= 2 || recent.length >= 30 || recent.filter(r => r.who === who).length >= 6) return;
    recent.push({who,at});
    active++;
    return () => { active--; };
  };
}

// Exact matcher from the suppression path. The sentinel identifies a
// truncated sample without evaluating a regex or counting the whole period.
async function inspectRule(db: Knex, mask: Mask, patterns: string[]) {
  return db.transaction(async trx => {
    await trx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    await trx.raw("SET LOCAL lock_timeout = '250ms'");
    await trx.raw("SET LOCAL statement_timeout = '1200ms'");
    await trx.raw('SET LOCAL max_parallel_workers_per_gather = 0');
    const end = Date.now();
    const from = new Date(end - 86_400_000).toISOString();
    const to = new Date(end).toISOString();
    let external = false;
    if (mask.system_id !== null) {
      const owner = await trx('monitored_systems').where({id:mask.system_id}).first('event_source');
      if (!owner) return {status:404,issue:{code:'unknown_system',error:'System not found.'}};
      if (owner.event_source !== 'postgresql') {
        return {status:422,issue:{code:'external_source',error:'Impact is available for PostgreSQL systems only.'}};
      }
    } else {
      external = !!(await trx('monitored_systems').where({event_source:'elasticsearch'}).first('id'));
    }
    // Also validate PG syntax for a system with no recent rows.
    await probePatterns(trx,patterns);
    // An event outside the top 2001 of its owner cannot be in the global
    // top 2001. Use the system/time index before the global bounded sort.
    const source = mask.system_id === null
      ? `FROM monitored_systems s CROSS JOIN LATERAL (
            SELECT x."timestamp",x.id,x.system_id,x.severity,x.message,x.program,x.host FROM events x
            WHERE x.system_id=s.id AND x."timestamp" >= ?::timestamptz AND x."timestamp" < ?::timestamptz
            ORDER BY x."timestamp" DESC,x.id DESC LIMIT 2001
          ) ev
          WHERE s.event_source='postgresql'`
      : `FROM events ev
          WHERE ev."timestamp" >= ?::timestamptz AND ev."timestamp" < ?::timestamptz AND ev.system_id = ?::uuid`;
    // Apply the global LIMIT before row_number(). Otherwise the WindowAgg
    // can force a full disk sort of up to 2001 wide rows per PG owner.
    // Keep full precision for ordering. Only the displayed oldest instant
    // uses milliseconds, matching the dashboard's UTC timestamp contract.
    const result = await trx.raw(`
      WITH recent AS NOT MATERIALIZED (
        SELECT ev."timestamp",ev.id,ev.system_id,ev.severity,ev.message,ev.program,ev.host
        ${source}
        ORDER BY ev."timestamp" DESC,ev.id DESC LIMIT 2001
      ), ranked AS NOT MATERIALIZED (
        SELECT r.*,row_number() OVER (ORDER BY r."timestamp" DESC,r.id DESC) AS pos
        FROM recent r
      ), evaluated AS MATERIALIZED (
        SELECT e."timestamp",e.system_id,e.severity,e.pos,
          e.pos <= 2000 AND octet_length(e.message) > 262144 AS oversized,
          CASE WHEN e.pos <= 2000 AND octet_length(e.message) <= 262144
            THEN ${NORMAL_MATCH_SQL} END AS matched
        FROM ranked e
        CROSS JOIN (VALUES (?::text,?::text,?::text)) n(pattern_regex,host_pattern,program_pattern)
      )
      SELECT to_char((min("timestamp") FILTER (WHERE pos <= 2000)) AT TIME ZONE 'UTC',
                     'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS oldest,
             count(*) FILTER (WHERE pos <= 2000)::int AS examined,
             count(*) FILTER (WHERE matched)::int AS matched,
             count(*) FILTER (WHERE matched AND lower(severity) IN
               ('error','critical','alert','emergency','err','crit','emerg','fatal','panic'))::int AS error_plus,
             count(DISTINCT system_id) FILTER (WHERE matched)::int AS systems,
             count(*) > 2000 AS truncated, bool_or(oversized) AS oversized
      FROM evaluated`,[from,to,...(mask.system_id === null ? [] : [mask.system_id]),
        mask.pattern_regex,mask.host_pattern,mask.program_pattern]);
    const {oldest,examined,matched,error_plus,systems,truncated,oversized} = result.rows[0];
    if (oversized) return {status:422,issue:{code:'impact_size_limit',error:'An example exceeds the safe size for this check.'}};
    return {summary:{from,to,...(truncated ? {oldest} : {}),examined,matched,error_plus,systems,truncated,external}};
  });
}

type Rule = Mask & {
  id: string;
  enabled: boolean;
  pattern: string;
  original_message: string;
  original_event_id: string | null;
};

function versioned(row: Record<string, unknown>) {
  return { ...row, version: version(row) };
}

const stale = { code: 'stale_version', error: 'Rule changed. Reload before editing.' };
const duplicate = { code: 'duplicate_rule', error: 'An active rule already has these filters in this scope.' };
class PolicyWriteFailed extends Error {}
const mismatch = { code: 'sample_mismatch', error: 'The rule does not match the original event or its source cannot be verified.' };
const missing = { error: 'Template not found' };

type WriteResult = { row: Rule } | { status: number; issue: { error: string; code?: string } };

// Only serialize the short check/write section, across backend instances.
// The duplicate lookup needs a fresh snapshot after the preceding writer.
// Never hold the lock while running sample checks, audit or score recalc.
async function writeRule(db: Knex, write: (trx: Knex.Transaction) => Promise<WriteResult>): Promise<WriteResult> {
  try {
    return await db.transaction(async trx => {
      await trx.raw('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await trx.raw("SET LOCAL lock_timeout = '2s'");
      await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended('logpulse.normal_behavior_templates',0))");
      return write(trx);
    });
  } catch (err) {
    const code = (err as {code?:string}).code;
    if (err instanceof PolicyWriteFailed) {
      return {status:503,issue:{code:'policy_write_failed',error:'The policy could not be applied. No rule was created.'}};
    }
    if (code === '55P03' || code === '40P01') {
      return {status:503,issue:{code:'rule_busy',error:'Rules are busy. Retry shortly.'}};
    }
    if (code === '22P02' || code === '23503') {
      return {status:400,issue:{error:'Invalid rule or system ID.'}};
    }
    throw err;
  }
}

async function duplicateMask(trx: Knex, mask: Mask, exclude?: string) {
  const query = trx('normal_behavior_templates').where({
    enabled: true, system_id: mask.system_id, pattern_regex: mask.pattern_regex,
  });
  // Older empty source filters and NULL both impose no restriction.
  for (const field of ['host_pattern','program_pattern'] as const) {
    if (mask[field]) query.where(field, mask[field]);
    else query.where(q => q.whereNull(field).orWhere(field,''));
  }
  if (exclude) query.whereNot('id',exclude);
  return !!(await query.first('id'));
}

type Sample = { message?: string; host?: string | null; program?: string | null };
let activeChecks = 0;
// Only the fixed worker source is executable. Patterns and samples are data.
// Never run a user-provided expression on an event in the HTTP thread.
async function checkSample(db: Knex, mask: Mask, sample: Sample) {
  // An absent key means no evidence was stored. Null is a known missing
  // field and must match '' just as in NORMAL_MATCH_SQL and JS scoring.
  const pairs: [string,string][] = [];
  if (sample.message !== undefined) pairs.push([mask.pattern_regex,sample.message]);
  if (sample.host !== undefined && mask.host_pattern) pairs.push([mask.host_pattern,sample.host ?? '']);
  if (sample.program !== undefined && mask.program_pattern) pairs.push([mask.program_pattern,sample.program ?? '']);
  if (!pairs.length) return true;
  if (activeChecks >= 4) return 'busy';
  activeChecks++;
  try {
    const pg = await db.transaction(async trx => {
      await trx.raw("SET LOCAL statement_timeout = '500ms'");
      const result = await trx.raw('SELECT ARRAY[' + pairs.map(() => '(?::text ~* ?::text)').join(', ') +
        '] AS matched', pairs.flatMap(([pattern,text]) => [text,pattern]));
      return result.rows[0].matched.every((value: unknown) => value === true);
    });
    // A mismatch is confirmable on edit, a timeout never is. Check all
    // expressions even if one engine or an earlier field already disagrees.
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      parentPort.postMessage(workerData.map(([pattern,text]) => new RegExp(pattern,'i').test(text)).every(Boolean));
    `,{eval:true, workerData:pairs, execArgv:[], resourceLimits:{maxOldGenerationSizeMb:32}});
    let timer: NodeJS.Timeout | undefined;
    try {
      const js = await new Promise<boolean | 'unsafe'>(resolve => {
        timer = setTimeout(() => resolve('unsafe'),750);
        worker.once('message', resolve);
        worker.once('error', () => resolve('unsafe'));
        worker.once('exit', () => resolve('unsafe'));
      });
      return js === 'unsafe' ? js : js && pg === true;
    } finally {
      clearTimeout(timer);
      await worker.terminate();
    }
  } catch (err) {
    if ((err as {code?:string}).code === '57014') return 'unsafe';
    throw err;
  } finally {
    activeChecks--;
  }
}

async function checkStoredExample(db: Knex, rule: Rule, next: Rule) {
  if (rule.original_event_id) {
    const selected = await resolveEvent(db,{
      event_id: rule.original_event_id, event_system_id: rule.system_id ?? undefined,
      message: rule.original_message,
    });
    const event = 'event' in selected ? selected.event : undefined;
    const ok = await checkSample(db,next,event ?? {message:rule.original_message});
    if (ok !== true) return ok;
    return !!event && (!next.system_id || event.system_id === next.system_id.toLowerCase());
  }

  // Inline examples (including Elasticsearch) retain only the message.
  // Do not trust new source filters or pretend the old regex is the host.
  // Pattern-only legacy requests stored the pattern itself as the example.
  if (typeof rule.original_message === 'string' &&
      (rule.original_message !== rule.pattern || next.pattern_regex !== rule.pattern_regex)) {
    const ok = await checkSample(db,next,{message:rule.original_message});
    if (ok !== true) return ok;
    if (next.system_id && next.system_id !== rule.system_id) return false;
  }
  const sourceUnverified = (next.host_pattern && (!rule.enabled || next.host_pattern !== rule.host_pattern)) ||
    (next.program_pattern && (!rule.enabled || next.program_pattern !== rule.program_pattern));
  return !sourceUnverified;
}

// A template is a reversible filter on stored evidence. Never overwrite
// event_scores. Recalculate both scopes when a rule changes systems.
function refreshScopes(db: Knex, ...scopes: Array<string | null>) {
  for (const scope of scopes.includes(null) ? [null] : new Set(scopes)) {
    void queueEffectiveScoreRecalc(db, scope);
  }
}

// An anchored pattern can reproduce the entire original event. Audit scope
// and field changes without copying examples or regexes into the audit feed.
function auditRule(fields: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) =>
    [key, value == null || key === 'system_id' || key === 'enabled' ? value : '[set]']));
}

/**
 * Normal Behavior Templates — CRUD API.
 *
 * Allows users to mark event patterns as "normal behavior" so they
 * are excluded from future AI scoring and meta-analysis.
 */
export async function registerNormalBehaviorRoutes(app: FastifyInstance): Promise<void> {
  const db = getDb();
  const takeImpact = impactBudget();
  app.get('/api/v1/normal-behavior-templates/audit',
    { preHandler: requireAuth(PERMISSIONS.DASHBOARD_VIEW) },
    async (request,reply) => {
      reply.header('Cache-Control','no-store');
      if (!request.grantedPermissions?.has(PERMISSIONS.EVENTS_VIEW)) {
        return reply.code(403).send({error:'Insufficient permissions'});
      }
      try {return await ruleAudit(db);}
      catch {return reply.code(503).send({error:'Rule audit unavailable. Retry shortly.'});}
    });
  const authenticateImpact = requireAuth(PERMISSIONS.EVENTS_ACKNOWLEDGE);

  app.post<{Body:unknown}>('/api/v1/normal-behavior-templates/impact', {
    bodyLimit: 96 * 1024,
    preHandler: async (request,reply) => {
      // Manual UI action, session only. The API-key authentication path writes
      // api_keys.last_used_at even for otherwise read-only requests.
      const header = request.headers.authorization;
      if (typeof header !== 'string' || !header.startsWith('Bearer ') || !header.slice(7).trim()) {
        return reply.code(401).send({error:'User session required.'});
      }
      return authenticateImpact(request,reply);
    },
  },async (request,reply) => {
    // requireAuth([...]) grants any listed permission. This action needs all
    // three, matching canManageNormalRules in the dashboard.
    if (!request.currentUser?.id ||
        ![PERMISSIONS.DASHBOARD_VIEW,PERMISSIONS.EVENTS_VIEW,PERMISSIONS.EVENTS_ACKNOWLEDGE]
          .every(permission => request.grantedPermissions?.has(permission))) {
      return reply.code(403).send({error:'Insufficient permissions'});
    }
    const mask = impactMask(request.body);
    if (!mask) return reply.code(400).send({code:'invalid_impact',error:'Specify the scope and all three regex filters.'});
    const release = takeImpact(request.currentUser.id);
    if (!release) return reply.code(429).send({code:'impact_limit',error:'Impact check limit reached. Retry later.'});
    try {
      const patterns = validatedPatterns({message:mask.pattern_regex,host:mask.host_pattern,program:mask.program_pattern});
      if (typeof patterns === 'string') return reply.code(400).send({code:'invalid_pattern',error:patterns});
      const result = await inspectRule(db,mask,patterns);
      if (result.issue) return reply.code(result.status).send(result.issue);
      return reply.send(result.summary);
    } catch (err) {
      const code = (err as {code?:string}).code;
      if (code === '2201B' || code === '54000') {
        return reply.code(400).send({code:'invalid_pattern',error:'Invalid or excessively complex PostgreSQL pattern.'});
      }
      if (code === '57014' || code === '55P03') {
        return reply.code(503).send({code:'impact_timeout',error:'Impact check timed out. Choose a narrower rule or try later.'});
      }
      return reply.code(503).send({code:'impact_unavailable',error:'Impact check unavailable.'});
    } finally {
      release();
    }
  });

  // ── Preview: generate pattern from event ───────────────────
  app.post<{
    Body: EventInput;
  }>(
    '/api/v1/normal-behavior-templates/preview',
    { preHandler: requireAuth(PERMISSIONS.EVENTS_ACKNOWLEDGE) },
    async (request, reply) => {
      if (!request.grantedPermissions?.has(PERMISSIONS.EVENTS_VIEW)) {
        return reply.code(403).send({ error: 'Insufficient permissions' });
      }
      const body = request.body ?? {};
      const selected = await resolveEvent(db,body);
      if ('error' in selected) return reply.code(selected.code).send({ error: selected.error });
      const { message, host, program } = body;

      let originalMessage: string;
      let eventHost: string | null = host ?? null;
      let eventProgram: string | null = program ?? null;

      if (selected.event) {
        originalMessage = selected.event.message;
        eventHost = selected.event.host;
        eventProgram = selected.event.program;
      } else if (message && typeof message === 'string') {
        originalMessage = message;
      } else {
        return reply.code(400).send({ error: 'Provide event_id or message' });
      }

      const generated = generateNormalPattern(originalMessage, eventHost, eventProgram);

      return reply.send({
        original_message: originalMessage,
        suggested_pattern: generated.pattern,
        suggested_host_pattern: generated.host_pattern,
        suggested_program_pattern: generated.program_pattern,
        host: eventHost,
        program: eventProgram,
      });
    },
  );

  // ── Create template ────────────────────────────────────────
  app.post<{
    Body: EventInput & {
      attention_policy?: unknown;
      pattern?: string;
      pattern_format?: 'regex';
      host_pattern?: string | null;
      program_pattern?: string | null;
      notes?: string | null;
    };
  }>(
    '/api/v1/normal-behavior-templates',
    { preHandler: requireAuth(PERMISSIONS.EVENTS_ACKNOWLEDGE) },
    async (request, reply) => {
      if (!request.grantedPermissions?.has(PERMISSIONS.EVENTS_VIEW)) {
        return reply.code(403).send({ error: 'Insufficient permissions' });
      }
      const body = request.body ?? {};
      const username = request.currentUser?.username ?? request.apiKey?.name ?? 'system';
      // Old clients omit the policy. Only an explicit setting needs the
      // additional system-management rights used by PUT /attention/config.
      if (body.attention_policy !== undefined &&
          (!request.grantedPermissions?.has(PERMISSIONS.SYSTEMS_VIEW) ||
           !request.grantedPermissions?.has(PERMISSIONS.SYSTEMS_MANAGE))) {
        return reply.code(403).send({ error: 'Insufficient permissions' });
      }
      const policy = body.attention_policy === undefined ? undefined : parseAttentionPolicy(body.attention_policy);
      if (policy && 'error' in policy) return reply.code(400).send(policy);
      if ((body.system_id != null && typeof body.system_id !== 'string') ||
          (body.notes != null && (typeof body.notes !== 'string' || body.notes.includes('\0'))) ||
          (body.pattern_format !== undefined && body.pattern_format !== 'regex') ||
          (body.pattern !== undefined && (typeof body.pattern !== 'string' || !body.pattern))) {
        return reply.code(400).send({error:'Invalid pattern or format.'});
      }

      // Derive source defaults independently of the message expression.
      // Omission requests the preview value. Explicit null removes a filter.
      const selected = await resolveEvent(db,body);
      if ('error' in selected) return reply.code(selected.code).send({ error: selected.error });
      const event = selected.event;
      const originalMessage = event?.message ?? body.message ?? body.pattern;
      if ((!event && !body.pattern) || originalMessage === undefined) {
        return reply.code(400).send({ error: 'Provide event_id or pattern' });
      }
      const originalEventId = event?.id ?? null;
      // ID-only legacy submissions default to the event's own system.
      // The new event_system_id identifies the source, never the rule scope.
      const systemId = event && body.event_system_id === undefined && body.system_id === undefined
        ? event.system_id : body.system_id ?? null;

      const source = event ?? body;
      const generated = generateNormalPattern(body.pattern ? '' : originalMessage,
        body.host_pattern === undefined ? source.host : null,
        body.program_pattern === undefined ? source.program : null);
      const pattern = body.pattern ?? generated.pattern;
      let hostPattern = body.host_pattern === undefined ? generated.host_pattern : body.host_pattern;
      let programPattern = body.program_pattern === undefined ? generated.program_pattern : body.program_pattern;

      // Validate message pattern
      if (typeof pattern !== 'string') return reply.code(400).send({error:'Invalid message pattern.'});
      const trimmedPattern = pattern.trim();
      if (!trimmedPattern) {
        return reply.code(400).send({ error: 'Pattern cannot be empty' });
      }
      if (pattern.length > 4000) {
        return reply.code(400).send({ error: 'Pattern is too long (max 4000 characters)' });
      }

      // Ensure the pattern is proper regex (convert legacy wildcards if needed)
      const patternRegex = body.pattern_format === 'regex' ? pattern : ensureRegexPattern(trimmedPattern);

      const error = await patternError(db, {message:patternRegex,host:hostPattern,program:programPattern});
      if (error) return reply.code(400).send({error});

      // Normalise empty strings to null
      if (hostPattern !== null && hostPattern.trim() === '') hostPattern = null;
      if (programPattern !== null && programPattern.trim() === '') programPattern = null;

      const id = uuidv4();
      const row = {
        id,
        system_id: systemId,
        pattern: patternRegex,
        pattern_regex: patternRegex,
        host_pattern: hostPattern,
        program_pattern: programPattern,
        original_message: originalMessage,
        original_event_id: originalEventId,
        created_by: username,
        enabled: true,
        notes: body.notes ?? null,
      };
      // ES supplies an inline example rather than a local event ID. A
      // missing field on that example scores as '', not a wildcard.
      const sample = selected.event ?? (body.message != null
        ? {message:body.message,host:body.host ?? null,program:body.program ?? null}
        : {host:body.host,program:body.program});
      const ok = await checkSample(db,row,sample);
      if (ok === 'busy') return reply.code(503).send({error:'Retry rule validation shortly.'});
      if (ok === 'unsafe') return reply.code(400).send({error:'Cannot validate pattern within safe limits.'});
      if (!ok) return reply.code(409).send(mismatch);
      const result = await writeRule(db,async trx => {
        if (await duplicateMask(trx,row)) return {status:409,issue:policy ? {
          code:duplicate.code, error:'An active rule already has these filters in this scope. Edit its mode in Mark as OK.',
        } : duplicate};
        const [inserted] = await trx('normal_behavior_templates').insert(row).returning('*');
        if (!policy) return {row:inserted};
        // Do not expose an ignore mask between two separate HTTP writes.
        // The policy trigger projects the new mode onto the parent rule.
        const [saved] = await trx('attention_policies').insert({rule_id:id, ...policy}).returning('rule_id');
        const current = await trx('normal_behavior_templates').where({id}).first();
        if (!saved || !current || current.attention_mode !== (policy.mode === 'ignore' ? null : policy.mode)) {
          // Throw rather than returning an error result, so Knex rolls back both inserts.
          throw new PolicyWriteFailed();
        }
        return {row:current};
      });
      if ('issue' in result) return reply.code(result.status).send(result.issue);
      const created = result.row;

      await writeAuditLog(db, {
        actor_name: getActorName(request),
        action: 'normal_behavior_template_create',
        resource_type: 'normal_behavior_template',
        resource_id: id,
        details: {
          ...auditRule({ pattern: patternRegex, system_id: systemId,
            host_pattern: hostPattern, program_pattern: programPattern }),
          ...(policy ? { attention_policy:policy } : {}),
        },
        ip: request.ip,
        user_id: request.currentUser?.id,
        session_id: request.currentSession?.id,
      });

      logger.debug(
        `[${localTimestamp()}] Normal behavior template created by ${username}: id=${id} (system=${systemId ?? 'global'})`,
      );

      if (!policy || policy.mode === 'ignore') refreshScopes(db, systemId);
      return reply.code(201).send(versioned(created));
    },
  );

  // ── List templates ─────────────────────────────────────────
  app.get<{
    Querystring: { system_id?: string; enabled?: string };
  }>(
    '/api/v1/normal-behavior-templates',
    { preHandler: requireAuth(PERMISSIONS.DASHBOARD_VIEW) },
    async (request, reply) => {
      // Removing original_message alone still leaks it via literal patterns.
      if (!request.grantedPermissions?.has(PERMISSIONS.EVENTS_VIEW)) {
        return reply.code(403).send({ error: 'Insufficient permissions' });
      }
      let query = db('normal_behavior_templates').orderBy('created_at', 'desc');

      if (request.query.system_id) {
        query = query.where(function () {
          this.where('system_id', request.query.system_id).orWhereNull('system_id');
        });
      }

      if (request.query.enabled === 'true') {
        query = query.where({ enabled: true });
      } else if (request.query.enabled === 'false') {
        query = query.where({ enabled: false });
      }

      const templates = await query.select('*');
      return reply.send(templates.map(versioned));
    },
  );

  // ── Update template ────────────────────────────────────────
  app.put<{
    Params: { id: string };
    Body: {
      pattern?: string;
      pattern_format?: 'regex';
      expected_version?: string;
      confirm_sample_mismatch?: boolean;
      host_pattern?: string | null;
      program_pattern?: string | null;
      enabled?: boolean;
      notes?: string | null;
      system_id?: string | null;
    };
  }>(
    '/api/v1/normal-behavior-templates/:id',
    { preHandler: requireAuth(PERMISSIONS.EVENTS_ACKNOWLEDGE) },
    async (request, reply) => {
      if (!request.grantedPermissions?.has(PERMISSIONS.EVENTS_VIEW)) {
        return reply.code(403).send({ error: 'Insufficient permissions' });
      }
      const { id } = request.params;
      const body = request.body ?? {};

      const existing = await db('normal_behavior_templates').where({ id }).first();
      if (!existing) {
        if (body.expected_version !== undefined || body.confirm_sample_mismatch === true) {
          return reply.code(409).send(stale);
        }
        return reply.code(404).send(missing);
      }

      const updates: Record<string, unknown> = {};
      if ((body.pattern_format !== undefined && body.pattern_format !== 'regex') ||
          (body.system_id != null && typeof body.system_id !== 'string') ||
          (body.notes != null && (typeof body.notes !== 'string' || body.notes.includes('\0'))) ||
          (body.enabled !== undefined && typeof body.enabled !== 'boolean') ||
          (body.confirm_sample_mismatch !== undefined && typeof body.confirm_sample_mismatch !== 'boolean')) {
        return reply.code(400).send({error:'Invalid format, enabled or confirmation flag.'});
      }
      const before = version(existing);
      if ((body.expected_version !== undefined || body.confirm_sample_mismatch === true)
          && body.expected_version !== before) return reply.code(409).send(stale);

      if (body.pattern !== undefined && body.pattern !== existing.pattern) {
        if (typeof body.pattern !== 'string' || !body.pattern.trim() || body.pattern.length > 4000) {
          return reply.code(400).send({error:'Use a nonempty pattern of up to 4000 characters.'});
        }
        updates.pattern = updates.pattern_regex = body.pattern_format === 'regex'
          ? body.pattern : ensureRegexPattern(body.pattern.trim());
      }
      for (const field of ['host_pattern','program_pattern'] as const) {
        const value = body[field];
        if (value === undefined || value === existing[field]) continue;
        if (value !== null && typeof value !== 'string') return reply.code(400).send({error:'Invalid pattern.'});
        updates[field] = value?.trim() ? value : null;
      }

      if (body.enabled !== undefined) updates.enabled = body.enabled;
      if (body.notes !== undefined) updates.notes = body.notes;
      if (body.system_id !== undefined) updates.system_id = body.system_id;

      if (Object.keys(updates).length === 0) {
        return reply.send(versioned(existing));
      }

      const next = {...existing,...updates};
      const filtersChanged = ['pattern_regex','host_pattern','program_pattern']
        .some(field => existing[field] !== next[field]);
      const changed = filtersChanged || existing.enabled !== next.enabled || existing.system_id !== next.system_id;
      if (filtersChanged || (changed && next.enabled)) {
        const error = await patternError(db, {message:next.pattern_regex,host:next.host_pattern,program:next.program_pattern});
        if (error) return reply.code(400).send({error});
      }
      const ok = changed && next.enabled ? await checkStoredExample(db,existing,next) : true;
      if (ok === 'busy') return reply.code(503).send({error:'Retry rule validation shortly.'});
      if (ok === 'unsafe') return reply.code(400).send({error:'Cannot validate pattern within safe limits.'});
      const result = await writeRule(db,async trx => {
        const current = await trx('normal_behavior_templates').where({id}).forUpdate().first();
        if (!current || version(current) !== before) return {status:409,issue:stale};
        if (changed && next.enabled && await duplicateMask(trx,next,id)) return {status:409,issue:duplicate};
        if (!ok && body.confirm_sample_mismatch !== true) return {status:409,issue:mismatch};
        const [updated] = await trx('normal_behavior_templates').where({id}).update(updates).returning('*');
        return {row:updated};
      });
      if ('issue' in result) return reply.code(result.status).send(result.issue);
      const updated = result.row;

      await writeAuditLog(db, {
        actor_name: getActorName(request),
        action: 'normal_behavior_template_update',
        resource_type: 'normal_behavior_template',
        resource_id: id,
        details: auditRule(updates),
        ip: request.ip,
        user_id: request.currentUser?.id,
        session_id: request.currentSession?.id,
      });

      if (changed && updated && (existing.enabled || updated.enabled)) refreshScopes(db, existing.system_id, updated.system_id);
      return reply.send(versioned(updated));
    },
  );

  // ── Delete template ────────────────────────────────────────
  app.delete<{ Params: { id: string }; Querystring: {expected_version?: string} }>(
    '/api/v1/normal-behavior-templates/:id',
    { preHandler: requireAuth(PERMISSIONS.EVENTS_ACKNOWLEDGE) },
    async (request, reply) => {
      const { id } = request.params;

      const expected = request.query?.expected_version;
      const result = await writeRule(db,async trx => {
        const current = await trx('normal_behavior_templates').where({id}).forUpdate().first();
        if (expected !== undefined && (!current || expected !== version(current))) {
          return {status:409,issue:stale};
        }
        if (!current) return {status:404,issue:missing};
        if (await trx('normal_behavior_templates').where({id}).del() !== 1) {
          throw new Error('Rule deletion failed');
        }
        return {row:current};
      });
      if ('issue' in result) return reply.code(result.status).send(result.issue);
      const existing = result.row;

      await writeAuditLog(db, {
        actor_name: getActorName(request),
        action: 'normal_behavior_template_delete',
        resource_type: 'normal_behavior_template',
        resource_id: id,
        details: { system_id: existing.system_id },
        ip: request.ip,
        user_id: request.currentUser?.id,
        session_id: request.currentSession?.id,
      });

      logger.debug(
        `[${localTimestamp()}] Normal behavior template deleted (id=${id})`,
      );

      if (existing.enabled) refreshScopes(db, existing.system_id);
      return reply.code(204).send();
    },
  );
}
