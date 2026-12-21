import { useState } from 'react';
import type { HistoryQuery, HistoryResult } from '../api';

export type Scope = Pick<HistoryQuery, 'systems' | 'sources'>;

interface Props {
  query: HistoryQuery;
  data: HistoryResult;
  apply: (scope: Scope) => void;
  cancel: () => void;
}

function toggle(list: string[], id: string) {
  return list.includes(id) ? list.filter(x=>x!==id) : [...list,id];
}

export function HistoryScope({query, data, apply, cancel}: Props) {
  const [systems,setSystems] = useState(query.systems ?? [query.system_id]);
  const [sources,setSources] = useState(query.sources ?? []);
  const [filter,setFilter] = useState('');
  const all = data.systems.map(s=>s.id);
  const available = (ids: string[]) => data.sources.filter(s=>ids.includes(s.system_id));
  const selected = systems.length ? systems : all;
  const names = new Map(data.systems.map(s=>[s.id,s.name]));
  const matches = (value: string) => value.toLowerCase().includes(filter.trim().toLowerCase());
  const scope = available(selected);
  const [mode,setMode] = useState(query.systems?.length === 0 ? 'all' :
    !query.systems || (query.systems.length === 1 && query.systems[0] === query.system_id) ? 'owner' : 'choose');
  function change(ids: string[], action: string) {
    setMode(action);
    setSystems(ids);
    const valid = new Set(available(action==='all' ? all : ids).map(s=>s.id));
    setSources(before => before.filter(id=>valid.has(id)));
  }
  const controls: Array<[string,string]> = [['owner','This system'],['all','All systems'],['choose','Choose systems']];
  const options = data.systems.filter(s=>matches(s.name));
  const visible = (mode==='choose' && !systems.length ? [] : scope).filter(s=>matches(s.name+' '+names.get(s.system_id)));
  return <section className="eh-scope" aria-label="Choose systems and sources">
    <div className="eh-modes">
      {controls.map(([id,title])=><button type="button" key={id} aria-pressed={mode===id}
        onClick={()=>change(id==='owner' ? [query.system_id] : id==='all' ? [] : selected,id)}>{title}</button>)}
      <input aria-label="Find system or source" type="search" placeholder="Find system or source" value={filter} onChange={e=>setFilter(e.target.value)}/>
    </div>
    <div className="eh-checks">
      {mode==='choose' && <fieldset>
        <legend>Systems · {systems.length} selected</legend>
        <div>{options.map(row=><label key={row.id}>
          <input type="checkbox" checked={systems.includes(row.id)}
            onChange={()=>change(toggle(systems,row.id),'choose')}/>{row.name}
        </label>)}
        {!options.length && <p>No matching systems</p>}</div>
      </fieldset>}
      <fieldset>
        <legend>Log sources · {sources.length ? sources.length+' selected' : 'All in scope'}</legend>
        <div>{visible.map(row=><label key={row.id}>
          <input type="checkbox" checked={sources.includes(row.id)}
            onChange={()=>setSources(current=>toggle(current,row.id))}/>
          <span>{row.name} <small>{names.get(row.system_id)}</small></span>
        </label>)}
        {!visible.length && <p>No saved sources here</p>}</div>
      </fieldset>
    </div>
    <div className="eh-scope-actions">
      {sources.length>0 && <button className="link-button" type="button" onClick={()=>setSources([])}>Clear sources</button>}
      <button className="btn btn-sm btn-outline" type="button" onClick={cancel}>Cancel</button>
      <button className="btn btn-sm" type="button" disabled={mode==='choose'&&!systems.length}
        onClick={()=>apply({systems:mode==='owner'?undefined:systems,sources:sources.length?sources:undefined})}>
        Apply scope
      </button>
    </div>
  </section>;
}
