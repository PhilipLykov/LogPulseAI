import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../../db/index.js';
import { requireAuth } from '../../middleware/auth.js';
import { PERMISSIONS } from '../../middleware/permissions.js';
import { localTimestamp } from '../../config/index.js';
import { writeAuditLog, getActorName } from '../../middleware/audit.js';
import type { CreateSystemBody, MonitoredSystem, UpdateSystemBody } from '../../types/index.js';
import { AmbiguousEventOwner, deleteSystemHistory } from '../../services/localEventDeletion.js';
import { invalidateSourceCache } from '../ingest/sourceMatch.js';
import { getUtcOffsetMinutes } from '../ingest/normalize.js';

const staleSystem = 'This system changed since it was opened. Review the latest settings.';
type SystemRow = MonitoredSystem & Pick<UpdateSystemBody, 'tz_name' | 'tz_offset_minutes'>;

// A timestamp alone cannot distinguish writes in the same millisecond.
// Hash the stored fields, including hidden ES mappings and the owner ID.
function systemVersion(row: SystemRow): string {
  return createHash('sha256').update(JSON.stringify([
    row.id, row.updated_at, row.name, row.description, row.retention_days,
    row.tz_name, row.tz_offset_minutes, row.event_source, row.es_connection_id, row.es_config,
  ])).digest('hex');
}

function systemResponse(row: SystemRow) {
  return { ...row, version: systemVersion(row) };
}

/**
 * CRUD for monitored_systems.
 * Auth: admin scope required. Parameterized queries only (A03).
 */
