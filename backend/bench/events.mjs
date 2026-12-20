// From backend after npm ci, run node bench/events.mjs > ../../event-results.json.
// Requires git object 4bde678. Offline only. There is no HTTP, live DB or LLM.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';
import ts from 'typescript';

const commit = '4bde678a692246bfd3f4547b0085cd9954307bcd';
const cwd = dirname(fileURLToPath(import.meta.url));
const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const sha = text => createHash('sha256').update(text).digest('hex');
const raw = read('./eventFragments.json').trim();
assert.equal(sha(raw), '734619275889fcf0b092568fabb8f8f7cbfd6458da8359a1741de78cd3e42019');
const groups = JSON.parse(raw);
const uuid = n => '00000000-0000-4000-a000-' + String(n).padStart(12, '0');
const system = uuid(1);
const stamp = '2026-12-19T00:00:00Z';
const fixtures = groups.flatMap(({ fragment, severity, pri, n }) =>
  Array.from({ length: n }, () => ({ message: fragment, severity, pri, timestamp: stamp })));
assert.equal(groups.length, 9);
assert.equal(fixtures.length, 6113);

const mocks = {
  'node:crypto': { createHash },
  uuid: { v4: randomUUID },
  '../../config/logger.js': { logger: { debug() {} } },
  '../../config/index.js': { localTimestamp: () => '' },
};
function load(source, extra = {}) {
  const modules = { ...mocks, ...extra };
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } });
  const exports = {};
  new Function('exports', 'require', outputText)(exports, key => {
    if (!Object.hasOwn(modules, key)) throw new Error('Unexpected dependency ' + key);
    return modules[key];
  });
  return exports;
}

function version(old) {
  const hashes = {};
  function source(name) {
    const path = 'src/modules/' + name + '.ts';
    const code = old ? execFileSync('git', ['show', commit + ':backend/' + path], { cwd, encoding: 'utf8' })
      : read('../' + path);
    hashes[name] = sha(code.replaceAll('\r\n', '\n'));
    return code;
  }
  const normalizer = load(source('ingest/normalize'));
  const profiles = load(source('ingest/parseProfiles'), { './normalize.js': normalizer });
  const dedup = load(source('pipeline/dedup'));
  return {
    hashes,
    normalize(input, profile) {
      const event = normalizer.normalizeEntry(input);
      if (profile) profiles.applyProfileExtraction(event, profiles.getParseProfile(profile));
      return event;
    },
    hash: normalizer.computeNormalizedHash,
    dedup: dedup.extractTemplatesAndDedup,
  };
}
const versions = { original: version(true), current: version(false) };

// The provided severity is a stored field, not an independent annotation.
// bad_header is a cohort flag only. The original headers are unavailable.
function literal(v) {
  let retained = 0, textOnlyMatches = 0, textOnlyUnknown = 0;
  const rows = groups.map(({ fragment, severity, pri, bad_header, n }) => {
    const input = { message: fragment, pri, timestamp: stamp };
    const full = v.normalize({ ...input, severity }).severity ?? null;
    const bare = v.normalize({ ...input }).severity ?? null;
    if (full === severity) retained += n;
    if (bare === severity) textOnlyMatches += n;
    if (bare == null) textOnlyUnknown += n;
    return { fragment, n, bad_header, stored: severity, replayed: full, textOnly: bare };
  });
  return { retained, textOnlyMatches, textOnlyUnknown, rows };
}

const cases = [
  ['Pino level 50', 'error', { level: 50 }],
  ['Pino in JSON with PRI info', 'error', { pri: 14, message: '{"level":50,"msg":"closed"}' }],
  ['Cisco code 2 with PRI info', 'critical', { pri: 14, message: '%LINK-2-DOWN: Port down' }, 'cisco_ios'],
  ['ProCurve E', 'error', { message: 'E 12/19/26 12:19:20 chassis: Fan stopped' }, 'procurve'],
  ['Asterisk ERROR', 'error', { message: '[2026-01-01] ERROR[101]: module.c:123 bad channel' }, 'asterisk'],
  ['OTel 18 with noncanonical text', 'error', { severity_text: 'ERROR2', severity_number: 18 }],
  ['Negated OOM', 'info', { severity: 'info', message: 'No out of memory events' }],
  ['Invalid OTel 99', null, { severity_number: 99 }],
  ['Invalid PRI 192', null, { pri: 192 }],
  ['Negative kernel panic report', 'info', { severity: 'info', message: 'No kernel panic observed' }],
  ['Recovered OOM statement', 'info', { severity: 'info', message: 'Out of memory condition cleared' }],
  ['OTel control', 'warning', { severity_number: 15 }],
  ['Syslog control', 'emergency', { pri: 8 }],
  ['Pino info control', 'info', { level: 30 }],
  ['Actual OOM', 'critical', { severity: 'info', message: 'kernel: Out of memory: killed process 1' }],
];
const ranks = ['debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency'];
function synthetic(v) {
  const rows = cases.map(([name, expected, fields, profile]) => {
    const actual = v.normalize({ timestamp: stamp, message: 'connection closed', ...fields }, profile).severity ?? null;
    const outcome = actual === expected ? 'correct'
      : ranks.indexOf(actual) > ranks.indexOf(expected) ? 'over' : 'under';
    return { name, expected, actual, outcome };
  });
  const count = outcome => rows.filter(row => row.outcome === outcome).length;
  return { correct: count('correct'), over: count('over'), under: count('under'), rows };
}

