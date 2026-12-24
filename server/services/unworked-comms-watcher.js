'use strict';

// Who is still waiting on us: the five lists behind the owner's daily list of
// names. Readers only, nothing here sends or writes.
//   1. Calls that asked for a callback nobody made
//      (call_log.disposition = 'callback_task_created').
//   2. ai_follow_up_tasks that are overdue, or that the hourly verifier
//      expired without telling anyone.
//   3. Text threads whose last message is inbound.
//   4. Open service_requests past their promised response window.
//   5. Digital leads no person has contacted.
//
// The 6:17 PM "N callbacks waiting" count that used these was retired
// (owner 2026-12-24: a number is not something he can act on). The reader now
// is the daily alert agent, which runs from the ops machine, so no portal code
// calls these functions: do not delete them as unused.

const db = require('../models/db');
const { loadPendingSmsConversations } = require('./sms-pending-conversations');
const { deliveryInstantSql } = require('./self-serve-estimates');
const { applyLeadsAwaitingContactFilter, waitingPersonKey } = require('./lead-waiting-queue');
const { judgeLeads } = require('./lead-contact-sync');
const { estimateSends, estimateItems } = require('./lead-reach-stats');
const { connectedOutboundCallSql, personCallBackSql } = require('./staff-contact');
const outboundCallClearedSql = (t) => `(COALESCE(${t}.duration_seconds, 0) >= 60 OR (${connectedOutboundCallSql(t)} AND ${personCallBackSql(t)}))`;

const DIGITAL_LEAD_TYPES = Object.freeze(['form_submission', 'email_inquiry', 'voicemail', 'quote_wizard']);

const MAX_PER_SECTION = 12;
// The request lane runs a HIGHER cap than the rolling lanes: it has no
// created_at horizon (a ticket stays until a terminal status releases it), so
// a row past the cap would stay invisible indefinitely rather than age out.
// 25 covers several times the worst backlog ever observed (14, 2026-08-08);
// total_count reports the overflow.
const MAX_REQUEST_ROWS = 25;
// The unanswered lane delegates its response and message-type rules to the
// same reader used by the inbox badge, with this file's cap and horizon.

// One obligation, one lane: a source call whose callback the coach's
// call_back task already carries (SID provenance, or the customer within
// the call's 45-minute window; the task must still be visible somewhere).
// Shared by the legacy callback query and the card summary so a reader
// never shows the same callback as both a card and a follow-up.
function taskLaneCarriesCallbackSql(alias) {
  return `NOT EXISTS (
        SELECT 1 FROM ai_follow_up_tasks dt
        WHERE dt.task_type = 'call_back'
          -- Exact SID provenance dedupes UNCONDITIONALLY (codex r34):
          -- late recording processing can mint the task hours after the
          -- call. The 45-minute end-of-call window (codex r26) remains
          -- only for the legacy customer-matched fallback.
          -- The task must still be VISIBLE somewhere (codex r41): a task
          -- that aged past the follow-up lane's 30-day deadline horizon
          -- (and wasn't completed) no longer suppresses the callback row,
          -- or the obligation would appear in neither section.
          AND (dt.deadline > now() - interval '30 days' OR dt.status = 'completed')
          AND (EXISTS (
              SELECT 1 FROM csr_call_scores dcs
              WHERE dcs.id = dt.call_score_id
                AND dcs.metadata->>'callSid' = ${alias}.twilio_call_sid
                AND COALESCE(${alias}.twilio_call_sid, '') <> ''
            )
            OR (dt.customer_id IS NOT NULL AND dt.customer_id = ${alias}.customer_id
              AND dt.created_at BETWEEN ${alias}.created_at AND CASE WHEN ${alias}.bridged_at IS NOT NULL THEN ${alias}.bridged_at + make_interval(secs => COALESCE(${alias}.duration_seconds, 0)) WHEN ${alias}.direction = 'inbound' THEN ${alias}.created_at + make_interval(secs => COALESCE(${alias}.duration_seconds, 0)) ELSE ${alias}.created_at END + interval '45 minutes'))
      )`;
}

