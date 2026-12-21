import {parseReasoningEffort} from '../llm/reasoning.js';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { billedUsage, OpenAiAdapter, type LlmUsageInfo } from '../llm/adapter.js';
import { resolveAiConfig, resolveTaskModels } from '../llm/aiConfig.js';
import { filterText, loadPrivacyFilterConfig } from '../llm/llmPrivacyFilter.js';
import { estimateCost } from '../llm/pricing.js';
import { customIdentity, matchCustom, parseDraft } from './customMatch.js';
import type { Sample } from './customStore.js';

export function validatedCandidate(raw:string,a:Sample,b:Sample) {
  if(raw.length>4096) return;
  let candidate;
  try {candidate=JSON.parse(raw);} catch {return;}
  if(!candidate||Object.keys(candidate).sort().join(',')!=='axis,closing,name,opening') return;
  const draft=parseDraft({...candidate,source_id:a.log_source_id,program:a.program});
  if(!draft) return;
  const left=matchCustom(draft,a.message),right=matchCustom(draft,b.message);
  if(left?.kind!=='opening'||right?.kind!=='return'||left.key!==right.key) return;
  return draft;
}

export function compatible(a:Sample,b:Sample) {
  const sender=customIdentity('preview',a,'pair');
  return +new Date(a.timestamp)<+new Date(b.timestamp) && !!sender && sender===customIdentity('preview',b,'pair')
    && a.program===b.program && a.log_source_id===b.log_source_id && a.message!==b.message;
}

export async function propose(db:Knex,a:Sample,b:Sample,notes:string) {
  if(!compatible(a,b)) return;
  const ai=await resolveAiConfig(db);
  if(!ai.apiKey) throw new Error('Provider not configured');
  const settings={...await loadPrivacyFilterConfig(db),llm_filter_enabled:true,
    filter_ipv4:true,filter_ipv6:true,filter_email:true,filter_phone:true,filter_urls:true,filter_user_paths:true,
    filter_mac_addresses:true,filter_credit_cards:true,filter_passwords:true,filter_api_keys:true,filter_usernames:true};
  const task=await resolveTaskModels(db);
  const adapter=new OpenAiAdapter({...ai,reasoningEffort:task.rag_reasoning_effort?parseReasoningEffort(task.rag_reasoning_effort):ai.reasoningEffort,model:task.rag_model?.trim()||ai.model});
  const redact=(text:string)=>filterText(text,settings);
  const payload=JSON.stringify({opening:redact(a.message),closing:redact(b.message),notes:redact(notes)});
  let usage:LlmUsageInfo|undefined;
  try {
    const response=await adapter.draftModule(payload);
    usage=response.usage;
    return validatedCandidate(response.content,a,b);
  } catch(error) {
    usage=billedUsage(error);
    throw error;
  } finally {
    if(usage) await db('llm_usage').insert({id:randomUUID(),system_id:a.system_id,run_type:'rag',model:usage.model,
      token_input:usage.token_input,token_output:usage.token_output,request_count:usage.request_count,
      cost_estimate:estimateCost(usage.token_input,usage.token_output,usage.model,usage.token_cached??0,true)});
  }
}