const pg = new PGlite();
const db = knex({ client: 'pg', connection: {}, pool: { min: 0, max: 1 } });
let sql = 0;
db.client.acquireRawConnection = async () => ({
  query({ text, values }, cb) {
    sql++;
    const command = text.trim().split(/[\s;]/)[0].toUpperCase();
    pg.query(text, values).then(result => cb(null, { ...result, command, rowCount: result.affectedRows }), cb);
  },
});
db.client.destroyRawConnection = async () => {};
async function prepare() {
  await pg.exec('CREATE TABLE monitored_systems(id uuid PRIMARY KEY); CREATE TABLE windows(id uuid PRIMARY KEY); ' +
    'CREATE TABLE events(id uuid PRIMARY KEY, system_id uuid NOT NULL);');
  await db.transaction(load(read('../src/db/migrations/002_phase2_dedup_llm.ts')).up);
  await db('monitored_systems').insert({ id: system });
}
function normalizedRows(v, input) {
  return input.map((item, i) => ({ id: uuid(i + 1), system_id: system, ...v.normalize({ ...item }) }));
}
async function reset(rows) {
  await pg.exec('TRUNCATE events, message_templates;');
  await db.batchInsert('events', rows.map(({ id, system_id }) => ({ id, system_id })), 1000);
}
const round = n => Number(n.toFixed(3));
async function dedupRun(v, rows) {
  await reset(rows);
  sql = 0;
  const start = performance.now();
  const reps = await v.dedup(db, rows);
  const elapsedMs = round(performance.now() - start);
  const statements = sql;
  const linked = await db('events').whereNotNull('template_id').count('* as n').first();
  assert.equal(Number(linked.n), rows.length);
  assert.equal(reps.reduce((n, rep) => n + rep.occurrenceCount, 0), rows.length);
  const actual = new Map(rows.map(row => [row.id, row.message]));
  let mixed = 0, differingFromFirst = 0;
  for (const rep of reps) {
    const others = rep.eventIds.filter(id => actual.get(id) !== rep.representativeMessage);
    if (others.length) mixed++;
    differingFromFirst += others.length;
  }
  return { templates: reps.length, mixed, differingFromFirst, statements, elapsedMs };
}

async function gateway(v) {
  const source = fixtures.filter(row => /^Gateway request failed status=(499|503)$/.test(row.message));
  assert.equal(source.length, 3339);
  const pair = source.map(row => ({ ...row, program: 'gateway', host: 'one-host' }));
  const sameLevel = pair.map(row => ({ ...row, severity: 'error' }));
  const result = {};
  for (const [name, entries] of Object.entries({
    first503: pair, first499: [...pair].reverse(), equalSeverity: sameLevel,
  })) {
    const rows = normalizedRows(v, entries);
    const { templates, mixed, differingFromFirst } = await dedupRun(v, rows);
    result[name] = { templates, mixed, differingFromFirst };
  }
  return result;
}

