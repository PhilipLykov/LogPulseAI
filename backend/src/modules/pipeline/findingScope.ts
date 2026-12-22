import type { Knex } from 'knex';
import { jaccardSimilarity, type FindingCandidate, type OpenFinding } from './findingDedup.js';
import { selected, type Example } from './metaEvidence.js';

type Card = Pick<OpenFinding,'id'|'text'|'criterion_slug'>;
type Claim = FindingCandidate | Card;
type Source = { program:string|null; id:string; owner:string; host:string|null; source_ip:string|null; log_source_id:string|null };
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

/**
 * Compare cited event origins locally, without adding identifiers to prompts
 * or fingerprints. Batch the reads only for potential text matches. Retain
 * current witnesses for the second pass against recently resolved cards.
 */
export function findingScope(db:Knex, window:{system_id:string;from_ts:string;to_ts:string}, examples:Example[]) {
  const current = (f:FindingCandidate) => selected(f.event_refs,examples).map(e=>e.id);
  const previous = new Map<string,string[]>();
  const sources = new Map<string,Map<string,string|undefined>>();
  const origin = (f:Claim) => {
    const ids = 'id' in f ? previous.get(f.id) : current(f);
    if (!ids?.length) return;
    const byId = sources.get('id' in f ? f.id : '');
    if (!byId) return;
    const key = byId.get(ids[0]);
    if (key && ids.every(id=>byId.get(id)===key)) return key;
  };
  const matches = (a:FindingCandidate,b:Claim) => {
    const key = origin(a);
    return key!==undefined && key===origin(b);
  };

  async function prepare(candidates:FindingCandidate[], cards:Card[], threshold:number, resolved=false) {
    const prior = new Map<string,Card>();
    const needed = new Set<string>();
    const consider = (a:FindingCandidate,b:Claim) => {
      const criterion = 'id' in b ? b.criterion_slug : b.criterion;
      if ((a.criterion??null)!==(criterion??null)) return;
      const sim = jaccardSimilarity(a.text,b.text);
      // Cosine may clear the threshold with low (but never zero) Jaccard.
      const cosine = !resolved && 'id' in b && cards.length>=3;
      if (!sim || (!cosine && sim<threshold)) return;
      current(a).forEach(id=>needed.add(id));
      if ('id' in b) prior.set(b.id,b);
      else current(b).forEach(id=>needed.add(id));
    };
    for (const [i,a] of candidates.entries()) {
      if (!resolved) for (let k=0;k<i;k++) consider(a,candidates[k]);
      for (const b of cards) consider(a,b);
    }
    await load(needed,prior,resolved);
  }

  async function prepareActivity(pairs:{claim:FindingCandidate;card:Card}[]) {
    const ids = pairs.flatMap(p=>current(p.claim));
    await load(new Set(ids),new Map(pairs.map(p=>[p.card.id,p.card])),false);
  }

  async function load(needed:Set<string>,prior:Map<string,Card>,resolved:boolean) {
    if (!needed.size) return;

    const reads:Knex.QueryBuilder[] = [];
    const read = (owner:string, lo:string, hi:string, ids:string[]) => {
      if (!ids.length) return;
      reads.push(db('events').where('system_id',window.system_id)
        .where('timestamp','>=',lo).where('timestamp','<',hi).whereIn('id',ids)
        .whereNull('acknowledged_at').whereNotNull('scored_at')
        .select('id','host','source_ip','log_source_id','program',db.raw('?::text AS owner',[owner])));
    };
    read('',window.from_ts,window.to_ts,[...needed].filter(id=>!sources.get('')?.has(id)));
    if (prior.size) {
      // The callers supply at most 60 open or 50 resolved cards. Bind each
      // event lookup to its own original window (including microseconds).
      const original = await db('findings as f').join('meta_results as m','m.id','f.meta_result_id')
        .join('windows as w','w.id','m.window_id')
        .where({'f.system_id':window.system_id,'w.system_id':window.system_id,'w.trigger':'time'})
        .whereIn('f.id',[...prior.keys()]).where('w.to_ts','<=',window.from_ts)
        .whereIn('f.status',resolved ? ['resolved'] : ['open','acknowledged'])
        .select('f.id','f.text','f.criterion_slug','f.key_event_ids',db.raw('w.from_ts::text AS lo,w.to_ts::text AS hi'));
      const uuidEvents = examples.some(e=>uuid.test(e.id));
      for (const row of original) {
        const card = prior.get(row.id);
        const ids = row.key_event_ids;
        if (!card || card.text!==row.text || (card.criterion_slug??null)!==(row.criterion_slug??null) ||
            !Array.isArray(ids) || !ids.length || ids.length>20 || new Set(ids).size!==ids.length ||
            !ids.every(id=>typeof id==='string' && (!uuidEvents || uuid.test(id)))) continue;
        previous.set(row.id,ids);
        read(row.id,row.lo,row.hi,ids);
      }
    }
    const rows:Source[] = reads.length ? await db.unionAll(reads) : [];
    for (const row of rows) {
      if (!sources.has(row.owner)) sources.set(row.owner,new Map());
      const byId = sources.get(row.owner)!;
      const tuple = [row.host,row.source_ip,row.log_source_id];
      // Missing, duplicate or mixed evidence cannot attest a single sender.
      const known = !byId.has(row.id) && tuple.every(v=>v?.trim() && v.trim()!=='-');
      // Different services on the same node can report identical failures.
      // PID-only labels change on restart. Keep legacy sources with no tag
      // comparable to each other, never to a known, named program.
      const program = row.program?.trim().replace(/\[\d+\]$/,'');
      const service = program && !/^(?:-|\d+)$/.test(program) ? program : null;
      byId.set(row.id,known ? JSON.stringify([...tuple,service]) : undefined);
    }
  }

  return {prepare,prepareActivity,matches};
}
