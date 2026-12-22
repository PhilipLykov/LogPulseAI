import { lifecycle } from '../pipeline/findingLifecycle.js';
import type { Knex } from 'knex';
import { CRITERIA } from '../../types/index.js';
import { filterText, loadPrivacyFilterConfig } from '../llm/llmPrivacyFilter.js';
import { ZERO_SCORE_WINDOW_SUMMARY } from '../llm/llmCircuit.js';
import { vectorHits } from './vectorStore.js';

export interface RagScope { systemId?: string; from?: string; to?: string }

export class RagRangeError extends Error {}

// JS Date has millisecond precision. Keep PostgreSQL's remaining three
// fractional digits when converting an offset or comparing two boundaries.
function bound(value: string | undefined): { iso: string; us: bigint } | undefined {
  if (value == null || value === '') return undefined;
  const raw = typeof value === 'string' ? value.trim() : '';
  const parts = /^(\d{4}-\d\d-\d\d)(?:[T ]\d\d:\d\d(?::\d\d(?:\.(\d+))?)?(Z|[+-]\d\d:?\d\d)?)?$/i.exec(raw);
  // A date or local-looking time from the UI denotes UTC.
  const ms = Date.parse(raw.length > 10 && !parts?.[3] ? raw + 'Z' : raw);
  const fraction = parts?.[2] ?? '';
  if (!parts || !Number.isFinite(ms) || /[1-9]/.test(fraction.slice(6)) ||
      new Date(parts[1] + 'T00:00:00Z').toJSON()?.slice(0, 10) !== parts[1]) {
    throw new RagRangeError('Invalid date in Ask AI time range.');
  }
  const tail = fraction.padEnd(6,'0').slice(3,6);
  const iso = new Date(ms).toISOString();
  return { iso: tail === '000' ? iso : iso.slice(0,-1) + tail + 'Z', us: BigInt(ms)*1000n + BigInt(tail) };
}

// One JSON record per line. Data must not close the outer question/context tags.
function encoded(value: unknown): string {
  return JSON.stringify(value).replace(/[<>\u0085\u2028\u2029]/g,
    c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

function pack(rows: string[], budget: number) {
  const lines: string[] = [];
  for (const line of rows) {
    if (line.length + 1 > budget) continue;
    budget -= line.length + 1;
    lines.push(line);
  }
  return lines;
}

type Summary = {
  system_id: string; id: string; from_ts: string; to_ts: string;
  summary: string; findings: unknown; action: string | null; bucket: number;
};

function findingTexts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 4).map(x => typeof x === 'string' ? x : x?.text)
    .filter((v): v is string => typeof v === 'string' && !!v.trim());
}

// Restrict numeric terms to ASCII digits before handing them to PostgreSQL's
// regular expression engine. An errno or HTTP code is not a substring.
function termRank(text: string) {
  return `(SELECT coalesce(sum(CASE
    WHEN t.word ~ '^[0-9]+$' THEN
      CASE WHEN ${text} ~ ('(^|[^0-9])' || t.word || '([^0-9]|$)') THEN 4 ELSE 0 END
    WHEN position(t.word IN lower(${text})) > 0 THEN 1 ELSE 0 END),0)
    FROM unnest(?::text[]) AS t(word))`;
}

