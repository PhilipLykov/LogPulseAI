/**
 * EventSource abstraction layer.
 *
 * Defines the contract for querying events regardless of the underlying
 * data store (PostgreSQL or Elasticsearch).  Every event-related query
 * in the application must go through this interface so that systems can
 * independently choose their storage backend.
 */

// ── Shared filter / result types ─────────────────────────────────

/** Represents one event as returned to callers (dashboard, API, pipeline). */
export interface LogEvent {
  id: string;
  system_id: string;
  system_name?: string;          // populated when joined with monitored_systems
  log_source_id?: string;
  connector_id?: string | null;
  timestamp: string;
  received_at?: string;
  message: string;
  severity?: string;
  host?: string;
  source_ip?: string;
  service?: string;
  facility?: string;
  program?: string;
  trace_id?: string;
  span_id?: string;
  external_id?: string;
  raw?: Record<string, unknown> | string;
  acknowledged_at?: string | null;
  template_id?: string | null;
  normalized_hash?: string;
  scored_at?: string | null;
  /** Internal window evidence. Only a positively verified exclusion sets this flag. */
  normal_skipped?: boolean;
}

/** Complete counts and maxima are independent of the LLM example budget. */
export interface WindowEvidence {
  confirmedPortSecurity?: boolean;
  allRoutineLevels?: boolean;
  active: number;
  pending: number;
  /** Unmasked, unacknowledged events previously skipped under Mark as OK. */
  unassessed?: number;
  maxima: Record<string, number>;
  examples: Array<{
    id: string;
    message: string;
    severity?: string;
    /** Representative time and latest occurrence in this template/ack group, both UTC. */
    timestamp?: string;
    lastTimestamp?: string;
    program?: string;
    host?: string;
    /** Local to this window. Different senders can report the same host. */
    originIndex?: number;
    /** Internal lookup only, replaced by an alias before model submission. */
    sourceId?: string;
    count: number;
    acknowledged: boolean;
    scores: Record<string, number>;
  }>;
}

/** Distinguish senders within one system without retaining raw source
 * identifiers in the sample or exposing them in the model request. */
export function windowOrigins() {
  const seen = new Map<string, number>();
  return (e: Pick<LogEvent, 'host'|'source_ip'|'log_source_id'|'connector_id'|'service'>) => {
    if (!e.host && !e.source_ip && !e.log_source_id && !e.connector_id && !e.service) return;
    const key = JSON.stringify([e.host, e.source_ip, e.log_source_id, e.connector_id, e.service]);
    if (!seen.has(key)) seen.set(key, seen.size + 1);
    return seen.get(key);
  };
}

/** Filters for paginated event search. */
export interface EventSearchFilters {
  received_through?: string;     // PG ingestion cutoff for page turns on the live stream
  include_total?: boolean;       // default true; false allows a page with one lookahead row
  q?: string;                    // full-text search query
  q_mode?: 'fulltext' | 'contains';
  system_id?: string;
  severity?: string;             // comma-separated severity levels
  host?: string;
  source_ip?: string;
  program?: string;
  service?: string;
  trace_id?: string;
  from?: string;                 // ISO timestamp
  to?: string;                   // ISO timestamp
  sort_by?: string;
  sort_dir?: 'asc' | 'desc';
  page?: number;
  limit?: number;
}

/** Paginated search result. */
export interface EventSearchResult {
  received_through?: string;
  events: LogEvent[];
  total: number | null;           // null only if the caller opted out of an exact count
  applied_from?: string;          // implicit lower bound of an otherwise undated contains search
  page: number;
  limit: number;
  has_more: boolean;
}

/** Facets for filter dropdowns. */
export interface EventFacets {
  severities: string[];
  hosts: string[];
  source_ips: string[];
  programs: string[];
}

/** Result of trace correlation query. */
export interface TraceResult {
  events: LogEvent[];
  total: number;
}