// Lane 1: callback-requested calls that are due, with nothing behind them.
async function loadCallbackCalls(cutoff = new Date(), { includeExpired = false } = {}) {
  const cardsEnabled = require('./callback-cards').enabled();
  const { staleAiRowSql } = require('./call-commitments');
  let cards = [];
  if (cardsEnabled) {
    // Internal-test customers are excluded the way the reminder scan
    // excludes them (call-commitments-watchdog): synthetic work is never an
    // actionable count for staff.
    const { INTERNAL_TEST_CUSTOMER_IDS } = require('./internal-test-customers');
    cards = await db('call_commitments as cc').join('call_log as cl', 'cl.id', 'cc.call_log_id')
      .where({ 'cc.kind': 'callback', 'cc.party': 'waves', 'cc.status': 'open' })
      .whereRaw(`NOT ${staleAiRowSql('cc')}`)
      .where((b) => b.whereNull('cl.customer_id').orWhereNotIn('cl.customer_id', INTERNAL_TEST_CUSTOMER_IDS))
      .whereRaw(taskLaneCarriesCallbackSql('cl'))
      // The same judged deadline as the queue and the watchdog: staffed,
      // else the legacy implicit one for an undated card, snooze-aware.
      .whereRaw(`${require('./call-commitments').effectiveDueSql('cc', 'cl')} <= NOW()`)
      .select('cc.id', db.raw('COUNT(*) OVER () AS total_count'), db.raw('ARRAY_AGG(cc.id::text) OVER () AS all_ids')).limit(1);
  }
  const { rows } = await db.raw(
    `
    SELECT c.id, c.created_at, c.duration_seconds,
           CASE WHEN c.direction = 'outbound' THEN c.to_phone ELSE c.from_phone END AS from_phone,
           NULLIF(TRIM(COALESCE(cu.first_name, '') || ' ' || COALESCE(cu.last_name, '')), '') AS customer_name,
           LEFT(COALESCE(c.call_summary, c.lead_synopsis, ''), 160) AS summary,
           COUNT(*) OVER () AS total_count,
           ARRAY_AGG(c.id::text) OVER () AS all_ids
    FROM call_log c
    LEFT JOIN customers cu ON cu.id = c.customer_id
    -- Rolling 7-day live worklist (codex r14): callbacks are stateful —
    -- an uncleared item must reappear until worked, so no marker boundary
    -- can strand it (this also moots the mutable-updated_at window
    -- concern) and overflow beyond the cap resurfaces on later runs.
    -- Horizon on IMMUTABLE created_at (codex r27): reprocessing months-old
    -- calls restamps updated_at and would resurrect them; the updated_at
    -- cutoff below still admits rows only once processing settled.
    -- Retention keyed to the AGREED time for explicitly scheduled
    -- callbacks (codex r38): a callback agreed 35 days out must surface
    -- when due, not fall off the created_at horizon before it. Unscheduled
    -- callbacks keep the created_at horizon.
    WHERE (CAST(:includeExpired AS boolean) OR (((c.v2_extraction_status IS DISTINCT FROM 'valid'
              OR COALESCE(c.ai_extraction_enriched #>> '{scheduling,follow_up_start_at}', '') = '')
            AND c.created_at >= now() - interval '30 days')
        OR (c.v2_extraction_status = 'valid'
            AND COALESCE(c.ai_extraction_enriched #>> '{scheduling,follow_up_start_at}', '') <> ''
            AND ((LEFT(c.ai_extraction_enriched #>> '{scheduling,follow_up_start_at}', 19))::timestamp AT TIME ZONE 'America/New_York') >= now() - interval '30 days')))
      AND c.updated_at <= :cutoff
      -- Disposition-only selection (codex r45, reverting r44):
      -- scheduling.follow_up_start_at is the SECOND-TREATMENT datetime
      -- (call-extraction-v1 prompt) and drives visit creation — a booked
      -- call carrying it is scheduled work, not an unworked callback.
      AND c.disposition = 'callback_task_created'
      -- While cards are on, retain disposition-only work only if recording
      -- its commitment failed: every live callback card is represented —
      -- an undated one keeps the legacy implicit deadline (effectiveDueSql),
      -- so the card summary and the watchdog carry it — and a represented
      -- promise (including staff-closed work) must not reappear here.
      AND (:cards_enabled = FALSE OR NOT EXISTS (
        SELECT 1 FROM call_commitments cc
        WHERE cc.call_log_id = c.id AND cc.kind = 'callback' AND cc.party = 'waves'
          AND NOT ${staleAiRowSql('cc')}
      ))
      -- Not yet due (codex r37): an explicitly agreed future callback
      -- time (scheduling.follow_up_start_at) is scheduled work, not an
      -- unworked obligation, until that time arrives.
      -- Only VALIDATED payloads are cast (codex r41): a schema-failed
      -- extraction can carry a non-ISO value and one bad cast would kill
      -- the whole list as query_failed.
      AND (c.v2_extraction_status IS DISTINCT FROM 'valid'
        OR COALESCE(c.ai_extraction_enriched #>> '{scheduling,follow_up_start_at}', '') = ''
        -- ET wall-clock semantics (codex r44): the model can emit the
        -- wrong seasonal offset — the LOCAL portion is authoritative,
        -- interpreted as America/New_York (v2IsoToEtWallClock parity).
        OR ((LEFT(c.ai_extraction_enriched #>> '{scheduling,follow_up_start_at}', 19))::timestamp AT TIME ZONE 'America/New_York') <= now())
      -- One obligation, one lane (codex r22): when the coach minted a
      -- call_back task for the same customer around this call, the task
      -- lane carries it (with the richer recommended action).
      AND ${taskLaneCarriesCallbackSql('c')}
      -- Already returned: a later outbound CALL to the same number, or a
      -- later human-typed text, clears the item (codex #3232 r1).
      -- Cleared only by a CONNECTED callback: the admin callback route
      -- inserts the outbound row at status 'initiated' before anyone
      -- answers — duration > 0 is the connected proxy (codex r2).
      AND NOT EXISTS (
        SELECT 1 FROM call_log oc
        WHERE oc.direction = 'outbound'
          AND oc.created_at > CASE WHEN c.bridged_at IS NOT NULL THEN c.bridged_at + make_interval(secs => COALESCE(c.duration_seconds, 0)) WHEN c.direction = 'inbound' THEN c.created_at + make_interval(secs => COALESCE(c.duration_seconds, 0)) ELSE c.created_at END
          -- Heuristic: the stored duration is the PARENT leg (admin
          -- answer), so a short pickup-and-abandon still counts positive;
          -- >= 60s approximates a real customer conversation (leg-level
          -- connect state is not recorded) (codex r5).
          AND ${outboundCallClearedSql('oc')}
          -- A LINKED source call is cleared only by an outbound call
          -- linked to the SAME customer (codex r28): call surfaces insert
          -- unlinked rows for shared numbers, and such a call may concern
          -- the other household member. Unlinked source calls keep the
          -- phone-level match (nothing better exists).
          AND (c.customer_id IS NULL OR oc.customer_id = c.customer_id)
          AND RIGHT(REGEXP_REPLACE(COALESCE(oc.to_phone, ''), '\\D', '', 'g'), 10)
            = RIGHT(REGEXP_REPLACE(COALESCE(CASE WHEN c.direction = 'outbound' THEN c.to_phone ELSE c.from_phone END, ''), '\\D', '', 'g'), 10)
      )
      AND NOT EXISTS (
        SELECT 1 FROM sms_log os
        WHERE os.direction = 'outbound'
          -- Human-AUTHORED only (codex r36): the callback obligation is a
          -- human's to return — the AI Assistant's automatic conversational
          -- reply (ai_assistant/ai_assistant_reply) must not clear it.
          AND os.message_type IN ('manual', 'ai_approved', 'ai_revised')
          -- A human-APPROVED PROACTIVE draft (click-followup, lead nudge —
          -- any draft with no inbound sms_log anchor) is not a reply to
          -- this item (codex r24/r28); finalize stamps sent_at at send.
          AND NOT EXISTS (
            SELECT 1 FROM message_drafts mdx
            WHERE mdx.sms_log_id IS NULL
              AND (mdx.customer_id = os.customer_id OR (mdx.customer_id IS NULL AND os.customer_id IS NULL AND RIGHT(regexp_replace(COALESCE(mdx.flags->>'phone', mdx.flags->>'toPhone', ''), '[^0-9]', '', 'g'), 10) = RIGHT(regexp_replace(COALESCE(os.to_phone, ''), '[^0-9]', '', 'g'), 10)))
              AND mdx.sent_at BETWEEN os.created_at - interval '2 minutes'
                                  AND os.created_at + interval '2 minutes'
          )
          AND os.status IN ('queued', 'sent', 'delivered')
          AND os.created_at > CASE WHEN c.bridged_at IS NOT NULL THEN c.bridged_at + make_interval(secs => COALESCE(c.duration_seconds, 0)) WHEN c.direction = 'inbound' THEN c.created_at + make_interval(secs => COALESCE(c.duration_seconds, 0)) ELSE c.created_at END
          -- Same identity rule as the outbound-call leg (codex r31): a
          -- LINKED callback is cleared only by a text linked to the same
          -- customer — an unlinked manual send on a shared number may
          -- concern the other household member.
          AND (c.customer_id IS NULL OR os.customer_id = c.customer_id)
          AND RIGHT(REGEXP_REPLACE(COALESCE(os.to_phone, ''), '\\D', '', 'g'), 10)
            = RIGHT(REGEXP_REPLACE(COALESCE(CASE WHEN c.direction = 'outbound' THEN c.to_phone ELSE c.from_phone END, ''), '\\D', '', 'g'), 10)
      )
    -- Newest-first (codex r17): a stuck oldest-12 must not starve fresh
    -- requests; older rows persist in the overflow count.
    ORDER BY c.created_at DESC
    LIMIT :cap
    `,
    { cap: MAX_PER_SECTION, cutoff, cards_enabled: cardsEnabled, includeExpired },
  );
  return [...rows, ...cards.map((row) => ({ ...row, callback_card_summary: true }))];
}

