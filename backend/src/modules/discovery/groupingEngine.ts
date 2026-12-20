import type { Knex } from 'knex';
import crypto from 'crypto';
import { localTimestamp } from '../../config/index.js';
import { logger } from '../../config/logger.js';
import { identify, coverage, commitSuggestion, canAutoAccept } from './selection.js';
import { localSourceRules } from '../ingest/sourceMatch.js';
import { writeAuditLog } from '../../middleware/audit.js';

export interface DiscoveryConfig {
  enabled: boolean;
  group_by_host: boolean;
  group_by_ip: boolean;
  split_by_program: boolean;
  min_events_threshold: number;
  min_rate_per_hour: number;
  buffer_ttl_hours: number;
  auto_accept: boolean;
  ignore_patterns: string[];
}

export const DISCOVERY_DEFAULTS: DiscoveryConfig = {
  enabled: true,
  group_by_host: true,
  group_by_ip: true,
  split_by_program: false,
  min_events_threshold: 10,
  min_rate_per_hour: 3,
  buffer_ttl_hours: 72,
  auto_accept: false,
  ignore_patterns: [],
};

export async function loadDiscoveryConfig(db: Knex): Promise<DiscoveryConfig> {
  try {
    const row = await db('app_config').where({ key: 'discovery_config' }).first('value');
    if (!row) return { ...DISCOVERY_DEFAULTS };
    const raw = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
    return { ...DISCOVERY_DEFAULTS, ...(raw as Partial<DiscoveryConfig>) };
  } catch {
    return { ...DISCOVERY_DEFAULTS };
  }
}

/** Purge discovery_buffer entries older than the configured TTL. */
export async function purgeDiscoveryBuffer(db: Knex, ttlHours: number): Promise<number> {
  const cutoff = new Date(Date.now() - ttlHours * 3600_000).toISOString();
  const result = await db('discovery_buffer').where('received_at', '<', cutoff).del();
  return typeof result === 'number' ? result : 0;
}

/** Generate a friendly system name from host/ip/program. */
function generateSuggestedName(host: string | null, ip: string | null, program: string | null): string {
  let name = '';
  if (host && host !== ip) {
    name = host
      .replace(/\.localdomain$/i, '')
      .replace(/\.local$/i, '')
      .replace(/\.internal$/i, '')
      .replace(/\.home$/i, '');
  } else if (ip) {
    name = `Host ${ip}`;
  } else {
    name = 'Unknown Source';
  }

  if (program) {
    name += ` / ${program}`;
  }
  return name;
}

