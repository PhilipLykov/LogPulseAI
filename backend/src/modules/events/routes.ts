import type { FastifyInstance } from 'fastify';
import { getDb } from '../../db/index.js';
import { requireAuth } from '../../middleware/auth.js';
import { PERMISSIONS } from '../../middleware/permissions.js';
import { localTimestamp } from '../../config/index.js';
import { invalidateAiConfigCache } from '../llm/aiConfig.js';
import { writeAuditLog, getActorName } from '../../middleware/audit.js';
import { getDefaultEventSource, getEventSource } from '../../services/eventSourceFactory.js';
import { queueEffectiveScoreRecalc } from './recalcQueue.js';
import { changeStoredAck, type AckScope, type AckCount } from '../../services/PgEventSource.js';
import { EsEventSource } from '../../services/EsEventSource.js';
import type { Knex } from 'knex';
import type { LogEvent } from '../../services/EventSource.js';

export const EVENT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const EXTERNAL_EVENT_ID = /^[0-9a-zA-Z_-]{1,128}$/;

// An external ID is local to the selected system, and can recur in other
// indices. Reject ambiguous hits before attaching any ACK to the response.
export async function verifyEventSelection(
  db: Knex, system: { id: string; event_source?: string }, ids: string[], events: LogEvent[],
): Promise<boolean> {
  const expected = new Set(ids);
  if (events.some(e => e.system_id !== system.id || !expected.delete(e.id))) return false;
  if (!events.length || system.event_source !== 'elasticsearch') return true;
  const rows = await db('es_event_metadata').where({ system_id: system.id })
    .whereIn('es_event_id', events.map(e => e.id))
    .select('es_event_id', 'event_timestamp', 'acknowledged_at');
  const metadata = new Map(rows.map(r => [r.es_event_id, r]));
  for (const event of events) {
    const meta = metadata.get(event.id);
    if (meta?.event_timestamp != null && new Date(meta.event_timestamp).getTime() !== Date.parse(event.timestamp)) {
      return false;
    }
    event.acknowledged_at = meta?.acknowledged_at ?? null;
  }
  return true;
}

function ackScope(body: unknown, group: boolean): AckScope | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  // A misspelled or empty selector must never silently expand to every system.
  const fields = group ? ['system_id', 'group_key'] : ['system_id', 'from', 'to', 'period_hours'];
  if (Object.keys(body).some(key => !fields.includes(key))) return;
  const { system_id, from, to, group_key, period_hours } = body as Record<string, unknown>;
  if (system_id !== undefined && (typeof system_id !== 'string' || !system_id.trim())) return;
  if (group && (!system_id || typeof group_key !== 'string' || !group_key.trim())) return;
  if (period_hours !== undefined) {
    // A relative selection belongs to one system. Resolve both ends once
    // against the server clock. Record the actual bounds in the audit log.
    if (group || !system_id || from !== undefined || to !== undefined ||
        typeof period_hours !== 'number' || ![1,24,168].includes(period_hours)) return;
    const now = Date.now();
    return {system_id, from:new Date(now-period_hours*3600000).toISOString(), to:new Date(now).toISOString()};
  }
  for (const d of [from, to]) {
    if (d !== undefined && (typeof d !== 'string' || !Number.isFinite(Date.parse(d)))) return;
  }
  const start = typeof from === 'string' ? new Date(from).toISOString() : null;
  const end = typeof to === 'string' ? new Date(to).toISOString() : new Date().toISOString();
  if (start && start > end) return;
  return { system_id, groupKey: group ? String(group_key) : undefined, from: start, to: end };
}

async function changeEventAck(trx: Knex.Transaction, scope: AckScope, undo: boolean): Promise<AckCount | undefined> {
  const system = scope.system_id
    ? await trx('monitored_systems').whereRaw('id::text = ?', [scope.system_id]).first() : null;
  if (scope.system_id && !system) return;
  const es = system?.event_source === 'elasticsearch';
  if (es && !scope.groupKey) {
    if (!system.es_config || !system.es_connection_id) throw new Error('Missing Elasticsearch configuration');
    const source = new EsEventSource(system.id, system.es_connection_id, system.es_config, trx);
    return source.changeRangeAck(scope, undo);
  }
  return changeStoredAck(trx, scope, undo, es);
}

