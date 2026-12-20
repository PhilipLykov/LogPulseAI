// Run from backend with node bench/rag-retrieval.mjs path/to/numeric-corpus.json.
// docs: [system number, token numbers[]][]; queries: {set: 0|1,word,targets: doc indices[]}[]
// Only pseudonymous integers
// enter this process. No app configuration, DB connection, model or network.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {performance} from 'node:perf_hooks';

const require = createRequire(new URL('../package.json',import.meta.url));
const {PGlite} = require('@electric-sql/pglite');
const {vector} = require('@electric-sql/pglite/vector');
const pglite = require('./node_modules/@electric-sql/pglite/package.json').version;
assert.ok(process.argv[2], 'Pass the path to a numeric corpus.');
const input = readFileSync(process.argv[2]);
const {docs,queries} = JSON.parse(input);
const n=docs.length, k=10, dimensions=384, rounds=5, warmups=6;
const seed='logpulse-h20-v1';
const int=Number.isSafeInteger;
const round=x=>Number(x.toFixed(4));
const percentile=(a,q)=>round([...a].sort((x,y)=>x-y)[Math.ceil(q*a.length)-1]);
assert.ok(n>0 && queries.length>0);
const systems=new Map(), postings=new Map();
const owners=docs.map(([system,tokens],id)=>{
  assert.ok(int(system) && tokens.length>0 && tokens.every(int));
  if(!systems.has(system)) systems.set(system,systems.size);
  for(const word of new Set(tokens)){
    if(!postings.has(word)) postings.set(word,[]);
    postings.get(word).push(id);
  }
  return systems.get(system);
});
const vocabulary=[...postings.keys()].sort((a,b)=>a-b);
const positions=new Map(vocabulary.map((w,i)=>[w,i+1]));
const df=word=>postings.get(word).length;
const idf=word=>1+Math.log((n+1)/(1+df(word)));
const sets=[...new Set(queries.map(q=>q.set))].sort();
assert.ok(sets.every(s=>s===0 || s===1));
for (const {word,targets} of queries){
  assert.ok(int(word) && targets.length>0 && targets.every(i=>int(i) && i>=0 && i<n));
  // Verify labels independently before either lexical or vector search.
  assert.deepEqual([...targets].sort((a,b)=>a-b),postings.get(word),'Targets must match literal occurrences');
}

// One deterministic Rademacher projection shared by all documents and
// queries. The random signs depend on the token number only, never on labels.
// No approximation in pgvector's nearest-neighbour search.
const projection=new Map(vocabulary.map(w=>[w,
  createHash('shake256',{outputLength:dimensions/8}).update(seed+'/'+w).digest()]));
