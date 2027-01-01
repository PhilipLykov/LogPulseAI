import {failure} from '../attention/pressure.js';
import {memberState} from '../attention/continuity.js';
import { isStorageFailure } from '../ingest/storageFailure.js';
import { operationalImpact } from '../ingest/operationalImpact.js';
import type { ScoreResult } from '../llm/adapter.js';

const unit = /^(?:[\w@.\\:-]+\.service: (?:Failed with result '(?:exit-code|signal|core-dump|timeout|oom-kill)'|Main process exited, code=exited, status=(?:[1-9]\d?|1\d{2}|2[0-4]\d|25[0-5])\/FAILURE)|Failed to start [\w@.\\:-]+\.service(?: - [^\r\n]{1,255})?)\.?$/;
const port = /^%PORT_SECURITY-2-PSECURE_VIOLATION: Security violation occurred, caused by MAC address (?:[\da-fA-F]{4}\.[\da-fA-F]{4}\.[\da-fA-F]{4}|(?:[\da-fA-F]{2}:){5}[\da-fA-F]{2}|(?:[\da-fA-F]{2}-){5}[\da-fA-F]{2}|[\da-fA-F]{12}) on port [A-Za-z0-9][A-Za-z0-9/._:-]*\.?$/;
const counter = /\b(?:recovered|restored|resolved|simulated?|simulation|previous(?:ly)?|historical|example|test mode|dry[ -]run|healthy|retry succeeded|no longer|cleared)\b/i;

function scores(operations: number, security = 0, performance = 0, prediction = 0): ScoreResult {
  return { it_security: security, performance_degradation: performance, failure_prediction: prediction,
    anomaly: 0, compliance_audit: 0, operational_risk: operations };
}

/** Strict protocol outcomes on the original record. No inference from keywords, PRI,
 * a different host, template or the frequency of duplicate messages. Undefined -> AI. */
export function calibratedOutcome(message: string, model: ScoreResult, program?: string | null): ScoreResult {
  // Preserve contextual scores on every axis, including cache hits. One
  // rejected operation is not an outage. The window verifies repetition.
  const condition=failure(message,program);
  if(condition&&condition.kind!=='upstream')
    return {...model,operational_risk:Math.max(condition.kind==='memory' ? .55 : .45,model.operational_risk)};
  const outcome = observedOutcome(message, program);
  if (!outcome) return model;
  // A blocked port is direct evidence, but the model can see a higher-risk context.
  if (outcome.it_security > 0) return { ...outcome, it_security: Math.max(outcome.it_security, model.it_security) };
  if(memberState(message,program)?.signal==='down')
    return {...model,operational_risk:Math.max(.4,model.operational_risk)};
  const impact = operationalImpact(message, program);
  if (impact) return { ...outcome, [impact.criterion]: Math.max(impact.score, model[impact.criterion]) };
  return outcome;
}

// This is a report of work already done by a supervisor. It does not say
// whether the process stayed up, why it stopped, or how many distinct
// restarts were seen across reports. A cached zero can hide the observation.
// Apply a small floor to this event only, after contextual scoring.
export function withRestartEvidence(raw: string, score: ScoreResult): ScoreResult {
  if (score.operational_risk >= 0.3 || !raw || raw.length > 4096 ||
      !raw.includes('service_health_transition') || !raw.includes('restarted')) return score;
  const body = raw.trim().replace(/^- - /, '');
  if (!body.startsWith('{') || /[\\\x00-\x1f\x7f]/.test(body) || body.split(',').length !== 4) return score;
  try {
    const row = JSON.parse(body);
    if (Object.keys(row).length !== 4 || row.event !== 'service_health_transition' ||
        typeof row.service !== 'string' || !/^[a-z0-9][a-z0-9_.:@/-]{0,119}$/i.test(row.service) ||
        typeof row.message !== 'string' || typeof row.summary !== 'string') return score;
    const match = /^([\p{L}\p{N}][\p{L}\p{N} ._/-]{0,99}): systemd restarted the daemon [1-9]\d{0,8} time\(s\); inspect its journal$/u.exec(row.message);
    if (!match || row.summary !== match[1]+': '+row.message ||
        /(?:^|[ ._:/@-])(?:demo|test|mock|example|simulation|replay|scheduled|maintenance|planned|unknown|null|redacted)(?:$|[ ._:/@-])/i.test(row.service+' '+match[1])) return score;
    return { ...score, operational_risk:0.3 };
  } catch { return score; }
}

export function isGatewayFailure(raw: string): boolean {
  return /^(?:- - )?Gateway request failed /.test(raw) && observedOutcome(raw)?.operational_risk === 0.45;
}

function failedUnit(line: string): boolean {
  return unit.test(line) && !counter.test(line);
}

/** Only a manager's explicit failure, never a service name in an argument. */
export function failedUnitName(raw: string): string | undefined {
  if (!raw || raw.length > 16384 || /[\r\n]/.test(raw)) return;
  const line = raw.trim().replace(/^- - /, '').replace(/^systemd(?:\[\d+\])?: /, '');
  if (failedUnit(line)) return /^(?:Failed to start )?([\w@.\\:-]+\.service)(?:[: ]|\.?$)/.exec(line)?.[1];
}

