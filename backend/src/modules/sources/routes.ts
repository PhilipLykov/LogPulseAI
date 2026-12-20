import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { v4 as uuidv4, v5 as uuidv5 } from 'uuid';
import { getDb } from '../../db/index.js';
import { requireAuth } from '../../middleware/auth.js';
import { PERMISSIONS } from '../../middleware/permissions.js';
import { localTimestamp } from '../../config/index.js';
import { hasAddressPort } from '../ingest/selectorValue.js';
import { invalidateSourceCache } from '../ingest/sourceMatch.js';
import type { CreateLogSourceBody, LogSource, UpdateLogSourceBody } from '../../types/index.js';
import { writeAuditLog, getActorName } from '../../middleware/audit.js';
import { getParseProfile, listParseProfileSummaries } from '../ingest/parseProfiles.js';

const MAX_SELECTOR_GROUPS = 10;
const MAX_SELECTOR_RULES_PER_GROUP = 20;
const MAX_SELECTOR_PATTERN_LEN = 512;

// An accidental trailing bar matches every sender. Inspect the expression
// itself rather than evaluating it on a sample host. Literal bars inside
// character classes and escaped operators remain usable.
function emptyAlternative(pattern: string): boolean {
  let inClass = false;
  let start = 0;
  let afterBar = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '\\') { i++; continue; }
    if (inClass) { if (char === ']') inClass = false; continue; }
    if (char === '[') { inClass = true; continue; }
    if (char === '(') {
      const prefix = /^\?(?:[:=!]|<[=!]|<[^>]+>)/.exec(pattern.slice(i+1));
      i += prefix?.[0].length ?? 0;
      start = i + 1;
      afterBar = false;
    } else if (char === '|' || char === ')') {
      if ((afterBar || char === '|') && /^[\^$]*$/.test(pattern.slice(start,i))) return true;
      afterBar = char === '|';
      start = afterBar ? i + 1 : i;
    }
  }
  return afterBar && /^[\^$]*$/.test(pattern.slice(start));
}
const REQUEST_UUID = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;

function readSelector(selector: unknown): unknown {
  if (typeof selector === 'string') {
    try { return JSON.parse(selector); } catch { /* retain malformed legacy values for repair */ }
  }
  return selector;
}

const DESCRIPTION_LIMIT = 2000;
const DESCRIPTION_ERROR = 'Use a description up to 2000 characters or null to clear it.';

function normalizeDescription(input: unknown): string | null | false {
  if (input == null) return null;
  if (typeof input !== 'string') return false;
  const text = input.trim();
  // Match PostgreSQL varchar character counting. NUL and lone surrogates
  // cannot make a lossless round trip through the UTF-8 database.
  if (text.length > 2 * DESCRIPTION_LIMIT || /[\0\uD800-\uDFFF]/u.test(text)
      || [...text].length > DESCRIPTION_LIMIT) return false;
  return text || null;
}

// Use content, not clock precision. PostgreSQL jsonb can reorder keys within
// a selector, but the array of OR branches keeps its original order.
function sourceVersion(source: Omit<LogSource, 'created_at' | 'updated_at'>): string {
  const content = [source.id, source.system_id.toLowerCase(), source.label, source.priority,
    source.parse_profile ?? null, readSelector(source.selector)];
  // Preserve existing versions and request receipts for unannotated sources.
  if (source.description) content.push(source.description);
  return createHash('sha256').update(JSON.stringify(content, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
      : value)).digest('hex');
}

function sourceResponse(row: LogSource) {
  return { ...row, description: row.description ?? null, selector: readSelector(row.selector), version: sourceVersion(row) };
}

function validPriority(n: unknown): boolean {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 2147483647;
}

