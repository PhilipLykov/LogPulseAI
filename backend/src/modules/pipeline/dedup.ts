import { accountingTemplate, accountingRepresentative, type AccountingPeak } from './numericTemplates.js';
import { undecodableOutput, OUTPUT_NOTICE } from './outputQuality.js';
import { grpcSuccessTemplate } from './grpcTemplate.js';
import { media } from './gatewayMedia.js';
import { isIPv4 } from 'node:net';
import { queueVector } from '../features/vectorStore.js';
import { createHash } from 'node:crypto';
import { v7 as uuidv7 } from 'uuid';
import type { Knex } from 'knex';
import { localTimestamp } from '../../config/index.js';
import { logger } from '../../config/logger.js';

// A scoring pass may outlive a source switch or deletion. Lock once for the
// distinct owners, always before template/event writes, never during an API
// call. The editing and deletion paths take FOR UPDATE on these same rows.
export async function lockScoreOwners(
  trx: Knex, systemIds: string[], esIds?: ReadonlySet<string>,
): Promise<void> {
  const ids = [...new Set(systemIds)];
  if (!ids.length) return;
  const owners = await trx('monitored_systems').whereIn('id', ids)
    .orderBy('id').select('id', 'event_source').forKeyShare();
  if (owners.length !== ids.length || owners.some(row =>
      (row.event_source ?? 'postgresql') !== (esIds?.has(row.id) ? 'elasticsearch' : 'postgresql'))) {
    throw new Error('Event ownership or status changed');
  }
}

export interface TemplateEvent {
  id: string;
  system_id: string;
  message: string;
  timestamp?: string;
  access_on_time?: boolean;
  log_source_id?: string | null;
  severity?: string | null;
  host?: string | null;
  facility?: string | null;
  connector_id?: string | null;
  program?: string | null;
  service?: string | null;
  source_ip?: string | null;
}

interface TemplateGroup {
  patternHash: string;
  templateText: string;
  events: TemplateEvent[];
  accounting?: boolean;
  exactDuration?: boolean;
}

/**
 * Only known volatile identifiers are safe to forget. Keep HTTP codes, signed and
 * decimal measurements, ports, counts, paths and quoted outcomes in the key.
 * Replacing every number or quoted substring makes assessment order-dependent.
 */
