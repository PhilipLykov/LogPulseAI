import type { ServiceImpact } from '../attention/serviceImpact.js';
import { type RepeatProof, aggregateReceipt, canPage, currentReceipt, impactDeliveryId, impactNotice, boundedEvidence, telegramSignal, telegramReturn } from './telegramEvidence.js';
import { attentionForAlert } from '../attention/windows.js';
import { v4 as uuidv4 } from 'uuid';
import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { logger } from '../../config/logger.js';
import { localTimestamp } from '../../config/index.js';
import { alertPercentages, deliveryDelay, sendNotification, TelegramDeliveryError, type AlertPayload } from './channels.js';
import { recurrenceOnly, unitNotice } from './unitNotice.js';
import { repeatedFailures, UNIT_LOOKBACK_MINUTES } from '../pipeline/repeatedFailures.js';
import { loadScorePolicy } from '../pipeline/systemScore.js';
import { storageExplanation } from './storageEvidence.js';
import { CRITERIA } from '../../types/index.js';

/** Dashboard base URL — used to build deep-links in notification payloads.
 *  Validated at startup: must be http/https or empty. */
const RAW_DASHBOARD_URL = (process.env.DASHBOARD_URL ?? '').trim();
const DASHBOARD_URL = RAW_DASHBOARD_URL && /^https?:\/\//i.test(RAW_DASHBOARD_URL)
  ? RAW_DASHBOARD_URL.replace(/\/+$/, '') // strip trailing slashes
  : '';

if (RAW_DASHBOARD_URL && !DASHBOARD_URL) {
  logger.warn(
    `[${localTimestamp()}] DASHBOARD_URL="${RAW_DASHBOARD_URL}" is not a valid http/https URL — deep-links in notifications will be disabled.`,
  );
}

/** Build a dashboard deep-link for a system, safely handling existing query params. */
function buildDashboardLink(systemId: string): string | undefined {
  if (!DASHBOARD_URL) return undefined;
  try {
    const url = new URL(DASHBOARD_URL);
    url.searchParams.set('system', systemId);
    return url.toString();
  } catch {
    return `${DASHBOARD_URL}?system=${systemId}`;
  }
}

interface Observation {
  rule_id: string;
  channel_id: string;
  system_id: string;
  criterion_id: number;
  effective_value: number;
  impact_score?: number;
  impact?: ServiceImpact|null;
  pending_impact?: boolean;
  manual_close?: string | null;
  max_event_score?: number;
  meta_score?: number;
  guarded?: boolean;
  trigger_config: { criterion_id?: number; min_score?: number };
  filters: { system_ids?: string[] } | null;
  notify_only_on_state_change: boolean;
  throttle_interval_seconds: number | null;
  send_recovery: boolean;
  window_end: string;
  last_firing_at: Date | null;
  state: 'firing' | 'resolved' | null;
  silenced: boolean;
  pending: boolean;
  distinctImpact?: boolean;
  telegram?: boolean;
  observed_at: Date;
  chat_ref?: string | null;
  previous_recipient?: string | null;
}

// One marker per channel. Never copy the token, raw chat or channel configuration
// into an outbox, log, or history. Keep the first pre-upgrade episode intact.
function telegramRecipient(channel: string, ref: unknown) {
  if (typeof ref !== 'string') return;
  const chat = ref.startsWith('env:') ? process.env[ref.slice(4)] : ref;
  // An unavailable reference is a transient delivery failure, not a new chat.
  if (!chat) return;
  return createHash('sha256').update(channel + ':' + chat).digest('hex');
}

/** Called with the channel row locked. Preserve watermarks and audit history.
 * A different chat starts its own episode on the next real observation. */
export async function resetTelegramRecipient(trx: Knex, channel: string): Promise<void> {
  const current = await trx('notification_channels').where({id:channel,type:'telegram'}).first('config');
  if (!current) return;
  const recipient = telegramRecipient(channel,current.config?.chat_id);
  await trx.raw(`WITH removed AS (
    DELETE FROM alert_outbox WHERE channel_id=? RETURNING id
  ) DELETE FROM app_config m USING removed d WHERE m.key='alert-followup:'||d.id`,[channel]);
  await trx('alert_state').whereIn('rule_id',
    trx('notification_rules').where({ channel_id: channel }).select('id'))
    .update({ state: 'resolved', last_firing_at: null });
  await trx.raw(`
    INSERT INTO app_config(key,value)
    VALUES (?,jsonb_build_object('recipient',?::text,'since',extract(epoch from clock_timestamp())))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `, ['alert_recipient:'+channel,recipient ?? 'unavailable']);
}

// An outstanding attempt is not evidence of delivery. Look up the last receipt
// only during a pending transition, excluding history from a previous recipient.
async function lastReceipt(trx: Knex, key: {rule_id:string; system_id:string; criterion_id:number}, channel: string) {
  return trx('alert_history as h').where({ ...key, channel_id: channel })
    .whereRaw(currentReceipt('h'))
    .orderBy('created_at','desc').orderBy('id','desc').first('state','created_at','id','severity');
}


// All criteria use the direct score for decisions, retries and replacement
// rows. Only a separately verified criterion 6 opening may use the review
// floor. Keep REAL rounding identical on older schemas without impact.
const baseScore=`CASE WHEN to_jsonb(es)->>'impact' IS NOT NULL THEN
  CASE WHEN to_jsonb(es)->'impact'->'base' BETWEEN '0'::jsonb AND '1'::jsonb
    AND es.effective_value BETWEEN 0 AND 1
    THEN least((to_jsonb(es)->'impact'->>'base')::real,es.effective_value) END
  ELSE es.effective_value END`;
const namedOpening="q.criterion_id=6 AND q.state='firing' AND substring(q.id::text,15,1)='5'";

// The alias is always supplied by our SQL. Recheck silences on retries, too.
function silenceSql(alias: 'es' | 'q'): string {
  return `EXISTS (
    SELECT 1 FROM silences s
    WHERE s.enabled AND s.starts_at <= now() AND s.ends_at > now()
      AND (s.scope @> '{"global":true}'::jsonb OR
           s.scope->'system_ids' @> jsonb_build_array(${alias}.system_id) OR
           s.scope->'rule_ids' @> jsonb_build_array(r.id))
  )`;
}

