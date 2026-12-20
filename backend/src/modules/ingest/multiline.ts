/**
 * Multiline syslog reassembly module.
 *
 * PostgreSQL (and some other programs) emit multi-line log messages via syslog.
 * Because syslog is inherently single-line, each continuation is delivered as
 * a separate syslog message.  This module detects and merges related lines
 * into single events.
 *
 * Multiple detection methods are used:
 *
 * **Method 1 — `[N-M]` continuation headers** (syslog_sequence_numbers = on):
 *   [5-1] first part of the message
 *   [5-2] #011continuation...
 *   [5-3] #011continuation...
 *
 * **Method 2 — PID+timestamp grouping** (standard PostgreSQL log prefix):
 *   2026-02-17 01:14:58.777 EET [127949] user@db ERROR: ...
 *   2026-02-17 01:14:58.777 EET [127949] user@db DETAIL: ...
 *   2026-02-17 01:14:58.777 EET [127949] user@db STATEMENT: ...
 *
 * **Method 3 — Profile-based multiline rules** (optional):
 *   For sources with parse profiles, apply the profile's multiline mode
 *   (`none`, `indent_only`, or `timestamp_head`) before generic fallback.
 *
 * **Method 4 — Conservative generic fragment detection**:
 *   For non-profile entries, only obvious continuation lines (indentation,
 *   stack traces) are merged into the nearest head.
 *
 * **Method 5 — Cross-batch fragment buffer** (handles split flushes):
 *   Orphan fragments with no head in the current batch are held in an
 *   in-memory buffer.  When a matching head arrives in a subsequent batch,
 *   the fragments are merged.  Expired fragments are released as standalone
 *   events (no data loss).
 *
 * Methods 1–3 use **group-based** merging (not strict adjacency), so
 * interleaved entries from concurrent sessions or other programs do not
 * break reassembly.
 *
 * The module runs BEFORE normalisation.
 */

import { localTimestamp } from '../../config/index.js';
import { logger } from '../../config/logger.js';
import { matchesSelector } from './sourceMatch.js';
import { flattenECS, normalizeEntry, resolveIngestOrigin } from './normalize.js';
import { syslogHeader } from './syslogWire.js';
import type { IngestEntry, LogSourceSelector } from '../../types/index.js';
import type { ParseProfileMultilineMode } from './parseProfiles.js';

// ── Types ────────────────────────────────────────────────────────

/** Minimal shape of an ingest entry before normalisation. */
interface RawEntry {
  message?: string;
  host?: string;
  program?: string;
  [key: string]: unknown;
}

export interface MultilineSourceHint {
  source_id: string;
  selector: LogSourceSelector | LogSourceSelector[];
  parse_profile: string | null;
  multiline_mode: ParseProfileMultilineMode | 'generic';
  multiline_start_re?: RegExp;
}

// ── Shared helpers ───────────────────────────────────────────────

/** Type guard: is entry a usable RawEntry with a string message? */
function isValidEntry(e: unknown): e is RawEntry {
  return !!e && typeof e === 'object' && !Array.isArray(e) && typeof (e as any).message === 'string';
}

/**
 * Convert syslog octal escape `#011` (horizontal tab) to a real tab character.
 * Also handles `#012` (newline) which PostgreSQL occasionally emits.
 */
