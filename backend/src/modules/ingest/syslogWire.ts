import type { Knex } from 'knex';
import type { NormalizedEvent } from '../../types/index.js';
import { VALIDATED_SYSLOG_TIME } from './normalize.js';
import { matchSource } from './sourceMatch.js';

interface Header {
  legacyPid?: string;
  invalid: boolean;
  recoveredEmpty?: boolean;
  fallbackClock: boolean;
  mixed: boolean;
}
const WIRE = Symbol('syslog-wire');

export function syslogHeader(row: unknown): Header | undefined {
  return (row as { [WIRE]?: Header } | null)?.[WIRE];
}

// Keep the sender's original precision. An HTTP retry has the same collector
// timestamp even if the backend receives it during a later window.
function validSenderTime(value: string, received: number, maxDrift: number) {
  if (!Number.isFinite(received) || value.length > 40) return false;
  const m = /^(\d{4})-(\d\d)-(\d\d)T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!m || +m[1] < 1970) return false;
  const date = new Date(Date.UTC(+m[1],+m[2]-1,+m[3]));
  if (date.toISOString().slice(0,10) !== value.slice(0,10)) return false;
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) && (maxDrift <= 0 || stamp <= received + maxDrift * 1000);
}

// Older mixed collectors classify a valid zero-octet MSG after SP as
// malformed. Only recover the unambiguous NIL structured-data case, never
// reinterpret an arbitrary body. The fallback carries no listener ID. Only
// UDP is known to be on the mixed port; TCP also has a dedicated listener.
function emptyFrame(input: Record<string,unknown>) {
  if (input.syslog_invalid !== '1' || input.message !== 'syslog.invalid_header' ||
      typeof input.extradata !== 'string' || input.extradata.length > 520 ||
      !/^(?:[0-9]|[1-9][0-9]|1[0-8][0-9]|19[01])$/.test(String(input.pri)) ||
      ['host','program','pid','msgid','ident','syslog_time','syslog_mixed'].some(k => k in input)) return;
  const m = /^([!-~]{1,40}) ([!-~]{1,255}) ([!-~]{1,48}) ([!-~]{1,128}) ([!-~]{1,32}) - $/.exec(input.extradata);
  if (!m || (m[1] !== '-' && !validSenderTime(m[1],0,0))) return;
  return { ...input, syslog_invalid:undefined, syslog_time:m[1], host:m[2], program:m[3],
    pid:m[4], msgid:m[5], extradata:'-', message:'syslog.empty_message',
    syslog_mixed:typeof input.source_ip === 'string' && input.source_ip.startsWith('udp://') ? '1' : undefined };
}

// A network device can send a sequence, an optional clock quality
// marker and a yearless clock before its %FACILITY-LEVEL-CODE. Use the
// original collector instant as the reference, even during replay. Never
// guess a remote zone from an arbitrary delay or trust an unsynced clock.
function networkTimestamp(input:Record<string,unknown>, maxDrift:number) {
  if (typeof input.device_clock !== 'string' || input.device_clock.length > 48 ||
      typeof input.timestamp !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(input.timestamp) ||
      typeof input.message !== 'string' || !/^%[A-Z0-9_]+-[0-7]-[A-Z0-9_]+:/.test(input.message) ||
      !/^(?:[0-9]|[1-9][0-9]|1[0-8][0-9]|19[01])$/.test(String(input.pri))) return input;
  const m = /^([A-Z][a-z]{2}) {1,2}([0-9]{1,2}) ([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,9}))?(?: UTC| GMT)?$/.exec(input.device_clock);
  if (!m) return input;
  const month = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'].indexOf(m[1]);
  const ref = new Date(input.timestamp);
  if (month < 0 || !Number.isFinite(ref.getTime())) return input;
  for (const year of [ref.getUTCFullYear(),ref.getUTCFullYear()-1,ref.getUTCFullYear()+1]) {
    const stamp = new Date(Date.UTC(year,month,+m[2],+m[3],+m[4],+m[5]));
    if (stamp.getUTCMonth() !== month || stamp.getUTCDate() !== +m[2]) continue;
    const precise = stamp.toISOString().slice(0,19) + (m[6] ? '.' + m[6] : '') + 'Z';
    const lag = ref.getTime() - Date.parse(precise);
    if (lag >= -Math.min(5,maxDrift > 0 ? maxDrift : 5)*1000 && lag <= 300_000) {
      return { ...input, timestamp:precise };
    }
  }
  return input;
}

/** Applied before multiline grouping. Only the mixed collector contract
 * has syslog_time. Do not reinterpret arbitrary client time or raw fields. */
export function adaptSyslog(row: unknown, maxDrift: number): unknown {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const input = row as Record<string, unknown>;
  if (input.collector !== 'fluent-bit') return row;
  if (typeof input.syslog_time !== 'string' && input.syslog_invalid !== '1') {
    return typeof input.device_clock === 'string' ? networkTimestamp(input,maxDrift) : row;
  }

  const recovered = input.syslog_invalid === '1' ? emptyFrame(input) : undefined;
  const parsed: Record<string, unknown> = recovered ?? input;
  const { syslog_time: time, syslog_mixed, syslog_invalid, ...entry } = parsed;
  const printable = (s: unknown,n: number) => typeof s === 'string' && s.length <= n && /^[!-~]+$/.test(s);
  const invalid = syslog_invalid === '1' || !/^(?:[0-9]|[1-9][0-9]|1[0-8][0-9]|19[01])$/.test(String(entry.pri))
    || !printable(entry.host,255) || !printable(entry.program,48) || !printable(entry.pid,128)
    || !printable(entry.msgid,32) || typeof entry.extradata !== 'string';
  const mixed = syslog_mixed === '1';
  const clock = !invalid && typeof time === 'string' && typeof entry.timestamp === 'string'
    && validSenderTime(time, Date.parse(entry.timestamp),maxDrift);
  if (clock) entry.timestamp = time;
  if (invalid) {
    delete entry.host;
    delete entry.program;
    entry.message = 'Invalid RFC 5424 header';
  } else {
    if (entry.host === '-') delete entry.host;
    if (entry.program === '-') delete entry.program;
    if (typeof entry.message !== 'string' || !entry.message.trim() || entry.message === 'syslog.empty_message') {
      entry.message = 'Syslog record without MSG';
    }
  }
  const legacyPid = !invalid && mixed && entry.msgid === '-' && entry.extradata === '-'
      && typeof entry.pid === 'string' && /^\d{1,10}$/.test(entry.pid) ? entry.pid : undefined;
  return { ...entry, ...(clock ? { [VALIDATED_SYSLOG_TIME]: true } : {}),
    [WIRE]: { legacyPid, invalid, mixed, ...(recovered ? {recoveredEmpty:true} : {}), fallbackClock: !invalid && !clock && time !== '-' } };
}

/** A pre-upgrade 3164 parser saw APP-NAME as host and PROCID as program.
 * Reproduce that match only for a mixed listener, numeric PID and NIL fields.
 * Explicit matches on the true header always win. Do not rewrite stored fields. */
export async function resolveSyslogSource(db: Knex, event: NormalizedEvent, header: Header) {
  const direct = await matchSource(db,event);
  if ((!direct || direct.isCatchAll) && header.legacyPid && event.program) {
    const previous = await matchSource(db,{ ...event, host:event.program, program:header.legacyPid });
    if (previous && !previous.isCatchAll) return { match:previous, compatibility:true };
  }
  return { match:direct, compatibility:false };
}