function parameterizeMessage(msg: string, normalizeSql: boolean): string {
  // Apply the existing anchored rules to the payload when a forwarder kept
  // a known local syslog header. Keep the logger and framing in the key.
  const header = /^(?:- - )?systemd(?:-logind)?(?:\[\d{1,10}\])?: (?=session-|(?:Started|Starting|Stopped|Stopping|New|Removed|Session) )/.exec(msg)?.[0]
    ?? /^(?:- - )?sshd(?:-session)?(?:\[\d{1,10}\])?: (?=Accepted |Disconnected from user |Received disconnect from )/.exec(msg)?.[0]
    ?? '';
  let result = msg.slice(header.length)
    // A clock in the log header is volatile. A deadline in the payload is evidence.
    .replace(/^((?:- - )?(?:\[|time=")?)\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?(?=[\s\]"]|$)/, '$1<TIME>')
    // Preserve subjects, tenants, service instances and dates. The dedicated
    // GET /camera-media route has a separate, verified aggregate in summaries.
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      (id: string, offset: number, text: string) => {
        const before = text.slice(Math.max(0, offset-80), offset);
        if (/(?:^|[\s,{])"?(?:request|req|trace|span)[_-]?id"?\s*[:=]\s*"?$/i.test(before)) return '<UUID>';
        // Require the complete, redacted gateway message, not merely a URL.
        if (offset <= 96 && media(text)) return '<UUID>';
        return id;
      })
    // Only canonical non-zero trace/span IDs in JSON fields. Never replace
    // arbitrary quoted values, invalid IDs or numeric application fields.
    .replace(/([,{]\s*"trace[_-]?id"\s*:\s*)"(?!0{32}")[a-f0-9]{32}"(?=\s*[,}])/gi, '$1<TRACE_ID>')
    .replace(/([,{]\s*"span[_-]?id"\s*:\s*)"(?!0{16}")[a-f0-9]{16}"(?=\s*[,}])/gi, '$1<SPAN_ID>')
    .replace(/\b((?:request[_-]?id|req[_-]?id|trace[_-]?id|span[_-]?id|pid)\s*[:=]\s*)[0-9a-f-]+\b/gi, '$1<ID>')
    .replace(/^([A-Za-z0-9_.-]+)\[\d+\]:/gm, '$1[<PID>]:')
    .replace(/^(- - \(?[\w.-]+\)?)\[\d+\]:(?= pam_unix\([\w.-]+:session\): session (?:opened|closed) for user )/, '$1[<PID>]:')
    .replace(/^(\([\w-]+\))\[\d+\]:/, '$1[<PID>]:')
    .replace(/^(<TIME> [A-Z]{2,6} )\[\d+\](?= [^ \n]+@[^ \n]+ )/, '$1[<PID>]')
    .replace(/^(- - \uFEFF)\[\d+\]:/, '$1[<TICK>]:')
    .replace(/^(?:- - )?[\w@.\\:-]+\.service: Scheduled restart job, restart counter is at (\d+)\.$/,
      (line: string, count: string) => {
        // Preserve the first three restarts and escalating orders of magnitude.
        if (Number(count) <= 3) return line;
        return line.replace(/\d+\.$/, '<restart:' + count.length + ' digits>.');
      })
    // logind has both numeric and c-prefixed session IDs. Keep those
    // namespaces distinct, preserve the user, and require matching IDs
    // when systemd repeats the session number in its description.
    .replace(/^((?:- - )?(?:Started|Starting|Stopped|Stopping) session-)(c?)(\d+)(\.scope - Session )\2\3(?= of [Uu]ser )/,
      '$1$2<SESSION>$4$2<SESSION>')
    .replace(/^((?:- - )?session-c)\d+(?=\.scope: Deactivated successfully\.$)/, '$1<SESSION>')
    .replace(/^((?:- - )?New session c)\d+(?= of [Uu]ser )/, '$1<SESSION>')
    .replace(/^((?:- - )?Removed session c)\d+(?=\.?$)/, '$1<SESSION>')
    .replace(/^((?:- - )?Session c)\d+(?= logged out\. Waiting for processes to exit\.$)/, '$1<SESSION>')
    .replace(/^((?:- - )?(?:(?:Started|Starting|Stopped|Stopping) )?)session-\d+\.scope(?=:| - |$)/, '$1session-<SESSION>.scope')
    .replace(/^((?:- - )?(?:Started Session|New session|Removed session)) \d+(?= of [Uu]ser |\.?$)/, '$1 <SESSION>')
    .replace(/^((?:- - )?Session) \d+ logged out\./, '$1 <SESSION> logged out.')
    .replace(/^((?:- - )?(?:Accepted (?:publickey|password) for \S+ from|Disconnected from user \S+|Received disconnect from) [0-9a-f.:]+ port )(\d{4,5})\b/i,
      (line: string, prefix: string, port: string) =>
        Number(port) >= 1024 && Number(port) <= 65535 ? prefix + '<CLIENT_PORT>' : line);
  // Restrict optional SQL normalization to ID predicates. In particular keep
  // statement type, table, status, duration and rows affected.
  if (normalizeSql && /\bSTATEMENT:/i.test(result)) {
    result = result.replace(/\b((?:\w+_)?id\s*=\s*)\d+\b/gi, '$1<ID>');
  }
  return header.replace(/\[\d+\]: /, '[<PID>]: ') + result;
}

// A broker's TCP accept is not an authenticated MQTT session. Retain the
// listener, peer and source identity. Re-sample at least once per UTC hour.
// Require the original broker second and a PostgreSQL source with full fields.
function connectionTemplate(e: TemplateEvent) {
  if (e.program !== 'mosquitto' || e.severity !== 'notice' || !e.log_source_id ||
      !e.host || ['-', 'unknown', 'localhost'].includes(e.host) ||
      !e.source_ip || e.source_ip === '-' || e.facility === undefined ||
      e.connector_id === undefined || !e.timestamp || e.message.length > 96) return;
  const m = /^(\d{10}): New connection from ([\d.]{7,15}):([1-9]\d{4}) on port 1883\.$/.exec(e.message);
  if (!m || !isIPv4(m[2]) || Number(m[3]) < 32768 || Number(m[3]) > 65535 ||
      !/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d(?::?\d\d)?)$/.test(e.timestamp) ||
      Math.floor(Date.parse(e.timestamp) / 1000) !== Number(m[1])) return;
  return { hour: Math.floor(Number(m[1]) / 3600),
    text: '<TIME>: New connection from ' + m[2] + ':<CLIENT_PORT> on port 1883.' };
}

const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

function sourceSecondMatches(timestamp: string, sec: string) {
  // The log is UTC, while the PG session may return local wall time with a
  // short numeric offset. Reject invalid dates before converting to UTC.
  const stamp = /^(\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d)(?:\.\d{1,6})?(?:Z|([+-])(\d\d)(?::?(\d\d))?)$/.exec(timestamp);
  if (!stamp) return;
  const wall = stamp[1].replace(' ', 'T');
  const date = new Date(wall + 'Z');
  const minutes = Number(stamp[4] ?? 0);
  const offset = Number(stamp[3] ?? 0) * 60 + minutes;
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== wall ||
      minutes >= 60 || offset > 14 * 60) return;
  const utc = date.getTime() - (stamp[2] === '-' ? -offset : offset) * 60_000;
  return new Date(utc).toISOString().slice(0, 19) === sec;
}

// Keep the policy wake-up and the per-row gate in lockstep. Long forms
// require enough prompt space for the complete status, agent and user ID.
export function isAccessCandidate(e: Pick<TemplateEvent,'message'|'access_on_time'>, full: boolean) {
  return e.access_on_time === true && (e.message.startsWith('127.0.0.1 - - [') ||
    (full && ((e.message.startsWith('time="') && e.message.includes(' name=ca path=/health ')) ||
      e.message.includes('"POST /api/v1/cameras/') || e.message.includes('"DELETE /api/v1/camera-sessions/'))));
}

// This is a score-cache key, never a health verdict. Re-sample every UTC
// hour and for every CLI version. Only forget matching sub-ms measurements,
// a v4 request ID and two identical clocks verified against the event.
const probeRoute = ' method=GET name=ca path=/health protocol=HTTP/2.0 referer= remote-address=127.0.0.1 request-id=';
function smallstepTemplate(message: string, timestamp: string) {
  const header = /^time="(20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d)Z" level=info duration="(0|[1-9]\d{0,2})(?:\.(\d{1,3}))?µs" duration-ns=([1-9]\d{0,5}) fields\.time="\1Z"/.exec(message);
  if (!header || !message.startsWith(probeRoute,header[0].length)) return;
  const tail = message.slice(header[0].length + probeRoute.length);
  const client = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}( size=16 status=200 user-agent="Smallstep CLI\/\d{1,3}\.\d{1,3}\.\d{1,3} \(linux\/amd64\)" user-id=)$/.exec(tail);
  if (!client) return;
  const [,sec,whole,fraction,ns] = header;
  if (Number(whole) * 1000 + Number((fraction ?? '').padEnd(3,'0')) !== Number(ns) ||
      !sourceSecondMatches(timestamp,sec)) return;
  return { kind:'smallstep-health-v1', hour:sec.slice(0,13),
    text:'time="<TIME>" level=info duration="<SUB_MS>" duration-ns=<SUB_MS> fields.time="<TIME>"' +
      probeRoute + '<UUID>' + client[1] };
}

// Match only the exact access-log results below. Score a real representative and retain
// the peer and result; allow only the explicitly documented substitutions.
function accessTemplate(e: TemplateEvent, allowSession: boolean) {
  if (e.access_on_time !== true || e.severity !== 'info' || !e.log_source_id ||
      !e.host?.trim() || /^(?:unknown|localhost|-)$/i.test(e.host) ||
      !e.source_ip || !isIPv4(e.source_ip) || !e.facility || e.facility === '-' ||
      e.connector_id === undefined || !e.program || !/^[A-Za-z_][\w.-]{0,47}$/.test(e.program) ||
      !e.timestamp || e.message.length > 512) return;
  if (allowSession && e.message.startsWith('time="') && e.facility === 'daemon' && /step[-_.]ca(?:[-_.]|$)/.test(e.program))
    return smallstepTemplate(e.message, e.timestamp);
  const m = /^([\d.]{7,15}) - - \[(\d\d)\/([A-Z][a-z]{2})\/(20\d\d):(\d\d:\d\d:\d\d) \+0000\] (.+)$/.exec(e.message);
  if (!m) return;
  const [, peer, day, mon, year, clock, result] = m;
  const loopback = peer === '127.0.0.1';
  if (loopback) {
    if (!/^"GET \/ HTTP\/1\.1" 200 [1-9]\d{0,8} "-" "Wget"$/.test(result)) return;
  } else {
    if (!allowSession || !isIPv4(peer) || !/^(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./.test(peer)) return;
    // A successful, empty session close may repeat for a client in one
    // second. Keep that second, peer, referrer and agent. Never suppress it.
    // No other DELETE, query string, result, response size or credentials.
    if (!/^"DELETE \/api\/v1\/camera-sessions\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12} HTTP\/1\.1" 204 0 "https?:\/\/[a-zA-Z0-9.-]{1,128}(?::[1-9]\d{0,4})?\/" "Mozilla\/[A-Za-z0-9 .,/;:()_+-]{1,240}"$/.test(result) &&
        !/^"POST \/api\/v1\/cameras\/[a-z0-9][a-z0-9-]{0,62}\/session HTTP\/1\.1" 201 [1-9]\d{0,8} "https?:\/\/[a-zA-Z0-9.-]{1,128}(?::[1-9]\d{0,4})?\/" "Mozilla\/[A-Za-z0-9 .,/;:()_+-]{1,240}"$/.test(result)) return;
  }
  const month = String(months.indexOf(mon) + 1).padStart(2, '0');
  const sec = year + '-' + month + '-' + day + 'T' + clock;
  if (month === '00') return;
  if (!sourceSecondMatches(e.timestamp,sec)) return;
  if (!loopback && result.startsWith('"DELETE ')) return {
    kind:'camera-close-v1', hour:sec.slice(0,13),
    text:e.message.replace(/(\/api\/v1\/camera-sessions\/)[a-f0-9-]{36} /,'$1<UUID> '),
  };
  return { kind: loopback ? 'loopback-get-v1' : 'camera-open-v1',
    hour: sec.slice(0, 13), text: e.message.replace(/\[[^\]]+\]/, '[<TIME> +0000]') };
}

// Mixed RFC 5424 carries the radio's monotonic tick in MSG. Only these
// complete informational lines have verified volatile fields. Keep the slot
// decision and the age order of magnitude; never fold loss/NAK or telemetry.
export function isShortSort(e:TemplateEvent) {
  return e.program==='Router' && e.severity==='info' && e.access_on_time===true &&
    /^\[[1-9]\d{0,9}\]: Sort took [01] milliseconds$/.test(e.message);
}

function radioTemplate(e: TemplateEvent, allowMeasurement?:(event: TemplateEvent)=>boolean) {
  if (e.severity !== 'info' || !e.log_source_id || !e.host || /^(?:-|unknown|localhost)$/i.test(e.host) ||
      !e.source_ip || !isIPv4(e.source_ip) || e.facility !== 'user' || e.connector_id !== null ||
      !e.timestamp || !/(?:Z|[+-]\d\d(?::?\d\d)?)$/.test(e.timestamp) || e.message.length>112) return;
  const time = Date.parse(e.timestamp);
  if (!Number.isFinite(time)) return;
  const m = /^\[\d{1,10}\]: (.+)$/.exec(e.message);
  if (!m) return;
  let body = m[1];
  if (e.program === 'Router') {
    // Forget only the emitter tick. The duration, origin and UTC five
    // minute interval must agree. No copying positive scores across pages.
    if (isShortSort(e) && e.host.trim()===e.host && e.source_ip!=='0.0.0.0' && allowMeasurement?.(e)) {
      return {text:'[<TICK>]: '+body, hour:Math.floor(time / 300000), exactDuration:true};
    }
    const slot = /^Packet History - insert: Reusing slot aged (0|[1-9]\d{0,6})\.\d{1,6}s TRACE (MATCHED PACKET|OLDEST SLOT)$/.exec(body);
    if (!slot) return;
    body = 'Packet History - insert: Reusing slot aged <' +
      (slot[1] === '0' ? 'subsecond' : slot[1].length+' digits') + '>s TRACE ' + slot[2];
  } else if (!(e.program === 'DeviceTelemetry' && body === 'Send packet to phone') &&
             !(e.program === 'mqtt' && body === 'Ignore downlink message we originally sent')) return;
  return {text:'[<TICK>]: '+body, hour:Math.floor(time / 3600000)};
}

export function groupTemplateEvents(events: TemplateEvent[], normalizeSql = false,
  groupConnections = false, esSystems?: ReadonlySet<string>, groupLocalGet = false, groupSessions = false,
  allowMeasurement?: (event: TemplateEvent) => boolean): TemplateGroup[] {
  const groups = new Map<string, TemplateGroup>();
  for (const event of events) {
    const connection = groupConnections && !esSystems?.has(event.system_id) ? connectionTemplate(event) : undefined;
    const access = groupLocalGet && !esSystems?.has(event.system_id) && isAccessCandidate(event, groupSessions)
      ? accessTemplate(event, groupSessions) : undefined;
    // Broker-assigned UUIDs and client-provided IDs identify sessions.
    // Never strip them like request trace IDs, even within one second.
    const clientRecord = event.program === 'mosquitto' &&
      /^(?:- - )?(?:\d{10}: )?(?:Client |New client connected )/.test(event.message);
    const radio = groupConnections && !esSystems?.has(event.system_id) ? radioTemplate(event, allowMeasurement) : undefined;
    // Keep the session id even outside the supported measurement range.
    // The ordinary lifecycle rule treats numeric session ids as volatile.
    const accountingReport = event.program === 'systemd' && event.message.includes(': Consumed ');
    const accounting = accountingReport && allowMeasurement && !esSystems?.has(event.system_id) && allowMeasurement(event)
      ? accountingTemplate(event) : undefined;
    // The transport code cannot establish the application outcome.
    // Keep every response, permission decision, latency and participant.
    // Only the order of distinct fields and the trace UUID can vary.
    const grpc = groupConnections && !esSystems?.has(event.system_id) && event.log_source_id &&
      event.host && event.program && !event.connector_id && (event.severity == null || event.severity === 'info')
      ? grpcSuccessTemplate(event.message) : undefined;
    const minute = groupConnections && !esSystems?.has(event.system_id) && event.log_source_id &&
      event.host && event.program && !event.connector_id && event.timestamp &&
      (event.severity == null || event.severity === 'info' || event.severity === 'debug') &&
      undecodableOutput(event.message) && /(?:Z|[+-]\d{2}(?::?\d\d)?)$/.test(event.timestamp)
      ? Math.floor(Date.parse(event.timestamp) / 60_000) : NaN;
    const opaque = Number.isFinite(minute);
    const template = opaque ? OUTPUT_NOTICE : grpc ?? connection?.text ?? access?.text ?? radio?.text ?? accounting?.text ??
      (clientRecord || accountingReport ? event.message : parameterizeMessage(event.message, normalizeSql));
    // Some forwarders put RFC5424 PROCID in "program" and retain both
    // NILVALUE fields. Merge only identical typed JSON or PAM session
    // records on the same host. Preserve account, uid, action and peer.
    const program = event.host && /^\d{1,10}$/.test(event.program ?? '')
      && (/^- - \{[^\n]{0,4096}"event"\s*:\s*"[^"]+"/.test(event.message)
        || /^- - (?:\(?[\w.-]+\)?\[\d+\]: )?pam_unix\([\w.-]+:session\): session (?:opened|closed) for user \S+/.test(event.message))
      ? '<FORWARDED_PID>' : event.program;
    const patternHash = createHash('sha256').update(JSON.stringify([
      opaque ? ['unreadable-v1', minute, event.facility, event.connector_id] :
      grpc ? ['grpc-call-v1', event.facility, event.connector_id] :
      connection ? ['mqtt-accept-v1', connection.hour, event.facility, event.connector_id] :
        access ? [access.kind, access.hour, event.facility, event.connector_id] :
        radio?.exactDuration ? ['sort-tick-v1', radio.hour, event.facility] :
        radio ? ['radio-tick-v1', radio.hour, event.facility] :
        accounting ? ['unit-accounting-v1', accounting.hour, event.facility, event.connector_id] :
        event.connector_id || event.facility ? ['scoring-v3', event.facility, event.connector_id] : 'scoring-v2',
      event.system_id, event.log_source_id, event.host, program,
      event.service, event.source_ip, String(event.severity ?? '').toLowerCase(), template,
    ])).digest('hex');
    let group = groups.get(patternHash);
    if (!group) {
      // Keep the display template compact. The unabridged risk-sensitive hash
      // above is authoritative; display redaction must not merge distinct risks.
      const templateText = template
        .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<UUID>')
        .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '<IP>')
        .replace(/\b[0-9a-f]{1,4}(:[0-9a-f]{1,4}){7}\b/gi, '<IPv6>')
        .replace(/\b(?:0x[0-9a-f]{8,}|[0-9a-f]{16,})\b/gi, '<HEX>')
        .replace(/\b\d+\b/g, '<N>')
        .replace(/"[^"]*"|'[^']*'/g, '<STR>');
      group = { patternHash, templateText:radio?.exactDuration?radio.text:templateText, events: [],
        ...(accounting ? { accounting: true } : {}), ...(radio?.exactDuration?{exactDuration:true}:{}) };
      groups.set(patternHash, group);
    }
    group.events.push(event);
  }
  return [...groups.values()];
}

