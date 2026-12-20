/**
 * Database Maintenance Job
 *
 * Performs periodic database maintenance tasks:
 * 1. Data retention cleanup — delete events older than the configured retention period
 * 2. VACUUM ANALYZE — reclaim storage and update query planner statistics
 * 3. Expire a bounded batch of Ask AI history if explicitly enabled
 * 4. Run scheduled backups when enabled and due
 * 5. Log run history to maintenance_log table
 *
 * Each system can have its own retention_days (NULL = use global default).
 */

import type { Knex } from 'knex';
import { localTimestamp } from '../../config/index.js';
import { logger } from '../../config/logger.js';
import { type BackupRunResult, loadBackupConfig, runBackup, cleanupOldBackups } from './backupJob.js';
import { getEventSource } from '../../services/eventSourceFactory.js';
import { RetentionStopped } from './retention.js';

// ── Types ──────────────────────────────────────────────────────

export interface MaintenanceConfig {
  default_retention_days: number;
  maintenance_interval_hours: number;
}

export interface MaintenanceRunResult {
  started_at: string;
  finished_at: string;
  duration_ms: number;
  events_deleted: number;
  event_scores_deleted: number;
  systems_cleaned: Array<{ system_id: string; system_name: string; retention_days: number; events_deleted: number }>;
  vacuum_ran: boolean;
  /** Historical runs may have rebuilt indexes. Routine maintenance no longer does. */
  reindex_ran: boolean;
  errors: string[];
}

const CONFIG_DEFAULTS: MaintenanceConfig = {
  default_retention_days: 90,
  maintenance_interval_hours: 6,
};

// ── Config Loader ──────────────────────────────────────────────

export async function loadMaintenanceConfig(db: Knex): Promise<MaintenanceConfig> {
  try {
    const rows = await db('app_config')
      .whereIn('key', ['default_retention_days', 'maintenance_interval_hours'])
      .select('key', 'value');

    const cfg = { ...CONFIG_DEFAULTS };
    for (const row of rows) {
      let v = row.value;
      if (typeof v === 'string') {
        try { v = JSON.parse(v); } catch { /* use as-is */ }
      }
      const num = Number(v);
      if (row.key === 'default_retention_days' && Number.isFinite(num) && num > 0) {
        cfg.default_retention_days = num;
      }
      if (row.key === 'maintenance_interval_hours' && Number.isFinite(num) && num > 0) {
        cfg.maintenance_interval_hours = num;
      }
    }
    return cfg;
  } catch (err) {
    logger.error(`[${localTimestamp()}] Failed to load maintenance config:`, err);
    return { ...CONFIG_DEFAULTS };
  }
}

function lastBackupTime(value: unknown): number {
  // pg already decodes a JSONB scalar. Only unwrap a legacy timestamp
  // that was JSON-encoded a second time before being stored.
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return NaN;
  const text = value.trim();
  if (!text.startsWith('"')) return Date.parse(text);
  try {
    const legacy = JSON.parse(text);
    return typeof legacy === 'string' ? Date.parse(legacy) : NaN;
  } catch { return NaN; }
}

/** Only a successful scheduled dump advances the interval and allows pruning. */
export async function runScheduledBackup(
  db: Knex,
  tasks = { runBackup, cleanupOldBackups },
): Promise<BackupRunResult | undefined> {
  const cfg = await loadBackupConfig(db);
  if (!cfg.backup_enabled) return;

  // A failed read must surface as a maintenance error. Only an absent or
  // invalid timestamp means there is no recorded successful backup.
  const row = await db('app_config').where({ key: 'last_backup_at' }).first('value');
  const last = lastBackupTime(row?.value);
  if (Number.isFinite(last) && Date.now() - last < cfg.backup_interval_hours * 3_600_000) return;

  logger.info(`[${localTimestamp()}] Maintenance: starting scheduled backup...`);
  const result = await tasks.runBackup(db);
  if (result.success) {
    await db.raw(`
      INSERT INTO app_config (key, value) VALUES ('last_backup_at', ?::jsonb)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
    `, [JSON.stringify(new Date(Date.now()).toISOString())]);
    tasks.cleanupOldBackups(cfg.backup_retention_count);
  }
  return result;
}

// ── Partition Management ──────────────────────────────────────

/**
 * Check if the events table is partitioned.
 */
