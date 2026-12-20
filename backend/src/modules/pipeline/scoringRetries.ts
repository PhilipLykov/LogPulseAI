import type { Knex } from 'knex';

// The database remains the source of pending work. This bounded in-process
// delay stores opaque template IDs, never events, prompts or credentials.
interface Retry {
  system: string;
  policy: string;
  failures: number;
  due: number;
  last: number;
  width: number;
}
const CAP = 4096;
const RETAIN_MS = 60 * 60_000;
const byConnection = new WeakMap<Knex, ScoringRetries>();
export function scoringRetries(db: Knex) {
  let book = byConnection.get(db);
  if (!book) {
    book = new ScoringRetries();
    byConnection.set(db, book);
  }
  return book;
}

type Item = { templateId: string };
export class ScoringRetries {
  private readonly entries = new Map<string, Retry>();
  private retryFirst = new Set<string>();

  get size() { return this.entries.size; }

  has(templateId: string) { return this.entries.has(templateId); }

  /** A new policy (including manual resume) must be tried immediately. */
  reconcile(policy: (system: string) => string | undefined, now = Date.now()) {
    const retained = new Set<string>();
    for (const [id, entry] of this.entries) {
      if (entry.due + RETAIN_MS <= now || policy(entry.system) !== entry.policy) this.entries.delete(id);
      else if (this.retryFirst.has(entry.system)) retained.add(entry.system);
    }
    this.retryFirst = retained;
  }

  defer(system: string, policy: string, batch: Item[], now = Date.now()) {
    for (const { templateId } of batch) {
      const old = this.entries.get(templateId);
      const failures = Math.min(5, (old?.failures ?? 0) + 1);
      const wait = Math.min(900_000, 60_000 * 2 ** (failures - 1));
      // Keep an initial retry intact. Repeatedly invalid batches are split
      // so one bad item cannot indefinitely suppress its healthy neighbours.
      const width = failures === 1 ? batch.length : Math.ceil(batch.length / 2);
      this.entries.delete(templateId);
      this.entries.set(templateId, { system, policy, failures, due: now + wait, last: now, width });
      if (this.entries.size > CAP) this.entries.delete(this.entries.keys().next().value!);
    }
  }

  clear(batch: Item[]) {
    for (const item of batch) this.entries.delete(item.templateId);
  }

  excluded(system: string, now = Date.now()) {
    const ids: string[] = [];
    for (const [id, entry] of this.entries) if (entry.system === system && entry.due > now) ids.push(id);
    return ids;
  }

  // Keep the previous minimum delay for the sender itself. An unrelated
  // sender can drain at its normal pace while these requests wait.
  senderWaiting(system: string, now = Date.now()) {
    for (const e of this.entries.values()) if (e.system === system && e.last + 30_000 > now) return true;
    return false;
  }

  /** Each page is homogeneous. Remember a due retry behind a dispatched
   * fresh page until the sender actually gets its retry turn. Planning
   * pages before a time-budget or quota check must not consume a turn. */
  requestStarted(first: Item, next?: Item) {
    const sent = this.entries.get(first.templateId);
    if (sent) this.retryFirst.delete(sent.system);
    else if (next) {
      const waiting = this.entries.get(next.templateId);
      if (waiting) this.retryFirst.add(waiting.system);
    }
  }

  /** Never mix a suspect template with fresh work. Group only templates
   * from the same attempt and limit the width after repeated failures. */
  pages<T extends Item>(rows: T[], size: number, now = Date.now()): T[][] {
    const fresh: T[][] = [];
    const retry = new Map<number, T[][]>();
    for (const row of rows) {
      const entry = this.entries.get(row.templateId);
      // New arrivals start with a NULL template_id. Check again once linked.
      if (entry && entry.due > now) continue;
      const target = entry ? retry.get(entry.last) ?? [] : fresh;
      if (entry) retry.set(entry.last, target);
      const width = Math.min(size, entry?.width ?? size);
      if (!target.length || target[target.length - 1].length >= width) target.push([]);
      target[target.length - 1].push(row);
    }
    // A sender may get only one request per slice. Keep the oldest due
    // retry and fresh work in the first two slots across successive passes.
    const waiting = [...retry.keys()].sort((a,b) => a-b).flatMap(k => retry.get(k)!);
    if (!waiting.length || !fresh.length) return waiting.length ? waiting : fresh;
    const oldest = this.entries.get(waiting[0][0].templateId);
    if (oldest && this.retryFirst.has(oldest.system)) {
      return [waiting[0], fresh[0], ...waiting.slice(1), ...fresh.slice(1)];
    }
    return [fresh[0], ...waiting, ...fresh.slice(1)];
  }

  snapshot(now = Date.now()) {
    let due = Infinity, count = 0;
    const systems = new Set<string>();
    for (const entry of this.entries.values()) {
      if (entry.due <= now) continue;
      count++;
      systems.add(entry.system);
      due = Math.min(due, entry.due);
    }
    return { templates: count, systems: systems.size, next_at: count ? new Date(due).toISOString() : null };
  }
}
