import type { Knex } from 'knex';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { prepareDistance } from './distance.js';

export const periods = ['24h','7d','month','year'] as const;
type Period = typeof periods[number];
type Range = { start:number; end:number };
type Count = { total:number; exact:number };
type Bins = Count & { bands:Uint32Array };
type Slot = Bins & Range & {weekday:number; hour:number; ids:[string,string,number][]; earliest:number; latest:number};
type Owner = {id:string; name:string};
export type Anchor = {id:string; message:string; system_id:string; timestamp:Date};
export type Options = {
  system_id:string; event_id:string; systems:string[]; sources:string[];
  threshold:number; clock:'event'|'received'; timezone:string; as_of:number;
  period:Period; offset:number; weekday?:number; hour?:number; bucket?:number;
};
export class HistoryError extends Error {
  constructor(public status:number, msg:string) { super(msg); }
}
const hour=3600000, day=hour*24;
const iso=(ms:number)=>new Date(ms).toISOString();
const count=():Count=>({total:0,exact:0});
function bins():Bins {return {...count(),bands:new Uint32Array(21)};}
function narrow(c:Bins,threshold:number) {
  let total=c.total;
  for(let k=threshold+1;k<c.bands.length;k++) total-=c.bands[k];
  return {total,exact:c.exact};
}
function add(c:Count,n:number,exact:number) {c.total+=n;c.exact+=exact;}
const sortDates=(a:Slot,b:Slot)=>b.start-a.start;
const stamp=(d:Date|string)=>+new Date(d);
const limit=20;

/** All time filters are half-open. PostgreSQL resolves month-end clamping and
 * local midnight on both sides of a DST change. The last 24h always span 24 h.
 */
async function calendar(db:Knex,asOf:number,zone:string) {
  const {rows}=await db.raw(`
    WITH z AS (SELECT ?::timestamptz AS anchor, ?::text AS tz),
    loc AS (SELECT anchor AT TIME ZONE tz AS local_at, tz FROM z)
    SELECT (local_at-interval '1 month') AT TIME ZONE tz AS month_start,
           (local_at-interval '1 year') AT TIME ZONE tz AS year_start,
           dt AT TIME ZONE tz AS midnight, extract(day from dt)::int AS dom
    FROM loc CROSS JOIN LATERAL generate_series(date_trunc('day',local_at)-interval '368 days',
      date_trunc('day',local_at),interval '1 day') dt ORDER BY dt`,[iso(asOf),zone]);
  const from={'24h':asOf-day,'7d':asOf-7*day,month:stamp(rows[0].month_start),year:stamp(rows[0].year_start)};
  function bounds(p:Period):Range[] {
    const start=from[p];
    const cuts:number[]=p==='24h' ? Array.from({length:24},(_,i)=>start+hour*i)
      : rows.filter((r:any)=>p!=='year'||r.dom===1).map((r:any)=>stamp(r.midnight));
    const points=[start,...new Set(cuts.filter(t=>t>start&&t<asOf)),asOf];
    return points.slice(1).map((end,i)=>({start:points[i],end}));
  }
  return {from,bounds};
}

export async function catalog(db:Knex,req:Options) {
  const systems:Owner[]=await db('monitored_systems').select('id','name')
    .whereRaw("event_source IS DISTINCT FROM 'elasticsearch'").orderBy(['name','id']);
  const owners=new Set(systems.map(s=>s.id));
  if (!owners.has(req.system_id)) throw new HistoryError(404,'Select a stored PostgreSQL event.');
  const anchors:Anchor[]=await db('events').select('id','system_id','timestamp','message')
    .where({id:req.event_id,system_id:req.system_id}).limit(2);
  if (anchors.length!==1) throw new HistoryError(404,'The event has expired or its owner could not be verified.');
  const sources:(Owner & {system_id:string})[]=await db('log_sources').select('id','system_id',
    db.raw("coalesce(nullif(label,''),'Source ' || left(id::text,8)) AS name"))
    .whereIn('system_id',[...owners]).orderBy(['label','id']);
  if (!req.systems.length) req.systems=[...owners].sort();
  if (req.systems.some(s=>!owners.has(s)) ||
    req.sources.some(id=>!sources.some(s=>s.id===id&&req.systems.includes(s.system_id)))) {
    throw new HistoryError(400,'Select sources belonging to the chosen systems.');
  }
  return {systems,sources,anchor:anchors[0]};
}

type Row={id:string; system_id:string; ms:number; event_ms:number; event_time:string; message?:string};
type DateInfo=Awaited<ReturnType<typeof calendar>>;
type Goal = { changes:number; percent:number };
export class HistorySearch {
  private slots=new Map<number,Slot>();
  private totals=new Map<Period,Map<string,Bins>>();
  private distance:(text:string)=>Goal|null;
  private fmt:Intl.DateTimeFormat;
  private dates!:DateInfo;

