import type { Knex } from 'knex';
import { localTimestamp } from '../../config/index.js';
import { logger } from '../../config/logger.js';
import { identify, coverage, commitSuggestion, canAutoAccept, systemGroupKey } from './selection.js';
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

export function systemConfig(raw: Partial<DiscoveryConfig> = {}):DiscoveryConfig {
  const cfg = { ...DISCOVERY_DEFAULTS, ...raw };
  // A previous permission to create program-specific rules cannot imply
  // permission to create a whole host automatically.
  if (cfg.split_by_program) cfg.auto_accept = false;
  return { ...cfg, split_by_program:false };
}

export async function loadDiscoveryConfig(db: Knex): Promise<DiscoveryConfig> {
  try {
    const row = await db('app_config').where({ key: 'discovery_config' }).first('value');
    if (!row) return { ...DISCOVERY_DEFAULTS };
    const raw = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
    return systemConfig(raw);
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

function generateSuggestedName(host: string | null, ip: string | null): string {
  if (!host || host === ip) return 'Host ' + (ip ?? host);
  return host.replace(/\.(?:localdomain|local|internal|home)$/i,'') || host;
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
  event_count: number;
  first_seen: string;
  last_seen: string;
  shared_ip:boolean;
  repeated_name:boolean;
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
  // Group by the complete sender first. Host-only rules must not capture
  // different hosts with the same name and IP-only rules must not capture
  // unrelated senders on a relay. Numeric process IDs and NILVALUE by
  // themselves are not evidence of a host (misaligned legacy headers).
  const { rows } = await db.raw(`
    WITH pairs AS (
      SELECT min(host) AS host, lower(host) AS machine, source_ip, COUNT(*)::int AS event_count,
        MIN(received_at) AS first_seen, MAX(received_at) AS last_seen,
        bool_or(observed IS NULL OR observed !~ '^([0-9]+|-)$') AS credible,
        (array_agg(DISTINCT observed ORDER BY observed) FILTER (WHERE observed !~ '^([0-9]+|-)$'))[1:30] AS programs
      FROM (
        SELECT NULLIF(btrim(host),'') AS host, NULLIF(btrim(source_ip),'') AS source_ip,
          NULLIF(btrim(program),'') AS observed, received_at FROM discovery_buffer
      ) b GROUP BY lower(host),source_ip
    ), identities AS (
      SELECT *, count(*) OVER (PARTITION BY source_ip)>1 AS shared_ip,
        count(*) OVER (PARTITION BY machine)>1 AS repeated_name FROM pairs
    )
    SELECT * FROM identities WHERE credible AND event_count >= ?
  `,[cfg.min_events_threshold]);
  let groups: BufferGroup[] = rows.filter((r:BufferGroup) =>
    (cfg.group_by_host ? !!r.host : !r.shared_ip) &&
    (cfg.group_by_ip ? !!r.source_ip : !r.repeated_name) &&
    !(r.shared_ip && r.host===r.source_ip));
  const keep:string[] = [];
  const decisions=await db('discovery_suggestions').where('status','dismissed')
    .andWhere(q=>q.whereNull('dismissed_until').orWhere('dismissed_until','>',new Date()))
    .select('host_pattern','ip_pattern');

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
    const candidate = { host_pattern: cfg.group_by_host ? g.host : null,
      ip_pattern: cfg.group_by_ip ? g.source_ip : null, program_patterns: g.programs ?? [] };
    const identity = identify(candidate, false);
    if (!identity) continue;
    const key = systemGroupKey(identity.host,identity.ip);
    const match = coverage(identity, sources);
    if (match.covered || decisions.some(d=>(d.host_pattern || d.ip_pattern) &&
        (!d.host_pattern || d.host_pattern.toLowerCase()===g.host?.toLowerCase()) &&
        (!d.ip_pattern || d.ip_pattern===g.source_ip))) {
      suppressed++;
      continue;
    }
    keep.push(key);
    const samples = await db('discovery_buffer').where({source_ip:g.source_ip})
      .modify(q=>{if (g.host) q.whereRaw('lower(host)=lower(?)',[g.host]); else q.whereNull('host');})
      .whereNotNull('message_sample').orderBy('received_at', 'desc').limit(5).pluck('message_sample');
    const name = Array.from(generateSuggestedName(identity.host,identity.ip)).slice(0,255).join('');
    const fields = {
      program_patterns: JSON.stringify(identity.programs), sample_messages: JSON.stringify(samples),
      event_count: g.event_count, last_seen_at: g.last_seen, updated_at: now,
    };
    const existing = await db('discovery_suggestions').where({ group_key: key }).first();
    if (existing?.status === 'dismissed' && (!existing.dismissed_until || new Date(existing.dismissed_until) > new Date())) continue;
    let saved;
    if (existing) {
      if (!['pending','dismissed','superseded'].includes(existing.status)) continue;
      [saved] = await db('discovery_suggestions').where({ id: existing.id, status: existing.status })
        .update({ ...fields, status: 'pending', dismissed_until: null }).returning('*');
      if (saved) updated++;
    } else {
      [saved] = await db('discovery_suggestions').insert({
        ...fields, group_key: key, suggested_name: name, host_pattern: identity.host,
        ip_pattern: identity.ip, first_seen_at: g.first_seen, status: 'pending', created_at: now,
      }).onConflict('group_key').ignore().returning('*');
      if (saved) created++;
    }
    if (saved && cfg.auto_accept === true && accepted < 10 && !g.shared_ip && !match.overlap && canAutoAccept(identity)) {
      const added = await commitSuggestion(db, saved, identity, name, undefined, true);
      if (!added) continue;
      accepted++;
      sources.push({ selector: identity.selector, priority: 50 });
      await writeAuditLog(db, { actor: 'discovery', action: 'discovery_auto_accept', resource_type: 'monitored_system',
        resource_id: added.systemId, details: { suggestion_id: saved.id } });
    }
  }

  // Keep past decisions and the legacy evidence for review. Never touch
  // concurrent approvals or a newer refresh from another scheduler.
  await db('discovery_suggestions').where({status:'pending'})
    .whereRaw('NOT (group_key = ANY(?::text[]))',[keep])
    .andWhere(q=>q.whereNull('updated_at').orWhere('updated_at','<=',now))
    .update({status:'superseded',updated_at:now});
  if (created > 0 || updated > 0 || suppressed > 0) {
    logger.info(
      `[${localTimestamp()}] Discovery grouping: ${created} new, ${updated} updated, ${suppressed} suppressed (already covered)`,
    );
  }

  return { created, updated, purged, suppressed };
}
