import { useRef, useState } from 'react';

export type ToolLink = { title:string; description:string; show:boolean; open:()=>void; keywords?:string };

export function FindTools({links}:{links:ToolLink[]}) {
  const modal = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const words = query.trim().toLowerCase().split(/\s+/);
  const results = links.filter(link => link.show && words.every(word =>
    [link.title,link.description,link.keywords ?? ''].join(' ').toLowerCase().includes(word)));
  const visit = (link:ToolLink) => {
    modal.current?.close();
    link.open();
  };
  return <>
    <button type="button" className="btn btn-sm btn-outline find-tools" aria-haspopup="dialog"
      onClick={()=>{modal.current?.showModal(); input.current?.focus();}}>
      <svg width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" fill="none" aria-hidden="true">
        <circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/>
      </svg>
      Find tools
    </button>
    <dialog className="finder-dialog" ref={modal} aria-labelledby="finder-title" onClose={()=>setQuery('')}>
      <div className="finder-head"><h2 id="finder-title">Find tools</h2>
        <button type="button" className="btn btn-sm btn-outline" onClick={()=>modal.current?.close()}>Close</button>
      </div>
      <input type="search" aria-label="Search tools" ref={input} placeholder="History, sources, alerts…"
        value={query} onChange={e=>setQuery(e.target.value)}
        onKeyDown={e=>{if (e.key==='Enter' && !e.nativeEvent.isComposing && results[0]) visit(results[0]);}}/>
      <div className="finder-list" key={query}>
        {results.map(link=><button key={link.title} type="button" onClick={()=>visit(link)}>
          <span>{link.title}</span><small>{link.description}</small>
        </button>)}
        {!results.length && <p role="status">No matching tool. Try another term.</p>}
      </div>
    </dialog>
  </>;
}