  private idCount=0;
  private length:number;
  private floor:number;
  private ceil:number;
  private fuzzy:boolean;
  private timer=0;
  private readonly seen=new Map<string,Goal|null>();
  coverage:number|null=null;
  scanned=0;
  running=true;
  progress=0;
  reason='';
  ready=false;
  accessed=Date.now();
  cancelled=false;
  constructor(private db:Knex,readonly q:Options,readonly anchor:Anchor) {
    const n=Array.from(anchor.message).length;
    this.length=n;
    this.fuzzy=q.threshold>0 && n>0 && n<=4096;
    if (q.threshold && n>4096) this.reason='Messages longer than 4,096 characters support exact text only.';
    this.distance=prepareDistance(anchor.message,this.fuzzy?q.threshold:0);
    this.floor=Math.ceil(n*(100-q.threshold)/100);
    this.ceil=Math.floor(n*100/(100-q.threshold));
    this.fmt=new Intl.DateTimeFormat('en-GB',{weekday:'short',hour:'2-digit',hourCycle:'h23',timeZone:q.timezone});
    for(const p of periods) this.totals.set(p,new Map());
  }
  private score(text:string|undefined) {
    if(text===undefined||text===this.anchor.message) return {changes:0,percent:0};
    const hit=this.seen.get(text);
    if(hit!==undefined) return hit;
    const v=this.distance(text);
    if(text.length<=512 && this.seen.size<4096) this.seen.set(text,v);
    return v;
  }
  private record(row:Row,hit:Goal,band:number) {
    const {ms,event_ms}=row;
    let key=Math.floor(ms/(hour/4))*(hour/4);
    const isExact=Number(hit.changes===0);
    // Split a quarter hour at each rolling boundary, including the 24 hourly
    // bins. Never move a near-boundary row to a neighbouring day or period.
    let end=key+hour/4;
    if(ms>=this.dates.from['24h']) {
      const h=this.q.as_of-Math.ceil((this.q.as_of-ms)/hour)*hour;
      key=Math.max(key,h);end=Math.min(end,h+hour);
    }
    for(const p of periods) {
      const start=this.dates.from[p];
      if(ms<start) {end=Math.min(end,start);continue;}
      key=Math.max(key,start);
      const map=this.totals.get(p)!;
      let c=map.get(row.system_id);
      if(!c) { c=bins(); map.set(row.system_id,c); }
      c.bands[band]++;
      add(c,1,isExact);
    }
    let slot=this.slots.get(key);
    if(!slot) {
      const parts=this.fmt.formatToParts(ms);
      const wd=parts.find(x=>x.type==='weekday')!.value;
      slot={...bins(),start:key,end,ids:[],earliest:event_ms,latest:event_ms,
        weekday:['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].indexOf(wd)+1,
        hour:Number(parts.find(x=>x.type==='hour')!.value)};
      this.slots.set(key,slot);
    }
    slot.earliest=Math.min(slot.earliest,event_ms);
    slot.latest=Math.max(slot.latest,event_ms);
    // Keep only bounded references. If a slot overflows, a detail request
    // can re-read that small range. Counts never depend on this sample.
    if(this.idCount<45000 && slot.total<250 && slot.ids.length===slot.total) {
      slot.ids.push([row.id,row.event_time,band]); this.idCount++;
    }
    slot.bands[band]++;
    add(slot,1,isExact);
  }
  private select(db:Knex,lo:number,hi:number) {
    const {q}=this;
    const col=q.clock==='event'?'e.timestamp':'e.received_at';
    const query=db('events as e').whereIn('e.system_id',q.systems)
      .where('e.timestamp','>=',iso(lo)).where('e.timestamp','<',iso(hi))
      .where('e.received_at','<',iso(q.as_of));
    if(q.clock==='received') query.where('e.received_at','>=',iso(this.dates.from.year));
    if(q.sources.length) query.whereIn('e.log_source_id',q.sources);
    if(this.fuzzy) query.whereRaw('char_length(e.message) BETWEEN ? AND ?',[this.floor,this.ceil]);
    else query.whereRaw('e.message COLLATE "C" = ?',[this.anchor.message]);
    return {query,col};
  }