export interface TemplateRepresentative {
  templateId: string;
  templateText: string;
  patternHash: string;
  systemId: string | null;
  occurrenceCount: number;
  representativeEventId: string;
  representativeMessage: string;
  peak?: AccountingPeak;
  exactDuration?: boolean;
  /** All event IDs belonging to this template (populated during dedup). */
  eventIds: string[];
}

/**
 * Process a batch of events: extract templates, dedup, link events to templates.
 * Returns template representatives for scoring.
 *
 * Each batch of template upserts and event links is wrapped in a transaction so that
 * the template's occurrence_count stays consistent with linked events.
 *
 * Supports both PG-backed events (stored in the `events` table with UUID IDs)
 * and ES-backed events (stored in Elasticsearch with string IDs; metadata in
 * `es_event_metadata`).  The `esSystemIds` set controls which system IDs
 * are treated as ES-backed.
 */
export async function extractTemplatesAndDedup(
  db: Knex,
  eventRows: TemplateEvent[],
  esSystemIds?: Set<string>,
  options?: { normalizeSql?: boolean; groupConnections?: boolean; groupLocalGet?: boolean; groupSessions?: boolean },
): Promise<TemplateRepresentative[]> {
  const groups = groupTemplateEvents(eventRows, options?.normalizeSql, options?.groupConnections, esSystemIds,
    options?.groupLocalGet, options?.groupSessions);
  return linkTemplateGroups(db, groups, esSystemIds);
}