async function isEventsPartitioned(db: Knex): Promise<boolean> {
  try {
    const result = await db.raw(`
      SELECT relkind FROM pg_class
      WHERE relname = 'events'
        AND relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')
    `);
    return result.rows.length > 0 && result.rows[0].relkind === 'p';
  } catch {
    return false;
  }
}

/**
 * Ensure monthly partitions exist for the next N months.
 * Creates any missing partitions so new events always have a valid partition.
 */
async function ensureFuturePartitions(db: Knex, monthsAhead: number = 3): Promise<number> {
  const now = new Date();
  let created = 0;

  for (let i = 0; i <= monthsAhead; i++) {
    const date = new Date(now.getFullYear(), now.getMonth() + i, 1);
    const year = date.getFullYear();
    const month = date.getMonth(); // 0-indexed

    const nextDate = new Date(year, month + 1, 1);
    const partName = `events_y${year}m${String(month + 1).padStart(2, '0')}`;
    const fromStr = `${year}-${String(month + 1).padStart(2, '0')}-01`;
    const toStr = `${nextDate.getFullYear()}-${String(nextDate.getMonth() + 1).padStart(2, '0')}-01`;

    // Check if partition exists
    const exists = await db.raw(`
      SELECT 1 FROM pg_class WHERE relname = ? AND relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')
    `, [partName]);

    if (exists.rows.length === 0) {
      try {
        await db.raw(`
          CREATE TABLE "${partName}"
          PARTITION OF events
          FOR VALUES FROM ('${fromStr}') TO ('${toStr}')
        `);
        created++;
        logger.info(`[${localTimestamp()}] Maintenance: created partition ${partName} (${fromStr} to ${toStr})`);
      } catch (err: any) {
        // Partition might overlap with default or another partition — log but don't fail
        if (!err.message.includes('already exists')) {
          logger.warn(`[${localTimestamp()}] Maintenance: could not create partition ${partName}: ${err.message}`);
        }
      }
    }
  }

  return created;
}

/**
 * A monthly partition can contain several policies, including indefinite
 * retention. Its age only makes it a candidate for removal. Require an empty
 * leaf under lock, then recheck its identity and bounds before dropping it.
 */
async function dropEmptyExpiredPartitions(db: Knex, cutoff: Date): Promise<void> {
  const children = `
    SELECT c.oid, c.relname, pg_get_expr(c.relpartbound,c.oid) AS bound
    FROM pg_inherits i JOIN pg_class c ON c.oid=i.inhrelid
    WHERE i.inhparent='public.events'::regclass AND c.relnamespace='public'::regnamespace
      AND c.relkind='r' AND c.relispartition`;
  for (const child of (await db.raw(children)).rows) {
    const name: string = child.relname;
    const end = /TO\s*\('([^']+)'\)/i.exec(child.bound)?.[1];
    if (!end || !(Date.parse(end) <= cutoff.getTime()) || !/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(name)) continue;

    try {
      const dropped = await db.transaction(async tx => {
        // Bound every statement, including a scan of an empty but bloated heap.
        await tx.raw("SET LOCAL statement_timeout='250ms'");
        await tx.raw("SET LOCAL lock_timeout='100ms'");
        // If row policies hide records, an empty result is not proof of emptiness.
        await tx.raw('SET LOCAL row_security=off');
        if ((await tx.raw('SELECT 1 FROM ONLY public.?? LIMIT 1', [name])).rows.length) return false;
        // Recheck against late arrivals under the leaf lock. Do not block the
        // whole events table during either scan. Both locks must be NOWAIT:
        // a writer may already hold the parent and be waiting on this leaf.
        await tx.raw('LOCK TABLE ONLY public.?? IN ACCESS EXCLUSIVE MODE NOWAIT', [name]);
        if ((await tx.raw('SELECT 1 FROM ONLY public.?? LIMIT 1', [name])).rows.length) return false;
        await tx.raw('LOCK TABLE ONLY public.events IN ACCESS EXCLUSIVE MODE NOWAIT');
        const current = (await tx.raw(children + ' AND c.oid=? AND c.relname=?', [child.oid, name])).rows[0];
        if (!current || current.bound !== child.bound) return false;
        await tx.raw('DROP TABLE public.??', [name]);
        return true;
      }, { isolationLevel: 'read committed' });
      if (dropped) logger.info(`[${localTimestamp()}] Maintenance: dropped empty partition ${name}`);
    } catch (err: any) {
      if (err.code !== '55P03' && err.code !== '57014') throw err;
      logger.warn(`[${localTimestamp()}] Maintenance: deferring partition ${name} removal (${err.code})`);
      // Also respect a cancellation from an operator. Do not start another scan.
      if (err.code === '57014') return;
    }
  }
}

