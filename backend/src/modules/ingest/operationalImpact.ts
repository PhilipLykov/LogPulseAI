/**
 * Consequences used by scoring and incident correlation. The sender's level,
 * service name and number of copies are deliberately not inputs to the policy.
 * Only current, attributable evidence of an unavailable capability can justify
 * the direct floor. A deadline breach is a forecast on a different axis.
 */
export const UNAVAILABLE_RISK = 0.95;
export const DEADLINE_RISK = 0.9;
type Loss = 'write_blocked' | 'service_unavailable' | 'quorum_lost';
/** resource is an internal grouping key. Never treat it as a notification-safe label. */
export type OperationalImpact =
  | { kind: Loss; criterion: 'operational_risk'; score: number; resource?: string }
  | { kind: 'capacity_deadline'; criterion: 'failure_prediction'; score: number; resource: string;
      secondsRemaining: number; responseSeconds: number };

export type CapacityObservation = {
  resource: string;
  remaining_units: number;
  consumption_per_second: number;
  response_seconds: number;
};

export type AvailabilityObservation = {
  resource: string;
  available_replicas: number;
  required_replicas: number;
  total_replicas: number;
};

function blocked(kind: Loss, resource?: string): OperationalImpact {
  return { kind, criterion: 'operational_risk', score: UNAVAILABLE_RISK, ...(resource ? { resource } : {}) };
}

// An emitter may report measured facts irrespective of the product. In a
// replica group, "required" means the minimum for operation, not the desired
// level of redundancy. For capacity the sender supplies a measured net rate
// and the time needed to intervene, in the same units and seconds.
const resourceName = '[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}';
const resourcePattern = new RegExp('^' + resourceName + '$');
const natural = (n: number) => Number.isSafeInteger(n) && n >= 0 && n < 1e15;

type Measurement = CapacityObservation | AvailabilityObservation;
type MeasuredReturn = { resource: string; kinds: string[] };
type MeasurementState = { impact: OperationalImpact; recovered?: never }
  | { impact?: never; recovered: MeasuredReturn };

// Invalid, partial and contradicted reports support neither direction. An
// absent failure by itself must never be turned into evidence of recovery.
function measurementState(observation: Measurement): MeasurementState | undefined {
  const { resource } = observation;
  if (typeof resource !== 'string' || !resourcePattern.test(resource) || Object.keys(observation).length !== 4) return;
  if ('available_replicas' in observation) {
    const { available_replicas: have, required_replicas: need, total_replicas: total } = observation;
    if (![have, need, total].every(natural) || !need || need > total || have > total) return;
    if (have < need) return { impact: blocked(have === 0 ? 'service_unavailable' : 'quorum_lost', resource) };
    return { recovered: { resource, kinds: ['service_unavailable', 'quorum_lost'] } };
  }
  const { remaining_units: remaining, consumption_per_second: rate, response_seconds: budget } = observation;
  if (![remaining, rate, budget].every(natural) || !rate || !budget) return;
  if (remaining > rate * budget) return { recovered: { resource, kinds: ['capacity_deadline'] } };
  return { impact: { kind: 'capacity_deadline', resource, criterion: 'failure_prediction', score: DEADLINE_RISK,
    secondsRemaining: remaining / rate, responseSeconds: budget } };
}

export function measuredImpact(observation: Measurement): OperationalImpact | undefined {
  return measurementState(observation)?.impact;
}

// Keep the same anchored grammars for live JS and PostgreSQL ARE. These
// recognizers translate a protocol into a fact, never assign vendor priorities.
// Allow a joined hint only when it belongs to the same timestamp, PID and session.
const relation = '(base/[0-9]+/|global/|pg_tblspc/[0-9]+/PG_[0-9]+_[0-9]+/[0-9]+/)' +
  '(t[0-9]+_){0,1}[0-9]+(_fsm|_vm|_init){0,1}([.][0-9]+){0,1}';
const operation = '(extend file "' + relation + '"( with (FileFallocate|FileZero)[(][)]){0,1}' +
  '|write (block [0-9]+|blocks [0-9]+[.][.][0-9]+) in file "' + relation + '"' +
  '|write to file "pg_wal/([0-9A-F]{24}|xlogtemp[.][0-9]+)")';
