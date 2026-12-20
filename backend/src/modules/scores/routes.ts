import { excludesFromAnalysis } from '../pipeline/normalBehavior.js';
import { NORMAL_SKIP } from '../pipeline/normalSkip.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { LogEvent } from '../../services/EventSource.js';
import { CRITERIA } from '../../types/index.js';
import { filterNormalBehaviorEvents, loadNormalBehaviorTemplates, NORMAL_MATCH_SQL, NOT_NORMAL_SQL } from '../pipeline/normalBehavior.js';
import { getDb } from '../../db/index.js';
import { requireAuth } from '../../middleware/auth.js';
import { PERMISSIONS } from '../../middleware/permissions.js';
import { systemScores } from './systemScores.js';
import { reportOwner, reportStatus } from '../dashboard/manualReport.js';
import { estimateCost, resolveModelPricing } from '../llm/pricing.js';
import { resolveAiConfig } from '../llm/aiConfig.js';
import { getEventSource } from '../../services/eventSourceFactory.js';

// A cursor lives only for this backend process and a short drill-down session.
// Bind it to the authenticated viewer and the effective filters. Encrypt the
// sort tuple as external IDs can contain arbitrary text, even in access logs.
const pageKey = randomBytes(32);
const pageLifetime = 15 * 60_000;
const pgTime = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;
type DetailPosition = { started:number; score:number; stamp:string; id:string };
function encodePosition(position:DetailPosition, scope:Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm',pageKey,iv);
  cipher.setAAD(scope);
  return Buffer.concat([iv,cipher.update(JSON.stringify(position)),cipher.final(),cipher.getAuthTag()])
    .toString('base64url');
}
function decodePosition(token:string, scope:Buffer, now:number):DetailPosition | null {
  try {
    const bytes = Buffer.from(token,'base64url');
    if (bytes.toString('base64url')!==token) return null;
    const cipher = createDecipheriv('aes-256-gcm',pageKey,bytes.subarray(0,12));
    cipher.setAAD(scope);
    cipher.setAuthTag(bytes.subarray(-16));
    const value = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12,-16)),cipher.final()]).toString());
    const {started,score,stamp,id} = value;
    if (!Number.isSafeInteger(started) || started > now || now-started > pageLifetime ||
        !Number.isFinite(score) || score<0 || score>1 ||
        typeof stamp!=='string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(stamp) ||
        !Number.isFinite(Date.parse(stamp)) || typeof id!=='string' || !id || [...id].length>255 || id.includes('\0')) return null;
    return {started,score,stamp,id};
  } catch { return null; }
}

/**
 * Scores API — exposes effective scores, event scores, and meta results.
 * Auth: read, dashboard, or admin scope. Parameterized queries (A03).
 */
