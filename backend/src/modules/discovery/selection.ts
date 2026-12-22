import type { Knex } from 'knex';
import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { matchesSourceValue } from '../ingest/selectorValue.js';
import { invalidateSourceCache, localSourceRules } from '../ingest/sourceMatch.js';

// Previous keys could name a single program or a shifted syslog header.
// Never widen such a suggestion on acceptance, even from a stale browser.
export const SYSTEM_KEY_PREFIX = 'system-v1:';
export function systemGroupKey(host:string|null, ip:string|null) {
  return SYSTEM_KEY_PREFIX + createHash('sha256').update(JSON.stringify([host?.toLowerCase() ?? null,ip])).digest('hex');
}

type Candidate = { host_pattern?: string | null; ip_pattern?: string | null; program_patterns: unknown };
export function identify(s: Candidate, split: boolean) {
  const host = s.host_pattern?.trim() || null;
  const ip = s.ip_pattern?.trim() || null;
  if ((!host && !ip) || (ip && !isIP(ip)) || (host && /^(?:-|unknown|localhost|\d+|\*|\.\*)$/i.test(host) && !ip)) return null;
  if (host && !isIP(host) && (!/^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(host) ||
      /^(?:localhost|unknown|undefined|null|[\d.]+)$/i.test(host))) return null;
  const raw = typeof s.program_patterns === 'string' ? JSON.parse(s.program_patterns) : s.program_patterns;
  const programs = Array.isArray(raw) ? raw.filter((p): p is string =>
    typeof p === 'string' && !!p.trim() && !/^(?:-|\d+)$|\[\d+\]$/.test(p.trim())) : [];
  if (split && programs.length !== 1) return null;
  const exact = (v: string) => '^' + v.replace(/[.*+?$^{}()|[\]\\]/g, '\\$&') + '$';
  const fields: Record<string,string> = {};
  if (host) fields.host = host;
  if (ip) fields.source_ip = ip;
  if (split) fields.program = programs[0];
  const selector = Object.fromEntries(Object.entries(fields).map(([key,v]) => [key, exact(v)]));
  if (Object.values(selector).some(v => v.length > 512)) return null;
  return { host, ip, programs, selector, fields };
}

type Identity = NonNullable<ReturnType<typeof identify>>;
export function canAutoAccept(identity: Identity) {
  const { host, ip } = identity;
  return !!host && !!ip && !/^(?:localhost|unknown|-|\d+)$/i.test(host)
    && !/^(?:127\.|0\.|::1$|::$|::ffff:127\.)/i.test(ip);
}

const wildcards = new Set(['.*', '^.*$', '.+', '^.+$']);

// Match sourceMatch.ts: empty groups cannot route an event. A source is
// fallback only when every usable OR branch consists entirely of wildcards.
function sourceGroups(selector: unknown) {
  if (typeof selector === 'string') {
    try { selector = JSON.parse(selector); } catch { return []; }
  }
  const groups = Array.isArray(selector) ? selector : [selector];
  return groups.map(group => group && typeof group === 'object'
    ? Object.entries(group).filter(([, value]) => value !== undefined && value !== '')
    : []).filter(entries => entries.length > 0);
}

// A selector can use any normalized or raw field. A new source binds only
// identity.fields, so an unknown condition (even by itself) may match future
// events. Keep the suggestion pending unless a bound field rules it out.
export function coverage(identity: Identity, rows: {selector: unknown; priority: number}[]) {
  let overlap = false;
  let fallback = Infinity;
  for (const row of rows) {
    const groups = sourceGroups(row.selector);
    if (!groups.length) continue;
    if (groups.every(entries => entries.every(([, pattern]) => wildcards.has(String(pattern))))) {
      fallback = Math.min(fallback, row.priority);
      continue;
    }
    for (const entries of groups) {
      let guaranteed = true;
      const possible = entries.every(([key, pattern]) => {
        if (Object.hasOwn(identity.fields, key)) {
          return matchesSourceValue(key, String(pattern), identity.fields[key]);
        }
        // In a constrained rule only unanchored .* is guaranteed for both
        // missing fields and arbitrary present values (empty or multiline).
        if (pattern !== '.*') guaranteed = false;
        return true;
      });
      if (!possible) continue;
      const ownedService = !identity.fields.program && entries.some(([key,pattern]) =>
        key === 'host' && typeof pattern === 'string' && pattern.toLowerCase()===identity.selector.host?.toLowerCase())
        && entries.some(([key]) => key === 'program' || key === 'service');
      if (guaranteed || ownedService) return { covered: true, overlap: true, fallback };
      overlap = true;
    }
  }
  return { covered: false, overlap, fallback };
}

export async function commitSuggestion(db: Knex, suggestion: Candidate & {id: string; updated_at: unknown},
  identity: Identity, name: string, target?: string, automatic = false) {
  const result = await db.transaction(async trx => {
    // The owner is always locked before a suggestion (also the delete order).
    if (target) {
      const system = await trx('monitored_systems').where({id:target}).forShare().first('event_source');
      if (!system || system.event_source === 'elasticsearch') return null;
    }
    // Serialize concurrent accept / merge / auto-accept, including double clicks.
    const current = await trx('discovery_suggestions').where({ id: suggestion.id, status: 'pending' }).forUpdate().first();
    if (!current || +new Date(current.updated_at) !== +new Date(suggestion.updated_at as string)) return null;
    // Configuration and suggestion can change independently, including
    // while waiting for the owner lock. Rebuild the selector under lock.
    const row = await trx('app_config').where({key:'discovery_config'}).forShare().first('value');
    const config = typeof row?.value === 'string' ? JSON.parse(row.value) : row?.value;
    if (config?.enabled === false || (automatic && (config?.auto_accept !== true ||
        config?.split_by_program === true || !canAutoAccept(identity)))) return null;
    const locked = identify(current,false);
    if (!locked || JSON.stringify(locked.selector) !== JSON.stringify(identity.selector) ||
        current.group_key !== systemGroupKey(locked.host, locked.ip) ||
        (config?.group_by_host ?? true) !== !!locked.host || (config?.group_by_ip ?? true) !== !!locked.ip ||
        !(+new Date(current.last_seen_at) >= Date.now() - (config?.buffer_ttl_hours ?? 72) * 3600_000) ||
        !(current.event_count >= (config?.min_events_threshold ?? 10))) return null;
    const rules = await localSourceRules(trx).select('selector','priority');
    const match = coverage(identity, rules);
    if (match.covered || match.fallback <= 0 || (automatic && match.overlap)) return null;
    // Manual acceptance must also respect existing, narrower routes.
    let priority = Math.min(50,match.fallback-1);
    if (match.overlap) {
      for (const rule of rules) if (coverage(identity,[rule]).overlap) priority = Math.max(priority, rule.priority + 1);
      if (priority >= match.fallback || priority > 2147483647) return null;
    }
    const now = new Date().toISOString();
    const systemId = target ?? randomUUID();
    const sourceId = randomUUID();
    if (!target) await trx('monitored_systems').insert({
      id: systemId, name, description: 'Auto-discovered from ' + (identity.host || identity.ip),
      created_at: now, updated_at: now,
    });
    await trx('log_sources').insert({
      id: sourceId, system_id: systemId, label: name, selector: JSON.stringify(identity.selector),
      priority, created_at: now, updated_at: now,
    });
    await trx('discovery_suggestions').where({ id: suggestion.id }).update({
      status: target ? 'merged' : 'accepted', merge_target_id: systemId, updated_at: now,
    });
    return { systemId, sourceId };
  });
  if (result) invalidateSourceCache();
  return result;
}