/** Decide once per newer observation, even when no notification is warranted. */
export function decideAlert(row: Observation) {
  const threshold = row.trigger_config?.min_score ?? 0.75;
  const target = row.trigger_config?.criterion_id;
  const systems = row.filters?.system_ids ?? [];
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1 ||
      (target != null && Number(target) !== row.criterion_id) ||
      !Array.isArray(systems) || (systems.length && !systems.includes(row.system_id))) return;

  const firing = row.effective_value >= threshold;
  const announced = row.state === 'firing' && row.last_firing_at !== null;
  // A change from 0.50 to 0.40 in the contextual score removes the guarded
  // floor. Retain the existing episode while its very high evidence persists.
  // No below-threshold opening, repeat message or override for other criteria.
  if (!firing && announced && row.guarded && threshold <= 0.8 &&
      (row.criterion_id === 1 || row.criterion_id === 6) &&
      (row.max_event_score ?? 0) >= Math.fround(0.9) && Math.fround(row.meta_score ?? 0) >= Math.fround(0.4)) {
    return { state: 'firing' as const, last_firing_at: row.last_firing_at, threshold, enqueue: false };
  }
  const cooled = !row.last_firing_at || new Date(row.observed_at).getTime() -
    new Date(row.last_firing_at).getTime() >= (row.throttle_interval_seconds ?? 0) * 1000;
  const repeat = (!row.notify_only_on_state_change || row.distinctImpact === true) && !row.pending && cooled;
  // Silence blocks delivery. Retain a recovery owed to a previously queued
  // opening even if no more measurements arrive after the silence expires.
  const enqueue = firing ? !row.silenced && (!announced || repeat) : announced && row.send_recovery;

  // An opening muted by a silence is eligible on the first still-high observation after it ends.
  // A low resets the episode whether or not the operator requested a recovery message.
  return {
    state: firing ? 'firing' as const : 'resolved' as const,
    last_firing_at: firing ? (enqueue ? row.observed_at : row.last_firing_at) : null,
    threshold,
    enqueue,
  };
}

/**
 * Advance the watermark and enqueue atomically. Serialize only observations of the
 * same system (including the first observation, which has no alert_state row yet).
 * Keep all outbound HTTP outside the lock and outside the database transaction.
 */
