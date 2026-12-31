import type { Knex } from 'knex';
import { createHash } from 'node:crypto';
import { logger } from '../../config/logger.js';
import { ZERO_SCORE_WINDOW_SUMMARY } from '../llm/llmCircuit.js';
import { filterText, loadPrivacyFilterConfig, PRIVACY_FILTER_DEFAULTS, type PrivacyFilterConfig } from '../llm/llmPrivacyFilter.js';
import { observeVectorWorker } from './vectorHealth.js';
import { LOG_VECTOR_MODEL, logVector } from './logVector.js';

const sources = { template: 'message_templates', summary: 'meta_results' } as const;
type Kind = keyof typeof sources;
const kinds = Object.keys(sources) as Kind[];
const active = new WeakSet<Knex>();
const startupChecked = new WeakSet<Knex>();
const hints = { template: new Set<string>(), summary: new Set<string>() };
const newTemplates = new Set<string>();
const hintLimit = 2048;
const hintPage = 64;
const noData = 'No eligible events in this window. No risk assessment available.';
const progress = 'logpulse_vector_progress';
const lock = '733088271980238';
const uuid = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;

function settings(privacy: PrivacyFilterConfig) {
  // Even installations with optional cloud masking disabled get local masking.
  const config = { ...PRIVACY_FILTER_DEFAULTS, llm_filter_enabled:true, filter_urls:true,
    custom_patterns: privacy.custom_patterns ?? [] };
  const signature = createHash('sha256').update(JSON.stringify(config.custom_patterns)).digest('hex').slice(0,16);
  return { config, model: LOG_VECTOR_MODEL + '/' + signature };
}

// Explicit opt-in. No extension installation, database-wide search_path or
// privilege changes. The previous backend can operate with these tables present.
export async function installVectorStore(db: Knex) {
  await db.transaction(async t => {
    await t.raw("SET LOCAL lock_timeout='400ms'");
    await t.raw("SET LOCAL statement_timeout='3s'");
    await t.raw('SELECT pg_advisory_xact_lock(?::bigint)',[lock]);
    const ext = await t.raw(`SELECT 1 FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace
      WHERE e.extname='vector' AND n.nspname='logpulse_vec' AND has_schema_privilege(n.oid,'USAGE')`);
    if (!ext.rows.length) throw Error('Enable pgvector in schema logpulse_vec first');
    await t.raw(`CREATE TABLE IF NOT EXISTS public.${progress} (
      kind text PRIMARY KEY, cursor uuid, model text, next_sweep timestamptz,
      examined bigint NOT NULL DEFAULT 0, written bigint NOT NULL DEFAULT 0,
      updated_at timestamptz, enabled boolean NOT NULL DEFAULT true)`);
    for (const kind of kinds) {
      const name = 'logpulse_' + kind + '_vectors';
      await t.raw(`CREATE TABLE IF NOT EXISTS public.${name} (
        source_id uuid PRIMARY KEY REFERENCES public.${sources[kind]}(id) ON DELETE CASCADE,
        system_id uuid NOT NULL, at timestamptz NOT NULL, model text NOT NULL,
        content_hash bytea NOT NULL, embedding logpulse_vec.sparsevec(1048576) NOT NULL)`);
      await t.raw(`CREATE INDEX IF NOT EXISTS ${name}_owner_time ON public.${name}(system_id,at)`);
      await t(progress).insert({kind}).onConflict('kind').ignore();
    }
  });
}

export function queueVector(kind: Kind, id: string, inserted = false) {
  // Hints never block ingestion. Overflow and interrupted writes are repaired
  // by the UUID sweep, including inserts behind the last durable cursor.
  if (!uuid.test(id)) return;
  if (kind === 'summary') {
    if (hints.summary.size < hintLimit) hints.summary.add(id);
    return;
  }
  if (newTemplates.has(id)) return;
  if (!inserted) {
    if (hints.template.size + newTemplates.size < hintLimit) hints.template.add(id);
    return;
  }
  // Promote a reuse queued before the insert notification. Keep the same
  // total bound and let a new template displace a refresh, never the reverse.
  hints.template.delete(id);
  if (hints.template.size + newTemplates.size >= hintLimit) {
    const oldest = hints.template.values().next().value;
    if (oldest === undefined) return;
    hints.template.delete(oldest);
  }
  newTemplates.add(id);
}

