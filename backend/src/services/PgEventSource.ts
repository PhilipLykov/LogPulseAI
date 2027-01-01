import { bindMetaSender } from '../modules/pipeline/incrementalMeta.js';
/**
 * PostgreSQL implementation of EventSource.
 *
 * Extracts all event-related Knex queries from route handlers and pipeline
 * modules into a single cohesive class. Route handlers and pipeline jobs
 * delegate to this class via the EventSource interface.
 */

import { excludesFromAnalysis } from '../modules/pipeline/normalBehavior.js';
import type { Knex } from 'knex';
import { ACK_LOCK_CLASS, ackKey } from './ackRevision.js';
import { expireEvents } from '../modules/maintenance/retention.js';
import { deleteStoredEvents } from './localEventDeletion.js';
import { getDb } from '../db/index.js';
import { CRITERIA } from '../types/index.js';
import { PORT_SECURITY_EVIDENCE_SQL } from '../modules/pipeline/systemScore.js';
import { NORMAL_MATCH_SQL } from '../modules/pipeline/normalBehavior.js';
import { EVENT_OR_SKIP_JOIN, NORMAL_SKIP, skipMatch } from '../modules/pipeline/normalSkip.js';
import { windowOrigins } from './EventSource.js';
import type {
  WindowEvidence,
  EventSource,
  LogEvent,
  EventSearchFilters,
  EventSearchResult,
  EventFacets,
  TraceResult,
  AckFilters,
  BulkDeleteFilters,
  BulkDeleteResult,
} from './EventSource.js';

// ── Constants ────────────────────────────────────────────────────

const ALLOWED_SORT_COLUMNS = new Set([
  'timestamp', 'severity', 'host', 'source_ip', 'program', 'service',
]);

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 100;
const FACET_LIMIT = 200;
const MIN_CONTAINS_QUERY_LEN = 3;
const CONTAINS_DEFAULT_LOOKBACK_DAYS = 30;

// ── Helpers ──────────────────────────────────────────────────────

/** Escape LIKE/ILIKE wildcards to prevent pattern injection. */
function escapeLike(value: string): string {
  return value.replace(/[%_\\]/g, '\\$&');
}

/** Parse raw JSON field safely. */
function parseRawField(raw: unknown): unknown {
  if (raw && typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { /* keep as string */ }
  }
  return raw;
}

/** Normalise a result row (parse raw JSON). */
function normaliseRow(row: any): LogEvent {
  return { ...row, raw: parseRawField(row.raw) };
}

// ── Select columns used by search queries ────────────────────────

const SEARCH_COLUMNS = [
  'events.id',
  'events.system_id',
  'monitored_systems.name as system_name',
  'events.log_source_id',
  'events.timestamp',
  'events.received_at',
  'events.message',
  'events.severity',
  'events.host',
  'events.source_ip',
  'events.service',
  'events.program',
  'events.facility',
  'events.trace_id',
  'events.span_id',
  'events.external_id',
  'events.raw',
  'events.acknowledged_at',
];

const TRACE_COLUMNS = [
  'events.id',
  'events.system_id',
  'monitored_systems.name as system_name',
  'events.timestamp',
  'events.message',
  'events.severity',
  'events.host',
  'events.source_ip',
  'events.program',
  'events.service',
  'events.trace_id',
  'events.span_id',
  'events.external_id',
  'events.raw',
];

export type AckScope = AckFilters & { groupKey?: string };
export type AckCount = { count: number; pending_scoring: number; outside_scoring_horizon: number };

/** A single conditional UPDATE scopes both the read and the write. ES ranges
 * require a transaction-local ack_targets snapshot prepared by EsEventSource. */
export async function changeStoredAck(db: Knex, scope: AckScope, undo: boolean, es = false): Promise<AckCount> {
  if (!db.isTransaction) return db.transaction(trx => changeStoredAck(trx,scope,undo,es));
  const key = ackKey(scope.system_id);
  // The evidence reader takes the matching shared lock only during local
  // publication. A rollback, including a failed audit, cancels both changes.
  await db.raw("SET LOCAL lock_timeout = '2s'");
  await db.raw('SELECT pg_advisory_xact_lock(?,hashtext(?))',[ACK_LOCK_CLASS,key]);
  const result = await updateStoredAck(db,scope,undo,es);
  if (result.count) {
    await db.raw(`INSERT INTO app_config (key,value) VALUES (?,to_jsonb(gen_random_uuid()))
                  ON CONFLICT (key) DO UPDATE SET value=excluded.value`,[key]);
  }
  return result;
}

