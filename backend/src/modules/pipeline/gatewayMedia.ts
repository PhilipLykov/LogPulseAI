// Match the two complete forms shared by template extraction and summary evidence. JSON.parse would
// also admit duplicate keys, alternate encodings and unreviewed extra fields.
const plain = /^Gateway request failed http_status=503 method=GET path=\/api\/v1\/camera-media\/([a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}) reason=Internal failure detail suppressed\.$/;
const json = /^Gateway request failed \{"method":"GET","path":"\/api\/v1\/camera-media\/([a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12})","status":503,"reason":"Internal failure detail suppressed\."\}$/;
export function media(message:string) {
  if (typeof message!=='string') return;
  const framed = message.startsWith('- - ');
  const body = framed ? message.slice(4) : message;
  const object = body.startsWith('Gateway request failed {');
  const match = (object ? json : plain).exec(body);
  if (match) return { item:match[1].toLowerCase(), format:(framed ? 'framed-' : '') + (object ? 'json' : 'plain') };
}
