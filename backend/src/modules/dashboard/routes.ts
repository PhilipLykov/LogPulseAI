import { lifecycle } from '../pipeline/findingLifecycle.js';
import type { FastifyInstance } from 'fastify';
import type { Knex } from 'knex';
import { getDb } from '../../db/index.js';
import { requireAuth } from '../../middleware/auth.js';
import { PERMISSIONS } from '../../middleware/permissions.js';
import { localTimestamp } from '../../config/index.js';
import { logger } from '../../config/logger.js';
import { writeAuditLog, getActorName } from '../../middleware/audit.js';
import { getEventSource } from '../../services/eventSourceFactory.js';
import { EVENT_UUID, EXTERNAL_EVENT_ID, verifyEventSelection } from '../events/routes.js';
import { OpenAiAdapter } from '../llm/adapter.js';
import { resolveAiConfig } from '../llm/aiConfig.js';
import { systemScores } from '../scores/systemScores.js';
import { queueEffectiveScoreRecalc } from '../events/recalcQueue.js';
import { reserveReport, completeReport, reportOwner, reportStatus, validRequestId } from './manualReport.js';

/**
 * Dashboard-oriented API routes: system overview, drill-down, SSE stream.
 */
export async function registerDashboardRoutes(app: FastifyInstance): Promise<void> {
  const db = getDb();


  /** Load the dashboard config from app_config. */
  async function loadDashboardConfig(reservation?: Knex.Transaction): Promise<{
    score_display_window_days: number;
    reeval_window_days: number;
    reeval_max_events: number;
  }> {
    const DEFAULTS = { score_display_window_days: 7, reeval_window_days: 7, reeval_max_events: 500 };
    try {
      const query = (reservation ?? db)('app_config').where({ key: 'dashboard_config' });
      if (reservation) query.forShare();
      const row = await query.first('value');
      if (!row) return DEFAULTS;
      const raw = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
      if (raw && typeof raw === 'object') {
        const days = Number((raw as any).score_display_window_days);
        const reevalDays = Number((raw as any).reeval_window_days);
        const reevalMax = Number((raw as any).reeval_max_events);
        return {
          score_display_window_days:
            Number.isFinite(days) && days >= 1 && days <= 90 ? days : DEFAULTS.score_display_window_days,
          reeval_window_days:
            Number.isFinite(reevalDays) && reevalDays >= 1 && reevalDays <= 90 ? reevalDays : DEFAULTS.reeval_window_days,
          reeval_max_events:
            Number.isFinite(reevalMax) && reevalMax >= 50 && reevalMax <= 10000 ? reevalMax : DEFAULTS.reeval_max_events,
        };
      }
      return DEFAULTS;
    } catch (e) {
      if (reservation) throw e;
      return DEFAULTS;
    }
  }

  // ── Dashboard overview: systems with latest effective scores ─
  app.get(
    '/api/v1/dashboard/systems',
    { preHandler: requireAuth(PERMISSIONS.DASHBOARD_VIEW) },
    async (_request, reply) => {
      const systems = await db('monitored_systems').orderBy('name').select('*');
      const dashCfg = await loadDashboardConfig();
      const end = Date.now();
      const untilWindow = new Date(end).toISOString();
      const sinceWindow = new Date(end - dashCfg.score_display_window_days * 24 * 60 * 60 * 1000).toISOString();

      // ── Bulk queries (reduce N+1 per-system loops) ──────────

      // The card and /scores/systems use the same snapshot for coverage,
      // event maxima, scheduled assessments and historical peaks.
      const current = await systemScores(db, sinceWindow, untilWindow);
      const windowMap = new Map(current.map(s => [s.system_id, s]));

      // 3. Source counts per system (single query)
      const sourceCounts = await db('log_sources')
        .groupBy('system_id')
        .select('system_id', db.raw('COUNT(id)::int as cnt'));
      const sourceCountMap = new Map<string, number>();
      for (const r of sourceCounts) sourceCountMap.set(r.system_id, r.cnt);

      // 4. Event counts (within score display window) per system
      const eventCountMap = new Map<string, number>();
      const localIds = systems.filter(s => s.event_source !== 'elasticsearch').map(s => s.id);
      if (localIds.length) {
        // Use the existing (system_id,timestamp) index. Include acknowledged
        // events and late arrivals, but not events at or beyond this snapshot.
        const counts = await db('events').whereIn('system_id', localIds)
          .where('timestamp', '>=', sinceWindow).where('timestamp', '<', untilWindow)
          .groupBy('system_id').select('system_id', db.raw('COUNT(*) AS cnt'));
        for (const r of counts) eventCountMap.set(r.system_id, Number(r.cnt));
      }

      // For ES-backed systems, query individually (rare, can't aggregate cross-backend)
      for (const system of systems) {
        if (system.event_source === 'elasticsearch') {
          const sysEventSource = getEventSource(system, db);
          const cnt = await sysEventSource.countEventsInTimeRange(system.id, sinceWindow, untilWindow);
          eventCountMap.set(system.id, cnt);
        }
      }

      // Count the operator backlog separately from findings first opened by
      // this exact scheduled report. Publication time is not observation time.
      // A late historical report, ACK or a different system can never qualify.
      const latestReports = db('meta_results as m').join('windows as w','w.id','m.window_id')
        .whereIn('w.id', current.map(s => s.window_id))
        .select('m.id','w.system_id');
      const findingCountRows = await db('findings as f')
        .leftJoin(latestReports.as('recent'), function () {
          this.on('recent.id','=','f.meta_result_id').andOn('recent.system_id','=','f.system_id');
        })
        .whereIn('f.status',['open','resolved'])
        .select('f.system_id','f.severity','f.status','recent.id as opened',
          db.raw(`to_jsonb(f)->'observation' AS observation,
            to_jsonb(f)->>'resolved_at' AS resolved_at,to_jsonb(f)->>'resolved_by_meta_id' AS resolved_by_meta_id,
            to_jsonb(f)->'resolution_evidence' AS resolution_evidence`));
      const findingMap = new Map<string, Record<string, number>>();
      const counts=()=>({active:0,unconfirmed:0,archived:0,recovered:0,active_high:0});
      const stateMap=new Map<string,ReturnType<typeof counts>>();
      const now=Date.now();
      for (const row of findingCountRows) {
        const state=stateMap.get(row.system_id)??counts();
        const view=lifecycle(row,now);
        stateMap.set(row.system_id,state);
        if (row.status==='resolved') {
          if (view.state==='recovered') state.recovered++;
          continue;
        }
        state[view.state]++;
        const entry = findingMap.get(row.system_id) ??
          { total: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0, opened_in_window: 0 };
        const sev = String(row.severity).toLowerCase();
        if (view.state==='active' && (sev==='critical'||sev==='high')) state.active_high++;
        if (['critical','high','medium','low','info'].includes(sev)) entry[sev]++;
        entry.total++;
        if (row.opened) entry.opened_in_window++;
        findingMap.set(row.system_id,entry);
      }

      // ── Assemble response ───────────────────────────────────
      const result = systems.map((system: any) => {
        const latestWindow = windowMap.get(system.id);
        return {
          id: system.id,
          name: system.name,
          description: system.description,
          event_source: system.event_source,
          // The operator can read scores and run a report without access to
          // the administrative AI configuration. Expose just the two periods.
          score_display_window_days: dashCfg.score_display_window_days,
          reeval_window_days: dashCfg.reeval_window_days,
          source_count: sourceCountMap.get(system.id) ?? 0,
          event_count: eventCountMap.get(system.id) ?? 0,
          latest_window: latestWindow
            ? { id: latestWindow.window_id, from: latestWindow.window_from, to: latestWindow.window_to }
            : null,
          scores: latestWindow?.scores ?? {},
          peak_scores: latestWindow?.peak_scores ?? {},
          ...(latestWindow?.event_only ? {event_only:true} : {}),
          score_status: latestWindow?.score_status ?? 'no_data',
          finding_states: stateMap.get(system.id)??counts(),
          active_findings: findingMap.has(system.id) ? findingMap.get(system.id) : undefined,
          updated_at: system.updated_at,
        };
      });

      return reply.send(result);
    },
  );

  // ── Drill-down: events for a system ────────────────────────
  app.get<{
    Params: { id: string };
    Querystring: {
      from?: string; to?: string; limit?: string;
      severity?: string; host?: string; program?: string;
      service?: string; facility?: string;
      event_ids?: string;
    };
  }>(
    '/api/v1/systems/:id/events',
    { preHandler: requireAuth(PERMISSIONS.EVENTS_VIEW) },
    async (request, reply) => {
      const { id } = request.params;
      const { from, to } = request.query;
      const rawLimit = Number(request.query.limit ?? 100);
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, rawLimit), 500) : 100;

      // Parse comma-separated multi-value filter params into arrays
      const parseFilter = (val?: string): string[] | undefined => {
        if (!val) return undefined;
        const items = val.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
        return items.length > 0 ? items : undefined;
      };

      const system = await db('monitored_systems').whereRaw('id::text = ?', [id]).first();
      if (!system) return reply.code(404).send({ error: 'System not found.' });

      // Never turn an invalid proof reference into an unfiltered recent-events request.
      const external = system.event_source === 'elasticsearch';
      const filter = request.query.event_ids;
      let event_ids: string[] | undefined;
      if (filter !== undefined) {
        const ids = typeof filter === 'string' ? filter.split(',').map(s => s.trim()) : [];
        const valid = external ? EXTERNAL_EVENT_ID : EVENT_UUID;
        if (!ids.length || ids.length > 500 || ids.some(value => !valid.test(value))) {
          return reply.code(400).send({ error: 'Invalid event_ids filter.' });
        }
        event_ids = [...new Set(external ? ids : ids.map(value => value.toLowerCase()))];
      }
      if (external && (!system.es_connection_id || !system.es_config?.index_pattern)) {
        return reply.code(503).send({ error: 'Event source is not configured.' });
      }
      const events = await getEventSource(system, db).getSystemEvents(id, {
        from, to, limit: event_ids ? Math.min(500, event_ids.length + 1) : limit,
        severity: parseFilter(request.query.severity),
        host: parseFilter(request.query.host),
        program: parseFilter(request.query.program),
        service: parseFilter(request.query.service),
        facility: parseFilter(request.query.facility),
        event_ids,
      });
      if (event_ids && !await verifyEventSelection(db, system, event_ids, events)) {
        return reply.code(409).send({ error: 'Ambiguous or mismatched event reference.' });
      }
      return reply.send(events.slice(0, limit));
    },
  );

  // ── Drill-down: meta for a system (specific window) ────────
  app.get<{ Params: { id: string }; Querystring: { window_id?: string } }>(
    '/api/v1/systems/:id/meta',
    { preHandler: requireAuth(PERMISSIONS.DASHBOARD_VIEW) },
    async (request, reply) => {
      const { id } = request.params;

      let windowId = request.query.window_id;

      if (!windowId) {
        // Same scheduled interval as the dashboard card.
        const latestWindow = await db('windows')
          .where({ system_id: id })
          .whereNot('trigger', 'manual')
          .where('to_ts', '<=', db.fn.now())
          .orderBy('to_ts', 'desc')
          .orderBy('id', 'desc')
          .first();
        windowId = latestWindow?.id;
      }

      if (!windowId) {
        return reply.code(404).send({ error: 'No windows found for this system' });
      }

      const meta = await db('meta_results')
        .join('windows', 'windows.id', 'meta_results.window_id')
        .where({ 'windows.system_id': id, 'windows.id': windowId })
        .first('meta_results.*', 'windows.trigger as window_trigger');
      if (meta?.window_trigger === 'manual') {
        const status = await reportStatus(db, reportOwner(request), id, meta.window_id);
        if (status?.status !== 'done') return reply.code(404).send({ error: 'No meta result for this window' });
      }
      if (meta) delete meta.window_trigger;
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

  // Load on explicit request only. The server chooses the IDs and both
  // interval boundaries. An empty or invalid reference never widens a query.
  app.get<{ Params:{id:string}; Querystring:{window_id?:string} }>(
    '/api/v1/systems/:id/meta/evidence',
    { preHandler:requireAuth(PERMISSIONS.EVENTS_VIEW) },
    async (request,reply) => {
      if (!request.grantedPermissions?.has(PERMISSIONS.DASHBOARD_VIEW)) {
        return reply.code(403).send({error:'Insufficient permissions'});
      }
      const {id}=request.params;
      const windowId=request.query.window_id;
      const uuid=EVENT_UUID;
      if (!uuid.test(id) || typeof windowId!=='string' || !uuid.test(windowId)) {
        return reply.code(400).send({error:'Invalid system or window'});
      }
      const report=await db('windows as w')
        .join('meta_results as m','m.window_id','w.id')
        .join('monitored_systems as s','s.id','w.system_id')
        .where({'w.id':windowId,'w.system_id':id,'s.event_source':'postgresql'})
        .first('w.trigger','m.key_event_ids',db.raw('w.from_ts::text as lo, w.to_ts::text as hi'));
      if (!report || (report.trigger==='manual' &&
          (await reportStatus(db,reportOwner(request),id,windowId))?.status!=='done')) {
        return reply.code(404).send({error:'Report unavailable'});
      }
      reply.header('Cache-Control','private, no-store');
      const refs:unknown=report.key_event_ids;
      if (refs!=null && (!Array.isArray(refs) || refs.length>26 ||
          refs.some(v=>typeof v!=='string'||!uuid.test(v)))) {
        return reply.code(409).send({error:'Invalid report references'});
      }
      const ids=Array.isArray(refs) ? [...new Set<string>(refs.map(v=>v.toLowerCase()))] : [];
      const rows=ids.length ? await db('events')
        .where({system_id:id}).whereIn('id',ids)
        .where('timestamp','>=',report.lo).where('timestamp','<',report.hi)
        .orderBy(['timestamp','id']).limit(27)
        .select('id','system_id','host','program','severity',
          db.raw(`to_char(timestamp AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at_utc`),
          db.raw('left(message,4097) as message')) : [];
      // Partition keys can allow the same UUID at different timestamps.
      const events=rows.length>26 ? [] : rows.filter(r=>rows.filter(x=>x.id===r.id).length===1)
        .map(({at_utc,message,...row})=>({
          ...row,timestamp:at_utc,message:message.length>4096 ? message.slice(0,4096)+'…' : message,
        }));
      return reply.send({system_id:id,window_id:windowId,total:ids.length,events});
    },
  );

  // ── Findings: persistent, per-system findings with acknowledge ──

  // List findings for a system, filterable by status
  app.get<{
    Params: { id: string };
    Querystring: { status?: string; limit?: string };
  }>(
    '/api/v1/systems/:id/findings',
    { preHandler: requireAuth(PERMISSIONS.DASHBOARD_VIEW) },
    async (request, reply) => {
      const { id } = request.params;
      const statusFilter = request.query.status; // 'open', 'acknowledged', 'resolved', or 'active' (open+acknowledged)
      const rawLimit = Number(request.query.limit ?? 100);
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, rawLimit), 500) : 100;

      let query = db('findings as f')
        .leftJoin('meta_results as m','m.id','f.meta_result_id')
        .leftJoin('windows as w',function () {
          this.on('w.id','=','m.window_id').andOn('w.system_id','=','f.system_id');
        })
        .where({ 'f.system_id': id })
        .orderBy('f.created_at', 'desc').orderBy('f.id','desc')
        .limit(limit);

      if (statusFilter === 'active') {
        // Active = open + acknowledged (not resolved)
        query = query.whereIn('status', ['open', 'acknowledged']);
      } else if (statusFilter && ['open', 'acknowledged', 'resolved'].includes(statusFilter)) {
        query = query.where({ status: statusFilter });
      }

      const rows = await query.select('f.*','w.id as opened_window_id','w.to_ts as opened_window_end');
      const readAt=Date.now();
      const parsedRows = rows.map((row: any) => {
        const parseJson = (val: unknown) => {
          if (typeof val !== 'string') return val;
          try { return JSON.parse(val); } catch { return val; }
        };
        return {
          ...row,
          observation: undefined,
          lifecycle: lifecycle(row,readAt),
          key_event_ids: row.key_event_ids ? parseJson(row.key_event_ids) : null,
          mitre_techniques: row.mitre_techniques ? parseJson(row.mitre_techniques) : null,
        };
      });
      return reply.send(parsedRows);
    },
  );

  // Acknowledge a finding
  app.put<{ Params: { findingId: string } }>(
    '/api/v1/findings/:findingId/acknowledge',
    { preHandler: requireAuth(PERMISSIONS.EVENTS_ACKNOWLEDGE) },
    async (request, reply) => {
      const { findingId } = request.params;

      const finding = await db('findings').where({ id: findingId }).first();
      if (!finding) {
        return reply.code(404).send({ error: 'Finding not found' });
      }
      if (finding.status === 'resolved') {
        return reply.code(400).send({ error: 'Cannot acknowledge a resolved finding' });
      }

      const now = new Date().toISOString();
      const [updated] = await db('findings')
        .where({ id: findingId, status: 'open' })
        .update({
          status: 'acknowledged',
          acknowledged_at: now,
          acknowledged_by: request.currentUser?.username ?? request.apiKey?.name ?? 'system',
        }).returning('*');
      if (!updated) return reply.code(409).send({ error: 'Finding is no longer open.' });

      await writeAuditLog(db, {
        actor_name: getActorName(request),
        action: 'finding_acknowledge',
        resource_type: 'finding',
        resource_id: findingId,
        details: { previous_status: finding.status },
        ip: request.ip,
        user_id: request.currentUser?.id,
        session_id: request.currentSession?.id,
      });

      const parseJson = (val: unknown) => {
        if (typeof val !== 'string') return val;
        try { return JSON.parse(val); } catch { return val; }
      };
      return reply.send({
        ...updated,
        observation: undefined,
        lifecycle: lifecycle(updated),
        key_event_ids: updated.key_event_ids ? parseJson(updated.key_event_ids) : null,
        mitre_techniques: updated.mitre_techniques ? parseJson(updated.mitre_techniques) : null,
      });
    },
  );

  // Re-open an acknowledged finding (undo)
  app.put<{ Params: { findingId: string } }>(
    '/api/v1/findings/:findingId/reopen',
    { preHandler: requireAuth(PERMISSIONS.EVENTS_ACKNOWLEDGE) },
    async (request, reply) => {
      const { findingId } = request.params;

      const finding = await db('findings').where({ id: findingId }).first();
      if (!finding) {
        return reply.code(404).send({ error: 'Finding not found' });
      }
      if (finding.status !== 'acknowledged') {
        return reply.code(400).send({ error: 'Only acknowledged findings can be reopened' });
      }

      const [updated] = await db('findings')
        .where({ id: findingId, status: 'acknowledged' })
        .update({
          status: 'open',
          acknowledged_at: null,
          acknowledged_by: null,
        }).returning('*');
      if (!updated) return reply.code(409).send({ error: 'Finding is no longer acknowledged.' });

      await writeAuditLog(db, {
        actor_name: getActorName(request),
        action: 'finding_reopen',
        resource_type: 'finding',
        resource_id: findingId,
        details: {},
        ip: request.ip,
        user_id: request.currentUser?.id,
        session_id: request.currentSession?.id,
      });

      const parseJson = (val: unknown) => {
        if (typeof val !== 'string') return val;
        try { return JSON.parse(val); } catch { return val; }
      };
      return reply.send({
        ...updated,
        observation: undefined,
        lifecycle: lifecycle(updated),
        key_event_ids: updated.key_event_ids ? parseJson(updated.key_event_ids) : null,
        mitre_techniques: updated.mitre_techniques ? parseJson(updated.mitre_techniques) : null,
      });
    },
  );

  // ── SSE: score updates stream ──────────────────────────────
  app.get(
    '/api/v1/scores/stream',
    { preHandler: requireAuth(PERMISSIONS.DASHBOARD_VIEW) },
    async (request, reply) => {
      // Hijack the reply so Fastify does not try to manage the response
      reply.hijack();

      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      // Send initial data
      try {
        const systems = await db('monitored_systems').select('id', 'name');
        reply.raw.write(`data: ${JSON.stringify({ type: 'init', systems })}\n\n`);
      } catch (err) {
        logger.error(`[${localTimestamp()}] SSE init error: ${err}`);
      }

      // Poll for updates every 15s
      let intervalCleared = false;
      const interval = setInterval(async () => {
        if (intervalCleared) return;
        try {
          if (request.raw.destroyed) {
            intervalCleared = true;
            clearInterval(interval);
            return;
          }

          const since = new Date(Date.now() - 30_000).toISOString();

          const recentMeta = await db('meta_results')
            .where('meta_results.created_at', '>=', since)
            .join('windows', 'meta_results.window_id', 'windows.id')
            .whereNot('windows.trigger', 'manual')
            .select('windows.system_id', 'meta_results.window_id', 'meta_results.meta_scores', 'meta_results.summary');

          // Re-check after async DB query (client may have disconnected during query)
          if (request.raw.destroyed) {
            intervalCleared = true;
            clearInterval(interval);
            return;
          }

          if (recentMeta.length > 0) {
            const sseJsonParse = (val: unknown) => {
              if (typeof val === 'string') { try { return JSON.parse(val); } catch { return val; } }
              return val;
            };
            const payload = recentMeta.map((m: any) => ({
              system_id: m.system_id,
              window_id: m.window_id,
              meta_scores: sseJsonParse(m.meta_scores),
              summary: m.summary,
            }));
            reply.raw.write(`data: ${JSON.stringify({ type: 'update', results: payload })}\n\n`);
          } else {
            // Heartbeat
            reply.raw.write(`: heartbeat\n\n`);
          }
        } catch (err) {
          // Client may have disconnected or DB error
          if (request.raw.destroyed) {
            intervalCleared = true;
            clearInterval(interval);
          } else {
            logger.error(`[${localTimestamp()}] SSE poll error: ${err}`);
          }
        }
      }, 15_000);

      request.raw.on('close', () => {
        intervalCleared = true;
        clearInterval(interval);
      });
    },
  );

  // ── Recalculate effective scores for a system ──────────────
  app.post<{ Params: { systemId: string } }>(
    '/api/v1/systems/:systemId/recalculate-scores',
    { preHandler: requireAuth(PERMISSIONS.EVENTS_ACKNOWLEDGE) },
    async (request, reply) => {
      const { systemId } = request.params;
      const system = await db('monitored_systems').where({ id: systemId }).first();
      if (!system) return reply.code(404).send({ error: 'System not found.' });

      const outcome = await queueEffectiveScoreRecalc(db, system.id, undefined, { inspectSkipped: true });

      await writeAuditLog(db, {
        actor_name: getActorName(request),
        action: 'recalculate_scores',
        resource_type: 'system',
        resource_id: systemId,
        details: outcome,
        ip: request.ip,
        user_id: request.currentUser?.id,
        session_id: request.currentSession?.id,
      });

      if (!outcome.ok) return reply.code(503).send({ error: 'Score recalculation failed. Please retry.' });
      return reply.send({ ...outcome, recalc_status: 'done' });
    },
  );

  // A manual report is isolated from scheduled findings and alert history.
  app.post<{ Params: { systemId: string }; Body: {request_id?: unknown; expected_days?: unknown} | undefined }>(
    '/api/v1/systems/:systemId/re-evaluate',
    { preHandler: requireAuth(PERMISSIONS.EVENTS_ACKNOWLEDGE) },
    async (request, reply) => {
      const { systemId } = request.params;
      const requestId = request.body?.request_id;
      if (requestId !== undefined && !validRequestId(requestId)) {
        return reply.code(400).send({error:'Invalid report request ID.'});
      }
      const expected = request.body?.expected_days;
      if (expected !== undefined && (typeof expected !== 'number' || !Number.isFinite(expected) || expected < 1 || expected > 90)) {
        return reply.code(400).send({error:'Invalid report period.'});
      }
      const ai = await resolveAiConfig(db);
      if (!ai.apiKey) return reply.code(400).send({ error: 'AI is not configured.' });
      const job = await reserveReport(db, request, systemId, loadDashboardConfig, requestId, expected);
      if (job.kind === 'period_changed') return reply.code(409).send({
        error: 'The report period changed. Refresh the system and confirm the new period before starting a report.',
      });
      if (job.kind === 'missing') return reply.code(404).send({ error: 'System not found.' });
      if (job.kind === 'busy') return reply.code(409).send({ error: 'A report is already running for this system.' });
      if (job.kind === 'existing') return reply.send({ status: 'processing', jobId: job.id });

      const llm = new OpenAiAdapter();
      llm.updateConfig({ apiKey: ai.apiKey, model: ai.model, baseUrl: ai.baseUrl, reasoningEffort: ai.reasoningEffort });
      setImmediate(() => {
        void completeReport(db, llm, job, job.maxEvents).catch(() => {
          logger.error('Manual report completion could not be recorded', {window: job.window.id});
        });
      });
      return reply.send({ status: 'processing', jobId: job.window.id });
    },
  );

  app.get<{ Params: { systemId: string; jobId: string } }>(
    '/api/v1/systems/:systemId/re-evaluate-status/:jobId',
    { preHandler: requireAuth(PERMISSIONS.EVENTS_ACKNOWLEDGE) },
    async (request, reply) => {
      const { systemId, jobId } = request.params;
      const status = await reportStatus(db, reportOwner(request), systemId, jobId);
      if (!status) return reply.code(404).send({ error: 'Job not found or expired.' });
      return reply.send(status);
    },
  );
}
