import type { Knex } from 'knex';
import { NOT_NORMAL_SQL } from './normalBehavior.js';
import { VERIFIED_ASSESSMENT_SQL } from './normalSkip.js';
import { capacityDeadlineSQL, directImpactSQL } from '../ingest/operationalImpact.js';

// PostgreSQL capture 1 is the MAC, 2 and 3 its repeated groups, 4 the port.
// Share this exact recognizer with the per-event security confirmation.
const mac = '([[:xdigit:]]{4}[.][[:xdigit:]]{4}[.][[:xdigit:]]{4}|([[:xdigit:]]{2}:){5}[[:xdigit:]]{2}|([[:xdigit:]]{2}-){5}[[:xdigit:]]{2}|[[:xdigit:]]{12})';
export const portEntitySQL = `(regexp_match(regexp_replace(rtrim(e.message,'.'),'^- - ',''),
  '^%PORT_SECURITY-2-PSECURE_VIOLATION: Security violation occurred, caused by MAC address ${mac} on port ([A-Za-z0-9][A-Za-z0-9/._:-]*)$'))[4]`;

// Two 15-minute intervals plus scheduling jitter. Keep ACK, retry and
// manual-close bounds in sync. This limit never defines recovery.
export const UNIT_LOOKBACK_MINUTES = 35;
export const UNIT_OUTCOME_SQL = "(e.message LIKE '%.service: Failed with result %' OR e.message LIKE '%Finished %.service%')";

function manager(alias:'e'|'f') {
  // A quoted or replayed failure line is not a systemd failure. On the
  // legacy RFC5424 path the parser put APP-NAME in host and PROCID in
  // program. Accept that shape only for PID 1 with both NILVALUEs and a
  // source address, since 'systemd' cannot distinguish the sending hosts.
  return `(
    ${alias}.program = 'systemd' OR ${alias}.program ~ '^systemd[[][1-9][0-9]{0,9}[]]$' OR
    (COALESCE(${alias}.program,'') IN ('','-') AND ${alias}.message ~ '^(- - ){0,1}systemd[[][1-9][0-9]{0,9}[]]: ') OR (
      ${alias}.host='systemd' AND ${alias}.program='1' AND ${alias}.message LIKE '- - %'
      AND ${alias}.log_source_id IS NOT NULL
      AND COALESCE(lower(trim(${alias}.source_ip::text)),'') NOT IN ('','-','unknown','0.0.0.0','::')
    ))`;
}

// Strip only known forwarding and systemd PID prefixes. An escaped byte
// (e.g. disk\x2d1) is part of the instance, not an arbitrary suffix.
const unitName = '([[:alnum:]@._:-]|\\\\x[[:xdigit:]]{2})+[.]service';
const unitPayload = (alias:'e'|'f') => `regexp_replace(${alias}.message,'^(- - ){0,1}systemd\\[[0-9]+\\]: |^- - ','')`;
const isCompletion = (payload:string) => `${payload} ~ '^Finished ${unitName}( - [^\\r\\n]+){0,1}[.]{0,1}$'`;
const completedName = (payload:string) => `rtrim(split_part(${payload}, ' ', 2), '.')`;

/** Literal name or NULL. The caller must additionally match the owner. */
export function unitCompletionSQL(alias:'e'|'f') {
  const payload=unitPayload(alias);
  return `CASE WHEN ${manager(alias)} AND ${isCompletion(payload)} THEN ${completedName(payload)} END`;
}

function evidenceQuery(scope:'current'|'currentUnits'|'earlierUnits'|'earlierPorts', sinceClose:boolean, attribution=false) {
  const range = scope==='earlierPorts'
    ? "e.timestamp>=w.to_ts-interval '30 minutes' AND e.timestamp<w.from_ts"
    : scope==='earlierUnits'
      ? `e.timestamp>=w.from_ts-interval '${UNIT_LOOKBACK_MINUTES} minutes' AND e.timestamp<w.from_ts`
      : "e.timestamp>=w.from_ts AND e.timestamp<w.to_ts";
  const port = scope.endsWith('Units') ? 'false' : "e.message LIKE '%PORT_SECURITY-2-PSECURE_VIOLATION:%'";
  const unit = scope==='earlierPorts' ? 'false' : `(${UNIT_OUTCOME_SQL} AND ${manager('e')})`;
  const impact = scope==='current' && !attribution;
  const payload = unitPayload('e');
  const finished = isCompletion(payload);
  return `
    SELECT e.id, e.host, e.source_ip, e.log_source_id, e.connector_id, e.timestamp,
      ${attribution ? 'e.system_id,e.message,e.service,e.program,' : "to_jsonb(e)->>'service' AS service,"}
      CASE WHEN ${port} THEN 'port' WHEN ${unit} THEN CASE WHEN ${finished} THEN 'finish' ELSE 'unit' END
           ${impact ? 'WHEN '+capacityDeadlineSQL+" THEN 'deadline'" : ''} ELSE 'unavailable' END AS kind,
      CASE WHEN ${port} THEN ${portEntitySQL}
           WHEN ${finished} THEN ${completedName(payload)}
           -- Validate before extracting. A valid unit name cannot contain
           -- the space-delimited suffix. Avoid capturing regex submatches.
           WHEN ${payload} ~ '^${unitName}: Failed with result ''(exit-code|signal|core-dump|timeout|oom-kill)''[.]{0,1}$'
             THEN split_part(${payload}, ': Failed with result ', 1)
      END AS entity
    FROM events e
    WHERE e.system_id=w.system_id AND ${range}
      ${sinceClose ? 'AND e.timestamp > marker.closed_at' : ''}
      AND (COALESCE(trim(e.host),'') NOT IN ('','-') OR COALESCE(trim(e.source_ip::text),'') NOT IN ('','-'))
      AND (${port} OR ${unit}${impact ? ' OR ' + capacityDeadlineSQL + ' OR ' + directImpactSQL : ''})
      -- An exact completion contradicts continuous failure even while it
      -- waits for scoring. It never counts as a witness or proves recovery.
      AND ((${unit} AND ${finished}) OR
           (e.acknowledged_at IS NULL AND ${VERIFIED_ASSESSMENT_SQL} AND ${NOT_NORMAL_SQL}))`;
}

