import type { WindowEvidence } from '../../services/EventSource.js';

type Sample = WindowEvidence['examples'][number];
const transition = /^(?:- - )?%LINK-3-UPDOWN: Interface ([a-zA-Z][\w.:/-]{0,79}), changed state to (down|up)\.?$/;

/** Observed pairs only. Do not infer the role, suppress a raw event or close a finding.
 * LINEPROTO and PORT_SECURITY describe other things and cannot complete a LINK pair.
 * An ambiguous sequence or compressed template is unsuitable for timing. */
export function linkPairs(rows: Sample[]) {
  const groups = new Map<string, Array<{ row: Sample; direction: string }>>();
  for (const row of rows) {
    if (!row.originIndex || !row.sourceId || !row.host || /^(?:-|unknown|localhost)$/i.test(row.host)) continue;
    const match = transition.exec(row.message);
    if (!match) continue;
    const key = JSON.stringify([row.sourceId, row.originIndex, row.host, match[1]]);
    const group = groups.get(key) ?? [];
    group.push({ row, direction: match[2] });
    groups.set(key, group);
  }
  const pairs: Array<{ down: Sample; up: Sample; elapsedMs: number }> = [];
  for (const group of groups.values()) {
    if (group.length !== 2 || group.some(({ row }) => row.acknowledged || row.count !== 1 ||
        !row.timestamp || (row.lastTimestamp && row.lastTimestamp !== row.timestamp))) continue;
    const down = group.find(x => x.direction === 'down')?.row;
    const up = group.find(x => x.direction === 'up')?.row;
    if (!down || !up) continue;
    const elapsedMs = Date.parse(up.timestamp!) - Date.parse(down.timestamp!);
    if (elapsedMs > 0 && elapsedMs <= 120_000) pairs.push({ down, up, elapsedMs });
  }
  return pairs;
}

/** Resolve references only after filtering, sorting and appending supplemental examples. */
export function linkObservations(rows: Sample[], pairs: ReturnType<typeof linkPairs>) {
  const numbers = new Map(rows.map((row, i) => [row, i + 1]));
  return pairs.flatMap(({ down, up, elapsedMs }) => {
    const start = numbers.get(down), end = numbers.get(up);
    return start && end ? [{ start, end, elapsedMs }] : [];
  }).slice(0, 16);
}
