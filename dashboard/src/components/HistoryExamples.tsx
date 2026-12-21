import { differences } from '../utils/historyDiff';
import type { HistoryQuery, HistoryResult } from '../api';

interface Props {
  query: HistoryQuery;
  data: HistoryResult;
  page: (n: number) => void;
  reset: () => void;
  showChanges: boolean;
  setChanges: (enabled: boolean) => void;
}

function elapsed(from: string, to: string) {
  const duration = (Date.parse(to) - Date.parse(from)) / 1000;
  if (!Number.isFinite(duration) || duration < 60) return '';
  if (duration < 3600) return '+'+ Math.floor(duration/60)+'m';
  return '+'+ Math.floor(duration/3600)+'h '+Math.floor((duration%3600)/60)+'m';
}

export function HistoryExamples({data,query,page,reset,showChanges,setChanges}: Props) {
  const clock = new Intl.DateTimeFormat('en-GB',{timeZone:query.timezone,weekday:'short',
    day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',timeZoneName:'shortOffset'});
  const display=(s:string)=>clock.format(new Date(s));
  const groups=new Map(data.systems.map(s=>[s.id,s.name]));
  const labels=new Map(data.sources.map(s=>[s.id,s.name]));
  const from=query.offset ?? 0;
  const end=from+data.examples.length;
  const selected=data.timeline.find(b=>b.start===query.bucket);
  const filter=selected ? display(selected.start)+' – '+display(selected.end) :
    query.weekday && query.hour!==undefined ? ['','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'][query.weekday]+
      ' · '+String(query.hour).padStart(2,'0')+':00–'+String(query.hour).padStart(2,'0')+':59' : '';
  const navigation=<div className="eh-pages">
    <span>{data.examples.length ? (from+1).toLocaleString()+'–'+end.toLocaleString()+' of ' : ''}{data.filtered.toLocaleString()}{data.partial?' found':''}</span>
    <button type="button" className="btn btn-sm btn-outline" onClick={()=>page(Math.max(0,from-20))} disabled={from<=0 || data.running}>Previous</button>
    <button type="button" className="btn btn-sm btn-outline" onClick={()=>page(from+20)} disabled={end>=data.filtered || !data.examples.length || data.running}>Next</button>
  </div>;
  return <>
    <div className="eh-heading">
      <h3>Occurrences <small>· {query.clock==='received'?'Arrival time':'Event time'} · {query.timezone}</small></h3>
      {query.threshold>0 && <label className="eh-diff-toggle">
        <input type="checkbox" checked={showChanges} onChange={e=>setChanges(e.target.checked)} />
        Show <del>original</del><ins>changes</ins>
      </label>}
    </div>
    {filter && <div className="eh-picked">{filter}<button type="button" className="link-button" onClick={reset}>Clear time filter</button></div>}
    {data.filtered>20 && navigation}
    {!data.examples.length && <p className="eh-empty">{data.running?'Looking for occurrences…':data.partial?'No matches in the portion checked.':'No stored matches for these filters.'}</p>}
    <ol className="eh-rows" start={from+1}>
      {data.examples.map(r=>{
        const delayed=elapsed(r.timestamp,r.received_at);
        const received=r.received_at && Number.isFinite(Date.parse(r.received_at)) ? display(r.received_at) : 'Unavailable';
        const stamp = query.clock==='received' ? received : display(r.timestamp);
        const reference=r.id===data.anchor.id && r.system_id===data.anchor.system_id &&
          Date.parse(r.timestamp)===Date.parse(data.anchor.timestamp);
        const context=[groups.get(r.system_id)||r.system_id,r.log_source_id&&labels.get(r.log_source_id),r.host,r.service,r.program];
        return <li key={r.system_id+'/'+r.id+'/'+r.timestamp}>
          <div className="eh-meta">
            <span className="eh-date">{stamp}</span>
            {!!delayed && <span className="eh-late" title={'Event '+display(r.timestamp)+' · Arrived '+received}>Arrival {delayed}</span>}
            <span>{[...new Set(context.filter(Boolean))].join(' · ')}</span>
            {r.severity && <span className="eh-level">{r.severity}</span>}
            <strong data-exact={r.changes===0}>
              {reference?'Reference':r.changes===0?'Exact':r.percent.toLocaleString('en-GB',{maximumFractionDigits:2})+'% changed'}
            </strong>
          </div>
          <pre>{showChanges && r.message!==data.anchor.message ?
            differences(data.anchor.message,r.message).map((piece,index)=> piece.kind==='same' ? piece.text :
              piece.kind==='added'?<ins key={index}>{piece.text}</ins>:<del key={index}>{piece.text}</del>) :
            r.message}</pre>
          <details>
            <summary>Event details</summary>
            <span>Event time · {display(r.timestamp)}</span>
            <span>Arrival time · {received}</span>
            <span>Event ID · {r.id} · {r.changes.toLocaleString()} character edits</span>
            {showChanges && r.changes>0 && <pre>{r.message}</pre>}
          </details>
        </li>;
      })}
    </ol>
    {data.filtered>20 && navigation}
  </>;
}
