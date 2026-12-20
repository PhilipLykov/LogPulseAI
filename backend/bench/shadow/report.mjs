/**
 * Read-only paired shadow report for the PG schemas in both releases.
 * Source labels never see a version's parsed severity, model scores or findings.
 * A zero denominator means "unmeasured". These sparse labels do not establish
 * overall precision or prevalence. Severity rows are reference levels, columns
 * are observed bands. Warning lies between normal (notice or lower) and error.
 * Unrecognised or absent predictions stay separate from label abstentions.
 *
 * Windows need a meta result, six owner-matched scores and all events scored.
 * Empty windows and unresolved results stay outside the confusion matrix.
 * The unit for signals is (window, criterion). Each contributing reason gets
 * one count per such pair, so byReason must not be summed to obtain signals.
 * Events without a window remain visible separately, even after deduplication.
 */
const criteria = ['it_security', 'performance_degradation', 'failure_prediction',
  'anomaly', 'compliance_audit', 'operational_risk'];
// Only public rule identifiers may become output keys, even with a custom labeler.
const reasons = new Set([
  'missing_message', 'oversize_message', 'ambiguous_message_field', 'multiline_context',
  'simulation_history_or_recovery', 'port_security_violation', 'kernel_panic_not_syncing',
  'oom_killer_terminated_process', 'service_start_or_runtime_failure', 'daemon_reported_exit_failure',
  'notification_queue_unavailable', 'gateway_explicit_5xx', 'client_closed_request',
  'gateway_status_inconclusive', 'database_portal_operation_failed', 'probe_has_additional_status',
  'routine_unit_action', 'successful_deactivation', 'explicit_process_failure', 'explicit_healthy_probe', 'healthy_http_probe', 'no_decisive_evidence',
]);

const band = new Map([
  ...['debug', 'info', 'informational', 'trace', 'verbose', 'information', 'notice'].map(s => [s, 0]),
  ['warn', 1], ['warning', 1], ['err', 2], ['error', 2],
  ...['critical', 'crit', 'fatal', 'emergency', 'emerg', 'panic', 'alert'].map(s => [s, 3]),
]);
const expectedBand = new Map([['normal', 0], ['error', 2], ['critical', 3]]);
function compareSeverity(severity, level, actual) {
  const expected = expectedBand.get(level);
  if (expected === undefined) return 'unknown';
  const observed = band.get(actual?.trim().toLowerCase());
  const column = ['normal', 'warning', 'error', 'critical'][observed] ?? 'missing';
  severity[level][column]++;
  if (observed === undefined) return 'missing';
  return observed === expected ? 'exact' : observed < expected ? 'under' : 'over';
}

async function rows(db, sql) {
  const response = await (db.raw ? db.raw(sql) : db.query(sql));
  return response.rows;
}

async function alertCounts(db) {
  // Repeated states are descriptive. Reminders and send_recovery=false can
  // cause consecutive firings without any duplicate delivery within one window.
  const [counts] = await rows(db, `
    WITH h AS (
      SELECT a.state, a.window_id, w.id AS owner_window, a.system_id <> w.system_id AS mismatch,
        lag(a.state) OVER (PARTITION BY a.rule_id,a.system_id,a.criterion_id
                           ORDER BY a.created_at,a.id) AS prev,
        row_number() OVER (PARTITION BY a.rule_id,a.system_id,a.criterion_id,a.window_id,a.state
                           ORDER BY a.created_at,a.id) AS occurrence
      FROM alert_history a LEFT JOIN windows w ON w.id=a.window_id
    )
    SELECT count(*) AS total, count(*) FILTER (WHERE state='firing') AS firing,
      count(*) FILTER (WHERE state='resolved') AS resolved,
      count(*) FILTER (WHERE owner_window IS NULL) AS "unlinked",
      count(*) FILTER (WHERE mismatch) AS "ownerMismatch",
      count(*) FILTER (WHERE occurrence>1 AND window_id IS NOT NULL) AS "sameWindowRepeats",
      count(*) FILTER (WHERE state=prev AND state='firing') AS "repeatFiring",
      count(*) FILTER (WHERE state=prev AND state='resolved') AS "repeatResolved"
    FROM h`);
  return Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, Number(v)]));
}