export const TEMPLATE_BATCH = 250;

async function reserveBatch(trx: Knex.Transaction, batch: TemplateGroup[], esSystemIds?: Set<string>) {
  await lockScoreOwners(trx, batch.map(group => group.events[0].system_id), esSystemIds);
  type Reservation = { id:string; system_id:string; pattern_hash:string; inserted:boolean };
  const hashes = batch.map(group => group.patternHash);
  // Four bound arrays preserve the caller's stable lock order. A conflict
  // locks the existing row until commit, but does not create a new version.
  // Only a real link advances last_seen_at, together with occurrence_count.
  const rows: Reservation[] = (await trx.raw(`
    INSERT INTO message_templates (id,system_id,template_text,pattern_hash,occurrence_count,last_seen_at)
    SELECT id,owner,body,pattern,0,now()
    FROM unnest(?::uuid[],?::uuid[],?::text[],?::text[]) WITH ORDINALITY x(id,owner,body,pattern,ord)
    ORDER BY ord
    ON CONFLICT (pattern_hash) DO UPDATE SET last_seen_at=excluded.last_seen_at WHERE false
    RETURNING id,system_id,pattern_hash,true AS inserted`, [
      batch.map(() => uuidv7()), batch.map(g => g.events[0].system_id),
      batch.map(g => g.templateText), hashes,
    ])).rows;
  if (rows.length !== batch.length) {
    // A concurrent insert can win after the INSERT's statement snapshot.
    // Read the locked conflicts in a fresh statement, never via a sibling CTE.
    const created = new Set(rows.map(row => row.pattern_hash));
    const missing = hashes.filter(h => !created.has(h));
    rows.push(...(await trx.raw(`SELECT id,system_id,pattern_hash,false AS inserted
      FROM message_templates WHERE pattern_hash=ANY(?::varchar[])`,[missing])).rows);
  }
  const owners = new Map(batch.map(g => [g.patternHash,g.events[0].system_id]));
  if (rows.length !== batch.length || rows.some(row => owners.get(row.pattern_hash) !== row.system_id)) {
    throw new Error('Template owner changed');
  }
  return rows;
}