// Retention is opt-in. Read the stored JSON number without a default, a
// settings cache or JS rounding, and hold the policy lock through deletion.
async function expireRagHistory(db: Knex): Promise<number | undefined> {
  return db.transaction(async tx => {
    await tx.raw("SET LOCAL lock_timeout = '500ms'");
    await tx.raw("SET LOCAL statement_timeout = '3s'");
    const policy = await tx.raw(`
      WITH config AS (
        SELECT CASE WHEN jsonb_typeof(value->'rag_history_retention_days') = 'number'
          THEN (value->>'rag_history_retention_days')::numeric END AS days
        FROM app_config WHERE key = 'privacy_config' FOR SHARE
      )
      SELECT CASE WHEN days BETWEEN 1 AND 3650 AND days = trunc(days)
        THEN days::integer END AS days FROM config`);
    // Existing installations without a privacy configuration retain their
    // original maintenance details. An explicit zero records zero removals.
    if (!policy.rows.length) return undefined;
    const days = policy.rows[0].days;
    if (!days) return 0;

    // The created_at index can be read backwards. Skip any rows in use and
    // leave additional backlog for a later run, rechecking the policy then.
    const result = await tx.raw(`
      WITH expired AS MATERIALIZED (
        SELECT id FROM rag_history
        WHERE created_at < CURRENT_TIMESTAMP - ?::integer * interval '24 hours'
        ORDER BY created_at LIMIT 1000 FOR UPDATE SKIP LOCKED
      ), removed AS (
        DELETE FROM rag_history r USING expired e WHERE r.id = e.id RETURNING 1
      )
      SELECT count(*)::integer AS deleted FROM removed`, [days]);
    return result.rows[0].deleted;
  });
}

// ── Main Maintenance Job ───────────────────────────────────────

// The timer and the operator endpoint must not run a second purge or backup
// concurrently on the same backend. Share the outcome, including failures.
const maintenanceRuns = new WeakMap<Knex, Promise<MaintenanceRunResult>>();
export function runMaintenance(db: Knex): Promise<MaintenanceRunResult> {
  const running = maintenanceRuns.get(db);
  if (running) return running;
  const run = performMaintenance(db).finally(() => maintenanceRuns.delete(db));
  maintenanceRuns.set(db, run);
  return run;
}

