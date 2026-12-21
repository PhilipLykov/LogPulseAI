import { createHash } from 'node:crypto'

export type Draft = {
  name: string
  source_id: string
  program: string
  axis: number
  opening: string
  closing: string
}
export type Rule = Draft & { id: string; enabled: boolean }

type Sender = {
  system_id: string
  log_source_id?: string | null
  connector_id?: string | null
  host?: string | null
  source_ip?: string | null
  service?: string | null
  program?: string | null
}
type Row = Sender & { id: string; timestamp: Date | string; message: string }
type Kind = 'opening' | 'return' | 'conflict'
type Example = Pick<Row, 'id' | 'timestamp' | 'message'> & { kind: Kind }
type Part = { prefix: string; suffix?: string }
type Template = { text: string; parts: Part[]; slots: number; head: string; tail: string }

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const fields = ['name', 'source_id', 'program', 'axis', 'opening', 'closing']
const controls = /[\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u
const printable = (v: unknown, limit: number): v is string =>
  typeof v === 'string' && v.length <= limit * 2 && !!v.trim() && !controls.test(v) && [...v].length <= limit

// Fixed alphabet only. A NUL stands for a slot during compilation and cannot occur
// in inputs. Split on the same boundaries in both patterns and messages, once.
const words = /([a-zA-Z0-9._:/@+\x00-]+)/
function compile(text: string): Template | undefined {
  if (!printable(text, 512)) return
  const literal = text.replaceAll('{key}', '\0')
  const segments = literal.split('\0')
  const slots = segments.length - 1
  if (slots > 3 || !/[\p{L}\p{N}]/u.test(literal) || /\{(?:\0|[\w-]+)\}/.test(literal)) return
  const parts: Part[] = []
  for (const part of literal.split(words)) {
    const [prefix, suffix, extra] = part.split('\0')
    if (extra !== undefined) return // no ambiguous splits such as {key}-{key}
    parts.push({ prefix, suffix })
  }
  return { text, parts, slots, head: segments[0], tail: segments[slots] }
}

function capture({ prefix, suffix }: Part, word: string): string | undefined {
  if (suffix === undefined) return word === prefix ? '' : undefined
  if (!word.startsWith(prefix) || !word.endsWith(suffix)) return
  const value = word.slice(prefix.length, word.length - suffix.length)
  if (value.length <= 128 && /[a-zA-Z0-9]/.test(value) && identified(value)) return value
}

// Reject potentially overlapping rules even if a particular preview contains no collision.
function overlaps(a: Template, b: Template): boolean {
  return a.parts.length === b.parts.length && a.parts.every((p, i) => {
    const q = b.parts[i]
    if (p.suffix === undefined) return capture(q, p.prefix) !== undefined
    if (q.suffix === undefined) return capture(p, q.prefix) !== undefined
    return (p.prefix.startsWith(q.prefix) || q.prefix.startsWith(p.prefix)) &&
      (p.suffix.endsWith(q.suffix) || q.suffix.endsWith(p.suffix))
  })
}

export function overlapping(a: Draft, b: Draft): boolean {
  return a.source_id === b.source_id && a.program === b.program &&
    [a.opening, a.closing].some(x => [b.opening, b.closing].some(y => overlaps(compile(x)!, compile(y)!)))
}

export function parseDraft(input: unknown): Draft | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  if (Object.keys(input).length !== fields.length || !fields.every(k => Object.hasOwn(input, k))) return
  const { name, source_id, program, axis, opening, closing } = input as Draft
  if (!printable(name, 80) || !printable(program, 128) || program !== program.trim() || program === '*' ||
      typeof source_id !== 'string' || !uuid.test(source_id) || !Number.isInteger(axis) || axis < 1 || axis > 6) return
  const a = compile(opening)
  const b = compile(closing)
  if (!a || !b || a.slots !== b.slots || overlaps(a, b)) return
  return { name: name.trim(), source_id: source_id.toLowerCase(), program, axis, opening, closing }
}

