/**
 * Elasticsearch implementation of EventSource.
 *
 * Reads events from an Elasticsearch cluster while keeping lightweight
 * metadata (acknowledgments, template assignments) in PostgreSQL via the
 * `es_event_metadata` table.
 *
 * The ES query DSL is built dynamically based on the same filters that
 * PgEventSource uses, translated to their ES equivalents.
 */

import type { Client } from '@elastic/elasticsearch';
import type { Knex } from 'knex';
import { externalProof, NORMAL_SKIP, rememberOrigin, skipMatch, supportsExternalId } from '../modules/pipeline/normalSkip.js';
import { expireEvents } from '../modules/maintenance/retention.js';
import { logger } from '../config/logger.js';
import { getDb } from '../db/index.js';
import { getEsClient } from './esClient.js';
import { localTimestamp } from '../config/index.js';
import type {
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
import type { EsSystemConfig } from '../types/index.js';
import { changeStoredAck, type AckCount } from './PgEventSource.js';

// ── Constants ────────────────────────────────────────────────────

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 100;
const FACET_LIMIT = 200;
const MIN_CONTAINS_QUERY_LEN = 3;
const CONTAINS_DEFAULT_LOOKBACK_DAYS = 30;

const ALLOWED_SORT_COLUMNS = new Set([
  'timestamp', 'severity', 'host', 'source_ip', 'program', 'service',
]);

// ── Default field mapping (ECS-compatible) ───────────────────────

const DEFAULT_FIELD_MAPPING: Record<string, string> = {
  '@timestamp': 'timestamp',
  'message': 'message',
  'log.level': 'severity',
  'host.name': 'host',
  'source.ip': 'source_ip',
  'service.name': 'service',
  'log.syslog.facility.name': 'facility',
  'process.name': 'program',
  'trace.id': 'trace_id',
  'span.id': 'span_id',
};

// ── Implementation ───────────────────────────────────────────────

export class EsEventSource implements EventSource {
  private db: Knex;
  private connectionId: string;
  private systemId: string;
  private config: EsSystemConfig;
  private fieldMap: Record<string, string>;  // ES field → LogEvent field
  private reverseMap: Record<string, string>; // LogEvent field → ES field

  constructor(
    systemId: string,
    connectionId: string,
    config: EsSystemConfig,
    db?: Knex,
  ) {
    this.db = db ?? getDb();
    this.systemId = systemId;
    this.connectionId = connectionId;
    this.config = config;
    this.fieldMap = { ...DEFAULT_FIELD_MAPPING, ...(config.field_mapping ?? {}) };
    this.reverseMap = {};
    for (const [esField, logField] of Object.entries(this.fieldMap)) {
      this.reverseMap[logField] = esField;
    }
    // Ensure timestamp and message fields are mapped
    if (config.timestamp_field && config.timestamp_field !== '@timestamp') {
      this.fieldMap[config.timestamp_field] = 'timestamp';
      this.reverseMap['timestamp'] = config.timestamp_field;
    }
    if (config.message_field && config.message_field !== 'message') {
      this.fieldMap[config.message_field] = 'message';
      this.reverseMap['message'] = config.message_field;
    }
  }

  private async getClient(): Promise<Client> {
    return getEsClient(this.connectionId, this.db);
  }

  /** Get the ES field name for a LogEvent field. */
  private esField(logField: string): string {
    return this.reverseMap[logField] ?? logField;
  }

  /** Map an ES hit to a LogEvent. */
  private hitToLogEvent(hit: any): LogEvent {
    const source = hit._source ?? {};
    const event: LogEvent = {
      id: hit._id,
      system_id: this.systemId,
      timestamp: this.extractField(source, 'timestamp') ?? new Date().toISOString(),
      message: this.extractField(source, 'message') ?? '',
      severity: this.extractField(source, 'severity'),
      host: this.extractField(source, 'host'),
      source_ip: this.extractField(source, 'source_ip'),
      service: this.extractField(source, 'service'),
      facility: this.extractField(source, 'facility'),
      program: this.extractField(source, 'program'),
      trace_id: this.extractField(source, 'trace_id'),
      span_id: this.extractField(source, 'span_id'),
      raw: source,
    };
    rememberOrigin(event,this.connectionId,hit._index);
    return event;
  }

  /** Extract a field from ES source using the field mapping. */
  private extractField(source: Record<string, unknown>, logField: string): string | undefined {
    const esField = this.esField(logField);
    // Support nested dot-notation
    const parts = esField.split('.');
    let current: unknown = source;
    for (const part of parts) {
      if (current == null || typeof current !== 'object') return undefined;
      current = (current as Record<string, unknown>)[part];
    }
    if (current == null) return undefined;
    return String(current);
  }

  /** Build the base ES query (index pattern + optional query filter). */
  private baseQuery(): { index: string; query: any } {
    const must: any[] = [];
    if (this.config.query_filter && Object.keys(this.config.query_filter).length > 0) {
      must.push(this.config.query_filter);
    }
    return {
      index: this.config.index_pattern,
      query: must.length > 0 ? { bool: { must } } : { match_all: {} },
    };
  }

  // ── Search & retrieval ─────────────────────────────────────

  async searchEvents(filters: EventSearchFilters): Promise<EventSearchResult> {
    const client = await this.getClient();
    const base = this.baseQuery();

    const rawPage = filters.page ?? 1;
    const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
    const rawLimit = filters.limit ?? DEFAULT_LIMIT;
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, rawLimit), MAX_LIMIT) : DEFAULT_LIMIT;
    const parsedFrom = filters.from && !isNaN(Date.parse(filters.from)) ? filters.from : undefined;
    const parsedTo = filters.to && !isNaN(Date.parse(filters.to)) ? filters.to : undefined;

    // Build query
    const must: any[] = [];
    const filter: any[] = [];

    // Inherit base query
    if (base.query && (base.query as any).bool?.must) {
      must.push(...(base.query as any).bool.must);
    }

    // Severity filter
    if (filters.severity) {
      const sevField = this.esField('severity');
      const severities = filters.severity.split(',').map(s => s.trim().toLowerCase()).filter(s => s.length > 0);
      if (severities.length > 0) {
        filter.push({ terms: { [sevField]: severities } });
      }
    }

    // Simple field filters
    const fieldFilters: Array<[string, string | undefined]> = [
      ['host', filters.host],
      ['source_ip', filters.source_ip],
      ['program', filters.program],
      ['service', filters.service],
      ['trace_id', filters.trace_id],
    ];
    for (const [logField, value] of fieldFilters) {
      if (value) {
        filter.push({ term: { [this.esField(logField)]: value } });
      }
    }

    // System ID filter — for cross-system queries, skip if this source is system-scoped
    // (EsEventSource is always scoped to one system, so system_id filter is implicit)

    // Time range
    if (parsedFrom || parsedTo) {
      const range: Record<string, string> = {};
      if (parsedFrom) range.gte = parsedFrom;
      if (parsedTo) range.lte = parsedTo;
      if (Object.keys(range).length > 0) {
        filter.push({ range: { [this.esField('timestamp')]: range } });
      }
    }

    // Full-text search
    if (filters.q && filters.q.trim().length > 0) {
      const trimmed = filters.q.trim();
      const msgField = this.esField('message');
      if (filters.q_mode === 'contains') {
        // Guardrail for expensive wildcard scans.
        if (trimmed.length < MIN_CONTAINS_QUERY_LEN) {
          return {
            events: [],
            total: 0,
            page,
            limit,
            has_more: false,
          };
        }

        // Keep unbounded contains scans from touching very old indices.
        if (!parsedFrom && !parsedTo) {
          const lookbackFrom = new Date(
            Date.now() - CONTAINS_DEFAULT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000,
          ).toISOString();
          filter.push({ range: { [this.esField('timestamp')]: { gte: lookbackFrom } } });
        }

        const escaped = trimmed.replace(/[*?\\]/g, '\\$&');
        must.push({ wildcard: { [msgField]: { value: `*${escaped}*`, case_insensitive: true } } });
      } else {
        must.push({ match: { [msgField]: { query: trimmed, operator: 'and' } } });
      }
    }

    const query: any = {
      bool: {
        ...(must.length > 0 ? { must } : {}),
        ...(filter.length > 0 ? { filter } : {}),
      },
    };

    // If bool is empty, use match_all
    const boolObj = query.bool as Record<string, any>;
    const hasContent = (boolObj.must && (boolObj.must as any[]).length > 0) ||
                       (boolObj.filter && (boolObj.filter as any[]).length > 0);
    const finalQuery = hasContent ? query : { match_all: {} };

    // Sort
    const sortColumn = ALLOWED_SORT_COLUMNS.has(filters.sort_by ?? '') ? filters.sort_by! : 'timestamp';
    const sortDirection = filters.sort_dir === 'asc' ? 'asc' as const : 'desc' as const;
    const sort: any[] = [
      { [this.esField(sortColumn)]: { order: sortDirection, unmapped_type: 'date' } },
      { _id: { order: 'asc' as const } },
    ];

    // Execute count + search
    const [countResult, searchResult] = await Promise.all([
      client.count({ index: base.index, query: finalQuery }),
      client.search({
        index: base.index,
        query: finalQuery,
        sort,
        from: (page - 1) * limit,
        size: limit,
        _source: true,
      }),
    ]);

    const total = typeof countResult.count === 'number' ? countResult.count : 0;
    const events = (searchResult.hits?.hits ?? []).map((h: any) => this.hitToLogEvent(h));

    // Enrich with PG metadata (acknowledgments)
    await this.enrichWithMetadata(events);

    return {
      events,
      total,
      page,
      limit,
      has_more: (page - 1) * limit + limit < total,
    };
  }

  async getFacets(systemId: string | undefined, days: number): Promise<EventFacets> {
    const client = await this.getClient();
    const base = this.baseQuery();
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

    const tsField = this.esField('timestamp');
    const timeFilter = { range: { [tsField]: { gte: since } } };

    const baseFilter: any[] = [];
    if ((base.query as any)?.bool?.must) {
      baseFilter.push(...(base.query as any).bool.must);
    }
    baseFilter.push(timeFilter);

    const aggs: Record<string, any> = {
      severities: { terms: { field: this.esField('severity'), size: FACET_LIMIT } },
      hosts: { terms: { field: this.esField('host'), size: FACET_LIMIT } },
      source_ips: { terms: { field: this.esField('source_ip'), size: FACET_LIMIT } },
      programs: { terms: { field: this.esField('program'), size: FACET_LIMIT } },
    };

    const result = await client.search({
      index: base.index,
      size: 0,
      query: { bool: { filter: baseFilter } },
      aggs,
    });

    const aggResult = (result.aggregations ?? {}) as Record<string, any>;

    return {
      severities: (aggResult.severities?.buckets ?? []).map((b: any) => String(b.key)),
      hosts: (aggResult.hosts?.buckets ?? []).map((b: any) => String(b.key)),
      source_ips: (aggResult.source_ips?.buckets ?? []).map((b: any) => String(b.key)),
      programs: (aggResult.programs?.buckets ?? []).map((b: any) => String(b.key)),
    };
  }

  async traceEvents(
    value: string,
    field: 'trace_id' | 'message' | 'all',
    fromTs: string,
    toTs: string,
    limit: number,
  ): Promise<TraceResult> {
    const client = await this.getClient();
    const base = this.baseQuery();

    const filter: any[] = [];
    if ((base.query as any)?.bool?.must) filter.push(...(base.query as any).bool.must);
    filter.push({ range: { [this.esField('timestamp')]: { gte: fromTs, lte: toTs } } });

    const should: any[] = [];
    if (field === 'trace_id' || field === 'all') {
      should.push({ term: { [this.esField('trace_id')]: value } });
    }
    if (field === 'message' || field === 'all') {
      should.push({ wildcard: { [this.esField('message')]: { value: `*${value}*`, case_insensitive: true } } });
    }
    if (field === 'all') {
      should.push({ term: { [this.esField('span_id')]: value } });
    }

    const query = {
      bool: {
        filter,
        should,
        minimum_should_match: 1,
      },
    };

    const result = await client.search({
      index: base.index,
      query,
      sort: [{ [this.esField('timestamp')]: { order: 'asc' as const, unmapped_type: 'date' } }],
      size: Math.min(limit, 1000),
      _source: true,
    });

    const events = (result.hits?.hits ?? []).map((h: any) => this.hitToLogEvent(h));
    await this.enrichWithMetadata(events);

    return { events, total: events.length };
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
    const client = await this.getClient();
    const base = this.baseQuery();
    const filter: any[] = [];
    if ((base.query as any)?.bool?.must) filter.push(...(base.query as any).bool.must);

    const tsField = this.esField('timestamp');
    if (opts.from || opts.to) {
      const range: Record<string, string> = {};
      if (opts.from) range.gte = opts.from;
      if (opts.to) range.lte = opts.to;
      filter.push({ range: { [tsField]: range } });
    }

    // Fetch specific events by ID (used by proof-event links in findings)
    if (opts.event_ids?.length) filter.push({ ids: { values: opts.event_ids } });

    // Multi-value filters — ES terms query
    if (opts.severity?.length) filter.push({ terms: { [this.esField('severity')]: opts.severity } });
    if (opts.host?.length) filter.push({ terms: { [this.esField('host')]: opts.host } });
    if (opts.program?.length) filter.push({ terms: { [this.esField('program')]: opts.program } });
    if (opts.service?.length) filter.push({ terms: { [this.esField('service')]: opts.service } });
    if (opts.facility?.length) filter.push({ terms: { [this.esField('facility')]: opts.facility } });

    const query = filter.length > 0 ? { bool: { filter } } : { match_all: {} };

    const result = await client.search({
      index: base.index,
      query,
      sort: [{ [tsField]: { order: 'desc' as const, unmapped_type: 'date' } }],
      size: Math.min(opts.limit, 500),
      _source: true,
    });

    const events = (result.hits?.hits ?? []).map((h: any) => this.hitToLogEvent(h));
    await this.enrichWithMetadata(events);
    return events;
  }

  async countSystemEvents(systemId: string, since: string): Promise<number> {
    const client = await this.getClient();
    const base = this.baseQuery();
    const filter: any[] = [];
    if ((base.query as any)?.bool?.must) filter.push(...(base.query as any).bool.must);
    filter.push({ range: { [this.esField('timestamp')]: { gte: since } } });

    const result = await client.count({
      index: base.index,
      query: { bool: { filter } },
    });

    return typeof result.count === 'number' ? result.count : 0;
  }

  // ── AI pipeline ────────────────────────────────────────────

  async getUnscoredEvents(
    systemId: string | undefined,
    limit: number,
    _liveFrom?: string,
    deferredTemplates?: readonly string[],
  ): Promise<LogEvent[]> {
    if (systemId !== undefined && systemId !== this.systemId) throw new Error('Scoring system mismatch');
    if (!Number.isInteger(limit) || limit <= 0) return [];
    const client = await this.getClient();
    const base = this.baseQuery();
    const filter: any[] = [];
    if ((base.query as any)?.bool?.must) filter.push(...(base.query as any).bool.must);

    // 7-day lookback matches PG getUnscoredEvents and the dashboard score window
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    filter.push({ range: { [this.esField('timestamp')]: { gte: since } } });

    // Fetch a larger batch and filter locally
    const fetchSize = Math.min(limit * 3, 1000);
    const result = await client.search({
      index: base.index,
      query: filter.length > 0 ? { bool: { filter } } : { match_all: {} },
      sort: [{ [this.esField('timestamp')]: { order: 'desc' as const, unmapped_type: 'date' } }],
      size: fetchSize,
      _source: true,
    });

    // Look up only this system's IDs on the current ES page. Keep the hit
    // order and any duplicate IDs for the pipeline's ownership checks.
    const hits = (result.hits?.hits ?? []).filter(hit => typeof hit._id === 'string' && hit._id.length > 0);
    const candidates: LogEvent[] = [], unsupported: LogEvent[] = [];
    for (const hit of hits) {
      (supportsExternalId(hit._id) ? candidates : unsupported).push(this.hitToLogEvent(hit));
    }
    // Surface invalid keys to the worker for error accounting but never
    // include them in the database request or crowd out valid neighbours.
    await this.enrichWithMetadata(candidates);
    const deferred = new Set(deferredTemplates);
    const pending = candidates.filter(event => event.acknowledged_at == null && event.scored_at == null &&
      (event.template_id == null || !deferred.has(event.template_id)));
    if (!pending.length) return unsupported.slice(0, limit);

    // Older scores may predate scored_at or the metadata row itself.
    const scoredRows = await this.db('event_scores')
      .whereIn('event_id', pending.map(event => event.id))
      .whereNot('score_type', NORMAL_SKIP)
      .distinct('event_id')
      .pluck('event_id');
    const scoredSet = new Set(scoredRows);
    return pending.filter(event => !scoredSet.has(event.id)).concat(unsupported).slice(0, limit);
  }

  async getEventsInTimeRange(
    systemId: string,
    fromTs: string,
    toTs: string,
    opts?: { limit?: number; excludeAcknowledged?: boolean },
  ): Promise<LogEvent[]> {
    const client = await this.getClient();
    const base = this.baseQuery();
    const filter: any[] = [];
    if ((base.query as any)?.bool?.must) filter.push(...(base.query as any).bool.must);
    filter.push({ range: { [this.esField('timestamp')]: { gte: fromTs, lt: toTs } } });

    const query = { bool: { filter } };
    const fetchLimit = opts?.limit ?? 10000;

    const result = await client.search({
      index: base.index,
      query,
      sort: [{ [this.esField('timestamp')]: { order: 'asc' as const, unmapped_type: 'date' } }],
      size: Math.min(fetchLimit, 10000),
      _source: true,
    });

    let events = (result.hits?.hits ?? []).map((h: any) => this.hitToLogEvent(h));

    if (opts?.excludeAcknowledged) {
      const ackIds = await this.db('es_event_metadata')
        .where({ system_id: this.systemId })
        .whereNotNull('acknowledged_at')
        .select('es_event_id');
      const ackSet = new Set(ackIds.map((r: any) => r.es_event_id));
      events = events.filter((e) => !ackSet.has(e.id));
    }

    // A truncated or coerced ID could inherit the wrong assessment.
    if (events.some(e => !supportsExternalId(e.id))) throw new Error('Unsupported ES assessment identity');
    // Preserve the distinction between reported zeroes and proven exclusions.
    await this.enrichWithMetadata(events, true);

    return events;
  }

  async countEventsInTimeRange(
    systemId: string,
    fromTs: string,
    toTs: string,
  ): Promise<number> {
    const client = await this.getClient();
    const base = this.baseQuery();
    const filter: any[] = [];
    if ((base.query as any)?.bool?.must) filter.push(...(base.query as any).bool.must);
    filter.push({ range: { [this.esField('timestamp')]: { gte: fromTs, lt: toTs } } });

    const result = await client.count({
      index: base.index,
      query: { bool: { filter } },
    });

    return typeof result.count === 'number' ? result.count : 0;
  }

  // ── Acknowledgment ─────────────────────────────────────────

  async acknowledgeEvents(filters: AckFilters): Promise<number> {
    return (await this.changeRangeAck(filters, false)).count;
  }

  async unacknowledgeEvents(filters: AckFilters): Promise<number> {
    return (await this.changeRangeAck(filters, true)).count;
  }

  async changeRangeAck(filters: AckFilters, undo: boolean): Promise<AckCount> {
    if (filters.system_id !== undefined && filters.system_id !== this.systemId) throw new Error('ACK system mismatch');
    if (!this.connectionId || !this.config?.index_pattern) throw new Error('Missing Elasticsearch configuration');
    return this.db.transaction(async trx => {
      await this.stageRange(trx, filters);
      // Scroll outside the owner lock. Revalidate the exact mapping before
      // an ACK can create any local metadata, including for unseen documents.
      const current = await trx('monitored_systems')
        .where({ id: this.systemId, event_source: 'elasticsearch', es_connection_id: this.connectionId })
        .whereRaw('es_config = ?::jsonb', [JSON.stringify(this.config)]).forKeyShare().first('id');
      if (!current) throw new Error('Elasticsearch source changed during selection');
      const result = await changeStoredAck(trx, { system_id: this.systemId, from: filters.from, to: filters.to }, undo, true);
      await trx.raw('DROP TABLE pg_temp.ack_targets');
      return result;
    });
  }

  // ES can include documents with no local metadata yet. Capture an ID-only
  // snapshot with timestamps in a transaction-local table before changing ACKs.
  // A failed page or duplicate ID across indices aborts the whole operation.
  private async stageRange(trx: Knex.Transaction, scope: AckFilters): Promise<void> {
    const client = await getEsClient(this.connectionId, trx);
    const field = this.esField('timestamp');
    const config = this.config;
    const range = { range: { [field]: { ...(scope.from ? { gte: scope.from } : {}), lte: scope.to } } };
    const filter = config.query_filter ? [config.query_filter, range] : [range];
    await trx.raw('CREATE TEMP TABLE ack_targets(id text PRIMARY KEY, stamp timestamptz NOT NULL) ON COMMIT DROP');
    let scrollId: string | undefined;
    try {
      let page = await client.search({
        index: config.index_pattern, query: { bool: { filter } }, scroll: '2m',
        size: 1000, sort: ['_doc'], _source: false, fields: [{ field, format: 'strict_date_optional_time_nanos' }],
        allow_partial_search_results: false,
      });
      for (;;) {
        scrollId = page._scroll_id ?? scrollId;
        if (page.timed_out || page._shards.failed) throw new Error('Incomplete Elasticsearch snapshot');
        const hits = page.hits.hits;
        if (!hits.length) break;
        if (!scrollId) throw new Error('Missing Elasticsearch scroll ID');
        await trx('ack_targets').insert(hits.map(hit => {
          const stamps = hit.fields?.[field];
          if (!hit._id || !Array.isArray(stamps) || stamps.length !== 1) throw new Error('Ambiguous ES identifier or timestamp');
          return { id: hit._id, stamp: stamps[0] };
        }));
        page = await client.scroll({ scroll_id: scrollId, scroll: '2m' });
      }
    } finally {
      if (scrollId) await client.clearScroll({ scroll_id: scrollId }).catch(() => {});
    }
  }

  // ── Maintenance & admin ────────────────────────────────────

  async deleteOldEvents(systemId: string, cutoffIso: string): Promise<BulkDeleteResult> {
    if (systemId !== this.systemId) throw new Error('Retention system mismatch');
    // The ES cluster stays read-only. Only local metadata and unambiguous scores expire.
    return expireEvents(this.db, 'elasticsearch', systemId, cutoffIso);
  }

  async bulkDeleteEvents(_filters: BulkDeleteFilters): Promise<BulkDeleteResult> {
    // Cannot delete events from read-only ES.
    logger.debug(`[${localTimestamp()}] ES: bulkDeleteEvents is a no-op for Elasticsearch-backed systems (read-only).`);
    return { deleted_events: 0, deleted_scores: 0 };
  }

  async totalEventCount(): Promise<number> {
    const client = await this.getClient();
    const base = this.baseQuery();
    const result = await client.count({
      index: base.index,
      query: base.query,
    });
    return typeof result.count === 'number' ? result.count : 0;
  }

  // ── Private helpers ────────────────────────────────────────

  /**
   * Enrich LogEvents with PG-side metadata (acknowledged_at, template_id).
   */
  private async enrichWithMetadata(events: LogEvent[], verifySkips = false): Promise<void> {
    if (events.length === 0) return;

    const eventIds = events.map((e) => e.id);
    const metaRows = verifySkips
      ? (await this.db.raw(`SELECT e.es_event_id, e.acknowledged_at, e.template_id, e.scored_at,
          -- Preserve the old external timestamp formats for unmarked data.
          -- Only a marker requires an exact comparison against the ES hit.
          (SELECT CASE WHEN e.event_timestamp IS NOT DISTINCT FROM v.stamp::timestamptz
             THEN s.reason_codes->>3 ELSE 'mismatch' END
           FROM event_scores s WHERE s.event_id=e.es_event_id AND ${skipMatch('e',true)} LIMIT 1) AS proof
        FROM jsonb_to_recordset(?::jsonb) AS v(id text,stamp text)
        JOIN es_event_metadata e ON e.es_event_id=v.id AND e.system_id=?`,
        [JSON.stringify(events.map(({id,timestamp})=>({id,stamp:timestamp}))),this.systemId])).rows
      : await this.db('es_event_metadata')
        .where({ system_id: this.systemId })
        .whereIn('es_event_id', eventIds)
        .select('es_event_id', 'acknowledged_at', 'template_id', 'scored_at');

    const metaMap = new Map<string, { acknowledged_at?: string | null; template_id?: string | null;
      scored_at?: string | null; proof?: string | null }>();
    for (const row of metaRows) {
      if (row.proof === 'mismatch') throw new Error('Inconsistent ES assessment identity');
      metaMap.set(row.es_event_id, row);
    }

    for (const event of events) {
      const meta = metaMap.get(event.id);
      if (meta) {
        event.acknowledged_at = meta.acknowledged_at;
        event.template_id = meta.template_id;
        event.scored_at = meta.scored_at;
        if (meta.proof != null) {
          if (meta.proof !== externalProof(event)) throw new Error('Inconsistent ES assessment identity');
          event.normal_skipped = true;
        }
      }
    }
  }
}