export async function registerScoresRoutes(app: FastifyInstance): Promise<void> {
  const db = getDb();

  // ── Current scheduled scores per system and separately attributed peaks ──
  app.get<{ Querystring: { from?: string; to?: string } }>(
    '/api/v1/scores/systems',
    { preHandler: requireAuth(PERMISSIONS.DASHBOARD_VIEW) },
    async (request, reply) => {
      const { from, to } = request.query;

      // Default to last 24 hours if no time range specified
      const since = from ?? new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const until = to ?? new Date().toISOString();

      return reply.send(await systemScores(db, since, until));
    },
  );

  // ── Event scores for a specific event ──────────────────────
  app.get<{ Params: { eventId: string } }>(
    '/api/v1/events/:eventId/scores',
    { preHandler: requireAuth(PERMISSIONS.EVENTS_VIEW) },
    async (request, reply) => {
      const scores = await db('event_scores')
        .where({ event_id: request.params.eventId })
        .whereNot('event_scores.score_type', NORMAL_SKIP)
        .join('criteria', 'event_scores.criterion_id', 'criteria.id')
        .select(
          'criteria.slug',
          'criteria.name',
          'event_scores.score',
          'event_scores.score_type',
          'event_scores.severity_label',
          'event_scores.reason_codes',
        );

      if (scores.length === 0) {
        return reply.code(404).send({ error: 'No scores found for this event' });
      }

      return reply.send(scores);
    },
  );

  // ── Events with scores for a system, optionally filtered by criterion ──
  //    Returns events sorted by score (highest first) for a given system.
  //    Used by the criterion drill-down UI.
  app.get<{
    Params: { systemId: string };
    Querystring: { criterion_id?: string; limit?: string; min_score?: string };
  }>(
    '/api/v1/systems/:systemId/event-scores',
    { preHandler: requireAuth(PERMISSIONS.EVENTS_VIEW) },
    async (request, reply) => {
      const { systemId } = request.params;
      const criterionId = request.query.criterion_id;
      const rawLimit = Number(request.query.limit ?? 50);
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, rawLimit), 200) : 50;
      const minScore = Number(request.query.min_score ?? 0);

      // Check if this is an ES-backed or PG-backed system
      const system = await db('monitored_systems').where({ id: systemId }).first();
      const isEsBacked = system?.event_source === 'elasticsearch';

      let rows: any[];

      if (isEsBacked) {
        // For ES-backed systems, event_scores.event_id contains ES _id strings
        // which don't exist in the PG events table.  Join with es_event_metadata
        // to filter by system_id (event_scores has no system_id column).
        let scoreQuery = db('event_scores')
          .join('es_event_metadata', function () {
            this.on('event_scores.event_id', '=', 'es_event_metadata.es_event_id')
              .andOn('es_event_metadata.system_id', '=', db.raw('?', [systemId]));
          })
          .join('criteria', 'event_scores.criterion_id', 'criteria.id')
          .where('event_scores.score_type', 'event')
          .whereNull('es_event_metadata.acknowledged_at')
          .orderBy('event_scores.score', 'desc')
          .limit(limit)
          .select(
            'event_scores.event_id',
            'criteria.slug as criterion_slug',
            'criteria.name as criterion_name',
            'event_scores.score',
            'event_scores.severity_label',
            'event_scores.reason_codes',
          );

        if (criterionId) {
          scoreQuery = scoreQuery.where('event_scores.criterion_id', Number(criterionId));
        }
        if (minScore > 0) {
          scoreQuery = scoreQuery.where('event_scores.score', '>=', minScore);
        }

        const scoreRows = await scoreQuery;

        // Hydrate event fields from ES (best-effort; if ES is down, return scores without event data)
        try {
          const eventSource = getEventSource(system, db);
          const eventIds = [...new Set(scoreRows.map((r: any) => r.event_id))];
          if (eventIds.length > 0) {
            // Fetch specific events by ID from ES
            const esEvents = await eventSource.getSystemEvents(systemId, {
              limit: eventIds.length,
              event_ids: eventIds,
            });
            const eventMap = new Map(esEvents.map((e: any) => [e.id, e]));

            rows = scoreRows.map((r: any) => {
              const evt = eventMap.get(r.event_id);
              return {
                ...r,
                timestamp: evt?.timestamp ?? null,
                message: evt?.message ?? null,
                severity: evt?.severity ?? null,
                host: evt?.host ?? null,
                source_ip: evt?.source_ip ?? null,
                program: evt?.program ?? null,
              };
            });
          } else {
            rows = scoreRows;
          }
        } catch {
          // ES unavailable — return scores without event details
          rows = scoreRows;
        }
      } else {
        // PG-backed system: use the efficient JOIN
        let query = db('event_scores')
          .joinRaw('JOIN events e ON event_scores.event_id = e.id::text')
          .join('criteria', 'event_scores.criterion_id', 'criteria.id')
          .where('e.system_id', systemId)
          .where('event_scores.score_type', 'event')
          .whereNull('e.acknowledged_at')
          .whereRaw(NOT_NORMAL_SQL)
          .orderBy('event_scores.score', 'desc')
          .limit(limit)
          .select(
            'e.id as event_id',
            'e.timestamp',
            'e.message',
            'e.severity',
            'e.host',
            'e.source_ip',
            'e.program',
            'criteria.slug as criterion_slug',
            'criteria.name as criterion_name',
            'event_scores.score',
            'event_scores.severity_label',
            'event_scores.reason_codes',
          );

        if (criterionId) {
          query = query.where('event_scores.criterion_id', Number(criterionId));
        }
        // Filter out low-score events (only return events that actually
        // contributed to the criterion score)
        if (minScore > 0) {
          query = query.where('event_scores.score', '>=', minScore);
        }

        rows = await query;
      }

      // Parse reason_codes JSON safely
      const results = rows.map((r: any) => {
        let reasons = r.reason_codes;
        if (typeof reasons === 'string') {
          try { reasons = JSON.parse(reasons); } catch { /* keep as string */ }
        }
        return { ...r, reason_codes: reasons };
      });

      return reply.send(results);
    },
  );

  // The same eligibility predicate and score order back the summary and
  // expansion. A group key is a template ID, or the ID of an unlinked event.
  type GroupQuery = { window_id?: string; criterion_id?: string; limit?: string; min_score?: string; show_acknowledged?: string; after?:string };
  async function grouped(systemId: string, query: GroupQuery, reply: FastifyReply, key?: string, viewer?:string) {
    const stale = () => reply.code(409).send({error:'Event page changed or expired. Refresh the group.'});
    if (query.after !== undefined && (!key || query.criterion_id===undefined ||
        typeof query.after !== 'string' || query.after.length>3072 || !/^[\w-]{80,}$/.test(query.after))) {
      return reply.code(400).send({error:'Invalid event page cursor. A group and criterion are required.'});
    }
    const criterion = query.criterion_id === undefined ? undefined : Number(query.criterion_id);
    const min = Number(query.min_score ?? 0);
    const showAck = query.show_acknowledged === 'true';
    const rawLimit = Number(query.limit ?? (key ? 100 : 30));
    if ((criterion !== undefined && !CRITERIA.some(c => c.id === criterion))
      || !Number.isFinite(min) || min < 0 || min > 1 || !Number.isInteger(rawLimit)
      || (query.show_acknowledged !== undefined && !['true','false'].includes(query.show_acknowledged))) {
      return reply.code(400).send({ error: 'Invalid criterion, score, acknowledgement flag or limit.' });
    }
    const limit = Math.max(1, Math.min(rawLimit, key ? 500 : 100));
    const system = await db('monitored_systems').where({ id: systemId }).first('*',
      db.raw("(SELECT value FROM app_config WHERE key='dashboard_config') AS dashboard"));
    if (!system) return query.after ? stale() : reply.code(404).send({ error: 'System not found' });
    let days = 7;
    try {
      const config = typeof system.dashboard === 'string' ? JSON.parse(system.dashboard) : system.dashboard;
      const requested = Number(config?.score_display_window_days);
      if (requested >= 1 && requested <= 90) days = requested;
    } catch { /* malformed optional setting */ }
    const now = Date.now();
    let since = new Date(now - days * 86400000).toISOString();
    let until = new Date(now).toISOString();
    if (query.window_id !== undefined) {
      if (typeof query.window_id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(query.window_id)) {
        return reply.code(400).send({ error: 'Invalid analysis window.' });
      }
      // Only scheduled windows of this system. Preserve sub-millisecond
      // precision of the half-open bounds when filtering the event partition.
      const win = await db('windows').where({ id:query.window_id, system_id:system.id })
        .whereNot('trigger','manual').where('to_ts','<=',until)
        .first(db.raw(`to_char(from_ts AT TIME ZONE 'UTC',${pgTime}) as lo,
          to_char(to_ts AT TIME ZONE 'UTC',${pgTime}) as hi`));
      if (!win) return query.after ? stale() : reply.code(404).send({ error:'Scheduled window is unavailable. Refresh the dashboard.' });
      since = win.lo;
      until = win.hi;
    }
    const external = system.event_source === 'elasticsearch';
    const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
    if (key && !external && !/^[\w-]{1,128}$/.test(key)) return reply.code(400).send({ error: 'Invalid group key.' });
    const scope = key && criterion !== undefined ? Buffer.from(JSON.stringify([
      viewer,system.id,system.event_source,system.es_connection_id,system.es_config?.index_pattern,
      key,criterion,min,showAck,limit,query.window_id ? [query.window_id,since,until] : days,
    ])) : null;
    const after = query.after && scope ? decodePosition(query.after,scope,now) : null;
    if (query.after && (!after || (!external && !uuid.test(after.id)))) return stale();
    const started = after?.started ?? now;
    // Do not slide the default time range forward on each page.
    if (after && !query.window_id) {
      since = new Date(started - days * 86400000).toISOString();
      until = new Date(started).toISOString();
    }

    // The indexed event timestamp, template ID and event ID stay uncast.
    // Never expand by event ID when that event belongs to a different template.
    const stamp = external ? 'event_timestamp' : 'timestamp';
    const eventId = external ? 'e.es_event_id' : 'e.id';
    const base = db(external ? 'es_event_metadata as e' : 'events as e')
      .joinRaw('JOIN event_scores s ON s.event_id = ' + eventId + '::text')
      .where('e.system_id', system.id)
      .where('e.' + stamp, '>=', since).where('e.' + stamp, '<', until)
      .where('s.score_type', 'event').where('s.score', '>=', min);
    if (criterion !== undefined) base.where('s.criterion_id', criterion);
    if (!showAck) base.whereNull('e.acknowledged_at');
    if (key) base.where(function () {
      this.where(function () { this.whereNull('e.template_id').where(eventId, key); });
      if (!external || uuid.test(key)) this.orWhere('e.template_id', key);
    });
    // Include the anchor to check that it remains eligible in the very
    // same statement. The comparisons use the original PG column types.
    if (after) base.whereRaw(`(s.score,e.${stamp},${eventId}) <= (?,?,?)`,
      [after.score,after.stamp,after.id]);

    const pageSize = limit + Number(!!after);
    let moreExternalCandidates = false;
    const remote = new Map<string, Pick<LogEvent, 'id'|'host'|'source_ip'|'message'|'program'|'severity'>>();
    if (external) {
      // Metadata does not contain message, program or host. Hydrate only
      // candidates from this source and interval. Never redirect the UI to
      // an ungrouped response, silently truncate, or fall back to PG events.
      if (!system.es_connection_id || !system.es_config?.index_pattern) {
        return reply.code(503).send({ error: 'External event source is not configured.' });
      }
      // One event score per criterion and one metadata row per system / ID.
      // Order those IDs before hydrating a detail page so that a 100-row
      // request does not re-fetch all 10,000 documents at every step.
      const candidates = scope
        ? base.clone().select('e.es_event_id').orderBy('s.score','desc')
          .orderBy('e.event_timestamp','desc').orderBy('e.es_event_id','desc')
        : base.clone().distinct('e.es_event_id');
      const ids = (await candidates.limit(10001)).map(r => r.es_event_id);
      if (ids.length > 10000) return reply.code(422).send({ error: 'More than 10,000 external events match. Narrow the period or raise the minimum score.' });
      if (after && ids[0]!==after.id) return stale();
      if (!ids.length) return reply.send([]);
      const source = getEventSource(system, db);
      const templates = await loadNormalBehaviorTemplates(db, system.id);
      for (let i=0; i<ids.length;) {
        const size = scope && i===0 ? Math.min(500,Math.max(100,pageSize)) : 500;
        const slice = ids.slice(i,i+size);
        const batch = await source.getSystemEvents(system.id, {
          from: since, to: until, event_ids: slice, limit: slice.length,
        });
        if (after && i===0 && !batch.some(e=>e.id===after.id)) return stale();
        const expected = new Set(slice);
        if (batch.length !== slice.length || batch.some(e => e.system_id !== system.id || !expected.delete(e.id))) {
          return reply.code(503).send({ error: 'Incomplete or ambiguous external event details.' });
        }
        for (const {id,host,source_ip,message,program,severity} of filterNormalBehaviorEvents(batch,templates).filtered) {
          remote.set(id,{id,host,source_ip,message,program,severity});
        }
        i+=slice.length;
        if (scope && remote.size>=pageSize) {
          moreExternalCandidates=i<ids.length;
          break;
        }
      }
      if (after && !remote.has(after.id)) return stale();
      if (!remote.size) return reply.send([]);
      // Only identifiers and contact fields travel back to PG, never log text.
      base.joinRaw('JOIN jsonb_to_recordset(?::jsonb) contact(id text,host text,source_ip text) ON contact.id=e.es_event_id',
        [JSON.stringify([...remote.values()].map(({id,host,source_ip}) => ({id,host,source_ip})))]);
    } else {
      base.whereNotExists(db('normal_behavior_templates as n').select('n.enabled').where('n.enabled',true)
        .whereRaw('(n.system_id IS NULL OR n.system_id = ?)', [system.id])
        .whereRaw(excludesFromAnalysis('n')).whereRaw(NORMAL_MATCH_SQL));
    }

    const contact = external ? 'contact' : 'e';
    const groupKey = external ? 'COALESCE(e.template_id::text,e.es_event_id)' : 'COALESCE(e.template_id,e.id)';
    const selected = base.select(
      db.raw(groupKey + ' AS group_key'), eventId + ' as event_id', 'e.' + stamp + ' as timestamp',
      's.criterion_id', 's.score', 'e.acknowledged_at', contact+'.host', contact+'.source_ip',
    );
    if (key) {
      selected.orderBy('s.score','desc').orderBy('e.' + stamp,'desc').orderBy(eventId,'desc')
        .orderBy('s.criterion_id').limit(pageSize);
    }

    // One narrow row per eligible score. Select top keys BEFORE fetching
    // messages and reason_codes. Distinct contacts are reduced before array
    // aggregation so a million identical senders cost one array element.
    const projection = key ? 'SELECT * FROM candidates' : `
      WITH top_groups AS MATERIALIZED (
        SELECT group_key, criterion_id, MAX(score) AS score,
          COUNT(*)::int AS occurrence_count, COUNT(acknowledged_at)::int AS acknowledged_count,
          MIN(timestamp) AS first_seen, MAX(timestamp) AS last_seen
        FROM candidates GROUP BY group_key, criterion_id
        ORDER BY score DESC, last_seen DESC, group_key, criterion_id LIMIT ?
      ), winners AS (
        SELECT DISTINCT ON (c.group_key, c.criterion_id)
          c.group_key, c.criterion_id, c.event_id, c.timestamp
        FROM candidates c JOIN top_groups g USING (group_key, criterion_id, score)
        ORDER BY c.group_key, c.criterion_id, c.timestamp DESC, c.event_id DESC
      ), contacts AS (
        SELECT group_key, criterion_id,
          ARRAY_AGG(DISTINCT host ORDER BY host) FILTER (WHERE host IS NOT NULL) AS hosts,
          ARRAY_AGG(DISTINCT source_ip ORDER BY source_ip) FILTER (WHERE source_ip IS NOT NULL) AS source_ips
        FROM (
          SELECT DISTINCT group_key, criterion_id, host, source_ip
          FROM candidates JOIN top_groups USING (group_key, criterion_id)
        ) endpoints GROUP BY group_key, criterion_id
      )
      SELECT g.*, g.acknowledged_count=g.occurrence_count AS acknowledged,
        w.event_id, w.timestamp, contacts.hosts, contacts.source_ips
      FROM top_groups g JOIN winners w USING (group_key, criterion_id)
      JOIN contacts USING (group_key, criterion_id)`;

    const sql = selected.toSQL();
    const result = await db.raw(`
      WITH candidates AS MATERIALIZED (${sql.sql}), chosen AS (${projection})
      SELECT p.*, c.slug AS criterion_slug, c.name AS criterion_name,
        ${scope ? `to_char(p.timestamp AT TIME ZONE 'UTC',${pgTime}) AS page_stamp,` : ''}
        s.severity_label, s.reason_codes ${external ? '' : ', e.message, e.severity, e.program'}
      FROM chosen p JOIN criteria c ON c.id=p.criterion_id
      JOIN event_scores s ON s.event_id=p.event_id::text AND s.criterion_id=p.criterion_id AND s.score_type='event'
      ${external ? '' : 'JOIN events e ON e.id=p.event_id AND e.timestamp=p.timestamp AND e.system_id=? AND e.timestamp>=? AND e.timestamp<?'}
      ORDER BY p.score DESC, ${key ? 'p.timestamp DESC, p.event_id DESC' : 'p.last_seen DESC, p.group_key'}, p.criterion_id
    `, [...sql.bindings, ...(key ? [] : [limit]), ...(external ? [] : [system.id,since,until])])
      .catch(error => {
        if (key && !external && error.code === '22P02') return null;
        throw error;
      });
    if (!result) return reply.code(400).send({ error: 'Invalid group key.' });
    if (moreExternalCandidates && result.rows.length<pageSize) return stale();
    if (after) {
      const first=result.rows.shift();
      if (!first || first.event_id!==after.id || first.page_stamp!==after.stamp || Number(first.score)!==after.score) return stale();
    }

    return reply.send(result.rows.map((r: any) => {
      if (scope) {
        r.page_cursor=encodePosition({started,score:Number(r.score),stamp:r.page_stamp,id:r.event_id},scope);
        delete r.page_stamp;
      }
      if (external) {
        const event = remote.get(r.event_id)!;
        r.message = event.message;
        r.severity = event.severity ?? null;
        r.program = event.program ?? null;
      }
      if (typeof r.reason_codes === 'string') {
        try { r.reason_codes = JSON.parse(r.reason_codes); } catch { /* legacy text */ }
      }
      if (!key) {
        r.hosts ??= [];
        r.source_ips ??= [];
      }
      return r;
    }));
  }

  app.get<{ Params: { systemId:string }; Querystring: GroupQuery }>(
    '/api/v1/systems/:systemId/event-scores/grouped',
    { preHandler: requireAuth(PERMISSIONS.EVENTS_VIEW) },
    async (request, reply) => grouped(request.params.systemId, request.query, reply),
  );
  app.get<{ Params: { systemId:string; groupKey:string }; Querystring: GroupQuery }>(
    '/api/v1/systems/:systemId/event-scores/grouped/:groupKey/events',
    { preHandler: requireAuth(PERMISSIONS.EVENTS_VIEW) },
    async (request, reply) => grouped(request.params.systemId, request.query, reply, request.params.groupKey,
      request.currentUser ? 'user:'+request.currentUser.id : 'key:'+request.apiKey?.id),
  );

  // ── Meta result for a window ───────────────────────────────
  app.get<{ Params: { windowId: string } }>(
    '/api/v1/windows/:windowId/meta',
    { preHandler: requireAuth(PERMISSIONS.DASHBOARD_VIEW) },
    async (request, reply) => {
      const meta = await db('meta_results')
        .join('windows', 'windows.id', 'meta_results.window_id')
        .where({ 'windows.id': request.params.windowId })
        .first('meta_results.*', 'windows.trigger as window_trigger', 'windows.system_id as owner_system');
      if (meta?.window_trigger === 'manual') {
        const status = await reportStatus(db, reportOwner(request), meta.owner_system, meta.window_id);
        if (status?.status !== 'done') return reply.code(404).send({ error: 'No meta result for this window' });
      }
      if (meta) {
        delete meta.window_trigger;
        delete meta.owner_system;
      }

      if (!meta) {
        return reply.code(404).send({ error: 'No meta result for this window' });
      }

      // Parse JSON fields safely (corrupted data shouldn't crash the endpoint)
      const safeJsonParse = (val: unknown) => {
        if (typeof val === 'string') { try { return JSON.parse(val); } catch { return val; } }
        return val;
      };
      return reply.send({
        ...meta,
        meta_scores: safeJsonParse(meta.meta_scores),
        findings: safeJsonParse(meta.findings),
        key_event_ids: meta.key_event_ids ? safeJsonParse(meta.key_event_ids) : null,
      });
    },
  );

  // ── Windows for a system ───────────────────────────────────
  app.get<{ Querystring: { system_id?: string; from?: string; to?: string; limit?: string } }>(
    '/api/v1/windows',
    { preHandler: requireAuth(PERMISSIONS.DASHBOARD_VIEW) },
    async (request, reply) => {
      const owner = reportOwner(request);
      let query = db('windows').where(function () {
        this.whereNot('trigger', 'manual');
        if (owner) this.orWhereExists(db('audit_log as a').select('a.id')
          .where({'a.resource_type':'manual_report','a.action':'manual_report_started'})
          .whereRaw("a.resource_id=windows.id::text AND a.details->>'owner'=?", [owner]));
      }).orderBy('to_ts', 'desc');

      if (request.query.system_id) query = query.where({ system_id: request.query.system_id });
      if (request.query.from) query = query.where('from_ts', '>=', request.query.from);
      if (request.query.to) query = query.where('to_ts', '<=', request.query.to);

      const rawLimit = Number(request.query.limit ?? 50);
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, rawLimit), 200) : 50;
      query = query.limit(limit);

      const windows = await query.select('*');
      return reply.send(windows);
    },
  );

  // ── LLM usage stats ───────────────────────────────────────

  app.get<{ Querystring: { from?: string; to?: string; system_id?: string; limit?: string } }>(
    '/api/v1/llm-usage',
    { preHandler: requireAuth(PERMISSIONS.AI_USAGE_VIEW) },
    async (request, reply) => {
      const rawLimit = Number(request.query.limit ?? 200);
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, rawLimit), 1000) : 200;

      let query = db('llm_usage').orderBy('created_at', 'desc').limit(limit);

      if (request.query.from) query = query.where('created_at', '>=', request.query.from);
      if (request.query.to) query = query.where('created_at', '<=', request.query.to);
      if (request.query.system_id) query = query.where({ system_id: request.query.system_id });

      const usage = await query.select('*');

      // Current model from DB/env (used only as fallback for legacy records
      // that were inserted before migration 008 added the model column).
      const aiCfg = await resolveAiConfig(db);
      const currentModel = aiCfg.model;

      // Resolve system names for display
      const systemIds = [...new Set(usage.map((r: any) => r.system_id).filter(Boolean))];
      const systemNames: Record<string, string> = {};
      if (systemIds.length > 0) {
        const systems = await db('monitored_systems').whereIn('id', systemIds).select('id', 'name');
        for (const s of systems) {
          systemNames[s.id] = s.name;
        }
      }

      // Enrich each record:
      // - model: use stored model, fall back to current env for legacy records
      // - cost_estimate: use stored cost (locked at insert time), fall back
      //   to computing from the record's model for legacy records
      const enrichedRecords = usage.map((r: any) => {
        const recordModel = r.model || currentModel;
        // PostgreSQL integer/bigint/decimal can arrive as strings — normalize
        const tokenInput = Number(r.token_input) || 0;
        const tokenOutput = Number(r.token_output) || 0;
        const storedCost = r.cost_estimate != null ? Number(r.cost_estimate) : null;
        const finalCost = (storedCost !== null && Number.isFinite(storedCost) && storedCost >= 0)
          ? storedCost
          : estimateCost(tokenInput, tokenOutput, recordModel, 0, Number(r.request_count) === 1);
        return {
          ...r,
          token_input: tokenInput,
          token_output: tokenOutput,
          model: recordModel,
          system_name: r.system_id ? (systemNames[r.system_id] ?? 'Unknown') : null,
          cost_estimate: finalCost,
        };
      });

      // Totals — apply same filters, computed over the FULL dataset (not
      // limited by pagination) so summary cards are always accurate.
      let totalsQuery = db('llm_usage');
      if (request.query.from) totalsQuery = totalsQuery.where('created_at', '>=', request.query.from);
      if (request.query.to) totalsQuery = totalsQuery.where('created_at', '<=', request.query.to);
      if (request.query.system_id) totalsQuery = totalsQuery.where({ system_id: request.query.system_id });

      const rawTotals = await totalsQuery
        .sum('token_input as total_input')
        .sum('token_output as total_output')
        .sum('request_count as total_requests')
        .sum('cost_estimate as total_stored_cost')
        .count('id as total_runs')
        .first();

      let unpricedQuery = db('llm_usage').whereNull('cost_estimate');
      if (request.query.from) unpricedQuery = unpricedQuery.where('created_at', '>=', request.query.from);
      if (request.query.to) unpricedQuery = unpricedQuery.where('created_at', '<=', request.query.to);
      if (request.query.system_id) unpricedQuery = unpricedQuery.where({ system_id: request.query.system_id });
      const unpricedByModel = await unpricedQuery
        .select('model', db.raw('(request_count = 1 AND token_input > 272000) AS long_request'))
        .sum('token_input as token_input')
        .sum('token_output as token_output')
        .groupBy('model', 'long_request');

      // PostgreSQL SUM returns bigint/numeric → pg driver serializes as string.
      // Normalize to numbers for a consistent JSON response contract.
      const totalInput = Number(rawTotals?.total_input ?? 0);
      const totalOutput = Number(rawTotals?.total_output ?? 0);
      const totalRequests = Number(rawTotals?.total_requests ?? 0);
      const totalRuns = Number(rawTotals?.total_runs ?? 0);
      let totalCost = rawTotals?.total_stored_cost != null
        ? Number(rawTotals.total_stored_cost)
        : 0;
      if (!Number.isFinite(totalCost)) totalCost = 0;
      for (const row of unpricedByModel) {
        const est = estimateCost(
          Number((row as any).token_input) || 0,
          Number((row as any).token_output) || 0,
          ((row as any).model as string) || currentModel, 0, (row as any).long_request === true,
        );
        if (est != null) totalCost += est;
      }

      const resolvedPricing = resolveModelPricing(currentModel);

      return reply.send({
        records: enrichedRecords,
        totals: {
          total_input: totalInput,
          total_output: totalOutput,
          total_requests: totalRequests,
          total_runs: totalRuns,
          // Stored costs plus on-read estimates for rows that had no catalog match
          // at insert time (dated ids, OpenRouter prefixes, newer GPT-5.x names).
          total_cost: totalCost,
        },
        current_model: currentModel,
        pricing: resolvedPricing
          ? { input: resolvedPricing.input, output: resolvedPricing.output }
          : null,
      });
    },
  );
}