function decodeSyslogOctalEscapes(text: string): string {
  return text
    .replace(/#011/g, '\t')
    .replace(/#012/g, '\n');
}

interface FragmentScope {
  key: string;
  hint?: MultilineSourceHint;
}

/** Resolve ownership before any method can consume another entry. Different
 * rules, levels or transport identities must never share a header. */
function fragmentScope(
  entry: unknown, hints: MultilineSourceHint[], remoteIp?: string,
): FragmentScope | null {
  if (!isValidEntry(entry) || syslogHeader(entry)) return null;
  const e = entry;
  // Independent structured records can contain their own routing and
  // severity fields. Let the structured-log stage handle their expansion.
  if (/^\s*\{/.test(e.message!)) return null;
  const event = normalizeEntry(flattenECS({ ...e }) as IngestEntry);
  if (!event) return null;
  resolveIngestOrigin(event,remoteIp);
  const hint = hints.find(h => matchesSelector(event,h.selector));
  if ((hints.length && !hint) || hint?.multiline_mode === 'none') return null;
  return {
    key: JSON.stringify([hint?.source_id, event.severity, event.host, event.program,
      event.source_ip, event.service, event.facility, e.host, e.program, e.source_ip,
      e.pid, e.service, e.connector_id, e.external_id, event.trace_id, event.span_id,
      e.seq, e.msgid, e.extradata, e.request_id, e.event_id]),
    hint,
  };
}

// ═══════════════════════════════════════════════════════════════════
//  Method 1: [N-M] continuation headers (group-based)
// ═══════════════════════════════════════════════════════════════════

export interface MultilineCounts {
  nm_groups: number;
  nm_sequences: number;
  nm_repeated_groups: number;
  nm_ambiguous: number;
  pg_sequences: number;
  pg_ambiguous: number;
}

interface Part {
  idx: number;
  entry: RawEntry;
  m: number;
  body: string;
}

const PG_CONTINUATION_RE = /^\[(\d+)-(\d+)\] ?/;

/** PostgreSQL write_syslog uses a per-process sequence and a 1-based
 * chunk index. Keep the sequence as text (unsigned long on the sender).
 * A separately routed STATEMENT can start at M>1, but only a matching
 * full PostgreSQL prefix can anchor such a suffix. */
function pgAnchor(part: Part): PgLogPrefixInfo | null {
  const p = parsePgLogPrefix(part.body);
  if (!p || (part.entry.pid != null && String(part.entry.pid)!==p.pid)) return null;
  return p;
}

function numberedRuns(group: Part[]): Part[][] | null {
  const ordered = group.slice().sort((a,b)=>a.m-b.m);
  const start = ordered[0].m;
  const anchor = pgAnchor(ordered[0]);
  if (!anchor && parsePgLogPrefix(ordered[0].body)) return null;
  if (start!==1 && (!anchor || !PG_CONTINUATION_LEVELS.has(anchor.level))) return null;
  const copies = ordered.findIndex(p=>p.m!==start);
  if (copies<0) return null;
  if (group.length%copies!==0) return null;
  const width = group.length / copies;
  let identical = true;
  for (let i=0; i<ordered.length; i++) {
    const part = ordered[i];
    if (part.m!==start+Math.floor(i/copies)) return null;
    const reference = ordered[i-i%copies];
    if (part.entry.message!==reference.entry.message) {
      // Distinct payloads must not be paired by their position in a sort.
      // A sender may alter outer whitespace. Never trim the stored SQL.
      if (!anchor || decodeSyslogOctalEscapes(part.body).trim()!==decodeSyslogOctalEscapes(reference.body).trim()) return null;
      identical=false;
    }
    const p = parsePgLogPrefix(part.body);
    if (p && (p.identity!==anchor?.identity || (i>=copies && !PG_CONTINUATION_LEVELS.has(p.level)))) return null;
  }
  if (!identical) {
    // Only intact, already ordered runs prove which variant each part
    // belonged to. Do not transpose interleaved variants.
    if (!group.every((p,i)=>p.m===start+i%width)) return null;
    return Array.from({length:copies},(_,i)=>group.slice(i*width,(i+1)*width));
  }
  return Array.from({length:copies},(_,i)=>Array.from({length:width},(_,j)=>ordered[j*copies+i]));
}

function reassembleNM(
  entries: unknown[], scopes: (FragmentScope | null)[], result: unknown[], stats?: MultilineCounts,
): Set<number> {
  const consumed = new Set<number>();
  const groups = new Map<string,Part[]>();
  for (let i=0; i<entries.length; i++) {
    const e=entries[i];
    if (!isValidEntry(e)) continue;
    const parsed = PG_CONTINUATION_RE.exec(e.message!);
    if (!parsed) continue;
    // Preserve every ambiguous piece unmodified. It cannot become a
    // generic or profile fragment at a later stage.
    result[i]=e;
    consumed.add(i);
    const m=Number(parsed[2]);
    const ts=e.timestamp ?? e.time ?? e['@timestamp'];
    if (!Number.isSafeInteger(m) || m<1 || String(m)!==parsed[2] ||
        !(typeof ts==='number' ? Number.isFinite(ts) : typeof ts==='string' && ts.trim())) continue;
    const key = JSON.stringify([scopes[i]!.key,ts,parsed[1]]);
    const group=groups.get(key) ?? [];
    group.push({idx:i,entry:e,m,body:e.message!.slice(parsed[0].length)});
    groups.set(key,group);
  }
  for (const group of groups.values()) {
    if (stats) stats.nm_groups++;
    const runs = numberedRuns(group);
    if (!runs) {
      // Keep the existing representation of a standalone PostgreSQL
      // header, even when other messages happen to share its HTTP batch.
      const first=group[0];
      if (group.every(p=>p.m===first.m && p.body===first.body) && pgAnchor(first)) {
        for(const part of group) result[part.idx]={...part.entry,message:decodeSyslogOctalEscapes(part.body)};
      } else if (stats && group.length>1) stats.nm_ambiguous++;
      continue;
    }
    if (stats) {
      stats.nm_sequences+=runs.length;
      if (runs.length>1) stats.nm_repeated_groups++;
    }
    for (const [head,...parts] of runs) {
      // Without a PG timestamp/pid prefix retain the sequence in the
      // visible message so equal bodies from distinct N keep distinct keys.
      const lead = pgAnchor(head) ? head.body : head.entry.message!;
      const message = [lead,...parts.map(p=>p.body)].map(decodeSyslogOctalEscapes).join('\n');
      result[head.idx]={...head.entry,message};
      for (const p of parts) result[p.idx]=undefined;
    }
  }
  return consumed;
}

// ═══════════════════════════════════════════════════════════════════
//  Method 2: PID + Timestamp grouping (standard PostgreSQL log prefix)
// ═══════════════════════════════════════════════════════════════════

// Full printed timestamp (including fractions and zone), PID and
// session label. Do not round to seconds or convert through Date.
const PG_LOG_PREFIX_RE =
  /^(\d{4}-\d{2}-\d{2}[ \t]+\d{2}:\d{2}:\d{2}\.\d+[ \t]+\w+[ \t]+\[(\d+)\](?:[ \t]+\S+)?)[ \t]+(ERROR|WARNING|LOG|FATAL|PANIC|DETAIL|HINT|CONTEXT|STATEMENT|QUERY):(?=\s|$)/;

const PG_HEAD_LEVELS = new Set(['ERROR','WARNING','LOG','FATAL','PANIC']);
const PG_CONTINUATION_LEVELS = new Set(['DETAIL','HINT','CONTEXT','STATEMENT','QUERY']);
const PG_CONTINUATION_ORDER: Record<string,number> = {
  DETAIL:1, HINT:2, CONTEXT:3, STATEMENT:4, QUERY:5,
};

interface PgLogPrefixInfo {identity:string; pid:string; level:string}
function parsePgLogPrefix(message: string): PgLogPrefixInfo | null {
  const m=PG_LOG_PREFIX_RE.exec(message);
  return m && {identity:m[1],pid:m[2],level:m[3]};
}

interface PidIndexEntry {
  idx: number;
  entry: RawEntry;
  level: string;
}

function reassemblePgLogPrefix(
  entries: unknown[], scopes: (FragmentScope | null)[], result: unknown[],
  nmConsumed: Set<number>, stats?: MultilineCounts,
): void {
  const groups = new Map<string,PidIndexEntry[]>();
  for(let i=0;i<entries.length;i++){
    if (nmConsumed.has(i) || result[i]!==null) continue;
    const e=entries[i];
    if(!isValidEntry(e)) continue;
    const p=parsePgLogPrefix(e.message!);
    if (!p) continue;
    if (e.pid!=null && String(e.pid)!==p.pid) {result[i]=e;continue;}
    const ts=e.timestamp ?? e.time ?? e['@timestamp'];
    const key=JSON.stringify([scopes[i]!.key,p.identity,ts]);
    const group=groups.get(key) ?? [];
    group.push({idx:i,entry:e,level:p.level});
    groups.set(key,group);
  }
  for(const group of groups.values()){
    const heads=group.filter(item=>PG_HEAD_LEVELS.has(item.level));
    if (!heads.length || heads.length===group.length) continue;
    const tails=new Map<string,PidIndexEntry[]>();
    for(const item of group) {
      if(!PG_CONTINUATION_LEVELS.has(item.level)) continue;
      const list=tails.get(item.level) ?? [];
      list.push(item);
      tails.set(item.level,list);
    }
    const lists=[...tails.values()].sort((a,b)=>PG_CONTINUATION_ORDER[a[0].level]-PG_CONTINUATION_ORDER[b[0].level]);
    // Multiple heads or repeated levels cannot be assigned by arrival
    // order. Only balanced copies with identical content are unambiguous.
    if ([heads,...lists].some(list=>list.length!==heads.length ||
      list.some(v=>v.entry.message!==list[0].entry.message))) {
      for(const item of group) result[item.idx]=item.entry;
      if(stats) stats.pg_ambiguous++;
      continue;
    }
    heads.forEach((head,i)=>{
      const parts=lists.map(list=>list[i]);
      const message=[head,...parts].map(p=>p.entry.message).join('\n');
      result[head.idx]={...head.entry,message};
      for(const part of parts) result[part.idx]=undefined;
      if(stats) stats.pg_sequences++;
    });
  }
}

// ═══════════════════════════════════════════════════════════════════
//  Method 3: Generic fragment detection (same-second grouping)
// ═══════════════════════════════════════════════════════════════════

/**
 * Regex matching lines that look like a log "head" — they start with a
 * recognisable log-level marker or timestamp prefix, indicating the start
 * of a new logical message.
 */
const GENERIC_HEAD_RE =
  /^\s*(\[?(ERROR|WARN|WARNING|INFO|NOTICE|DEBUG|FATAL|PANIC|CRITICAL|TRACE|ALERT|EMERG)\]?\s*[:\-–—⚠❌ ]|(\d{4}[-/]\d{2}[-/]\d{2}|\d{2}[-/]\d{2}[-/]\d{4})\s)/i;

/** Max lines per merged message (prevent runaway merges). */
const MAX_FRAGMENT_MERGE = 20;

/**
 * Extract a second-level timestamp key from a raw entry.
 * Looks at the `timestamp` or `@timestamp` field and truncates to seconds.
 * Returns null if no usable timestamp is found.
 */
function extractTimestampSecond(e: RawEntry): string | null {
  const raw = (e as any).timestamp ?? (e as any)['@timestamp'];
  if (!raw || typeof raw !== 'string') return null;
  // ISO 8601: "2026-02-19T23:58:14.123Z" → "2026-02-19T23:58:14"
  // Syslog:   "Feb 19 23:58:14" → "Feb 19 23:58:14"
  // Truncate to second-level by dropping sub-second and everything after
  const isoMatch = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/.exec(raw);
  if (isoMatch) return isoMatch[1];
  // Syslog-style "Mon DD HH:MM:SS" — already second-level
  const syslogMatch = /^(\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2})/.exec(raw);
  if (syslogMatch) return syslogMatch[1];
  return raw.slice(0, 19); // fallback: first 19 chars
}

/**
 * Returns true if a message looks like a continuation fragment rather
 * than the start of a new log entry.
 *
 * Conservative patterns only (to avoid false joins):
 *   1. Indented lines (leading whitespace)
 *   2. Java/JS stack trace lines ("at ...")
 *   3. Elided stack frames ("... N more")
 *   4. Java chained exceptions ("Caused by:")
 */
function isFragment(message: string): boolean {
  if (GENERIC_HEAD_RE.test(message)) return false;

  if (/^\s+/.test(message)) return true;
  if (/^at\s+/.test(message)) return true;
  if (/^\.\.\.\s*\d+\s+(?:more|lines?)/i.test(message)) return true;
  if (/^Caused by:\s+/i.test(message)) return true;
  return false;
}

/** Index entry for the generic fragment group map. */
interface GenericGroupEntry {
  idx: number;
  entry: RawEntry;
  message: string;
  isHead: boolean;
}

/**
 * Generic fragment reassembly.
 *
 * Groups remaining (unprocessed) entries by (host, program, timestamp_second).
 * Within each group, "head" lines absorb subsequent "fragment" lines.
 *
 * @param entries     Full batch
 * @param result      Output array (indexed by original position)
 * @param consumed    Indices already consumed by Methods 1 & 2
 */
function reassembleGenericFragments(
  entries: unknown[], scopes: (FragmentScope | null)[],
  result: (unknown | null | undefined)[],
  consumed: Set<number>,
): number {
  const groups = new Map<string, GenericGroupEntry[]>();

  // Pass 1: index unprocessed entries
  for (let i = 0; i < entries.length; i++) {
    if (consumed.has(i)) continue;
    if (result[i] !== null) continue; // already placed by earlier methods

    const e = entries[i];
    if (!isValidEntry(e)) continue;

    const ts = extractTimestampSecond(e);
    if (!ts) continue;

    const key = `${scopes[i]!.key}\0${ts}`;
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push({
      idx: i,
      entry: e,
      message: e.message!,
      isHead: !isFragment(e.message!),
    });
  }

  // Pass 2: merge fragments into heads
  let mergedCount = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue; // nothing to merge

    // Identify heads and fragments
    const heads = group.filter((g) => g.isHead);
    if (heads.length === 0) continue; // no heads — leave all as-is

    // For each head, collect following fragments up to the next head
    for (let h = 0; h < heads.length; h++) {
      const head = heads[h];
      const headGroupIdx = group.indexOf(head);
      const nextHeadGroupIdx = h + 1 < heads.length
        ? group.indexOf(heads[h + 1])
        : group.length;

      const fragments: GenericGroupEntry[] = [];
      for (let f = headGroupIdx + 1; f < nextHeadGroupIdx && fragments.length < MAX_FRAGMENT_MERGE - 1; f++) {
        if (!group[f].isHead) {
          fragments.push(group[f]);
        }
      }

      if (fragments.length === 0) continue;

      // Merge: head message + fragment messages
      const parts = [head.message, ...fragments.map((f) => f.message)];
      const mergedMessage = parts.join('\n');

      result[head.idx] = { ...head.entry, message: mergedMessage };
      consumed.add(head.idx);

      for (const frag of fragments) {
        result[frag.idx] = undefined; // consumed
        consumed.add(frag.idx);
        mergedCount++;
      }
    }

    // Leading fragments are not evidence for a later head.
  }

  return mergedCount;
}

interface ProfileGroupEntry {
  idx: number;
  entry: RawEntry;
  message: string;
  hint: MultilineSourceHint;
  isHead: boolean;
}

interface ProfileReassemblyResult {
  mergedCount: number;
  matchedIndices: Set<number>;
  hintByIndex: Map<number, MultilineSourceHint>;
}

function isProfileFragment(message: string, hint: MultilineSourceHint): boolean {
  if (hint.multiline_mode === 'indent_only') {
    return /^\s+/.test(message);
  }
  if (hint.multiline_mode === 'timestamp_head') {
    if (hint.multiline_start_re) {
      hint.multiline_start_re.lastIndex = 0;
      if (hint.multiline_start_re.test(message)) return false;
      // In strict timestamp-head mode, every non-head line is treated
      // as a continuation to keep grouping deterministic for known formats.
      return true;
    }
    return isFragment(message);
  }
  return false;
}

function isProfileHead(message: string, hint: MultilineSourceHint): boolean {
  if (hint.multiline_mode === 'timestamp_head' && hint.multiline_start_re) {
    hint.multiline_start_re.lastIndex = 0;
    return hint.multiline_start_re.test(message);
  }
  return !isProfileFragment(message, hint);
}

function reassembleProfileFragments(
  entries: unknown[],
  result: (unknown | null | undefined)[],
  consumed: Set<number>,
  scopes: (FragmentScope | null)[],
): ProfileReassemblyResult {
  const groups = new Map<string, ProfileGroupEntry[]>();
  const matchedIndices = new Set<number>();
  const hintByIndex = new Map<number, MultilineSourceHint>();

  for (let i = 0; i < entries.length; i++) {
    if (consumed.has(i)) continue;
    if (result[i] !== null) continue;

    const e = entries[i];
    if (!isValidEntry(e)) continue;

    const hint = scopes[i]?.hint;
    if (!hint || hint.multiline_mode === 'generic') continue;

    matchedIndices.add(i);
    hintByIndex.set(i, hint);

    const ts = extractTimestampSecond(e);
    if (!ts) continue;

    const key = `${scopes[i]!.key}\0${ts}`;
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push({
      idx: i,
      entry: e,
      message: e.message!,
      hint,
      isHead: isProfileHead(e.message!, hint),
    });
  }

  let mergedCount = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;

    const heads = group.filter((item) => item.isHead);
    if (heads.length === 0) continue;

    for (let h = 0; h < heads.length; h++) {
      const head = heads[h];
      const headIdx = group.indexOf(head);
      const nextHeadIdx = h + 1 < heads.length ? group.indexOf(heads[h + 1]) : group.length;

      const fragments: ProfileGroupEntry[] = [];
      for (let f = headIdx + 1; f < nextHeadIdx && fragments.length < MAX_FRAGMENT_MERGE - 1; f++) {
        if (!group[f].isHead) {
          fragments.push(group[f]);
        }
      }

      if (fragments.length === 0) continue;

      const mergedMessage = [head.message, ...fragments.map((frag) => frag.message)].join('\n');
      result[head.idx] = { ...head.entry, message: mergedMessage };
      consumed.add(head.idx);

      for (const frag of fragments) {
        result[frag.idx] = undefined;
        consumed.add(frag.idx);
        mergedCount++;
      }
    }

    // Leading fragments stay independent in HTTP ingestion.
  }

  return { mergedCount, matchedIndices, hintByIndex };
}