/**
 * Event search, facet, and trace endpoints.
 *
 * When a system_id filter is present, the request is dispatched to the
 * correct EventSource (PG or ES) for that system.  Cross-system queries
 * (no system_id) use the default PgEventSource.
 */
export async function registerEventRoutes(app: FastifyInstance): Promise<void> {
  const db = getDb();
  const defaultEventSource = getDefaultEventSource(db);

  /** Resolve the EventSource for a given system_id, or fall back to default. */
  async function resolveEventSource(systemId?: string) {
    if (!systemId) return defaultEventSource;
    const system = await db('monitored_systems').where({ id: systemId }).first();
    if (!system) return defaultEventSource;
    return getEventSource(system, db);
  }

  // ── Search events (global, cross-system) ──────────────────
  app.get<{
    Querystring: {
      q?: string;
      q_mode?: string;
      include_total?: string;
      received_through?: string;
      system_id?: string;
      severity?: string;
      host?: string;
      source_ip?: string;
      program?: string;
      service?: string;
      trace_id?: string;
      from?: string;
      to?: string;
      sort_by?: string;
      sort_dir?: string;
      page?: string;
      limit?: string;
    };
  }>(
    '/api/v1/events/search',
    { preHandler: requireAuth(PERMISSIONS.EVENTS_VIEW) },
    async (request, reply) => {
      try {
        const { from, to, include_total, received_through } = request.query;
        if (include_total !== undefined && include_total !== 'true' && include_total !== 'false') {
          return reply.code(400).send({ error: 'Expected a boolean include_total flag.' });
        }
        if ([from, to, received_through].some(v => v !== undefined && (typeof v !== 'string' || !Number.isFinite(Date.parse(v))))
          || (from && to && Date.parse(from) > Date.parse(to))) {
          return reply.code(400).send({ error: 'Invalid event search interval.' });
        }
        const eventSource = await resolveEventSource(request.query.system_id);
        const result = await eventSource.searchEvents({
          include_total: include_total !== 'false',
          received_through,
          q: request.query.q,
          q_mode: request.query.q_mode as 'fulltext' | 'contains' | undefined,
          system_id: request.query.system_id,
          severity: request.query.severity,
          host: request.query.host,
          source_ip: request.query.source_ip,
          program: request.query.program,
          service: request.query.service,
          trace_id: request.query.trace_id,
          from: request.query.from,
          to: request.query.to,
          sort_by: request.query.sort_by,
          sort_dir: request.query.sort_dir as 'asc' | 'desc' | undefined,
          page: Number(request.query.page ?? 1),
          limit: Number(request.query.limit ?? 100),
        });
        return reply.send(result);
      } catch (err: any) {
        app.log.error(`[${localTimestamp()}] Event search error: ${err.message}`);
        return reply.code(400).send({ error: 'Search failed. Check your query syntax.' });
      }
    },
  );

  // ── Facets: distinct values for filter dropdowns ───────────
  app.get<{
    Querystring: { system_id?: string; days?: string };
  }>(
    '/api/v1/events/facets',
    { preHandler: requireAuth(PERMISSIONS.EVENTS_VIEW) },
    async (request, reply) => {
      const { system_id } = request.query;
      const rawDays = Number(request.query.days ?? 7);
      const days = Number.isFinite(rawDays) && rawDays > 0 ? Math.min(rawDays, 90) : 7;

      const eventSource = await resolveEventSource(system_id);
      const facets = await eventSource.getFacets(system_id, days);

      // Systems list is always from PG (not event-source dependent)
      const systems = await db('monitored_systems').select('id', 'name').orderBy('name');

      return reply.send({
        ...facets,
        systems: systems.map((r: any) => ({ id: r.id, name: r.name })),
      });
    },
  );

  // ── Trace: find correlated events across systems ──────────
  app.get<{
    Querystring: {
      value: string;
      field?: string;
      anchor_time?: string;
      window_hours?: string;
      limit?: string;
    };
  }>(
    '/api/v1/events/trace',
    { preHandler: requireAuth(PERMISSIONS.EVENTS_VIEW) },
    async (request, reply) => {
      const { value, field, anchor_time } = request.query;

      if (!value || value.trim().length === 0) {
        return reply.code(400).send({ error: '"value" query parameter is required.' });
      }

      const trimmedValue = value.trim();
      const rawWindowHours = Number(request.query.window_hours ?? 24);
      const windowHours = Number.isFinite(rawWindowHours) && rawWindowHours > 0
        ? Math.min(rawWindowHours, 168)
        : 24;
      const rawLimit = Number(request.query.limit ?? 500);
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, rawLimit), 1000) : 500;

      const anchorDate = anchor_time && !isNaN(Date.parse(anchor_time))
        ? new Date(anchor_time)
        : new Date();
      const windowMs = windowHours * 60 * 60 * 1000;
      const fromTs = new Date(anchorDate.getTime() - windowMs).toISOString();
      const toTs = new Date(anchorDate.getTime() + windowMs).toISOString();

      const searchField = (field || 'all') as 'trace_id' | 'message' | 'all';

      try {
        // Trace searches across the default PG source (cross-system)
        const traceResult = await defaultEventSource.traceEvents(trimmedValue, searchField, fromTs, toTs, limit);

        // Group by system for the frontend timeline
        const bySystem: Record<string, { system_id: string; system_name: string; events: any[] }> = {};
        for (const evt of traceResult.events) {
          if (!bySystem[evt.system_id]) {
            bySystem[evt.system_id] = {
              system_id: evt.system_id,
              system_name: evt.system_name ?? '',
              events: [],
            };
          }
          bySystem[evt.system_id].events.push(evt);
        }

        return reply.send({
          value: trimmedValue,
          field: searchField,
          window: { from: fromTs, to: toTs },
          total: traceResult.total,
          systems: Object.values(bySystem),
          events: traceResult.events,
        });
      } catch (err: any) {
        app.log.error(`[${localTimestamp()}] Event trace error: ${err.message}`);
        return reply.code(500).send({ error: 'Trace query failed.' });
      }
    },
  );

  // Event ACK and finding ACK are independent. Only the explicit group
  // endpoints accept group_key. Bulk dates keep the existing inclusive bounds.
  for (const group of [false, true]) for (const undo of [false, true]) {
    const action = undo ? 'unacknowledge' : 'acknowledge';
    const endpoint = action + (group ? '-group' : '');
    app.post(
      '/api/v1/events/' + endpoint,
      { preHandler: requireAuth(PERMISSIONS.EVENTS_ACKNOWLEDGE) },
      async (request, reply) => {
        const scope = ackScope(request.body, group);
        if (!scope) return reply.code(400).send({ error: group
          ? 'Provide only a non-empty system_id and group_key.'
          : 'Use chronological from/to dates or a system_id with period_hours of 1, 24 or 168.' });
        try {
          let ackAt: string | null = null;
          const changed = await db.transaction(async trx => {
            const result = await changeEventAck(trx, scope, undo);
            if (!result?.count) return result;
            const selector = group ? { group_key: scope.groupKey } : { from: scope.from, to: scope.to };
            await writeAuditLog(trx, {
              actor_name: getActorName(request),
              action: 'event_' + action + (group ? '_group' : ''),
              resource_type: 'events',
              details: { system_id: scope.system_id ?? null, ...selector, ...result },
              ip: request.ip,
              user_id: request.currentUser?.id,
              session_id: request.currentSession?.id,
            });
            // writeAuditLog logs SQL errors internally. Surface an aborted
            // transaction here, before PG can silently roll back on COMMIT.
            // ACK writes transaction now(), Undo clears it. Preserve SQL
            // precision to exclude an earlier ACK from this range's retries.
            const stamp = await trx.raw('SELECT now()::text AS stamp');
            if (!undo) ackAt = stamp.rows[0].stamp;
            return result;
          });
          if (!changed) return reply.code(404).send({ error: 'System not found.' });
          const key = undo ? 'unacknowledged' : 'acknowledged';
          if (!changed.count) return reply.send({ [key]: 0, message: 'No matching events to ' + action + '.' });

          // The mutation is committed. A recalculation failure is independent
          // and must never be reported as a failed ACK or cause a second undo.
          const outcome = await queueEffectiveScoreRecalc(db, scope.system_id ?? null, { ...scope, ackAt });
          const status = !outcome.ok ? 'failed' : changed.pending_scoring || outcome.pending_windows ? 'pending_scoring' : 'completed';
          const message = `${changed.count} event${changed.count === 1 ? '' : 's'}${group ? ' in group' : ''} ${key}.`;
          return reply.send({
            [key]: changed.count,
            message: message + (!outcome.ok ? ' Score recalculation failed.' : '')
              + (outcome.ok && outcome.pending_windows ? ' Published windows will refresh after pending events are scored.' : '')
              + (changed.pending_scoring ? ` ${changed.pending_scoring} require scoring, ${changed.outside_scoring_horizon} outside the automatic scoring horizon.` : ''),
            recalc_status: status,
            ...(undo ? { pending_scoring: changed.pending_scoring, outside_scoring_horizon: changed.outside_scoring_horizon } : {}),
          });
        } catch (err: any) {
          app.log.error(`[${localTimestamp()}] Event ${endpoint} error: ${err.message}`);
          return reply.code(500).send({ error: 'Event ' + action + ' failed.' });
        }
      },
    );
  }

  // ── Acknowledge config (mode + prompt) ─────────────────────

  /** Default ack prompt for context_only mode. */
  const DEFAULT_ACK_PROMPT =
    'Previously acknowledged by user — use only for pattern recognition context. ' +
    'Do not score, do not raise new findings for these events.';

  app.get(
    '/api/v1/events/ack-config',
    { preHandler: requireAuth(PERMISSIONS.AI_CONFIG_VIEW) },
    async (_req, reply) => {
      const rows = await db('app_config')
        .whereIn('key', ['event_ack_mode', 'event_ack_prompt'])
        .select('key', 'value');

      const vals: Record<string, string> = {};
      for (const row of rows) {
        let v = row.value;
        if (typeof v === 'string') {
          try { v = JSON.parse(v); } catch { /* use as-is */ }
        }
        if (typeof v === 'string') vals[row.key] = v;
      }

      return reply.send({
        mode: vals['event_ack_mode'] || 'context_only',
        prompt: vals['event_ack_prompt'] || DEFAULT_ACK_PROMPT,
        default_prompt: DEFAULT_ACK_PROMPT,
      });
    },
  );

  app.put(
    '/api/v1/events/ack-config',
    { preHandler: requireAuth(PERMISSIONS.AI_CONFIG_MANAGE) },
    async (request, reply) => {
      const body = request.body as any ?? {};
      const { mode, prompt } = body;

      if (mode !== undefined) {
        if (!['skip', 'context_only'].includes(mode)) {
          return reply.code(400).send({ error: 'mode must be "skip" or "context_only".' });
        }
        await db.raw(`
          INSERT INTO app_config (key, value) VALUES (?, ?::jsonb)
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
        `, ['event_ack_mode', JSON.stringify(mode)]);
      }

      if (prompt !== undefined) {
        if (typeof prompt !== 'string') {
          return reply.code(400).send({ error: 'prompt must be a string.' });
        }
        if (prompt.length > 2000) {
          return reply.code(400).send({ error: 'prompt must be 2000 characters or fewer.' });
        }
        if (!prompt.trim()) {
          // Reset to default
          await db('app_config').where({ key: 'event_ack_prompt' }).del();
        } else {
          await db.raw(`
            INSERT INTO app_config (key, value) VALUES (?, ?::jsonb)
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
          `, ['event_ack_prompt', JSON.stringify(prompt)]);
        }
      }

      invalidateAiConfigCache();

      await writeAuditLog(db, {
        actor_name: getActorName(request),
        action: 'config_update',
        resource_type: 'ack_config',
        details: { mode, prompt },
        ip: request.ip,
        user_id: request.currentUser?.id,
        session_id: request.currentSession?.id,
      });

      // Return current state
      const rows = await db('app_config')
        .whereIn('key', ['event_ack_mode', 'event_ack_prompt'])
        .select('key', 'value');
      const vals: Record<string, string> = {};
      for (const row of rows) {
        let v = row.value;
        if (typeof v === 'string') {
          try { v = JSON.parse(v); } catch { /* use as-is */ }
        }
        if (typeof v === 'string') vals[row.key] = v;
      }

      return reply.send({
        mode: vals['event_ack_mode'] || 'context_only',
        prompt: vals['event_ack_prompt'] || DEFAULT_ACK_PROMPT,
        default_prompt: DEFAULT_ACK_PROMPT,
      });
    },
  );

  // ── Fetch events by IDs (for "Show Events" on findings) ────
  /**
   * POST /api/v1/events/by-ids
   *
   * Returns events matching the provided IDs (max 50).
   * Body: { ids: string[], system_id?: string } (legacy clients omit system_id).
   */
  app.post(
    '/api/v1/events/by-ids',
    { preHandler: requireAuth(PERMISSIONS.EVENTS_VIEW) },
    async (request, reply) => {
      const body = request.body as any ?? {};
      const { ids } = body;

      if (!Array.isArray(ids) || ids.length === 0) {
        return reply.code(400).send({ error: '"ids" must be a non-empty array.' });
      }
      if (ids.length > 50) {
        return reply.code(400).send({ error: 'Maximum 50 event IDs per request.' });
      }

      const systemId = body.system_id;
      if (Object.keys(body).some(k => k !== 'ids' && k !== 'system_id')
        || (systemId !== undefined && (typeof systemId !== 'string' || !systemId.trim()))
        || ids.some((id: unknown) => typeof id !== 'string' || !EXTERNAL_EVENT_ID.test(id))) {
        return reply.code(400).send({ error: 'Invalid event IDs or system selector.' });
      }
      const validIds = [...new Set<string>(ids)];

      try {
        const system = systemId === undefined ? null
          : await db('monitored_systems').whereRaw('id::text = ?', [systemId]).first();
        if (systemId !== undefined && !system) return reply.code(404).send({ error: 'System not found.' });

        // A UUID can also be an Elasticsearch _id. Select the store by owner.
        const pgIds = validIds.filter(id => EVENT_UUID.test(id));
        const pgEvents = pgIds.length && system?.event_source !== 'elasticsearch'
          ? await db('events as e').join('monitored_systems as s', 's.id', 'e.system_id')
              .whereRaw("s.event_source IS DISTINCT FROM 'elasticsearch'")
              .whereIn('e.id', pgIds)
              .modify(q => { if (system) q.where('e.system_id', system.id); })
              .select('e.id', 'e.timestamp', 'e.host', 'e.source_ip', 'e.severity', 'e.program',
                'e.message', 'e.system_id', 'e.acknowledged_at')
          : [];
        const seen = new Set<string>();
        for (const row of pgEvents) {
          const key = row.system_id + '/' + row.id;
          if (seen.has(key)) return reply.code(409).send({ error: 'Ambiguous event ID.' });
          seen.add(key);
        }

        // For old clients discover only systems with matching metadata.
        const owners = system
          ? (system.event_source === 'elasticsearch' ? [{ ...system, ids: validIds }] : [])
          : await db('monitored_systems as s').join(
              db('es_event_metadata').whereIn('es_event_id', validIds)
                .select('system_id', db.raw('array_agg(es_event_id) AS ids')).groupBy('system_id').as('m'),
              'm.system_id', 's.id',
            ).where('s.event_source', 'elasticsearch').select('s.*', 'm.ids');
        const esEvents = [];
        for (const owner of owners) {
          if (!owner.es_connection_id || !owner.es_config?.index_pattern) {
            return reply.code(503).send({ error: 'Event source is not configured.' });
          }
          const rows = await getEventSource(owner, db).getSystemEvents(owner.id, {
            limit: owner.ids.length + 1, event_ids: owner.ids,
          });
          if (!await verifyEventSelection(db, owner, owner.ids, rows)) {
            return reply.code(409).send({ error: 'Ambiguous or mismatched event reference.' });
          }
          for (const row of rows) {
            esEvents.push({
              id: row.id, timestamp: row.timestamp, system_id: owner.id,
              host: row.host ?? null, source_ip: row.source_ip ?? null, severity: row.severity ?? null,
              program: row.program ?? null, message: row.message, acknowledged_at: row.acknowledged_at,
            });
          }
        }

        const events = [...pgEvents, ...esEvents].sort(
          (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
        );

        return reply.send({ events });
      } catch (err: any) {
        app.log.error(`[${localTimestamp()}] Fetch events by IDs error: ${err.message}`);
        return reply.code(500).send({ error: 'Failed to fetch events.' });
      }
    },
  );
}