const prefix = '[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6}){0,1} ' +
  '[A-Z]{2,6} \\[[1-9][0-9]{0,9}\\] ([a-zA-Z0-9_.-]+@[a-zA-Z0-9_.-]+ ){0,1}';
const ioBlock = '(No space left on device|Disk quota exceeded|Read-only file system|Input/output error|ENOSPC|EDQUOT|EROFS|EIO)';
const pid = '(\\[[1-9][0-9]{0,9}\\]){0,1}';
const emitter = '^[A-Za-z][A-Za-z0-9_.@-]{0,127}' + pid + '$';
const nonLive = '(^|[_.@-])(replay|example|demo|test|mock|simulation|simulator|dry-run)([_.@-]|\\[|$)';
const emitterRe = new RegExp(emitter);
const nonLiveRe = new RegExp(nonLive, 'i');

type Signature = {
  kind: Loss; needle: string; program?: string; line: string; resourceGroup?: number;
};
const signatures: Signature[] = [
  {
    kind: 'write_blocked', needle: 'could not ', program: '^postgres(ql){0,1}' + pid + '$',
    line: '^(- - ){0,1}((' + prefix + '){0,1})(ERROR|FATAL|PANIC): +could not ' + operation +
      ': ' + ioBlock + '(\\r{0,1}\\n\\2HINT: +Check free disk space[.]){0,1}$',
  },
  {
    kind: 'write_blocked', needle: 'Remounting filesystem read-only', program: '^kernel$',
    line: '^(- - ){0,1}(\\[ *[0-9]+[.][0-9]+\\] ){0,1}EXT[234]-fs \\(([a-zA-Z0-9_-]+)\\): Remounting filesystem read-only[.]{0,1}$',
    resourceGroup: 3,
  },
  {
    kind: 'write_blocked', needle: ' transaction',
    line: '^(- - ){0,1}(ERROR|FATAL|PANIC): +(could not|failed to) (commit|persist|flush) transaction( log){0,1}: ' + ioBlock + '$',
  },
  {
    kind: 'write_blocked', needle: ' journal',
    line: '^(- - ){0,1}(ERROR|FATAL|PANIC): +(could not|failed to) (write|flush|sync|append to) (the ){0,1}(journal|transaction journal): ' + ioBlock + '$',
  },
  {
    kind: 'service_unavailable', needle: ' has no server available!', program: '^haproxy' + pid + '$',
    line: '^(- - ){0,1}backend (' + resourceName + ') has no server available!$', resourceGroup: 2,
  },
  {
    kind: 'service_unavailable', needle: 'no healthy ',
    line: '^(- - ){0,1}(ERROR|FATAL|CRITICAL): +(backend|service|pool) (' + resourceName + ') unavailable: no healthy (instances|servers|replicas|endpoints)[.]{0,1}$',
    resourceGroup: 4,
  },
];
const textEvidence = signatures.map(s => ({ ...s, messageRe: new RegExp(s.line),
  programRe: s.program ? new RegExp(s.program) : undefined }));

// Accept only the exact four-field JSON contract, in any field order. The
// grammar excludes duplicate or missing fields (via explicit key checks),
// quoted values, escaped payloads, status flags and replay annotations.
// Cast only the validated ASCII object, safe even on PostgreSQL 14.
const count = '(0|[1-9][0-9]{0,14})';
function signal(names: [string, string, string]) {
  const pair = '("resource" *: *"' + resourceName + '"|"(' + names.join('|') + ')" *: *' + count + ')';
  const grammar = '^[{] *' + pair + '( *, *' + pair + '){3} *[}]$';
  const re = new RegExp(grammar);
  const required = ['resource', ...names];
  return {
    parse(raw: string): MeasurementState | undefined {
      if (raw.length > 512 || !re.test(raw)) return;
      const parsed = JSON.parse(raw);
      if (required.every(name => Object.hasOwn(parsed, name))) return measurementState(parsed);
    },
    sql(comparison: (a: string, b: string, c: string) => string) {
      const access = (name: string) => "(v->>'" + name + "')::numeric";
      return "(CASE WHEN octet_length(e.message) <= 512 AND e.message ~ '" + grammar + "' THEN " +
        "(SELECT " + comparison(access(names[0]), access(names[1]), access(names[2])) +
        " AND v->>'resource' IS NOT NULL FROM (SELECT e.message::jsonb v) record) ELSE FALSE END)";
    },
  };
}