// ═══════════════════════════════════════════════════════════════════
//  Method 4: Cross-batch fragment buffer
// ═══════════════════════════════════════════════════════════════════
//
//  When log shippers (Fluent Bit, rsyslog) flush at a 1-second interval,
//  a single multi-line error dump can span two flushes. The head line
//  arrives in batch N and is ingested normally. The property/continuation
//  lines arrive in batch N+1 with no head to merge into.
//
//  This in-memory buffer holds orphan fragments briefly so they can be
//  merged with a matching head in a subsequent batch.
//
//  Performance characteristics (enterprise-safe):
//    - O(1) Map lookup per host+program pair
//    - Bounded memory: max BUFFER_MAX_KEYS groups, max BUFFER_MAX_PER_KEY
//      fragments per group ≈ 5 MB worst case
//    - Lazy purge on each batch (no background timer / extra goroutine)
//    - Fully synchronous (no async overhead)
//    - Node.js single-threaded: no locking required
// ═══════════════════════════════════════════════════════════════════

const BUFFER_TTL_MS = 10_000;               // hold fragments max 10 seconds
const BUFFER_MAX_KEYS = 500;                 // max distinct host+program groups
const BUFFER_MAX_PER_KEY = 30;               // max fragments per group
const BUFFER_TIMESTAMP_WINDOW_MS = 5_000;    // ±5 s for head–fragment matching

