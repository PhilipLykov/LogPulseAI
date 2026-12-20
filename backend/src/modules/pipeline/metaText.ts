/** Keep the filtered instruction outside the event text budget, including at the minimum limit. */
export function metaPromptText(filteredMessage: string, configured: number, filteredAck?: string): string {
  const text = clipMetaText(filteredMessage, configured);
  return filteredAck == null ? text : `[ACK] ${text} — ${filteredAck}`;
}

/** Bound the redacted prompt copy only. Keep the start and the outcome at the end.
 * The full source, scores, event indices and independent resolution checks stay intact. */
export function clipMetaText(message: string, configured: number): string {
  const limit = Number.isFinite(configured)
    ? Math.min(10000, Math.max(50, Math.floor(configured))) : 512;
  if (message.length <= limit) return message;
  const marker = ' [...truncated] ';
  const room = limit - marker.length;
  let left = Math.ceil(room * 0.6);
  let right = message.length - (room - left);
  if (/[\uD800-\uDBFF]/.test(message[left - 1])) left--;
  if (/[\uDC00-\uDFFF]/.test(message[right])) right++;
  return message.slice(0, left) + marker + message.slice(right);
}