function takeHints(queue: Set<string>, count: number) {
  const ids: string[] = [];
  for (const id of queue) {
    if (ids.length === count) break;
    ids.push(id);
  }
  return ids;
}

// On SQL_ASCII, left() counts bytes, so a prefix can end in the middle
// of a UTF-8 character. Convert the bounded prefix to bytea in the server's
// native byte encoding before hashing or crossing the client boundary.
// Keep the previous UTF-8 digest on every previously valid prefix.
const prefixBytes = (expr:string,limit:number) =>
  `convert_to(left(${expr},${limit}), (CASE WHEN getdatabaseencoding()='SQL_ASCII' THEN 'SQL_ASCII' ELSE 'UTF8' END)::name)`;
const digest = (expr:string) => `sha256(${prefixBytes("coalesce("+expr+",'')",2048)})`;
type Source = {id:string; owner:string|null; at:string; body:Uint8Array|null; hash:string|null; unchanged:boolean; present:boolean};

export function decodeVectorPrefix(bytes:Uint8Array|null,limit:number):string|null {
  if (bytes==null) return null;
  // A fresh decoder intentionally leaves an incomplete trailing character
  // buffered only at the cut. Interior corruption cannot become evidence.
  try {
    return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes,{stream:bytes.length===limit});
  } catch { return null; }
}

// On restart a committed publication can outlive its in-memory hint. Read
// only the recent end of idx_meta_results_created_at, before any joins or
// filtering. There is no counterpart for message_templates.created_at.
// Keep the live page intact, with at most 32 additional IDs on this tick.
async function recentMissingSummaries(t:Knex.Transaction, hot:string[], limit:number):Promise<string[]> {
  const { rows } = await t.raw(`
    WITH recent AS MATERIALIZED (
      SELECT id, window_id, created_at, summary NOT IN ('',?,?) AS useful
      FROM public.meta_results
      WHERE created_at BETWEEN now()-interval '1 hour' AND now()
      ORDER BY created_at DESC LIMIT 256
    ), latest AS (
      SELECT DISTINCT ON (window_id) id, window_id, created_at, useful FROM recent
      ORDER BY window_id, created_at DESC, id DESC
    )
    SELECT m.id FROM latest m
    JOIN public.windows w ON w.id=m.window_id
    WHERE m.useful AND w.trigger <> 'manual' AND w.system_id IS NOT NULL
      AND NOT (m.id=ANY(?::uuid[]))
      AND NOT EXISTS (SELECT 1 FROM public.logpulse_summary_vectors v WHERE v.source_id=m.id)
    ORDER BY m.created_at DESC, m.id DESC LIMIT ?`,
    [noData,ZERO_SCORE_WINDOW_SUMMARY,hot,Math.min(hintPage / 2,limit)]);
  return rows.map((row:{id:string})=>row.id);
}