export async function evaluateAlerts(db: Knex, windowId: string): Promise<number> {
  if (!windowId) return 0;

  const queued = await db.transaction(async (trx) => {
    const owner = await trx('windows as w')
      .join('monitored_systems as m', 'm.id', 'w.system_id')
      .where('w.id', windowId)
      .forNoKeyUpdate('m')
      .first('m.id',trx.raw(`(to_jsonb(m)->>'event_source'='postgresql'
        AND to_jsonb(w)->>'trigger'='time' AND to_regclass('public.attention_windows') IS NOT NULL) AS evidence`));
    if (!owner) return false;

    const attention = await attentionForAlert(trx,windowId,owner.id);
    // Compare timestamps in PostgreSQL to retain microsecond precision. A missing
    // criterion, invalid score or different owner never constitutes a recovery.
    const { rows } = await trx.raw<{ rows: Observation[] }>(`
      SELECT r.id AS rule_id, r.channel_id, r.trigger_config, r.filters,
             r.notify_only_on_state_change, r.throttle_interval_seconds,
             c.type='telegram' AS telegram,
             r.send_recovery AND r.enabled AND c.enabled AS send_recovery,
             CASE WHEN c.type='telegram' THEN c.config->>'chat_id' END AS chat_ref,
             binding.value->>'recipient' AS previous_recipient,
             es.system_id, es.criterion_id, ${baseScore} AS effective_value, es.max_event_score, es.meta_score,
             es.effective_value AS impact_score, to_jsonb(es)->'impact' AS impact,
             es.criterion_id=6 AND EXISTS (SELECT FROM alert_outbox q WHERE q.rule_id=r.id
               AND q.system_id=es.system_id AND ${namedOpening}) AS pending_impact,
             w.to_ts::text AS window_end, now() AS observed_at,
             CASE WHEN marker.value->'since' BETWEEN to_jsonb(extract(epoch FROM coalesce((to_jsonb(w)->>'from_ts')::timestamptz,w.to_ts)-interval '${UNIT_LOOKBACK_MINUTES} minutes'))
                 AND to_jsonb(extract(epoch FROM w.to_ts))
               THEN to_timestamp((marker.value->>'since')::double precision)::text END AS manual_close,
             a.state, a.last_firing_at, (NOT r.enabled OR NOT c.enabled OR ${silenceSql('es')}) AS silenced,
             EXISTS (SELECT 1 FROM alert_outbox q WHERE q.rule_id = r.id
                     AND q.system_id = es.system_id AND q.criterion_id = es.criterion_id) AS pending
      FROM windows w
      JOIN effective_scores es ON es.window_id = w.id AND es.system_id = w.system_id
      CROSS JOIN notification_rules r
      JOIN notification_channels c ON c.id = r.channel_id
      LEFT JOIN app_config binding ON binding.key='alert_recipient:'||c.id
      LEFT JOIN app_config marker ON marker.key='alert-followup:closed:'||r.id||':'||es.system_id||':'||es.criterion_id
      LEFT JOIN alert_state a ON a.rule_id = r.id AND a.system_id = es.system_id
                             AND a.criterion_id = es.criterion_id
      WHERE w.id = ? AND w.system_id = ? AND r.trigger_type = 'threshold'
        AND ((r.enabled AND c.enabled) OR (a.state='firing' AND EXISTS (
          SELECT 1 FROM alert_outbox q WHERE q.rule_id=r.id AND q.system_id=es.system_id
            AND q.criterion_id=es.criterion_id)))
        AND es.effective_value BETWEEN 0 AND 1
        AND (a.observed_until IS NULL OR a.observed_until < w.to_ts)
      ORDER BY r.id, es.criterion_id FOR SHARE OF r,c
    `, [windowId, owner.id]);

    if (!rows.length) return false;
    const guarded = (await loadScorePolicy(trx)).mode === 'guarded';
    const updates = [];
    // Rules on the same axis can have different operator closure times.
    const signals=new Map<string,Awaited<ReturnType<typeof telegramSignal>>>();
    const deliveries = [];
    const contexts:{key:string;value:{opening_ids:string[]}|{repeat:RepeatProof}}[]=[];
    const bound = new Set<string>();
    for (const row of rows) {
      const key = { rule_id: row.rule_id, system_id: row.system_id, criterion_id: row.criterion_id };
      const recipient = telegramRecipient(row.channel_id,row.chat_ref);
      if (recipient && recipient !== row.previous_recipient) {
        if (!bound.has(row.channel_id)) {
          if (row.previous_recipient) await resetTelegramRecipient(trx, row.channel_id);
          else await trx('app_config').insert({key:'alert_recipient:'+row.channel_id,
            value:{recipient}}).onConflict('key').ignore();
          bound.add(row.channel_id);
        }
        if (row.previous_recipient) {
          row.state='resolved';
          row.last_firing_at=null;
          row.pending=false;
        }
      }
      if (row.effective_value==null) continue;
      let retain = guarded;
      let unconfirmed = false;
      const receipt = row.state==='firing' && (row.pending || row.criterion_id===6 && row.last_firing_at)
        ? await lastReceipt(trx,key,row.channel_id) : undefined;
      const aggregateEpisode=row.pending_impact || aggregateReceipt(row.criterion_id,receipt?.id);
      if (row.pending && row.state === 'firing') {
        if (!row.last_firing_at && receipt?.state === 'firing') {
          // The timer may not have reconciled a muted low followed by a
          // muted high. Never remove an attempted or in-flight transition.
          const cancelled = await trx('alert_outbox as q').where(key)
            .where({state:'resolved',attempts:0})
            .whereRaw(`NOT EXISTS (SELECT 1 FROM alert_outbox peer
              WHERE peer.rule_id=q.rule_id AND peer.system_id=q.system_id
                AND peer.criterion_id=q.criterion_id AND peer.id<>q.id)`).del();
          if (cancelled) row.last_firing_at = receipt.created_at;
        }
        if (receipt?.state !== 'firing') {
          retain=false;
          unconfirmed = !!row.last_firing_at;
        }
      }
      // Hold only a fully explained, non-critical opening. An independent
      // high summary, missing evidence or an already active alarm wins.
      const limit = row.trigger_config?.min_score ?? 0.75;
      // Do not re-arm a repeated-only threshold from observations that
      // the operator already closed. An independently high event or
      // assessment remains eligible immediately, on every channel.
      let priorEpisode=false;
      if(guarded && row.manual_close && owner.evidence && !row.last_firing_at && !row.pending &&
        (row.criterion_id===1||row.criterion_id===6) && row.effective_value>=limit &&
        row.meta_score!=null && row.meta_score<limit && row.max_event_score!=null &&
        Math.fround(row.max_event_score)<Math.fround(limit)) {
        const fresh=await repeatedFailures(trx,windowId,row.manual_close);
        priorEpisode=row.criterion_id===1 ? !fresh.repeatedPort : !fresh.repeatedUnit && !fresh.confirmedImpact;
      }
      const held = priorEpisode || !row.last_firing_at && !row.pending && attention.quiet.has(row.criterion_id)
        && limit>=0.65 && row.meta_score!=null && row.meta_score<limit
        && row.max_event_score!=null && row.max_event_score<Math.fround(0.9);
      const guardedTelegram=guarded && row.telegram && owner.evidence;
      const distinctImpact = attention.openings.get(row.criterion_id)?.some(i=>i.data.peak>=limit && (
        i.data.strong && (!!i.data.impact || ['write_blocked','service_unavailable','quorum_lost','capacity_deadline'].includes(i.kind))
        // Holding an unreturned incident must not hide an independent
        // outage, security finding or critical symptom from another sender.
        || guardedTelegram && (i.data.strong || i.kind==='availability' || i.data.mode==='important')
      ));
      const aggregate = row.criterion_id===6 && guarded && owner.evidence && row.impact &&
        row.effective_value<limit && row.impact_score!=null && row.impact_score>=limit &&
        canPage(row.impact,row.impact_score,row.window_end,row.observed_at) ? row.impact : undefined;
      if(aggregate) {
        // One notification per episode, even when ordinary reminders are enabled.
        row.effective_value=row.impact_score!;
        row.notify_only_on_state_change=true;
      } else if(aggregateEpisode && !row.pending && row.effective_value>=limit) {
        // A named aggregate receipt cannot silence an independent direct high.
        row.last_firing_at=null;
      }
      // If a new, independently proven loss arrives during a task's
      // cooldown, give it the slot. Never replace an attempted request.
      // Without a receipt the task remains eligible at its next observation.
      const independent=guardedTelegram && distinctImpact && !aggregate && !row.silenced && !held
        ? (attention.openings.get(row.criterion_id)??[]).filter(i=>
          i.level==='action' && i.state==='open' && !i.parent_id && i.data.peak>=limit && i.data.strong &&
          (i.data.impact||['write_blocked','service_unavailable','quorum_lost','capacity_deadline'].includes(i.kind))
        ).map(i=>i.id) : [];
      if(row.pending && row.criterion_id===6 && row.effective_value>=limit && independent.length) {
        const removed=await trx.raw(`
          WITH retired AS (
            DELETE FROM alert_outbox q USING app_config c
            WHERE q.rule_id=? AND q.channel_id=? AND q.system_id=? AND q.criterion_id=6
              AND q.attempts=0 AND q.state='firing' AND c.key='alert-followup:'||q.id
              AND jsonb_typeof(c.value->'repeat'->'unitIds')='array'
              AND NOT EXISTS (SELECT FROM alert_outbox p WHERE p.rule_id=q.rule_id
                AND p.system_id=q.system_id AND p.criterion_id=6 AND p.id<>q.id)
            RETURNING c.key
          ) DELETE FROM app_config c USING retired r WHERE c.key=r.key RETURNING c.key
        `,[row.rule_id,row.channel_id,row.system_id]);
        if(removed.rows.length) {
          row.pending=false;
          row.last_firing_at=receipt?.state==='firing' ? receipt.created_at : null;
          unconfirmed=false;
        }
      }
      // A task warning must not absorb a new critical event or assessment
      // whose impact is independent of the recurrence floor.
      if(guardedTelegram && !aggregate && !row.silenced && !row.pending && receipt?.state==='firing' &&
         receipt.severity==='high' && row.criterion_id===6 && limit>=.75 &&
         row.effective_value>=limit && !distinctImpact &&
         (row.effective_value>=.9 || Math.fround(row.max_event_score??0)>=Math.fround(.9) ||
          Math.fround(row.meta_score??0)>=Math.fround(.9))) row.last_firing_at=null;
      let next = decideAlert({ ...row, silenced:row.silenced || held, guarded: retain,
        distinctImpact:aggregate ? false : distinctImpact });
      if (!next) continue;
      // The aggregate is evidence for one period. A lower score or an unrelated
      // incident return never authorizes a recovery for that period.
      if (aggregateEpisode && next.state==='resolved') next={...next,enqueue:false};
      // A follow-up may be promoted to an opening if ACK revokes the
      // outstanding retry. A weak replacement must pass its own checks.
      let repeat:RepeatProof|undefined;
      let followup=!aggregate && unconfirmed && !row.silenced && next.state==='firing' && !next.enqueue;
      let unitDue:Date|undefined;
      // Review-only recurrences have no action opening. Check the actual
      // generation even when a different incident already owns this axis.
      const series=guardedTelegram && !aggregate && !distinctImpact && !row.silenced && !held &&
        next.state==='firing' && row.criterion_id===6 && row.notify_only_on_state_change &&
        limit>=.75 && row.effective_value>=limit &&
        recurrenceOnly(row.effective_value,row.max_event_score,row.meta_score,limit);
      if (series && (!row.pending || followup)) {
        let signal:Awaited<ReturnType<typeof unitNotice>>|undefined;
        try {
          signal=await boundedEvidence(trx,sub=>unitNotice(sub,windowId,{...key,channel_id:row.channel_id},
            row.manual_close??null));
        } catch {
          logger.warn('Task recurrence could not be verified. Keeping the previous episode.');
        }
        repeat=signal?.repeat;
        if (!repeat) {
          followup=false;
          next={...next,enqueue:false,last_firing_at:row.last_firing_at};
        } else if (!row.pending) {
          const deadline=row.last_firing_at && new Date(+new Date(row.last_firing_at)+(row.throttle_interval_seconds??0)*1000);
          if (deadline && deadline>row.observed_at) unitDue=deadline;
          next={...next,enqueue:true,last_firing_at:row.observed_at};
        }
      } else if ((next.enqueue || followup || (next.state==='resolved' && row.state==='firing' &&
          row.last_firing_at && row.notify_only_on_state_change)) && guardedTelegram && !aggregate) {
        if (next.state==='firing' && row.notify_only_on_state_change && [2,4,6].includes(row.criterion_id)
            && limit>=.75 && row.effective_value<.9 && (row.max_event_score??0)<Math.fround(.9)
            && (row.meta_score??0)<Math.fround(.9) && !distinctImpact) {
          // A lone symptom remains visible in the incident board. A subsequent
          // independent observation can confirm it without keeping a paid job.
          const cacheKey=JSON.stringify([row.criterion_id,row.manual_close]);
          let signal=signals.get(cacheKey);
          if (!signal) {
            try {
              signal=await boundedEvidence(trx,sub=>telegramSignal(sub,windowId,owner.id,row.criterion_id,
                false,undefined,{after:row.manual_close}));
            } catch {
              logger.warn('Telegram corroboration unavailable. Retaining threshold decision.');
              signal={confirmation:'incomplete'};
            }
            signals.set(cacheKey,signal);
          }
          repeat=signal.repeat;
          if (signal.confirmation==='unconfirmed') {
            followup=false;
            next={...next,enqueue:false,last_firing_at:row.last_firing_at};
          }
        } else if (next.state==='resolved') {
          let outcome:'matched'|'silent'|'active'='silent';
          try {
            outcome=await boundedEvidence(trx,sub=>telegramReturn(sub,windowId,{...key,channel_id:row.channel_id}));
          } catch {
            // A failed query cannot reset an acknowledged delivery and
            // turn the same ongoing condition into another opening.
            outcome='active';
            logger.warn('Telegram return evidence unavailable. Keeping the delivered episode.');
          }
          if (outcome==='active' && !unconfirmed) next={...next,enqueue:false,state:'firing',last_firing_at:row.last_firing_at};
          else if (outcome!=='matched') next={...next,enqueue:false};
        }
      }
      if (followup) {
        // A retry still owns the original idempotency key. Remember just the
        // latest eligible window in case ACK later invalidates that opening.
        // A watermark alone cannot tell us if this high was muted.
        await trx.raw(`
          INSERT INTO app_config(key,value)
          SELECT 'alert-followup:'||q.id,?::jsonb
          FROM alert_outbox q
          WHERE q.rule_id=? AND q.system_id=? AND q.criterion_id=? AND q.channel_id=?
            AND q.state='firing' AND q.threshold=? AND q.window_end<?::timestamptz
            AND NOT EXISTS (SELECT FROM alert_outbox peer
              WHERE peer.rule_id=q.rule_id AND peer.system_id=q.system_id
                AND peer.criterion_id=q.criterion_id AND peer.id<>q.id)
          ON CONFLICT(key) DO UPDATE SET value=CASE
            WHEN app_config.value->'repeat' IS NOT NULL THEN
              jsonb_build_object('repeat',app_config.value->'repeat') ||
              CASE WHEN jsonb_typeof(excluded.value)='string'
                THEN jsonb_build_object('successor',excluded.value) ELSE excluded.value END
            ELSE excluded.value END
            WHERE jsonb_typeof(app_config.value)='string' OR app_config.value->'successor' IS NOT NULL
              OR app_config.value->'repeat' IS NOT NULL
        `,[JSON.stringify(repeat?{successor:windowId,next_repeat:repeat}:windowId),
          row.rule_id,row.system_id,row.criterion_id,row.channel_id,next.threshold,row.window_end]);
      }
      updates.push({ ...key, observed_until: row.window_end, state: next.state, last_firing_at: next.last_firing_at });
      // An independent action may land just inside the previous cause's
      // cooldown. It has exactly one opening window. Retain it until the
      // deadline instead of hoping the same opening will appear again.
      if(!next.enqueue && next.state==='firing' && row.state==='firing' && row.last_firing_at &&
        guardedTelegram && !aggregate && distinctImpact && !row.pending && !row.silenced && !held) {
        const due=new Date(+new Date(row.last_firing_at)+(row.throttle_interval_seconds??0)*1000);
        const ids=independent;
        if(ids.length && +due>+new Date(row.observed_at)) {
          const id=uuidv4();
          contexts.push({key:'alert-followup:'+id,value:{opening_ids:ids}});
          deliveries.push({...key,id,due_at:due,channel_id:row.channel_id,window_id:windowId,window_end:row.window_end,
            state:'firing',score:row.effective_value,threshold:next.threshold});
        }
      }
      if (next.enqueue) {
        const id=aggregate?impactDeliveryId({...key,channel_id:row.channel_id},windowId,aggregate.fingerprint):uuidv4();
        if (repeat) contexts.push({key:'alert-followup:'+id,value:{repeat}});
        deliveries.push({
          ...key, id, ...(unitDue ? {due_at:unitDue}:{}),
          channel_id: row.channel_id, window_id: windowId, window_end: row.window_end,
          state: next.state, score: row.effective_value, threshold: next.threshold,
        });
      }
    }

    if (updates.length) {
      await trx('alert_state').insert(updates).onConflict(['rule_id', 'system_id', 'criterion_id'])
        .merge(['observed_until', 'state', 'last_firing_at']);
    }
    if (deliveries.length) await trx('alert_outbox').insert(deliveries);
    if (contexts.length) await trx('app_config').insert(contexts);
    return deliveries.length > 0;
  });
  // Previously queued deliveries already have an independent retry timer.
  return queued ? drainAlertOutbox(db) : 0;
}

