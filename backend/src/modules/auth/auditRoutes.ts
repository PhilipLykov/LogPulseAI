import type { FastifyInstance } from 'fastify';
import type { Knex } from 'knex';
import { getDb } from '../../db/index.js';
import { requireAuth } from '../../middleware/auth.js';
import { PERMISSIONS } from '../../middleware/permissions.js';

/** Escape LIKE/ILIKE wildcards in user input. */
function escapeLike(value: string): string {
  return value.replace(/[%_\\]/g, '\\$&');
}

interface AuditFilters {
  action?: string;
  resource_type?: string;
  actor?: string;
  user_id?: string;
  from?: string;
  to?: string;
  search?: string;
}

// Manual report receipts and results share the immutable audit table.
// Project only public metadata before filtering, counting or exporting so
// a search cannot reveal a hidden value through the presence of a match.
function visibleAuditLog(db: Knex, filters: AuditFilters) {
  const uuidPattern = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  const rows = db('audit_log as a').select(
    'a.id', 'a.at', 'a.actor', 'a.user_id', 'a.session_id', 'a.action', 'a.resource_type', 'a.resource_id', 'a.ip',
    db.raw(`CASE WHEN a.resource_type = 'manual_report'
                    OR a.action IN ('manual_report_started','manual_report_joined','manual_report_finished')
      THEN jsonb_strip_nulls(jsonb_build_object(
        'status', CASE
          WHEN a.action = 'manual_report_started' THEN 'started'
          WHEN a.action = 'manual_report_joined' THEN 'joined'
          WHEN a.action = 'manual_report_finished' THEN CASE
            WHEN a.details->>'failure' IS NOT NULL THEN 'failed'
            WHEN jsonb_typeof(a.details->'event_count') = 'number' THEN 'done'
            ELSE 'finished' END
          ELSE 'recorded' END,
        'system_id', CASE
          WHEN a.details->>'system_id' ~* ? THEN a.details->>'system_id'
          WHEN a.action = 'manual_report_finished' THEN (
            SELECT origin.details->>'system_id' FROM audit_log origin
            WHERE origin.resource_type = 'manual_report' AND origin.resource_id = a.resource_id
              AND origin.action = 'manual_report_started' AND origin.details->>'system_id' ~* ?
            ORDER BY origin.at, origin.id LIMIT 1
          ) END
      )) ELSE a.details END AS details`, [uuidPattern, uuidPattern]),
  );
  const query = db.from(rows.as('visible_log'));
  if (filters.action) query.where('visible_log.action', filters.action);
  if (filters.resource_type) query.where('visible_log.resource_type', filters.resource_type);
  if (filters.actor) query.where('visible_log.actor', 'ilike', `%${escapeLike(filters.actor)}%`);
  if (filters.user_id) query.where('visible_log.user_id', filters.user_id);
  if (filters.from) query.where('visible_log.at', '>=', filters.from);
  if (filters.to) query.where('visible_log.at', '<=', filters.to);
  if (filters.search) {
    const term = `%${escapeLike(filters.search)}%`;
    query.where(function () {
      this.where('visible_log.action', 'ilike', term)
        .orWhere('visible_log.resource_type', 'ilike', term)
        .orWhere('visible_log.actor', 'ilike', term)
        .orWhereRaw('CAST(visible_log.details AS text) ILIKE ?', [term]);
    });
  }
  return query;
}