export async function registerSystemRoutes(app: FastifyInstance): Promise<void> {
  const db = getDb();

  // ── LIST ────────────────────────────────────────────────────
  app.get(
    '/api/v1/systems',
    { preHandler: requireAuth(PERMISSIONS.SYSTEMS_VIEW) },
    async (_request, reply) => {
      const systems = await db('monitored_systems').orderBy('name').select('*');
      return reply.send(systems.map(systemResponse));
    },
  );

  // ── GET BY ID ───────────────────────────────────────────────
  app.get<{ Params: { id: string } }>(
    '/api/v1/systems/:id',
    { preHandler: requireAuth(PERMISSIONS.SYSTEMS_VIEW) },
    async (request, reply) => {
      const system = await db('monitored_systems').where({ id: request.params.id }).first();
      if (!system) return reply.code(404).send({ error: 'System not found' });
      return reply.send(systemResponse(system));
    },
  );

  // ── CREATE ──────────────────────────────────────────────────
  app.post<{ Body: CreateSystemBody }>(
    '/api/v1/systems',
    { preHandler: requireAuth(PERMISSIONS.SYSTEMS_MANAGE) },
    async (request, reply) => {
      const { name, description, retention_days, event_source, es_connection_id, es_config, tz_offset_minutes, tz_name } = request.body ?? {} as any;

      if (!name || typeof name !== 'string' || !name.trim() || name.trim().length > 255) {
        return reply.code(400).send({ error: '"name" is required and must be a non-empty string.' });
      }

      if (description != null && typeof description !== 'string') return reply.code(400).send({ error: 'Invalid description.' });
      // Validate retention_days if provided
      if (retention_days !== undefined && retention_days !== null) {
        const rd = Number(retention_days);
        if (!Number.isInteger(rd) || typeof retention_days !== 'number' || rd < 0 || rd > 3650) {
          return reply.code(400).send({ error: '"retention_days" must be 0–3650 (0 = keep forever, null = use global default).' });
        }
      }

      // Validate event_source
      const validSources = ['postgresql', 'elasticsearch'];
      if (event_source !== undefined && !validSources.includes(event_source)) {
        return reply.code(400).send({ error: 'Invalid event source.' });
      }
      const effectiveSource = event_source ?? 'postgresql';
      if (effectiveSource === 'elasticsearch' && (!es_connection_id || typeof es_config?.index_pattern !== 'string' || !es_config.index_pattern.trim())) {
        return reply.code(400).send({ error: 'Select an Elasticsearch connection and index pattern.' });
      }

      // Validate ES connection if Elasticsearch source is selected
      if (effectiveSource === 'elasticsearch' && es_connection_id) {
        const esConn = await db('elasticsearch_connections').where({ id: es_connection_id }).first();
        if (!esConn) {
          return reply.code(400).send({ error: 'Selected Elasticsearch connection does not exist.' });
        }
      }

      const id = uuidv4();
      const now = new Date().toISOString();

      // Validate tz_offset_minutes if provided
      let tzOffsetValue: number | null = null;
      if (tz_offset_minutes !== undefined && tz_offset_minutes !== null) {
        const tz = Number(tz_offset_minutes);
        if (!Number.isInteger(tz) || tz < -1440 || tz > 1440) {
          return reply.code(400).send({ error: '"tz_offset_minutes" must be between -1440 and 1440.' });
        }
        tzOffsetValue = tz;
      }

      // Validate tz_name if provided
      let tzNameValue: string | null = null;
      if (tz_name !== undefined && tz_name !== null && tz_name !== '') {
        try {
          Intl.DateTimeFormat('en-US', { timeZone: String(tz_name) });
          tzNameValue = String(tz_name);
        } catch {
          return reply.code(400).send({ error: `"tz_name" is not a valid IANA timezone identifier (e.g. "Europe/Chisinau").` });
        }
      }

      const [created] = await db('monitored_systems').insert({
        id,
        name: name.trim(),
        description: (description ?? '').trim(),
        retention_days: retention_days !== undefined ? retention_days : null,
        event_source: effectiveSource,
        es_connection_id: effectiveSource === 'elasticsearch' ? (es_connection_id ?? null) : null,
        es_config: es_config ? JSON.stringify(es_config) : null,
        tz_offset_minutes: tzOffsetValue,
        tz_name: tzNameValue,
        created_at: now,
        updated_at: now,
      }).returning('*');

      await writeAuditLog(db, {
        actor_name: getActorName(request),
        action: 'system_create',
        resource_type: 'system',
        resource_id: id,
        details: { name: name.trim(), retention_days: retention_days ?? null },
        ip: request.ip,
        user_id: request.currentUser?.id,
        session_id: request.currentSession?.id,
      });

      app.log.info(`[${localTimestamp()}] System created: id=${id}, name="${name}"`);
      return reply.code(201).send(systemResponse(created));
    },
  );

  // ── UPDATE ──────────────────────────────────────────────────
  app.put<{ Params: { id: string }; Body: UpdateSystemBody & { expected_version?: unknown } }>(
    '/api/v1/systems/:id',
    { preHandler: requireAuth(PERMISSIONS.SYSTEMS_MANAGE) },
    async (request, reply) => {
      const { id } = request.params;
      const expected = request.body?.expected_version;
      if (expected !== undefined && (typeof expected !== 'string' || !expected.trim())) {
        return reply.code(400).send({ error: '"expected_version" must be a non-empty string.' });
      }
      const { name, description, retention_days, event_source, es_connection_id, es_config, tz_offset_minutes, tz_name } = request.body ?? {} as any;
      const updates: Record<string, any> = { updated_at: new Date().toISOString() };

      if (name !== undefined) {
        if (typeof name !== 'string' || !name.trim() || name.trim().length > 255) {
          return reply.code(400).send({ error: '"name" must be a non-empty string.' });
        }
        updates.name = name.trim();
      }
      if (description !== undefined) {
        if (description !== null && typeof description !== 'string') return reply.code(400).send({ error: 'Invalid description.' });
        updates.description = (description ?? '').trim();
      }
      if (retention_days !== undefined) {
        if (retention_days === null) {
          updates.retention_days = null;
        } else {
          const rd = Number(retention_days);
          if (!Number.isInteger(rd) || typeof retention_days !== 'number' || rd < 0 || rd > 3650) {
            return reply.code(400).send({ error: '"retention_days" must be 0–3650 (0 = keep forever, null = use global default).' });
          }
          updates.retention_days = rd;
        }
      }
      if (tz_offset_minutes !== undefined) {
        if (tz_offset_minutes === null) {
          updates.tz_offset_minutes = null;
        } else {
          const tz = Number(tz_offset_minutes);
          if (!Number.isInteger(tz) || tz < -1440 || tz > 1440) {
            return reply.code(400).send({ error: '"tz_offset_minutes" must be between -1440 and 1440 (or null).' });
          }
          updates.tz_offset_minutes = tz;
        }
      }
      if (tz_name !== undefined) {
        if (tz_name === null || tz_name === '') {
          updates.tz_name = null;
        } else {
          try {
            Intl.DateTimeFormat('en-US', { timeZone: String(tz_name) });
            updates.tz_name = String(tz_name);
          } catch {
            return reply.code(400).send({ error: `"tz_name" is not a valid IANA timezone identifier.` });
          }
        }
      }

      // Event source updates
      if (event_source !== undefined) {
        const validSources = ['postgresql', 'elasticsearch'];
        if (!validSources.includes(event_source)) {
          return reply.code(400).send({ error: '"event_source" must be "postgresql" or "elasticsearch".' });
        }
        updates.event_source = event_source;
      }
      if (es_connection_id !== undefined) updates.es_connection_id = es_connection_id;
      if (es_config !== undefined) updates.es_config = es_config ? JSON.stringify(es_config) : null;

      // Serialize a backend switch with both ways of attaching an inbound source.
      // Check the rules in a new statement after acquiring the owner lock.
      const result = await db.transaction(async trx => {
        const existing = await trx('monitored_systems').where({ id }).forUpdate().first();
        if (!existing) return { code: 404, error: 'System not found' };
        if (expected !== undefined && expected !== systemVersion(existing)) {
          return { code: 409, reason: 'STALE_SYSTEM', error: staleSystem };
        }
        if ((updates.event_source ?? existing.event_source) === 'elasticsearch') {
          const connection = es_connection_id === undefined ? existing.es_connection_id : es_connection_id;
          const pattern = (es_config === undefined ? existing.es_config : es_config)?.index_pattern;
          if (!connection || typeof pattern !== 'string' || !pattern.trim()) {
            return { code: 400, error: 'Select an Elasticsearch connection and index pattern.' };
          }
          if (existing.event_source !== 'elasticsearch' && await trx('log_sources').where({system_id:id}).first('id')) {
            return { code: 409, reason: 'SYSTEM_HAS_SOURCES', error: 'This system has local log sources. Keep PostgreSQL and create a separate system for Elasticsearch.' };
          }
        }
        if (updates.event_source !== undefined && updates.event_source !== (existing.event_source ?? 'postgresql')) {
          // The source rule can be gone while its history is still retained.
          // A switch is not a migration. Check both stores even for legacy rows.
          const { rows } = await trx.raw(`
            SELECT EXISTS (SELECT FROM events WHERE system_id=?)
                OR EXISTS (SELECT FROM es_event_metadata WHERE system_id=?)
                OR EXISTS (SELECT FROM windows WHERE system_id=?) AS has_history
          `, [id, id, id]);
          if (rows[0].has_history) return {
            code: 409, reason: 'SYSTEM_HAS_HISTORY',
            error: 'This system has event or analysis history. Create a separate system for the new source type.',
          };
          // An empty scan still leaves a watermark for the previous store.
          await trx('window_scan_cursors').where({ system_id: id }).del();
        }
        if (es_connection_id != null && !await trx('elasticsearch_connections').where({id:es_connection_id}).first('id')) {
          return { code: 400, error: 'Selected Elasticsearch connection does not exist.' };
        }
        const [updated] = await trx('monitored_systems').where({id}).update(updates).returning('*');
        return { code: 200, updated };
      });
      if (result.error) return reply.code(result.code).send({error:result.error, code:result.reason});
      if (updates.event_source !== undefined) invalidateSourceCache();

      await writeAuditLog(db, {
        actor_name: getActorName(request),
        action: 'system_update',
        resource_type: 'system',
        resource_id: id,
        details: { name: updates.name, description: updates.description, retention_days: updates.retention_days },
        ip: request.ip,
        user_id: request.currentUser?.id,
        session_id: request.currentSession?.id,
      });

      app.log.info(`[${localTimestamp()}] System updated: id=${id}`);
      return reply.send(systemResponse(result.updated));
    },
  );

  // ── DELETE ──────────────────────────────────────────────────
  app.delete<{ Params: { id: string }; Querystring: { expected_version?: unknown } }>(
    '/api/v1/systems/:id',
    { preHandler: requireAuth(PERMISSIONS.SYSTEMS_MANAGE) },
    async (request, reply) => {
      const { id } = request.params;
      const expected = request.query?.expected_version;
      if (expected !== undefined && (typeof expected !== 'string' || !expected.trim())) {
        return reply.code(400).send({ error: '"expected_version" must be a non-empty string.' });
      }
      const existing = await db.transaction(async (trx) => {
        // Block new source references while the set of sources is drained.
        const owner = await trx('monitored_systems').where({ id }).forUpdate().first();
        if (!owner) return;
        if (expected !== undefined && expected !== systemVersion(owner)) return null;
        // Drain in-flight inserts before clearing events. Ingest takes a
        // key-share lock on just its source rows until its batch commits.
        await trx('log_sources').where({ system_id: id }).orderBy('id').select('id').forUpdate();
        // The active provider need not match all retained rows. Only local
        // stores are affected, including metadata for a former ES connection.
        await deleteSystemHistory(trx, id);
        await trx('effective_scores').where({ system_id: id }).del();
        await trx('meta_results').whereIn('window_id',
          trx('windows').select('id').where({ system_id: id })).del();
        await trx('alert_history').where({ system_id: id }).del();
        await trx('windows').where({ system_id: id }).del();
        // Delete findings
        await trx('findings').where({ system_id: id }).del();
        // Delete normal behavior templates scoped to this system
        await trx('normal_behavior_templates').where({ system_id: id }).del();
        // Delete discovery suggestions referencing this system
        await trx('discovery_suggestions').where({ merge_target_id: id }).del();
        // Delete log sources
        await trx('log_sources').where({ system_id: id }).del();
        // Delete message templates
        await trx('message_templates').where({ system_id: id }).del();
        // Remove scoped module choices in the same transaction as the owner.
        if ((await trx.raw("SELECT to_regclass('public.app_config') AS name")).rows[0]?.name) {
          await trx('app_config').whereIn('key',['analysis_modules:'+id.toLowerCase(),'custom_modules:'+id.toLowerCase()]).del();
        }
        // Delete the system itself
        await trx('monitored_systems').where({ id }).del();
        // The graph FK cascade must finish before clearing both directions
        // of its compact metadata. Avoid leaving evidence on a later link.
        if ((await trx.raw("SELECT to_regclass('public.app_config') AS name")).rows[0]?.name) {
          const ownerId=id.toLowerCase();
          await trx('app_config').where(function(){
            for(const prefix of ['topology:history:', 'topology:role:']){
              this.orWhere('key','like',prefix+ownerId+':%').orWhere('key','like',prefix+'%:'+ownerId);
            }
          }).del();
        }
        return owner;
      }).catch(err => {
        if (err instanceof AmbiguousEventOwner) return err;
        throw err;
      });
      if (existing instanceof AmbiguousEventOwner) {
        return reply.code(409).send({ error: existing.message, code: existing.code });
      }
      if (existing === null) return reply.code(409).send({ error: staleSystem });
      if (!existing) return reply.code(404).send({ error: 'System not found' });
      invalidateSourceCache();

      await writeAuditLog(db, {
        actor_name: getActorName(request),
        action: 'system_delete',
        resource_type: 'system',
        resource_id: id,
        details: { name: existing.name },
        ip: request.ip,
        user_id: request.currentUser?.id,
        session_id: request.currentSession?.id,
      });

      app.log.info(`[${localTimestamp()}] System deleted (with cascade): id=${id}`);
      return reply.code(204).send();
    },
  );

  // ── DETECT TIMEZONE ──────────────────────────────────────────
  app.get<{ Params: { id: string } }>(
    '/api/v1/systems/:id/detect-timezone',
    { preHandler: requireAuth(PERMISSIONS.SYSTEMS_MANAGE) },
    async (request, reply) => {
      const { id } = request.params;
      const system = await db('monitored_systems').where({ id }).first();
      if (!system) {
        return reply.code(404).send({ error: 'System not found.' });
      }

      if (system.event_source === 'elasticsearch') {
        return reply.send({
          detected: false,
          reason: 'Auto-detection is not available for Elasticsearch-sourced systems.',
        });
      }

      // Step 1: aggregate check over the full 24h window (no LIMIT).
      // A LIMIT on the sample query could hide the true span when event
      // volume is high, so we compute count and span separately.
      const stats = await db('events')
        .where({ system_id: id })
        .whereRaw(`received_at > now() - interval '24 hours'`)
        .whereRaw(`abs(extract(epoch from ("timestamp" - received_at))) < 86400`)
        .select(
          db.raw(`count(*)::int as event_count`),
          db.raw(`extract(epoch from (max(received_at) - min(received_at))) / 3600.0 as span_hours`),
        )
        .first();

      const eventCount = stats?.event_count ?? 0;
      const spanHours = Number(stats?.span_hours ?? 0);

      if (eventCount < 20) {
        return reply.send({
          detected: false,
          reason: `Not enough recent events (${eventCount}/20 required). Need at least 20 events in the last 24 hours.`,
        });
      }

      if (spanHours < 3) {
        return reply.send({
          detected: false,
          reason: `Events span only ${spanHours.toFixed(1)} hours (3 hours minimum). Wait for more events to arrive.`,
        });
      }

      // Step 2: fetch a sample of drift values for the actual TZ calculation.
      // received_at is set by the DB (server time, UTC) when the row is inserted.
      // If no TZ correction is configured, timestamp drifts from received_at
      // by exactly the source's UTC offset.
      const rows = await db('events')
        .where({ system_id: id })
        .whereRaw(`received_at > now() - interval '24 hours'`)
        .whereRaw(`abs(extract(epoch from ("timestamp" - received_at))) < 86400`)
        .orderBy('received_at', 'desc')
        .select(
          db.raw(`extract(epoch from ("timestamp" - received_at)) as drift_seconds`),
        )
        .limit(500);

      // Compute drifts and find median
      const drifts = rows
        .map((r: any) => Number(r.drift_seconds))
        .filter((d: number) => Number.isFinite(d))
        .sort((a: number, b: number) => a - b);

      if (drifts.length < 20) {
        return reply.send({
          detected: false,
          reason: 'Not enough valid drift measurements.',
        });
      }

      const median = drifts[Math.floor(drifts.length / 2)];
      const medianMinutes = Math.round(median / 60);

      // Round to nearest 15-minute multiple (standard TZ offsets)
      const roundedMinutes = Math.round(medianMinutes / 15) * 15;

      // Check consistency: interquartile range should be < 10 minutes
      const q1 = drifts[Math.floor(drifts.length * 0.25)] / 60;
      const q3 = drifts[Math.floor(drifts.length * 0.75)] / 60;
      const iqrMinutes = q3 - q1;
      if (iqrMinutes > 10) {
        return reply.send({
          detected: false,
          reason: `Drift measurements are too inconsistent (IQR: ${iqrMinutes.toFixed(1)} min). Timestamps may come from mixed sources with different timezones.`,
        });
      }

      if (Math.abs(roundedMinutes) < 15) {
        return reply.send({
          detected: false,
          reason: 'No significant timezone offset detected. Timestamps appear to already be in UTC.',
        });
      }

      // Try to find the best matching IANA timezone
      const now = new Date();
      const candidateTimezone = findMatchingTimezone(roundedMinutes, now);

      const sign = roundedMinutes > 0 ? '+' : '-';
      const absH = Math.floor(Math.abs(roundedMinutes) / 60);
      const absM = Math.abs(roundedMinutes) % 60;
      const offsetLabel = `UTC${sign}${String(absH).padStart(2, '0')}:${String(absM).padStart(2, '0')}`;

      return reply.send({
        detected: true,
        offset_minutes: roundedMinutes,
        offset_label: offsetLabel,
        suggested_tz_name: candidateTimezone,
        sample_count: drifts.length,
        span_hours: Math.round(spanHours * 10) / 10,
        median_drift_minutes: Math.round(medianMinutes * 10) / 10,
        iqr_minutes: Math.round(iqrMinutes * 10) / 10,
        current_tz_name: system.tz_name ?? null,
        current_tz_offset: system.tz_offset_minutes ?? null,
      });
    },
  );
}

