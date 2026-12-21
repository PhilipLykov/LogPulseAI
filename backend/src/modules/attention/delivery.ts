import { createHash } from 'node:crypto';

export type DeliveryModule = 'postfix' | 'job_delivery';
export type DeliveryFact = {
  key: string;
  state: 'deferred' | 'failed' | 'completed';
  /** Elapsed producer time for this item, independent of ingestion latency. */
  ageSeconds?: number;
  stream?: string;
  work?: string;
};

// Keep private destinations out of incident keys, logs and prompt text. The
// caller also scopes by system, source and sender. A fact alone does not
// establish chronology, freshness, job ID reuse or end-to-end service health.
function fact(identity: string[], state: DeliveryFact['state'], ageSeconds?: number): DeliveryFact {
  const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const result: DeliveryFact = ageSeconds === undefined ? { key,state } : { key,state,ageSeconds };
  if (state==='deferred') {
    // Do not mistake retry counts, aliases or distinct recipients of one
    // message for independent operations. Keep identifiers local and opaque.
    const hash=(parts:string[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    const mail=identity[0]==='postfix';
    result.work=hash(identity.slice(0,mail?3:4));
    result.stream=hash(mail?[identity[0],identity[1],identity[3].split('@')[1]]:
      [identity[0],identity[1],identity[2],identity[4]]);
  }
  return result;
}

const placeholder = /^(?:none|null|unknown|undefined|redacted|filtered|masked|hidden|n\/a|noqueue|-)$/i;
const nonLive = /(?:^|[_.@/-])(?:example|demo|test|replay|mock|simulated?|simulation|simulator|dry-run|dry_run)(?:[_.@/-]|$)/i;
const processName = /^[a-zA-Z0-9][a-zA-Z0-9._@/-]{0,126}$/;
const address = /^[a-zA-Z0-9!#$%&'*+/=?^_~{|}-]+(?:\.[a-zA-Z0-9!#$%&'*+/=?^_~{|}-]+)*@[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/;

function destination(value: string) {
  if (value.length > 320 || !address.test(value) || value.includes('..') || /[.-]$/.test(value)) return;
  const [local, domain] = value.split('@');
  if (placeholder.test(local) || /^\*+$/.test(local) || placeholder.test(domain)) return;
  // Domains ignore case. Keep the local part and plus tags verbatim.
  return local + '@' + domain.toLowerCase();
}

// orig_to may be a bare local alias. Keep it distinct from any expanded
// destination or another alias, even when both resolve to the same mailbox.
function alias(value: string) {
  if (/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,63}$/.test(value) && !placeholder.test(value)) return value;
  return destination(value);
}

// Match a single complete Postfix log_adhoc delivery record in wire order.
// https://github.com/vdukhovni/postfix/blob/master/postfix/src/global/log_adhoc.c
// Never extract a status out of server replies, message bodies or qmgr removals.
const sender = /^(postfix(?:-[a-zA-Z0-9_.-]+)?)\/(smtp|lmtp|local|virtual|error|retry)$/;
const envelope = /^([A-F0-9]{5,32}|[a-zA-Z0-9]{13,32}): to=<([^<>, ]+)>(?:, orig_to=<([^<>, ]+)>)?, relay=([^, ()]{1,512})(?:, conn_use=[1-9]\d{0,9})?, delay=(\d{1,12}(?:\.\d{1,6})?)(?:, delays=\d{1,12}(?:\.\d{1,6})?(?:\/\d{1,12}(?:\.\d{1,6})?){3})?(?:, tls=[^, ()=]{1,128})?, dsn=([245])\.\d{1,3}\.\d{1,3}, status=(deferred|bounced|sent)(?: \((.+)\))?$/;
const duplicate = /\b(?:to|orig_to|dsn|status|delay|relay)\s*=/i;
// Require an unambiguous acceptance or a final local delivery. A forward,
// partial result or further queued hop has no authority to clear a failure.
const accepted = /^250(?: 2\.\d{1,3}\.\d{1,3})? (?:ok|accepted|delivered|message accepted|message accepted for delivery)[.!]?$/i;
const localDelivery = /^delivered to (?:mailbox|maildir|file)$/i;

function postfix(text: string, program: string): DeliveryFact | undefined {
  const emitter = sender.exec(program);
  if (!emitter) return;
  const record = envelope.exec(text);
  if (!record) return;
  const [, id, to, orig, relay, seconds, code, status, reason] = record;
  const target = destination(to);
  const original = orig && alias(orig);
  if (!target || (orig && !original) || placeholder.test(id) || (reason && duplicate.test(reason))) return;
  // A retry may use a different relay, delivery agent or PID in the same
  // Postfix instance. Alias expansion can produce multiple final recipients.
  const identity = ['postfix', emitter[1], id, target, original ?? ''];
  const age = Number(seconds);
  if (status === 'deferred' && code === '4') return fact(identity, 'deferred', age);
  if (status === 'bounced' && code === '5') return fact(identity, 'failed', age);
  if (status !== 'sent' || code !== '2' || placeholder.test(relay) || !reason) return;
  const transport = emitter[2];
  if ((transport === 'smtp' || transport === 'lmtp') && accepted.test(reason) ||
      (transport === 'local' || transport === 'virtual') && localDelivery.test(reason)) {
    return fact(identity, 'completed', age);
  }
}

// Explicit contract for custom producers. Identifiers are opaque strings,
// e.g. {"queue":"nightly","job_id":"a-12","target":"archive","status":"deferred"}.
// Reject arbitrary annotations and duplicate keys. The flat alphabet excludes
// commas and escapes, so every comma must introduce one distinct property.
const fields = new Set(['queue', 'job_id', 'target', 'status', 'age_seconds']);
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._@:/+-]{0,255}$/;
function known(value: unknown): value is string {
  return typeof value === 'string' && identifier.test(value) && !placeholder.test(value);
}

function job(text: string, program: string): DeliveryFact | undefined {
  if (!text.startsWith('{') || !text.endsWith('}') || text.length > 1024 || text.includes('\\')) return;
  let row;
  try { row = JSON.parse(text); } catch { return; }
  const keys = Object.keys(row);
  if (keys.length !== text.split(',').length || keys.some(k => !fields.has(k))) return;
  const { queue, job_id, target, status, age_seconds } = row;
  if (!known(queue) || !known(job_id) || !known(target) || nonLive.test(queue)) return;
  if (age_seconds !== undefined && (!Number.isSafeInteger(age_seconds) || age_seconds < 0 ||
      !/"age_seconds" *: *(?:0|[1-9]\d*) *(?:,|})/.test(text))) return;
  const identity = ['job_delivery', program, queue, job_id, target];
  switch (status) {
    case 'retrying':
    case 'deferred': return fact(identity, 'deferred', age_seconds);
    case 'failed': return fact(identity, 'failed', age_seconds);
    case 'completed': return fact(identity, 'completed', age_seconds);
    default: return;
  }
}

export function deliveryFact(module: DeliveryModule, message: string, program?: string | null): DeliveryFact | undefined {
  if (typeof message !== 'string' || !message || message.length > 4096 || /[\x00-\x1f\x7f\u2028\u2029]/.test(message)) return;
  if (program != null && (typeof program !== 'string' || program.length > 140)) return;
  const text = message.trim().replace(/^- - /, '');
  const name = program?.replace(/\[[1-9]\d{0,9}\]$/, '') ?? '';
  if (program != null && (!processName.test(name) || placeholder.test(name) || nonLive.test(name))) return;
  if (module === 'postfix') return postfix(text, name);
  if (module === 'job_delivery') return job(text, name);
}
