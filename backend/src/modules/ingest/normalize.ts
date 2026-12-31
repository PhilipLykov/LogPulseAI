import { createHash } from 'node:crypto';
import { isIPv6 } from 'node:net';
import { logOutcomeLevel } from './logOutcome.js';
import { isStorageFailure } from './storageFailure.js';
import type { IngestEntry, NormalizedEvent } from '../../types/index.js';

/** Pino/Bunyan numeric log levels → canonical severity names. */
const PINO_LEVEL_MAP: Record<number, string> = {
  10: 'debug', 20: 'debug', 30: 'info', 40: 'warning', 50: 'error', 60: 'critical',
};

function parseUnsignedInteger(value: unknown): number | undefined {
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function syslogValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value !== '-' ? value : undefined;
}

/** Fluent Bit spells PROCID, MSGID and STRUCTURED-DATA pid, msgid and extradata.
 * Preserve the original numeric-PID format for 3164 and simple 5424 records.
 * Extended headers may carry secrets. Keep only one digest of the complete
 * tuple, including the old components so a different process stays distinct. */
function syslogIdentity(entry: IngestEntry) {
  const pid = parseUnsignedInteger(entry.pid);
  const seq = parseUnsignedInteger(entry.seq);
  const procid = pid ?? syslogValue(entry.pid);
  const msgid = syslogValue(entry.msgid);
  const sd = syslogValue(entry.extradata);
  if (typeof procid === 'string' || (msgid && !/^[A-Za-z0-9@_.:-]{1,32}$/.test(msgid)) || sd) {
    // JSON array boundaries are unambiguous even with escaped or repeated SD elements.
    const header = JSON.stringify(['rfc5424-v1', procid, seq, msgid, sd]);
    return { rfc5424_sha256: createHash('sha256').update(header).digest('hex') };
  }
  if (pid !== undefined || seq !== undefined || msgid) return { pid, seq, msgid };
}

/** Numeric severity is ambiguous. Only a logger's level field uses the Pino 10–60 scale. */
export function normalizeSeverity(value: unknown, loggerLevel = false): string | undefined {
  const n = parseUnsignedInteger(value);
  if (n !== undefined) return n <= 7 ? syslogSeverityToString(n) : loggerLevel ? PINO_LEVEL_MAP[n] : undefined;
  if (typeof value !== 'string') return undefined;
  const key = value.trim().toLowerCase();
  if (Object.hasOwn(SEVERITY_CANONICAL, key)) return SEVERITY_CANONICAL[key];
  if (Object.hasOwn(SEVERITY_PRIORITY, key)) return key;
  return undefined;
}

/** Merge transport and application levels conservatively. Unknown codes have no rank. */
export function strongestSeverity(...levels: (string | undefined)[]): string | undefined {
  let result: string | undefined;
  for (const level of levels) {
    if (level && Object.hasOwn(SEVERITY_PRIORITY, level) &&
        (!result || SEVERITY_PRIORITY[level] < SEVERITY_PRIORITY[result])) result = level;
  }
  return result;
}

// These numeric fields frequently carry the only difference between routine
// and failing requests. Preserve them before discarding the JSON envelope.
function operationalFields(entry: Record<string, unknown>): string[] {
  const fields: string[] = [];
  const response = entry.res && typeof entry.res === 'object' ? entry.res as Record<string, unknown> : {};
  const status = parseUnsignedInteger(entry.http_status ?? entry.statusCode ?? entry.status_code ??
    response.statusCode ?? entry.status);
  if (status !== undefined && status >= 100 && status <= 599) fields.push('http_status=' + status);
  for (const key of ['responseTime', 'duration_ms', 'latency_ms', 'used_percent', 'exit_code']) {
    const raw = entry[key];
    const value = typeof raw === 'string' && /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
    if (typeof value === 'number' && Number.isFinite(value)) fields.push(key + '=' + value);
  }
  return fields;
}

function tryParseJsonMessage(message: string, parsed?: Record<string, unknown>): { severity?: string; message?: string; fields?: string[] } | null {
  const trimmed = message.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;

  try {
    const obj = parsed ?? JSON.parse(trimmed);
    if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return null;

    const result: { severity?: string; message?: string } = {};

    result.severity = strongestSeverity(
      normalizeSeverity(obj.level, true), normalizeSeverity(obj.severity),
      normalizeSeverity(obj.loglevel, true), normalizeSeverity(obj.lvl, true),
    );

    // A service transition is itself the evidence. Extracting only "message"
    // loses the service, event kind and corroborating summary used in scoring.
    if (obj.event === 'service_health_transition' && typeof obj.service === 'string'
        && typeof obj.summary === 'string' && typeof obj.message === 'string'
        && Object.keys(obj).length === 4) return null;

    const msgVal = obj.msg ?? obj.message ?? obj.text;
    if (typeof msgVal === 'string' && msgVal.trim().length > 0) {
      result.message = msgVal.trim();
    }

    return result.message ? { ...result, fields: operationalFields(obj) } : result.severity ? result : null;
  } catch {
    return null;
  }
}

// Set only by adaptSyslog after validating a non-NIL sender clock. Unlike
// a JSON field this flag cannot come from a client or leak into event.raw.
export const VALIDATED_SYSLOG_TIME = Symbol('rfc5424.sender-time');

/**
 * A collector can deliver complete JSON log lines as one multiline message.
 * Split only unambiguous records. Never split stack traces, nested JSON,
 * external connector records or partially valid batches. The inner timestamp
 * must be plausible against receipt or the envelope (including delayed replay).
 */
