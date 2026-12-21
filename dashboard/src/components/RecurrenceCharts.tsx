import { useState, type KeyboardEvent } from 'react';
import type { HistoryCounts, HistoryQuery, HistoryResult } from '../api';

interface Props {
  data: HistoryResult;
  query: HistoryQuery;
  select: (pick: Pick<HistoryQuery, 'bucket' | 'weekday' | 'hour'>) => void;
}

function amount(counts: HistoryCounts) {
  return counts.total.toLocaleString() + ' total · ' + counts.exact.toLocaleString() + ' exact · ' +
    (counts.total - counts.exact).toLocaleString() + ' similar';
}

function navigate(e: KeyboardEvent<HTMLButtonElement>, index: number, columns: number, total: number) {
  const directions: Record<string, number> = {
    ArrowLeft: index - 1, ArrowRight: index + 1, ArrowUp: index - columns, ArrowDown: index + columns,
    Home: index - (index % columns), End: index - (index % columns) + columns - 1,
  };
  const next = directions[e.key];
  if (typeof next !== 'number') return;
  e.preventDefault();
  const items = e.currentTarget.parentElement?.querySelectorAll('button');
  items?.[Math.max(0, Math.min(next, total - 1))]?.focus();
}

function Timeline({data, query, select}: Props) {
  const [focus, setFocus] = useState<number>();
  const [tab, setTab] = useState(0);
  const bins = data.timeline;
  if (!bins.length) return <p className="eh-muted">No timeline in this period.</p>;
  const max = bins.reduce((peak, b) => Math.max(peak, b.total), 0);
  const step = Math.max(1, Math.ceil(bins.length / 6));
  const stamp = new Intl.DateTimeFormat('en-GB', { timeZone: query.timezone, weekday:'short', day:'numeric',
    month:'short', year:'numeric', hour:'2-digit', minute:'2-digit', timeZoneName:'shortOffset' });
  const short = new Intl.DateTimeFormat('en-GB', {timeZone: query.timezone,
    ...(query.period === '24h' ? {hour:'2-digit', minute:'2-digit'} :
      query.period === '7d' ? {weekday:'short',day:'numeric'} :
      query.period === 'year' ? {month:'short',year:'2-digit'} : {day:'numeric',month:'short'})});
  const label = (b: typeof bins[number]) => stamp.format(new Date(b.start)) + ' – ' + stamp.format(new Date(b.end)) + ' · ' + amount(b);
  const selected = bins.findIndex(b => b.start === query.bucket);
  const hovered = bins[focus ?? selected];
  return <section aria-label="Recurrence timeline">
    <div className="eh-heading">
      <h3>Timeline</h3>
      <div className="eh-legend"><span>Exact</span><span>Similar</span></div>
    </div>
    <div className="eh-bars-wrap">
      <div className="eh-bars" style={{ minWidth: Math.max(320, bins.length * 10), gridTemplateColumns: 'repeat(' + bins.length + ',minmax(0,1fr))' }}>
        {bins.map((b, index) => <button type="button" key={b.start} aria-label={label(b)}
          aria-pressed={selected === index} aria-disabled={!b.total} tabIndex={index === Math.min(tab,bins.length-1) ? 0 : -1}
          onKeyDown={e => navigate(e,index,bins.length,bins.length)}
          onMouseEnter={() => setFocus(index)} onMouseLeave={() => setFocus(undefined)}
          onFocus={() => {setTab(index); setFocus(index);}} onBlur={() => setFocus(undefined)}
          onClick={() => {if (b.total) select(index === selected ? {} : {bucket:b.start});}}>
          {b.total > 0 && <span className="eh-height" style={{height: (b.total / max) * 100 + '%'}}>
            <span style={{height: (b.exact / b.total) * 100 + '%'}} />
          </span>}
          {index % step === 0 && (bins.length - index >= Math.ceil(step/2)) &&
            <small>{short.format(new Date(b.start))}</small>}
        </button>)}
      </div>
    </div>
    <p className="eh-hint">{hovered ? label(hovered) : max ? 'Peak ' + max.toLocaleString() + ' · Select a bar to inspect its events.' : 'No matching events.'}</p>
  </section>;
}

function Heatmap({query, data, select}: Props) {
  const [focus, setFocus] = useState<number>();
  const [tab, setTab] = useState(0);
  const bins = Array.from({length:168}, (): HistoryCounts => ({total:0, exact:0}));
  for (const h of data.heatmap) bins[(h.weekday-1)*24+h.hour] = h;
  const max = bins.reduce((peak,b) => Math.max(peak,b.total), 0);
  const weekdays = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
  const hour = (n: number) => String(n).padStart(2,'0');
  const label = (n: number) => weekdays[Math.floor(n/24)] + ' ' + hour(n%24) + ':00–' + hour(n%24) + ':59 · ' + amount(bins[n]);
  const selected = query.weekday != null && query.hour != null ? (query.weekday-1)*24+query.hour : -1;
  const active = focus ?? selected;
  const peak = max ? bins.findIndex(b => b.total === max) : -1;
  return <section className="eh-week" aria-label="Weekday and hour heatmap">
    <div className="eh-heading"><h3>Weekday × hour</h3>
      <div className="eh-scale" aria-hidden="true">0 {[0,1,2,3,4,5].map(n=><i key={n} data-shade={n}/>)} {max.toLocaleString()}</div>
    </div>
    <div className="eh-heat-scroll">
      <div className="eh-heat">
        <span/>
        {bins.slice(0,24).map((_,i) => <span key={i}>{hour(i)}</span>)}
        {bins.flatMap((b,i) => [
          i%24===0 && <span key={'label'+i}>{weekdays[Math.floor(i/24)]}</span>,
          <button type="button" key={'cell'+i} aria-label={label(i)}
            data-shade={b.total ? Math.ceil(5 * Math.log1p(b.total)/Math.log1p(max)) : 0}
            aria-pressed={selected===i} aria-disabled={!b.total} tabIndex={i===tab ? 0 : -1}
            onKeyDown={e => navigate(e,i,24,168)}
            onFocus={() => {setFocus(i);setTab(i);}} onBlur={() => setFocus(undefined)}
            onMouseEnter={() => setFocus(i)} onMouseLeave={() => setFocus(undefined)}
            onClick={() => {if (b.total) select(i===selected ? {} : {weekday:Math.floor(i/24)+1,hour:i%24});}}/>,
        ])}
      </div>
    </div>
    <p className="eh-hint">{active>=0 ? label(active) : peak>=0 ? 'Busiest · ' + label(peak) : 'No matching events.'}</p>
  </section>;
}

export function RecurrenceCharts(props: Props) {
  return <div className="eh-plots">
    <Timeline {...props}/>
    <Heatmap {...props}/>
  </div>;
}
