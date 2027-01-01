import {observeCommitted} from '../attention/rapid.js';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { createHash } from 'node:crypto';
import { getDb } from '../../db/index.js';
import { requireAuth } from '../../middleware/auth.js';
import { PERMISSIONS } from '../../middleware/permissions.js';
import { localTimestamp } from '../../config/index.js';
import { DeliveryPrecision, loadPrecisionBoundary } from './deliveryPrecision.js';
import { discardRemainder, hasDeliveryHeader, makeSyslogTimeCorrection, expandStructuredLogs, normalizeEntry, computeNormalizedHash, flattenECS, resolveIngestOrigin, applyTimezoneOffset, applyTimezoneByName, clampFutureTimestamp } from './normalize.js';
import { redactEvent } from './redact.js';
import { ingestHttp } from './httpBudget.js';
import { discoveryFields, storageFields } from './postgresText.js';
import { matchSource, getSourceHints, invalidateSourceCache, lockBatchSources } from './sourceMatch.js';
import { ingestLedger, newFlow, DeliveryBatch, startFlowSnapshot } from './ingestFlow.js';
import { textPrefix } from '../llm/textPrefix.js';
import { adaptFluentOtlp } from './fluentOtlp.js';
import { adaptSyslog, resolveSyslogSource, syslogHeader } from './syslogWire.js';
import { reassembleMultilineEntries } from './multiline.js';
import type { MultilineSourceHint } from './multiline.js';
import { applyProfileExtraction, getParseProfile } from './parseProfiles.js';
import type { IngestEntry, IngestResponse } from '../../types/index.js';

const MAX_BATCH_SIZE = 1000;
// A collector flush may exceed the public API limit during retries. Keep the
// HTTP body limit and a separate hard cap, with small SQL inserts throughout.
const MAX_COLLECTOR_BATCH = 8192;
const MAX_AUTHENTICATED_FLUSH = 65_536;

// In-memory only. Multiline spreads the head's properties, and every JSON
// line inherits its envelope's index. A symbol cannot arrive from the wire,
// be serialized or participate in normalized fields, hashes or metadata size.
const ORIGINAL_INDEX = Symbol('ingest.originalIndex');

/**
 * Extract the entries array from the request body.
 *
 * Accepts three formats for maximum log-shipper compatibility:
 *   1. { "events": [ ... ] }           — canonical format
 *   2. [ { ... }, { ... } ]            — bare JSON array (rsyslog omhttp, Fluent Bit batch)
 *   3. { "message": "...", ... }       — single event object (one-at-a-time shippers)
 */
function extractEntries(body: unknown): unknown[] | null {
  if (!body) return null;

  // Format 2: bare JSON array
  if (Array.isArray(body)) {
    return body.length > 0 ? body : null;
  }

  if (typeof body === 'object') {
    const obj = adaptFluentOtlp(body) as Record<string, unknown>;

    // Format 1: { events: [...] }
    if (Array.isArray(obj.events)) {
      return (obj.events as unknown[]).length > 0 ? (obj.events as unknown[]) : null;
    }

    // Format 3: single event object (must have "message" to be a valid event)
    if (['message', 'msg', 'short_message', 'body'].some(key => typeof obj[key] === 'string')) {
      return [obj];
    }
  }

  return null;
}

/**
 * Align message field aliases for multiline preprocessing.
 * Ingest accepts `msg` / `short_message` / `body`, while multiline logic
 * expects `message`. We normalize aliases early so profile/multiline behavior
 * is consistent with normalizeEntry().
 */
function normalizeMessageFieldForMultiline(entry: unknown): unknown {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const obj = entry as Record<string, unknown>;
  if (typeof obj.message === 'string') return entry;

  const alias =
    (typeof obj.msg === 'string' ? obj.msg : undefined) ??
    (typeof obj.short_message === 'string' ? obj.short_message : undefined) ??
    (typeof obj.body === 'string' ? obj.body : undefined);

  if (!alias) return entry;
  return { ...obj, message: alias };
}