  private async scan(trx:Knex.Transaction,lo:number,hi:number) {
    const {query,col}=this.select(trx,lo,hi);
    query.select('e.id','e.system_id',trx.raw('e.timestamp::text AS event_time'),trx.raw('floor(extract(epoch FROM ??)*1000)::float8 AS ms',[col]),
      trx.raw('floor(extract(epoch FROM e.timestamp)*1000)::float8 AS event_ms'));
    if(this.fuzzy) query.select('e.message');
    // Each short transaction holds just one pooled connection. The server
    // cursor bounds transferred data even for a burst at one exact timestamp.
    const sql=query.toSQL();
    await trx.raw('DECLARE history_rows NO SCROLL CURSOR FOR '+sql.sql,sql.bindings);
    const page=this.fuzzy?Math.max(96,Math.min(4096,Math.floor(700000/this.ceil))):4096;
    let yieldAt=Date.now()+10;
    for(;;) {
      const {rows}=await trx.raw('FETCH FORWARD '+page+' FROM history_rows');
      for(const r of rows as Row[]) {
        this.scanned++;
        const hit=this.score(r.message);
        if(hit) {
          // Derive the minimum accepted integer threshold from code points,
          // never the rounded percentage displayed to the operator.
          const band=hit.changes ? Math.ceil(100*hit.changes/Math.max(this.length,Array.from(r.message!).length)):0;
          this.record(r,hit,band);
        }
        if(Date.now()>=yieldAt) {this.checkTime();await yieldLoop();yieldAt=Date.now()+10;}
      }
      this.checkTime();
      if(rows.length<page) break;
    }
    await trx.raw('CLOSE history_rows');
  }
  private checkTime() {
    if(this.cancelled||Date.now()-this.accessed>30000) throw new Error('Stopped');
    if(Date.now()-this.timer>180000) throw new HistoryError(408,'The search reached its time budget. Narrow the system scope or use exact text.');
  }
  async run() {
    this.timer=Date.now();
    try {
      const q=this.q;
      this.dates=await calendar(this.db,q.as_of,q.timezone);
      const col=q.clock==='received';
      const {rows}=await this.db.raw(`
        SELECT min(lo) AS lo,max(hi) AS hi FROM (
          SELECT (SELECT e.timestamp FROM events e WHERE e.system_id=m.id ORDER BY e.timestamp LIMIT 1) AS lo,
                 (SELECT e.timestamp FROM events e WHERE e.system_id=m.id ORDER BY e.timestamp DESC LIMIT 1) AS hi
          FROM monitored_systems m WHERE m.id=ANY(?::uuid[])
        ) x`,[q.systems]);
      const lo=rows[0].lo==null?null:stamp(rows[0].lo);
      this.coverage=lo;
      this.ready=true;
      if(lo===null) return;
      const floor=col?lo:Math.max(this.dates.from.year,lo);
      const top=Math.min(col?Number.MAX_SAFE_INTEGER:q.as_of,stamp(rows[0].hi)+1);
      let end=top;
      // Limit each query to a portion of the indexed system/time range.
      // Newest observations first, even for a one-year report.
      let width=6*hour;
      while(end>floor) {
        this.checkTime();
        const start=Math.max(floor,end-width);
        const began=Date.now();
        await this.db.transaction(async t=>{
          await t.raw("SET LOCAL statement_timeout='5500ms'");
          await t.raw("SET LOCAL lock_timeout='500ms'");
          await t.raw('SET LOCAL max_parallel_workers_per_gather=0');
          await this.scan(t,start,end);
        });
        end=start;
        this.progress=Math.max(1,Math.min(99,Math.floor(100*(top-end)/(top-floor))));
        width=Math.max(hour,Math.min(10*day,Math.trunc(width*Math.max(.5,Math.min(4,800/Math.max(1,Date.now()-began))))));
        await yieldLoop();
      }
    } catch(e) {
      this.reason=e instanceof HistoryError?e.message:'Search interrupted. The counts are incomplete. Narrow the scope and retry.';
      if(!this.ready) throw e;
    } finally {
      this.running=false;
      if(!this.reason) this.progress=100;
      this.seen.clear();
    }
  }
  private async page(slots:Slot[],offset:number,threshold:number) {
    const distance=threshold===this.q.threshold?this.distance:prepareDistance(this.anchor.message,threshold);
    const keys:[string,string][]=[];
    const full:Slot[]=[];
    let need=limit;
    for(const s of slots) {
      if(offset>=s.total) {offset-=s.total;continue;}
      if(s.ids.length===s.total) {
        for(const [id,time] of s.ids) keys.push([id,time]);
      } else full.push(s);
      need-=s.total-offset;
      if(need<=0) break;
    }
    const wanted=new Set(this.q.systems);
    const clock=this.q.clock==='event'?'timestamp':'received_at';
    const details=[...'e.id e.system_id e.log_source_id e.timestamp e.received_at e.message e.host e.program e.service e.severity'.split(' '),
      this.db.raw('extract(microseconds from ??)::integer AS micros',['e.'+clock])];
    const result:any[]=[];
    const include=(e:any)=>{
      const score=distance(e.message);
      if(score && wanted.has(e.system_id)) result.push({...e,...score});
    };
    if(keys.length) {
      const rows=await this.db('events as e').whereIn(['e.id','e.timestamp'],keys).whereIn('e.system_id',this.q.systems)
        .where('e.received_at','<',iso(this.q.as_of)).modify(q=>{
          if(this.q.sources.length) q.whereIn('e.log_source_id',this.q.sources);
        }).select(details);
      for(const row of rows) include(row);
    }
    // Only for deep pagination in high-frequency results. Reapply predicates
    // and fetch a bounded page from the relevant quarter-hour in time order.
    for(const slot of full) {
      const {query,col}=this.select(this.db,slot.earliest,slot.latest+1);
      query.where(col,'>=',iso(slot.start)).where(col,'<',iso(slot.end))
        .select(details).orderBy(col,'desc').orderBy('e.id','desc').orderBy('e.timestamp','desc');
      const skip=slots[0]===slot?offset:0;
      if(skip) offset=0;
      const needRows=limit+skip;
      let matches=0;
      const sql=query.toSQL();
      await this.db.transaction(async t=>{
        await t.raw("SET LOCAL statement_timeout='4000ms'");
        await t.raw('DECLARE history_examples NO SCROLL CURSOR FOR '+sql.sql,sql.bindings);
        for (;;) {
          const {rows}=await t.raw('FETCH FORWARD 256 FROM history_examples');
          for(const row of rows) {
            const score=distance(row.message);
            if(!score) continue;
            matches++;
            if(matches>skip) result.push({...row,...score});
            if(matches>=needRows) break;
          }
          if(rows.length<256||matches>=needRows) break;
          await yieldLoop();
        }
        await t.raw('CLOSE history_examples');
      });
    }
    return result.sort((a,b)=>stamp(b[clock])-stamp(a[clock]) || b.micros-a.micros ||
      b.id.localeCompare(a.id) || stamp(b.timestamp)-stamp(a.timestamp))
      .slice(offset,offset+limit).map(({micros,...row})=>row);
  }

