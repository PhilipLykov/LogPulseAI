// Run only in a dedicated process. This repair is for upgraded installations
// whose old table owned the index name during migration 018. Fresh databases
// already have the complete index. No schema-wide rebuild on application boot.
export async function repairWindowIndex(db) {
  const client = await db.client.acquireConnection();
  const sql = async (q, params = []) => (await client.query(q, params)).rows;
  const report = { created: [], attached: [], size: 0 };
  // DDL on the partition parent needs a very short metadata lock. Never
  // queue up a long exclusive lock behind an in-flight batch publication.
  async function metadata(q) {
    for (let attempt=0;;attempt++) {
      try { return await sql(q); }
      catch (e) {
        if (e.code !== '55P03' || attempt>=19) throw e;
        await new Promise(r=>setTimeout(r,1600));
      }
    }
  }
  const parent = 'idx_events_system_ts';
  const matching = async table => sql(`
    SELECT k.relname AS name, i.indisvalid AS valid, i.indisready AS ready,
           p.inhparent::regclass::text AS parent, pg_relation_size(k.oid)::bigint AS bytes
    FROM pg_index i JOIN pg_class k ON k.oid=i.indexrelid
    LEFT JOIN pg_inherits p ON p.inhrelid=i.indexrelid
    WHERE i.indrelid=$1::regclass AND i.indpred IS NULL AND i.indexprs IS NULL
      AND i.indnkeyatts=2 AND pg_get_indexdef(k.oid,1,true)='system_id'
      AND replace(pg_get_indexdef(k.oid,2,true),'"','')='timestamp'
      AND k.relam=(SELECT oid FROM pg_am WHERE amname='btree')`, ['public.' + table]);
  const check = (ok, msg) => { if (!ok) throw new Error(msg); };
  let locked = false;
  try {
    locked = (await sql('SELECT pg_try_advisory_lock(54017, 1801) AS ok'))[0].ok;
    check(locked, 'Index repair is already running');
    await sql("SET application_name='logpulse-window-index'");
    await sql("SET lock_timeout='450ms'");
    await sql("SET statement_timeout='240s'");
    await sql('SET max_parallel_maintenance_workers=0');
    await sql("SET maintenance_work_mem='64MB'");
    const leaves = async () => sql(`
      SELECT c.relname AS name,c.relkind, n.nspname AS ns,pg_relation_size(c.oid) AS bytes
      FROM pg_inherits inh JOIN pg_class c ON c.oid=inh.inhrelid
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE inh.inhparent='public.events'::regclass
      ORDER BY pg_relation_size(c.oid) DESC,c.relname`);
    const rows = await leaves();
    check(rows.length > 0 && rows.every(r => r.relkind==='r' && r.ns==='public'
      && /^events_(y[0-9]{4}m[0-9]{2}|default)$/.test(r.name)), 'Unexpected events partition structure');
    const existing = await matching('events');
    if (existing.some(r => r.valid && r.ready)) return { alreadyValid:true, partitions:rows.length };
    check(existing.every(r=>r.name===parent), 'Unexpected partial parent');
    if (!existing.length) await metadata('CREATE INDEX idx_events_system_ts ON ONLY public.events(system_id,"timestamp")');
    for (const {name} of rows) {
      const idx = 'lp_window_' + name;
      let current = await matching(name);
      const attached = r => r.parent===parent || r.parent==='public.'+parent;
      let index = current.find(r=>attached(r) && r.ready && r.valid)
        ?? current.find(r=>!r.parent && r.ready && r.valid);
      if (!index) {
        check(!current.some(r=>r.name===idx), 'Review incomplete index ' + idx);
        const start = Date.now();
        await sql("SET lock_timeout='60s'");
        await sql('CREATE INDEX CONCURRENTLY "'+idx+'" ON public."'+name+'"(system_id,"timestamp")');
        await sql("SET lock_timeout='450ms'");
        report.created.push({name,ms:Date.now()-start});
        index = (await matching(name)).find(r=>r.name===idx && r.valid && r.ready);
      }
      check(index && /^[a-z0-9_]+$/.test(index.name),'Unexpected index');
      if (!attached(index)) {
        await metadata('ALTER INDEX public.idx_events_system_ts ATTACH PARTITION public."'+index.name+'"');
        report.attached.push(name);
      }
      report.size += Number(index.bytes);
    }
    check((await matching('events')).some(r=>r.name===parent && r.valid && r.ready), 'Parent not yet valid');
    report.valid = true;
    return report;
  } finally {
    try {
      if (locked) await sql('SELECT pg_advisory_unlock(54017,1801)');
      await sql('RESET ALL');
    } finally { await db.client.releaseConnection(client); }
  }
}