export function expandStructuredLogs(entries: unknown[], receivedAt: string, maxExtra: number): unknown[] {
  const result: unknown[] = [];
  const now = Date.parse(receivedAt);
  for (const value of entries) {
    const entry = value as IngestEntry;
    const text = entry?.message;
    if (typeof text !== 'string' || text.length > 65536 || entry.external_id || entry.connector_id ||
        !text.trimStart().startsWith('{') || !text.includes('"time"')) {
      result.push(value);
      continue;
    }
    const lines = text.trim().split(/\r?\n/, 33);
    const stamp = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
    if (lines.length > 32 || lines.length - 1 > maxExtra) {
      result.push(value);
      continue;
    }
    // Avoid replicating large metadata (including any unconsumed aliases).
    const {message: _message, ...context} = entry;
    let metadataSize = Infinity;
    try { metadataSize = JSON.stringify(context).length; } catch { /* fall through unchanged */ }
    if (metadataSize > 2048) {
      result.push(value);
      continue;
    }
    const parts: Array<{time: string; level: string; line: string; obj: Record<string, unknown>}> = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        const level = normalizeSeverity(obj?.level, true);
        if (!level || typeof obj.message !== 'string' || !obj.message.trim() ||
            typeof obj.time !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(obj.time)) break;
        const time = Date.parse(obj.time);
        if (!Number.isFinite(time) || new Date(time).toISOString() !== obj.time) break;
        const current = Math.abs(time - now) <= 300_000;
        const replay = Math.abs(time - stamp) <= 300_000;
        if (!current && !replay) break;
        parts.push({ time: obj.time, level, line, obj });
      } catch { break; }
    }
    if (parts.length !== lines.length) {
      result.push(value);
      continue;
    }
    maxExtra -= parts.length - 1;
    const common = normalizeSeverity(entry.severity);
    const composite = parts.length > 1 && parts.some(p => p.level === common);
    // A single JSON line can repeat the sender's instant at lower precision.
    // Preserve the original fraction only when both clocks name the same
    // millisecond. A batch or a distinct application time owns its own clock.
    const keepSenderTime = parts.length === 1 && VALIDATED_SYSLOG_TIME in entry &&
      stamp === Date.parse(parts[0].time);
    for (const part of parts) {
      // A wrapper's derived level can belong to a sibling. Independent PRI,
      // OTel and stronger envelope-only signals still go through normalization.
      result.push({ ...context, timestamp: keepSenderTime ? entry.timestamp : part.time, message: part.line,
        severity: composite ? undefined : entry.severity, [STRUCTURED_LINE]: part.obj });
    }
  }
  return result;
}

const STRUCTURED_LINE = Symbol('logpulse.line');

// Only a validated Fluent Bit header can set this value. A caller's raw
// metadata cannot supply it, and custom raw redaction cannot erase it.
const RFC5424_HEADER = Symbol('rfc5424-header');

// Preserve only the validated remainder below one millisecond. An enumerable
// symbol survives the redaction spread, cannot be provided by incoming JSON
// and is not serialized into the event payload or the model context.
const SUB_MS = Symbol('sub-ms-ns');
export function deliveryRemainder(event: NormalizedEvent): number {
  // idx_events_connector_external identifies a source record at ms resolution.
  if (event.connector_id != null && event.external_id != null) return 0;
  return (event as NormalizedEvent & { [SUB_MS]?: number })[SUB_MS] ?? 0;
}
export function discardRemainder(event: NormalizedEvent): void {
  delete (event as NormalizedEvent & { [SUB_MS]?: number })[SUB_MS];
}

function fractionNs(raw: string): number {
  const part = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d\.\d{3}(\d{1,6})(?:Z|[+-]\d\d:?\d\d)?$/i.exec(raw.trim());
  return part ? Number(part[1].padEnd(6,'0')) : 0;
}

/**
 * Normalize a raw ingest entry into the internal event schema.
 * Supports common shapes: syslog-style, GELF, flat key-value.
 *
 * Returns null if the entry is invalid (missing message).
 */