async function timeWindows(db) {
  const windows = new Map();
  for (const row of await rows(db, `
    SELECT w.id, EXISTS(SELECT 1 FROM meta_results m WHERE m.window_id=w.id) AS meta,
      c.slug, s.effective_value, s.max_event_score
    FROM windows w
    LEFT JOIN effective_scores s ON s.window_id=w.id AND s.system_id=w.system_id
    LEFT JOIN criteria c ON c.id=s.criterion_id
    WHERE w.trigger='time'`)) {
    if (!windows.has(row.id)) windows.set(row.id, {
      meta: row.meta, scores: new Map(), events: 0, unscored: 0, clean: true,
      positives: new Map(), probes: new Set(),
    });
    if (criteria.includes(row.slug) && row.effective_value != null &&
        row.effective_value >= 0 && row.effective_value <= 1) {
      windows.get(row.id).scores.set(row.slug, {
        effective: Number(row.effective_value), peak: Number(row.max_event_score),
      });
    }
  }
  return windows;
}

// Keep raw messages in memory for one batch only. Match timestamps in PG to
// preserve microseconds. An event in overlapping windows counts once for severity.
async function* evidence(db) {
  await rows(db, `
    DECLARE shadow_evidence NO SCROLL CURSOR FOR
    WITH identified AS (
      SELECT id,system_id,"timestamp",severity,scored_at,
             row_number() OVER ordered AS ordinal, lead(id) OVER ordered IS NOT NULL AS has_next
      FROM events WINDOW ordered AS (PARTITION BY id ORDER BY "timestamp")
    )
    SELECT s.message,s.program,s.service,s.severity,s.id IS NOT NULL AS source,
           e.ordinal,e.has_next,e.id IS NOT NULL AS stored,e.severity AS actual,
           e.scored_at IS NOT NULL AS scored,
           ARRAY(SELECT w.id FROM windows w WHERE w.trigger='time' AND w.system_id=e.system_id
             AND e."timestamp">=w.from_ts AND e."timestamp"<w.to_ts) AS memberships
    FROM shadow_source s FULL JOIN identified e ON s.id=e.id`);
  for (;;) {
    const batch = await rows(db, 'FETCH FORWARD 512 FROM shadow_evidence');
    yield* batch;
    if (batch.length < 512) break;
  }
  await rows(db, 'CLOSE shadow_evidence');
}