// Lane 2: follow-up tasks that are overdue-pending, or were auto-expired
// today without any verified action — the silent-drop class.
async function loadDroppedFollowUps(cutoff = new Date(), { includeExpired = false } = {}) {
  const { rows } = await db.raw(
    `
    SELECT t.id, t.task_type, t.deadline, t.status, t.recommended_action,
           NULLIF(TRIM(COALESCE(cu.first_name, '') || ' ' || COALESCE(cu.last_name, '')), '') AS customer_name,
           LEFT(COALESCE(cs.call_summary, ''), 120) AS call_context,
           COUNT(*) OVER () AS total_count,
           -- Item identity carries the task's own status (admin-alerts-ring
           -- follow-up, codex r8 P1; mirrors reschedule-intent-watcher.js's
           -- visit_status): pending/in_progress silently going expired (or
           -- surfacing again through the bogus-verified branch) is a new
           -- incident at the SAME task id — an id-only key would compare it
           -- as "the same set" and never ring.
           ARRAY_AGG(t.id::text || ':' || COALESCE(t.status, '')) OVER () AS all_ids
    FROM ai_follow_up_tasks t
    LEFT JOIN customers cu ON cu.id = t.customer_id
    LEFT JOIN csr_call_scores cs ON cs.id = t.call_score_id
    -- A sent estimate fulfills a send_estimate task (codex r19). Report
    -- click-to-estimate mints stamp sent_at without any delivery — they
    -- must not fulfill a send obligation (in-hook audit r7b P1 on #3391).
    -- Unless an operator LATER actually sent the mint (GitHub round P2):
    -- the witness is deliveryState.lastDeliveredAt — advanced only on
    -- REAL handoffs, carried forward by suppressed attempts, merged even
    -- when a concurrent accept wins the send claim. Compared against the
    -- task boundary itself (uncapped audit on 573ee332e): a pre-task
    -- delivery plus a later suppressed attempt (which advances sent_at
    -- but not this stamp) must not fulfill the task.
    WHERE NOT (t.task_type = 'send_estimate' AND EXISTS (
        SELECT 1 FROM estimates fe
        WHERE fe.customer_id = t.customer_id
          -- plan_restart mints share the shape (C4 restart taps publish
          -- without delivery too — codex GH #3671 r8 P1), and so do
          -- plan_start mints (portal pricing card, GATE_PORTAL_PLAN_START).
          AND ((COALESCE(fe.source, '') NOT IN ('service_report_cta', 'plan_restart', 'plan_start') AND fe.sent_at > t.created_at)
               OR (COALESCE(fe.source, '') IN ('service_report_cta', 'plan_restart', 'plan_start')
                   AND COALESCE(fe.estimate_data #>> '{deliveryState,lastDeliveredAt}', '') <> ''
                   AND ${deliveryInstantSql('fe', 'lastDeliveredAt')} > t.created_at))
      ))
      -- Unlinked send_sms tasks fulfill through the source call's SID and
      -- recipient phone (codex r34): a human-typed/approved text to the
      -- source caller after the task is the requested outreach.
      AND NOT (t.task_type = 'send_sms' AND t.customer_id IS NULL AND EXISTS (
        SELECT 1 FROM call_log src, sms_log fsms
        WHERE src.twilio_call_sid = cs.metadata->>'callSid'
          AND COALESCE(cs.metadata->>'callSid', '') <> ''
          AND fsms.direction = 'outbound'
          -- Human-authored subset (codex r38), same as the callback
          -- predicate — the AI Assistant's automatic reply is not the
          -- requested outreach.
          AND fsms.message_type IN ('manual', 'ai_approved', 'ai_revised')
          -- Same proactive-draft exclusion as every other reply leg
          -- (codex r36): an approved lead nudge is not the requested
          -- outreach.
          AND NOT EXISTS (
            SELECT 1 FROM message_drafts mdx
            WHERE mdx.sms_log_id IS NULL
              AND (mdx.customer_id = fsms.customer_id OR (mdx.customer_id IS NULL AND fsms.customer_id IS NULL AND RIGHT(regexp_replace(COALESCE(mdx.flags->>'phone', mdx.flags->>'toPhone', ''), '[^0-9]', '', 'g'), 10) = RIGHT(regexp_replace(COALESCE(fsms.to_phone, ''), '[^0-9]', '', 'g'), 10)))
              AND mdx.sent_at BETWEEN fsms.created_at - interval '2 minutes'
                                  AND fsms.created_at + interval '2 minutes'
          )
          AND fsms.status IN ('queued', 'sent', 'delivered')
          AND fsms.created_at > t.created_at
          AND RIGHT(REGEXP_REPLACE(COALESCE(fsms.to_phone, ''), '\\D', '', 'g'), 10)
            = RIGHT(REGEXP_REPLACE(COALESCE(CASE WHEN src.direction = 'outbound' THEN src.to_phone ELSE src.from_phone END, ''), '\\D', '', 'g'), 10)
      ))
      -- Unlinked send_estimate tasks fulfill through the source call's
      -- provenance (codex r33): an engine estimate carrying the call id,
      -- or any sent estimate to the source caller's number.
      AND NOT (t.task_type = 'send_estimate' AND t.customer_id IS NULL AND EXISTS (
        SELECT 1 FROM call_log src, estimates fe
        WHERE src.twilio_call_sid = cs.metadata->>'callSid'
          AND COALESCE(cs.metadata->>'callSid', '') <> ''
          AND fe.sent_at IS NOT NULL AND fe.sent_at > t.created_at
          AND (fe.estimate_data #>> '{estimatorEngine,callLogId}' = src.id::text
            OR (fe.customer_phone IS NOT NULL
              -- Unlinked estimates only (codex r43): the task is unlinked
              -- because the phone is SHARED — another member's linked
              -- estimate must not clear this caller's quote.
              AND fe.customer_id IS NULL
              AND RIGHT(REGEXP_REPLACE(fe.customer_phone, '\\D', '', 'g'), 10)
                = RIGHT(REGEXP_REPLACE(COALESCE(CASE WHEN src.direction = 'outbound' THEN src.to_phone ELSE src.from_phone END, ''), '\\D', '', 'g'), 10)))
      ))
      AND NOT (t.task_type = 'call_back' AND t.customer_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM call_log fc
        WHERE fc.direction = 'outbound'
          AND fc.customer_id = t.customer_id
          AND ${outboundCallClearedSql('fc')}
          AND fc.created_at > t.created_at
      ))
      -- Unlinked (shared-phone / unmatched) coach tasks correlate through
      -- the SOURCE call's SID stored on the score row (codex r32): a
      -- connected outbound call to the source caller's number fulfills.
      AND NOT (t.task_type = 'call_back' AND t.customer_id IS NULL AND EXISTS (
        SELECT 1 FROM call_log src
        JOIN call_log fc ON fc.direction = 'outbound'
          AND ${outboundCallClearedSql('fc')}
          AND fc.created_at > t.created_at
          AND RIGHT(REGEXP_REPLACE(COALESCE(fc.to_phone, ''), '\\D', '', 'g'), 10)
            = RIGHT(REGEXP_REPLACE(COALESCE(CASE WHEN src.direction = 'outbound' THEN src.to_phone ELSE src.from_phone END, ''), '\\D', '', 'g'), 10)
        WHERE src.twilio_call_sid = cs.metadata->>'callSid'
          AND COALESCE(cs.metadata->>'callSid', '') <> ''
      ))
      AND ((t.status IN ('pending', 'in_progress')
           -- Same rolling 30-day horizon as every other leg (codex r30):
           -- a task stuck pending for months is moot, not daily ACT news.
           AND (CAST(:includeExpired AS boolean) OR t.deadline > now() - interval '30 days') AND t.deadline <= :cutoff
           -- Revalidated (codex r17): a human send/interaction after the
           -- task means it was worked even if the verifier hasn't run.
           AND NOT EXISTS (
             SELECT 1 FROM sms_log ps
             -- A text never completes a send_estimate obligation (codex
             -- r46) — only the estimate-specific checks clear those.
             WHERE t.task_type <> 'send_estimate'
               AND ps.customer_id = t.customer_id AND ps.direction = 'outbound'
               -- Human-authored subset (codex r39): the AI Assistant's
               -- automatic reply is not staff working the task.
               AND ps.message_type IN ('manual', 'ai_approved', 'ai_revised')
               -- A human-APPROVED click-followup nudge is proactive marketing,
               -- not a reply to this item (codex r24): its draft intent is
               -- 'click_followup' and finalize stamps sent_at at send time.
               AND NOT EXISTS (
                 SELECT 1 FROM message_drafts mdx
                 WHERE mdx.sms_log_id IS NULL
                   AND (mdx.customer_id = ps.customer_id OR (mdx.customer_id IS NULL AND ps.customer_id IS NULL AND RIGHT(regexp_replace(COALESCE(mdx.flags->>'phone', mdx.flags->>'toPhone', ''), '[^0-9]', '', 'g'), 10) = RIGHT(regexp_replace(COALESCE(ps.to_phone, ''), '[^0-9]', '', 'g'), 10)))
                   AND mdx.sent_at BETWEEN ps.created_at - interval '2 minutes'
                                       AND ps.created_at + interval '2 minutes'
               )
               AND ps.status IN ('queued', 'sent', 'delivered')
               AND ps.created_at > t.created_at
           )
           AND NOT EXISTS (
             SELECT 1 FROM customer_interactions pi
             WHERE pi.customer_id = t.customer_id
               AND pi.interaction_type IN ('call_outbound', 'call', 'note')
               -- Inbound-call logs and automated pipeline notes are not
               -- staff follow-up (codex r29): 'call'/'note' rows count
               -- only when admin-authored.
               AND (pi.interaction_type = 'call_outbound' OR pi.admin_user_id IS NOT NULL)
               AND pi.created_at > t.created_at
           ))
       -- "Expired today": judged by the DEADLINE window — the hourly
       -- verifier's UPDATE does not bump updated_at (no pg auto-touch;
       -- codex #3232 r1), so a deadline inside the last ~25h means the
       -- expiry happened today.
       -- Half-open 24h window tiles exactly with the daily 6:15pm run —
       -- a 25h window re-reported yesterday's expiries (codex r2).
       OR (t.status = 'expired' AND t.action_verified = false
           AND (CAST(:includeExpired AS boolean) OR t.deadline > now() - interval '30 days') AND t.deadline <= :cutoff
           -- Staff completing AFTER auto-expiry counts (codex r16).
           AND NOT EXISTS (
             SELECT 1 FROM sms_log es
             -- A text never completes a send_estimate obligation (codex
             -- r46) — only the estimate-specific checks clear those.
             WHERE t.task_type <> 'send_estimate'
               AND es.customer_id = t.customer_id AND es.direction = 'outbound'
               -- Human-authored subset (codex r39): the AI Assistant's
               -- automatic reply is not staff working the task.
               AND es.message_type IN ('manual', 'ai_approved', 'ai_revised')
               -- A human-APPROVED click-followup nudge is proactive marketing,
               -- not a reply to this item (codex r24): its draft intent is
               -- 'click_followup' and finalize stamps sent_at at send time.
               AND NOT EXISTS (
                 SELECT 1 FROM message_drafts mdx
                 WHERE mdx.sms_log_id IS NULL
                   AND (mdx.customer_id = es.customer_id OR (mdx.customer_id IS NULL AND es.customer_id IS NULL AND RIGHT(regexp_replace(COALESCE(mdx.flags->>'phone', mdx.flags->>'toPhone', ''), '[^0-9]', '', 'g'), 10) = RIGHT(regexp_replace(COALESCE(es.to_phone, ''), '[^0-9]', '', 'g'), 10)))
                   AND mdx.sent_at BETWEEN es.created_at - interval '2 minutes'
                                       AND es.created_at + interval '2 minutes'
               )
               AND es.status IN ('queued', 'sent', 'delivered')
               AND es.created_at > t.created_at
           )
           AND NOT EXISTS (
             SELECT 1 FROM customer_interactions ei
             WHERE ei.customer_id = t.customer_id
               AND ei.interaction_type IN ('call_outbound', 'call', 'note')
               -- Admin-authored only, same as the adjacent branches
               -- (codex r29/r30): inbound-call logs and automated
               -- pipeline notes are not staff outreach.
               AND (ei.interaction_type = 'call_outbound' OR ei.admin_user_id IS NOT NULL)
               AND ei.created_at > t.created_at
           ))
       -- 'verified' can be bogus (the verifier accepts ANY later outbound,
       -- codex r10): re-surface verified tasks with no HUMAN outbound.
       OR (t.status = 'verified'
           AND (CAST(:includeExpired AS boolean) OR t.deadline > now() - interval '30 days') AND t.deadline <= :cutoff
           AND NOT EXISTS (
             SELECT 1 FROM sms_log vs
             -- A text never completes a send_estimate obligation (codex
             -- r46) — only the estimate-specific checks clear those.
             WHERE t.task_type <> 'send_estimate'
               AND vs.customer_id = t.customer_id
               AND vs.direction = 'outbound'
               -- Human-authored subset (codex r39): the AI Assistant's
               -- automatic reply is not staff working the task.
               AND vs.message_type IN ('manual', 'ai_approved', 'ai_revised')
               -- A human-APPROVED click-followup nudge is proactive marketing,
               -- not a reply to this item (codex r24): its draft intent is
               -- 'click_followup' and finalize stamps sent_at at send time.
               AND NOT EXISTS (
                 SELECT 1 FROM message_drafts mdx
                 WHERE mdx.sms_log_id IS NULL
                   AND (mdx.customer_id = vs.customer_id OR (mdx.customer_id IS NULL AND vs.customer_id IS NULL AND RIGHT(regexp_replace(COALESCE(mdx.flags->>'phone', mdx.flags->>'toPhone', ''), '[^0-9]', '', 'g'), 10) = RIGHT(regexp_replace(COALESCE(vs.to_phone, ''), '[^0-9]', '', 'g'), 10)))
                   AND mdx.sent_at BETWEEN vs.created_at - interval '2 minutes'
                                       AND vs.created_at + interval '2 minutes'
               )
               AND vs.status IN ('queued', 'sent', 'delivered')
               AND vs.created_at > t.created_at
           )
           -- A logged outbound call / call / note IS a human action
           -- (codex r11) — those verifications stand.
           AND NOT EXISTS (
             SELECT 1 FROM customer_interactions ci
             WHERE ci.customer_id = t.customer_id
               AND ci.interaction_type IN ('call_outbound', 'call', 'note')
               -- Inbound-call logs and automated pipeline notes are not
               -- staff follow-up (codex r29): 'call'/'note' rows count
               -- only when admin-authored.
               AND (ci.interaction_type = 'call_outbound' OR ci.admin_user_id IS NOT NULL)
               AND ci.created_at > t.created_at
           )))
    -- Newest-first (codex r8): oldest-first returned the same stuck 12
    -- forever and newer tasks never surfaced with details; yesterday's
    -- rows were already reported and live on in the overflow count.
    ORDER BY t.deadline DESC NULLS LAST
    LIMIT :cap
    `,
    { cap: MAX_PER_SECTION, cutoff, includeExpired },
  );
  return rows;
}

