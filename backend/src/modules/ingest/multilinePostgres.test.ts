import assert from 'node:assert/strict';
import test from 'node:test';
import { reassembleMultilineEntries, type MultilineSourceHint } from './multiline.js';
import { computeNormalizedHash, normalizeEntry } from './normalize.js';

const source = { timestamp:'2026-12-20T12:02:15Z', program:'postgres', host:'db',
  collector:'fluent-bit', pid:'73', pri:12 };
const row = (message:string) => ({...source,message});
const prefix = '2026-12-20 14:02:15.123456 EET [73] app@db ';
const a = row(prefix+'ERROR: A'), ad = row(prefix+'DETAIL: a');
const b = row(prefix.replace('456','457')+'ERROR: B'), bd = row(prefix.replace('456','457')+'DETAIL: b');
type Row = ReturnType<typeof row>;
const collect = (entries:Row[], hints:MultilineSourceHint[]=[]) =>
  reassembleMultilineEntries(entries,hints,false) as Row[];
const keys = (rows:Row[]) => new Set(collect(rows).map(e => computeNormalizedHash(normalizeEntry(e)!)));
function perms<T>(items:T[]):T[][] {
  if (!items.length) return [[]];
  return items.flatMap((v,i) => perms(items.filter((_,j) => j!==i)).map(p=>[v,...p]));
}
test('PG full prefix binds each detail to its event in all 24 permutations',()=>{
  // Use a common severity even when ERROR is recognized by the normalizer.
  const same = (v:Row)=>({...v,pri:11});
  const h1=same(a),h2=same(b),d1=same(ad),d2=same(bd);
  const expected=[a.message+'\n'+ad.message,b.message+'\n'+bd.message];
  for(const arr of perms([h1,d1,h2,d2])) {
    assert.deepEqual(collect(arr).map(e=>e.message).sort(),expected);
  }
  const displaced = [h1,{...d1,timestamp:'2026-12-21T12:02:15Z'}];
  assert.deepEqual(collect(displaced),displaced);
  for (const detail of [ad.message.replace('app@db','app@other'),ad.message.replace('EET','UTC'),bd.message]) {
    const pair=[h1,same(row(detail))];
    assert.deepEqual(collect(pair),pair);
  }
});
test('multiple PG heads never steal a detail, balanced identical copies retain their key',()=>{
  const h={...a,pri:11}, d={...ad,pri:11}, other={...row(prefix+'ERROR: other'),pri:11};
  for(const arr of perms([h,d,other]))assert.deepEqual(collect(arr),arr);
  for(const arr of perms([h,d,h,d])){
    assert.equal(collect(arr).length,2);
    assert.deepEqual(keys(arr),keys([h,d]));
  }
  for (const arr of [[h,h,d],[h,d,d]])assert.deepEqual(collect(arr),arr);
});
test('numbered deliveries preserve exact scope, chronology, gaps and order-independent identity',()=>{
  const x=row('[11-1] First'),y=row('[11-2] detail'),z=row('[11-3] last');
  assert.equal(collect([z,x,y]).length,1);
  for (const arr of [
    [x,{...y,timestamp:'2026-12-20T12:03:15Z'}],[x,{...y,timestamp:'2026-12-20T12:02:15.000001Z'}],
    [x,{...y,pid:'74'}], [x,z], [x,y,y], [y,z], [x,row('[11-9007199254740993] tail')],
    [row('[9007199254740992-1] One'),row('[9007199254740993-2] Two')],
    [x,row('[11-1] Other'),y], [x,row('[11-2] other'),y],
  ])assert.deepEqual(collect(arr),arr);
  assert.equal(collect([x,b])[0].message,x.message);
  assert.equal(keys([x,y,row('[12-1] First'),row('[12-2] detail')]).size,2);
  for(const arr of perms([x,y,x,y])){
    assert.equal(collect(arr).length,2);
    assert.deepEqual(keys(arr),keys([x,y]));
  }
});
test('two 19-line numbered PostgreSQL statement copies never form a 38-line event',()=>{
  const stmt=prefix+'STATEMENT:';
  const seq=(v:string)=>[row('[14-2] '+stmt+v),...Array.from({length:18},(_,i)=>row('[14-'+(i+3)+'] #011col'+i+v))];
  const left=seq(''),right=seq('  ');
  const messages=collect([...left,...right]);
  assert.deepEqual(messages,[...collect(left),...collect(right)]);
  assert.equal(messages.length,2);
  assert.equal(keys([...left,...right]).size,2);
  for(const m of messages){
    assert.equal(m.message.split('\n').length,19);
    assert.equal(m.message.split('STATEMENT:').length,2);
  }
  assert.deepEqual(collect([...left].reverse()),collect(left));
  const unrelated=[...left,...seq(' changed')];
  assert.deepEqual(collect(unrelated),unrelated);
  const mixed=left.flatMap((e,i)=>[e,right[i]]);
  assert.deepEqual(collect(mixed),mixed);
  const repeated=left.flatMap(e=>[e,e]);
  assert.deepEqual(keys(repeated),keys(left));
  const noUser=row('[555-1] '+prefix.replace('app@db ','')+'LOG: ok');
  assert.equal(collect([noUser])[0].message,noUser.message.slice(8));
  assert.equal(collect([noUser,b])[0].message,noUser.message.slice(8));
  const bad=[row('[15-2] '+stmt.replace('[73]','[88]')),row('[15-3] detail')];
  assert.deepEqual(collect(bad),bad);
});
test('unassigned fragments never move ahead of a later head in HTTP ingestion',()=>{
  const first=row('  at old.js:4'),head=row('2026-12-20 unrelated'),last=row('  at new.js:9');
  const hints:MultilineSourceHint[]=[{source_id:'app',selector:{host:'^db$'},parse_profile:'mysql',
    multiline_mode:'timestamp_head',multiline_start_re:/^\d{4}-/}];
  for(const h of [[],hints]){
    assert.deepEqual(collect([first,head,last],h),[first,{...head,message:head.message+'\n'+last.message}]);
  }
});
