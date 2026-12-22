import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  ApiResponseError, fetchEventHistory, historyPeriods,
  type HistoryQuery, type HistoryResult, type LogEvent,
} from '../api';
import { HistoryExamples } from './HistoryExamples';
import { HistoryScope } from './HistoryScope';
import { RecurrenceCharts } from './RecurrenceCharts';
import './eventHistory.css';

type Reference = Pick<LogEvent, 'id' | 'system_id'> & { timestamp?:string };
type Access = {sessionCurrent: () => boolean; onAuthError: () => void};
const OpenHistory = createContext<((anchor:Reference)=>void)|null>(null);

export function EventHistoryButton({event, children}: {event:Reference; children?:ReactNode}) {
  const open = useContext(OpenHistory);
  if (!open || !event.id || !event.system_id) return null;
  return <button type="button" className={children ? 'eh-pick' : 'btn btn-sm btn-outline eh-launch'}
    aria-haspopup="dialog" title="Compare exact and similar messages on a timeline and heatmap"
    onClick={e=>{e.stopPropagation();open({id:event.id,system_id:event.system_id,timestamp:event.timestamp});}}>
    {children}
    <span className="eh-pick-action"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M3 5v5h5M3 10a9 9 0 1 1 2 8M12 7v5l3 2"/>
    </svg>{children ? 'View history' : 'Event history'}</span>
  </button>;
}

// The parent owns the modal for the entire authenticated session. A dashboard
// refresh can safely replace the original row while the user views its history.
export function EventHistoryProvider({children,allowed,...access}: Access & {children:ReactNode; allowed:boolean}) {
  const [anchor,setAnchor] = useState<Reference>();
  return <OpenHistory.Provider value={allowed ? setAnchor : null}>
    {children}
    {anchor && allowed && <History key={anchor.system_id+'/'+anchor.id+'/'+anchor.timestamp} {...access} anchor={anchor} close={()=>setAnchor(undefined)}/>}
  </OpenHistory.Provider>;
}

const ranges = {'24h':'24 hours','7d':'7 days',month:'Month',year:'Year'};
const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const zones = [...new Set([localZone, 'UTC', ...(typeof Intl.supportedValuesOf==='function' ? Intl.supportedValuesOf('timeZone') : [])])];
const clearTime = {offset:0,bucket:undefined,weekday:undefined,hour:undefined};

function explain(err: unknown) {
  if (err instanceof ApiResponseError) {
    if (err.status===403) return 'This account cannot read the requested event history.';
    if (err.status===404) return 'The event or its recorded history is unavailable.';
    if (err.status===429 || err.status===503) return 'History is busy. Retry later or narrow the scope.';
    if (err.status===409) return 'The reference event changed. Refresh the event list before retrying.';
    if (err.status===413 || err.status===422) return 'This comparison exceeds the history limits. Try an exact match.';
    if (err.status===400) return 'These filters are unavailable. Try a fresh snapshot or an exact match.';
  }
  return 'Could not verify the history response. Refresh to try again.';
}

