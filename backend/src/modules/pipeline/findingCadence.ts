/** Learn freshness from actual event times, independently of publication, ACK and recovery. */
export const MINUTE = 60_000;
export const DEFAULT_FRESH_MS = 30 * MINUTE;
export const MAX_FRESH_MS = 36 * 60 * MINUTE;
export const SAMPLE_LIMIT = 48;
const HOUR = 60 * MINUTE;

export type Cadence = {
  period_ms:number; fresh_ms:number; observations:number; through:string;
};
const median = (values:number[])=>{
  const ordered=values.slice().sort((a,b)=>a-b);
  const mid=Math.floor(ordered.length/2);
  return (ordered[mid]+ordered[ordered.length-1-mid])/2;
};

// Fit on prior gaps only. The last two observations must also support the
// estimate. A single burst, many retries or a new schedule is not a clock.
export function estimateCadence(times:number[], observed:number):Cadence|undefined {
  if (!Number.isFinite(observed)) return;
  const distinct=[...new Set(times.filter(Number.isFinite))].sort((a,b)=>b-a);
  if (distinct[0]!==observed) return;
  // Use the last event of a retry burst. Avoid chaining a high-rate stream
  // into what looks like regular sampling by anchoring to each adjacent gap.
  const series=distinct.filter((v,i)=>i===0 || distinct[i-1]-v>10_000).slice(0,SAMPLE_LIMIT);
  if (series.length<7 || observed-series.at(-1)!<30*MINUTE) return;
  const gaps=series.slice(1).map((t,i)=>series[i]-t);
  const train=gaps.slice(2);
  const period=median(train);
  if (period<30_000 || period>24.5*HOUR) return;
  const deviations=train.map(v=>Math.abs(v-period));
  const mad=median(deviations);
  const tolerance=Math.max(3000,period*.2);
  if (mad>period*.1 || deviations.filter(v=>v<=tolerance).length<train.length*.8 ||
      gaps.slice(0,2).some(v=>Math.abs(v-period)>tolerance)) return;
  const fresh=Math.ceil((1.5*period+2*mad)/MINUTE)*MINUTE;
  return {period_ms:Math.round(period),fresh_ms:Math.max(10*MINUTE,Math.min(MAX_FRESH_MS,fresh)),
    observations:series.length,through:new Date(observed).toISOString()};
}

export function usableCadence(c:Cadence|undefined,seen:number) {
  if (!c || !Number.isInteger(c.period_ms) || c.period_ms<30_000 || c.period_ms>24.5*HOUR ||
    !Number.isInteger(c.observations) || c.observations<7 || c.observations>SAMPLE_LIMIT ||
    Date.parse(c.through)!==seen || !Number.isInteger(c.fresh_ms) || c.fresh_ms%MINUTE ||
    c.fresh_ms<10*MINUTE || c.fresh_ms>MAX_FRESH_MS ||
    c.fresh_ms<Math.min(MAX_FRESH_MS,1.5*c.period_ms-1) || c.fresh_ms>Math.max(10*MINUTE,1.7*c.period_ms+MINUTE+1)) return;
  return c;
}

export function duration(ms:number):string {
  if (ms>=HOUR && ms%HOUR) {
    const m=Math.round(ms/MINUTE);
    return m%60 ? Math.floor(m/60)+' h '+m%60+' min' : duration(m*MINUTE);
  }
  if (ms%HOUR===0) return ms===HOUR?'1 hour':(ms/HOUR)+' hours';
  if (ms%MINUTE===0) return ms===MINUTE?'1 minute':(ms/MINUTE)+' minutes';
  const s=Math.round(ms/1000);
  if (s%60===0) return duration(s*1000);
  return s>=60?Math.floor(s/60)+' min '+s%60+' s':s+' seconds';
}
