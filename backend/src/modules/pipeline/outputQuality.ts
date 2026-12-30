// Signal only a loss of text fidelity. Preserve the stored message, never
// interpret these bytes as an outage, a successful call or a recovery.
export function undecodableOutput(text: string): boolean {
  if (!text || text.length < 24 || text.length > 16384 || !text.includes('\uFFFD')) return false;
  let replacements = 0, controls = 0;
  for (let i = 0; i < text.length; i++) {
    const n = text.charCodeAt(i);
    if (n === 0xfffd) replacements++;
    else if (n === 0x2400 || n < 9 || n === 11 || (n > 13 && n < 32) || n === 127) controls++;
  }
  // Leave readable words, status codes and common short conditions alone.
  return replacements >= 8 && controls >= 2 && replacements * 4 >= text.length &&
    (replacements + controls) * 5 >= text.length * 2 &&
    !/[\p{L}\p{M}]{4}|\p{N}{3}|(?:^|[^\p{L}])(?:ok|up|no|on|io|db|ip|err|bad|off|out|low|not|end|eof|oom|sql|нет|да)(?=$|[^\p{L}])/iu.test(text);
}

export const OUTPUT_NOTICE = 'Unreadable output with many decoding errors and control characters. Check the log format. No service failure or recovery can be inferred from this fragment.';