interface OrphanFragment {
  entry: RawEntry;
  message: string;
  timestampMs: number;
  bufferedAt: number;
}

const _fragmentBuffer = new Map<string, OrphanFragment[]>();

function parseTimestampMs(e: RawEntry): number | null {
  const raw = (e as any).timestamp ?? (e as any)['@timestamp'];
  if (!raw) return null;
  if (typeof raw === 'number') return raw > 1e12 ? raw : raw * 1000;
  if (typeof raw !== 'string') return null;
  const d = new Date(raw);
  return isNaN(d.getTime()) ? null : d.getTime();
}

function purgeExpiredFragments(now: number): RawEntry[] {
  const expired: RawEntry[] = [];
  for (const [key, frags] of _fragmentBuffer) {
    const keep: OrphanFragment[] = [];
    for (const f of frags) {
      if (now - f.bufferedAt > BUFFER_TTL_MS) {
        expired.push(f.entry);
      } else {
        keep.push(f);
      }
    }
    if (keep.length === 0) {
      _fragmentBuffer.delete(key);
    } else if (keep.length !== frags.length) {
      _fragmentBuffer.set(key, keep);
    }
  }
  return expired;
}

function tryMergeFromBuffer(head: RawEntry, key: string): RawEntry | null {
  const ts = parseTimestampMs(head);
  if (ts === null) return null;

  const frags = _fragmentBuffer.get(key);
  if (!frags || frags.length === 0) return null;

  const matching: number[] = [];
  for (let i = 0; i < frags.length; i++) {
    if (Math.abs(frags[i].timestampMs - ts) <= BUFFER_TIMESTAMP_WINDOW_MS) {
      matching.push(i);
    }
  }
  if (matching.length === 0) return null;

  matching.sort((a, b) => frags[a].timestampMs - frags[b].timestampMs);

  const mergedMsg = head.message! + '\n' +
    matching.map(i => frags[i].message).join('\n');

  for (let i = matching.length - 1; i >= 0; i--) {
    frags.splice(matching[i], 1);
  }
  if (frags.length === 0) _fragmentBuffer.delete(key);

  return { ...head, message: mergedMsg };
}