async function performMaintenance(db: Knex): Promise<MaintenanceRunResult> {
  const startTime = Date.now();
  const started_at = new Date().toISOString();
  const errors: string[] = [];

  logger.info(`[${localTimestamp()}] Maintenance: starting database maintenance run...`);

  const config = await loadMaintenanceConfig(db);
  let totalEventsDeleted = 0;
  let totalScoresDeleted = 0;
  const systemsCleanedList: MaintenanceRunResult['systems_cleaned'] = [];
  let vacuumRan = false;

  // ── 0. Partition management (if events table is partitioned) ──
  const partitioned = await isEventsPartitioned(db);
  if (partitioned) {
    try {
      // Ensure future partitions exist (3 months ahead)
      const newParts = await ensureFuturePartitions(db, 3);
      if (newParts > 0) {
        logger.info(`[${localTimestamp()}] Maintenance: created ${newParts} new future partition(s)`);
      }
    } catch (err: any) {
      const msg = `Partition management failed: ${err.message}`;
      logger.error(`[${localTimestamp()}] Maintenance: ${msg}`);
      errors.push(msg);
    }
  }

  // ── 1. Data Retention Cleanup (per-system row-level deletes) ──
  //    Even with partitioning, per-system custom retention still needs row-level deletes
  //    for events that fall within a partition that shouldn't be fully dropped.
  try {
    const systems = await db('monitored_systems').select('*');

    for (const system of systems) {
      const retentionDays = system.retention_days ?? config.default_retention_days;
      if (retentionDays <= 0) continue; // 0 or negative = keep forever

      try {
        const cutoffIso = new Date(startTime - retentionDays * 86_400_000).toISOString();
        // Delete old events + their scores via EventSource abstraction (system-aware)
        const eventSource = getEventSource(system, db);
        const result = await eventSource.deleteOldEvents(system.id, cutoffIso).catch(err => {
          if (!(err instanceof RetentionStopped)) throw err;
          const msg = `Retention stopped for system ${system.name}: ${err.message}`;
          logger.error(`[${localTimestamp()}] Maintenance: ${msg}`);
          errors.push(msg);
          return err.committed;
        });
        totalEventsDeleted += result.deleted_events;
        totalScoresDeleted += result.deleted_scores;
        if (result.deleted_events > 0) {
          systemsCleanedList.push({
            system_id: system.id,
            system_name: system.name,
            retention_days: retentionDays,
            events_deleted: result.deleted_events,
          });

          logger.info(
            `[${localTimestamp()}] Maintenance: ${system.name} — deleted ${result.deleted_events} events ` +
            `and ${result.deleted_scores} scores older than ${retentionDays} days`,
          );
        }
      } catch (err: any) {
        const msg = `Retention cleanup failed for system ${system.name}: ${err.message}`;
        logger.error(`[${localTimestamp()}] Maintenance: ${msg}`);
        errors.push(msg);
      }
    }

    // A system switched back from ES may still have ES-only evidence, even
    // with no timestamp or template link on its old metadata. Without window
    // provenance, absence of PG events cannot establish that it is orphaned.
    // Check ownership in the DELETE snapshot, skipping concurrent switches.
    const pgOnlyOwners = () => db('monitored_systems as s')
      .select('s.id')
      .where(q => q.where('s.event_source', 'postgresql').orWhereNull('s.event_source'))
      .whereNotExists(db('es_event_metadata as m').select(db.raw('1')).whereRaw('m.system_id = s.id'))
      .forShare('s').skipLocked();

    // Deleting a window cascades to meta results, scores and findings.
    try {
      const orphanedWindows = await db('windows')
        .whereIn('system_id', pgOnlyOwners())
        .where('to_ts', '<', new Date(startTime - 60 * 60_000).toISOString())
        .whereNotExists(
          db('events')
            .whereRaw('events.system_id = windows.system_id AND events."timestamp" >= windows.from_ts AND events."timestamp" < windows.to_ts')
            .select(db.raw('1')),
        )
        .del();
      if (orphanedWindows > 0) {
        logger.info(`[${localTimestamp()}] Maintenance: cleaned up ${orphanedWindows} orphaned analysis windows`);
      }
    } catch (err: any) {
      errors.push(`Orphaned windows cleanup failed: ${err.message}`);
    }

    try {
      const orphanedTemplates = await db('message_templates')
        .whereIn('system_id', pgOnlyOwners())
        .whereNotExists(
          db('events')
            .whereRaw('events.template_id = message_templates.id')
            .select(db.raw('1')),
        )
        .del();
      if (orphanedTemplates > 0) {
        logger.info(`[${localTimestamp()}] Maintenance: cleaned up ${orphanedTemplates} orphaned message templates`);
      }
    } catch (err: any) {
      errors.push(`Orphaned template cleanup failed: ${err.message}`);
    }

    // Clean up expired sessions
    try {
      const expiredSessions = await db('sessions')
        .where('expires_at', '<', new Date().toISOString())
        .del();
      if (expiredSessions > 0) {
        logger.info(`[${localTimestamp()}] Maintenance: cleaned up ${expiredSessions} expired sessions`);
      }
    } catch (err: any) {
      // sessions table might not exist yet — ignore
      if (!err.message.includes('does not exist')) {
        errors.push(`Session cleanup failed: ${err.message}`);
      }
    }

    // Clean up old maintenance logs (keep last 100)
    try {
      const oldLogs = await db('maintenance_log')
        .orderBy('started_at', 'desc')
        .offset(100)
        .pluck('id');
      if (oldLogs.length > 0) {
        await db('maintenance_log').whereIn('id', oldLogs).del();
      }
    } catch {
      // maintenance_log table might not exist yet on first run — ignore
    }

  } catch (err: any) {
    const msg = `Data retention cleanup failed: ${err.message}`;
    logger.error(`[${localTimestamp()}] Maintenance: ${msg}`);
    errors.push(msg);
  }

  // ── 2. VACUUM ANALYZE ─────────────────────────────────────
  try {
    // VACUUM cannot run inside a transaction, so use raw queries
    const tables = ['events', 'event_scores', 'effective_scores', 'message_templates', 'findings', 'meta_results', 'windows'];
    for (const table of tables) {
      try {
        await db.raw(`VACUUM ANALYZE ${table}`);
      } catch (err: any) {
        // Some tables might not exist — that's OK
        if (!err.message.includes('does not exist')) {
          errors.push(`VACUUM ANALYZE ${table} failed: ${err.message}`);
        }
      }
    }
    vacuumRan = true;
    logger.info(`[${localTimestamp()}] Maintenance: VACUUM ANALYZE completed`);
  } catch (err: any) {
    const msg = `VACUUM ANALYZE failed: ${err.message}`;
    logger.error(`[${localTimestamp()}] Maintenance: ${msg}`);
    errors.push(msg);
  }

  // Give VACUUM a chance to reclaim pages before proving a leaf is empty.
  if (partitioned && errors.length === 0) {
    try {
      await dropEmptyExpiredPartitions(db, new Date(startTime - config.default_retention_days * 86_400_000));
    } catch (err: any) {
      errors.push(`Empty partition cleanup failed: ${err.message}`);
    }
  }

  // Index rebuilds require a separate, targeted operation. Never retry
  // a cancelled concurrent rebuild as a blocking command on this path.

  // ── 3. Ask AI history ───────────────────────────────────────
  let ragHistoryDeleted: number | undefined;
  try {
    ragHistoryDeleted = await expireRagHistory(db);
  } catch {
    // A database exception may include part of a private question or answer.
    errors.push('Ask AI history cleanup failed.');
  }

  // ── 4. Scheduled Backup ─────────────────────────────────────
  try {
    const backup = await runScheduledBackup(db);
    if (backup && !backup.success) errors.push(`Scheduled backup failed: ${backup.error}`);
  } catch (err: any) {
    const msg = `Backup step failed: ${err.message}`;
    logger.error(`[${localTimestamp()}] Maintenance: ${msg}`);
    errors.push(msg);
  }

  // ── 5. Log the run ────────────────────────────────────────
  const finished_at = new Date().toISOString();
  const duration_ms = Date.now() - startTime;

  const result: MaintenanceRunResult = {
    started_at,
    finished_at,
    duration_ms,
    events_deleted: totalEventsDeleted,
    event_scores_deleted: totalScoresDeleted,
    systems_cleaned: systemsCleanedList,
    vacuum_ran: vacuumRan,
    reindex_ran: false,
    errors,
  };

  try {
    await db('maintenance_log').insert({
      started_at,
      finished_at,
      duration_ms,
      events_deleted: totalEventsDeleted,
      event_scores_deleted: totalScoresDeleted,
      details: JSON.stringify({ ...result, rag_history_deleted: ragHistoryDeleted }),
      status: errors.length > 0 ? 'completed_with_errors' : 'success',
    });
  } catch {
    // maintenance_log table might not exist on first run
    logger.warn(`[${localTimestamp()}] Maintenance: could not log run to maintenance_log table`);
  }

  logger.info(
    `[${localTimestamp()}] Maintenance: completed in ${duration_ms}ms — ` +
    `${totalEventsDeleted} events deleted, ${totalScoresDeleted} scores deleted, ` +
    `${errors.length} error(s)`,
  );

  return result;
}