export function observedOutcome(raw: string, program?: string | null): ScoreResult | undefined {
  if (!raw || raw.length > 16384) return;
  // A failed member reduces redundancy. It cannot prove a group outage.
  if(memberState(raw,program)?.signal==='down')return scores(.4);
  const impact = operationalImpact(raw, program);
  if (impact) return { ...scores(0), [impact.criterion]: impact.score };
  const body = raw.trim().replace(/^- - /, '');
  if (/[\r\n]/.test(body)) return;
  if (port.test(body)) return scores(0.15, 0.75);
  if (/^%PLATFORM_STACKPOWER-4-REDUNDANCY_LOSS: Switch \d+'s power stack lost redundancy and is now operating in power sharing mode\.?$/.test(body)) return scores(0.55, 0, 0, 0.25);
  const line = body.replace(/^systemd(?:\[\d+\])?: /, '');
  if (/^[\w@.\\:-]+\.service: Scheduled restart job, restart counter is at \d+\.$/.test(line)) return scores(0.4);
  if (failedUnit(line)) return scores(0.65, 0, /'oom-kill'|'timeout'/.test(line) ? 0.45 : 0);
  if (/^(?:[\w@.\\:-]+\.service|session-(?:c)?\d+\.scope): Deactivated successfully\.$/.test(line)) return scores(0);
  const http = /^Gateway request failed http_status=(5\d\d) method=(?:GET|HEAD|PUT|POST|DELETE|PATCH) path=\/[a-zA-Z0-9/_-]+ reason=Internal failure detail suppressed\.$/.exec(body);
  if (http && !counter.test(body)) return scores(0.45, 0, http[1] === '504' ? 0.4 : 0);
  if (isStorageFailure(body)) return scores(0.8, 0, 0.35);
  const gateway = body.startsWith('Gateway request failed {');
  if (!gateway && !body.startsWith('{')) return;
  try {
    const row = JSON.parse(gateway ? body.slice('Gateway request failed '.length) : body);
    if (row.success === true || row.simulated || row.resolved || row.recovered || counter.test(body)) return;
    if (gateway) {
      const codes = [row.status, row.statusCode, row.http_status, row.response?.status, row.res?.statusCode].filter(v => v != null);
      if (!codes.length || !codes.every(c => ['number', 'string'].includes(typeof c) && /^5\d\d$/.test(String(c)) && String(c) === String(codes[0]))) return;
      // Leave exceptions, security signals and richer application diagnostics for the model.
      if (!Object.keys(row).every(k => ['method','path','status','statusCode','http_status','durationMs','duration_ms','requestId','request_id','reason'].includes(k))
          || (row.reason != null && row.reason !== 'Internal failure detail suppressed.')
          || !/^(GET|HEAD|PUT|POST|DELETE|PATCH)$/.test(row.method) || typeof row.path !== 'string'
          || !/^\/[a-zA-Z0-9/_-]+$/.test(row.path)) return;
      return scores(0.45, 0, Number(codes[0]) === 504 ? 0.4 : 0);
    }
    // A missing heartbeat is a present monitoring fault, not a prediction of an
    // outage. The sender explicitly supplies the baseline; require consistent
    // numbers and both copies of the observation before skipping the model.
    if (row.event === 'service_health_transition' && typeof row.message === 'string'
        && typeof row.service === 'string' && row.service.trim() && typeof row.summary === 'string'
        && Object.keys(row).length === 4) {
      const stale = /^FAULT: status report is stale \(no update within ([1-9]\d{0,8}) seconds\); observed report age ([1-9]\d{0,8}) seconds; allowed age ([1-9]\d{0,8}) seconds$/.exec(row.message);
      if (stale && stale[1] === stale[3] && Number(stale[2]) > Number(stale[3])
          && /^[^:\r\n]{1,96}: Needs attention: /.test(row.summary)
          && row.summary.slice(row.summary.indexOf(': Needs attention: ') + ': Needs attention: '.length) === row.message.slice(7)) {
        const prolonged = Number(stale[2]) >= 3 * Number(stale[3]);
        return { ...scores(prolonged ? 0.65 : 0.4), anomaly: prolonged ? 0.4 : 0.2 };
      }
    }
    if (row.event === 'service_health_transition' && row.message === 'FAULT: daemon failure (exit-code)'
        && typeof row.service === 'string' && typeof row.summary === 'string'
        && /^[^:\r\n]{1,96}: Needs attention: daemon failure \(exit-code\)$/.test(row.summary)) return scores(0.65);
    if (row.event === 'telemetry_rssi_queue_full' && Number.isSafeInteger(row.dropped) && row.dropped > 0
        && typeof row.summary === 'string' && row.summary.startsWith('RSSI archive queue is full; an RSSI batch was lost.')) return scores(0.8);
    if (row.event === 'telegram_storage_fault' && typeof row.summary === 'string'
      && /^Telegram cannot read or write its notification queue\. state: notification storage is unavailable or failed validation[;.]/.test(row.summary)) return scores(0.7);
  } catch { /* non-JSON or truncated: preserve normal scoring */ }
}