// The auth pre-handler runs before this wrapper. A tag alone never grants the
// extended budget. Keep one transaction and one clock across the entire flush.
function boundedBatch(handle: (
  request: FastifyRequest, reply: FastifyReply, entries: unknown[],
) => Promise<unknown>) {
  let busy = 0;
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const entries = extractEntries(request.body);
    if (!entries) {
      ingestLedger.record({ bad_requests: 1 });
      return reply.code(400).send({
        error: 'Request body must be: {"events":[...]}, a JSON array [...], or a single event object.',
      });
    }
    const collector = entries.length > MAX_BATCH_SIZE &&
      entries.every(v => v !== null && typeof v === 'object' && !Array.isArray(v) &&
        (v as IngestEntry).collector === 'fluent-bit');
    const limit = !collector ? MAX_BATCH_SIZE
      : request.apiKey ? MAX_AUTHENTICATED_FLUSH : MAX_COLLECTOR_BATCH;
    if (entries.length > limit) {
      ingestLedger.record({ oversized: entries.length, bad_requests: 1 });
      return reply.code(400).send({
        error: `Batch too large. Maximum ${limit} events per request.`,
      });
    }
    if (entries.length <= MAX_COLLECTOR_BATCH) return handle(request, reply, entries);
    // Two HTTP workers on the standard collector. Let other large flushes
    // retry from the spool while small live traffic can still make progress.
    if (busy >= 2) {
      ingestLedger.record({ large_deferred: 1 });
      return reply.code(503).send({ error: 'Large deliveries busy. Retry this batch.' });
    }
    busy++;
    try {
      return await handle(request, reply, entries);
    } finally {
      busy--;
    }
  };
}

/**
 * POST /api/v1/ingest
 *
 * Accept a batch of log entries, normalize, redact, match source, persist.
 * Auth: API key with scope 'ingest' or 'admin'.
 * OWASP: A01 (auth), A03 (parameterized queries via Knex).
 */
