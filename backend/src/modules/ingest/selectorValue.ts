import { isIPv4, isIPv6 } from 'node:net';
import { cleanTransportAddress } from './normalize.js';

// Ports belong to a delivery, not the normalized sender. A bracketed IPv6
// endpoint is otherwise a valid (and very broad) regex character class.
export function hasAddressPort(value: string): boolean {
  const endpoint = value.replace(/^(?:tcp|udp):\/\//i, '');
  if (/^(?:\d{1,3}\.){3}\d{1,3}:\d+$/.test(endpoint)) return true;
  const bracketed = /^\[([^\]]+)\]:\d+$/.exec(endpoint);
  return !!bracketed && isIPv6(bracketed[1]);
}

// Compare literal IPv6 by address without altering stored data or requiring a
// particular compression style. Do not strip a link-local interface identifier.
function addressKey(value: string): string {
  const [address, zone] = value.split('%');
  return new URL('http://[' + address + ']/').hostname + (zone ? '%' + zone : '');
}

export function matchesSourceValue(field: string, pattern: string, value: unknown, raw = false): boolean {
  const text = String(value);
  const addressField = field === 'source_ip' || field === 'host';
  // Profile selection runs before normalization. Remove the transport envelope
  // here as well, so the profile and the final source use the same address.
  const ev = raw && addressField ? cleanTransportAddress(text) ?? text : text;
  if (addressField && isIPv4(pattern)) return ev === pattern;
  if (addressField && pattern.includes(':')) {
    if (hasAddressPort(pattern)) return false; // stale pre-validation selector
    const unwrapped = /^\[([^\]]+)\]$/.exec(pattern)?.[1];
    // Includes plain ::1 stored by the previous editor. Explicit expressions
    // such as ^2001:db8:.*$ still use ordinary case-insensitive regex matching.
    const literal = pattern.startsWith('^') && pattern.endsWith('$')
      ? pattern.slice(1,-1).replace(/\\\./g,'.') : pattern;
    const ip = unwrapped && isIPv6(unwrapped) ? unwrapped : literal;
    if (isIPv6(ip)) {
      if (!isIPv6(ev)) return false;
      if (ev === ip) return true;
      try { return addressKey(ev) === addressKey(ip); } catch { return false; }
    }
  }
  try {
    return new RegExp(pattern, 'i').test(ev);
  } catch {
    return ev.toLowerCase() === pattern.toLowerCase();
  }
}