export function normalizeEntry(entry: IngestEntry): NormalizedEvent | null {
  const message = entry.message ?? (entry as any).short_message ?? (entry as any).msg ?? (entry as any).body;
  if (!message || typeof message !== 'string' || message.trim().length === 0) {
    return null;
  }

  // Try to unpack JSON structured logs (Pino, Bunyan, Winston)
  const structured = (entry as IngestEntry & { [STRUCTURED_LINE]?: Record<string, unknown> })[STRUCTURED_LINE];
  const jsonParsed = tryParseJsonMessage(message, structured);
  const fields = [...operationalFields(entry), ...(jsonParsed?.fields ?? [])];
  // Preserve routing details for split requests. Distinct paths in the same
  // millisecond must not collide. Omit query strings from storage and prompts.
  const body = jsonParsed?.message ?? message;
  const evidence = fields.length ? [body.trim(), ...new Set(fields)].join(' ') : body;
  if (structured) {
    const obj = structured;
    if (typeof obj.method === 'string' && /^[A-Z]{2,10}$/.test(obj.method)) fields.push('method=' + obj.method);
    if (typeof obj.path === 'string' && obj.path.startsWith('/')) fields.push('path=' + obj.path.split(/[?#]/, 1)[0]);
    if (typeof obj.reason === 'string' && obj.reason.trim()) fields.push('reason=' + obj.reason.trim());
  }
  // Never derive severity from URL segments or other routing metadata.
  const effectiveMessage = structured ? [body.trim(), ...new Set(fields)].join(' ') : evidence;

  // Resolve timestamp: try multiple common field names
  let timestamp = entry.timestamp ?? (entry as any).time ?? (entry as any)['@timestamp'];
  let timestampHadTzInfo = false;
  let remainder = 0;
  if (!timestamp) {
    timestamp = new Date().toISOString();
  } else if (typeof timestamp === 'number') {
    timestampHadTzInfo = true; // epoch is inherently UTC
    if (timestamp > 1e18) {
      timestamp = new Date(timestamp / 1_000_000).toISOString();
    } else if (timestamp > 1e15) {
      if (Number.isSafeInteger(timestamp)) remainder = (timestamp % 1000) * 1000;
      timestamp = new Date(timestamp / 1_000).toISOString();
    } else if (timestamp > 1e12) {
      timestamp = new Date(timestamp).toISOString();
    } else {
      timestamp = new Date(timestamp * 1000).toISOString();
    }
  } else if (typeof timestamp === 'string') {
    timestampHadTzInfo = hasTimezoneInfo(timestamp);
    const d = new Date(timestamp);
    if (isNaN(d.getTime())) {
      timestamp = new Date().toISOString();
    } else {
      remainder = fractionNs(timestamp);
      timestamp = d.toISOString();
    }
  } else {
    timestamp = new Date().toISOString();
  }

  // Keep the distinct scales separate. A transport PRI carries facility even when
  // the application supplies a level. Invalid numbers must never fabricate a level.
  const pri = parseUnsignedInteger(entry.pri);
  const validPri = pri !== undefined && pri <= 191 ? pri : undefined;
  const otel = parseUnsignedInteger(entry.severity_number);
  const signals = {
    severity: normalizeSeverity(entry.severity),
    level: normalizeSeverity(entry.level, true),
    syslog: normalizeSeverity(entry.syslog_severity),
    otelText: normalizeSeverity(entry.severity_text),
    otel: otel !== undefined && otel >= 1 && otel <= 24 ? otelSeverityNumberToString(otel) : undefined,
    pri: validPri === undefined ? undefined : syslogSeverityToString(validPri % 8),
    json: jsonParsed?.severity,
  };
  const severity = strongestSeverity(...Object.values(signals));

  // Build known fields; everything else goes into raw
  const known = new Set([
    'timestamp', 'time', '@timestamp',
    'message', 'short_message', 'msg', 'body',
    'severity', 'level', 'syslog_severity', 'severity_text', 'severity_number',
    'host', 'hostname', 'source',
    'source_ip', 'fromhost_ip', 'fromhost-ip', 'ip', 'client_ip', 'src_ip',
    'service', 'service_name', 'application',
    'facility', 'syslog_facility',
    'program', 'app_name', 'appname',
    'trace_id', 'traceId',
    'span_id', 'spanId',
    'external_id', 'connector_id',
    'pri', 'msgid', 'extradata', // Syslog RFC 5424 parsed fields (consumed above)
    'ident', 'pid',              // Syslog parser fields (ident → program via Fluent Bit filter)
    'mnemonic', 'seq',           // Cisco IOS syslog parser fields
    'collector', 'collector_host', // Fluent Bit metadata fields
    'raw', // Connector adapters pass pre-built raw — don't nest it
  ]);

  // Collect unknown fields into extras
  const extras: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entry)) {
    if (!known.has(k) && v !== undefined) {
      extras[k] = v;
    }
  }

  // Merge: incoming raw (from connectors) + collected extras (from ingest API)
  const incomingRaw = entry.raw && typeof entry.raw === 'object' && !Array.isArray(entry.raw)
    ? (entry.raw as Record<string, unknown>)
    : undefined;
  // Keep bounded syslog identifiers. Two different processes may report the
  // same failure in the same second. Do not use a transport connection port.
  const syslog = entry.collector === 'fluent-bit' && validPri !== undefined ? syslogIdentity(entry) : undefined;
  // The extended digest only feeds normalized_hash. Don't write a second
  // copy into every event's JSON, exports or prompt context.
  if (syslog && !syslog.rfc5424_sha256) extras.syslog_identity = syslog;
  const hasExtras = Object.keys(extras).length > 0;
  const mergedRaw = incomingRaw || hasExtras
    ? { ...(incomingRaw ?? {}), ...(hasExtras ? extras : {}) }
    : undefined;

  // Content-based severity enrichment: upgrade if message body
  // indicates a higher severity than the syslog header provided.
  const program = stringField(entry, 'program', 'ident', 'app_name', 'appname', 'mnemonic');
  // In a recognized access line user-controlled fields are data. Let only
  // the status column and explicit levels influence the outcome.
  const outcome = !jsonParsed && !fields.length ? logOutcomeLevel(message.trim(),program) : undefined;
  let enrichedSeverity = outcome ? strongestSeverity(severity, outcome) : enrichSeverityFromContent(evidence.trim(), severity);
  // Some forwarders lose PRI and preserve two RFC 5424 NILVALUE fields in the
  // message. Infer only explicit outcomes. Never treat a missing level as OK.
  if (!enrichedSeverity) {
    if (isStorageFailure(message)) enrichedSeverity = 'error';
    else if (/^(?:- - )?(?:systemd(?:\[\d+\])?: )?[\w@.\\:-]+\.(?:service|scope): Deactivated successfully\.$/.test(message.trim())) {
      enrichedSeverity = 'info';
    }
  }
  // Keep conflicting signals for diagnosis without duplicating metadata on ordinary rows.
  const conflict = Object.values(signals).some((value) => value && value !== enrichedSeverity);
  const raw = conflict
    ? { ...mergedRaw, logpulse_severity: { ...signals, selected: enrichedSeverity } }
    : mergedRaw;

  // Clean source_ip: Fluent Bit's source_address_key produces transport
  // addresses like "udp://192.168.30.14:52502" or "tcp://10.0.0.1:44321".
  // Extract just the IP address.
  const rawSourceIp = stringField(entry, 'source_ip', 'fromhost_ip', 'fromhost-ip', 'ip', 'client_ip', 'src_ip');
  const source_ip = cleanTransportAddress(rawSourceIp);

  // Resolve host: apply multiple layers of cleaning:
  //   1. Try standard host fields
  //   2. Clean transport-address formats (tcp://..., udp://...)
  //   3. Validate that the result is a plausible hostname (not a misaligned
  //      timestamp from a Cisco/network device parser failure)
  //   4. Fall back to the clean source IP if all else fails
  const rawHost = stringField(entry, 'host', 'hostname', 'source');
  const cleanedHost = rawHost ? (cleanTransportAddress(rawHost) ?? rawHost) : undefined;
  const host = (cleanedHost && isPlausibleHost(cleanedHost)) ? cleanedHost : source_ip;

  return {
    timestamp,
    message: effectiveMessage.trim(),
    severity: enrichedSeverity ?? undefined,
    host,
    source_ip,
    service: stringField(entry, 'service', 'service_name', 'application'),
    facility: stringField(entry, 'facility', 'syslog_facility') ??
      (validPri === undefined ? undefined : syslogFacilityToString(Math.floor(validPri / 8))),
    program,
    trace_id: stringField(entry, 'trace_id', 'traceId'),
    span_id: stringField(entry, 'span_id', 'spanId'),
    raw,
    external_id: safeString(entry.external_id),
    connector_id: safeString(entry.connector_id),
    _timestampHadTzInfo: timestampHadTzInfo,
    ...(remainder ? { [SUB_MS]: remainder } : {}),
    ...(syslog?.rfc5424_sha256 ? { [RFC5424_HEADER]: syslog.rfc5424_sha256 } : {}),
  };
}

export function hasDeliveryHeader(event: NormalizedEvent): boolean {
  return !!event.raw?.syslog_identity || RFC5424_HEADER in event;
}

/**
 * Delivery deduplication is separate from AI template grouping. Combine
 * redacted fields with route IDs, sender precision and transport identity.
 */
export function computeNormalizedHash(
  event: NormalizedEvent,
  source?: { system_id: string; log_source_id: string },
  legacyWithoutIdentifiers = false,
  millisecondKey = false,
): string {
  const identity = [
    'delivery-v2', source?.system_id, source?.log_source_id, event.connector_id, event.external_id,
    event.timestamp, event.message, event.severity, event.host, event.source_ip,
    event.service, event.program, event.facility, event.trace_id, event.span_id,
  ];
  const transport = event.raw?.syslog_identity;
  const header = (event as NormalizedEvent & { [RFC5424_HEADER]?: string })[RFC5424_HEADER];
  if (!legacyWithoutIdentifiers && header) {
    // The millisecond compatibility key must retain the full header too.
    identity.push('syslog-rfc5424', header);
  } else if (!legacyWithoutIdentifiers && transport && typeof transport === 'object') {
    const {pid, seq, msgid} = transport as Record<string, unknown>;
    if (pid !== undefined || seq !== undefined || msgid !== undefined) {
      identity.push('syslog', JSON.stringify([pid,seq,msgid]));
    }
  }
  const remainder = deliveryRemainder(event);
  if (remainder && !millisecondKey) identity.push('subms-ns',String(remainder));
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

/**
 * Detect whether a raw timestamp string already contains timezone information.
 * If it does, the parsed UTC value is already correct and no per-system
 * timezone correction should be applied (to avoid double-correction).
 *
 * Matches: "Z" suffix, "+HH:MM"/"-HH:MM", "+HHMM"/"-HHMM", "+HH"/"-HH"
 * at the end of the string (ISO 8601 offset designators).
 */
export function hasTimezoneInfo(raw: string): boolean {
  const trimmed = raw.trim();
  if (/Z$/i.test(trimmed)) return true;
  if (/[+-]\d{2}(?::?\d{2})?$/.test(trimmed)) return true;
  return false;
}

// ── Timestamp corrections ────────────────────────────────────

/**
 * Apply a timezone offset correction to an ISO 8601 timestamp string.
 *
 * RFC 3164 syslog timestamps have NO timezone information.  Fluent Bit
 * interprets them in its container's local time.  If a source's actual
 * timezone differs, the stored timestamp is wrong by the delta.
 *
 * @param isoTimestamp  ISO 8601 string (e.g. "2026-02-17T03:14:58.000Z")
 * @param offsetMinutes Offset in minutes.  Positive = source is AHEAD of
 *                      Fluent Bit's TZ (we subtract); negative = BEHIND (we add).
 * @returns Corrected ISO 8601 string, or original if parsing fails.
 */
export function applyTimezoneOffset(isoTimestamp: string, offsetMinutes: number): string {
  if (!offsetMinutes) return isoTimestamp;
  try {
    const d = new Date(isoTimestamp);
    if (isNaN(d.getTime())) return isoTimestamp;
    d.setTime(d.getTime() - offsetMinutes * 60_000);
    return d.toISOString();
  } catch {
    return isoTimestamp;
  }
}

/**
 * Convert an RFC 3164 timestamp to UTC using a proper IANA timezone name.
 * 
 * Unlike `applyTimezoneOffset` (fixed offset), this handles DST transitions
 * correctly by computing the actual UTC offset at the event's local time.
 *
 * @param isoTimestamp  ISO 8601 string as parsed by Fluent Bit (in Fluent Bit's TZ)
 * @param tzName        IANA timezone identifier (e.g. "Europe/Chisinau", "America/New_York")
 * @param fluentBitTz   IANA timezone of the Fluent Bit container (default: "UTC")
 * @returns Corrected ISO 8601 string in UTC, or original if conversion fails.
 */
export function applyTimezoneByName(
  isoTimestamp: string,
  tzName: string,
  fluentBitTz: string = 'UTC',
): string {
  try {
    const d = new Date(isoTimestamp);
    if (isNaN(d.getTime())) return isoTimestamp;

    // Get the UTC offset (in minutes) for both the source TZ and Fluent Bit TZ
    // at the specific moment of the event.
    const sourceOffsetMin = getUtcOffsetMinutes(d, tzName);
    const fbOffsetMin = getUtcOffsetMinutes(d, fluentBitTz);

    if (sourceOffsetMin === null || fbOffsetMin === null) return isoTimestamp;

    // Fluent Bit interpreted the timestamp in its own TZ.
    // The real local time was in the source's TZ.
    // Correction = (source offset - FB offset) in minutes.
    const deltaMinutes = sourceOffsetMin - fbOffsetMin;
    if (deltaMinutes === 0) return isoTimestamp;

    d.setTime(d.getTime() - deltaMinutes * 60_000);
    return d.toISOString();
  } catch {
    return isoTimestamp;
  }
}

/**
 * Compute the UTC offset in minutes for a given IANA timezone at a specific instant.
 * Positive = ahead of UTC (e.g., +120 for EET, +180 for EEST).
 * Returns null if the timezone name is invalid.
 */
export function getUtcOffsetMinutes(date: Date, tzName: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tzName,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);

    const get = (type: string) => parseInt(parts.find(p => p.type === type)?.value ?? '0', 10);
    const localDate = new Date(Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')));

    return Math.round((localDate.getTime() - date.getTime()) / 60_000);
  } catch {
    return null;
  }
}

/**
 * RFC 3164 carries a local clock, without a UTC offset. Fluent Bit can
 * serialize this as UTC even with TZ set. Require the original retained
 * clock to match the UTC wrapper exactly. Only accept a configured offset
 * if it explains the drift relative to this batch, including DST.
 */
export function makeSyslogTimeCorrection(receivedAt: string) {
  const received = Date.parse(receivedAt);
  const offsets = new Map<string,number|null>();
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const offset = (at:number, zone:string) => {
    const key = zone + '/' + Math.floor(at / 60000);
    if (!offsets.has(key)) offsets.set(key, getUtcOffsetMinutes(new Date(at), zone));
    return offsets.get(key) ?? null;
  };
  return (entry: IngestEntry, iso: string, zone?: string, minutes?: number): string => {
    if (entry.collector !== 'fluent-bit' || typeof entry.time !== 'string' ||
        typeof entry.timestamp !== 'string' || (!zone && !minutes) ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.0+)?Z$/.test(entry.timestamp)) return iso;
    const clock = /^([A-Z][a-z]{2}) {1,2}(\d{1,2}) (\d\d:\d\d:\d\d)$/.exec(entry.time);
    const stamp = Date.parse(iso);
    if (!clock || !Number.isFinite(stamp) || !Number.isFinite(received) ||
        stamp !== Date.parse(entry.timestamp) || Math.abs(stamp-received) < 300_000 ||
        VALIDATED_SYSLOG_TIME in entry || STRUCTURED_LINE in entry) return iso;
    const date = new Date(stamp);
    if (months[date.getUTCMonth()] !== clock[1] || date.getUTCDate() !== Number(clock[2]) ||
        iso.slice(11,19) !== clock[3]) return iso;
    // The yearless parser can attach the collector's UTC year to the
    // sender's local Jan 1 or Dec 31 clock. Only repair this if the zone
    // actually crosses that year boundary and receipt corroborates it.
    const distant = Math.abs(stamp-received) > 15 * 3600_000;
    if (distant && !((date.getUTCMonth() === 0 && date.getUTCDate() === 1) ||
        (date.getUTCMonth() === 11 && date.getUTCDate() === 31))) return iso;
    const delta = zone ? offset(received,zone) : minutes;
    if (!delta || !Number.isInteger(delta) || Math.abs(delta) > 14*60) return iso;
    if (distant) {
      const wrapperYear = date.getUTCFullYear();
      date.setUTCFullYear(wrapperYear + (stamp < received ? 1 : -1));
      if (new Date(date.getTime() - delta * 60000).getUTCFullYear() !== wrapperYear) return iso;
    }
    const corrected = date.getTime() - delta * 60000;
    if (Math.abs(corrected-received)>300_000 || (zone && offset(corrected,zone)!==delta)) return iso;
    return new Date(corrected).toISOString();
  };
}