export async function registerIngestRoutes(app: FastifyInstance): Promise<void> {
  const boundary = await loadPrecisionBoundary(getDb());
  startFlowSnapshot(app);
  const replayPath = '/api/v1/ingest/replay';
  const handler = boundedBatch(async (request, reply, rawEntries) => {
      // A separate path fails closed on older backends. Only a configured
      // API key can replay a complete collector flush. Hash before adapting.
      const replay = request.routeOptions?.url === replayPath;
      if (replay && !request.apiKey) return reply.code(403).send({error:'Ingestion key required.'});
      if (replay && (!Array.isArray(request.body) || !rawEntries.every(row => {
        const value = row as IngestEntry;
        return value?.collector === 'fluent-bit' && typeof value.timestamp === 'string' &&
          /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(value.timestamp) &&
          Number.isFinite(Date.parse(value.timestamp)) &&
          new Date(value.timestamp).toISOString() === value.timestamp.slice(0,23) + 'Z';
      }))) return reply.code(422).send({error:'Expected a complete timestamped Fluent Bit flush.'});
      const receipt = replay ? createHash('sha256').update(JSON.stringify(rawEntries)).digest('hex') : undefined;
      const flow = newFlow();
      flow.raw = rawEntries.length;
      flow.batches = 1;
      flow.large_flushes = Number(rawEntries.length > MAX_COLLECTOR_BATCH);
      const db = getDb();

      // ── Load pipeline config ────────────────────────────────────
      let pipelineCfg: Record<string, unknown> = {};
      try {
        const cfgRow = await db('app_config').where({ key: 'pipeline_config' }).first('value');
        pipelineCfg = cfgRow?.value
          ? (typeof cfgRow.value === 'string' ? JSON.parse(cfgRow.value) : cfgRow.value) ?? {}
          : {};
      } catch (err) {
        if (replay) return reply.code(503).send({error:'Replay configuration unavailable.'});
        app.log.warn(`[${localTimestamp()}] Pipeline config read failed, using defaults: ${err}`);
      }

      // ── Multiline reassembly (e.g. PostgreSQL continuation lines) ──
      // Merges related multi-line log entries into a single event before
      // normalisation.  Controlled by pipeline_config.multiline_reassembly.
      // ── Timestamp correction settings ──────────────────────────
      const maxFutureDriftSeconds = typeof pipelineCfg.max_future_drift_seconds === 'number'
        ? pipelineCfg.max_future_drift_seconds
        : 300; // default: 5 minutes
      let entries = rawEntries.map((entry,index) => {
        const adapted = normalizeMessageFieldForMultiline(
          adaptSyslog(adaptFluentOtlp(entry), maxFutureDriftSeconds));
        return adapted && typeof adapted === 'object' && !Array.isArray(adapted)
          ? { ...adapted, [ORIGINAL_INDEX]:index } : adapted;
      });
      const multilineEnabled = pipelineCfg.multiline_reassembly !== false; // default: enabled
      if (multilineEnabled) {
        let sourceHints: MultilineSourceHint[] | undefined;
        try {
          sourceHints = await getSourceHints(db);
        } catch {
          if (replay) return reply.code(503).send({error:'Replay source hints unavailable.'});
          // Without a reliable rule set, keep all original records separate.
        }
        const before = entries.length;
        if (sourceHints?.length) entries = reassembleMultilineEntries(entries, sourceHints, false, request.ip, flow);
        flow.merged = before - entries.length;
        if (entries.length < before) {
          app.log.debug(
            `[${localTimestamp()}] Multiline reassembly: ${before} → ${entries.length} entries (merged ${before - entries.length})`,
          );
        }
      }

      const maxEventMsgLen = typeof pipelineCfg.max_event_message_length === 'number'
        ? pipelineCfg.max_event_message_length
        : 8192;

      // Pre-load per-system timezone settings (one lightweight query per batch)
      const tzOffsetMap = new Map<string, number>();
      const tzNameMap = new Map<string, string>();
      try {
        const systems = await db('monitored_systems')
          .where(function() {
            this.whereNotNull('tz_offset_minutes').orWhereNotNull('tz_name');
          })
          .select('id', 'tz_offset_minutes', 'tz_name');
        for (const sys of systems) {
          if (sys.tz_name && typeof sys.tz_name === 'string') {
            tzNameMap.set(sys.id, sys.tz_name);
          } else if (typeof sys.tz_offset_minutes === 'number' && sys.tz_offset_minutes !== 0) {
            tzOffsetMap.set(sys.id, sys.tz_offset_minutes);
          }
        }
      } catch {
        if (replay) return reply.code(503).send({error:'Replay clock settings unavailable.'});
        // Non-critical — proceed without timezone correction
      }

      // ── Discovery buffer for unmatched events ────────────────
      let discoveryEnabled = false;
      try {
        const discRow = await db('app_config').where({ key: 'discovery_config' }).first('value');
        if (discRow) {
          const discCfg = typeof discRow.value === 'string' ? JSON.parse(discRow.value) : discRow.value;
          discoveryEnabled = discCfg?.enabled !== false;
        } else {
          discoveryEnabled = true; // default: enabled
        }
      } catch { /* non-critical */ }
      const discoveryRows: ReturnType<typeof discoveryFields>[] = [];
      const projected = { unicode_repaired: 0 };

      let inserted = 0;
      let rejected = 0;
      let futureClamped = 0;
      const errors: string[] = [];
      const receivedAt = new Date().toISOString(); // Single timestamp for entire batch

      // Bound total work after expansion. A complete input envelope is kept
      // intact when the remaining capacity cannot accommodate all its lines.
      entries = expandStructuredLogs(entries, receivedAt, Math.max(0, MAX_BATCH_SIZE - entries.length));

      flow.expanded = entries.length - (flow.raw - flow.merged);
      const deliveries = new DeliveryBatch();
      const precision = new DeliveryPrecision(boundary);
      let accepted = 0;
      const correctClock = makeSyslogTimeCorrection(receivedAt);
      const clockWarnings = new Map<string,number>();

      // Collect rows for batch insert
      const unique: any[] = [];
      const committed = new Set<string>();

      for (let i = 0; i < entries.length; i++) {
        if (flow.large_flushes && i && i % 512 === 0) await yieldTurn();
        const entry = entries[i];

        // Guard: skip null/undefined/non-object entries
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          rejected++;
          flow.invalid++;
          errors.push(`Entry ${i}: must be a non-null object.`);
          continue;
        }

        // 1. Flatten ECS nested fields (e.g. from OTel/Beats agents), then normalize
        flattenECS(entry as Record<string, unknown>);
        const normalized = normalizeEntry(entry as IngestEntry);
        if (!normalized) {
          rejected++;
          flow.blank++;
          errors.push(`Entry ${i}: missing or empty "message" field.`);
          continue;
        }

        if (normalized.message.length > maxEventMsgLen) {
          flow.truncated++;
          normalized.message = textPrefix(normalized.message, maxEventMsgLen) + ' [...truncated]';
        }

        // 1b. Source-IP resolution: ensure source_ip reflects the REAL origin.
        //
        //  Problem: Docker NATs UDP packets, so Fluent Bit's source_address_key
        //  produces the Docker bridge gateway IP (e.g. 172.17.0.1) instead of the
        //  actual device IP. The syslog header's `host` field survives NAT because
        //  it's inside the payload.
        //
        //  Strategy:
        //   a) If source_ip is missing entirely, fall back to request.ip.
        //   b) If source_ip is a Docker/container-internal IP but the syslog
        //      `host` field contains what looks like a real (non-internal) IP,
        //      prefer `host` — it came from the syslog header and is reliable.
        const header = syslogHeader(entry);
        if (header) {
          if (header.invalid) flow.syslog_invalid++;
          else flow.syslog_v1++;
          if (header.recoveredEmpty) flow.syslog_empty_recovered++;
          if (header.fallbackClock) flow.syslog_clock_fallback++;
        }
        resolveIngestOrigin(normalized, request.ip, !!header);

        // 2. Source match
        const routed = header ? await resolveSyslogSource(db, normalized, header) : undefined;
        const match = routed ? routed.match : await matchSource(db, normalized);
        if (routed?.compatibility) flow.syslog_compat++;
        if (!match) {
          rejected++;
          flow.unmatched++;
          errors.push(`Entry ${i}: no matching log source found.`);

          // Buffer unmatched event for auto-discovery (non-blocking)
          if (discoveryEnabled) {
            discoveryRows.push(discoveryFields(redactEvent(normalized)));
          }

          continue;
        }

        // 2b. Apply parse-profile extraction after source match.
        if (match.parse_profile) {
          const profile = getParseProfile(match.parse_profile);
          if (profile) {
            applyProfileExtraction(normalized, profile);
          }
        }

        // 2b. Apply per-system timezone correction (corrects RFC 3164 TZ mismatch).
        // Skip if the raw timestamp already contained timezone info (Z, +HH:MM, epoch)
        // because new Date() already converted it to correct UTC.
        if (!normalized._timestampHadTzInfo) {
          const tzName = tzNameMap.get(match.system_id);
          if (tzName) {
            normalized.timestamp = applyTimezoneByName(normalized.timestamp, tzName);
          } else {
            const tzOffset = tzOffsetMap.get(match.system_id);
            if (tzOffset) {
              normalized.timestamp = applyTimezoneOffset(normalized.timestamp, tzOffset);
            }
          }
        }

        // Raw RFC 3164 time may be zone-less even when the collector added a Z.
        const beforeClock = normalized.timestamp;
        normalized.timestamp = correctClock(entry as IngestEntry, normalized.timestamp,
          tzNameMap.get(match.system_id), tzOffsetMap.get(match.system_id));

        if (beforeClock !== normalized.timestamp) flow.corrected++;
        // 2c. Future-timestamp guard: clamp to now if too far ahead
        if (maxFutureDriftSeconds > 0) {
          const { timestamp: clampedTs, clamped } = clampFutureTimestamp(
            normalized.timestamp,
            maxFutureDriftSeconds,
          );
          if (clamped) {
            futureClamped++;
            clockWarnings.set(match.system_id, (clockWarnings.get(match.system_id) ?? 0) + 1);
            normalized.timestamp = clampedTs;
            discardRemainder(normalized);
          }
        }

        // 3. Redact (if enabled)
        const redacted = redactEvent(normalized);

        // 4. Compute normalized hash (on redacted content)
        const normalizedHash = precision.key(redacted, match);
        accepted++;
        if (!redacted.severity) flow.missing_level++;
        const payload = entry as IngestEntry;
        if (!payload.timestamp && !payload.time && !payload['@timestamp']) flow.unstable_time++;

        const original = rawEntries[(entry as { [ORIGINAL_INDEX]:number })[ORIGINAL_INDEX]];
        if (!deliveries.take(match.system_id,normalizedHash,payload,
          hasDeliveryHeader(redacted) ? () => computeNormalizedHash(redacted,match,true) : undefined,
          original as Record<string,unknown>)) continue;

        // Buffer catch-all matches for discovery so the grouping engine can
        // suggest more specific systems even when a catch-all source exists.
        if (match.isCatchAll && discoveryEnabled) {
          discoveryRows.push(discoveryFields(redacted));
        }

        // 5. Build only one row per independent delivery.
        unique.push({
          // Insertion-time locality for both UUID indexes, even during
          // historical replay. Event time and the delivery key stay independent.
          id: uuidv7(),
          system_id: match.system_id,
          log_source_id: match.log_source_id,
          received_at: receivedAt,
          timestamp: redacted.timestamp,
          ...storageFields(redacted, projected),
          normalized_hash: normalizedHash,
        });
      }

      // Do not create another Docker warning for every corrected syslog line.
      if (futureClamped) {
        app.log.warn({ futureClamped, counts: Object.fromEntries(clockWarnings) },
          'Future timestamps clamped in ingest batch');
      }

      // A normal 200 may cover partial acceptance. Never acknowledge a
      // replay that depends on a new wall clock or drops even one record.
      if (replay && (rejected || !accepted || futureClamped || flow.unstable_time ||
          flow.corrected || flow.syslog_clock_fallback || accepted !== entries.length)) {
        return reply.code(422).send({error:'Replay requires review. No rows committed.', rejected});
      }
      // Batch insert inside a transaction (all-or-nothing)
      if (unique.length > 0) {
        try {
          const persisted = await db.transaction(async (trx) => {
            if (!await lockBatchSources(trx, unique)) return false;
            if (receipt) {
              // The immutable PK serializes concurrent attempts. A failed
              // insert rolls back the receipt together with the entire flush.
              const id = uuidv5('logpulse:collector:replay:v1:' + receipt, uuidv5.URL);
              const claimed = await trx('audit_log').insert({
                id, actor:request.apiKey!.id, action:'replay', resource_type:'collector_flush',
                resource_id:receipt, details:JSON.stringify({records:flow.raw,accepted}),
              }).onConflict('id').ignore().returning('id');
              if (!claimed.length) {
                const done = await trx('audit_log').where({id,resource_id:receipt,action:'replay'}).first('id');
                if (!done) throw new Error('Inconsistent replay receipt');
                return 'seen';
              }
            }
            const CHUNK_SIZE = 100;
            for (let i = 0; i < unique.length; i += CHUNK_SIZE) {
              const pending = await precision.excludeLegacy(trx,unique.slice(i, i + CHUNK_SIZE));
              if (!pending.length) continue;
              const stored = await trx('events')
                .insert(pending)
                .onConflict(['normalized_hash', 'timestamp'])
                .ignore()
                .returning(['system_id','id']);
              for (const row of stored) {
                deliveries.inserted(row.system_id);
                if(!replay) committed.add(row.id);
              }
              inserted += stored.length;
            }
            return true;
          });
          if (persisted === 'seen') return reply.code(200).send({
            receipt, records:flow.raw, already_committed:true, inserted:0, rejected:0,
          });
          if (!persisted) {
            invalidateSourceCache();
            ingestLedger.record({ aborted: flow.raw, unsuccessful: 1 });
            return reply.code(503).send({ error: 'Sources changed during ingestion. Retry this batch.' });
          }
        } catch (err) {
          // Knex errors may include the SQL text of a whole batch.
          const code = (err as { code?: unknown })?.code;
          const sqlstate = typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'unknown';
          ingestLedger.record({ aborted: flow.raw, unsuccessful: 1, db_failures: 1,
            db_encoding_failures: Number(sqlstate === '22021' || sqlstate === '22P05') });
          app.log.error({ sqlstate, records: flow.raw }, 'Ingest batch insert failed');
          return reply.code(500).send({ error: 'Failed to persist events.' });
        }
      }

      if(!replay && committed.size) observeCommitted(unique,committed);

      // Flush discovery buffer (non-blocking, fire-and-forget)
      if (discoveryRows.length > 0 && !replay) {
        db.batchInsert('discovery_buffer',discoveryRows,250)
          .catch(() => {
            ingestLedger.record({ discovery_failures: 1 });
            app.log.debug('Discovery buffer insert failed');
          });
      }

      // Preserve the existing accepted count and successful response on idempotent replay.
      const diagnostics = ingestLedger.recordSources(deliveries);
      const duplicates = accepted - inserted;
      ingestLedger.record({
        ...flow, ...projected, ...diagnostics, accepted, inserted, clamped: futureClamped,
        within_batch: accepted - unique.length, previously_seen: unique.length - inserted,
        precise_records: precision.records, precision_splits: precision.splits(unique), legacy_replays: precision.legacyReplays,
        separated: deliveries.separated, partial: Number(!!accepted && !!rejected),
        unsuccessful: Number(!accepted),
      });
      app.log.debug(
        { accepted, inserted, duplicates, rejected, ...projected, futureClamped, ip: request.ip },
        `[${localTimestamp()}] Ingest complete`,
      );

      const response: IngestResponse & { inserted: number; duplicates: number; unicode_repaired?: number } =
        { accepted, inserted, duplicates, rejected };
      // Distinct projected rows in this batch. Replays still need projection.
      if (projected.unicode_repaired) response.unicode_repaired = projected.unicode_repaired;
      if (errors.length > 0) {
        response.errors = errors;
      }

      return reply.code(accepted > 0 ? 200 : 400).send(receipt
        ? {...response, receipt, records:flow.raw, already_committed:false} : response);
    });
  for (const path of ['/api/v1/ingest', replayPath]) {
    app.post(path, { ...ingestHttp(), preHandler: requireAuth(PERMISSIONS.INGEST) }, handler);
  }
}
