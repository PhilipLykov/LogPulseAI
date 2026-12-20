// Track changes in the ACK selection without retaining messages, identifiers of
// individual events, people, or a history. Global ACK affects all PG owners.
export const ACK_LOCK_CLASS = 54018;
export function ackKey(system?: string) {
  return 'ack-revision:' + (system?.toLowerCase() || '*');
}