// Lane 3: threads whose last message today is inbound — customer waiting.
// Peer preserves international identity; NANP keeps its domestic key.
async function loadUnansweredThreads(cutoff = new Date(), { includeExpired = false } = {}) {
  return loadPendingSmsConversations({
    cutoff,
    includeExpired,
    includeLegacyOnly: true,
    limit: MAX_PER_SECTION,
  });
}

// Lane 4: open service_requests past their promised response window.
// The /admin/requests triage page was removed and the bell is read-once, so
// this digest is the ONLY thing that can nag about a rotting ticket (the
// 2026-08-08 audit found 14 rows, 14 still 'new', zero ever resolved, oldest
// April). No created_at horizon on purpose: a ticket is an explicit customer
// ask with an explicit terminal status — it stays in the pager until someone
// resolves/closes it, however old it gets. Due = past the response window the
// confirmation SMS promises (urgent 2h, routine 24h).
async function loadOpenServiceRequests(cutoff = new Date()) {
  const { rows } = await db.raw(
    `
    SELECT sr.id, sr.category, sr.subject, sr.urgency, sr.status, sr.created_at,
           sr.customer_id,
           NULLIF(TRIM(COALESCE(cu.first_name, '') || ' ' || COALESCE(cu.last_name, '')), '') AS customer_name,
           COUNT(*) OVER () AS total_count,
           ARRAY_AGG(sr.id::text) OVER () AS all_ids
    FROM service_requests sr
    LEFT JOIN customers cu ON cu.id = sr.customer_id
    WHERE sr.status NOT IN ('resolved', 'closed', 'cancelled')
      AND sr.created_at <= CAST(:cutoff AS timestamptz)
        - CASE WHEN sr.urgency = 'urgent' THEN interval '2 hours' ELSE interval '24 hours' END
    -- Urgent first, then oldest-first — unlike the other lanes: this lane has
    -- no horizon, the backlog is the story, and the longest-waiting customer
    -- is the one the owner must see first. A fresh urgent row still can't be
    -- starved behind a stale-12 backlog (it sorts ahead of every routine row);
    -- everything else persists in the overflow count.
    ORDER BY CASE WHEN sr.urgency = 'urgent' THEN 0 ELSE 1 END, sr.created_at ASC
    LIMIT :cap
    `,
    { cap: MAX_REQUEST_ROWS, cutoff },
  );
  return rows;
}

