/** Match slice(0, limit) but never emit half a supplementary character. */
export function textPrefix(text: string, limit: number): string {
  const head = text.slice(0, limit);
  if (head.length < text.length && /[\uD800-\uDBFF]$/.test(head) &&
      /[\uDC00-\uDFFF]/.test(text.charAt(head.length))) return head.slice(0, -1);
  return head;
}
