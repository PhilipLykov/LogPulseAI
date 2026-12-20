import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeFingerprint, deduplicateFindings, jaccardSimilarity, TfIdfSimilarity,
  type FindingCandidate, type OpenFinding,
} from './findingDedup.js';

const issue = (text: string): FindingCandidate => ({ text, severity: 'high', criterion: 'operational_risk' });
const open = (text: string): OpenFinding => ({
  id: text, text, severity: 'medium', criterion_slug: 'operational_risk',
  occurrence_count: 1, consecutive_misses: 0, fingerprint: computeFingerprint(text),
});

for (const [label, a, b] of [
  ['Unicode', 'Диск недоступен', 'Ошибка платежей'],
  ['different IPs', 'Switch 192.0.2.1 port 1 entered errdisable', 'Switch 192.0.2.2 port 1 entered errdisable'],
  ['different ports', 'Switch 192.0.2.1 port 1 entered errdisable', 'Switch 192.0.2.1 port 7 entered errdisable'],
  ['interfaces', 'Frequent interface Gi1/3 failures on switch A', 'Frequent interface Gi1/4 failures on switch A'],
  ['negation', 'Backup service available', 'Backup service not available'],
  ['Russian negation', 'Резервное копирование данных выполнено', 'Резервное копирование данных не выполнено'],
  ['opposite state', 'Critical database host db-1 is down', 'Critical database host db-1 is up'],
  ['status', 'Gateway request failed status=499', 'Gateway request failed status=503'],
  ['HTTP status', 'Gateway returned HTTP 499 for GET /health', 'Gateway returned HTTP 503 for GET /health'],
  ['status code', 'Gateway status code: 401 on requests', 'Gateway status code: 403 on requests'],
  ['method', 'Gateway returned HTTP 503 for GET /health', 'Gateway returned HTTP 503 for POST /health'],
  ['method label', 'Gateway returned HTTP 503 method=GET', 'Gateway returned HTTP 503 method=POST'],
  ['path', 'Gateway returned HTTP 503 for GET /ping', 'Gateway returned HTTP 503 for GET /health'],
  ['path after label', 'Gateway returned HTTP 503 at /ping', 'Gateway returned HTTP 503 at /health'],
  ['path case', 'Gateway returned HTTP 503 for GET /API', 'Gateway returned HTTP 503 for GET /api'],
  ['errno', 'Archive writer reported errno 28 while writing', 'Archive writer reported errno 13 while writing'],
  ['exit', 'Archive writer stopped with exit code 1', 'Archive writer stopped with exit code 2'],
  ['direction', 'Forwarding from 192.0.2.1 to 192.0.2.2 failed', 'Forwarding from 192.0.2.2 to 192.0.2.1 failed'],
]) {
  test(label + ': keep separate within a batch and across windows', () => {
    assert.notEqual(computeFingerprint(a), computeFingerprint(b));
    assert.equal(jaccardSimilarity(a, b), 0);
    const corpus = [b, 'separate problem', 'unrelated issue'];
    assert.equal(new TfIdfSimilarity(corpus).similarityWithDoc(a, 0), 0);
    assert.equal(deduplicateFindings([issue(a), issue(b)], [], 0.5).toInsert.length, 2);
    const against = corpus.map(open);
    against[0].fingerprint = computeFingerprint(a); // stale or colliding stored fingerprint
    assert.equal(deduplicateFindings([issue(a)], against, 0.5).toUpdate.length, 0);
  });
}

test('request counts are not outcomes, even when they resemble HTTP status codes', () => {
  const text = (count:number) => 'Gateway returned '+count+' HTTP 503 responses for GET /health';
  assert.equal(deduplicateFindings([issue(text(44)), issue(text(46))], []).toInsert.length, 1);
  assert.equal(deduplicateFindings([issue(text(401))], [open(text(403))]).toUpdate.length, 1);
});

test('TF-IDF ranks only eligible senders when Jaccard alone is below threshold', () => {
  const text = 'Gateway returned 46 HTTP 503 responses';
  const same = text.replace('46','44');
  const cards = [open(text),open(same),open('Archive failure')];
  const cosine = new TfIdfSimilarity(cards.map(f=>f.text)).similarityWithDoc(text,1);
  const sim = jaccardSimilarity(text,same);
  assert.ok(cosine>sim);
  const result = deduplicateFindings([issue(text)],cards,(sim+cosine)/2,5,(_,f)=>f===cards[1]);
  assert.deepEqual(result.toUpdate.map(r=>r.id),[cards[1].id]);
});

test('an open Recurring card can continue without consuming actual recovery text', () => {
  const text = 'Gateway request failed status=503';
  const recurring = 'Recurring: '+text+' (previously resolved 2026-12-20 11:00:00)';
  assert.equal(deduplicateFindings([issue(text)], [open(recurring)]).toUpdate.length,1);
  assert.equal(jaccardSimilarity(text,'Recurring: '+text+' resolved'),0);
});

test('a scope veto survives equal wording in the batch, fingerprint, TF-IDF and Jaccard paths', () => {
  const text='jobs@night.service failed to start.';
  const a={...issue(text),event_refs:[1]}, b={...issue(text),event_refs:[2]};
  const cards=[{...open(text),id:'other'},open('unrelated issue'),open('storage full')];
  const separate=deduplicateFindings([a,b],cards,0.5,5,()=>false);
  assert.deepEqual(separate.toInsert,[a,b]);
  assert.deepEqual(separate.toUpdate,[]);
  cards.push({...open(text),id:'same'});
  const same=deduplicateFindings([a],cards,0.5,5,(_,f)=>'id' in f && f.id==='same');
  assert.deepEqual(same.toUpdate.map(u=>u.id),['same']);
  assert.deepEqual(same.toInsert,[]);
});

test('empty tokens and an absent criterion cannot swallow classified findings', () => {
  assert.equal(jaccardSimilarity('!!!', '???'), 0);
  assert.equal(deduplicateFindings([issue('!!!')], [open('!!!')], 0).toUpdate.length, 0);
  const row = issue('Critical backup failure');
  assert.equal(deduplicateFindings([row, { ...row, criterion: undefined }], []).toInsert.length, 2);
  assert.equal(deduplicateFindings([row], [{ ...open(row.text), criterion_slug: null }]).toUpdate.length, 0);
});

test('a repeated issue retains the strongest record and references from this window', () => {
  const a = { ...issue('Диск db-1 недоступен [1]'), event_refs: [1, 2], confidence: 0.8, mitre_techniques: ['T1001'] };
  const b: FindingCandidate = { ...issue('Диск db-1 недоступен [2]'), severity: 'critical',
    event_refs: [2, 3], mitre_techniques: ['T1002'] };
  const [kept] = deduplicateFindings([a, b], []).toInsert;
  assert.equal(kept.severity, 'critical');
  assert.equal(kept.confidence, 0.8);
  assert.deepEqual(kept.event_refs?.slice().sort(), [1, 2, 3]);
  assert.deepEqual(kept.mitre_techniques?.slice().sort(), ['T1001', 'T1002']);
  assert.deepEqual(a.event_refs, [1, 2]);
  const result = deduplicateFindings([b], [open(a.text)]);
  assert.equal(result.toInsert.length, 0);
  assert.equal(result.toUpdate[0].escalateSeverity, 'critical');
});