async function updateStoredAck(db: Knex, scope: AckScope, undo: boolean, es: boolean): Promise<AckCount> {
  if ((es || scope.groupKey !== undefined) && !scope.system_id) throw new Error('Missing ACK system');
  if (scope.system_id !== undefined && !scope.system_id.trim()) throw new Error('Invalid ACK system');
  if (scope.groupKey !== undefined && !scope.groupKey.trim()) throw new Error('Invalid ACK group');
  const table = es ? 'es_event_metadata' : 'events';
  const id = es ? 'e.es_event_id' : 'e.id::text';
  const timestamp = es ? 'e.event_timestamp' : 'e.timestamp';
  const predicates: string[] = [];
  const values: string[] = [];
  if (scope.system_id) {
    predicates.push('e.system_id = ?');
    values.push(scope.system_id);
  }
  if (scope.groupKey) {
    // Equivalent to the GET's COALESCE(template_id::text, id::text), with
    // indexable UUID equality and no UUID cast for opaque ES document IDs.
    const template = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(scope.groupKey) ? 'e.template_id' : 'e.template_id::text';
    predicates.push(`(${template} = ? OR (e.template_id IS NULL AND ${id} = ?))`);
    values.push(scope.groupKey, scope.groupKey);
  } else if (es) {
    if (!undo) {
      const inserted = await db.raw(`
        INSERT INTO es_event_metadata AS e (system_id, es_event_id, event_timestamp, acknowledged_at)
        SELECT ?, id, stamp, now() FROM ack_targets
        ON CONFLICT (system_id, es_event_id) DO UPDATE
        SET acknowledged_at = excluded.acknowledged_at, event_timestamp = COALESCE(e.event_timestamp, excluded.event_timestamp)
        WHERE e.acknowledged_at IS NULL AND (e.event_timestamp IS NULL OR e.event_timestamp = excluded.event_timestamp)
      `, [scope.system_id!]);
      return { count: inserted.rowCount, pending_scoring: 0, outside_scoring_horizon: 0 };
    }
    predicates.push('EXISTS (SELECT FROM ack_targets t WHERE t.id=e.es_event_id AND (e.event_timestamp IS NULL OR e.event_timestamp=t.stamp))');
  } else {
    predicates.push('e.timestamp <= ?');
    values.push(scope.to);
    if (scope.from) {
      predicates.push('e.timestamp >= ?');
      values.push(scope.from);
    }
  }
  const where = predicates.join(' AND ');
  if (!undo) {
    // Keep the underlying scores visible to show_acknowledged and available
    // for undo. Scoring and effective maxima exclude acknowledged_at directly.
    const changed = await db.raw(`UPDATE ${table} e SET acknowledged_at=now()
      WHERE ${where} AND e.acknowledged_at IS NULL`, values);
    return { count: changed.rowCount, pending_scoring: 0, outside_scoring_horizon: 0 };
  }

  // Older ACKs deleted the score rows while leaving scored_at populated.
  // Those cannot be distinguished from a sparse all-zero score. Put missing
  // evidence back in the scoring queue without touching shared score IDs.
  // An exact Mark OK skip already has a known reason. Undo only changes
  // acknowledgement and must not convert that exclusion to a paid replay.
  const changed = await db.raw(`
    WITH changed AS (
      UPDATE ${table} e SET acknowledged_at=NULL,
        scored_at=CASE WHEN e.scored_at IS NOT NULL AND EXISTS (
          SELECT FROM event_scores s WHERE s.event_id=${id}
            AND (s.score_type='event' OR ${skipMatch('e',es)})
        ) THEN e.scored_at END
        ${es && !scope.groupKey ? ', event_timestamp=COALESCE(e.event_timestamp, (SELECT stamp FROM ack_targets WHERE id=e.es_event_id))' : ''}
      WHERE ${where} AND e.acknowledged_at IS NOT NULL
      RETURNING e.system_id, e.scored_at, ${timestamp} AS stamp
    ), pending AS (
      SELECT system_id, min(stamp) AS lo, max(stamp) AS hi
      FROM changed WHERE scored_at IS NULL AND system_id IS NOT NULL
        AND stamp BETWEEN now()-interval '7 days' AND now()
      GROUP BY system_id
    ), remember AS (
      -- Keep one durable range per affected system. A later undo replaces
      -- the generation even if the previous range happened to be identical.
      INSERT INTO app_config AS a (key, value)
      SELECT 'ack-recalc:' || system_id::text, jsonb_build_object(
        'lo',lo,'hi',hi,'generation',gen_random_uuid(),'due',now())
      FROM pending ORDER BY system_id
      ON CONFLICT (key) DO UPDATE SET value = excluded.value || jsonb_build_object(
        'lo',GREATEST(now()-interval '7 days',LEAST((a.value->>'lo')::timestamptz,(excluded.value->>'lo')::timestamptz)),
        'hi',GREATEST((a.value->>'hi')::timestamptz,(excluded.value->>'hi')::timestamptz))
    )
    SELECT COUNT(*)::int AS count, COUNT(*) FILTER (WHERE scored_at IS NULL)::int AS pending_scoring,
      COUNT(*) FILTER (WHERE scored_at IS NULL AND (stamp IS NULL OR stamp < now()-interval '7 days' OR stamp > now()))::int AS outside_scoring_horizon
    FROM changed
  `, values);
  return changed.rows[0];
}

