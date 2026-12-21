import {isIP} from 'node:net';
import type {DependencyHint,DependencyRow} from './dependencySignals.js';

export type Source={id:string;system_id:string;selector:Record<string,unknown>;updated_at:Date|string|null};
export type Sender={system_id:string;log_source_id:string;host:string|null;program:string|null;
  source_ip:string|null;connector_id:string|null;service:string|null};
const local=(s:string|null)=>s==='127.0.0.1'||s==='::1';
const key=(s:Sender)=>JSON.stringify([s.system_id,s.log_source_id,s.host,s.source_ip,s.connector_id,s.service,s.program]);
const name=/^[a-zA-Z][a-zA-Z0-9_-]{2,62}$/;
const nonLive=/(?:^|[-_.])(?:unknown|localhost|simulation|fixture|demo|test|staging|mock|replay|unspecified)(?:[-_.]|$)/i;

// Never execute a user selector as a new regular expression. Only consider
// an explicitly pinned application on a named machine. A literal prefix is
// useful only if it resolves to a single observed process for this source.
export function hostCandidate(sources:Source[],system:string) {
  const owned=sources.filter(s=>s.system_id===system);
  if(owned.length!==1)return;
  const source=owned[0],selector=source.selector;
  if(!selector||Object.keys(selector).sort().join()!=='host,program')return;
  const host=typeof selector.host==='string'&&/^\^([a-zA-Z0-9_-]+)\$$/.exec(selector.host)?.[1];
  const program=typeof selector.program==='string'&&/^\^([a-zA-Z0-9_-]+)(\.\*)?\$$/.exec(selector.program);
  if(!host||!name.test(host)||nonLive.test(host)||!program||!name.test(program[1])||nonLive.test(program[1]))return;
  return {source,host,prefix:program[1],exact:!program[2]};
}
function address(s:Source,ip:string|null) {
  if(!ip||isIP(ip)!==4||ip==='0.0.0.0'||!s.selector||Object.keys(s.selector).length!==1)return false;
  const value=s.selector.source_ip;
  return value===ip||value==='^'+ip.replaceAll('.','\\.')+'$';
}

// A loopback address alone is never unique. The same host must also have
// a separate, stable, non-loopback OS feed and a local application feed
// owned by exactly one system. A relay, extra source or mixed host vetoes it.
export function hostPlan(system:string,sources:Source[],senders:Sender[],eligible:Set<string>) {
  const app=hostCandidate(sources,system);
  if(!app)return;
  const clients=senders.filter(e=>e.system_id===system);
  if(clients.length!==1)return;
  const client=clients[0];
  if(client.host!==app.host||client.log_source_id!==app.source.id||client.connector_id||
     !local(client.source_ip)||!client.program||!name.test(client.program)||nonLive.test(client.program)||
     client.service&&nonLive.test(client.service)||
     (app.exact?client.program!==app.prefix:!client.program.startsWith(app.prefix)))return;
  const others=senders.filter(e=>e.host?.toLowerCase()===app.host.toLowerCase()&&e.system_id!==system);
  const owner=others[0]?.system_id;
  if(!owner||!eligible.has(owner)||others.some(e=>e.system_id!==owner||e.host!==app.host||
    e.connector_id||e.program?.toLowerCase()===client.program!.toLowerCase()))return;
  const feeds=sources.filter(s=>s.system_id===owner);
  if(feeds.length!==2)return;
  const vm=feeds.find(s=>address(s,client.source_ip)),os=feeds.find(s=>s!==vm);
  if(!vm||!os)return;
  const assigned=senders.filter(e=>e.system_id===owner);
  if(assigned.some(e=>e.host!==app.host||e.connector_id||
     !(e.log_source_id===vm.id&&e.source_ip===client.source_ip||e.log_source_id===os.id&&!local(e.source_ip)&&address(os,e.source_ip))))return;
  const ips=new Set(assigned.filter(e=>e.log_source_id===os.id).map(e=>e.source_ip));
  if(ips.size!==1||!assigned.some(e=>e.log_source_id===vm.id&&e.program)||
     senders.some(e=>e.system_id!==owner&&ips.has(e.source_ip)))return;
  const osPrograms=new Set(['kernel','systemd','systemd-logind','launchd','init']);
  const runtimePrograms=new Set(['dockerd','containerd','podman','kubelet','crio']);
  const osRows=assigned.filter(e=>e.log_source_id===os.id);
  const layer=(set:Set<string>)=>osRows.filter(e=>e.program&&set.has(e.program));
  const base=layer(osPrograms),runtime=layer(runtimePrograms);
  if(!base.length||!runtime.length)return;
  return {owner,client,vm:vm.id,os:os.id,base,runtime,
    localApps:assigned.filter(e=>e.log_source_id===vm.id&&e.program&&name.test(e.program)&&!nonLive.test(e.program))};
}

export function hostingHint(plan:NonNullable<ReturnType<typeof hostPlan>>,rows:DependencyRow[]):DependencyHint|undefined {
  const at=(e:DependencyRow)=>+new Date(e.timestamp);
  const usable=rows.filter(e=>!e.blocked&&Number.isFinite(at(e))).sort((a,b)=>at(a)-at(b)||a.id.localeCompare(b.id));
  if(new Set(rows.map(e=>e.id)).size!==rows.length)return;
  const read=(sources:Sender[])=>{
    const senders=new Set(sources.map(key));
    return usable.filter(e=>senders.has(key(e)));
  };
  const channels=[plan.base,plan.runtime,plan.localApps].map(read);
  if(channels.some(c=>c.length<2||at(c.at(-1)!)-at(c[0])<120000))return;
  const client=read([plan.client]);
  const seen=new Set<string>(),buckets=new Map<number,DependencyRow>();
  for(const e of client){
    if(!e.message||seen.has(e.message))continue;
    seen.add(e.message);
    if(channels.every(c=>c.some(p=>Math.abs(at(e)-at(p))<=600_000))){
      const minute=Math.floor(at(e)/60000);
      if(!buckets.has(minute))buckets.set(minute,e);
    }
  }
  const matches=[...buckets.values()];
  if(matches.length<3||at(matches.at(-1)!)-at(matches[0])<300000)return;
  const refs=[matches[0],matches[Math.floor(matches.length/2)],matches.at(-1)!];
  return {depends_on:plan.owner,basis:'host',observations:matches.length,
    first_seen:new Date(at(matches[0])).toISOString(),last_seen:new Date(at(matches.at(-1)!)).toISOString(),
    client_refs:refs.map(e=>e.id),// Loopback activity corroborates local routing, but another application's
    // unrelated log content is not evidence for an operator to investigate.
    provider_refs:channels.slice(0,2).map(c=>{
      const distance=(e:DependencyRow)=>Math.abs(at(refs[2])-at(e));
      return c.reduce((best,e)=>distance(e)<distance(best)?e:best).id;
    })};
}