export function validateAndNormalizeSelector(
  selectorInput: unknown,
): { ok: true; selector: Record<string, string> | Record<string, string>[] } | { ok: false; error: string } {
  const fromArray = Array.isArray(selectorInput);
  const groups = fromArray ? selectorInput : [selectorInput];

  if (groups.length === 0) {
    return { ok: false, error: '"selector" must include at least one group.' };
  }
  if (groups.length > MAX_SELECTOR_GROUPS) {
    return { ok: false, error: `"selector" has too many groups (max ${MAX_SELECTOR_GROUPS}).` };
  }

  const normalizedGroups: Record<string, string>[] = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object' || Array.isArray(group)) {
      return { ok: false, error: '"selector" must be an object or array of objects.' };
    }

    const entries = Object.entries(group as Record<string, unknown>);
    if (entries.length === 0) {
      return { ok: false, error: 'Each selector group must contain at least one field rule.' };
    }
    if (entries.length > MAX_SELECTOR_RULES_PER_GROUP) {
      return { ok: false, error: `Selector group has too many rules (max ${MAX_SELECTOR_RULES_PER_GROUP}).` };
    }

    const normalizedGroup: Record<string, string> = {};
    for (const [fieldRaw, patternRaw] of entries) {
      const field = String(fieldRaw).trim();
      if (!field || field in Object.prototype || Object.hasOwn(normalizedGroup, field)) {
        return { ok: false, error: 'Selector fields must be unique and non-empty.' };
      }
      if (typeof patternRaw !== 'string') {
        return { ok: false, error: `Selector pattern for field "${field}" must be a string.` };
      }
      const pattern = patternRaw.trim();
      if (field === 'pid' || (field === 'program' && (/^\^?\d+\$?$/.test(pattern)
        || /^[\p{L}\p{N}_.@:-]+\[\d+\]$/u.test(pattern)))) {
        return { ok: false, error: 'A PID is not a stable source. Use host, source IP or a program name.' };
      }
      if (!pattern) {
        return { ok: false, error: `Selector pattern for field "${field}" must be non-empty.` };
      }
      if (pattern.length > MAX_SELECTOR_PATTERN_LEN) {
        return {
          ok: false,
          error: `Selector pattern for field "${field}" is too long (max ${MAX_SELECTOR_PATTERN_LEN} chars).`,
        };
      }
      if ((field === 'source_ip' || field === 'host') && hasAddressPort(pattern)) {
        return { ok: false, error: 'Enter the IP address without a port.' };
      }
      if (emptyAlternative(pattern)) {
        return { ok: false, error: 'Empty regex alternatives can match every source. Check the | separators.' };
      }
      try {
        // Compile once to fail fast on invalid regex.
        new RegExp(pattern, 'i');
      } catch {
        return { ok: false, error: `Selector pattern for field "${field}" is not a valid regex.` };
      }
      normalizedGroup[field] = pattern;
    }

    const broad = Object.values(normalizedGroup).every(p => ['.*', '^.*$', '.+', '^.+$'].includes(p));
    if (broad && groups.length > 1) {
      return { ok: false, error: 'A catch-all must be a separate source, never an OR alternative.' };
    }
    normalizedGroups.push(normalizedGroup);
  }

  return {
    ok: true,
    selector: fromArray ? normalizedGroups : normalizedGroups[0],
  };
}

/**
 * CRUD for log_sources.
 * Auth: admin scope required. Parameterized queries only (A03).
 */