function encode(tokens){
  const tf=new Map();
  for(const word of tokens) tf.set(word,(tf.get(word)??0)+1);
  const dense=new Float64Array(dimensions), sparse=[],lexical=[];
  for (const [w,count] of [...tf].sort(([a],[b])=>a-b)){
    const weight=(1+Math.log(count))*idf(w);
    const index=positions.get(w),bits=projection.get(w);
    lexical.push(index);
    sparse.push(index+':'+Math.fround(weight));
    for(let i=0;i<dimensions;i++){
      dense[i]+=(bits[i>>3] & (1<<(i&7))) ? weight : -weight;
    }
  }
  assert.ok(dense.some(x=>x!==0));
  return {lexical,dense:JSON.stringify(Array.from(dense,x=>Math.fround(x/Math.sqrt(dimensions)))),
    sparse:'{'+sparse.join(',')+'}/'+vocabulary.length};
}
const docsEncoded=docs.map(([,tokens],id)=>({id,owner:owners[id],...encode(tokens)}));
const probes=queries.map(({set,word,targets})=>{
  const owner=owners[targets[0]];
  return {set,targets,owner,local:targets.filter(i=>owners[i]===owner),...encode([word])};
});
const db=new PGlite({extensions:{vector}});
const rows=async (sql,args=[])=>(await db.query(sql,args)).rows;
const one=async (...args)=>(await rows(...args))[0];
const storage={},results=[];
try{
  await db.exec('CREATE EXTENSION vector; SET jit=off');
  const env=await one(`SELECT current_setting('server_version') AS postgres, extversion AS pgvector,
    to_regtype('sparsevec') IS NOT NULL AS sparse FROM pg_extension WHERE extname='vector'`);
  const methods=[
    {table:'literal',type:'int[]',field:'lexical'},
    {table:'literal_gin',type:'int[]',field:'lexical',gin:true},
    {table:'projected',type:'vector('+dimensions+')',field:'dense'},
    ...(env.sparse?[{table:'full_sparse',type:'sparsevec('+vocabulary.length+')',field:'sparse'}]:[]),
  ];
  for (const {table,type,field,gin} of methods) {
    await db.exec('CREATE TABLE '+table+'(id int NOT NULL, owner int NOT NULL, value '+type+' NOT NULL)');
    for(let i=0;i<n;i+=100){
      const batch=docsEncoded.slice(i,i+100).map(doc=>({
        id:doc.id,owner:doc.owner,value:field==='lexical'?'{'+doc.lexical.join(',')+'}':doc[field],
      }));
      await db.query(`INSERT INTO ${table} SELECT id,owner,value::${type}
        FROM jsonb_to_recordset($1) AS src(id int,owner int,value text)`,[JSON.stringify(batch)]);
    }
    if (gin) await db.exec('CREATE INDEX ON '+table+' USING gin(value)');
    await db.exec('ANALYZE '+table);
    assert.equal((await one('SELECT count(*) AS n FROM '+table)).n,n);
    const size=await one(`SELECT pg_table_size($1::regclass) AS table_bytes,
      pg_indexes_size($1::regclass) AS index_bytes, pg_total_relation_size($1::regclass) AS total_bytes`,[table]);
    assert.equal(size.total_bytes,size.table_bytes+size.index_bytes);
    if (!gin) assert.equal(size.index_bytes,0);
    storage[table]={...size,bytes_per_doc:round(size.total_bytes/n)};
  }

  const runs=[];
  for (const {table,type,field} of methods) for(const scoped of [false,true]){
    const lexical=field==='lexical';
    const where=scoped?'owner=$2::int AND ':'';
    const sql=lexical
      ? `SELECT id FROM ${table} WHERE ${where}value @> ARRAY[$1::int] ORDER BY id LIMIT ${k}`
      : `SELECT id FROM ${table} WHERE ${where}true ORDER BY value <=> $1::${type},id LIMIT ${k}`;
    const args=probes.map(p=>[lexical?p.lexical[0]:p[field],...(scoped?[p.owner]:[])]);
    const plan=JSON.stringify((await one('EXPLAIN (FORMAT JSON) '+sql,args[0]))['QUERY PLAN']);
    if (!lexical) assert.match(plan,/Seq Scan/);
    const run={table,scoped,sql,args,lexical,plan:plan.includes('Bitmap Index Scan')?'bitmap':'scan',
      ranks:[],ms:[]};
    for(let i=0;i<warmups;i++) await rows(sql,args[i%args.length]);
    runs.push(run);
  }
  // Interleave paths and scopes. Compute hit counts once per query, not once
  // per timing sample. An ORDER BY id tiebreak makes repeat checks reproducible.
  for(let r=0;r<rounds;r++)for(let i=0;i<probes.length;i++){
    const p=probes[i];
    for(let j=0;j<runs.length;j++){
      const run=runs[(i+j+r)%runs.length];
      const t=performance.now();
      const answer=await rows(run.sql,run.args[i]);
      const elapsed=performance.now()-t;
      const ids=answer.map(row=>row.id);
      const targets=run.scoped?p.local:p.targets;
      assert.ok(ids.every(id=>int(id) && id>=0 && id<n && (!run.scoped || owners[id]===p.owner)));
      assert.equal(new Set(ids).size,ids.length);
      if(run.lexical) assert.deepEqual(ids,[...targets].sort((a,b)=>a-b).slice(0,k));
      else {
        const eligible=run.scoped?owners.filter(owner=>owner===p.owner).length:n;
        assert.equal(ids.length,Math.min(k,eligible));
      }
      if(r===0) run.ranks[i]=ids;
      else assert.deepEqual(ids,run.ranks[i]);
      run.ms.push({set:p.set,elapsed});
    }
  }
  for(const run of runs)for(const set of [...sets,'all']){
    let count=0,hits=0,first=0,eligible=0,found=0,returned=0;
    for(const [i,p] of probes.entries()){
      if(set!=='all'&&p.set!==set) continue;
      const targets=run.scoped?p.local:p.targets;
      const ids=run.ranks[i];
      count++;
      returned+=ids.length;
      if(targets.includes(ids[0])) first++;
      if(ids.some(id=>targets.includes(id))) hits++;
      eligible+=targets.length;
      found+=ids.filter(id=>targets.includes(id)).length;
    }
    const times=run.ms.filter(x=>set==='all'||x.set===set).map(x=>x.elapsed);
    assert.equal(times.length,count*rounds);
    if(run.table==='full_sparse') assert.equal(hits,count);
    results.push({method:run.table,scope:run.scoped?'first_target_system':'global',set,queries:count,
      hits_at_10:hits,hit_rate:round(hits/count),hits_at_1:first,targets_found:found,targets:eligible,
      returned,rows_without_token:returned-found,
      latency_samples:times.length,p50_ms:percentile(times,.5),p95_ms:percentile(times,.95),first_plan:run.plan});
  }
  console.log(JSON.stringify({
    environment:{...env,pglite,node:process.version},
    corpus:{sha256:createHash('sha256').update(input).digest('hex'),docs:n,systems:systems.size,
      terms:vocabulary.length,tokens:docs.reduce((s,d)=>s+d[1].length,0),queries:probes.length,
      singleton:probes.filter(p=>p.targets.length===1).length,across_systems:probes.filter(p=>p.local.length!==p.targets.length).length,
      systems_under_k:probes.filter(p=>owners.filter(v=>v===p.owner).length<k).length},
    specification:{k,dimensions,seed,rounds,warmups,tfidf:'(1+ln(tf))*(1+ln((N+1)/(df+1))), global IDF',
      projection:'Fixed random signs scaled by 1/sqrt(384), no fitted model',
      search:'Exact token membership vs exhaustive cosine distance, ties by doc ID. No HNSW or IVFFlat.',
      latency:'Warm single-client PGlite query and JS/WASM result transfer. Excludes query encoding and indexing.',
      storage:'One relation per alternative with two int4 IDs. Excludes raw text, vocabulary, RAM, WAL and backups.',
      limits:'Word-present labels only. No semantic relevance labels. Filter uses known first target owner. Repeated timing samples are not independent queries.'},
    storage,results,
  },null,2));
}finally{
  await db.close();
}