/** Bounded retrieval from published evidence. No raw event partitions are scanned. */
export async function buildRagContext(db: Knex, question: string, options: RagScope = {}) {
  if (options.systemId != null && (typeof options.systemId !== 'string' || !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(options.systemId))) {
    throw new RagRangeError('Invalid system identifier.');
  }
  const lower = bound(options.from);
  const upper = bound(options.to);
  if (lower && upper && lower.us >= upper.us) {
    throw new RagRangeError('Ask AI requires a start date before the end date.');
  }
  const now = Date.now();
  const historical = upper && upper.us < BigInt(now)*1000n;
  const from = lower?.iso;
  const until = historical ? upper.iso : new Date(now).toISOString();
  const privacy = await loadPrivacyFilterConfig(db);
  const clean = (v: string, max: number) => {
    const text = filterText(v, privacy);
    return text.length <= max ? text : text.slice(0, max - 1) + '…';
  };
  const q = clean(question.replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 500), 500);
  if (!q) throw new RagRangeError('A non-empty question is required.');
  const terms = [...new Set(q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])]
    .filter(t => t.length >= 3 || /^\d{2}$/.test(t)).slice(0,16);
  const relevance = (value: string) => {
    const text = value.toLowerCase();
    const words = new Set(text.match(/[\p{L}\p{N}]+/gu));
    return terms.reduce((n, term) => n + (/^\d+$/.test(term)
      ? 4 * Number(words.has(term))
      : words.has(term) ? 3 : Number(text.includes(term))), 0);
  };

  // Existing (system_id,from_ts,to_ts) index supports both boundary probes.
  // Keep microseconds until PostgreSQL splits the range into exact half-open bins.
  const bounds: {id:string; name:string; lo:string; hi:string}[] = await db('monitored_systems as s')
    .joinRaw(`
      CROSS JOIN LATERAL (
        SELECT min(w.from_ts)::text AS lo, max(w.from_ts)::text AS hi
        FROM windows w WHERE w.system_id=s.id AND w.trigger <> 'manual'
          AND w.from_ts >= ?::timestamptz AND w.from_ts < ?::timestamptz AND w.to_ts <= ?::timestamptz
      ) r`, [from ?? '-infinity', until, until])
    .modify(b => { if (options.systemId) b.where('s.id', options.systemId); })
    .whereNotNull('r.lo').select('s.id', 's.name', 'r.lo', 'r.hi');
  bounds.sort((a, b) => relevance(b.name) - relevance(a.name)
    || Date.parse(b.hi) - Date.parse(a.hi) || a.id.localeCompare(b.id));
  // Only when the system cap matters, eliminate pending-only owners before
  // choosing 30 systems. Use one set of published IDs, never a loop of queries.
  let eligible = bounds;
  if (bounds.length > 30) {
    const published = await db('windows as w').join('meta_results as m', 'm.window_id', 'w.id')
      .whereNot('w.trigger','manual').where('w.from_ts','>=',from ?? '-infinity')
      .where('w.from_ts','<',until).where('w.to_ts','<=',until).distinct('w.system_id');
    const ready = new Set(published.map(row => row.system_id));
    eligible = bounds.filter(s => ready.has(s.id));
  }
  const scope = eligible.slice(0, 30);
  const names = new Map<string, string>(scope.map(s => [s.id, clean(s.name, 160)]));
  const snippets: string[] = [];
  const reports: string[] = [];

  if (scope.length) {
    // These rows are mutable lifecycle snapshots, not a history of past states.
    // Do not reveal a later acknowledgement, recurrence or resolution as past fact.
    const findings: {
      system_id: string; text: string; resolution: string | null;
      criterion_slug: string | null; status: string; observation:unknown; resolution_meta:string|null; resolved_at?:unknown;
    }[] = await db('findings as f')
      .join('meta_results as m', 'm.id', 'f.meta_result_id')
      .join('windows as w', 'w.id', 'm.window_id')
      .whereRaw('w.system_id = f.system_id').whereNot('w.trigger', 'manual')
      .whereIn('f.system_id', [...names.keys()]).whereIn('f.status', ['open', 'acknowledged', 'resolved'])
      .where('w.to_ts', '<=', until)
      .whereRaw('greatest(f.created_at,f.last_seen_at,f.acknowledged_at,f.resolved_at) <= ?::timestamptz', [until])
      .modify(b => {
        if (from) b.whereRaw('greatest(f.created_at,f.last_seen_at,f.acknowledged_at,f.resolved_at) >= ?::timestamptz', [from]);
      })
      .orderByRaw(termRank('left(f.text,650)') + ' DESC', [terms])
      .orderByRaw("CASE f.status WHEN 'open' THEN 0 WHEN 'acknowledged' THEN 1 ELSE 2 END, " +
        "CASE f.severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END, " +
        "f.last_seen_at DESC NULLS LAST, f.id")
      .limit(128).select('f.system_id', 'f.severity', 'f.status', 'f.criterion_slug', 'f.created_at',
        'f.last_seen_at', 'f.acknowledged_at', 'f.resolved_at', 'f.occurrence_count', 'f.reopen_count', 'f.is_flapping',
        db.raw("to_jsonb(f)->'observation' AS observation,to_jsonb(f)->>'resolved_by_meta_id' AS resolution_meta,"+
          "left(f.text, 1000) AS text, left(f.resolution_evidence, 500) AS resolution"));
    const ranked = findings.map(f => {
      const { system_id, text, resolution, status, observation, resolution_meta, ...dates } = f;
      const seen=lifecycle({status,observation,resolved_at:f.resolved_at,resolved_by_meta_id:resolution_meta,
        resolution_evidence:resolution},Date.parse(until));
      // Reopen clears the previous acknowledgement. A mutable snapshot
      // cannot prove that the finding was still open on a past date.
      const record = { system: names.get(system_id), ...dates, status: historical ? undefined :
          status==='resolved' && seen.state!=='recovered'?'closed_without_verified_recovery':status,
        evidence_state:historical ? undefined : seen.state, observed_at:historical ? undefined : seen.observed_at,
        text: clean(text, 650), resolution: !historical && resolution && seen.state === 'recovered' ? clean(resolution, 300) : undefined };
      return { line: encoded(record), rank: relevance([record.system, record.text, record.resolution, f.criterion_slug].join(' ')) };
    });
    ranked.sort((a, b) => b.rank - a.rank);

    // One earliest anchor and 16 slices. Probe at most 17 * 30 * 4 windows.
    // Rank published summaries inside each slice BEFORE dropping candidates.
    // Reprocessing an old window does not change its place on the timeline.
    const ranges = scope.map(({ id, lo, hi }) => ({ id, lo, hi }));
    // A large pending queue must not cause one metadata lookup per pending window.
    const perSlice = Math.floor(30 / scope.length);
    const candidates: Summary[] = (await db.raw(`
      SELECT s.id AS system_id, b.bucket, row.id, row.summary, row.findings, row.action,
        to_char(row.from_ts AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS from_ts,
        to_char(row.to_ts AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS to_ts
      FROM jsonb_to_recordset(?::jsonb) AS s(id uuid, lo timestamptz, hi timestamptz)
      CROSS JOIN generate_series(0,16) AS b(bucket)
      CROSS JOIN LATERAL (
        SELECT w.id, w.from_ts, w.to_ts, m.summary, m.findings, m.action
        FROM (
          SELECT w.id,w.from_ts,w.to_ts FROM windows w
          WHERE w.system_id=s.id AND w.trigger <> 'manual' AND w.to_ts <= ?::timestamptz
            AND w.from_ts > CASE WHEN b.bucket=0 THEN s.lo - interval '1 microsecond'
              ELSE s.lo + (s.hi - s.lo) * ((b.bucket-1) / 16.0) END
            AND w.from_ts <= s.lo + (s.hi - s.lo) * (b.bucket / 16.0)
          ORDER BY w.from_ts DESC, w.to_ts DESC
          LIMIT ?
        ) AS w
        CROSS JOIN LATERAL (
          SELECT left(summary, 1200) AS summary, left(recommended_action, 500) AS action,
            CASE WHEN jsonb_typeof(findings) = 'array' AND length(findings::text) <= 16384
              THEN findings END AS findings
          FROM meta_results WHERE window_id=w.id ORDER BY created_at DESC, id DESC LIMIT 1
        ) m
        ORDER BY ${termRank('left(m.summary,800)')} DESC,
                 w.from_ts DESC, w.to_ts DESC, w.id
        LIMIT ?
      ) AS row`, [JSON.stringify(ranges), until, perSlice * 4, terms, perSlice])).rows;

    // An isolated published window can sit between pages in a long backlog.
    // Only for owners with no sample, locate one actual publication before
    // pulling text. Never fill an automatic gap using a private manual report.
    const represented = new Set(candidates.map(r => r.system_id));
    const missing = ranges.filter(s => !represented.has(s.id));
    if (missing.length) {
      const fallback = await db.raw(`
        WITH latest AS (
          SELECT DISTINCT ON (w.system_id) w.system_id, w.id, w.from_ts, w.to_ts, m.id AS result_id
          FROM windows w JOIN meta_results m ON m.window_id = w.id
          WHERE w.system_id = ANY(?::uuid[]) AND w.trigger <> 'manual'
            AND w.from_ts >= ?::timestamptz AND w.from_ts < ?::timestamptz AND w.to_ts <= ?::timestamptz
          ORDER BY w.system_id, w.from_ts DESC, w.to_ts DESC, w.id, m.created_at DESC, m.id DESC
        )
        SELECT l.system_id, l.id, 0 AS bucket, left(m.summary,1200) AS summary,
          to_char(l.from_ts AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS from_ts,
          to_char(l.to_ts AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS to_ts,
          left(m.recommended_action,500) AS action,
          CASE WHEN jsonb_typeof(m.findings) = 'array' AND length(m.findings::text) <= 16384
            THEN m.findings END AS findings
        FROM latest l JOIN meta_results m ON m.id = l.result_id AND m.window_id = l.id
      `, [missing.map(s => s.id), from ?? '-infinity', until, until]);
      candidates.push(...fallback.rows);
    }

    // The vector index adds scoped suggestions only. A full lexical word
    // still outranks a vector-only suggestion and the context budget stays fixed.
    const witnesses = candidates.slice().sort((a,b)=>b.from_ts.localeCompare(a.from_ts))
      .slice(0,20).map(r=>r.id);
    const hits = await vectorHits(db,q,[...names.keys()],from,until,privacy,witnesses);
    const boost = new Map(hits.map(h=>[h.id,Math.min(1,h.similarity)*2.5]));
    const known = new Set(candidates.map(r=>r.id));
    candidates.push(...hits.filter(h=>!known.has(h.id)));
    const seen = new Set<string>();
    const sorted = candidates.map(r => {
      const texts = findingTexts(r.findings);
      const relevant = relevance([names.get(r.system_id), r.summary, ...texts.map(t => t.slice(0, 200)), r.action].join(' '));
      const placeholder = r.summary === ZERO_SCORE_WINDOW_SUMMARY ||
        r.summary === 'No eligible events in this window. No risk assessment available.';
      const direct = known.has(r.id) && relevant >= 3;
      return { r, texts, relevant:relevant+(boost.get(r.id) ?? 0), placeholder, direct };
    }).sort((a, b) => b.relevant - a.relevant || Number(a.placeholder) - Number(b.placeholder)
      || b.r.from_ts.localeCompare(a.r.from_ts) || a.r.id.localeCompare(b.r.id));
    // A narrow lookup should not pay for the full inventory of unrelated
    // issues. Keep the wider budget for broad queries or many matches.
    // Only original lexical matches can set the context budget. Adding a
    // sixth related result must not double the price of a narrow lookup.
    const matches = sorted.filter(x => x.direct).length + ranked.filter(x => x.rank >= 3).length;
    const focused = matches > 0 && matches <= 5;
    snippets.push(...pack(ranked.slice(0, 50).map(f => f.line), focused ? 7_000 : 12_000));
    // Keep one representative per system/time slice before filling repeated slots.
    const rest: typeof sorted = [];
    const first = sorted.filter(item => {
      const key = item.r.system_id + '/' + item.r.bucket;
      if (seen.has(key)) { rest.push(item); return false; }
      seen.add(key);
      return true;
    });
    // Preserve additional direct matches ahead of unrelated time slices. Only
    // send one copy per system of each standard no-data/routine template.
    const templates = new Set<string>();
    const chosen = [...first, ...rest].sort((a, b) => b.relevant - a.relevant)
      .filter(({r, placeholder}) => {
        if (!placeholder) return true;
        const key = r.system_id + '/' + r.summary;
        if (templates.has(key)) return false;
        templates.add(key);
        return true;
      }).slice(0, focused ? 20 : 60);
    const values = chosen.length ? await db('effective_scores')
      .whereIn(['window_id', 'system_id'], chosen.map(({r}) => [r.id, r.system_id]))
      .select('window_id', 'criterion_id', 'effective_value') : [];
    const scores = new Map<string, Record<string, number>>();
    for (const v of values) {
      const c = CRITERIA.find(c => c.id === v.criterion_id);
      if (!c || v.effective_value == null || !Number.isFinite(Number(v.effective_value))) continue;
      const row = scores.get(v.window_id) ?? {};
      row[c.slug] = Number(Number(v.effective_value).toFixed(4));
      scores.set(v.window_id, row);
    }
    reports.push(...pack(chosen.map(({r, texts}) => encoded({
      system: names.get(r.system_id), from: r.from_ts.replace(/(\.\d{3})000Z$/, '$1Z'),
      to: r.to_ts.replace(/(\.\d{3})000Z$/, '$1Z'),
      summary: clean(r.summary, 800), effective_scores: scores.get(r.id),
      findings: texts.length ? texts.map(t => clean(t, 200)) : undefined,
      action: r.action ? clean(r.action, 300) : undefined,
    })), focused ? 10_000 : 20_000));
  }

  // Surface the strongest matches from both evidence types early. A long
  // list of unrelated open issues must not bury the first historical match.
  const findingTitle = historical
    ? '=== TRACKED FINDINGS (historical status cannot be reconstructed, lifetime counts) ==='
    : '=== TRACKED FINDINGS (review status and lifetime counts. Only evidence_state=recovered proves recovery. Active means recently observed.) ===';
  const summaryTitle = '=== ANALYSIS SUMMARIES (event time) ===';
  const context = [
    `Sample only. Requested UTC range: ${from ?? "earliest retained"} to ${until}. Systems sampled: ${scope.length}/${bounds.length}.`,
    'Complete automatic windows only. No raw logs. Missing windows or scores mean unknown. Totals cannot be inferred.',
    findingTitle, ...snippets.slice(0, 5),
    summaryTitle, ...reports.slice(0, 5),
    ...(snippets.length > 5 ? [findingTitle, ...snippets.slice(5)] : []),
    ...(reports.length > 5 ? [summaryTitle, ...reports.slice(5)] : []),
  ].join('\n');
  return {
    userContent: `<context>\n${context}\n</context>\n\n<question>\n${encoded(q)}\n</question>`,
    count: snippets.length + reports.length,
  };
}