function representativesFor(groups: TemplateGroup[], templateIds: Map<string, string>): TemplateRepresentative[] {
  const representatives: TemplateRepresentative[] = [];
  // Keep input order for positional providers, independently of lock order.
  for (const { patternHash, templateText, events, accounting, exactDuration } of groups) {
    const first = events[0];
    const templateId = templateIds.get(patternHash);
    if (!templateId) throw new Error('Missing template reservation');
    representatives.push({
      templateId,
      templateText,
      patternHash,
      systemId: first.system_id,
      occurrenceCount: events.length,
      ...(exactDuration?{exactDuration:true}:{}),
      ...(accounting ? accountingRepresentative(events) :
        { representativeEventId: first.id, representativeMessage: first.message }),
      eventIds: events.map(e => e.id),
    });
  }
  return representatives;
}

/** For one bounded local PG page. Its caller publishes changed links,
 * counters and any available scores on this same snapshot, then queues
 * vector hints for the committed representatives after COMMIT. */
export async function reserveLocalPage(
  trx: Knex.Transaction, groups: TemplateGroup[], inserted?: Set<string>,
): Promise<TemplateRepresentative[]> {
  if (!groups.length || groups.length > TEMPLATE_BATCH) throw new Error('Invalid local template batch');
  const ordered = [...groups].sort((a, b) => a.patternHash.localeCompare(b.patternHash));
  const rows = await reserveBatch(trx, ordered);
  const byHash = new Map(rows.map(row => [row.pattern_hash, row]));
  const ids = new Map<string, string>();
  for (const group of groups) {
    const row = byHash.get(group.patternHash);
    if (!row || row.system_id !== group.events[0].system_id) throw new Error('Template owner changed');
    ids.set(group.patternHash, row.id);
    if (row.inserted) inserted?.add(row.id);
  }
  return representativesFor(groups, ids);
}