/** Filters for acknowledge / unacknowledge. */
export interface AckFilters {
  system_id?: string;
  from?: string | null;
  to: string;
}

/** Filters for bulk delete. */
export interface BulkDeleteFilters {
  from?: string;
  to?: string;
  system_id?: string;
}

/** Result of a bulk delete operation. */
export interface BulkDeleteResult {
  deleted_events: number;
  deleted_scores: number;
  deleted_windows?: number;
}

// ── The Interface ────────────────────────────────────────────────

/**
 * Storage-agnostic event access interface.
 *
 * Implementations:
 *   - PgEventSource  – reads/writes events in PostgreSQL (current default)
 *   - EsEventSource  – reads events from Elasticsearch (Phase 2)
 */
export interface EventSource {
  // ── Search & retrieval ─────────────────────────────────────

  /** Paginated event search with filters and full-text. */
  searchEvents(filters: EventSearchFilters): Promise<EventSearchResult>;

  /** Facets (distinct values) for filter dropdowns. */
  getFacets(systemId: string | undefined, days: number): Promise<EventFacets>;

  /** Trace correlation: find events sharing a trace/span/message value. */
  traceEvents(
    value: string,
    field: 'trace_id' | 'message' | 'all',
    fromTs: string,
    toTs: string,
    limit: number,
  ): Promise<TraceResult>;

  /** Get events for a system (drill-down). Supports multi-value filters. */
  getSystemEvents(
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
  ): Promise<LogEvent[]>;

  /** Count events for a system in a time range (dashboard card). */
  countSystemEvents(
    systemId: string,
    since: string,
  ): Promise<number>;

  // ── AI pipeline ────────────────────────────────────────────

  /**
   * Fetch unscored, unacknowledged events for the scoring pipeline.
   * Returns events that have no corresponding row in event_scores.
   */
  getUnscoredEvents(
    systemId: string | undefined,
    limit: number,
    liveFrom?: string,
    deferredTemplates?: readonly string[],
  ): Promise<LogEvent[]>;

  /**
   * Fetch events in a time range for meta-analysis.
   * Supports optional ack filtering.
   */
  getEventsInTimeRange(
    systemId: string,
    fromTs: string,
    toTs: string,
    opts?: { limit?: number; excludeAcknowledged?: boolean },
  ): Promise<LogEvent[]>;

  /** Optional fast check for an unacknowledged, eligible event awaiting a score. */
  hasPendingWindowEvents?(
    systemId: string, fromTs: string, toTs: string, filterNormal: boolean,
  ): Promise<boolean>;

  /** Storage-side aggregation, when available. */
  getWindowEvidence?(
    systemId: string,
    fromTs: string,
    toTs: string,
    opts: { limit: number; excludeAcknowledged: boolean; filterNormal: boolean },
  ): Promise<WindowEvidence>;

  /** Count events in a time range (for windowing decisions). */
  countEventsInTimeRange(
    systemId: string,
    fromTs: string,
    toTs: string,
  ): Promise<number>;

  // ── Acknowledgment ─────────────────────────────────────────

  /** Acknowledge events in bulk. Returns count of newly acknowledged events. */
  acknowledgeEvents(filters: AckFilters): Promise<number>;

  /** Un-acknowledge events in bulk. Returns count of un-acknowledged events. */
  unacknowledgeEvents(filters: AckFilters): Promise<number>;

  // ── Maintenance & admin ────────────────────────────────────

  /** Delete events older than a cutoff date for a system. Returns count deleted. */
  deleteOldEvents(systemId: string, cutoffIso: string): Promise<BulkDeleteResult>;

  /**
   * Bulk delete events matching filters.
   * Returns counts of deleted events and scores.
   */
  bulkDeleteEvents(filters: BulkDeleteFilters): Promise<BulkDeleteResult>;

  /** Total event count for a system (for stats display). */
  totalEventCount(): Promise<number>;

}