async function page(t: Knex.Transaction, kind: Kind, limit: number, hot: string[],
    {config, model}:ReturnType<typeof settings>, startup=false) {
  const state = await t(progress).where({kind}).first('cursor','model',t.raw('next_sweep > now() AS sleeping'));
  const resume = state.model === model ? state.cursor : null;
  const scan = state.model !== model || !state.sleeping;
  const table = 'logpulse_' + kind + '_vectors';
  const summary = kind === 'summary';
  const source = sources[kind];
  const owner = summary ? 'w.system_id' : 's.system_id';
  const when = summary ? 'w.from_ts' : 's.created_at';
  const body = summary ? 's.summary' : 's.template_text';
  // A UUID sweep of templates used to visit the source index twice and
  // send the same IDs across the wire twice. Read the bounded range once.
  // Hints can fall on either side of the cursor and never advance it.
  const templateScan = scan && !summary;
  const ids: string[] = scan && summary ? await t(source).modify(b=>{ if (resume) b.where('id','>',resume); })
    .orderBy('id').limit(limit).pluck('id') : [];
  const repair = startup && summary && !scan ? await recentMissingSummaries(t,hot,limit) : [];
  const batch = [...new Set([...hot,...ids,...repair])];
  if (!batch.length && !scan) return { examined:0, written:0 };
  // Compute each eligible hash once on this bounded page. The worker needs
  // the source text only when building or replacing an embedding.
  const scanArgs = resume ? [resume,limit] : [limit];
  const range = templateScan ? `
    sweep AS MATERIALIZED (
      SELECT id,system_id,created_at,template_text FROM public.message_templates
      ${resume ? 'WHERE id > ?::uuid' : ''}
      ORDER BY id LIMIT ?
    ), requested AS (
      SELECT p.*, true AS swept FROM sweep p
      ${batch.length ? `UNION ALL
      SELECT h.id,h.system_id,h.created_at,h.template_text,false FROM public.message_templates h
      WHERE h.id=ANY(?::uuid[]) AND NOT EXISTS (SELECT FROM sweep p WHERE p.id=h.id)` : ''}
    ),` : '';
  const args = templateScan ? [...scanArgs,...(batch.length ? [batch] : []),model] : [model,batch];
  const rows:(Source & {swept:boolean})[] = templateScan || batch.length ? (await t.raw(`
    WITH ${range} checked AS MATERIALIZED (
      SELECT s.id, ${templateScan ? 's.swept' : 'false AS swept'}, ${owner} AS owner, ${when}::text AS at,
        v.source_id IS NOT NULL AS present, ${body} AS original,
        CASE WHEN ${owner} IS NOT NULL ${summary ? "AND w.trigger <> 'manual'" : ''}
          THEN ${digest(body)} END AS current_hash,
        CASE WHEN v.system_id=${owner} AND v.model=? AND v.at=${when}
          THEN v.content_hash END AS previous_hash
      FROM ${templateScan ? 'requested' : 'public.'+source} s
      ${summary ? 'LEFT JOIN public.windows w ON w.id=s.window_id' : ''}
      LEFT JOIN public.${table} v ON v.source_id=s.id
      ${templateScan ? '' : 'WHERE s.id=ANY(?::uuid[])'}
    )
    SELECT id, swept, owner, at, present,
      current_hash IS NOT NULL AND current_hash IS NOT DISTINCT FROM previous_hash AS unchanged,
      CASE WHEN current_hash IS DISTINCT FROM previous_hash THEN encode(current_hash,'hex') END AS hash,
      CASE WHEN current_hash IS NOT NULL AND current_hash IS DISTINCT FROM previous_hash
        THEN ${prefixBytes('original',2048)} END AS body
    FROM checked ORDER BY id`, args)).rows : [];
  if (templateScan) for (const row of rows) if (row.swept) ids.push(row.id);
  const put = [], remove:string[] = [];
  for (const r of rows) {
    if (r.unchanged) continue;
    const body = decodeVectorPrefix(r.body,2048);
    const vector = body && (!summary || (body!==noData && body!==ZERO_SCORE_WINDOW_SUMMARY))
      ? logVector(filterText(body,config)) : null;
    if (vector && r.hash) put.push({source_id:r.id, system_id:r.owner, at:r.at, model,
      content_hash:Buffer.from(r.hash,'hex'), embedding:vector});
    else if (r.present) remove.push(r.id);
  }
  if (remove.length) await t(table).whereIn('source_id',remove).delete();
  if (put.length) await t(table).insert(put).onConflict('source_id').merge();
  // Probing an unvectorizable publication is not evidence of recovery.
  // Preserve ordinary page counts, but only committed repairs count as work.
  const examined = repair.length
    ? rows.filter(r=>!repair.includes(r.id)).length + put.filter(r=>repair.includes(r.source_id)).length
    : rows.length;
  // Avoid constant progress-table writes while in tail-only mode.
  if (scan || put.length || remove.length) await t(progress).where({kind}).update({
    ...(scan ? {cursor: ids.length===limit ? ids.at(-1) : null,
      next_sweep: ids.length===limit ? null : t.raw("now()+interval '12 hours'")} : {}),
    model, examined:t.raw('examined+?',[examined]), written:t.raw('written+?',[put.length]), updated_at:t.fn.now(),
  });
  return { examined, written:put.length };
}