// Lane 5: unworked digital leads (web forms, email inquiries, voicemails, quote
// wizard) sitting in status='new' past the shared waiting-queue SLA with no
// recorded response and no verified human outreach. Reuses the canonical
// waiting filter (lead-waiting-queue.js), contact evidence and shared-identity
// ambiguity checks (lead-contact-sync.js), and estimate delivery evidence
// (self-serve-estimates.js). Pages through EVERY candidate by (first_contact_at,
// id) so a large backlog of contacted leads can never hide an older unworked
// lead or cause false recovery; only displayed rows are capped.
const DIGITAL_LEAD_PAGE_SIZE = 200;
const DIGITAL_LEAD_HORIZON_MS = 30 * 24 * 60 * 60 * 1000;

function loadDigitalLeadCandidatesPage(cutoff, includeExpired, after = null) {
  const query = applyLeadsAwaitingContactFilter(db('leads'), db, { cutoff })
    .whereNull('converted_at')
    .whereIn('lead_type', [...DIGITAL_LEAD_TYPES])
    .orderBy('first_contact_at', 'desc')
    .orderBy('id', 'desc')
    .limit(DIGITAL_LEAD_PAGE_SIZE);
  if (!includeExpired) {
    query.where('first_contact_at', '>=', new Date(cutoff.getTime() - DIGITAL_LEAD_HORIZON_MS));
  }
  if (after) {
    query.whereRaw('(first_contact_at, id) < (?::timestamptz, ?::uuid)', [after.at, after.id]);
  }
  return query.select(
    'id', 'lead_type', 'first_name', 'last_name', 'phone', 'email',
    'service_interest', 'first_contact_at', 'estimate_id', 'customer_id', 'twilio_call_sid',
    db.raw('first_contact_at::text as cursor_at'),
  );
}