export async function registerAuditRoutes(app: FastifyInstance): Promise<void> {
  const db = getDb();

  // ── GET /api/v1/audit-log ────────────────────────────────────
  // Paginated, filterable audit log. Read-only — no DELETE endpoint.
  app.get<{
    Querystring: AuditFilters & { page?: string; limit?: string };
  }>(
    '/api/v1/audit-log',
    { preHandler: requireAuth(PERMISSIONS.AUDIT_VIEW) },
    async (request, reply) => {
      const page = Math.max(1, Number(request.query.page) || 1);
      const limit = Math.min(200, Math.max(1, Number(request.query.limit) || 50));
      const offset = (page - 1) * limit;

      const filtered = visibleAuditLog(db, request.query);
      const query = filtered.clone()
        .leftJoin('users', 'visible_log.user_id', 'users.id')
        .select(
          'visible_log.*',
          'users.username as username',
          'users.display_name as display_name',
        )
        .orderBy('visible_log.at', 'desc').orderBy('visible_log.id', 'desc');

      const [rows, totalResult] = await Promise.all([
        query.offset(offset).limit(limit),
        filtered.count('id as cnt').first(),
      ]);

      const total = Number(totalResult?.cnt ?? 0);

      // Parse JSON details (safely handle corrupted data)
      const items = rows.map((r: any) => {
        let details = r.details;
        if (typeof details === 'string') {
          try { details = JSON.parse(details); } catch { /* keep as raw string */ }
        }
        return { ...r, details };
      });

      return reply.send({
        items,
        page,
        limit,
        total,
        total_pages: Math.ceil(total / limit),
      });
    },
  );

  // ── GET /api/v1/audit-log/export ─────────────────────────────
  // CSV or JSON export for compliance. Auditor + admin only.
  app.get<{
    Querystring: AuditFilters & { format?: 'csv' | 'json' };
  }>(
    '/api/v1/audit-log/export',
    { preHandler: requireAuth(PERMISSIONS.AUDIT_EXPORT) },
    async (request, reply) => {
      const format = request.query.format || 'json';

      const query = visibleAuditLog(db, request.query)
        .orderBy('visible_log.at', 'desc').orderBy('visible_log.id', 'desc');

      // Limit export to 50,000 rows for memory safety
      const rows = await query.limit(50000);

      if (format === 'csv') {
        const header = 'id,at,actor,user_id,session_id,action,resource_type,resource_id,details,ip\n';
        const csvRows = rows.map((r: any) => {
          const details = typeof r.details === 'string' ? r.details : JSON.stringify(r.details ?? '');
          return [
            r.id,
            r.at,
            `"${(r.actor ?? '').replace(/"/g, '""')}"`,
            r.user_id ?? '',
            r.session_id ?? '',
            r.action,
            r.resource_type,
            r.resource_id ?? '',
            `"${details.replace(/"/g, '""')}"`,
            r.ip ?? '',
          ].join(',');
        });

        reply.header('Content-Type', 'text/csv');
        reply.header('Content-Disposition', `attachment; filename="audit_log_${new Date().toISOString().slice(0, 10)}.csv"`);
        return reply.send(header + csvRows.join('\n'));
      }

      // JSON format (safely handle corrupted data)
      const items = rows.map((r: any) => {
        let details = r.details;
        if (typeof details === 'string') {
          try { details = JSON.parse(details); } catch { /* keep as raw string */ }
        }
        return { ...r, details };
      });

      reply.header('Content-Type', 'application/json');
      reply.header('Content-Disposition', `attachment; filename="audit_log_${new Date().toISOString().slice(0, 10)}.json"`);
      return reply.send(items);
    },
  );

  // ── GET /api/v1/audit-log/actions ────────────────────────────
  // List distinct actions for filter dropdowns
  app.get(
    '/api/v1/audit-log/actions',
    { preHandler: requireAuth(PERMISSIONS.AUDIT_VIEW) },
    async (_request, reply) => {
      const [actions, resourceTypes, actorRows] = await Promise.all([
        db('audit_log').distinct('action').orderBy('action'),
        db('audit_log').distinct('resource_type').orderBy('resource_type'),
        db('audit_log')
          .whereNotNull('actor')
          .where('actor', '!=', '')
          .distinct('actor')
          .orderBy('actor')
          .select('actor'),
      ]);
      const actors = actorRows.map((r: any) => r.actor);
      return reply.send({
        actions: actions.map((r: any) => r.action),
        resource_types: resourceTypes.map((r: any) => r.resource_type),
        actors,
      });
    },
  );
}