const outcomes = () => ({ tp: 0, fn: 0, pending: 0 });
const matrixRow = () => ({ normal: 0, warning: 0, error: 0, critical: 0, missing: 0 });
async function measure(db, label, threshold) {
  const windows = await timeWindows(db);
  const events = { source: 0, stored: 0, missingSource: 0, missingEvent: 0, scored: 0,
    ambiguousEvents: 0, noWindow: 0, overlapping: 0, incident: 0, incidentNoWindow: 0, probe: 0, uncertain: 0 };
  const severity = { normal: matrixRow(), error: matrixRow(), critical: matrixRow(),
    exact: 0, under: 0, over: 0, missing: 0, unknown: 0 };
  const byReason = {};
  for await (const row of evidence(db)) {
    const { message, program, service, severity: original, memberships } = row;
    // 018 permits one UUID at different timestamps. shadow_source has no
    // timestamp, so do not attach that label to either ambiguous event.
    const ambiguous = row.ordinal > 1 || row.has_next === true;
    const ref = row.source && !ambiguous ? label({ message, program, service, severity: original }) : null;
    const reason = ambiguous ? 'ambiguous_id' : !row.source ? 'missing_source'
      : reasons.has(ref?.reason) ? ref.reason : 'other';
    const group = byReason[reason] ??= { events: 0 };
    const bump = key => { group[key] = (group[key] ?? 0) + 1; };
    group.events++;
    events.source += Number(row.source && !(row.ordinal > 1));
    events.ambiguousEvents += Number(ambiguous);
    events.stored += Number(row.stored);
    events.missingSource += Number(!row.source);
    events.missingEvent += Number(!row.stored);
    events.scored += Number(row.scored);
    events.noWindow += Number(!memberships.length);
    events.overlapping += Number(memberships.length > 1);

    const result = compareSeverity(severity, ref?.level, row.actual);
    severity[result]++;
    bump(result);
    if (result === 'unknown' && band.get(row.actual?.trim().toLowerCase()) >= 2) bump('unverifiedHigh');
    const incident = ref?.incident === true && criteria.includes(ref.criterion);
    const probe = ref?.incident === false && ref.level === 'normal';
    if (incident) {
      events.incident++;
      if (!memberships.length) { events.incidentNoWindow++; bump('noWindow'); }
    } else if (probe) events.probe++;
    else events.uncertain++;

    for (const id of memberships) {
      const w = windows.get(id);
      w.events++;
      if (!row.scored) w.unscored++;
      if (!probe) w.clean = false;
      if (probe) w.probes.add(reason);
      if (incident) {
        if (!w.positives.has(ref.criterion)) w.positives.set(ref.criterion, new Set());
        w.positives.get(ref.criterion).add(reason);
      }
    }
  }

  // Window-level hit = at least one expected criterion crossed threshold.
  // Signal-level counts below additionally require each distinct criterion.
  // Never count a high score on a different criterion as a hit.
  const risk = { total: windows.size, empty: 0, emptyPublished: 0, ready: 0, pending: 0,
    positive: 0, negative: 0, unknown: 0, tp: 0, fn: 0, fp: 0, tn: 0,
    pendingPositive: 0, pendingNegative: 0, high: 0, highUnknown: 0, highOtherOnly: 0 };
  const signals = { ...outcomes(), peakHigh: 0, peakHighBelowThreshold: 0 };
  const byCriterion = {};
  function reasonOutcome(reason, key) {
    const group = byReason[reason];
    group[key] = (group[key] ?? 0) + 1;
  }
  for (const w of windows.values()) {
    if (!w.events) {
      risk.empty++;
      if (w.scores.size) risk.emptyPublished++;
      continue;
    }
    const ready = w.meta && !w.unscored && w.scores.size === criteria.length;
    const high = ready && [...w.scores.values()].some(s => s.effective >= threshold);
    risk[ready ? 'ready' : 'pending']++;
    if (high) risk.high++;
    if (w.positives.size) {
      risk.positive++;
      let hit = false;
      for (const [slug, groups] of w.positives) {
        const score = w.scores.get(slug);
        const key = !ready ? 'pending' : score.effective >= threshold ? 'tp' : 'fn';
        if (key === 'tp') hit = true;
        if (ready && score.peak >= threshold) {
          signals.peakHigh++;
          if (key === 'fn') signals.peakHighBelowThreshold++;
        }
        signals[key]++;
        (byCriterion[slug] ??= outcomes())[key]++;
        for (const reason of groups) reasonOutcome(reason, key);
      }
      risk[!ready ? 'pendingPositive' : hit ? 'tp' : 'fn']++;
      if (!hit && high) risk.highOtherOnly++;
    } else if (w.clean) {
      // Every event must be explicitly labelled normal and non-incident.
      risk.negative++;
      const key = !ready ? 'pendingNegative' : high ? 'fp' : 'tn';
      risk[key]++;
      for (const reason of w.probes) reasonOutcome(reason, key);
    } else {
      risk.unknown++;
      if (high) risk.highUnknown++;
    }
  }
  return { threshold, events, severity, windows: risk, signals, byCriterion, byReason,
    alerts: await alertCounts(db) };
}

/** Pass the Knex instance for the isolated trial DB, not the production DB. */
export async function report(db, label, threshold = 0.8) {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) throw RangeError('Invalid threshold');
  if (db.isTransaction) return measure(db, label, threshold);
  return db.transaction(async trx => {
    await rows(trx, 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    return measure(trx, label, threshold);
  });
}
