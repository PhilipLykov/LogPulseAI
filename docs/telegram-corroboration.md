# Telegram evidence and retries

These checks extend the [incident and alert rules](attention.md) for scheduled PostgreSQL windows in guarded mode. They use existing event assessments and make no model calls.

## Confirming an opening

For state-change-only alerts on performance, anomaly and operational risk, a threshold of at least 0.75 and effective, event and meta scores under 0.90 can require corroboration. Direct failures and important policy matches retain priority.

* Use event time for both records, strictly after any manual close for the same rule, system and criterion. Receiving an earlier event later cannot reopen that episode. A close on rule A has no effect on rule B.
* Require the same sender and condition, at least 30 seconds apart at PostgreSQL precision. For eligible deferred work, two distinct jobs in the same delivery stream can confirm a wider problem. Retries of one job cannot.
* Check both records against the window end. An observation may be at most 15 minutes old, arrive at most 15 minutes late and have a timestamp no more than 60 seconds ahead of receipt. Historical records outside these bounds do not consume the 128-candidate allowance. A closed episode cannot overflow that allowance.
* An incomplete initial lookup retains the existing threshold fallback. If an opening specifically required corroboration, subsequent delivery attempts must verify it again. A query error on that path leaves the delivery pending.

A transient outbox record uses the internal `alert-followup:<delivery id>` entry for a digest of the sender and condition or stream and the applicable close time. It holds no raw messages. A later eligible opening can carry its own digest and window ID if the initial delivery is withdrawn. An ACK, exclusion or correction can invalidate the earlier pair. Another service in the same window cannot substitute for it. The existing lease and attempt number protect the replacement from an expired worker.

## Confirming a return

A low score alone cannot generate a recovery notice. All incidents linked to the opening must have eligible matching returns for their original system in their own scheduled windows. At least one return must be in the window being evaluated. A related active incident, including a recurrence of the same condition, blocks the notice. Manual closure, expiry, missing evidence and an unrelated quiet window provide no confirmation.

Returns can occur in separate windows. The delivery worker checks earlier evidence again on retries. Up to two current observations can supply privacy-filtered labels. For delayed reports, the notice identifies the latest contributing observation in the final window. The score line retains the window end. A return describes what the sender observed. End-to-end health still needs verification.

## Local checks

From `backend`, run `node --import tsx --test src/modules/alerting/telegramEvidence.test.ts`. The suite uses PGlite and a simulated Telegram transport. It checks manual closure, the 30-second boundary, burst handling, repeated provider rejection, replacement alerts, multi-service returns and withdrawal of earlier evidence. It does not contact a Telegram recipient.
