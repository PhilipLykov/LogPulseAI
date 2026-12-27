import type { Knex } from 'knex';
import { HIGH_FLOOR } from '../pipeline/systemScore.js';
import { repeatWitnessSQL } from '../pipeline/repeatedFailures.js';
import { type Fact, type Incident, observe } from './incidents.js';

type Card = Pick<Incident, 'id'|'system_id'|'kind'|'resource'|'incident_key'|'level'|'state'|
  'data'|'evidence'|'first_seen'|'last_seen'|'parent_id'>;
type Witness = Fact & { window_id:string; current:boolean; micros:string; entity:string };

// Optional read-time attribution. A system score must never change incident
// state, open an unrelated card or enqueue another notification.
export async function repeatedActions(t:Knex, cards:Card[]):Promise<Map<string,number>> {
  const result=new Map<string,number>();
  const candidates=cards.filter(i=>i.state==='open' && i.level==='review' && !i.parent_id &&
    !i.data?.mode && !i.data?.started && Array.isArray(i.evidence) && i.evidence.length &&
    ((i.kind==='security' && i.data?.axis===1) || (i.kind==='unit' && i.data?.axis===6)) &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(i.data.lastWindow));
  const ids=[...new Set(candidates.map(i=>i.data.lastWindow))];
  if(!ids.length || ids.length>32) return result;
  try {
    const rows=await t.transaction(async sub=>{
      const old=(await sub.raw('SHOW statement_timeout')).rows[0].statement_timeout;
      await sub.raw("SET LOCAL statement_timeout='350ms'");
      const {rows}=await sub.raw<{rows:Witness[]}>(`
        WITH eligible AS MATERIALIZED (
          SELECT w.id,w.system_id,w.from_ts,w.to_ts,s.criterion_id
          FROM windows w JOIN effective_scores s ON s.window_id=w.id AND s.system_id=w.system_id
          JOIN monitored_systems m ON m.id=w.system_id AND m.event_source='postgresql'
          WHERE w.id=ANY(?::uuid[]) AND w.trigger='time' AND s.criterion_id IN (1,6)
            AND w.to_ts BETWEEN now()-interval '30 minutes' AND now()
            AND s.effective_value=${HIGH_FLOOR}::real
            AND s.max_event_score<${HIGH_FLOOR}::real AND s.meta_score<${HIGH_FLOOR}::real
        )
        SELECT w.id AS window_id,w.criterion_id AS axis,x.*,s.score,x.timestamp>=w.from_ts AS current,
               (extract(epoch FROM x.timestamp)*1000000)::bigint::text AS micros
        FROM eligible w CROSS JOIN LATERAL (${repeatWitnessSQL}) x
        -- Probe each eligible event by ID instead of starting at a common
        -- score and scanning unrelated windows within the 350ms budget.
        CROSS JOIN LATERAL (
          SELECT s.score FROM event_scores s
          WHERE s.event_id=x.id::text AND s.criterion_id=w.criterion_id AND s.score_type='event'
            AND s.score BETWEEN .65::real AND 1
          OFFSET 0
        ) s
        WHERE x.entity IS NOT NULL AND x.log_source_id IS NOT NULL
          AND (lower(btrim(coalesce(x.host,''))) NOT IN ('','-','unknown','localhost','0.0.0.0','::')
            OR lower(btrim(coalesce(x.source_ip::text,''))) NOT IN ('','-','unknown','localhost','0.0.0.0','::'))
          AND (x.kind='port' AND w.criterion_id=1 OR x.kind='unit' AND w.criterion_id=6)
        LIMIT 513
      `,[ids]);
      await sub.raw("SELECT set_config('statement_timeout',?,true)",[old]);
      return rows;
    });
    if(rows.length>512)return result;
    const groups=new Map<string,Witness[]>();
    for(const row of rows) {
      const o=observe(row);
      if(!o || (o.kind!=='security' && o.kind!=='unit') || o.resource!==row.entity || o.axis!==row.axis || o.recovery)continue;
      const key=row.window_id+'/'+o.key;
      const group=groups.get(key)??[];
      group.push(row);
      groups.set(key,group);
    }
    for(const card of candidates) {
      const all=groups.get(card.data.lastWindow+'/'+card.incident_key)??[];
      const matches=all.filter(o=>o.system_id===card.system_id && o.entity===card.resource &&
        +new Date(o.timestamp)>=+new Date(card.first_seen) && +new Date(o.timestamp)<=+new Date(card.last_seen));
      if(!matches.some(o=>o.current && card.evidence.includes(o.id)))continue;
      const times=[...new Set(matches.map(o=>BigInt(o.micros)))];
      if(times.length<3)continue;
      const start=times.reduce((a,b)=>a<b?a:b);
      if(times.some(at=>at-start>=30000000n))result.set(card.id,times.length);
    }
  }catch{
    // A failed optional lookup leaves every individual card and its original
    // priority accessible. The nested transaction isolates statement timeout.
    result.clear();
  }
  return result;
}