const replicas = signal(['available_replicas', 'required_replicas', 'total_replicas']);
const capacity = signal(['remaining_units', 'consumption_per_second', 'response_seconds']);

function measurementFrom(raw: string): MeasurementState | undefined {
  return replicas.parse(raw) ?? capacity.parse(raw);
}

/** Match the exact owner, resource and observation order before applying
 * the result. A capacity observation never proves successful writes. */
export function measuredReturn(raw: string, program?: string | null): MeasuredReturn | undefined {
  if (!program || !raw || raw.length > 512 || !raw.startsWith('{') ||
      !emitterRe.test(program) || nonLiveRe.test(program) || /^unknown(?:\[\d+\])?$/i.test(program)) return;
  const recovered = measurementFrom(raw)?.recovered;
  if (recovered && !/^(?:unknown|none|null|undefined|0\.0\.0\.0)$/i.test(recovered.resource)) return recovered;
}

export function operationalImpact(raw: string, program?: string | null): OperationalImpact | undefined {
  if (!program || !raw || raw.length > 16384) return;
  const measurement = raw.startsWith('{') && raw.includes('"resource"');
  // Avoid scanning routine messages once for each grammar. Generic failure
  // signatures begin with an explicit level. Framed protocol signatures
  // may also start with a clock, kernel prefix or backend name.
  if (!measurement && !/^(?:ERROR:|FATAL:|PANIC:|CRITICAL:|- - |[0-9]|EXT|\[|backend )/.test(raw)) return;
  if (!emitterRe.test(program) || nonLiveRe.test(program)) return;
  if (measurement) return measurementFrom(raw)?.impact;
  for (const s of textEvidence) {
    if ((s.programRe && !s.programRe.test(program)) || !raw.includes(s.needle)) continue;
    const match = s.messageRe.exec(raw);
    if (match) return blocked(s.kind, s.resourceGroup ? match[s.resourceGroup] : undefined);
  }
}

// Include the same sender checks and same measurement on this exact event.
// Cheap prefix tests guard the grammar and indexed score lookup. Constants
// are code-owned. Never interpolate actual log text or sender identifiers.
function proof(criterion: 3 | 6, minimum: number, candidates: string, evidence: string): string {
  return "(CASE WHEN e.log_source_id IS NOT NULL AND e.program IS NOT NULL" +
    " AND octet_length(e.message)<=16384 AND (" + candidates + ") THEN CASE WHEN " +
    "(lower(trim(coalesce(e.host,''))) NOT IN ('','-','unknown') OR " +
    "lower(trim(coalesce(e.source_ip::text,''))) NOT IN ('','-','unknown','0.0.0.0','::')) AND " +
    "e.program ~ '" + emitter + "' AND e.program !~* '" + nonLive + "' AND (" + evidence + ")" +
    " THEN EXISTS (SELECT FROM event_scores ps WHERE ps.event_id=e.id::text AND ps.criterion_id=" + criterion +
    " AND ps.score_type='event' AND ps.score BETWEEN " + minimum + "::real AND 1)" +
    " ELSE FALSE END ELSE FALSE END)";
}
const candidate = (s: Signature) => "strpos(e.message,'" + s.needle + "')>0";
const replicaCheck = replicas.sql((have, need, total) => need + ' <= ' + total + ' AND ' + have + ' < ' + need);
const deadlineCheck = capacity.sql((left, rate, time) =>
  rate + ' > 0 AND ' + time + ' > 0 AND ' + left + ' <= ' + rate + ' * ' + time);
export const directImpactSQL = proof(6, UNAVAILABLE_RISK,
  "e.message LIKE '{%\"required_replicas\"%' OR " +
  "(CASE WHEN left(e.message,1) IN ('E','F','P','C','-','[','b','0','1','2','3','4','5','6','7','8','9') " +
  "THEN " + signatures.map(candidate).join(' OR ') + " ELSE FALSE END)",
  [replicaCheck, ...signatures.map(s => '(' + candidate(s) + (s.program ? " AND e.program ~ '" + s.program + "'" : '') +
    " AND e.message ~ '" + s.line + "')")].join(' OR '));
export const capacityDeadlineSQL = proof(3, DEADLINE_RISK,
  "e.message LIKE '{%\"response_seconds\"%'", deadlineCheck);