export async function indexVectorPage(db:Knex, limit=192) {
  return runVectorPage(db,limit);
}

// A combined read has a single 1.5 s statement budget. Back off on
// cancellation in this phase only. Never advance a failed cursor or reduce
// the summary budget. Recovery requires real progress, not an idle tick.
export class TemplatePageBudget {
  private limit = 192;
  private successes = 0;
  get size() { return this.limit; }
  get hints() { return Math.max(16,this.limit / 3); }
  failed(phase:Kind|null,error:unknown) {
    this.successes = 0;
    if (phase === 'template' && (error as {code?:string}|null)?.code === '57014') {
      this.limit = Math.max(24,this.limit / 2);
    }
  }
  completed(examined:number) {
    if (examined > 0 && this.limit < 192 && ++this.successes >= 8) {
      this.limit *= 2;
      this.successes = 0;
    }
  }
}

async function runVectorPage(db:Knex, limit:number, phase?:(kind:Kind|null)=>void, budget?:TemplatePageBudget) {
  if (!Number.isInteger(limit) || limit<1 || limit>512) throw Error('Invalid vector page size');
  // Leave up to 8 refreshes per page for missed backfill. Either queue may
  // use every free slot when the other runs short.
  const cap = budget?.hints ?? hintPage;
  const fresh = takeHints(newTemplates, cap - Math.min(8, hints.template.size));
  const pending = {template:takeHints(hints.template, cap - fresh.length),
    summary:takeHints(hints.summary, hintPage)};
  const result = await db.transaction(async t=>{
    await t.raw("SET LOCAL lock_timeout='180ms'");
    await t.raw("SET LOCAL statement_timeout='1500ms'");
    await t.raw("SET LOCAL max_parallel_workers_per_gather=0");
    // The installation check and a cache miss on app_config must obey the
    // same timeouts as the indexing page, before a stalled query can block retries.
    if (!(await t.raw("SELECT to_regclass('public.logpulse_vector_progress') IS NOT NULL AS ok")).rows[0].ok) return null;
    if (!(await t.raw('SELECT pg_try_advisory_xact_lock(?::bigint) AS ok',[lock])).rows[0].ok) return undefined;
    if ((await t(progress).where({enabled:true}).whereIn('kind',kinds).pluck('kind')).length !== kinds.length) return null;
    const cfg = settings(await loadPrivacyFilterConfig(t));
    phase?.('template');
    const template = await page(t,'template',budget?.size ?? limit,[...fresh,...pending.template],cfg);
    phase?.('summary');
    const summary = await page(t,'summary',limit,pending.summary,cfg,
      !db.isTransaction && !startupChecked.has(db));
    phase?.(null);
    return {template,summary};
  });
  if (result === null) active.delete(db);
  if (result) {
    // Only a successful enabled transaction consumes the startup check.
    // Lock contention, rollback and a nested savepoint must not consume it.
    if (!db.isTransaction) startupChecked.add(db);
    active.add(db);
    // Remove only what was observed in each queue. A promotion while SQL
    // was running remains pending in newTemplates for the next pass.
    for (const id of fresh) newTemplates.delete(id);
    for (const kind of kinds) for (const id of pending[kind]) hints[kind].delete(id);
  }
  return result;
}