  async view(q:Options, systems:Owner[]) {
    const p=q.period;
    const ranges=this.dates.bounds(p);
    const timeline=ranges.map(r=>({...count(),start:iso(r.start),end:iso(r.end)}));
    const heatmap=Array.from({length:168},(_,i)=>({weekday:1+Math.floor(i/24),hour:i%24,...count()}));
    const selected:Slot[]=[];
    let filtered=0, relative=0;
    const sorted=[...this.slots.values()].sort(sortDates);
    let b=timeline.length-1;
    if(q.bucket!==undefined&&!ranges.some(r=>r.start===q.bucket)) throw new HistoryError(400,'Choose a timeline interval from this search.');
    for(const s of sorted) {
      if(s.start<this.dates.from[p]) break;
      while(b>0 && ranges[b].start>s.start) b--;
      const {total}=narrow(s,q.threshold);
      if(!total) continue;
      add(timeline[b],total,s.exact);
      add(heatmap[(s.weekday-1)*24+s.hour],total,s.exact);
      if((q.bucket===undefined||q.bucket===ranges[b].start) &&
        (q.weekday===undefined||s.weekday===q.weekday) && (q.hour===undefined||s.hour===q.hour)) {
        filtered+=total;
        if(filtered>q.offset && filtered-total<q.offset+limit) {
          if(!selected.length) relative=q.offset-(filtered-total);
          selected.push({...s,total,ids:s.ids.filter(ref=>ref[2]<=q.threshold)});
        }
      }
    }
    const breakdown=systems.filter(s=>q.systems.includes(s.id)).map(s=>({
      system_id:s.id,name:s.name,...narrow(this.totals.get(p)!.get(s.id)??bins(),q.threshold),
    })).sort((a,b)=>b.total-a.total);
    const cards=periods.map(period=>{
      const c=count();
      for(const a of this.totals.get(period)!.values()) add(c,narrow(a,q.threshold).total,a.exact);
      return {period,from:iso(this.dates.from[period]),...c};
    });
    const running=this.running;
    const response={as_of:iso(this.q.as_of),periods:cards,timeline,heatmap,breakdown,filtered,
      partial:!!this.reason||running,reason:this.reason||undefined,scanned:this.scanned,
      coverage_from:this.coverage===null?null:iso(this.coverage),running,progress:this.progress};
    const examples=await this.page(selected,relative,q.threshold);
    return {...response,examples};
  }
}