/**
 * Clamp a future timestamp to the current time if it exceeds the allowed drift.
 *
 * Prevents events with impossible future timestamps (from clock skew,
 * misconfigured devices, or timezone errors) from polluting the database.
 *
 * @param isoTimestamp       ISO 8601 string
 * @param maxDriftSeconds    Maximum allowed drift into the future (default 300 = 5 min)
 * @returns Object with the (possibly clamped) timestamp and a boolean flag.
 */
export function clampFutureTimestamp(
  isoTimestamp: string,
  maxDriftSeconds: number,
): { timestamp: string; clamped: boolean } {
  if (maxDriftSeconds <= 0) return { timestamp: isoTimestamp, clamped: false };
  try {
    const eventTime = new Date(isoTimestamp).getTime();
    if (isNaN(eventTime)) return { timestamp: isoTimestamp, clamped: false };
    const maxAllowed = Date.now() + maxDriftSeconds * 1000;
    if (eventTime > maxAllowed) {
      return { timestamp: new Date().toISOString(), clamped: true };
    }
    return { timestamp: isoTimestamp, clamped: false };
  } catch {
    return { timestamp: isoTimestamp, clamped: false };
  }
}

// ── Severity alias → canonical name mapping ──────────────────
// Maps common syslog severity aliases and application-level names
// to their canonical RFC 5424 forms. Applied during final normalization.
const SEVERITY_CANONICAL: Record<string, string> = {
  err:           'error',       // BSD syslog (RFC 3164)
  warn:          'warning',     // Common application shorthand
  crit:          'critical',    // BSD syslog (RFC 3164)
  emerg:         'emergency',   // BSD syslog (RFC 3164)
  informational: 'info',        // RFC 5424 long form
  information:   'info',        // .NET / Windows Event Log
  fatal:         'critical',    // Application-level (Java, Node.js, etc.)
  panic:         'emergency',   // Linux kernel / Go runtime
  trace:         'debug',       // Application-level (OpenTelemetry, etc.)
  verbose:       'debug',       // Application-level (.NET, NLog, etc.)
};