interface Delivery {
  id: string;
  rule_id: string;
  evidence: boolean;
  guarded: boolean;
  channel_id: string;
  recipient: string | null;
  window_id: string | null;
  attempts: number;
  state: 'firing' | 'resolved';
  system_id: string;
  criterion_id: number;
  score: number;
  checked_score: number;
  opening_ids?: string[] | null;
  repeat_proof?: RepeatProof | null;
  checked_threshold: number;
  impact?: ServiceImpact|null;
  threshold: number;
  window_end: Date;
  channel_type: string;
  channel_config: Record<string, unknown>;
  system_name: string;
}

type Claim = (Delivery & { retired: false }) | { retired: true };

async function claimDelivery(db: Knex,revoke?:Pick<Delivery,'id'|'attempts'>): Promise<Claim | undefined> {
  // Lease one row at a time. A delayed opening blocks only its own subsequent
  // transitions. A crashed worker's lease expires without a separate repair job.
  // Reconcile only a due head. A send already in progress must first close
  // its lease (or expire) so a successful opening can reach history.
  const mode = process.env.LOGPULSE_SCORE_MODE;
  const { rows } = await db.raw<{ rows: Claim[] }>(`
    WITH claim AS (
      SELECT q.*, a.state AS current_state, a.last_firing_at, a.observed_until,
             binding.value->>'recipient' AS recipient, checked.score AS checked_score,
             context.value->'opening_ids' AS opening_ids,
             context.value->'repeat' AS repeat_proof,
             CASE WHEN limits.active BETWEEN '0'::jsonb AND '1'::jsonb
               THEN greatest(q.threshold,limits.active::text::double precision) END AS checked_threshold,
             to_jsonb(es)->'impact' AS impact,
             (c.type='telegram' AND to_jsonb(m)->>'event_source'='postgresql'
               AND to_regclass('public.attention_windows') IS NOT NULL AND EXISTS (
                 SELECT 1 FROM windows w WHERE w.id=q.window_id AND w.system_id=q.system_id
                   AND to_jsonb(w)->>'trigger'='time')) AS evidence,
             policy.guarded,
             -- A queued low can disappear after Reopen or recalculation. Require
             -- the same measurement below both limits. Compare decimal values
             -- as read by the evaluator: a double threshold can sit between REALs.
             (q.state='resolved' AND (
                checked.score IS NULL OR checked.score NOT BETWEEN 0 AND 1
                OR to_jsonb(checked.score) >= to_jsonb(q.threshold)
                OR to_jsonb(checked.score) >= limits.active
                -- Mirror decideAlert's hold after a guarded score change.
                OR (es.criterion_id IN (1,6) AND es.max_event_score >= 0.9::real
                  AND es.meta_score >= 0.4::real AND limits.active <= '0.8'::jsonb
                  AND policy.guarded)
             )) AS revoked_drop,
             ${revoke?'TRUE OR ':''}limits.active NOT BETWEEN '0'::jsonb AND '1'::jsonb OR
             (r.filters->'system_ids' IS NOT NULL AND r.filters->'system_ids' <> '[]'::jsonb
               AND NOT (r.filters->'system_ids' @> jsonb_build_array(q.system_id))) OR
             (r.trigger_config->>'criterion_id' IS NOT NULL
               AND r.trigger_config->>'criterion_id' <> q.criterion_id::text) OR
             (q.state='resolved' AND NOT r.send_recovery) OR
             (${namedOpening} AND (policy.guarded IS NOT TRUE OR a.observed_until>q.window_end
                OR now()-q.window_end>interval '5 minutes' OR to_jsonb(es)->>'impact' IS NULL)) OR
             (q.state='firing' AND (
                checked.score IS NULL OR checked.score NOT BETWEEN 0 AND 1
                OR to_jsonb(checked.score) < to_jsonb(q.threshold)
                OR to_jsonb(checked.score) < limits.active
             )) AS obsolete,
             c.type AS channel_type, c.config AS channel_config, m.name AS system_name
      FROM alert_outbox q
      JOIN alert_state a USING (rule_id,system_id,criterion_id)
      JOIN notification_rules r ON r.id = q.rule_id AND r.enabled AND r.channel_id = q.channel_id
      CROSS JOIN LATERAL (
        SELECT coalesce(nullif(r.trigger_config->'min_score','null'::jsonb),'0.75'::jsonb) AS active
      ) limits
      CROSS JOIN LATERAL (
        SELECT coalesce(?::text,(SELECT value->>'effective_score_mode'
                FROM app_config WHERE key='pipeline_config'),'blend')='guarded' AS guarded
      ) policy
      LEFT JOIN effective_scores es ON es.window_id=q.window_id
        AND es.system_id=q.system_id AND es.criterion_id=q.criterion_id
      CROSS JOIN LATERAL (
        SELECT CASE WHEN ${namedOpening} THEN es.effective_value ELSE ${baseScore} END AS score
      ) checked
      JOIN notification_channels c ON c.id = q.channel_id AND c.enabled
      LEFT JOIN app_config binding ON binding.key='alert_recipient:'||c.id
      LEFT JOIN app_config context ON context.key='alert-followup:'||q.id
      JOIN monitored_systems m ON m.id = q.system_id
      WHERE ${revoke?"q.id=? AND q.attempts=? AND q.state='firing' AND context.value->'repeat' IS NOT NULL":"q.due_at <= now()"}
        AND NOT ${silenceSql('q')}
        -- A retry can still see a pre-ACK maximum while scoring is
        -- incomplete. Leave this head untouched until the recorded range
        -- is refreshed. Include the same lookback as repeatedFailuresSQL.
        AND NOT EXISTS (
          SELECT FROM app_config pending
          JOIN windows target ON target.id=q.window_id AND target.system_id=q.system_id
          WHERE pending.key='ack-recalc:'||q.system_id::text
            AND target.to_ts>(pending.value->>'lo')::timestamptz
            AND target.from_ts<=(pending.value->>'hi')::timestamptz+interval '${UNIT_LOOKBACK_MINUTES} minutes'
        )
        AND NOT EXISTS (SELECT 1 FROM app_config pause
           WHERE pause.key='alert_retry:'||q.channel_id
             AND pause.value->'until' > to_jsonb(extract(epoch from now())))
        AND NOT EXISTS (
          SELECT 1 FROM alert_outbox earlier
          WHERE earlier.rule_id = q.rule_id AND earlier.system_id = q.system_id
            AND earlier.criterion_id = q.criterion_id AND earlier.window_end < q.window_end
        )
      ORDER BY q.due_at, q.window_end, q.criterion_id
      LIMIT 1 FOR UPDATE OF q SKIP LOCKED FOR NO KEY UPDATE OF m SKIP LOCKED
    ), decision AS (
      SELECT q.*, successor.id AS next_id,
        q.obsolete OR q.revoked_drop OR CASE WHEN q.state='firing' THEN
          -- Repeats cannot queue while pending. A successor therefore
          -- means this episode ended, even if the next episode is high.
          q.current_state='resolved' OR q.last_firing_at IS NULL OR successor.id IS NOT NULL
        ELSE
          -- A high seen only under silence superseded the muted low.
          -- Otherwise preserve recovery -> opening delivery order.
          q.current_state='firing' AND q.last_firing_at IS NULL AND successor.id IS NULL
        END AS retired
      FROM claim q
      LEFT JOIN LATERAL (
        SELECT later.id FROM alert_outbox later
        WHERE later.rule_id=q.rule_id AND later.system_id=q.system_id
          AND later.criterion_id=q.criterion_id AND later.window_end>q.window_end
        ORDER BY later.window_end LIMIT 1
      ) successor ON true
    ), cancelled AS (
      DELETE FROM alert_outbox q USING decision d
      WHERE q.id=d.id AND d.retired
      RETURNING q.*, d.next_id, d.obsolete, d.revoked_drop, d.observed_until, d.current_state
    ), followup AS (
      DELETE FROM app_config m USING cancelled old
      WHERE m.key='alert-followup:'||old.id RETURNING old.id,m.value
    ), recipient AS (
      SELECT old.*, h.state AS delivered, h.created_at AS delivered_at
      FROM cancelled old LEFT JOIN LATERAL (
        SELECT state, created_at FROM alert_history
        WHERE rule_id=old.rule_id AND system_id=old.system_id
          AND criterion_id=old.criterion_id AND channel_id=old.channel_id
          AND ${currentReceipt('alert_history')}
        ORDER BY created_at DESC, id DESC LIMIT 1
      ) h ON true
    ), fresh_opening AS (
      -- Only replace a rejected, now obsolete opening. Give the new window
      -- its own key and re-run normal delivery checks, including ACK waits.
      INSERT INTO alert_outbox(id,rule_id,system_id,criterion_id,channel_id,window_id,window_end,state,score,threshold)
      SELECT gen_random_uuid(),old.rule_id,old.system_id,old.criterion_id,old.channel_id,
             w.id,w.to_ts,'firing',(${baseScore})::text::double precision,old.threshold
      FROM recipient old JOIN followup f ON f.id=old.id
      JOIN windows w ON w.system_id=old.system_id AND w.to_ts=old.observed_until AND to_jsonb(w.id)=coalesce(f.value->'successor',f.value)
      JOIN effective_scores es ON es.window_id=w.id AND es.system_id=w.system_id AND es.criterion_id=old.criterion_id
      WHERE old.state='firing' AND old.obsolete AND old.next_id IS NULL AND old.current_state='firing'
        AND old.delivered IS DISTINCT FROM 'firing' AND old.observed_until>old.window_end
        AND to_jsonb(w)->>'trigger'='time' AND (${baseScore}) BETWEEN 0 AND 1
        AND to_jsonb((${baseScore}))>=to_jsonb(old.threshold)
      RETURNING id
    ), fresh_context AS (
      -- A replacement must keep its own corroboration requirement.
      INSERT INTO app_config(key,value)
      SELECT 'alert-followup:'||n.id,jsonb_build_object('repeat',f.value->'next_repeat')
      FROM fresh_opening n CROSS JOIN followup f
      WHERE jsonb_typeof(f.value->'next_repeat')='object'
    ), revoked AS (
      SELECT * FROM recipient
      WHERE revoked_drop AND NOT obsolete AND delivered='firing'
    ), duplicate AS (
      -- Only the immediately paired, unattempted reopening is redundant.
      -- A subsequent real low still belongs to the original opening.
      DELETE FROM alert_outbox high USING revoked old
      WHERE high.id=old.next_id AND high.channel_id=old.channel_id
        AND high.state='firing' AND high.attempts=0
      RETURNING high.id,high.window_end
    ), cleared_duplicate AS (
      DELETE FROM app_config m USING duplicate d
      WHERE m.key='alert-followup:'||d.id
    ), replacement AS (
      -- A second low while waiting did not enqueue another notification.
      -- Use only an unambiguous observation at the exact latest watermark.
      -- Give it its own id and recheck it as a fresh head before delivery.
      INSERT INTO alert_outbox(id,rule_id,system_id,criterion_id,channel_id,window_id,window_end,state,score,threshold)
      SELECT gen_random_uuid(),old.rule_id,old.system_id,old.criterion_id,old.channel_id,
             w.id,w.to_ts,'resolved',(${baseScore})::text::double precision,old.threshold
      FROM revoked old
      JOIN windows w ON w.system_id=old.system_id AND w.to_ts=old.observed_until
      JOIN effective_scores es ON es.window_id=w.id AND es.system_id=w.system_id AND es.criterion_id=old.criterion_id
      WHERE old.next_id IS NULL AND old.current_state='resolved' AND old.observed_until>old.window_end
        AND to_jsonb(w)->>'trigger'='time'
        AND (${baseScore}) BETWEEN 0 AND 1 AND to_jsonb((${baseScore}))<to_jsonb(old.threshold)
        AND NOT EXISTS (SELECT 1 FROM windows peer
          WHERE peer.system_id=w.system_id AND peer.to_ts=w.to_ts AND peer.id<>w.id)
      RETURNING id
    ), restore_episode AS (
      SELECT old.id FROM revoked old
      WHERE (old.next_id IS NULL AND NOT EXISTS (SELECT 1 FROM replacement))
         OR (old.current_state='firing' AND EXISTS (
              SELECT 1 FROM duplicate d WHERE NOT EXISTS (
                SELECT 1 FROM alert_outbox later
                WHERE later.rule_id=old.rule_id AND later.system_id=old.system_id
                  AND later.criterion_id=old.criterion_id AND later.window_end>d.window_end)))
    ), continued AS (
      -- No recovery was sent between the two highs. Preserve the confirmed
      -- opening so a later real low can close it, without a duplicate high.
      UPDATE alert_state a SET state='firing',
        last_firing_at=CASE WHEN old.delivered='firing' THEN old.delivered_at END
      FROM recipient old
      WHERE a.rule_id=old.rule_id AND a.system_id=old.system_id AND a.criterion_id=old.criterion_id
        AND ((a.state='firing' AND old.next_id IS NULL
          AND ((old.state='resolved' AND old.delivered='firing' AND a.last_firing_at IS NULL)
            OR (old.state='firing' AND old.obsolete AND NOT EXISTS (SELECT FROM fresh_opening))))
          OR old.id IN (SELECT id FROM restore_episode))
    ), orphan AS (
      -- A timeout is not a receipt. Cancel only the directly paired low
      -- if this recipient has no confirmed opening. A failed reminder
      -- must leave the recovery of a successfully delivered opening intact.
      DELETE FROM alert_outbox low USING recipient old
      WHERE old.state='firing' AND low.id=old.next_id AND low.state='resolved'
        AND low.attempts=0 AND low.channel_id=old.channel_id
        AND old.delivered IS DISTINCT FROM 'firing'
    ), leased AS (
      UPDATE alert_outbox q SET due_at = now() + interval '60 seconds', attempts = q.attempts + 1
      FROM decision d WHERE q.id=d.id AND NOT d.retired
      RETURNING q.*
    )
    SELECT l.*, d.retired, d.channel_type, d.channel_config, d.system_name, d.recipient, d.checked_score, d.evidence, d.guarded, d.impact, d.opening_ids, d.repeat_proof, d.checked_threshold
    FROM decision d LEFT JOIN leased l ON l.id=d.id WHERE d.retired OR l.id IS NOT NULL
  `, [mode === 'blend' || mode === 'guarded' ? mode : null,...(revoke?[revoke.id,revoke.attempts]:[])]);
  return rows[0];
}

