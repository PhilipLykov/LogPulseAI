import { operationalImpact } from './operationalImpact.js';

/**
 * Deterministic outcomes in text logs. Parse the status column, never a
 * number in a URL, response size, referrer or agent. Restrict to the
 * complete common/combined access format. Keep client errors separate
 * from server failures and avoid turning normal misses into alarms.
 */
const access = /^\S{1,255} - \S{1,255} \[\d{2}\/[A-Za-z]{3}\/\d{4}:\d{2}:\d{2}:\d{2} [+-]\d{4}\] "(?:[A-Z]{2,16} [^"\s]+ HTTP\/\d(?:\.\d)?|-)" ([1-5]\d{2}) (?:\d+|-)(?: "[^"\r\n]*" "[^"\r\n]*")?$/;
const mosquitto = /^(?:\d{10}: )?(?:New connection from [\da-fA-F:.\[\]]+ on port \d{1,5}\.|New client connected from [\da-fA-F:.\[\]]+ as \S{1,256} \(p\d+, c[01], k\d+(?:, u'[^'\r\n]{1,256}')?\)\.|Client \S{1,256}(?: \[[\da-fA-F:.\[\]]+\])? disconnected\.)$/;
// BuildKit logs the initial, recoverable probe failure at warning. The
// nested transport error is diagnostic text. A fatal probe has its own
// level and message, so never infer recovery or suppress a later failure.
const buildKitProbe = /^(?:- - )?time="\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)" level=warning msg="healthcheck failed" actualDuration=(?:"\d{1,12}(?:\.\d{1,9})?(?:ns|µs|us|ms|s)"|\d{1,12}(?:\.\d{1,9})?(?:ns|µs|us|ms|s)) error="(?:\\[^\r\n]|[^"\\\r\n])+" timeout=\d{1,6}(?:ms|s)$/;
export function logOutcomeLevel(text:string, program?:string): string | undefined {
  if (text.length > 16384) return;
  const impact = operationalImpact(text, program);
  if (impact) return impact.criterion === 'failure_prediction' ? 'warning' : 'critical';
  if (program === 'dockerd' && buildKitProbe.test(text)) return 'warning';
  if (program === 'mosquitto' && mosquitto.test(text)) return 'notice';
  if (!text.includes(' HTTP/') && !text.includes('] "-" ')) return;
  const match=access.exec(text);
  if (!match) return;
  const status=Number(match[1]);
  if (status>=500) return 'error';
  if (status===429 || status===499) return 'warning';
  if (status>=400) return 'notice';
  return 'info';
}