// ── helpers ──────────────────────────────────────────────────

function stringField(entry: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = entry[k];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return undefined;
}

/**
 * Extract a clean IP address from a transport address string.
 *
 * Fluent Bit's `source_address_key` produces values like:
 *   - "udp://192.168.30.14:52502"
 *   - "tcp://10.0.0.1:44321"
 *   - "unix:///var/run/syslog.sock"
 *   - "192.168.1.1"          (already clean)
 *   - "[::1]:5140"           (IPv6 with port)
 *   - "::1"                  (IPv6 without port)
 *
 * Returns just the IP address, or undefined if unparseable.
 */
export function cleanTransportAddress(raw: string | undefined): string | undefined {
  if (!raw || raw.length === 0) return undefined;

  let addr = raw.trim();

  // Strip protocol prefix (udp://, tcp://, unix://, etc.)
  const protoIdx = addr.indexOf('://');
  if (protoIdx >= 0) {
    addr = addr.substring(protoIdx + 3);
  }

  // Only a bracketed IPv6 address can carry a separate port. The last
  // decimal-looking hextet of an unbracketed address belongs to the address.
  if (addr.startsWith('[')) {
    const m = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(addr);
    return m && isIPv6(m[1]) && (!m[2] || Number(m[2]) <= 65535) ? m[1] : undefined;
  }
  if (addr.includes(':') && isIPv6(addr)) return addr;

  // Handle IPv4 with port: 192.168.1.1:52502 → 192.168.1.1
  // Only strip if what follows the last colon is a pure numeric port.
  const lastColon = addr.lastIndexOf(':');
  if (lastColon > 0 && addr.indexOf(':') === lastColon) {
    const afterColon = addr.substring(lastColon + 1);
    if (/^\d{1,5}$/.test(afterColon)) {
      addr = addr.substring(0, lastColon);
    }
  }

  // Reject unix socket paths or other non-IP values
  if (addr.includes('/')) return undefined;

  return addr.length > 0 ? addr : undefined;
}