async function syntheticDedup(v) {
  const examples = [
    ['HTTP status', { message: 'GET /health HTTP 200' }, { message: 'GET /health HTTP 503' }],
    ['Disk usage', { message: 'disk usage 10%' }, { message: 'disk usage 99%' }],
    ['Quoted outcome', { message: 'result="success"' }, { message: 'result="failure"' }],
    ['Structured status', { statusCode: 200 }, { statusCode: 503 }],
    ['Severity', { severity: 'info' }, { severity: 'error' }],
    ['Program', { program: 'api' }, { program: 'worker' }],
    ['Changing request ID', { message: 'request_id=10 done' }, { message: 'request_id=11 done' }, 1],
  ];
  const checks = [];
  for (const [name, a, b, expected = 2] of examples) {
    const rows = normalizedRows(v, [a, b].map(row => ({ message: 'done', timestamp: stamp, ...row })));
    const actual = (await dedupRun(v, rows)).templates;
    checks.push({ name, expected, actual });
  }
  const base = v.normalize({ message: 'done', timestamp: stamp, severity: 'info' });
  const hash = (fields, source = 'audit') => v.hash({ ...base, ...fields }, { system_id: system, log_source_id: source });
  const delivery = {
    repeatSame: hash({}) === hash({}),
    separatesLevel: hash({}) !== hash({ severity: 'critical' }),
    separatesSource: hash({}) !== hash({}, 'other'),
    separatesTrace: hash({}) !== hash({ trace_id: 'abc' }),
    separatesExternalId: hash({}) !== hash({ external_id: 'abc' }),
  };
  return { passed: checks.filter(row => row.actual === row.expected).length, checks, delivery };
}

function timeNormalize(v) {
  let n = 0;
  const start = performance.now();
  for (const event of fixtures) if (v.normalize(event).severity) n++;
  const elapsed = performance.now() - start;
  assert.equal(n, fixtures.length);
  return round(elapsed);
}
function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const median = (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
  return { samplesMs: samples, medianMs: round(median), rowsPerSecond: Math.round(fixtures.length * 1000 / median) };
}

try {
  await prepare();
  const results = {};
  const inputs = {};
  const timings = {};
  for (const [name, version] of Object.entries(versions)) {
    results[name] = {
      hashes: version.hashes, literal: literal(version), synthetic: synthetic(version),
      gateway: await gateway(version), syntheticDedup: await syntheticDedup(version),
    };
    inputs[name] = normalizedRows(version, fixtures);
    timings[name] = { normalize: [], dedup: [] };
  }
  const order = ['original', 'current', 'current', 'original'];
  for (const name of order) {
    timeNormalize(versions[name]);
    await dedupRun(versions[name], inputs[name]);
  }
  for (let i = 0; i < 5; i++) {
    for (const name of order) timings[name].normalize.push(timeNormalize(versions[name]));
  }
  for (let i = 0; i < 2; i++) {
    for (const name of order) {
      const { elapsedMs, ...result } = await dedupRun(versions[name], inputs[name]);
      timings[name].dedup.push(elapsedMs);
      if (results[name].corpusDedup) assert.deepEqual(results[name].corpusDedup, result);
      results[name].corpusDedup = result;
    }
  }
  for (const name of Object.keys(versions)) {
    results[name].timing = { normalize: stats(timings[name].normalize), dedupWithSql: stats(timings[name].dedup) };
  }
  assert.equal(results.original.gateway.first503.differingFromFirst, 84);
  assert.equal(results.original.gateway.first499.differingFromFirst, 3255);
  assert.equal(results.current.gateway.equalSeverity.templates, 2);
  assert.equal(results.current.syntheticDedup.passed, 7);
  console.log(JSON.stringify({
    node: process.version, typescript: ts.version, originalCommit: commit,
    dataset: { sha256: sha(raw), groups: groups.length, total: fixtures.length,
      badHeaderFlag: groups.reduce((n, row) => n + (row.bad_header ? row.n : 0), 0) },
    interpretation: {
      literal: 'Replay anonymized fragments with stored severity and PRI. Also remove stored severity in a separate diagnostic. Neither is a ground-truth evaluation. No reconstruction of absent headers. No device profile inferred.',
      synthetic: 'Hand-selected expectations, not a population estimate. Over includes assigning a level to invalid inputs. Under includes missing and noncanonical output.',
      dedup: 'Repetitions expanded from counts in fixture order. A common synthetic system, distinct event IDs, and fixed timestamp. All gateway cases share a program and host. EqualSeverity changes 499 to error. DifferingFromFirst counts records sharing another text’s representative, not observed LLM errors.',
      timing: 'Node normalizeEntry CPU path with supplied severity. Separately extractTemplatesAndDedup on pre-normalized rows in one batch, Knex + in-memory PGlite, indexed event IDs, no partitions. Reset outside timer. Includes link writes and transaction control. Two warmups per version, then ABBA five times for normalization, twice for SQL. No ingest HTTP, LLM or network.',
    }, ...results,
  }, null, 2));
} finally {
  await db.destroy();
  await pg.close();
}