/** Compute group key hash for dedup. */
function computeGroupKey(host: string | null, ip: string | null, program: string | null): string {
  const canonical = `${host ?? ''}|${ip ?? ''}|${program ?? ''}`.toLowerCase();
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

/** Check if a value matches any of the ignore patterns. */
function matchesIgnorePatterns(value: string | null, patterns: string[]): boolean {
  if (!value || patterns.length === 0) return false;
  for (const pat of patterns) {
    try {
      if (new RegExp(pat, 'i').test(value)) return true;
    } catch { /* invalid regex, skip */ }
  }
  return false;
}

interface BufferGroup {
  host: string | null;
  source_ip: string | null;
  program: string | null;
  event_count: number;
  first_seen: string;
  last_seen: string;
  sample_messages: string[];
  programs: string[];
}

/**
 * Run the discovery grouping engine.
 * Aggregates discovery_buffer into discovery_suggestions.
 */
export async function runGroupingEngine(db: Knex): Promise<{ created: number; updated: number; purged: number; suppressed: number }> {
  const cfg = await loadDiscoveryConfig(db);
  if (!cfg.enabled) return { created: 0, updated: 0, purged: 0, suppressed: 0 };

  // 1. Purge old buffer entries
  const purged = await purgeDiscoveryBuffer(db, cfg.buffer_ttl_hours);
  if (purged > 0) {
    logger.debug(`[${localTimestamp()}] Discovery: purged ${purged} expired buffer entries`);
  }

  if (!cfg.group_by_host && !cfg.group_by_ip) return { created: 0, updated: 0, purged, suppressed: 0 };
  // Keep the joint identity when both dimensions are enabled. Numeric PROCIDs
  // change at every restart, so they never partition the buffer or bind a rule.
  const stable = "CASE WHEN btrim(program) !~ '^([0-9]+|-)$' THEN NULLIF(btrim(program),'') END";
  const { rows } = await db.raw(`
    WITH base AS (
      SELECT ${cfg.group_by_host ? "NULLIF(btrim(host),'')" : 'NULL::text'} AS host,
             ${cfg.group_by_ip ? "NULLIF(btrim(source_ip),'')" : 'NULL::text'} AS source_ip,
             ${stable} AS observed, received_at FROM discovery_buffer
    )
    SELECT host, source_ip, ${cfg.split_by_program ? 'observed' : 'NULL::text'} AS program,
           COUNT(*)::int AS event_count, MIN(received_at) AS first_seen, MAX(received_at) AS last_seen,
           (array_agg(DISTINCT observed) FILTER (WHERE observed IS NOT NULL))[1:30] AS programs
    FROM base WHERE host IS NOT NULL OR source_ip IS NOT NULL
    GROUP BY host, source_ip${cfg.split_by_program ? ', observed' : ''}
    HAVING COUNT(*) >= ?
  `, [cfg.min_events_threshold]);
  let groups: BufferGroup[] = rows.map((r: BufferGroup) => ({ ...r, programs: r.programs ?? [], sample_messages: [] }));

  // 3. Filter by ignore patterns and rate
  groups = groups.filter(g => {
    if (matchesIgnorePatterns(g.host, cfg.ignore_patterns)) return false;
    if (matchesIgnorePatterns(g.source_ip, cfg.ignore_patterns)) return false;

    if (cfg.min_rate_per_hour > 0 && g.first_seen && g.last_seen) {
      const durationHours = Math.max(1, (new Date(g.last_seen).getTime() - new Date(g.first_seen).getTime()) / 3600_000);
      const rate = g.event_count / durationHours;
      if (rate < cfg.min_rate_per_hour) return false;
    }
    return true;
  });

  const sources = await localSourceRules(db).select('selector', 'priority');
  let accepted = 0;

  // 6. Upsert into discovery_suggestions (skip groups already covered)
  let created = 0;
  let updated = 0;
  let suppressed = 0;
  const now = new Date().toISOString();

  for (const g of groups) {
    const candidate = { host_pattern: g.host, ip_pattern: g.source_ip, program_patterns: g.programs };
    const identity = identify(candidate, cfg.split_by_program);
    if (!identity) continue;
    const key = computeGroupKey(g.host, g.source_ip, g.program);
    const match = coverage(identity, sources);
    if (match.covered) {
      // Let TTL purge the buffer. Deleting by host/IP would lose unrelated programs.
      await db('discovery_suggestions').where({ group_key: key, status: 'pending' }).del();
      suppressed++;
      continue;
    }
    const samples = await db('discovery_buffer').where(identity.fields)
      .whereNotNull('message_sample').orderBy('received_at', 'desc').limit(5).pluck('message_sample');
    const name = Array.from(generateSuggestedName(g.host, g.source_ip, g.program)).slice(0,255).join('');
    const fields = {
      program_patterns: JSON.stringify(identity.programs), sample_messages: JSON.stringify(samples),
      event_count: g.event_count, last_seen_at: g.last_seen, updated_at: now,
    };
    const existing = await db('discovery_suggestions').where({ group_key: key }).first();
    if (existing?.status === 'dismissed' && (!existing.dismissed_until || new Date(existing.dismissed_until) > new Date())) continue;
    let saved;
    if (existing) {
      if (!['pending','dismissed'].includes(existing.status)) continue;
      [saved] = await db('discovery_suggestions').where({ id: existing.id, status: existing.status })
        .update({ ...fields, status: 'pending', dismissed_until: null }).returning('*');
      if (saved) updated++;
    } else {
      [saved] = await db('discovery_suggestions').insert({
        ...fields, group_key: key, suggested_name: name, host_pattern: g.host,
        ip_pattern: g.source_ip, first_seen_at: g.first_seen, status: 'pending', created_at: now,
      }).onConflict('group_key').ignore().returning('*');
      if (saved) created++;
    }
    if (saved && cfg.auto_accept === true && accepted < 10 && !match.overlap && canAutoAccept(identity)) {
      const added = await commitSuggestion(db, saved, identity, name, undefined, true);
      if (!added) continue;
      accepted++;
      sources.push({ selector: identity.selector, priority: 50 });
      await writeAuditLog(db, { actor: 'discovery', action: 'discovery_auto_accept', resource_type: 'monitored_system',
        resource_id: added.systemId, details: { suggestion_id: saved.id } });
    }
  }

  if (created > 0 || updated > 0 || suppressed > 0) {
    logger.info(
      `[${localTimestamp()}] Discovery grouping: ${created} new, ${updated} updated, ${suppressed} suppressed (already covered)`,
    );
  }

  return { created, updated, purged, suppressed };
}