/**
 * Find the best-matching IANA timezone for a given UTC offset (in minutes).
 * Prefers well-known timezone names over obscure ones.
 */
function findMatchingTimezone(offsetMinutes: number, referenceDate: Date): string | null {
  const COMMON_ZONES = [
    'Pacific/Honolulu', 'America/Anchorage', 'America/Los_Angeles', 'America/Denver',
    'America/Chicago', 'America/New_York', 'America/Sao_Paulo', 'Atlantic/Azores',
    'Europe/London', 'Europe/Paris', 'Europe/Berlin', 'Europe/Helsinki',
    'Europe/Bucharest', 'Europe/Chisinau', 'Europe/Moscow', 'Asia/Dubai',
    'Asia/Kolkata', 'Asia/Dhaka', 'Asia/Bangkok', 'Asia/Shanghai',
    'Asia/Tokyo', 'Australia/Sydney', 'Pacific/Auckland',
    'Africa/Cairo', 'Africa/Johannesburg', 'Asia/Jerusalem', 'Asia/Singapore',
  ];

  for (const tz of COMMON_ZONES) {
    const actual = getUtcOffsetMinutes(referenceDate, tz);
    if (actual === offsetMinutes) return tz;
  }

  // Fallback: try all Intl-supported timezones via a broader search
  try {
    const allZones = (Intl as any).supportedValuesOf?.('timeZone') as string[] | undefined;
    if (allZones) {
      for (const tz of allZones) {
        const actual = getUtcOffsetMinutes(referenceDate, tz);
        if (actual === offsetMinutes) return tz;
      }
    }
  } catch { /* Intl.supportedValuesOf not available in older runtimes */ }

  return null;
}