export async function linkTemplateGroups(
  db: Knex, groups: TemplateGroup[], esSystemIds?: Set<string>,
): Promise<TemplateRepresentative[]> {
  // Batch independent templates and links. Stable lock order avoids two jobs
  // acquiring template rows in opposite order. Count only newly assigned links,
  // so retrying a failed LLM request never inflates occurrence_count.
  const ordered = [...groups].sort((a, b) => a.patternHash.localeCompare(b.patternHash));
  const templateIds = new Map<string, string>();
  for (let i = 0; i < ordered.length; i += TEMPLATE_BATCH) {
    const batch = ordered.slice(i, i + TEMPLATE_BATCH);
    const committed = await db.transaction(async (trx) => {
      const ids = await reserveBatch(trx, batch, esSystemIds);
      for (const row of ids) templateIds.set(row.pattern_hash, row.id);

      const links = batch.flatMap(group => {
        const templateId = templateIds.get(group.patternHash);
        if (!templateId) throw new Error('Template upsert omitted a requested pattern');
        return group.events.map(event => ({ event, templateId }));
      });
      for (const isEs of [false, true]) {
        const subset = links.filter(link => !!esSystemIds?.has(link.event.system_id) === isEs);
        for (let j = 0; j < subset.length; j += 1000) {
          const chunk = subset.slice(j, j + 1000);
          // Keep PG's exact timestamp::text, including microseconds. The PK is
          // (id, timestamp). A reused ID may appear after the ownership check.
          if (!isEs && chunk.some(({ event }) => !event.timestamp)) {
            throw new Error('Missing event partition key');
          }
          const params = isEs ? chunk.flatMap(({ event, templateId }) =>
            [event.system_id, event.id, templateId, event.timestamp ?? null])
            : [JSON.stringify(chunk.map(({ event, templateId }) => ({
              sys: event.system_id, eid: event.id, tpl: templateId, stamp: event.timestamp,
            })))];
          const linkQuery = isEs
            ? 'INSERT INTO es_event_metadata (system_id, es_event_id, template_id, event_timestamp) VALUES ' +
              chunk.map(() => '(?, ?, ?, ?)').join(', ') +
              ' ON CONFLICT (system_id, es_event_id) DO UPDATE SET template_id = EXCLUDED.template_id, ' +
              'event_timestamp = COALESCE(EXCLUDED.event_timestamp, es_event_metadata.event_timestamp) ' +
              'WHERE es_event_metadata.template_id IS DISTINCT FROM EXCLUDED.template_id RETURNING template_id'
            : 'UPDATE events AS e SET template_id = v.tpl FROM jsonb_to_recordset(?::jsonb) ' +
              // Avoid using (system_id,timestamp) as the lookup on bursty
              // input. The owner is still required, as in score publication.
              'AS v(sys uuid, eid uuid, tpl uuid, stamp timestamptz) WHERE e.id = v.eid AND e."timestamp" = v.stamp ' +
              'AND v.sys IS NOT NULL AND e.system_id IS NOT DISTINCT FROM v.sys ' +
              'AND e.template_id IS DISTINCT FROM v.tpl RETURNING e.template_id';
          await trx.raw(
            'WITH linked AS (' + linkQuery + '), totals AS (' +
            'SELECT template_id, COUNT(*)::int AS n FROM linked GROUP BY template_id) ' +
            'UPDATE message_templates AS t SET occurrence_count = t.occurrence_count + totals.n, ' +
            'last_seen_at=greatest(t.last_seen_at,now()) ' +
            'FROM totals WHERE t.id = totals.template_id', params,
          );
        }
      }
      return ids;
    });
    // An error in a later batch must not drop hints for committed batches.
    for (const row of committed) queueVector('template', row.id, row.inserted);
  }

  const representatives = representativesFor(groups, templateIds);
  logger.debug(
    `[${localTimestamp()}] Dedup: ${representatives.reduce((n, r) => n + r.occurrenceCount, 0)} events → ${representatives.length} templates`,
  );

  return representatives;
}
