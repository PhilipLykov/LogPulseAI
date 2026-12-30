import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { IngestLedger } from './ingestFlow.js';
import { ingestHttp } from './httpBudget.js';

test('independent feed budget counts early failures and requires fresh authorization', async t => {
  const app = Fastify({ bodyLimit: 256 });
  t.after(() => app.close());
  await app.register(rateLimit, { max: 200, timeWindow: '1 minute' });
  const ledger = new IngestLedger();
  let now = Date.now();
  let auth = 0;
  let revoked = false;
  app.get('/healthz', async () => 'ok');
  app.post('/api/v1/ingest', {
    ...ingestHttp(ledger, () => now),
    async preHandler(req, reply) {
      auth++;
      if (revoked || req.headers['x-api-key'] !== 'fixture') {
        reply.code(401).send({});
        return;
      }
      req.apiKey = { id: 'test' } as NonNullable<typeof req.apiKey>;
    },
  }, async () => ({ ok: true }));
  const post = (key = 'fixture', payload = '{"collector":"fluent-bit"}') => app.inject({
    method: 'POST', url: '/api/v1/ingest', payload,
    headers: { 'x-api-key': key, 'content-type': 'application/json' },
  });
  const initial = await post();
  assert.equal(initial.headers['x-ratelimit-limit'], '200');
  for (let i=0; i<100; i++) assert.equal((await post()).statusCode, 200);
  const limited = await post();
  assert.equal(limited.statusCode, 429);
  assert.ok(Number(limited.headers['retry-after']) <= 2);
  assert.equal(auth, 101);
  const health = await app.inject('/healthz');
  assert.equal(health.statusCode, 200);
  assert.equal(health.headers['x-ratelimit-remaining'], '199');
  const other = await post('another');
  assert.equal(other.statusCode, 401);
  assert.equal(other.headers['x-ratelimit-remaining'], '198');
  assert.equal((await post('fake','{')).statusCode,400);
  assert.equal((await post('fake','x'.repeat(257))).statusCode,413);
  now += 61_000;
  assert.equal((await post()).headers['x-ratelimit-limit'], '200');
  revoked = true;
  now += 61_000;
  assert.equal((await post()).statusCode, 401);
  assert.equal((await post()).headers['x-ratelimit-limit'], '200');
  const totals = ledger.snapshot().totals;
  assert.equal(totals.http_2xx, 102);
  assert.equal(totals.http_429,1);
  assert.equal(totals.http_400,1);
  assert.equal(totals.http_413,1);
  assert.equal(totals.http_401,3);
  assert.ok(!JSON.stringify(ledger.snapshot()).includes('fixture'));
});

test('revocation immediately removes feed status, failed keys share the ordinary IP cap', async t => {
  const app = Fastify();
  t.after(() => app.close());
  await app.register(rateLimit, {max:200,timeWindow:60_000});
  app.get('/healthz', async ()=>'ok');
  let allowed=true;
  app.post('/api/v1/ingest', { ...ingestHttp(new IngestLedger()), async preHandler(req,reply) {
    if (!allowed) { reply.code(403).send({}); return; }
    req.apiKey={id:'test'} as NonNullable<typeof req.apiKey>;
  }},async ()=>'ok');
  const post=(key='fixture')=>app.inject({ method:'POST', url:'/api/v1/ingest',
    headers:{'x-api-key':key},payload:{collector:'fluent-bit'} });
  assert.equal((await post()).statusCode,200);
  allowed=false;
  const revoked=await post();
  assert.equal(revoked.statusCode,403);
  assert.equal(revoked.headers['x-ratelimit-limit'],'100');
  assert.equal((await post()).headers['x-ratelimit-limit'],'200');
  for (let i=0;i<198;i++) assert.equal((await post(String(i))).statusCode,403);
  assert.equal((await post('another')).statusCode,429);
  assert.equal((await app.inject('/healthz')).statusCode,200);
});