function digest(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function extract(template: Template, parts: string[]): string | undefined {
  if (template.parts.length !== parts.length) return
  const keys: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const value = capture(template.parts[i], parts[i])
    if (value === undefined) return
    if (value) keys.push(value)
  }
  return digest(keys)
}

const cache = new WeakMap<Draft, { a: Template; b: Template }>()
function candidate(t: Template, message: string) {
  return t.slots === 0 ? t.text === message : message.startsWith(t.head) && message.endsWith(t.tail)
}

export function matchCustom(d: Draft, message: string): { kind: Kind; key: string } | undefined {
  if (typeof message !== 'string' || message.length > 2048) return
  let pair = cache.get(d)
  if (!pair || pair.a.text !== d.opening || pair.b.text !== d.closing) {
    const a = compile(d.opening)
    const b = compile(d.closing)
    if (!a || !b || a.slots !== b.slots) return
    pair = { a, b }
    cache.set(d, pair)
  }
  // Avoid tokenizing unrelated lines on the ingestion path.
  const a = candidate(pair.a, message)
  const b = candidate(pair.b, message)
  if ((!a && !b) || controls.test(message)) return
  const parts = message.split(words)
  const opening = a && extract(pair.a, parts)
  const closing = b && extract(pair.b, parts)
  if (opening) return { kind: closing ? 'conflict' : 'opening', key: opening }
  if (closing) return { kind: 'return', key: closing }
}

function identified(value?: string | null): boolean {
  return !!value?.trim() && !/^(?:-|unknown|localhost|0\.0\.0\.0|::|null|none|undefined|redacted|hidden|masked|n\/a)$/i.test(value.trim())
}

export function customIdentity(id: string, row: Sender, key: string): string | undefined {
  if (!id || !key || !row.system_id || !row.log_source_id ||
      ![row.host, row.source_ip, row.service].some(identified)) return
  return digest(['custom', id, row.system_id, row.log_source_id, row.connector_id,
    row.host, row.source_ip, row.service, row.program || '-', key])
}

export function previewCustom(d: Draft, rows: readonly Row[]) {
  const result = {
    examined: 0, openings: 0, returns: 0, matched: 0, unresolved: 0,
    unmatched_returns: 0, conflicts: 0, examples: [] as Example[],
  }
  const hits: { identity: string; time: number; example: Example }[] = []
  for (const row of rows) {
    if (row.log_source_id !== d.source_id || (row.program || '-') !== d.program) continue
    result.examined++
    const hit = matchCustom(d, row.message)
    if (!hit) continue
    const identity = customIdentity('preview', row, hit.key)
    const { id, timestamp, message } = row
    const time = new Date(timestamp).getTime()
    const example: Example = { id, timestamp, message, kind: hit.kind }
    if (!identity || !Number.isFinite(time) || hit.kind === 'conflict') {
      result.conflicts++
      example.kind = 'conflict'
    } else {
      if (hit.kind === 'opening') result.openings++
      else result.returns++
      hits.push({ identity, time, example })
    }
    if (result.examples.length < 10) result.examples.push(example)
  }

  // Failures first at a tie, even if received later. Repeated failures update the
  // evidence time without creating extra incidents. Silence never clears an issue.
  hits.sort((a, b) => a.time - b.time ||
    Number(a.example.kind === 'return') - Number(b.example.kind === 'return'))
  const active = new Map<string, number>()
  for (const { identity, time, example } of hits) {
    const last = active.get(identity)
    if (example.kind === 'opening') active.set(identity, time)
    else if (last !== undefined && time > last) {
      active.delete(identity)
      result.matched++
    } else {
      result.unmatched_returns++
      if (last === time) {
        result.conflicts++
        example.kind = 'conflict'
      }
    }
  }
  result.unresolved = active.size
  return result
}