// ── Implementation ───────────────────────────────────────────────

export class PgEventSource implements EventSource {
  private db: Knex;

  constructor(db?: Knex) {
    this.db = db ?? getDb();
  }

  // ── Search & retrieval ─────────────────────────────────────

  async searchEvents(filters: EventSearchFilters): Promise<EventSearchResult> {
    const {
      q, q_mode, system_id, severity, host, source_ip,
      program, service, trace_id, from, to,
    } = filters;

    const rawPage = filters.page ?? 1;
    const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
    const rawLimit = filters.limit ?? DEFAULT_LIMIT;
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, Math.floor(rawLimit)), MAX_LIMIT) : DEFAULT_LIMIT;
    const offset = (page - 1) * limit;
    let appliedFrom: string | undefined;
    // Bound navigation by arrival time, not log time. Late batches can
    // contain backdated entries. This is not an MVCC snapshot across calls.
    const through = filters.received_through ?? (filters.include_total === false ? new Date().toISOString() : undefined);
    const parsedFrom = from && !isNaN(Date.parse(from)) ? from : undefined;
    const parsedTo = to && !isNaN(Date.parse(to)) ? to : undefined;

    const sortColumn = ALLOWED_SORT_COLUMNS.has(filters.sort_by ?? '') ? filters.sort_by! : 'timestamp';
    const sortDirection = filters.sort_dir === 'asc' ? 'asc' : 'desc';

    // Build base query
    const baseQuery = this.db('events');

    if (system_id) baseQuery.where('events.system_id', system_id);
    if (through) baseQuery.where('events.received_at', '<=', through);

    if (severity) {
      const severities = severity.split(',').map(s => s.trim().toLowerCase()).filter(s => s.length > 0);
      if (severities.length > 0) {
        baseQuery.whereRaw(
          `LOWER(events.severity) IN (${severities.map(() => '?').join(', ')})`,
          severities,
        );
      }
    }

    if (host) {
      const hosts = host.split(',').map(h => h.trim()).filter(h => h.length > 0);
      if (hosts.length === 1) {
        baseQuery.where('events.host', hosts[0]);
      } else if (hosts.length > 1) {
        baseQuery.whereIn('events.host', hosts);
      }
    }
    if (source_ip) {
      const ips = source_ip.split(',').map(ip => ip.trim()).filter(ip => ip.length > 0);
      if (ips.length === 1) {
        baseQuery.where('events.source_ip', ips[0]);
      } else if (ips.length > 1) {
        baseQuery.whereIn('events.source_ip', ips);
      }
    }
    if (program) {
      const programs = program.split(',').map(p => p.trim()).filter(p => p.length > 0);
      if (programs.length === 1) {
        baseQuery.where('events.program', programs[0]);
      } else if (programs.length > 1) {
        baseQuery.whereIn('events.program', programs);
      }
    }
    if (service) baseQuery.where('events.service', service);
    if (trace_id) baseQuery.where('events.trace_id', trace_id);
    if (parsedFrom) baseQuery.where('events.timestamp', '>=', parsedFrom);
    if (parsedTo) baseQuery.where('events.timestamp', '<=', parsedTo);

    // Full-text search
    if (q && q.trim().length > 0) {
      const trimmed = q.trim();
      if (q_mode === 'contains') {
        // Guardrail for expensive wildcard-like search patterns.
        if (trimmed.length < MIN_CONTAINS_QUERY_LEN) {
          return {
            events: [],
            total: 0,
            page,
            limit,
            has_more: false,
          };
        }

        // Keep unbounded substring scans from traversing very old partitions.
        if (!parsedFrom && !parsedTo) {
          appliedFrom = new Date(
            Date.now() - CONTAINS_DEFAULT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000,
          ).toISOString();
          baseQuery.where('events.timestamp', '>=', appliedFrom);
        }

        baseQuery.where('events.message', 'ILIKE', `%${escapeLike(trimmed)}%`);
      } else {
        baseQuery.whereRaw(
          `to_tsvector('english', events.message) @@ websearch_to_tsquery('english', ?)`,
          [trimmed],
        );
      }
    }

    const joined = baseQuery.clone().join('monitored_systems', 'events.system_id', 'monitored_systems.id');

    // Counting the global feed can scan every partition. A single lookahead
    // row gives the page and has_more from one statement snapshot instead.
    let total: number | null = null;
    if (filters.include_total !== false) {
      const countResult = await joined.clone().clearSelect().clearOrder()
        .count('events.id as total').first();
      total = Number(countResult?.total ?? 0);
    }

    // Each system can contribute at most offset + take rows to that same
    // prefix of the global order. Probe the existing (system_id, timestamp)
    // indexes instead of sorting every partition. Keep selective searches and
    // deep pages on the ordinary plan so sparse matches don't force long walks.
    const take = total === null ? limit + 1 : limit;
    const browse = sortColumn === 'timestamp' && !system_id && offset + take <= 1001
      && !q?.trim() && !severity && !host && !source_ip && !program && !service && !trace_id;
    const query = browse
      ? this.db('monitored_systems').joinRaw('CROSS JOIN LATERAL (?) AS events', [
        baseQuery.clone().select('events.*').whereRaw('events.system_id = monitored_systems.id')
          .orderBy('events.timestamp', sortDirection).orderBy('events.id', 'asc').limit(offset + take),
      ])
      : joined;
    const rows = await query
      .select(...SEARCH_COLUMNS)
      .orderBy(`events.${sortColumn}`, sortDirection)
      .orderBy('events.id', 'asc')
      .limit(take)
      .offset(offset);

    return {
      events: rows.slice(0, limit).map(normaliseRow),
      total,
      ...(through ? { received_through: through } : {}),
      ...(appliedFrom ? { applied_from: appliedFrom } : {}),
      page,
      limit,
      has_more: total === null ? rows.length > limit : offset + limit < total,
    };
  }

  async getFacets(systemId: string | undefined, days: number): Promise<EventFacets> {
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

    // One traversal of the selected partitions instead of four simultaneous
    // DISTINCT queries. Grouping sets yield independent value lists, never a
    // cross-product. Keep the existing server collation and limit per column.
    const values = (col: 'severity' | 'host' | 'source_ip' | 'program') =>
      `ARRAY(SELECT ${col}::text FROM buckets WHERE ${col} IS NOT NULL AND ${col} <> ''
             ORDER BY buckets.${col} LIMIT ${FACET_LIMIT})`;
    const result = await this.db.raw(`
      WITH buckets AS MATERIALIZED (
        SELECT severity, host, source_ip, program FROM events
        WHERE "timestamp" >= ? ${systemId ? 'AND system_id = ?' : ''}
        GROUP BY GROUPING SETS (severity, host, source_ip, program)
      )
      SELECT ${values('severity')} AS severities, ${values('host')} AS hosts,
             ${values('source_ip')} AS source_ips, ${values('program')} AS programs
    `, systemId ? [since, systemId] : [since]);
    return result.rows[0];
  }

  async traceEvents(
    value: string,
    field: 'trace_id' | 'message' | 'all',
    fromTs: string,
    toTs: string,
    limit: number,
  ): Promise<TraceResult> {
    const query = this.db('events')
      .join('monitored_systems', 'events.system_id', 'monitored_systems.id')
      .where('events.timestamp', '>=', fromTs)
      .where('events.timestamp', '<=', toTs);

    if (field === 'trace_id') {
      query.where('events.trace_id', value);
    } else if (field === 'message') {
      query.where('events.message', 'ILIKE', `%${escapeLike(value)}%`);
    } else {
      query.where(function () {
        this.where('events.trace_id', value)
          .orWhere('events.span_id', value)
          .orWhere('events.message', 'ILIKE', `%${escapeLike(value)}%`);
      });
    }

    const rows = await query.select(...TRACE_COLUMNS).orderBy('events.timestamp', 'asc').limit(limit);

    return {
      events: rows.map(normaliseRow),
      total: rows.length,
    };
  }

  async getSystemEvents(
    systemId: string,
    opts: {
      from?: string;
      to?: string;
      limit: number;
      severity?: string[];
      host?: string[];
      program?: string[];
      service?: string[];
      facility?: string[];
      event_ids?: string[];
    },
  ): Promise<LogEvent[]> {
    let query = this.db('events')
      .where({ system_id: systemId })
      .orderBy('timestamp', 'desc')
      .limit(opts.limit);

    if (opts.from) query = query.where('timestamp', '>=', opts.from);
    if (opts.to) query = query.where('timestamp', '<=', opts.to);

    // Fetch specific events by ID (used by proof-event links in findings)
    if (opts.event_ids?.length) query = query.whereIn('id', opts.event_ids);

    // Multi-value filters — WHERE column IN (...)
    if (opts.severity?.length) query = query.whereIn('severity', opts.severity);
    if (opts.host?.length) query = query.whereIn('host', opts.host);
    if (opts.program?.length) query = query.whereIn('program', opts.program);
    if (opts.service?.length) query = query.whereIn('service', opts.service);
    if (opts.facility?.length) query = query.whereIn('facility', opts.facility);

    const rows = await query.select('*');
    return rows.map(normaliseRow);
  }

  async countSystemEvents(systemId: string, since: string): Promise<number> {
    const result = await this.db('events')
      .where({ system_id: systemId })
      .where('timestamp', '>=', since)
      .count('id as cnt')
      .first();
    return Number(result?.cnt ?? 0);
  }

  // ── AI pipeline ────────────────────────────────────────────

  private pendingEvents(recentCutoff: string, now: number) {
    return this.db('events')
      .whereNull('scored_at')
      .whereNull('acknowledged_at')
      .where('timestamp', '>=', recentCutoff)
      .where('timestamp', '<=', new Date(now).toISOString())
      .select('id', 'system_id', 'message', 'severity', 'host', 'program', 'service', 'source_ip', 'log_source_id',
        'facility', 'connector_id', 'received_at', this.db.raw('"timestamp"::text AS "timestamp"'),
        this.db.raw(`(received_at >= "timestamp" AND received_at < "timestamp" + interval '15 seconds') AS access_on_time`));
  }

  // One small page across all local systems. Once an unknown template is
  // linked, only the regular scorer should see it again. Exclude retained PG
  // rows for systems now configured to read Elasticsearch.
  async getIdleCandidates(limit: number, systemId?: string, priorityIds?: string[]): Promise<LogEvent[]> {
    if (!Number.isInteger(limit) || limit < 1) return [];
    const now = Date.now();
    const query = this.pendingEvents(new Date(now - 15 * 60_000).toISOString(), now)
      .whereNull('template_id')
      .whereIn('system_id', this.db('monitored_systems').select('id').where('event_source', 'postgresql'));
    if (systemId) query.where('system_id', systemId);
    if (priorityIds) query.whereIn('events.id',priorityIds.slice(0,512));
    return query.orderBy('events.timestamp', 'asc').orderBy('id', 'asc').limit(Math.min(2000, limit));
  }

  // A local cache miss has already linked its template. Include it in the
  // elected scorer's next turn, still checking ACK, ownership and event time.
  async getPriorityCandidates(ids: string[]): Promise<LogEvent[]> {
    if (!ids.length) return [];
    const now = Date.now();
    return this.pendingEvents(new Date(now - 15 * 60_000).toISOString(), now)
      .whereIn('events.id', ids.slice(0, 512))
      .whereIn('system_id', this.db('monitored_systems').select('id').where('event_source', 'postgresql'))
      .limit(513);
  }

  // During a quota pause a linked miss must wait for a paid pass. Two
  // disjoint ranges keep the backlog moving without crowding out fresh input.
  async getQuotaCandidates(limit: number): Promise<LogEvent[]> {
    if (!Number.isInteger(limit) || limit < 1) return [];
    const now = Date.now(), size = Math.min(1000, limit);
    const boundary = new Date(now - 15 * 60_000).toISOString();
    const pending = (from: string) => this.pendingEvents(from, now)
      .whereNull('template_id')
      .whereIn('system_id', this.db('monitored_systems').select('id').where('event_source','postgresql'))
      .orderBy('events.timestamp', 'asc').orderBy('id','asc');
    const recent = await pending(boundary).limit(size);
    if (size === 1) return recent;
    const older = await pending(new Date(now - 6 * 3600_000).toISOString())
      .where('events.timestamp','<',boundary).limit(Math.max(Math.floor(size / 4), size - recent.length));
    return [...recent.slice(0, size - older.length), ...older];
  }

  async getUnscoredEvents(
    systemId: string | undefined,
    limit: number,
    liveFrom?: string,
    deferredTemplates?: readonly string[],
  ): Promise<LogEvent[]> {
    if (!Number.isInteger(limit) || limit <= 0) return [];
    const now = Date.now();
    const recentCutoff = new Date(now - 7 * 86_400_000).toISOString();
    const query = this.pendingEvents(recentCutoff, now);
    if (systemId) query.where('system_id', systemId);

    // Apply before all three LIMITs. Keep unlinked arrivals eligible and
    // check the template again after assignment in the scoring worker.
    if (deferredTemplates?.length) {
      query.where(q => q.whereNull('template_id').orWhereNotIn('template_id', [...deferredTemplates]));
    }

    // Bounded index walks in opposite directions. In small queues the
    // ranges overlap. Only collapse identical partition keys. Reused UUIDs
    // at different timestamps must reach the scoring ownership check.
    const reserve = Math.max(1, Math.floor(limit / 4));
    const oldest = await query.clone().orderBy('events.timestamp', 'asc').orderBy('id', 'asc').limit(reserve);
    if (oldest.length < reserve || limit === 1) return oldest;
    const newest = await query.clone().orderBy('events.timestamp', 'desc').orderBy('id', 'desc').limit(limit - reserve);
    const key = (row: {id: string; timestamp: string}) => row.id + '/' + row.timestamp;
    // A long queue can strand the last unfinished records of a closed
    // window between the oldest and newest pages. Give these first turn.
    const due = liveFrom && systemId && limit >= 4 && oldest.length + newest.length === limit
      ? await query.clone().where('events.timestamp', '>=', liveFrom)
        .orderBy('events.timestamp','asc').orderBy('id','asc').limit(reserve)
      : [];
    const seen = new Set<string>();
    // On a busy sender a few seconds can bury a failure below 80,000
    // other rows. Search the full recent interval by severity in that
    // case. A sparse sender only needs the bounded historical index walk.
    // The first two reserves are untouchable, newest still has >= 3/8.
    let extra: typeof newest = [];
    if (systemId && limit >= 32 && oldest.length + newest.length === limit) {
      const horizon = now - 30 * 60_000;
      const busy = Date.parse(newest[newest.length - 1].timestamp) >= horizon;
      const candidates: Knex.QueryBuilder = busy
        ? query.clone().where('events.timestamp', '>=', new Date(horizon).toISOString())
        : this.db.from(query.clone().orderBy('events.timestamp','desc').orderBy('id','desc')
            .limit(Math.min(20000, 4 * limit)).as('sample'));
      extra = await candidates.whereIn('severity', ['critical','alert','emergency','error'])
        .orderByRaw("CASE WHEN severity='error' THEN 1 ELSE 0 END")
        .orderBy(busy ? 'events.timestamp' : 'timestamp',busy ? 'asc' : 'desc')
        .orderBy('id',busy ? 'asc' : 'desc').limit(Math.floor(limit / 8));
    }
    return [...due, ...oldest, ...extra, ...newest].filter(row => {
      const id = key(row);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    }).slice(0,limit);
  }

  async getEventsInTimeRange(
    systemId: string,
    fromTs: string,
    toTs: string,
    opts?: { limit?: number; excludeAcknowledged?: boolean },
  ): Promise<LogEvent[]> {
    let query = this.db('events')
      .where({ system_id: systemId })
      .where('timestamp', '>=', fromTs)
      .where('timestamp', '<', toTs)
      .select('id', 'system_id', 'timestamp', 'host', 'program', 'message', 'severity', 'template_id', 'acknowledged_at', 'scored_at')
      .orderBy('timestamp', 'asc')
      .orderBy('id', 'asc');

    if (opts?.limit) query = query.limit(opts.limit);
    if (opts?.excludeAcknowledged) query = query.whereNull('acknowledged_at');

    return query;
  }

  private windowMask(filterNormal: boolean) {
    // Use the same rule scope for both readiness and evidence queries.
    const ruleSet = filterNormal ? `applicable AS MATERIALIZED (
      SELECT program_pattern, host_pattern, pattern_regex FROM normal_behavior_templates
      WHERE enabled AND ${excludesFromAnalysis('normal_behavior_templates')} AND (system_id IS NULL OR system_id = ?)
    )` : '';
    const normalFilter = filterNormal
      ? `AND NOT EXISTS (SELECT 1 FROM applicable n WHERE ${NORMAL_MATCH_SQL})` : '';
    return { ruleSet, normalFilter };
  }

  // For a blocked window this needs only one witness from the partial
  // pending-events index. Match pending_count, including the ACK policy,
  // within the same snapshot as the full evidence read.
  async hasPendingWindowEvents(
    systemId: string, fromTs: string, toTs: string, filterNormal: boolean,
  ): Promise<boolean> {
    const { ruleSet, normalFilter } = this.windowMask(filterNormal);
    const { rows } = await this.db.raw(`
      ${ruleSet ? 'WITH ' + ruleSet : ''}
      SELECT 1 FROM events e
      WHERE e.system_id = ? AND e.timestamp >= ? AND e.timestamp < ?
        AND e.scored_at IS NULL AND e.acknowledged_at IS NULL
        ${normalFilter}
      LIMIT 1
    `, [...(filterNormal ? [systemId] : []), systemId, fromTs, toTs]);
    return rows.length > 0;
  }

  /**
   * Compute one snapshot for the entire interval. Keep messages out of the
   * aggregate and sort. Only the selected representatives need their text.
   */
  async getWindowEvidence(
    systemId: string,
    fromTs: string,
    toTs: string,
    opts: { limit: number; excludeAcknowledged: boolean; filterNormal: boolean },
  ): Promise<WindowEvidence> {
    const { ruleSet, normalFilter } = this.windowMask(opts.filterNormal);
    const scores = CRITERIA.map(({ id, slug }) =>
      `COALESCE(MAX(s.score) FILTER (WHERE s.criterion_id = ${id}), 0) AS ${slug}`).join(', ');
    const maxima = CRITERIA.map(({ slug }) =>
      `COALESCE(MAX(${slug}) FILTER (WHERE NOT ack AND NOT omitted), 0) AS peak_${slug}`).join(', ');
    // Reserve one positive witness per criterion before filling by global risk.
    // The six top-1 reads operate on narrow, deduplicated rows only. One event
    // can cover several criteria without spending several slots or adding counts.
    const priority = 'risk DESC, confirmed DESC, timestamp, id';
    const nominees = CRITERIA.map(({ slug }) =>
      `(SELECT id, timestamp FROM representatives WHERE NOT ack AND ${slug} > 0
        ORDER BY ${slug} DESC, ${priority} LIMIT 1)`).join(' UNION ALL ');
    const { rows } = await this.db.raw(`
      WITH ${ruleSet ? ruleSet + ',' : ''} per_event AS (
        SELECT e.id, e.timestamp, COALESCE(e.template_id, e.id) AS group_id,
               e.acknowledged_at IS NOT NULL AS ack, e.scored_at IS NULL AS pending,
               BOOL_OR(s.score_type='${NORMAL_SKIP}') IS TRUE AS omitted,
               BOOL_AND(COALESCE(e.severity IN ('debug','info','informational','notice','normal'), false)) AS routine,
               BOOL_OR(${PORT_SECURITY_EVIDENCE_SQL}) AS confirmed,
               COALESCE(MAX(s.score), 0) AS risk, ${scores}
        FROM events e
        LEFT JOIN event_scores s ON ${EVENT_OR_SKIP_JOIN}
        WHERE e.system_id = ? AND e.timestamp >= ? AND e.timestamp < ?
          ${opts.excludeAcknowledged ? 'AND e.acknowledged_at IS NULL' : ''}
          ${normalFilter}
        GROUP BY e.id, e.timestamp, e.template_id, e.acknowledged_at, e.scored_at
      ), totals AS (
        SELECT BOOL_AND(routine) FILTER (WHERE NOT ack AND NOT omitted) AS routine_levels,
               BOOL_OR(confirmed) FILTER (WHERE NOT omitted) AS confirmed_security,
               COUNT(*) FILTER (WHERE NOT ack AND NOT omitted) AS active,
               COUNT(*) FILTER (WHERE NOT ack AND omitted) AS unassessed,
               COUNT(*) FILTER (WHERE NOT ack AND pending) AS pending_count, ${maxima}
        FROM per_event
      ), ranked AS (
        SELECT p.*, COUNT(*) OVER (PARTITION BY group_id, ack) AS occurrences,
               MAX(timestamp) OVER (PARTITION BY group_id, ack) AS last_timestamp,
               ROW_NUMBER() OVER (
                 PARTITION BY group_id, ack ORDER BY ${priority}
               ) AS position
        FROM per_event p WHERE NOT p.omitted
      ), representatives AS MATERIALIZED (
        SELECT * FROM ranked
        WHERE position = 1 AND (SELECT pending_count = 0 AND active > 0 FROM totals)
      ), nominees AS (
        ${nominees}
      ), examples AS (
        SELECT * FROM representatives
        ORDER BY ack, ((id, timestamp) IN (SELECT id, timestamp FROM nominees)) DESC, ${priority} LIMIT ?
      )
      SELECT t.*, x.*, detail.message, detail.severity, detail.host, detail.program,
             detail.source_ip, detail.log_source_id, detail.connector_id, detail.service
      FROM totals t LEFT JOIN examples x ON true
      -- Unqualified optional fields bind to the inner event columns when
      -- present, otherwise to these NULL defaults in minimal schema fixtures.
      CROSS JOIN (SELECT NULL::text AS host, NULL::text AS program,
                  NULL::text AS source_ip, NULL::text AS log_source_id, NULL::text AS connector_id,
                  NULL::text AS service) defaults
      LEFT JOIN LATERAL (
        SELECT e.message, e.severity, host, program, source_ip, log_source_id, connector_id, service FROM events e
        WHERE e.id = x.id AND e.timestamp = x.timestamp AND e.system_id = ?
      ) detail ON true
      ORDER BY x.timestamp, x.id
    `, [...(opts.filterNormal ? [systemId] : []), systemId, fromTs, toTs, opts.limit, systemId]);
    const readScores = (row: Record<string, unknown>, prefix: string) =>
      Object.fromEntries(CRITERIA.map(({ slug }) => [slug, Number(row[prefix + slug])]));
    const origin = windowOrigins();
    return {
      active: Number(rows[0].active),
      unassessed: Number(rows[0].unassessed),
      confirmedPortSecurity: rows[0].confirmed_security === true,
      allRoutineLevels: rows[0].routine_levels === true,
      pending: Number(rows[0].pending_count),
      maxima: readScores(rows[0], 'peak_'),
      examples: rows.filter((row: any) => row.id != null).map((row: any) => bindMetaSender({
        id: row.id, message: row.message, severity: row.severity ?? undefined,
        timestamp: new Date(row.timestamp).toISOString(),
        lastTimestamp: new Date(row.last_timestamp).toISOString(),
        host: row.host ?? undefined, program: row.program ?? undefined, originIndex: origin(row),
        ...(row.log_source_id ? { sourceId: row.log_source_id } : {}),
        acknowledged: row.ack, count: Number(row.occurrences), scores: readScores(row, ''),
      }, row)),
    };
  }

  async countEventsInTimeRange(
    systemId: string,
    fromTs: string,
    toTs: string,
  ): Promise<number> {
    const result = await this.db('events')
      .where({ system_id: systemId })
      .where('timestamp', '>=', fromTs)
      .where('timestamp', '<', toTs)
      .count('id as cnt')
      .first();
    return Number(result?.cnt ?? 0);
  }

  // ── Acknowledgment ─────────────────────────────────────────

  async acknowledgeEvents(filters: AckFilters): Promise<number> {
    return (await changeStoredAck(this.db, filters, false)).count;
  }

  async unacknowledgeEvents(filters: AckFilters): Promise<number> {
    return (await changeStoredAck(this.db, filters, true)).count;
  }

  // ── Maintenance & admin ────────────────────────────────────

  async deleteOldEvents(systemId: string, cutoffIso: string): Promise<BulkDeleteResult> {
    return expireEvents(this.db, 'postgresql', systemId, cutoffIso);
  }

  async bulkDeleteEvents(filters: BulkDeleteFilters): Promise<BulkDeleteResult> {
    return deleteStoredEvents(this.db, filters);
  }

  async totalEventCount(): Promise<number> {
    const result = await this.db('events').count('id as cnt').first();
    return Number(result?.cnt ?? 0);
  }

}
