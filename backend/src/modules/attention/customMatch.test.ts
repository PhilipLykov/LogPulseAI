import test from 'node:test'
import assert from 'node:assert/strict'
import { customIdentity, matchCustom, parseDraft, previewCustom, type Draft } from './customMatch.js'

const rule: Draft = {
  name: 'Состояние интерфейса',
  source_id: '11111111-1111-4111-8111-111111111111',
  program: 'switch',
  axis: 4,
  opening: 'Interface {key}, changed state to down',
  closing: 'Interface {key}, changed state to up',
}
const up = 'Interface Gi1/0/3, changed state to up'
const down = 'Interface Gi1/0/3, changed state to down'
function event(id: string, message: string, seconds: number) {
  return {
    id, message, system_id: 's', log_source_id: rule.source_id, program: rule.program,
    host: 'core', timestamp: new Date(seconds * 1000).toISOString(),
  }
}

test('strict draft with a bounded program, UUID source, axis, name and single-line templates', () => {
  assert.deepEqual(parseDraft(rule), rule)
  assert.deepEqual(parseDraft({ ...rule, name: '  ' + rule.name + '  ' }), rule)
  for (const change of [
    { enabled: true }, { id: 'bogus' }, { program: '  ' }, { program: '*' }, { name: '' },
    { source_id: 'x' }, { axis: '1' }, { axis: 0 }, { axis: 7 }, { axis: 2.5 },
    { opening: true }, { opening: 'a\n{key}' }, { opening: 'a\0{key}' },
    { opening: '{key}' }, { opening: ' {key}: {key}' }, { opening: 'a'.repeat(508) + ' {key}' },
    { opening: rule.closing }, { opening: 'down' }, { closing: 'port {{key}} up' },
    { opening: 'port {key}-{key} down', closing: 'port {key}-{key} up' },
    { opening: 'A {key} {key} {key} {key}', closing: 'B {key} {key} {key} {key}' },
  ]) assert.equal(parseDraft({ ...rule, ...change }), undefined, JSON.stringify(change))
  for (const bad of [null, 3, 'rule', {}, [], Object.create(rule)]) assert.equal(parseDraft(bad), undefined)
})

test('overlapping patterns are rejected and a collision fails closed even without validation', () => {
  const overlap = { ...rule, opening: 'State {key} down', closing: 'State port {key}' }
  assert.equal(parseDraft(overlap), undefined)
  assert.equal(matchCustom(overlap, 'State port down')?.kind, 'conflict')
  assert.equal(parseDraft({ ...rule, opening: 'job: {key}-bad', closing: 'job: host-{key}' }), undefined)
})

test('literal punctuation, regular expression syntax, Unicode and static patterns are exact', () => {
  const d = parseDraft({ ...rule, opening: 'Служба (.*) [x]+ не отвечает', closing: 'Служба (.*) [x]+ отвечает' })!
  assert.equal(matchCustom(d, 'Служба worker x не отвечает'), undefined)
  assert.equal(matchCustom(d, d.opening + '\n'), undefined)
  assert.equal(matchCustom(d, ' ' + d.opening), undefined)
  assert.equal(matchCustom(d, d.closing)?.kind, 'return')
  assert.equal(matchCustom(d, d.opening)?.kind, 'opening')
  assert.equal(matchCustom(d, d.opening)?.key, matchCustom(d, d.closing)?.key)
  assert.ok(parseDraft({ ...d, opening: '🟡'.repeat(511) + 'a' }))
})

test('token captures preserve punctuation, identity, order, and case, without exposing captures', () => {
  const d = parseDraft({ ...rule,
    opening: '{"target":"{key}","user":"{key}","job":"{key}","state":"fail"}',
    closing: '{"target":"{key}","user":"{key}","job":"{key}","state":"ok"}',
  })!
  const msg = '{"target":"host:443","user":"Bob+b@example.org","job":"d-1_2","state":"fail"}'
  const key = matchCustom(d, msg)?.key
  assert.ok(key)
  assert.ok(!key.includes('Bob'))
  assert.equal(key, matchCustom(d, msg.replace('fail', 'ok'))?.key)
  assert.notEqual(key, matchCustom(d, msg.replace('Bob', 'bob'))?.key)
  assert.notEqual(key, matchCustom(d, msg.replace('d-1_2', 'host:443').replace('host:443', 'd-1_2'))?.key)
  assert.equal(matchCustom(rule, down)?.key, matchCustom(rule, up)?.key)
  for (const val of ['', 'x y', 'x,y', 'x'.repeat(129), 'n/a', 'unknown', '-', 'x'.repeat(50000)]) {
    assert.equal(matchCustom(rule, down.replace('Gi1/0/3', val)), undefined)
  }
})

test('identity separates systems, senders, rules, resources and services, including missing identity', () => {
  const row = event('1', down, 0)
  const id = customIdentity('id', row, 'k')
  assert.match(id!, /^[0-9a-f]{64}$/)
  for (const patch of [
    { system_id: 's2' }, { program: 'edge' }, { host: 'host2' }, { source_ip: '::1' },
    { service: 'metrics' }, { connector_id: 'c2' }, { log_source_id: 'other' },
  ]) assert.notEqual(customIdentity('id', { ...row, ...patch }, 'k'), id)
  assert.notEqual(customIdentity('other', row, 'k'), id)
  assert.notEqual(customIdentity('id', row, 'other'), id)
  assert.equal(customIdentity('id', { ...row, host: '-', source_ip: '0.0.0.0' }, 'k'), undefined)
  assert.equal(customIdentity('id', { ...row, log_source_id: null }, 'k'), undefined)
})

test('preview follows strict event time, resists cross-host and resource clears and counts transitions', () => {
  const rows = [
    event('1', up, 0), event('2', down, 1), event('3', down, 2), event('4', up, 2),
    event('5', up.replace('0/3', '0/4'), 3), { ...event('6', up, 4), host: 'edge' },
    { ...event('7', up, 5), log_source_id: 'other' }, { ...event('8', up, 6), program: 'SWITCH' },
    event('9', 'unrelated', 7),
  ].reverse()
  const result = previewCustom(rule, rows)
  assert.deepEqual({ ...result, examples: [] }, {
    examined: 7, openings: 2, returns: 4, matched: 0, unresolved: 1,
    conflicts: 1, unmatched_returns: 4, examples: [],
  })
  assert.equal(result.examples.find(e => e.id === '4')?.kind, 'conflict')
  const later = previewCustom(rule, [{ ...event('10', up, 8), timestamp: new Date(8000) }, ...rows, event('11', up, 9)])
  assert.equal(later.matched, 1)
  assert.equal(later.unresolved, 0)
  assert.equal(later.unmatched_returns, 5)
  assert.equal(rows[0].id, '9')
})

test('program-less source preview limits examples, discards bad evidence and keeps one active incident', () => {
  const d = { ...rule, program: '-' }
  const rows = Array.from({ length: 20 }, (_, i) => ({ ...event(String(i), down, i), program: null }))
  const result = previewCustom(d, [...rows,
    { ...event('a', up, 21), program: '-', host: '' },
    { ...event('b', up, 22), program: '', timestamp: 'bad' },
  ])
  assert.equal(result.examples.length, 10)
  assert.deepEqual(Object.keys(result.examples[0]).sort(), ['id', 'kind', 'message', 'timestamp'])
  assert.equal(result.openings, 20)
  assert.equal(result.conflicts, 2)
  assert.equal(result.matched, 0)
  assert.equal(result.unresolved, 1)
})
