import { isIP } from 'node:net';
import type { TemplateEvent } from './dedup.js';

// Numeric reuse is opt-in per complete producer format. Measurements never
// replace the original message, event identity or real timestamp.
export interface AccountingPeak {
  cpuMs: number;
  memoryTenths: number; // one tenth of the producer's M
}

export function accountingCandidate(row: TemplateEvent) {
  return row.program === 'systemd' && row.severity === 'info' && row.access_on_time === true &&
    row.message.length <= 192 && row.message.includes(': Consumed ');
}

// A provider can reason about a human limit that falls inside a bucket.
// Keep both the original and filtered context in the regular fingerprint.
const limit = /[<>≤≥%]|threshold|limit|budget|quota|maximum|minimum|alert above|no more|порог|лимит|квот|выше|ниже|более|менее|максимум|минимум|prag|buget|cel mult/iu;
const valueWithUnit = /\d\s*(?:[kmgt](?:i?b)?|[кмгт](?:и?б)?|bytes?|m?s|sec|minutes?|мин|сек|мс|с)(?![\p{L}\p{N}])/iu;
const metric = /cpu|memory|ram\b|памят|процессор|memorie/iu;

export function hasMeasurementLimit(text: string) {
  return limit.test(text) || valueWithUnit.test(text) || (metric.test(text) && /\d/.test(text));
}

// Only cumulative CPU duration and a memory peak reported when a unit ended.
// Bins are cache partitions, never warning thresholds. Preserve the entire
// unit name, including account and instance numbers, in the scoring key.
const cpuEdges = [1_000, 1_500, 2_000, 3_000, 5_000, 8_000, 10_000, 15_000, 20_000, 30_000, 45_000, 60_000, 90_000, 120_000];
const memoryEdges = [10, 20, 40, 80, 120, 160, 240, 320, 480, 640, 960, 1280, 1920, 2560, 3840, 5120];
const accounting = /^((?:- - )?[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,94}\.(?:slice|service|scope)): Consumed (?:(1)min )?([0-9]|[1-5][0-9])(?:\.([0-9]{1,3}))?s CPU time, (0|[1-9][0-9]{0,2})(?:\.([0-9]))?M memory peak\.$/;

function read(message: string) {
  const match = accounting.exec(message);
  if (!match) return;
  const [, unit, minute, sec, frac, memory, decimal] = match;
  const cpuMs = (minute ? 60_000 : 0) + Number(sec) * 1000 + Number((frac ?? '').padEnd(3, '0'));
  const memoryTenths = Number(memory) * 10 + Number(decimal ?? 0);
  if (cpuMs < 500 || memoryTenths < 5 || memoryTenths >= 5120) return;
  return { unit, cpuMs, memoryTenths };
}

export function accountingTemplate(row: TemplateEvent) {
  if (!accountingCandidate(row) || !row.log_source_id || row.connector_id === undefined ||
      row.facility !== 'daemon' || !row.host?.trim() || /^(?:-|unknown|localhost)$/i.test(row.host) ||
      !row.source_ip || !isIP(row.source_ip) || /^(?:0\.0\.0\.0|::)$/.test(row.source_ip) ||
      !row.timestamp || !/(?:Z|[+-]\d\d(?::?\d\d)?)$/.test(row.timestamp)) return;
  const time = Date.parse(row.timestamp);
  const parsed = read(row.message);
  if (!parsed || !Number.isFinite(time)) return;
  const cpuBelow = cpuEdges.find(n => parsed.cpuMs < n)!;
  const memoryBelow = memoryEdges.find(n => parsed.memoryTenths < n)!;
  return {
    hour: Math.floor(time / 3_600_000),
    text: parsed.unit + ': Consumed <CPU below ' + cpuBelow + 'ms> CPU time, <peak below ' + (memoryBelow / 10) + 'M> memory peak.',
  };
}

// Send real samples, never a synthetic pair of peaks. A second full example
// is necessary if a different record holds the larger memory reading.
// Recompute after removing any acknowledged inputs from a pending request.
export function accountingRepresentative(events: Pick<TemplateEvent, 'id'|'message'>[]) {
  let cpu, memory;
  for (const event of events) {
    const sample = read(event.message);
    if (!sample) throw Error('Invalid accounting representative');
    if (!cpu || sample.cpuMs > cpu.sample.cpuMs) cpu = { sample, event };
    if (!memory || sample.memoryTenths > memory.sample.memoryTenths) memory = { sample, event };
  }
  if (!cpu || !memory) throw Error('Empty accounting representative');
  const peak: AccountingPeak = { cpuMs: cpu.sample.cpuMs, memoryTenths: memory.sample.memoryTenths };
  const second = cpu.sample.memoryTenths < peak.memoryTenths;
  return {
    peak,
    representativeEventId: cpu.event.id,
    representativeMessage: cpu.event.message + (second ? '\nAnother observation of the same unit: ' + memory.event.message : ''),
  };
}

// The bucket alone is insufficient. Even a small new high on either
// measurement deserves a new assessment.
export function coversPeak(cached: { _accounting?: AccountingPeak }, current: AccountingPeak) {
  const peak = cached._accounting;
  return !!peak && Number.isSafeInteger(peak.cpuMs) && Number.isSafeInteger(peak.memoryTenths) &&
    peak.cpuMs < 120000 && peak.memoryTenths < 5120 &&
    current.cpuMs >= 500 && current.memoryTenths >= 5 &&
    peak.cpuMs >= current.cpuMs && peak.memoryTenths >= current.memoryTenths &&
    cpuEdges.find(n => peak.cpuMs < n) === cpuEdges.find(n => current.cpuMs < n) &&
    memoryEdges.find(n => peak.memoryTenths < n) === memoryEdges.find(n => current.memoryTenths < n);
}

// Retain a bounded set of incomparable observations with six zero scores.
// A fresh assessment must neither extend earlier TTLs nor manufacture
// coverage by taking CPU from one past request and memory from another.
interface PriorPeak extends AccountingPeak { at:number }
interface Measurements { _accounting?:AccountingPeak; _priorPeaks?:PriorPeak[] }

function recent(value:Measurements,now:number,ttl:number) {
  const prior=value._priorPeaks;
  if(!Array.isArray(prior)||prior.length>4)return [];
  return prior.filter(p=>p && Number.isSafeInteger(p.at) && p.at<=now && now-p.at<ttl &&
    Number.isSafeInteger(p.cpuMs) && p.cpuMs>=500 && p.cpuMs<120000 &&
    Number.isSafeInteger(p.memoryTenths) && p.memoryTenths>=5 && p.memoryTenths<5120);
}

export function retainZeroPeaks(value:Measurements,at:number,current:AccountingPeak,now:number,ttl:number) {
  const prior=value._accounting;
  if(!prior || !Number.isSafeInteger(at) || at>now || now-at>=ttl)return [];
  return [{cpuMs:prior.cpuMs,memoryTenths:prior.memoryTenths,at},...recent(value,now,ttl)]
    .filter(p=>coversPeak({_accounting:p},p) && !coversPeak({_accounting:current},p))
    .slice(0,4);
}

export function priorZeroCovers(value:Measurements,current:AccountingPeak,now:number,ttl:number) {
  return recent(value,now,ttl).some(p=>coversPeak({_accounting:p},current));
}