/**
 * Validate that a string looks like a plausible hostname or IP address.
 *
 * Rejects values that are clearly misaligned parser fields:
 *   - Timestamps: "13:28:05.323:", "2024-01-15T10:30:00Z", etc.
 *   - Bare numbers (port or sequence) without dots: "52502"
 *   - Empty / whitespace-only strings
 *
 * Accepts:
 *   - IPv4: "192.168.1.1"
 *   - IPv6: "::1", "fe80::1"
 *   - Hostnames: "pve", "switch-core-01", "fw.example.com"
 */
function isPlausibleHost(value: string): boolean {
  if (!value || value.trim().length === 0) return false;

  const v = value.trim();

  if (v.includes(':') && isIPv6(v)) return true;

  // Reject if it looks like a timestamp (HH:MM:SS with optional fractional seconds)
  if (/^\d{1,2}:\d{2}:\d{2}/.test(v)) return false;

  // Reject ISO 8601-like timestamps: 2024-01-15T10:30:00
  if (/^\d{4}-\d{2}-\d{2}[T ]/.test(v)) return false;

  // Reject bare numeric values (port numbers, sequence IDs)
  if (/^\p{N}+$/u.test(v)) return false;

  // Reject strings starting with colon-separated numbers that exceed 3 groups
  // (likely a timestamp or numeric sequence, not an IPv6 address or hostname)
  if (/^\d+:\d+:\d+:\d+/.test(v) && !v.includes('.')) return false;

  // Reject strings that are just punctuation or control chars
  if (!/[\p{L}\p{N}]/u.test(v)) return false;

  return true;
}

/** Safely coerce to string or return undefined. */
function safeString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number') return String(value);
  return undefined;
}

function syslogSeverityToString(n: number): string {
  const map: Record<number, string> = {
    0: 'emergency', 1: 'alert', 2: 'critical', 3: 'error',
    4: 'warning', 5: 'notice', 6: 'info', 7: 'debug',
  };
  return map[n];
}

/** Convert syslog facility numeric code to a human-readable name (RFC 5424). */
function syslogFacilityToString(n: number): string {
  const map: Record<number, string> = {
    0: 'kern', 1: 'user', 2: 'mail', 3: 'daemon',
    4: 'auth', 5: 'syslog', 6: 'lpr', 7: 'news',
    8: 'uucp', 9: 'cron', 10: 'authpriv', 11: 'ftp',
    12: 'ntp', 13: 'audit', 14: 'alert', 15: 'clock',
    16: 'local0', 17: 'local1', 18: 'local2', 19: 'local3',
    20: 'local4', 21: 'local5', 22: 'local6', 23: 'local7',
  };
  return map[n] ?? `facility${n}`;
}

/**
 * Convert an OpenTelemetry severity_number (1-24) to a syslog-compatible
 * severity string. OTel spec: https://opentelemetry.io/docs/specs/otel/logs/data-model/#severity-fields
 *
 *   1-4  = TRACE   → debug
 *   5-8  = DEBUG   → debug
 *   9-12 = INFO    → info
 *  13-16 = WARN    → warning
 *  17-20 = ERROR   → error
 *  21-24 = FATAL   → critical
 */
function otelSeverityNumberToString(n: number): string {
  if (n <= 4) return 'debug';    // TRACE, TRACE2, TRACE3, TRACE4
  if (n <= 8) return 'debug';    // DEBUG, DEBUG2, DEBUG3, DEBUG4
  if (n <= 12) return 'info';    // INFO, INFO2, INFO3, INFO4
  if (n <= 16) return 'warning'; // WARN, WARN2, WARN3, WARN4
  if (n <= 20) return 'error';   // ERROR, ERROR2, ERROR3, ERROR4
  return 'critical';             // FATAL, FATAL2, FATAL3, FATAL4
}

// ── Content-based severity enrichment ────────────────────────

/**
 * Severity priority (lower = more severe).  Matches RFC 5424.
 */
const SEVERITY_PRIORITY: Record<string, number> = {
  emergency: 0,
  alert: 1,
  critical: 2,
  error: 3,
  warning: 4,
  notice: 5,
  info: 6,
  debug: 7,
};

/**
 * Patterns that indicate a specific severity when found in the message body.
 * Ordered from most severe to least.  Each regex is tested case-insensitively.
 *
 * Categories of patterns:
 *  1. Structured log fields (key=value, key="value", JSON-like)
 *  2. Common log-line prefixes / tags
 *  3. Keyword heuristics (conservative — only strong signals)
 */