function History({anchor,close,onAuthError,sessionCurrent}:Access & {anchor:Reference;close:()=>void}) {
  const modal=useRef<HTMLDialogElement>(null);
  const results=useRef<HTMLElement>(null);
  const jumpTo=useRef<HistoryQuery|null>(null);
  const [scopeOpen,setScopeOpen]=useState(false);
  const [showChanges,setChanges]=useState(true);
  const [query,setQuery]=useState<HistoryQuery>({
    event_id:anchor.id,system_id:anchor.system_id,period:'24h',threshold:20,timezone:localZone,clock:'event',
  });
  const [answer,setAnswer]=useState<{query:HistoryQuery;data:HistoryResult}>();
  const [failure,setFailure]=useState<{query:HistoryQuery;message:string}>();
  const error=failure?.query===query ? failure.message : '';
  const data=!error && answer?.query===query ? answer.data : undefined;
  const directory=answer?.data;
  const system=directory?.systems.find(s=>s.id===anchor.system_id)?.name;
  const activeSystems=query.systems?.length === 0 ? 'All systems' : query.systems?.length===1 ?
    directory?.systems.find(s=>s.id===query.systems?.[0])?.name : query.systems?.length ? query.systems.length+' systems' : system;
  const format=new Intl.DateTimeFormat('en-GB',{timeZone:query.timezone,weekday:'short',day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'});
  const date=(value:string)=>format.format(new Date(value));
  const loading=!error && (!data || data.running);
  useEffect(()=>{
    const dialog=modal.current;
    if (!dialog) return;
    dialog.showModal();
    return ()=>dialog.close();
  },[]);
  useEffect(()=>{
    const controller=new AbortController();
    let timer:number;
    let request=query;
    async function run() {
      if (!sessionCurrent()) return;
      try {
        const next=await fetchEventHistory(request,controller.signal);
        if (controller.signal.aborted || !sessionCurrent()) return;
        if (anchor.timestamp && Date.parse(anchor.timestamp)!==Date.parse(next.anchor.timestamp)) {
          throw new Error('The reference timestamp differs');
        }
        setAnswer({query,data:next});
        if (next.running) {
          request={...request,as_of:next.as_of};
          timer=window.setTimeout(run,2000);
        }
      } catch (err) {
        if (controller.signal.aborted || !sessionCurrent()) return;
        // A poll may fail after a partial result has already been drawn.
        // Never leave its rows, totals or a revoked source picker on screen.
        jumpTo.current=null;
        setScopeOpen(false);
        if (!(err instanceof ApiResponseError) || ![400,413,422,429,503].includes(err.status)) {
          setAnswer(undefined);
        }
        if (err instanceof ApiResponseError && err.status===401) {onAuthError();return;}
        setFailure({query,message:explain(err)});
      }
    }
    timer=window.setTimeout(run,60);
    return ()=>{controller.abort();window.clearTimeout(timer);};
  },[query,onAuthError,sessionCurrent,anchor.timestamp]);
  useLayoutEffect(()=>{
    if (!data || jumpTo.current!==query) return;
    results.current?.focus({preventScroll:true});
    results.current?.scrollIntoView({block:'start'});
    jumpTo.current=null;
  },[query,data]);
  function change(options: Partial<HistoryQuery>, jump=false) {
    setScopeOpen(false);
    const next={...query,as_of:data?.as_of ?? query.as_of,...clearTime,...options};
    jumpTo.current=jump ? next : null;
    setQuery(next);
  }
  function focusSystem(id: string) {
    const sources=query.sources?.filter(source=>data?.sources.some(s=>s.system_id===id && source===s.id));
    change({systems:[id],sources:sources?.length?sources:undefined});
  }
  if (!sessionCurrent()) return null;
  const progress = data?.progress;
  return <dialog ref={modal} aria-labelledby="eh-title" className="eh-dialog"
    onCancel={e=>{e.preventDefault();close();}}>
    <div className="eh-header">
      <div><h2 id="eh-title">Event history</h2>
        <small>{system || 'Reference event'}{directory && ' · '+date(directory.anchor.timestamp)+' · '+query.timezone}</small>
      </div>
      <div className="eh-actions">
        <button type="button" className="btn btn-outline btn-sm" onClick={()=>change({as_of:undefined})}>Refresh</button>
        <button type="button" className="btn btn-outline btn-sm" aria-label="Close event history" onClick={close}>Close</button>
      </div>
    </div>
    <div className="eh-body">
      {directory && <pre className="eh-original" aria-label="Reference message">{directory.anchor.message}</pre>}
      <div className="eh-controls">
        <button type="button" className="eh-field" disabled={!directory} aria-expanded={scopeOpen}
          onClick={()=>setScopeOpen(!scopeOpen)}>
          <small>Systems &amp; sources</small>
          <span>{activeSystems || 'This system'} · {query.sources?.length?query.sources.length+' selected':'All sources'}</span>
        </button>
        <label title="Maximum character edits as a share of the longer text. Similar events may have different meanings."><small>Message match</small>
          <select aria-label="Message match" value={query.threshold} onChange={e=>change({threshold:Number(e.target.value)})}>
            {[0,5,10,15,20].map(n=><option key={n} value={n}>{n?'Up to '+n+'% changed':'Exact only'}</option>)}
          </select>
        </label>
        <label><small>Group by</small>
          <select aria-label="Group by" value={query.clock} onChange={e=>change({clock:e.target.value==='received'?'received':'event'})}>
            <option value="event">Event time</option>
            <option value="received">Arrival time</option>
          </select>
        </label>
        <label><small>Time zone</small>
          <select aria-label="Time zone" value={query.timezone} onChange={e=>change({timezone:e.target.value})}>
            {zones.map(zone=><option key={zone}>{zone}</option>)}
          </select>
        </label>
      </div>
      {scopeOpen && directory && <HistoryScope query={query} data={directory} apply={change} cancel={()=>setScopeOpen(false)}/>}
      <div className="eh-range" role="group" aria-label="Analysis period">
        {historyPeriods.map(id=>{
          const stats=data?.periods.find(r=>r.period===id);
          const short=query.clock==='event' && stats && data?.coverage_from && Date.parse(stats.from)<Date.parse(data.coverage_from);
          return <button type="button" key={id} aria-pressed={id===query.period}
            onClick={()=>change({period:id})} title={stats?'From '+date(stats.from):undefined}>
            <span>{ranges[id]}{short && <em>Limited history</em>}</span>
            <strong>{stats ? stats.total.toLocaleString()+(data?.partial?'+':'') : '—'}</strong>
            <small>{stats ? stats.exact.toLocaleString()+' exact · '+(stats.total-stats.exact).toLocaleString()+' similar':error?'Unavailable':'Counting…'}</small>
          </button>;
        })}
      </div>
      {loading && <div className="eh-status" role="status">
        <progress max="100" value={progress}/> Checking stored events{progress!=null?' · '+Math.floor(progress)+'%':'…'}
      </div>}
      {error && <div className="eh-alert" role="alert">{error}
        <button type="button" className="link-button" onClick={()=>change({as_of:undefined})}>Retry</button></div>}
      {data?.partial && <div className="eh-alert" role="status">Partial counts · {data.running?'Search is still running.':'Some history could not be checked.'}
        {typeof data.reason==='string' && ' '+data.reason}</div>}
      {data && <div className="eh-notes">
        <span>As of {date(data.as_of)} · {data.scanned.toLocaleString()} checked</span>
        <span>{data.coverage_from ? 'Earliest event dated '+date(data.coverage_from):'Coverage unknown'} · Retention may vary by system.</span>
      </div>}
      {data && <>
        <RecurrenceCharts data={data} query={query} select={filter=>change(filter,true)}/>
        <div className="eh-system-strip">
          <strong>By system</strong>
          {data.breakdown.map(s=><button type="button" key={s.system_id} title={'Focus on '+s.name+' · '+s.exact.toLocaleString()+' exact'}
            onClick={()=>focusSystem(s.system_id)}>
              {s.name} <b>{s.total.toLocaleString()}</b>
          </button>)}
          {query.systems?.length!==0 && <button type="button" className="link-button" onClick={()=>change({systems:[],sources:undefined})}>Compare all systems</button>}
        </div>
      </>}
      <section ref={results} tabIndex={-1} aria-label="Matching occurrences" className="eh-results">
        {data ? <HistoryExamples data={data} query={query} showChanges={showChanges} setChanges={setChanges}
          page={offset=>change({bucket:query.bucket,weekday:query.weekday,hour:query.hour,offset},true)}
          reset={()=>change({})}/> : loading && <div className="eh-loading">Preparing the timeline and heatmap…</div>}
      </section>
    </div>
  </dialog>;
}