export function startVectorWorker(db:Knex) {
  const monitor = observeVectorWorker(db);
  const budget = new TemplatePageBudget();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const vectorTick = async () => {
    if (stopped) return;
    let delay = 60_000;
    let phase: Kind|null = null;
    try {
      const result = await runVectorPage(db,192,kind=>{ phase=kind; },budget);
      if (stopped) { active.delete(db); return; }
      monitor.health.completed(result);
      if (result) budget.completed(result.template.examined);
      if (result) delay = result.template.examined || result.summary.examined ? 3500 : 15000;
    } catch (err) {
      active.delete(db);
      monitor.health.failed(err,phase);
      budget.failed(phase,err);
      logger.warn('LogPulse vector indexing deferred', {reason:monitor.health.snapshot().reason});
    }
    if (!stopped) timer = setTimeout(vectorTick,delay).unref();
  };
  timer = setTimeout(vectorTick,12_000).unref();
  return () => { stopped=true; clearTimeout(timer); monitor.stop(); active.delete(db); };
}

export type SimilarSummary = {
  id:string; system_id:string; from_ts:string; to_ts:string; summary:string;
  findings:unknown; action:string|null; similarity:number; bucket:number;
};

const dateFmt = 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"';
const distance = 'v.embedding OPERATOR(logpulse_vec.<=>) ?::logpulse_vec.sparsevec(1048576)';

