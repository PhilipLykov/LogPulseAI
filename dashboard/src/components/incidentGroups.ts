import type { DashboardSystem, Incident, IncidentFeed, IncidentGroup } from '../api';

const validId = (id: string) => typeof id === 'string' &&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
const validTime = (at: string) => typeof at === 'string' && Number.isFinite(Date.parse(at));

export interface Combined extends IncidentGroup {
  level: 'review'|'action';
  cause?: Incident;
}

// A missing member, conflicting role, or shared witness can invalidate a
// choice of cause. Do not let an invalid proposal consume a valid base row.
export function incidentGroups(
  data: IncidentFeed | undefined, systems: Map<string,DashboardSystem>, byId: Map<string,Incident>,
): { groups: Combined[]; claimed: Set<string>; notice?: string } {
  const empty = { groups: [], claimed: new Set<string>() };
  if (!data || data.correlation_status === undefined && data.groups === undefined) return empty;
  const fallback = { ...empty, notice: 'Cross-system links could not be verified. Showing individual incidents.' };
  if (data.correlation_status === 'partial') {
    return { ...empty, notice: 'Only part of the evidence was available. Showing individual incidents.' };
  }
  if (data.correlation_status !== 'ready' || !Array.isArray(data.groups) || byId.size !== data.incidents.length) return fallback;
  if (!data.groups.length) return empty;
  const owners = new Map<string, string | null>();
  for (const row of data.incidents) {
    for (const ref of row.evidence) owners.set(ref, owners.has(ref) ? null : row.id);
  }
  const claimed = new Set<string>();
  const seenGroups = new Set<string>();
  const witnesses = new Set<string>();
  const groups: Combined[] = [];
  for (const group of data.groups) {
    if (!group || (group.confirmed !== undefined && typeof group.confirmed !== 'boolean') ||
        (group.confirmed && group.basis !== 'dependency') || !validId(group.id) || seenGroups.has(group.id) || byId.has(group.id) ||
        !validTime(group.first_seen) || !validTime(group.last_seen) || Date.parse(group.first_seen)>Date.parse(group.last_seen) ||
        typeof group.reason !== 'string' || !group.reason.trim() ||
        !Number.isSafeInteger(group.observations) || group.observations < 1 ||
        !Array.isArray(group.systems) || group.systems.length < 2) return fallback;
    seenGroups.add(group.id);
    const members = new Set<string>();
    let cause: Incident | undefined;
    let level: Combined['level'] = 'review';
    for (const member of group.systems) {
      if (!member || !validId(member.system_id) || !systems.has(member.system_id) || members.has(member.system_id) ||
          !Array.isArray(member.incident_ids) || !Array.isArray(member.evidence) || !member.evidence.length || member.evidence.length>50) return fallback;
      members.add(member.system_id);
      if (group.basis === 'mirror') {
        if (group.cause_system_id !== null || member.role !== 'observer' || group.systems.length !== 2 ||
            (group.http_status !== undefined && !/^5\d\d$/.test(String(group.http_status)))) return fallback;
      } else if (group.basis === 'dependency') {
        if (!member.incident_ids.length || member.role !== (member.system_id === group.cause_system_id ? 'cause' : 'affected')) return fallback;
      } else return fallback;
      const membership = new Set(member.incident_ids);
      for (const id of member.evidence) {
        const owner = owners.get(id);
        if (!validId(id) || witnesses.has(id) || owner === null ||
            (owner !== undefined && !membership.has(owner))) return fallback;
        witnesses.add(id);
      }
      const covered = new Set<string>();
      for (const id of member.incident_ids) {
        const row = byId.get(id);
        if (!validId(id) || claimed.has(id) || !row || row.system_id !== member.system_id ||
            row.level === 'history' || row.state !== 'open') return fallback;
        if (row.level !== (member.role==='cause'?'action':'review')) return fallback;
        if (group.basis === 'dependency') {
          if (!row.evidence.length) return fallback;
          for (const ref of row.evidence) {
            if (!member.evidence.includes(ref) || covered.has(ref)) return fallback;
            covered.add(ref);
          }
        }
        claimed.add(id);
        if (row.level === 'action') level = 'action';
        if (member.role === 'cause' && row.level === 'action') {
          if (cause) return fallback;
          cause = row;
        }
      }
      // Only an endpoint report may be supported by additional failed calls.
      if (group.basis === 'dependency' && member.evidence.length !== covered.size) {
        if (member.role !== 'affected' || member.incident_ids.length !== 1 ||
            byId.get(member.incident_ids[0])?.kind !== 'availability' ||
            member.evidence.length !== 2 * covered.size) return fallback;
      }
    }
    if (group.basis === 'dependency' && !cause) return fallback;
    groups.push({ ...group, cause, level, systems: [...group.systems].sort((a,b) =>
      Number(b.role === 'cause') - Number(a.role === 'cause')) });
  }
  return { groups, claimed };
}