export async function registerSourceRoutes(app: FastifyInstance): Promise<void> {
  const db = getDb();

  // ── PARSE PROFILE CATALOG ────────────────────────────────────
  app.get(
    '/api/v1/parse-profiles',
    { preHandler: requireAuth(PERMISSIONS.SYSTEMS_VIEW) },
    async (_request, reply) => {
      return reply.send(listParseProfileSummaries());
    },
  );

  // ── LIST (all or by system) ─────────────────────────────────
  app.get<{ Querystring: { system_id?: string } }>(
    '/api/v1/sources',
    { preHandler: requireAuth(PERMISSIONS.SYSTEMS_VIEW) },
    async (request, reply) => {
      let query = db('log_sources').orderBy('priority', 'asc').orderBy('id');
      if (request.query.system_id) {
        query = query.where({ system_id: request.query.system_id });
      }
      const sources = await query.select('*');
      return reply.send(sources.map(sourceResponse));
    },
  );

  // ── GET BY ID ───────────────────────────────────────────────
  app.get<{ Params: { id: string } }>(
    '/api/v1/sources/:id',
    { preHandler: requireAuth(PERMISSIONS.SYSTEMS_VIEW) },
    async (request, reply) => {
      const source = await db('log_sources').where({ id: request.params.id }).first();
      if (!source) return reply.code(404).send({ error: 'Log source not found' });
      return reply.send(sourceResponse(source));
    },
  );

  // ── CREATE ──────────────────────────────────────────────────
  app.post<{ Body: CreateLogSourceBody & { request_id?: unknown } }>(
    '/api/v1/sources',
    { preHandler: requireAuth(PERMISSIONS.SYSTEMS_MANAGE) },
    async (request, reply) => {
      const { system_id, label, selector, priority, parse_profile, request_id } = request.body ?? {};
      const description = normalizeDescription(request.body?.description);
      if (description === false) return reply.code(400).send({ error: DESCRIPTION_ERROR });
      let receipt: string | undefined;
      if (request_id !== undefined) {
        if (typeof request_id !== 'string' || !REQUEST_UUID.test(request_id)) {
          return reply.code(400).send({ error: '"request_id" must be a UUID v4.' });
        }
        const owner = request.currentUser?.id ? 'user:' + request.currentUser.id
          : request.apiKey?.id ? 'key:' + request.apiKey.id : null;
        if (!owner) return reply.code(401).send({ error: 'Authentication required' });
        // Only the immutable audit receipt depends on the request. The source
        // ID still comes from the server and controls priority tie-breaking.
        receipt = uuidv5(JSON.stringify(['logpulse.source-create.v1', owner, request_id.toLowerCase()]), uuidv5.URL);
      }

      if (!system_id || typeof system_id !== 'string') {
        return reply.code(400).send({ error: '"system_id" is required.' });
      }
      if (!label || typeof label !== 'string' || label.trim().length === 0) {
        return reply.code(400).send({ error: '"label" is required and must be a non-empty string.' });
      }
      if (label.trim().length > 255 || (priority !== undefined && !validPriority(priority))) {
        return reply.code(400).send({ error: 'Use a label up to 255 characters and a non-negative integer priority.' });
      }
      const validatedSelector = validateAndNormalizeSelector(selector);
      if (!validatedSelector.ok) {
        return reply.code(400).send({ error: validatedSelector.error });
      }

      let parseProfileValue: string | null = null;
      if (parse_profile !== undefined && parse_profile !== null && parse_profile !== '') {
        if (typeof parse_profile !== 'string') {
          return reply.code(400).send({ error: '"parse_profile" must be a string or null.' });
        }
        if (!getParseProfile(parse_profile)) {
          return reply.code(400).send({ error: `"parse_profile" "${parse_profile}" is not recognized.` });
        }
        parseProfileValue = parse_profile;
      }

      const id = uuidv4();
      const now = new Date().toISOString();
      const fields = { system_id, label: label.trim(), selector: validatedSelector.selector,
        priority: priority ?? 0, parse_profile: parseProfileValue,
        ...(description ? { description } : {}) };
      const audit = {
        actor: getActorName(request) ?? request.currentUser?.id,
        action: 'source_create', resource_type: 'log_source', resource_id: id,
        details: { label: fields.label, system_id, parse_profile: parseProfileValue },
        ip: request.ip, user_id: request.currentUser?.id, session_id: request.currentSession?.id,
      };
      const result = await db.transaction(async trx => {
        if (receipt) {
          // Serialize only retries of the same operation. Recheck after the
          // lock, including when the original response was lost after COMMIT.
          await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0))', [receipt]);
          const prior = await trx('audit_log').where({ id: receipt }).first('action', 'resource_type', 'resource_id', 'details');
          if (prior) {
            const conflict = { status: 409, error: 'Source request already used with different settings, or the source changed. Refresh sources.' };
            if (prior.action !== audit.action || prior.resource_type !== audit.resource_type ||
                prior.details?.version !== sourceVersion({ ...fields, id: prior.resource_id })) return conflict;
            const created = await trx('log_sources').where({ id: prior.resource_id }).forShare().first();
            if (!created || prior.details.version !== sourceVersion(created)) return conflict;
            return { created, replayed: true };
          }
        }
        const system = await trx('monitored_systems').where({id:system_id}).forShare().first('event_source');
        if (!system) return { status: 400, error: `System "${system_id}" not found.` };
        if (system.event_source === 'elasticsearch') {
          return { status: 400, error: 'Select a PostgreSQL system for incoming log sources.' };
        }
        const [created] = await trx('log_sources').insert({
          id, ...fields, selector: JSON.stringify(fields.selector),
          created_at: now, updated_at: now,
        }).returning('*');
        if (receipt) {
          // Commit both or neither. The receipt stores no request key or raw
          // selector. A deleted source cannot be resurrected by a delayed retry.
          await trx('audit_log').insert({ ...audit, id: receipt,
            details: JSON.stringify({ ...audit.details, version: sourceVersion(created) }) });
        }
        return { created, replayed: false };
      });
      if ('error' in result) return reply.code(result.status).send({ error: result.error });
      if (!result.replayed) {
        invalidateSourceCache();
        app.log.info(`[${localTimestamp()}] Log source created: id=${id}, label="${label}"`);
        if (!receipt) await writeAuditLog(db, audit);
      }
      return reply.code(201).send(sourceResponse(result.created));
    },
  );

  // ── UPDATE ──────────────────────────────────────────────────
  app.put<{ Params: { id: string }; Body: UpdateLogSourceBody & { expected_version?: unknown } }>(
    '/api/v1/sources/:id',
    { preHandler: requireAuth(PERMISSIONS.SYSTEMS_MANAGE) },
    async (request, reply) => {
      const { id } = request.params;
      const { label, selector, priority, parse_profile, expected_version } = request.body ?? {};
      if (expected_version !== undefined && (typeof expected_version !== 'string' || !expected_version.length)) {
        return reply.code(400).send({ error: '"expected_version" must be a non-empty string.' });
      }
      const updates: Record<string, any> = {};
      if (request.body?.description !== undefined) {
        const description = normalizeDescription(request.body.description);
        if (description === false) return reply.code(400).send({ error: DESCRIPTION_ERROR });
        updates.description = description;
      }

      if (label !== undefined) {
        if (typeof label !== 'string' || label.trim().length === 0) {
          return reply.code(400).send({ error: '"label" must be a non-empty string.' });
        }
        if (label.trim().length > 255) return reply.code(400).send({ error: 'Label exceeds 255 characters.' });
        updates.label = label.trim();
      }
      if (selector !== undefined) {
        const validatedSelector = validateAndNormalizeSelector(selector);
        if (!validatedSelector.ok) {
          return reply.code(400).send({ error: validatedSelector.error });
        }
        updates.selector = JSON.stringify(validatedSelector.selector);
      }
      if (priority !== undefined) {
        if (!validPriority(priority)) {
          return reply.code(400).send({ error: 'Priority must be a non-negative integer.' });
        }
        updates.priority = priority;
      }
      if (parse_profile !== undefined) {
        if (parse_profile === null || parse_profile === '') {
          updates.parse_profile = null;
        } else if (typeof parse_profile !== 'string') {
          return reply.code(400).send({ error: '"parse_profile" must be a string or null.' });
        } else if (!getParseProfile(parse_profile)) {
          return reply.code(400).send({ error: `"parse_profile" "${parse_profile}" is not recognized.` });
        } else {
          updates.parse_profile = parse_profile;
        }
      }

      const result = await db.transaction(async trx => {
        // Read and compare while holding the row until the update commits.
        // A second writer must compare against the first writer's new fields.
        const existing = await trx('log_sources').where({ id }).forNoKeyUpdate().first();
        if (!existing) return { status: 404, error: 'Log source not found' };
        if (expected_version !== undefined && expected_version !== sourceVersion(existing)) {
          return { status: 409, error: 'This source changed since it was opened. Refresh sources before saving.' };
        }
        if (updates.description === (existing.description ?? null)) delete updates.description;
        updates.updated_at = new Date().toISOString();
        const [updated] = await trx('log_sources').where({ id }).update(updates).returning('*');
        return { updated };
      });
      if (result.error) return reply.code(result.status).send({ error: result.error });
      invalidateSourceCache();

      app.log.info(`[${localTimestamp()}] Log source updated: id=${id}`);
      // A free-form operational note must never be copied into audit_log.
      const { description, selector: changedSelector, ...auditFields } = updates;

      await writeAuditLog(db, {
        actor_name: getActorName(request),
        action: 'source_update',
        resource_type: 'log_source',
        resource_id: id,
        details: {
          ...auditFields,
          ...(description !== undefined ? { description_changed: true } : {}),
          ...(changedSelector !== undefined ? { selector_changed: true } : {}),
        },
        ip: request.ip,
        user_id: request.currentUser?.id,
        session_id: request.currentSession?.id,
      });

      return reply.send(sourceResponse(result.updated));
    },
  );

  // ── DELETE ──────────────────────────────────────────────────
  app.delete<{ Params: { id: string }; Querystring: { expected_version?: unknown } }>(
    '/api/v1/sources/:id',
    { preHandler: requireAuth(PERMISSIONS.SYSTEMS_MANAGE) },
    async (request, reply) => {
      const { id } = request.params;
      const expected = request.query?.expected_version;
      if (expected !== undefined && (typeof expected !== 'string' || !expected.trim())) {
        return reply.code(400).send({ error: '"expected_version" must be a non-empty string.' });
      }
      // A route can change while the confirmation dialog is open. Serialize
      // comparison and removal with PUT and preserve unversioned API clients.
      const result = await db.transaction(async trx => {
        const row = await trx('log_sources').where({ id }).forUpdate().first();
        if (!row) return { status: 404, error: 'Log source not found' };
        if (expected !== undefined && expected !== sourceVersion(row)) {
          return { status: 409, error: 'This source changed. Review its current settings before deleting it.' };
        }
        if (await trx('log_sources').where({ id }).del() !== 1) throw new Error('Source deletion failed');
        return { deleted: row };
      });
      if (result.error) return reply.code(result.status).send({ error: result.error });
      const existing = result.deleted;
      invalidateSourceCache();

      app.log.info(`[${localTimestamp()}] Log source deleted: id=${id}`);

      await writeAuditLog(db, {
        actor_name: getActorName(request),
        action: 'source_delete',
        resource_type: 'log_source',
        resource_id: id,
        details: { label: existing.label },
        ip: request.ip,
        user_id: request.currentUser?.id,
        session_id: request.currentSession?.id,
      });

      return reply.code(204).send();
    },
  );
}
