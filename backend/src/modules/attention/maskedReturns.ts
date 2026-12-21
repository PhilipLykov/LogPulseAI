import type { Knex } from 'knex';
import { NOT_NORMAL_SQL } from '../pipeline/normalBehavior.js';
import { observe, type Fact, type Incident } from './incidents.js';

type Card = Pick<Incident,'id'|'system_id'|'incident_key'|'resource'|'last_seen'|'state'|'kind'|'data'>;

// An exclusion must not double as proof of health. Explain why a matching
// transition is missing without exposing the suppressed text, treating it
// as scored, attaching it to the incident or changing its delivery state.
export async function maskedReturns(t:Knex,cards:Card[]):Promise<Set<string>> {
  const result=new Set<string>();
  const candidates=cards.filter(i=>i.state==='open' && (i.kind==='link' || i.kind==='availability') &&
    i.data?.axis===6 && (i.kind!=='link' || i.data.layers?.length));
  if(!candidates.length || candidates.length>24)return result;
  const scopes=candidates.map(i=>({card:i.id,owner:i.system_id,since:i.last_seen}));
  try {
    const rows=await t.transaction(async sub=>{
      const old=(await sub.raw('SHOW statement_timeout')).rows[0].statement_timeout;
      await sub.raw("SET LOCAL statement_timeout='250ms'");
      const {rows}=await sub.raw<{rows:(Fact & {card:string;excluded:boolean})[]}>(`
        SELECT p.card,e.id,e.system_id,e.log_source_id,e.connector_id,e.host,e.source_ip,
               e.program,e.service,e.message,e.timestamp,NOT (${NOT_NORMAL_SQL}) AS excluded
        FROM jsonb_to_recordset(?::jsonb) p(card uuid,owner uuid,since timestamptz)
        JOIN monitored_systems m ON m.id=p.owner AND m.event_source='postgresql'
        JOIN events e ON e.system_id=p.owner AND e.timestamp>=p.since+interval '1 millisecond'
          AND e.timestamp<=least(p.since+interval '15 minutes',now())
        WHERE e.log_source_id IS NOT NULL AND e.scored_at IS NOT NULL AND e.acknowledged_at IS NULL
          AND e.message ~* '^(- - ){0,1}(%(LINK-|LINEPROTO-)|(Service|Interface|Endpoint|Resource) )'
        LIMIT 257
      `,[JSON.stringify(scopes)]);
      await sub.raw("SELECT set_config('statement_timeout',?,true)",[old]);
      return rows;
    });
    if(rows.length>256)return result;
    const owners=new Map(candidates.map(i=>[i.id,i]));
    const masked=new Map<string,Set<string>>();
    const ambiguous=new Set<string>();
    for(const row of rows) {
      const i=owners.get(row.card);
      if(!i || i.system_id!==row.system_id)continue;
      const o=observe({...row,axis:6,score:0});
      if(!o || o.key!==i.incident_key || o.kind!==i.kind || o.resource!==i.resource)continue;
      if(!o.recovery || !row.excluded) {ambiguous.add(i.id);continue;}
      const layers=masked.get(i.id)??new Set<string>();
      layers.add(o.layer??'availability');
      masked.set(i.id,layers);
    }
    for(const i of candidates) {
      const layers=masked.get(i.id);
      const required=i.kind==='link'?i.data.layers:['availability'];
      if(layers && required?.length && required.every(l=>layers.has(l)) && !ambiguous.has(i.id))result.add(i.id);
    }
  }catch{result.clear();}
  return result;
}
