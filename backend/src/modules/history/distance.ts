/**
 * Exact Levenshtein distance in Unicode code points. The denominator is the
 * longer original message, including whitespace. Only round for display.
 * Prepare one pattern per query and reuse its work buffers for each candidate.
 */
export function prepareDistance(anchor: string, threshold: number) {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 20) {
    throw new RangeError('Expected a change threshold from 0 to 20 percent');
  }
  const exact = (text: string) => text === anchor ? { changes: 0, percent: 0 } : null;
  if (!threshold || !anchor.length) return exact;

  const pattern = Uint32Array.from(Array.from(anchor, c => c.codePointAt(0)!));
  const length = pattern.length;
  // Length difference alone costs at least one edit per missing code point.
  // Round outward and verify the exact ratio once the candidate is decoded.
  const min = length - Math.ceil(length * threshold / 100);
  const max = Math.ceil(length * 100 / (100 - threshold));
  const candidate = new Uint32Array(max);

  // Myers' bit-vector algorithm. Each bit marks one pattern position.
  // The caller bounds fuzzy anchors to 4096 code points.
  const words = Math.ceil(length / 32);
  const masks = new Map<number, Uint32Array>();
  const none = new Uint32Array(words);
  const positive = new Uint32Array(words);
  const negative = new Uint32Array(words);
  for (let i = 0; i < length; i++) {
    const cp = pattern[i];
    let bits = masks.get(cp);
    if (!bits) masks.set(cp, bits = new Uint32Array(words));
    bits[i >>> 5] |= 1 << (i & 31);
  }

  function distance(n: number, limit: number) {
    // Drop equal ends. Keep the left edge on a word boundary so all
    // precomputed masks still refer to the original pattern coordinates.
    let start = 0, end = length;
    while (start < n && start < end && candidate[start] === pattern[start]) start++;
    while (start < n && start < end && candidate[n-1] === pattern[end-1]) { n--; end--; }
    if (start === n || start === end) return Math.abs(end - n);
    const first = start >>> 5;
    const last = (end - 1) >>> 5;
    const finalBit = 1 << ((end - 1) & 31);
    start = first * 32;
    let score = end - start;
    positive.fill(0xffffffff, first, last + 1);
    negative.fill(0, first, last + 1);
    for (let row = start; row < n; row++) {
      const eq = masks.get(candidate[row]) ?? none;
      let carry = 0, plus = 1, minus = 0;
      for (let w = first; w <= last; w++) {
        const p = positive[w], q = negative[w];
        const x = eq[w] | q;
        // Propagate both the addition and the two horizontal shifts across
        // 32-bit words. Unsigned operands preserve bit 31 in the exact sum.
        const sum = ((x & p) >>> 0) + p + carry;
        carry = sum >= 0x100000000 ? 1 : 0;
        const same = (sum ^ p) | x;
        const hp = q | ~(same | p);
        const hn = same & p;
        if (w === last) {
          if (hp & finalBit) score++;
          if (hn & finalBit) score--;
        }
        const shifted = (hp << 1) | plus;
        positive[w] = ((hn << 1) | minus) | ~(same | shifted);
        negative[w] = shifted & same;
        plus = hp >>> 31;
        minus = hn >>> 31;
      }
      // One remaining candidate character can lower the score by at most one.
      if (score - (n - row - 1) > limit) return limit + 1;
    }
    return score;
  }

  return (text: string) => {
    if (text === anchor) return { changes: 0, percent: 0 };
    if (text.length < min || text.length > 2 * max) return null;
    let n = 0;
    for (let i = 0; i < text.length;) {
      if (n === max) return null;
      const cp = text.codePointAt(i)!;
      candidate[n++] = cp;
      i += cp > 0xffff ? 2 : 1;
    }
    const size = Math.max(length, n);
    if (Math.abs(length - n) * 100 / size > threshold) return null;
    const changes = distance(n, Math.ceil(size * threshold / 100));
    if (changes * 100 / size > threshold) return null;
    return { changes, percent: Math.round(changes * 10000 / size) / 100 };
  };
}