const CONTENT_SEVERITY_RULES: { severity: string; patterns: RegExp[] }[] = [
  // ── Emergency / Alert / Critical ────────────────────
  {
    severity: 'emergency',
    patterns: [
      /\blevel\s*[=:]\s*"?(?:emergency|emerg)\b/i,
      /\b(?:EMERGENCY|EMERG)\s*[:\]|]/,
    ],
  },
  {
    severity: 'alert',
    patterns: [
      /\blevel\s*[=:]\s*"?alert\b/i,
      /\bALERT\s*[:\]|]/,
    ],
  },
  {
    severity: 'critical',
    patterns: [
      /\blevel\s*[=:]\s*"?(?:critical|crit|fatal)\b/i,
      /\b(?:CRITICAL|CRIT|FATAL)\s*[:\]|]/,
      /\bpanic:/i,
      /^(?:kernel:\s*)?(?:kernel\s+panic|out of memory|oom)\b/im,
      /^%PORT_SECURITY-2-PSECURE_VIOLATION:/m,
      /\b(?:fatal error|allocation failed|killed process)\b.{0,64}\bout of memory\b/i,
    ],
  },
  // ── Error ───────────────────────────────────────────
  {
    severity: 'error',
    patterns: [
      // Structured: level=error, level="error", "level":"error"
      /\blevel\s*[=:]\s*"?(?:error|err)\b/i,
      // JSON-style: "severity":"error"
      /"(?:severity|level)"\s*:\s*"(?:error|err)"/i,
      // Log-line prefix:  ERROR: ..., [ERROR] ..., <error> ...
      /\bERROR\s*[\]|>]/,
      // Common message-start pattern: "error: ..."
      // (only at word boundary + colon to avoid false positives)
      /\berror:/i,
      /^(?:- - )?Failed to start[ \t]+(?=\S)/im,
      /\b(?:https?\/\d+(?:\.\d+)?[ \t]+|http_status=|request failed\b[^\r\n]{0,512}?[ \t,{]"?status"?[ \t]*[:=][ \t]*"?)5\d{2}\b(?![./]\d)/i,
      // Systemd / service failures
      /\bfailed with result\b(?![ \t]+['"]?(?:success|ok|none)\b)/i,
      // systemd emits this record at NOTICE even for an explicit process failure.
      // Require a unit name, the actual non-zero exit and its failure marker.
      /^(?:- - )?(?:systemd(?:\[\d+\])?: )?[\w@.\\:-]+\.service: Main process exited, code=exited, status=(?:[1-9]\d?|1\d{2}|2[0-4]\d|25[0-5])\/FAILURE\.?$/i,
      /\breturn(?:ed)? (?:non-zero|error|failure)\b/i,
      /\bsegmentation fault\b/i,
      /\bsegfault\b/i,
      /\bcore dumped\b/i,
      // Common exit-code failure patterns
      /\bexit(?:ed)?\s+(?:code|status)\s*[=:]?\s*[1-9]\d*/i,
    ],
  },
  // ── Warning ─────────────────────────────────────────
  {
    severity: 'warning',
    patterns: [
      /\b(?:https?\/\d+(?:\.\d+)?[ \t]+|http_status=|request failed\b[^\r\n]{0,512}?[ \t,{]"?status"?[ \t]*[:=][ \t]*"?)499\b(?![./]\d)/i,
      /\blevel\s*[=:]\s*"?(?:warning|warn)\b/i,
      /"(?:severity|level)"\s*:\s*"(?:warning|warn)"/i,
      /\bWARN(?:ING)?\s*[:\]|>]/,
      /\bwarning:/i,
      // Deprecation warnings
      /\bdeprecated\b/i,
      // Restart / retry hints
      /\bwill not be restarted\b/i,
      /\bretry(?:ing)?\s+(?:in|after)\b/i,
      /\bShouldRestart failed\b/i,
    ],
  },
  // ── Notice ─────────────────────────────────────────
  {
    severity: 'notice',
    patterns: [
      /\blevel\s*[=:]\s*"?notice\b/i,
      /"(?:severity|level)"\s*:\s*"notice"/i,
      /\bNOTICE\s*[:\]|>]/,
    ],
  },
  // ── Info ────────────────────────────────────────────
  {
    severity: 'info',
    patterns: [
      /\blevel\s*[=:]\s*"?(?:info|informational)\b/i,
      /"(?:severity|level)"\s*:\s*"(?:info|informational)"/i,
      /\bINFO\s*[:\]|>]/,
      /"level"\s*:\s*30\b/,
    ],
  },
  // ── Debug ──────────────────────────────────────────
  {
    severity: 'debug',
    patterns: [
      /\blevel\s*[=:]\s*"?(?:debug|trace)\b/i,
      /"(?:severity|level)"\s*:\s*"(?:debug|trace)"/i,
      /\bDEBUG\s*[:\]|>]/,
      /\bTRACE\s*[:\]|>]/,
      /"level"\s*:\s*[12]0\b/,
    ],
  },
].map(rule => ({
  ...rule,
  // Search again after a negated or quoted occurrence of the same signal.
  patterns: rule.patterns.map(pattern => new RegExp(pattern.source, pattern.flags + 'g')),
}));