// A named opening that lost its evidence is not a receipt. Retire just
// this lease and leave the next independently verified high eligible.
async function withdrawImpact(db:Knex,item:Delivery) {
  await db.transaction(async t=>{
    await t('monitored_systems').where({id:item.system_id}).forNoKeyUpdate().first('id');
    const key={rule_id:item.rule_id,system_id:item.system_id,criterion_id:item.criterion_id};
    if(!await t('alert_outbox').where({id:item.id,attempts:item.attempts}).del()) return;
    await t('app_config').where({key:'alert-followup:'+item.id}).del();
    if(await t('alert_outbox').where(key).first('id')) return;
    const last=await lastReceipt(t,key,item.channel_id);
    await t('alert_state').where({...key,state:'firing'}).update({
      last_firing_at:last?.state==='firing'?last.created_at:null,
    });
  });
}

/**
 * Call on a periodic tick even when no new windows are available.
 * Network delivery is at least once. Webhooks receive a stable idempotency key.
 * A crash between provider acceptance and DB confirmation can repeat an external send.
 */
export async function drainAlertOutbox(db: Knex): Promise<number> {
  let sent = 0;
  // Avoid twelve consecutive network timeouts blocking a pipeline tick.
  const deadline = Date.now() + 5_000;
  for (let i = 0; i < 12 && Date.now() < deadline; i++) {
    const item = await claimDelivery(db);
    if (!item) break;
    if (item.retired) continue;
    // Covers out-of-band channel edits and changed env: references after a
    // restart. Recheck under lock so an old lease cannot erase newer data.
    if (item.channel_type === 'telegram') {
      const current = telegramRecipient(item.channel_id,item.channel_config?.chat_id);
      if (current && item.recipient && current !== item.recipient) {
        await db.transaction(async trx => {
          const channel = await trx('notification_channels').where({id:item.channel_id}).forUpdate().first('config');
          const lease = await trx('alert_outbox').where({id:item.id,attempts:item.attempts}).forUpdate().first('id');
          if (lease && channel && telegramRecipient(item.channel_id,channel.config?.chat_id) === current) {
            await resetTelegramRecipient(trx,item.channel_id);
          }
        });
        continue;
      }
    }
    const firing = item.state === 'firing';
    // Telegram reports the current evidence from the lease snapshot. Do not
    // rewrite a webhook body already associated with an idempotency key.
    const score = item.channel_type === 'telegram' ? item.checked_score : item.score;
    let deferredSignal:Awaited<ReturnType<typeof telegramSignal>>|undefined;
    if (item.repeat_proof) {
      // A rejected request or channel pause may outlive an ACK, exclusion
      // or correction to either witness. Recheck the same stream before
      // every attempt. An unrelated signal cannot inherit the lease.
      const w=item.window_id, proof=item.repeat_proof;
      if (firing && w && item.evidence && item.guarded && /^[0-9a-f]{64}$/.test(proof.scope)) {
        try {
          deferredSignal=await boundedEvidence(db,sub=>proof.unitIds && item.criterion_id===6
            ? unitNotice(sub,w,item,proof.after,proof)
            : telegramSignal(sub,w,item.system_id,item.criterion_id,true,undefined,proof));
        } catch {
          logger.warn('Telegram corroboration unavailable. Will recheck after lease expiry.');
          continue;
        }
      }
      if (deferredSignal?.confirmation!=='repeat' && deferredSignal?.confirmation!=='direct') {
        // Apply the same cancellation, successor promotion and receipt
        // rules as a revoked score. The attempt number fences old leases.
        await claimDelivery(db,item);
        continue;
      }
    }
    if(item.opening_ids) {
      const windowId=item.window_id;
      if(firing && windowId && item.evidence && item.guarded && Array.isArray(item.opening_ids)) {
        try {
          deferredSignal=await boundedEvidence(db,sub=>telegramSignal(sub,windowId,item.system_id,item.criterion_id,
            true,{ids:item.opening_ids!,threshold:item.checked_threshold}));
        } catch {
          logger.warn('Independent alert evidence unavailable. Will recheck after lease expiry.');
          continue;
        }
      }
      if(!deferredSignal?.impact||!deferredSignal.origin) {
        await withdrawImpact(db,item);
        continue;
      }
    }
    let measured:Awaited<ReturnType<typeof impactNotice>>;
    if(firing && aggregateReceipt(item.criterion_id,item.id)) {
      const window_id=item.window_id;
      if(window_id) {
        try {
          measured=await boundedEvidence(db,sub=>impactNotice(sub,{...item,window_id}));
        } catch {
          logger.warn('Aggregate alert verification deferred. Will recheck after lease expiry.');
          continue;
        }
      }
      if(!measured) {
        await withdrawImpact(db,item);
        continue;
      }
    }
    if(!firing && item.criterion_id===6) {
      const last=await lastReceipt(db,{rule_id:item.rule_id,system_id:item.system_id,criterion_id:6},item.channel_id);
      if(aggregateReceipt(6,last?.id)) {
        await db('alert_outbox').where({id:item.id,attempts:item.attempts}).delete();
        continue;
      }
    }
    const severity = firing ? (deferredSignal?.repeat?.unitIds ? 'high' : scoreSeverity(score)) : 'resolved';
    let incidentKeys:string[]|undefined;
    const criterion = CRITERIA.find((c) => c.id === item.criterion_id)?.name ?? 'Score';
    const title = `[${severity.toUpperCase()}] ${criterion}${firing ? ' alert' : ''} — ${item.system_name}`;
    let explanation = measured?' '+measured.origin+'. '+measured.impact:'';
    if (!measured && firing && item.channel_type!=='telegram' && item.criterion_id === 6 && item.window_id) {
      try {
        explanation = await storageExplanation(db, item.system_id, item.window_id);
      } catch {
        // Diagnostic enrichment must never suppress or delay retries of the opening itself.
        logger.warn('Could not load optional storage evidence for alert ' + item.id);
      }
    }
    const pct = alertPercentages(score, item.threshold, 'body');
    const payload: AlertPayload = {
      title, variant: item.state, severity, criterion, system_name: item.system_name,
      link: buildDashboardLink(item.system_id),
      body: `${criterion} score${pct.score ? ' ' + pct.score : ''} ${firing ? 'reached or exceeded' : 'fell below'} ` +
        `the ${pct.threshold} threshold for "${item.system_name}" at ${new Date(item.window_end).toISOString()}.${explanation}`,
    };
    if (item.channel_type === 'telegram') {
      payload.observation = { score: Number(score), threshold: Number(item.threshold),
        windowEnd: new Date(item.window_end).toISOString(), storageFull: explanation.includes('errno 28') };
      if (item.evidence && item.window_id && !firing && item.guarded) {
        // Recheck delayed and replacement notices against the actual
        // delivered episode. A retry must not revive an unsupported low.
        try {
          const outcome=await boundedEvidence(db,sub=>telegramReturn(sub,item.window_id!,item,payload.observation));
          if (outcome==='matched') payload.observation.returnObserved=true;
          else {
            await db('alert_outbox').where({id:item.id,attempts:item.attempts}).delete();
            continue;
          }
        } catch {
          logger.warn('Telegram return verification deferred. Will retry after lease expiry.');
          continue;
        }
      }
      if(measured) {
        payload.observation.impact=measured.impact;
        payload.observation.origin=measured.origin;
      } else if (item.evidence && firing && item.window_id) {
        try {
          const signal=deferredSignal??await boundedEvidence(db,sub=>telegramSignal(sub,item.window_id!,item.system_id,item.criterion_id));
          incidentKeys=signal.incidentKeys;
          payload.observation.impact=signal.impact;
          payload.observation.origin=signal.origin;
          if (signal.eventAt && (signal.delayed || Date.now()-new Date(item.window_end).getTime()>900_000)) {
            payload.observation.delayedAt=signal.eventAt.slice(0,16).replace('T',' ')+' UTC';
          }
        } catch { logger.warn('Optional Telegram evidence unavailable'); }
      }
    }
    try {
      await sendNotification(item.channel_type, { ...item.channel_config, type: item.channel_type }, payload, item.id);
    } catch (err) {
      const delay = deliveryDelay(item.attempts, err);
      const retryAfter = err instanceof TelegramDeliveryError ? err.retryAfter : 0;
      // The provider cooldown applies to all criteria and new arrivals
      // on this channel. Ordinary backoff stays local to one delivery.
      await db.raw(`
        WITH rejected AS (
          UPDATE alert_outbox SET due_at=now()+?::int*interval '1 second'
          WHERE id=? AND attempts=? RETURNING channel_id
        )
        INSERT INTO app_config(key,value)
        SELECT 'alert_retry:'||channel_id, jsonb_build_object('until',extract(epoch from now())+?::int)
        FROM rejected WHERE ?::int > 0
        ON CONFLICT(key) DO UPDATE SET value=excluded.value
          WHERE app_config.value->'until' IS NULL OR app_config.value->'until' < excluded.value->'until'
      `, [delay,item.id,item.attempts,retryAfter,retryAfter]);
      logger.warn(`[${localTimestamp()}] Alert ${item.id} delivery attempt ${item.attempts} failed, retry in ${delay}s.`);
      continue;
    }
    // The attempt number fences out expired workers. Moving to history is atomic.
    const delivered = await db.transaction<number>(async trx => {
      await trx('monitored_systems').where({id:item.system_id}).forNoKeyUpdate().first('id');
      const result = await trx.raw<{rows: {id:string}[]}>(`
      WITH completed AS (
        DELETE FROM alert_outbox WHERE id = ? AND attempts = ? RETURNING *
      ), cleared AS (
        DELETE FROM app_config m USING completed d WHERE m.key='alert-followup:'||d.id
      ), confirmed AS (
        -- A long provider outage must not consume the reminder interval.
        -- Do not modify a newer episode while finishing an in-flight send.
        UPDATE alert_state a SET last_firing_at=now() FROM completed d
        WHERE d.state='firing' AND a.state='firing' AND a.last_firing_at IS NOT NULL
          AND a.rule_id=d.rule_id AND a.system_id=d.system_id AND a.criterion_id=d.criterion_id
          AND NOT EXISTS (SELECT 1 FROM alert_outbox later WHERE later.rule_id=d.rule_id
            AND later.system_id=d.system_id AND later.criterion_id=d.criterion_id
            AND later.window_end>d.window_end)
      )
      INSERT INTO alert_history (id, rule_id, channel_id, system_id, window_id, criterion_id, state, severity)
      SELECT id, rule_id, channel_id, system_id, window_id, criterion_id, state, ? FROM completed
      RETURNING id
      `, [item.id, item.attempts, severity]);
      if(result.rows.length && incidentKeys?.length && item.window_id && item.guarded) {
        // The incident reducer and this transaction hold the same owner
        // lock. Bind accepted sends only, to the generation that overlapped
        // the proof window. A display sample can rotate without rearming.
        await trx.raw(`
          UPDATE attention_incidents i SET data=jsonb_set(i.data,'{telegram}',
            coalesce(i.data->'telegram','{}'::jsonb)||jsonb_build_object(?::text,?::text))
          FROM windows w WHERE w.id=? AND w.system_id=? AND i.system_id=w.system_id
            AND i.incident_key=ANY(?::text[]) AND i.data->>'axis'=?
            AND i.first_seen<w.to_ts AND i.last_seen>=date_trunc('milliseconds',w.from_ts)
            AND (i.resolved_at IS NULL OR i.resolved_at>=w.from_ts)
            AND (?::uuid[] IS NULL OR i.id=ANY(?::uuid[]))
        `,[item.rule_id,item.id,item.window_id,item.system_id,incidentKeys,String(item.criterion_id),
          deferredSignal?.repeat?.unitIds??null,deferredSignal?.repeat?.unitIds??null]);
      }
      return result.rows.length;
    });
    sent += delivered;
  }
  return sent;
}

function scoreSeverity(score: number): string {
  if (score >= 0.75) return 'critical';
  if (score >= 0.5) return 'high';
  if (score >= 0.25) return 'medium';
  return 'low';
}