// Only published automatic windows can reach Ask AI. Recheck the source,
// owner, content and current revision even when the worker is catching up.
export async function vectorHits(db:Knex,q:string,ids:string[],from:string|undefined,until:string,
  privacy:PrivacyFilterConfig, witnesses:string[]=[]):Promise<SimilarSummary[]> {
  // No expansion for addresses, explicit codes or identifiers.
  if (!active.has(db) || !ids.length || /[0-9@_/:=]|[\w-]\.[a-z]/i.test(q)) return [];
  const {config,model} = settings(privacy);
  const query = logVector(filterText(q,config));
  if (!query) return [];
  const lo = from ?? '-infinity';
  const lookup = async (templates:boolean):Promise<SimilarSummary[]> => db.transaction(async t=>{
    await t.raw('SET TRANSACTION READ ONLY');
    await t.raw("SET LOCAL statement_timeout='650ms'");
    await t.raw("SET LOCAL lock_timeout='90ms'");
    await t.raw("SET LOCAL max_parallel_workers_per_gather=0");
    // Template matches can only strengthen a published report. No event text,
    // standalone template or owner-wide guess is used. Probe a bounded set
    // of cited IDs in their own windows, never a scan of message bodies.
    const proximity = templates ? `
      SELECT m.id AS mid, max(1-(${distance})) AS similarity
      FROM public.windows w JOIN public.meta_results m ON m.window_id=w.id
      CROSS JOIN LATERAL (
        SELECT key FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(m.key_event_ids)='array' THEN m.key_event_ids ELSE '[]'::jsonb END
        ) x(key) LIMIT 6
      ) ref
      JOIN LATERAL (
        SELECT event.template_id,event.acknowledged_at,count(*) OVER () AS copies FROM (
          SELECT a.template_id,a.acknowledged_at FROM public.events a
          WHERE a.system_id=w.system_id AND a."timestamp">=w.from_ts AND a."timestamp"<w.to_ts
            AND a.id=CASE WHEN ref.key ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' THEN ref.key::uuid END
          LIMIT 2
        ) event
      ) e ON e.copies=1 AND e.acknowledged_at IS NULL
      JOIN public.logpulse_template_vectors v ON v.source_id=e.template_id AND v.system_id=w.system_id
      JOIN public.message_templates s ON s.id=v.source_id AND s.system_id=w.system_id
      WHERE w.id=ANY(?::uuid[]) AND w.system_id=ANY(?::uuid[]) AND w.trigger<>'manual'
        AND w.from_ts>=?::timestamptz AND w.to_ts<=?::timestamptz
        AND v.model=? AND v.content_hash=${digest('s.template_text')}
      GROUP BY m.id` : `
      SELECT v.source_id AS mid, 1-(${distance}) AS similarity
      FROM public.logpulse_summary_vectors v WHERE v.model=? AND v.system_id=ANY(?::uuid[])
        AND v.at>=?::timestamptz AND v.at<?::timestamptz
      ORDER BY similarity DESC, v.at DESC, v.source_id`;
    const args = templates ? [query,witnesses.slice(0,20),ids,lo,until,model] : [query,model,ids,lo,until];
    // Bound extra work when old revisions temporarily dominate the first
    // page. A page of unrelated hits cannot justify a second distance scan.
    const read = async (tail = false) => {
      const page = templates ? '' : tail ? ' LIMIT 192 OFFSET 64' : ' LIMIT 64';
      const result = await t.raw(`WITH ranked AS MATERIALIZED (${proximity}${page}), verified AS (
      SELECT w.id,w.system_id,-1 AS bucket,p.similarity,${prefixBytes('m.summary',1200)} AS summary,
        to_char(w.from_ts AT TIME ZONE 'UTC','${dateFmt}') AS from_ts,
        to_char(w.to_ts AT TIME ZONE 'UTC','${dateFmt}') AS to_ts,
        ${prefixBytes('m.recommended_action',500)} AS action,
        CASE WHEN jsonb_typeof(m.findings)='array' AND length(m.findings::text)<=16384 THEN m.findings END AS findings
      FROM ranked p JOIN public.meta_results m ON m.id=p.mid JOIN public.windows w ON w.id=m.window_id
      ${templates ? '' : 'JOIN public.logpulse_summary_vectors sv ON sv.source_id=m.id AND sv.system_id=w.system_id AND sv.at=w.from_ts AND sv.content_hash='+digest('m.summary')}
      WHERE p.similarity>=0.50 AND w.system_id=ANY(?::uuid[]) AND w.trigger<>'manual'
        AND w.from_ts>=?::timestamptz AND w.to_ts<=?::timestamptz AND m.summary NOT IN (?,?)
        AND m.id=(SELECT id FROM public.meta_results WHERE window_id=w.id ORDER BY created_at DESC,id DESC LIMIT 1)
        AND (SELECT count(*) FROM public.logpulse_vector_progress WHERE enabled AND kind IN ('template','summary'))=2
      ORDER BY p.similarity DESC,w.from_ts DESC,w.id LIMIT 12)
      SELECT hit.*, total.qualifying FROM
        (SELECT count(*)::int AS qualifying FROM ranked WHERE similarity>=0.5) total
        LEFT JOIN verified hit ON true
      ORDER BY hit.similarity DESC, hit.from_ts DESC, hit.id`,
      [...args,ids,lo,until,noData,ZERO_SCORE_WINDOW_SUMMARY]);
      const found:SimilarSummary[] = [];
      for (const row of result.rows) {
        const {qualifying:_, ...hit} = row;
        if (!hit.id) continue;
        const summary=decodeVectorPrefix(hit.summary,1200);
        if (summary) found.push({...hit,summary,action:decodeVectorPrefix(hit.action,500)});
      }
      return {found, qualifying:result.rows[0]?.qualifying};
    };
    const first = await read();
    if (!templates && first.found.length<12 && first.qualifying===64) {
      first.found.push(...(await read(true)).found);
    }
    return first.found.slice(0,12);
  });
  function unavailable(err:unknown):SimilarSummary[] {
    logger.warn('LogPulse vector lookup skipped', {code:(err as {code?:string})?.code});
    return [];
  }
  const hits:SimilarSummary[] = await lookup(false).catch(unavailable);
  if (witnesses.length) hits.push(...await lookup(true).catch(unavailable));
  const best = new Map<string,SimilarSummary>();
  for (const r of hits) if ((best.get(r.id)?.similarity ?? 0)<r.similarity) best.set(r.id,r);
  return [...best.values()].sort((a,b)=>b.similarity-a.similarity).slice(0,12);
}