function bufferOrphanFragment(entry: RawEntry, now: number, key: string): boolean {
  const ts = parseTimestampMs(entry);
  if (ts === null) return false;

  let frags = _fragmentBuffer.get(key);
  if (!frags) {
    if (_fragmentBuffer.size >= BUFFER_MAX_KEYS) {
      const oldestKey = _fragmentBuffer.keys().next().value;
      if (oldestKey !== undefined) _fragmentBuffer.delete(oldestKey);
    }
    frags = [];
    _fragmentBuffer.set(key, frags);
  }

  if (frags.length >= BUFFER_MAX_PER_KEY) return false;

  frags.push({
    entry: { ...entry },
    message: entry.message!,
    timestampMs: ts,
    bufferedAt: now,
  });
  return true;
}

/** Exposed for testing. */
export function _resetFragmentBuffer(): void {
  _fragmentBuffer.clear();
}

// ═══════════════════════════════════════════════════════════════════
//  Public API
// ═══════════════════════════════════════════════════════════════════

/**
 * Reassemble multiline syslog entries in a batch.
 *
 * Applies independent detection methods:
 *   1. `[N-M]` continuation headers (group-based, handles interleaving)
 *   2. PID + timestamp grouping for standard PostgreSQL log prefix
 *   3. Profile-based multiline handling (if parse profiles are configured)
 *   4. Conservative generic fragment detection (same host + program + second)
 *   5. Cross-batch fragment buffer (holds orphans for next batch)
 *
 * Entries that do not match any multiline pattern pass through unchanged.
 *
 * @param entries - Array of raw ingest entries (pre-normalisation)
 * @param sourceHints - Optional preloaded source/profile hints
 * @returns A new array with merged entries (length <= entries.length).
 */