async function loadStaffEstimateClearSet(leads, verdicts) {
  if (!leads.length) return new Set();
  const sends = await estimateSends(db, leads);
  const minContactById = new Map(leads.map((l) => {
    const firstAt = new Date(l.first_contact_at).getTime();
    const reopenedAt = verdicts.get(String(l.id))?.reopenedAt;
    return [String(l.id), Number.isFinite(reopenedAt) ? Math.max(firstAt, reopenedAt) : firstAt];
  }));
  const cleared = new Set();
  for (const send of sends) {
    const minAt = minContactById.get(String(send.leadId));
    if (!Number.isFinite(minAt)) continue;
    // Only a proven human staff send (latest != null) after first contact (and
    // after any manual reopen) clears the lead — automated autoSend/moveAutoSend
    // deliveries and uncertain resends do not.
    if (estimateItems(send, minAt).some((item) => item.latest != null)) {
      cleared.add(String(send.leadId));
    }
  }
  return cleared;
}

async function filterUnworkedDigitalLeadPage(candidates) {
  const verdicts = await judgeLeads(db, candidates, { humanOnlyCalls: true, allowPostReopenContact: true });
  const uncontacted = candidates.filter((lead) => {
    const verdict = verdicts.get(String(lead.id));
    return !verdict || Boolean(verdict.skip);
  });
  if (!uncontacted.length) return [];
  // Reopened leads with no recorded reopen timestamp stay conservative and are
  // never cleared by estimate deliveries; those with a timestamp require a
  // staff estimate delivery strictly after the reopen.
  const eligibleForEst = uncontacted.filter((lead) => {
    const verdict = verdicts.get(String(lead.id));
    return verdict?.skip !== 'reopened_by_person' || Number.isFinite(verdict.reopenedAt);
  });
  const estCleared = await loadStaffEstimateClearSet(eligibleForEst, verdicts);
  return uncontacted.filter((lead) => !estCleared.has(String(lead.id)));
}

