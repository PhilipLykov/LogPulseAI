import type { Knex } from 'knex';

// Failures refer to real worker attempts, not the age of a table's
// updated_at. A complete sweep may sleep for 12 hours on an idle installation.
type IndexKind = 'template' | 'summary';
type Page = Record<IndexKind, {examined:number}>;
type State = 'disabled' | 'starting' | 'idle' | 'indexing' | 'retrying' | 'stalled' | 'unknown';
type Reason = 'encoding' | 'timeout' | 'database';
const iso = (at:number|null) => at === null ? null : new Date(at).toISOString();
const silenceMs = 180_000;

function classify(error:unknown):Reason {
  const code = (error as {code?:unknown} | null)?.code;
  if (code === '22021' || code === '22P05') return 'encoding';
  if (code === '57014' || code === '55P03' || code === 'ETIMEDOUT') return 'timeout';
  return 'database';
}

export class VectorHealth {
  private state: State = 'starting';
  private failures = 0;
  private reason: Reason | null = null;
  private since: number | null;
  private lastSuccess: number | null = null;
  private recovered: number | null = null;
  private lastObservation: number;
  private awaitingProgress = false;
  private readonly interrupted = new Set<IndexKind>();

  constructor(now=Date.now()) {
    this.lastObservation = this.since = now;
  }

  failed(error:unknown, phase:IndexKind|null, now=Date.now()) {
    if (!this.failures) this.since = now;
    this.lastObservation = now;
    this.recovered = null;
    this.reason = classify(error);
    if (phase) this.interrupted.add(phase);
    this.failures++;
    // A single timeout or another worker holding the lock is not an outage.
    this.state = this.failures >= 3 && this.since !== null && now - this.since >= 120_000
      ? 'stalled' : 'retrying';
    if (this.state === 'stalled') this.awaitingProgress = true;
  }

  completed(result:Page | null | undefined, now=Date.now()) {
    // Lock contention gives no evidence about local progress or recovery.
    if (result === undefined) return;
    this.lastObservation = now;
    if (result === null) {
      this.state = 'disabled';
      this.awaitingProgress = false;
      this.lastSuccess = this.recovered = null;
    } else {
      const work = result.template.examined + result.summary.examined;
      // Do not claim that a failed section recovered when only the other
      // section advanced, or the transaction merely observed an empty queue.
      if (this.awaitingProgress && work > 0) {
        for (const kind of this.interrupted) {
          if (result[kind].examined > 0) this.interrupted.delete(kind);
        }
        if (!this.interrupted.size) {
          this.recovered = now;
          this.awaitingProgress = false;
        }
      }
      this.lastSuccess = now;
      this.state = work > 0 ? 'indexing' : 'idle';
    }
    if (!this.awaitingProgress) this.interrupted.clear();
    this.failures = 0;
    this.since = null;
    this.reason = null;
  }

  snapshot(now=Date.now()) {
    const stale = now - this.lastObservation > silenceMs;
    return {
      state: stale ? 'unknown' as const : this.state,
      failures: this.failures,
      since: iso(this.since),
      last_success_at: iso(this.lastSuccess),
      recovered_at: stale ? null : iso(this.recovered),
      reason: this.reason,
    };
  }
}

const workers = new WeakMap<Knex,VectorHealth>();
let local:VectorHealth | undefined;

export function observeVectorWorker(db:Knex) {
  const health = new VectorHealth();
  workers.set(db,health);
  local = health;
  return {health,stop(){
    if (workers.get(db) === health) workers.delete(db);
    if (local === health) local = undefined;
  }};
}

// The admin route uses its DB identity. The single-process RAM snapshot
// reads the local worker. Neither surface gets SQL, IDs, logs, or credentials.
export function vectorHealthSnapshot(db?:Knex) {
  return (db ? workers.get(db) : local)?.snapshot();
}
