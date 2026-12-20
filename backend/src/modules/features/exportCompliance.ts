import type { Knex } from 'knex';
import { localTimestamp } from '../../config/index.js';
import { CRITERIA } from '../../types/index.js';
import { scoreToSeverity, loadSeverityBands } from './severityLabels.js';

export interface ExportParams {
  type: 'csv' | 'json';
  system_ids?: string[];
  from: string;
  to: string;
}

function publicWindows(db: Knex, params: ExportParams) {
  const query = db('windows as w')
    .whereIn('w.trigger', ['time', 'count'])
    .where('w.from_ts', '>=', params.from)
    .where('w.to_ts', '<=', params.to)
    .leftJoin('monitored_systems as sys', 'sys.id', 'w.system_id');
  if (params.system_ids?.length) query.whereIn('w.system_id', params.system_ids);
  return query;
}

/** One short notification for the same automatic windows as the export.
 * Avoid materializing thousands of summaries, raw finding texts or IDs. */
export async function complianceDigest(db: Knex, params: ExportParams): Promise<string> {
  const peak = await publicWindows(db, params)
    .joinRaw(`LEFT JOIN LATERAL (
      SELECT criterion_id, effective_value FROM effective_scores
      WHERE window_id=w.id AND system_id=w.system_id AND effective_value BETWEEN 0 AND 1
        AND criterion_id = ANY(?::int[])
      ORDER BY effective_value DESC, criterion_id ASC LIMIT 1
    ) AS p ON TRUE`, [CRITERIA.map(c=>c.id)])
    .orderByRaw('p.effective_value DESC NULLS LAST, w.to_ts DESC, w.id ASC')
    .first('sys.name as system_name', 'p.criterion_id', 'p.effective_value',
      db.raw('count(*) OVER () AS total, count(p.effective_value) OVER () AS scored'));
  if (!peak) return 'No automatic windows';
  const coverage = `${peak.scored}/${peak.total} windows scored`;
  const criterion = CRITERIA.find(c=>c.id===peak.criterion_id);
  if (!criterion || peak.effective_value == null) return coverage;
  const value = Number((Number(peak.effective_value) * 100).toFixed(2));
  return `${coverage} · peak ${value}% · ${criterion.name} · ${peak.system_name || 'Unknown'}`;
}

/**
 * Generate a compliance export (CSV or JSON) for a time range.
 * Shared by the HTTP export and scheduled notifications. Manual reports
 * belong to their requester and must never be included in either path.
 */
export async function generateComplianceExport(
  db: Knex,
  params: ExportParams,
): Promise<{ data: string; filename: string }> {
  const bands = await loadSeverityBands(db);

  // Use an allowlist and one snapshot for window visibility, metadata and
  // scores. Keep automatic windows with no result and avoid per-window reads.
  const windowQuery = publicWindows(db, params)
    .joinRaw(`LEFT JOIN LATERAL (
      SELECT analysis_confidence, summary, findings, recommended_action
      FROM meta_results WHERE window_id = w.id
      ORDER BY created_at DESC, id DESC LIMIT 1
    ) AS meta ON TRUE`)
    .joinRaw(`LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object(
        'criterion_id', criterion_id, 'effective_value', effective_value,
        'meta_score', meta_score, 'max_event_score', max_event_score
      ) ORDER BY criterion_id) AS entries
      FROM effective_scores WHERE window_id = w.id AND system_id = w.system_id
    ) AS scores ON TRUE`)
    .orderBy('w.from_ts', 'asc').orderBy('w.id', 'asc');

  const windows = await windowQuery.select(
    'w.id', 'w.system_id', 'sys.name as system_name', 'w.from_ts', 'w.to_ts',
    'meta.analysis_confidence', 'meta.summary', 'meta.findings', 'meta.recommended_action', 'scores.entries',
  );

  const records = [];

  for (const w of windows) {
    const scoreData: Record<string, any> = {};
    for (const es of w.entries ?? []) {
      const criterion = CRITERIA.find((c) => c.id === es.criterion_id);
      if (criterion) {
        scoreData[criterion.slug] = {
          effective: es.effective_value,
          severity: scoreToSeverity(es.effective_value, bands),
          meta: es.meta_score,
          max_event: es.max_event_score,
        };
      }
    }

    let findings: string[] = [];
    try {
      const parsed = typeof w.findings === 'string' ? JSON.parse(w.findings) : w.findings;
      if (Array.isArray(parsed)) findings = parsed;
    } catch { /* malformed JSON — ignore */ }

    records.push({
      system_id: w.system_id,
      system_name: w.system_name ?? 'Unknown',
      window_id: w.id,
      window_from: w.from_ts,
      window_to: w.to_ts,
      scores: scoreData,
      analysis_confidence: typeof w.analysis_confidence === 'number' ? w.analysis_confidence : null,
      summary: w.summary ?? '',
      findings,
      recommended_action: w.recommended_action ?? null,
    });
  }

  const timestamp = localTimestamp().replace(/[: ]/g, '-');

  if (params.type === 'json') {
    return {
      data: JSON.stringify({ generated_at: localTimestamp(), records }, null, 2),
      filename: `compliance-export-${timestamp}.json`,
    };
  }

  // CSV
  const headers = [
    'system_name', 'window_from', 'window_to',
    ...CRITERIA.map((c) => `${c.slug}_effective`),
    ...CRITERIA.map((c) => `${c.slug}_severity`),
    'analysis_confidence',
    'summary', 'findings', 'recommended_action',
  ];

  const rows = records.map((r) => [
    csvEscape(r.system_name),
    csvEscape(r.window_from),
    csvEscape(r.window_to),
    ...CRITERIA.map((c) => csvEscape(r.scores[c.slug]?.effective?.toFixed(3) ?? '')),
    ...CRITERIA.map((c) => csvEscape(r.scores[c.slug]?.severity ?? '')),
    csvEscape(typeof r.analysis_confidence === 'number' ? r.analysis_confidence.toFixed(3) : ''),
    csvEscape(r.summary),
    csvEscape(r.findings.join('; ')),
    csvEscape(r.recommended_action ?? ''),
  ]);

  const csv = [headers.join(','), ...rows.map((r) => r.join(','))].join('\r\n');
  return {
    data: csv,
    filename: `compliance-export-${timestamp}.csv`,
  };
}

/**
 * RFC 4180 compliant CSV escaping with formula injection prevention.
 * Fields starting with =, +, -, @ are prefixed with a tab to prevent
 * spreadsheet formula execution when opened in Excel/Sheets.
 */
function csvEscape(s: string | Date): string {
  // Prevent CSV formula injection (OWASP)
  let safe = s instanceof Date ? s.toISOString() : s;
  if (/^[=+\-@]/.test(safe)) {
    safe = `\t${safe}`;
  }
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}