function dedupeWaitingLeadPeople(rows) {
  const byPerson = new Map();
  for (const row of rows) {
    const key = waitingPersonKey(row);
    // Candidates arrive newest-first; keep the newest row per waiting person.
    if (!byPerson.has(key)) byPerson.set(key, row);
  }
  return [...byPerson.values()];
}

async function loadUnworkedDigitalLeads(cutoff = new Date(), { includeExpired = false } = {}) {
  try {
    const remaining = [];
    let cursor = null;
    for (;;) {
      const candidates = await loadDigitalLeadCandidatesPage(cutoff, includeExpired, cursor);
      if (!candidates.length) break;
      const pageUnworked = await filterUnworkedDigitalLeadPage(candidates);
      remaining.push(...pageUnworked);
      if (candidates.length < DIGITAL_LEAD_PAGE_SIZE) break;
      const last = candidates[candidates.length - 1];
      cursor = { at: last.cursor_at || String(last.first_contact_at), id: last.id };
    }
    const allIds = remaining.map((l) => String(l.id));
    const distinctPeople = dedupeWaitingLeadPeople(remaining);
    return distinctPeople.slice(0, MAX_PER_SECTION).map((row) => ({
      ...row,
      total_count: distinctPeople.length,
      all_ids: allIds,
    }));
  } catch (err) {
    // Strip Knex query bindings (phone numbers / emails from judgeLeads or
    // openLeadIdentities) before the error reaches logs (AGENTS.md PII rule).
    const safeCode = String(err?.code || err?.name || 'DIGITAL_LEADS_QUERY_FAILED');
    throw Object.assign(new Error(`digital leads query failed (${safeCode})`), { code: safeCode });
  }
}

module.exports = {
  _private: {
    loadCallbackCalls,
    loadDroppedFollowUps,
    loadUnansweredThreads,
    loadOpenServiceRequests,
    loadUnworkedDigitalLeads,
  },
};