const owner = 'entity, host, source_ip, log_source_id, connector_id, service';
const sustained = `max(timestamp)>=w.from_ts AND count(DISTINCT timestamp)>=3
  AND max(timestamp)-min(timestamp)>=interval '30 seconds'`;

// Read older outcomes only for a current failure sequence that can extend
// into earlier windows. Keep exact event time, owner and literal instance.
// A Started message is not a completion. A tie cannot prove either order.
function unitRuns(sinceClose:boolean, attribution=false) {
  return `
    runs AS (
      SELECT * FROM (
        SELECT outcomes.*, max(timestamp) OVER (PARTITION BY ${owner}) AS latest,
          max(timestamp) FILTER (WHERE kind='finish')
          OVER (PARTITION BY ${owner}) AS last_finish
        FROM (
          SELECT * FROM present WHERE kind IN ('unit','finish')
          UNION ALL
          ${evidenceQuery('earlierUnits',sinceClose,attribution)}
            AND EXISTS (SELECT FROM present WHERE kind IN ('unit','finish') AND entity IS NOT NULL
                        GROUP BY ${owner} HAVING NOT bool_or(kind='finish'))
        ) outcomes WHERE entity IS NOT NULL
      ) timeline WHERE kind='unit' AND latest>=w.from_ts AND (last_finish IS NULL OR timestamp>last_finish)
    )`;
}

// Same evidence as the guarded score, scoped to this channel's manual
// close. The latest witness identifies the sender for delivery checks.
export const unitSeriesSQL = `
  WITH present AS MATERIALIZED (${evidenceQuery('currentUnits',true)}),
       ${unitRuns(true)}
  SELECT (array_agg(id ORDER BY timestamp DESC,id DESC))[1] AS id,
         count(DISTINCT timestamp)::int AS n, entity, min(timestamp) AS first_failure, max(timestamp) AS last_failure
  FROM runs GROUP BY ${owner} HAVING ${sustained}`;

function repeatedSql(sinceClose=false) {return `
  WITH present AS MATERIALIZED (${evidenceQuery('current',sinceClose)}),
       ${unitRuns(sinceClose)}
  SELECT EXISTS (
           SELECT FROM (
             SELECT * FROM present WHERE kind='port'
             UNION ALL
             ${evidenceQuery('earlierPorts',sinceClose)}
               AND EXISTS (SELECT FROM present WHERE kind='port' AND entity IS NOT NULL)
           ) ports WHERE entity IS NOT NULL
           GROUP BY entity, host, source_ip, log_source_id HAVING ${sustained}
         ) AS repeated_port,
         EXISTS (SELECT FROM runs GROUP BY ${owner} HAVING ${sustained}) AS repeated_unit,
         EXISTS (SELECT FROM present WHERE kind='unavailable') AS confirmed_impact,
         EXISTS (SELECT FROM present WHERE kind='deadline') AS confirmed_deadline
  `;}

export const repeatedFailuresSQL = repeatedSql();

// Use the same recognizers, source constraints, exclusions and half-open
// intervals as scoring. The board separately requires one exact incident key.
export const repeatWitnessSQL = `
  WITH present AS MATERIALIZED (${evidenceQuery('current',false,true)} AND (w.criterion_id=6 OR e.message LIKE '%PORT_SECURITY-2-PSECURE_VIOLATION:%')),
       ${unitRuns(false,true)}
  SELECT * FROM present WHERE kind='port'
  UNION ALL
  ${evidenceQuery('earlierPorts',false,true)} AND w.criterion_id=1
  UNION ALL
  SELECT id, host, source_ip, log_source_id, connector_id, timestamp, system_id, message, service, program, kind, entity
  FROM runs WHERE w.criterion_id=6
`;

// A manual close changes the evidence for a future channel opening, never
// the historical assessment. Use event time, including in the lookback.
export async function repeatedFailures(db: Knex, id: string, after?:string) {
  const { rows } = await db.raw(`
    SELECT a.* FROM windows w
    ${after ? 'CROSS JOIN (SELECT ?::timestamptz AS closed_at) marker' : ''}
    CROSS JOIN LATERAL (${repeatedSql(!!after)}) a WHERE w.id=?
  `, after?[after,id]:[id]);
  return {
    repeatedPort: rows[0]?.repeated_port === true, repeatedUnit: rows[0]?.repeated_unit === true,
    confirmedImpact: rows[0]?.confirmed_impact === true,
    confirmedDeadline: rows[0]?.confirmed_deadline === true,
  };
}