// Treat balanced quotes as data. Structured JSON levels are already extracted
// from the envelope. Logfmt msg="..." and error="..." are actual message bodies.
const QUOTED_DATA = /(?<![\w\\])(?:"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*'|`[^`\r\n]*`|“[^“”\r\n]*”|«[^«»\r\n]*»)/g;

function isCurrentSignal(message: string, hit: RegExpExecArray): boolean {
  // Keep context local to the match. A later failure in "no segfault; ERROR: …"
  // still counts. Never apply these heuristics to a declared transport level.
  const before = message.slice(Math.max(0, hit.index - 100), hit.index);
  const end = hit.index + hit[0].length;
  const after = message.slice(end, end + 100);
  if (/[?&#/=-]$/.test(before) && /^(?:http_status|level)\b/i.test(hit[0])) return false;
  if (/\b(?:no|not|without|never|zero|no longer|previous|resolved|cleared|recovered from)(?:[ \t]+(?:a|an|any))?(?:[ \t]+(?:evidence of|signs? of|kernel))?[ \t]+$/i.test(before)) return false;
  if (/\b(?:example|documentation|history|previous (?:message|failure)|sample|simulated|recovered|resolved|cleared)[ \t]*[:=][ \t]*(?:[\w@.\\:-]+\.service:[ \t]+)?$/i.test(before)) return false;
  // An explicit logfmt level is a declaration. A subsequent word like
  // "resolved" describes the message and does not invalidate that field.
  if (/^level\b/i.test(hit[0])) return true;
  // Strip only known object names and labels, then compare the immediate
  // state. Never skip a whole clause containing an unrelated failure.
  let state = after;
  if (/failed (?:to start|with result)/i.test(hit[0])) {
    state = state.replace(/^[ \t]*(?:[\w@.\\:-]+\.service|'[\w-]+')[.,]?[ \t]*\(?/i, '');
  }
  state = state.replace(/^[ \t:=-]*/, '')
    .replace(/^(?:condition|incident|alert|alarm|events?|killer|messages?|(?:kill )?count)[ \t:=]+/i, '')
    .replace(/^(?:now|was|is|has been)[ \t]+/i, '');
  if (/^(?:cleared|recovered|resolved)(?=$|[.,;)\r\n]|[ \t]+(?:but|and|at|by)\b)/i.test(state)) return false;
  if (/^(?:not (?:detected|observed|found|present|triggered)|no longer (?:active|present))\b/i.test(state)) return false;

  // A zero after an HTTP status can be the response size. Only markers
  // describing a state or a count can be refuted by a following zero.
  if (/^(?:kernel:\s*)?(?:kernel\s+)?(?:panic|out of memory|oom|segfault|segmentation fault|error|alert|warning|critical|fatal|emergency)\b/i.test(hit[0])
      && /^(?:none(?: detected)?|null|false|0|no (?:active alerts?|errors?(?: detected)?))(?:[ \t]+\(success\))?[ \t]*(?:$|\.(?!\d)|[,;}\]\r\n])/i.test(state)) return false;
  if (/^(?:kernel:\s*)?(?:kernel\s+panic|out of memory|oom)\b/i.test(hit[0])
      && /^(?:test\b|disabled\b)/i.test(state)) return false;
  return true;
}

/**
 * Detect severity from message content and return the more severe
 * of (header severity, content severity).  Never downgrades.
 *
 * @param message  - The (trimmed) event message body.
 * @param headerSeverity - Severity from the syslog header (already lowercase), or undefined.
 * @returns The enriched severity string, or the original if no upgrade.
 */
function enrichSeverityFromContent(
  message: string,
  headerSeverity: string | undefined,
): string | undefined {
  // Rules are sorted from most to least severe. Never downgrade a known level.
  for (const rule of CONTENT_SEVERITY_RULES) {
    if (headerSeverity && SEVERITY_PRIORITY[rule.severity] >= SEVERITY_PRIORITY[headerSeverity]) break;
    for (const pattern of rule.patterns) {
      pattern.lastIndex = 0;
      let hit = pattern.exec(message);
      if (!hit) continue;
      // Advance the quote scan monotonically. Do not rescan the whole string
      // from the beginning for every hit on a line with many quoted failures.
      QUOTED_DATA.lastIndex = 0;
      let quote = QUOTED_DATA.exec(message);
      while (hit) {
        while (quote && QUOTED_DATA.lastIndex <= hit.index) quote = QUOTED_DATA.exec(message);
        const quoted = quote && quote.index <= hit.index &&
          !/(?<!previous |last |old )\b(?:msg|message|error|err|text)=$/i.test(message.slice(Math.max(0, quote.index - 24), quote.index));
        if (!quoted && isCurrentSignal(message, hit)) return rule.severity;
        hit = pattern.exec(message);
      }
    }
  }
  return headerSeverity;
}

// ── ECS (Elastic Common Schema) field flattening ─────────────

/**
 * Default ECS → flat field mapping.
 * Nested ECS fields (e.g. from OpenTelemetry/Beats agents) are flattened
 * into the ingest API's flat namespace so that normalizeEntry can process them.
 */
const ECS_FLAT_MAP: Record<string, string> = {
  // ECS (Elastic Common Schema)
  'host.name': 'host',
  'host.hostname': 'host',
  'source.ip': 'source_ip',
  'source.address': 'source_ip',
  'service.name': 'service',
  'process.name': 'program',
  'log.level': 'severity',
  'log.syslog.facility.name': 'facility',
  'log.syslog.severity.name': 'severity',
  'trace.id': 'trace_id',
  'span.id': 'span_id',
  'event.original': 'message',
  '@timestamp': 'timestamp',

  // OpenTelemetry Semantic Conventions
  'resource.service.name': 'service',
  'resource.host.name': 'host',
  'attributes.severity_text': 'severity',
  'attributes.trace_id': 'trace_id',
  'attributes.span_id': 'span_id',
};

/**
 * Flatten nested ECS fields in an ingest entry into their flat equivalents.
 *
 * For example, `{ host: { name: "web-01" } }` becomes `{ host: "web-01" }`.
 * Only sets a flat field if it is not already populated (explicit values take priority).
 *
 * @param entry  The raw ingest entry (mutated in place).
 * @returns The same entry with flattened ECS fields.
 */
export function flattenECS(entry: Record<string, unknown>): Record<string, unknown> {
  for (const [ecsPath, flatKey] of Object.entries(ECS_FLAT_MAP)) {
    // Skip if the flat key is already set
    if (entry[flatKey] !== undefined && entry[flatKey] !== null && entry[flatKey] !== '') continue;

    const value = getNestedValue(entry, ecsPath);
    if (value !== undefined && value !== null && value !== '') {
      entry[flatKey] = typeof value === 'object' ? JSON.stringify(value) : String(value);
    }
  }
  return entry;
}

/** Resolve a dot-notation path from a nested object. */
function getNestedValue(obj: Record<string, unknown>, path: string): unknown {
  const parts = path.split('.');
  let current: unknown = obj;
  for (const part of parts) {
    if (current == null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

// ── Docker NAT helpers ──────────────────────────────────────────

/**
 * Check if an IP belongs to Docker/container-internal ranges.
 *
 * Conservative: only 172.16.0.0/12 (Docker's default) and loopback.
 * Does NOT include 10.0.0.0/8 or 192.168.0.0/16 because those are
 * commonly used in real enterprise networks and should not be treated
 * as "Docker internal."
 */
function isDockerInternalIp(ip: string): boolean {
  return /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
         ip === '127.0.0.1' ||
         ip === '::1';
}

/** Check if a string looks like a dotted IPv4 address. */
function isIpv4Address(value: string): boolean {
  return /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value);
}

/** Apply identical origin resolution before grouping and at final routing. */
export function resolveIngestOrigin(event: NormalizedEvent, remoteIp?: string, wireHeader = false): void {
  if (!event.source_ip && remoteIp) {
    event.source_ip = cleanTransportAddress(remoteIp) ?? remoteIp;
  } else if (!wireHeader && event.source_ip && event.host && event.source_ip !== event.host &&
      isDockerInternalIp(event.source_ip) && isIpv4Address(event.host) && !isDockerInternalIp(event.host)) {
    // A versioned peer address takes precedence over sender-supplied headers.
    event.source_ip = event.host;
  }
  if (!event.host && event.source_ip) event.host = event.source_ip;
}