// ── Scheduler ──────────────────────────────────────────────────

export function startMaintenanceScheduler(
  db: Knex,
  intervalMs: number = 6 * 60 * 60 * 1000, // default 6 hours
): { stop: () => void } {
  let running = false;

  const timer = setInterval(async () => {
    if (running) {
      logger.info(`[${localTimestamp()}] Maintenance: previous run still in progress, skipping.`);
      return;
    }
    running = true;
    try {
      // Re-read interval from config each time (user may have changed it via UI)
      const config = await loadMaintenanceConfig(db);
      // Only run if enough time has passed since last run
      try {
        const lastRun = await db('maintenance_log')
          .orderBy('started_at', 'desc')
          .first('started_at');
        if (lastRun) {
          const lastRunTime = new Date(lastRun.started_at).getTime();
          const minInterval = config.maintenance_interval_hours * 60 * 60 * 1000;
          if (Date.now() - lastRunTime < minInterval) {
            return; // Not enough time has passed
          }
        }
      } catch {
        // maintenance_log might not exist yet — proceed with the run
      }

      await runMaintenance(db);
    } catch (err) {
      logger.error(`[${localTimestamp()}] Maintenance scheduler error:`, err);
    } finally {
      running = false;
    }
  }, intervalMs);

  logger.info(`[${localTimestamp()}] Maintenance scheduler started (check interval=${intervalMs}ms).`);

  return {
    stop: () => {
      clearInterval(timer);
      logger.info(`[${localTimestamp()}] Maintenance scheduler stopped.`);
    },
  };
}
