import type { Knex } from 'knex';
import { NOT_NORMAL_SQL } from './normalBehavior.js';
import { VERIFIED_ASSESSMENT_SQL } from './normalSkip.js';
import { capacityDeadlineSQL, directImpactSQL } from '../ingest/operationalImpact.js';

// PostgreSQL capture 1 is the MAC, 2 and 3 its repeated groups, 4 the port.
// Share this exact recognizer with the per-event security confirmation.
const mac = '([[:xdigit:]]{4}[.][[:xdigit:]]{4}[.][[:xdigit:]]{4}|([[:xdigit:]]{2}:){5}[[:xdigit:]]{2}|([[:xdigit:]]{2}-){5}[[:xdigit:]]{2}|[[:xdigit:]]{12})';
export const portEntitySQL = `(regexp_match(regexp_replace(rtrim(e.message,'.'),'^- - ',''),
  '^%PORT_SECURITY-2-PSECURE_VIOLATION: Security violation occurred, caused by MAC address ${mac} on port ([A-Za-z0-9][A-Za-z0-9/._:-]*)$'))[4]`;

/** Pull only named, unacknowledged and non-routine outcomes from this system. */
function evidenceQuery(portsOnly: boolean, sinceClose:boolean, attribution=false) {
  const range = portsOnly
    ? "e.timestamp>=w.to_ts-interval '30 minutes' AND e.timestamp<w.from_ts"
    : "e.timestamp>=w.from_ts AND e.timestamp<w.to_ts";
  const port = "e.message LIKE '%PORT_SECURITY-2-PSECURE_VIOLATION:%'";
  // A quoted or replayed failure line is not a systemd failure. On the
  // legacy RFC5424 path the parser put APP-NAME in host and PROCID in
  // program. Accept that shape only for PID 1 with both NILVALUEs and a
  // source address, since 'systemd' cannot distinguish the sending hosts.
  const unit = `(e.message LIKE '%.service: Failed with result %' AND (
    e.program = 'systemd' OR e.program ~ '^systemd[[][1-9][0-9]{0,9}[]]$' OR
    (COALESCE(e.program,'') IN ('','-') AND e.message ~ '^(- - ){0,1}systemd[[][1-9][0-9]{0,9}[]]: ') OR (
      e.host='systemd' AND e.program='1' AND e.message LIKE '- - %'
      AND e.log_source_id IS NOT NULL
      AND COALESCE(lower(trim(e.source_ip::text)),'') NOT IN ('','-','unknown','0.0.0.0','::')
    )))`;
  // Strip only the known forwarding and systemd PID prefixes. Leave the
  // anchored unit/outcome check intact so quotes and companion lines fail.
  const unitPrefix = '^(- - ){0,1}systemd\\[[0-9]+\\]: |^- - ';
  // Preserve the complete literal instance name. A backslash may introduce
  // an escaped byte (e.g. disk\x2d1), never an arbitrary suffix. Accept the
  // same optional single period as failedUnitName, not a clipped status.
  const unitName = '([[:alnum:]@._:-]|\\\\x[[:xdigit:]]{2})+[.]service';
  const payload = `regexp_replace(e.message,'${unitPrefix}','')`;
  return `
    SELECT e.host, e.source_ip, e.log_source_id, e.connector_id, e.timestamp,
      ${attribution ? 'e.id,e.system_id,e.message,e.service,e.program,' : ''}
      CASE WHEN ${port} THEN 'port' WHEN ${unit} THEN 'unit'
           WHEN ${capacityDeadlineSQL} THEN 'deadline' ELSE 'unavailable' END AS kind,
      CASE WHEN ${port} THEN ${portEntitySQL}
           -- Validate before extracting. A valid unit name cannot contain
           -- the space-delimited suffix. Avoid capturing regex submatches.
           WHEN ${payload} ~ '^${unitName}: Failed with result ''(exit-code|signal|core-dump|timeout|oom-kill)''[.]{0,1}$'
             THEN split_part(${payload}, ': Failed with result ', 1)
      END AS entity
    FROM events e
    WHERE e.system_id=w.system_id AND ${range}
      ${sinceClose ? 'AND e.timestamp > marker.closed_at' : ''}
      AND e.acknowledged_at IS NULL
      AND (COALESCE(trim(e.host),'') NOT IN ('','-') OR COALESCE(trim(e.source_ip::text),'') NOT IN ('','-'))
      AND (${port}${portsOnly ? '' : ' OR ' + unit + ' OR ' + capacityDeadlineSQL + ' OR ' + directImpactSQL})
      AND ${VERIFIED_ASSESSMENT_SQL}
      AND ${NOT_NORMAL_SQL}`;
}

/**
 * Three distinct instants over >=30s for one object. A port can violate policy
 * every six minutes and never trigger in five-minute buckets. Consider up to
 * 30 minutes only if there is current port evidence. Require a fresh witness
 * in that same group. Never propagate an old alarm onto a quiet/other port.
 * Unit failures stay window-local because services can recover between runs.
 */
function repeatedSql(sinceClose=false) {return `
  WITH present AS MATERIALIZED (${evidenceQuery(false,sinceClose)})
  SELECT COALESCE(bool_or(kind='port'),false) AS repeated_port,
         COALESCE(bool_or(kind='unit'),false) AS repeated_unit,
         EXISTS (SELECT FROM present WHERE kind='unavailable') AS confirmed_impact,
         EXISTS (SELECT FROM present WHERE kind='deadline') AS confirmed_deadline
  FROM (
    SELECT kind, entity, host, source_ip, log_source_id
    FROM (
      SELECT * FROM present
      UNION ALL
      ${evidenceQuery(true,sinceClose)}
        AND EXISTS (SELECT 1 FROM present WHERE kind='port' AND entity IS NOT NULL)
    ) evidence
    WHERE entity IS NOT NULL
    -- Imported managers can share the same hostname and source selector,
    -- especially without a source IP. Keep the Cisco device policy intact.
    GROUP BY kind, entity, host, source_ip, log_source_id,
      CASE WHEN kind='unit' THEN connector_id END
    HAVING max(timestamp)>=w.from_ts AND count(DISTINCT timestamp)>=3
      AND max(timestamp)-min(timestamp)>=interval '30 seconds'
  ) bursts`;}

export const repeatedFailuresSQL = repeatedSql();

// Use the same recognizers, source constraints, exclusions and half-open
// intervals as scoring. The board separately requires one exact incident key.
export const repeatWitnessSQL = `
  ${evidenceQuery(false,false,true)}
  UNION ALL
  ${evidenceQuery(true,false,true)} AND w.criterion_id=1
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