export function reassembleMultilineEntries(
  entries: unknown[],
  sourceHints: MultilineSourceHint[] = [],
  bufferAcrossBatches = true,
  remoteIp?: string,
  stats?: MultilineCounts,
): unknown[] {
  const now = Date.now();

  // Flush expired buffer fragments → they re-enter the pipeline as standalone
  const expiredFragments = bufferAcrossBatches ? purgeExpiredFragments(now) : [];

  if ((!entries || entries.length === 0) && expiredFragments.length === 0) {
    return entries ?? [];
  }

  const original = entries ?? [];
  // Ordinary single-line traffic has no candidate for any of the grouping
  // algorithms. Avoid normalizing and resolving all those sources twice.
  if (!bufferAcrossBatches && !sourceHints.some(h => h.multiline_mode !== 'generic') &&
      !original.some(e => {
        if (!isValidEntry(e)) return false;
        if (PG_CONTINUATION_RE.test(e.message!) || isFragment(e.message!)) return true;
        const pg = parsePgLogPrefix(e.message!);
        return pg && PG_CONTINUATION_LEVELS.has(pg.level);
      })) return original;
  if (!bufferAcrossBatches && original.length < 2 &&
      (!isValidEntry(original[0]) || !PG_CONTINUATION_RE.test(original[0].message!))) return original;
  const scopes = original.map(e => fragmentScope(e,sourceHints,remoteIp));
  // All grouping methods skip isolated entries. Restore them at their
  // exact position in the output, even when other groups are merged.
  const safeEntries = original.map((entry,i) => scopes[i] ? entry : null);

  // result[i] = null means "not yet placed, will use original entry"
  // result[i] = undefined means "consumed by a merge, skip"
  // result[i] = object means "placed (merged or explicitly isolated)"
  const result: (unknown | null | undefined)[] = new Array(safeEntries.length).fill(null);
  const allConsumed = new Set<number>();
  const profileHintByIndex = new Map<number, MultilineSourceHint>();

  if (safeEntries.length > 0) {
    // Method 1: [N-M] continuation headers
    const nmConsumed = reassembleNM(safeEntries, scopes, result, stats);
    for (const idx of nmConsumed) allConsumed.add(idx);

    // Method 2: PID + timestamp grouping (on remaining entries)
    reassemblePgLogPrefix(safeEntries, scopes, result, nmConsumed, stats);

    // Mark entries already placed/consumed by Methods 1/2.
    for (let i = 0; i < result.length; i++) {
      if (result[i] !== null && result[i] !== undefined) allConsumed.add(i);
      if (result[i] === undefined) allConsumed.add(i);
    }
  }

  // Method 3: Profile-based multiline handling (if configured).
  // Runs even for single-entry batches, because profiles may explicitly
  // disable cross-batch buffering (`multiline_mode = 'none'`).
  if (sourceHints.length > 0) {
    const profileResult = reassembleProfileFragments(safeEntries, result, allConsumed, scopes);
    for (const idx of profileResult.matchedIndices) allConsumed.add(idx);
    for (const [idx, hint] of profileResult.hintByIndex) profileHintByIndex.set(idx, hint);
  }

  if (safeEntries.length > 1) {
    // Method 4: Conservative generic fragment detection for non-profile entries
    reassembleGenericFragments(safeEntries, scopes, result, allConsumed);
  }

  if (!bufferAcrossBatches && sourceHints.length) {
    // A content selector may match only after joining lines. In that case
    // retain all original records in this scope, including the fragments.
    const unsafe = new Set<string>();
    for (let i=0; i<result.length; i++) {
      const scope = scopes[i];
      if (scope && result[i] && fragmentScope(result[i],sourceHints,remoteIp)?.hint?.source_id !== scope.hint?.source_id) {
        unsafe.add(scope.key);
      }
    }
    if (unsafe.size) scopes.forEach((s,i) => { if (s && unsafe.has(s.key)) result[i]=null; });
  }

  // Method 5: Cross-batch buffer — merge buffered fragments into heads,
  // buffer new orphan fragments, and release expired ones.
  const output: unknown[] = [];
  let mergedFromBuffer = 0;
  let newlyBuffered = 0;

  // 4a. Release expired fragments as standalone events
  for (const ef of expiredFragments) {
    output.push(ef);
  }

  // 4b. Process current batch entries
  for (let i = 0; i < safeEntries.length; i++) {
    if (result[i] === undefined) continue;

    const scope = scopes[i];
    if (!scope) { output.push(original[i]); continue; }
    const entry = result[i] ?? safeEntries[i];
    if (!isValidEntry(entry)) {
      output.push(entry);
      continue;
    }

    const re = entry as RawEntry;
    const msg = re.message!;
    const wasProcessedByMethod = result[i] !== null;
    const profileHint = profileHintByIndex.get(i);
    const lineLooksLikeFragment = profileHint ? isProfileFragment(msg, profileHint) : isFragment(msg);

    // HTTP can only acknowledge what has been made durable. A buffered
    // orphan would otherwise return 400 or disappear on a worker restart.
    if (!bufferAcrossBatches) {
      output.push(entry);
      continue;
    }

    if (wasProcessedByMethod || !lineLooksLikeFragment) {
      // Head or already-merged entry — check buffer for matching fragments
      const merged = tryMergeFromBuffer(re,scope.key);
      if (merged) {
        output.push(merged);
        mergedFromBuffer++;
      } else {
        output.push(entry);
      }
    } else {
      // Unprocessed fragment — buffer it instead of ingesting
      if (bufferOrphanFragment(re, now,scope.key)) {
        newlyBuffered++;
      } else {
        // Buffer full — pass through as standalone
        output.push(entry);
      }
    }
  }

  // Logging
  const totalChanges = expiredFragments.length + mergedFromBuffer + newlyBuffered;
  if (totalChanges > 0) {
    const parts: string[] = [];
    if (mergedFromBuffer > 0) parts.push(`cross-batch-merged=${mergedFromBuffer}`);
    if (newlyBuffered > 0) parts.push(`buffered=${newlyBuffered}`);
    if (expiredFragments.length > 0) parts.push(`expired-released=${expiredFragments.length}`);
    logger.debug(
      `[${localTimestamp()}] Multiline cross-batch: ${parts.join(', ')} (buffer size=${_fragmentBuffer.size} keys)`,
    );
  }

  if (safeEntries.length > output.length) {
    logger.debug(
      `[${localTimestamp()}] Multiline reassembly: ${safeEntries.length} → ${output.length} entries ` +
      `(reduced ${safeEntries.length - output.length})`,
    );
  }

  return output;
}
