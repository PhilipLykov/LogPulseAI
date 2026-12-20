type Line = { program?: string|null; message: string; severity?: string|null };
type Transition = { action: string; state: 'suspended' | 'resumed' };

const line = /^(?:- - )?(action 'action-\d{1,4}-builtin:omfwd') (suspended|resumed) \(module 'builtin:omfwd'\)(, retry 0\. There should be messages before this one giving the reason for suspension\.)? \[v\d{1,2}\.\d{3,5}\.\d{1,3} try https?:\/\/(?:www\.)?rsyslog\.com\/e\/(\d{4}) ?\]$/;
const brief = /^(?:- - )?(action '[\w.:-]{1,64}-builtin:omfwd') (suspended|resumed) \(module 'builtin:omfwd'\)$/;

/** A pause is an operational signal, not proof of loss or an audit violation.
 * Only recovery matching also accepts the entire legacy message without a code. */
export function readOmfwd(row: Line | undefined, allowBrief = false): Transition | undefined {
  if (row?.program !== 'rsyslogd' || row.message.length > 512 || /[\r\n\u2028\u2029]/.test(row.message)) return;
  const full = line.exec(row.message);
  if (full) {
    const paused = full[2] === 'suspended';
    if (!!full[3] !== paused || full[4] !== (paused ? '2007' : '2359')
        || row.severity !== (paused ? 'warning' : 'info')) return;
    return { action: full[1], state: paused ? 'suspended' : 'resumed' };
  }
  const short = allowBrief && brief.exec(row.message);
  if (short) return { action: short[1], state: short[2] === 'suspended' ? 'suspended' : 'resumed' };
}

/** Restrict correction and closure to one explicit forwarding issue. The
 * action for an unnamed issue must be established by every cited witness. */
export function sameForwardIssue(text: string, action: string) {
  const issue = text.trim();
  if (/^rsyslogd? (?:forwarding|omfwd) (?:is |was )?(?:suspended|interrupted|paused)\.?$/i.test(issue)) return true;
  const name = action.slice("action '".length,-1);
  const named = /^rsyslogd? (?:forwarding )?(?:action )?(?:'([\w.:-]+)'|([\w.:-]+)) (?:is |was )?suspended\.?$/i.exec(issue);
  return !!named && (named[1] ?? named[2]) === name;
}

// An unknown omfwd change at the same emitter is not a success. Explicitly
// separate actions can proceed independently, even on the same host.
export function blocksForwardRecovery(row: Line, action: string) {
  // SQL returns a 513th character on overflow. Never accept a prefix.
  if (row.message.length > 512) return true;
  const name = action.slice("action '".length,-1).toLowerCase();
  const named = /^(?:- - )?action '([\w.:-]+-builtin:omfwd)' /.exec(row.message);
  if (named && named[1].toLowerCase() !== name && !row.message.toLowerCase().includes(name)) return false;
  const state = readOmfwd(row, true);
  return state?.action !== action || state.state !== 'resumed'
    || !/^(?:info(?:rmational)?|notice|debug|normal)$/i.test(row.severity ?? '');
}
