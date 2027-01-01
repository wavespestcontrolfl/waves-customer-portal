'use strict';

// Daily owner exception email: quotes promised on calls that never went out.
//
// The call pipeline already knows when work is owed — the extraction sets
// quote_promised ("WORK IS STILL OWED to the caller after hangup") and
// decideDisposition maps it to estimate_send — but the only surfacing is a
// one-shot bell at call-processing time that never checks whether anything
// happened. The 2026-08-05 weekly sweep found an 812-second call whose
// promised quote was 6 days old with nothing sent. This watcher closes that
// loop: any call that promised a quote >24h ago with no estimate sent AFTER
// the call, across every linkage route, lands in one morning ACT email.
//
// "Sent" means estimates.sent_at IS NOT NULL — the single-writer, post-send
// stamp (same reasoning as wdo-report-attention.js: status can lie in both
// directions, sent_at cannot). The disposition alone is NOT the trigger:
// booked/complaint outrank estimate_send in decideDisposition, so a call
// that booked a job AND promised a quote never carries the label — the raw
// quote_promised extraction flag is OR'd in to cover that class.
//
// Exception-based: a quiet window sends nothing. Live by default with a
// kill switch (PROMISED_ESTIMATE_WATCHER_DISABLED=1). Cron: daily 7:12am ET
// in scheduler.js, inside runExclusive.

const sendgrid = require('./sendgrid-mail');
const logger = require('./logger');
const { deliverOpsDigest, fullSetItemKeys } = require('./ops-digest');
const { retireIfClean } = require('./ops-digest-fall-off');
const db = require('../models/db');
const { isInternalEmailRecipient } = require('../utils/internal-email-recipients');
const { etDateString } = require('../utils/datetime-et');
const { askedServiceLinesRequired, estimatesCoverAskedLines } = require('./call-estimate-service-match');
const { deliveryInstantSql } = require('./self-serve-estimates');

const watcherDisabled = () => ['1', 'true', 'on']
  .includes(String(process.env.PROMISED_ESTIMATE_WATCHER_DISABLED || '').toLowerCase());
const watcherEmail = () => process.env.PROMISED_ESTIMATE_WATCHER_EMAIL || 'contact@wavespestcontrol.com';
const fromEmail = () => process.env.SENDGRID_FROM_EMAIL || 'contact@wavespestcontrol.com';
const FROM_NAME = process.env.SENDGRID_FROM_NAME || 'Waves Pest Control';
const adminPortalUrl = () => (process.env.ADMIN_PORTAL_URL || 'https://portal.wavespestcontrol.com').replace(/\/+$/, '');

// The promise window: calls younger than this may legitimately still be
// in-progress; the estimate lanes send same-day when they work.
const GRACE_HOURS = 24;
const MAX_ROWS = 25;

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 4 ? `…${digits.slice(-4)}` : '(unknown)';
}

// A promise is KEPT when an estimate with sent_at AFTER the call exists via
// any linkage route: (a) estimator-engine provenance (exact), (b) the lead
// hop through twilio_call_sid, (c) shared customer_id, (d) normalized-phone
// match. sent_at > call time is essential — repeat callers usually have an
// older sent estimate on the same phone that must not self-clear the row.
// Owned by the Owed lane once the commitments feature tracks this promise
// as a LIVE row — ONLY while GATE_CALL_COMMITMENTS is on. Off (a rollback
// after rows were recorded), the commitments watchdog is a no-op, so this
// email must keep covering those calls or nothing pages them. A stale
// untouched AI row (a reprocess no longer detected it — staleAiRowSql) is
// not in the queue either, so it must not stand this lane down: the call's
// own flags decide, exactly as before the row existed. Used by this lane
// only — the callbacks digest keeps its same-day coverage and never hands
// off. Static SQL, no user input; `c` is the call_log alias of the
// enclosing query.
function commitmentsHandoffClause(kind) {
  const { isEnabled } = require('../config/feature-gates');
  if (!isEnabled('callCommitments')) return '';
  const { staleAiRowSql } = require('./call-commitments');
  return `AND NOT EXISTS (
        SELECT 1 FROM call_commitments cc
        WHERE cc.call_log_id = c.id AND cc.kind = '${kind}'
          AND NOT ${staleAiRowSql('cc')}
      )`;
}

// The kept-estimate test, in three parts so the digest can ask two questions of it:
// "is the promise kept by an exact/phone/same-customer estimate?" (KEPT_HEAD +
// KEPT_LEGS) and "which estimates clear it ONLY through a duplicate-record
// owner?" (KEPT_HEAD + DUPLICATE_OWNER_LEG), whose service line is then vetted in
// JS (estimateMatchesAsk). Static SQL, no user input; `c` is the call_log alias.
const KEPT_HEAD = `
        FROM estimates e
        WHERE e.sent_at IS NOT NULL
          -- Report click-to-estimate mints stamp sent_at for the
          -- publish-without-delivery shape but were never DELIVERED —
          -- a report tap after a promised-quote call must not erase the
          -- obligation (in-hook audit r7b P1 on #3391). A mint an operator
          -- LATER actually sent is a real handoff, though (GitHub round
          -- P2): the witness is deliveryState.lastDeliveredAt — advanced
          -- by sendEstimateNow ONLY on real handoffs (stampChannels' own
          -- suppression-sentinel line), carried forward by suppressed
          -- later attempts, merged even when a concurrent accept wins the
          -- send claim. Compared against the post-call boundary (uncapped
          -- audit on 573ee332e): a delivery that predates the promise plus
          -- a suppressed later attempt (which advances sent_at but not this
          -- stamp) must not keep it. It stands in for sent_at, compared
          -- ONCE (codex pre-push P1): a mint's sent_at is the mint stamp,
          -- which an acceptance during a later staff send keeps, so a quote
          -- minted before the call and delivered after it keeps the promise.
          -- plan_restart mints share the shape (C4 restart taps publish
          -- without delivery too — codex GH #3671 r8 P1), and so do
          -- plan_start mints (portal pricing card, GATE_PORTAL_PLAN_START).
          -- End-of-call boundary (codex r23/r41): bridged rows end at
          -- bridge + duration; NORMAL inbound rows are inserted at RING
          -- time (bridged_at null) so their end is created_at + duration —
          -- an estimate sent mid-call must not clear a promise made later
          -- in the same call. Only recovered rows (outbound, created near
          -- call end by status callbacks) use bare created_at; adding
          -- duration there would overshoot.
          AND (CASE WHEN COALESCE(e.source, '') IN ('service_report_cta', 'plan_restart', 'plan_start')
                 THEN ${deliveryInstantSql('e', 'lastDeliveredAt')}
                 ELSE e.sent_at
               END) > CASE
            WHEN c.bridged_at IS NOT NULL THEN c.bridged_at + make_interval(secs => COALESCE(c.duration_seconds, 0))
            WHEN c.direction = 'inbound' THEN c.created_at + make_interval(secs => COALESCE(c.duration_seconds, 0))
            ELSE c.created_at
          END
`;
const KEPT_LEGS = `
               e.estimate_data #>> '{estimatorEngine,callLogId}' = c.id::text
            OR EXISTS (
                 SELECT 1 FROM leads l
                 WHERE l.twilio_call_sid = c.twilio_call_sid
                   AND (l.estimate_id = e.id OR e.estimate_data ->> 'lead_id' = l.id::text)
               )
            OR (c.customer_id IS NOT NULL AND e.customer_id = c.customer_id)
            OR (e.customer_phone IS NOT NULL
                -- Unlinked (or same-customer) estimates only (codex r12):
                -- a shared household number must not let customer B's
                -- estimate clear customer A's promise.
                -- An UNLINKED call (shared number) is cleared only by an
                -- UNLINKED estimate (codex r26): customer B's linked
                -- estimate must not clear caller A's promise.
                -- Linked call -> same-customer estimate only; unlinked
                -- call -> unlinked estimate only (codex r26/r31):
                -- commercial proposals store phone with customer_id NULL,
                -- and caller B's proposal must not clear linked caller
                -- A's promise. Exact engine/lead provenance legs above
                -- are unaffected. (A linked estimate on a number that is
                -- one person's duplicate records is the next OR leg.)
                AND ((c.customer_id IS NULL AND e.customer_id IS NULL)
                  OR e.customer_id = c.customer_id)
                AND RIGHT(REGEXP_REPLACE(e.customer_phone, '\\D', '', 'g'), 10)
                  = RIGHT(REGEXP_REPLACE(CASE WHEN c.direction = 'outbound' THEN c.to_phone ELSE c.from_phone END, '\\D', '', 'g'), 10))
`;
const DUPLICATE_OWNER_LEG = `
            -- Owner 2026-10-21 (narrowing codex #3738 P1): an UNLINKED call is
            -- also cleared by a LINKED estimate when the number is not truly
            -- shared: the estimate's owner carries the caller's number, has a
            -- name, and every live customer record on that number has the
            -- same normalized first+last name (one person's duplicate
            -- records). Two different names on one number clear nothing.
            (c.customer_id IS NULL AND e.customer_id IS NOT NULL AND EXISTS (
                 SELECT 1 FROM customers o
                 WHERE o.id = e.customer_id AND o.deleted_at IS NULL
                   AND RIGHT(REGEXP_REPLACE(COALESCE(o.phone, ''), '\\D', '', 'g'), 10)
                     = RIGHT(REGEXP_REPLACE(CASE WHEN c.direction = 'outbound' THEN c.to_phone ELSE c.from_phone END, '\\D', '', 'g'), 10)
                   AND LENGTH(RIGHT(REGEXP_REPLACE(COALESCE(o.phone, ''), '\\D', '', 'g'), 10)) = 10
                   -- A blank or placeholder name is no identity: if the owner has
                   -- one, or any other live record on the number differs from the
                   -- owner's (so also a placeholder-named one), nothing clears.
                   AND BTRIM(REGEXP_REPLACE(LOWER(COALESCE(o.first_name, '') || ' ' || COALESCE(o.last_name, '')), '[^[:alnum:]]+', ' ', 'g')) <> ''
                   AND BTRIM(REGEXP_REPLACE(LOWER(COALESCE(o.first_name, '') || ' ' || COALESCE(o.last_name, '')), '[^[:alnum:]]+', ' ', 'g')) !~* :placeholderRe
                   AND NOT EXISTS (
                     SELECT 1 FROM customers x
                     WHERE x.deleted_at IS NULL
                       AND RIGHT(REGEXP_REPLACE(COALESCE(x.phone, ''), '\\D', '', 'g'), 10)
                         = RIGHT(REGEXP_REPLACE(COALESCE(o.phone, ''), '\\D', '', 'g'), 10)
                       AND BTRIM(REGEXP_REPLACE(LOWER(COALESCE(x.first_name, '') || ' ' || COALESCE(x.last_name, '')), '[^[:alnum:]]+', ' ', 'g'))
                         IS DISTINCT FROM BTRIM(REGEXP_REPLACE(LOWER(COALESCE(o.first_name, '') || ' ' || COALESCE(o.last_name, '')), '[^[:alnum:]]+', ' ', 'g'))
                   )))
`;

// Every estimate one of the legs above could name for the call, found by index. It only saves reading every estimate for
// every call: the legs still decide, so this list may hold too many but never too few. A new or wider leg needs its
// line here. caller and owner_phones are set up in loadUnkeptPromises.
const CANDIDATE_IDS = `
            SELECT x.id FROM estimates x WHERE x.estimate_data #>> '{estimatorEngine,callLogId}' = c.id::text
            UNION ALL
            SELECT l.estimate_id FROM leads l WHERE l.twilio_call_sid = c.twilio_call_sid
            UNION ALL
            SELECT x.id FROM leads l JOIN estimates x ON x.estimate_data ->> 'lead_id' = l.id::text
            WHERE l.twilio_call_sid = c.twilio_call_sid
            UNION ALL
            SELECT x.id FROM estimates x WHERE x.customer_id = c.customer_id
            UNION ALL
            SELECT x.id FROM estimates x WHERE c.customer_id IS NULL AND x.customer_id IS NULL
              AND RIGHT(REGEXP_REPLACE(x.customer_phone, '\\D', '', 'g'), 10) = caller.phone10
            UNION ALL
            SELECT x.id FROM owner_phones o JOIN estimates x ON x.customer_id = o.id
            WHERE c.customer_id IS NULL AND o.phone10 = caller.phone10
`;

// conn: the caller's connection (the retention sweep's live check passes its own); defaults to the app db.
async function loadUnkeptPromises(conn, { limit = MAX_ROWS, includeAskedSource = false, since = null } = {}) {
  const q = conn || db;
  const { PLACEHOLDER_NAME_SQL_RE } = require('./call-commitments');
  const sinceClause = since ? 'AND c.created_at >= :since' : '';
  const bindings = { graceHours: GRACE_HOURS, placeholderRe: PLACEHOLDER_NAME_SQL_RE };
  if (since) bindings.since = since instanceof Date ? since.toISOString() : since;
  const { rows } = await q.raw(
    `
    WITH owner_phones AS MATERIALIZED (
      SELECT id, RIGHT(REGEXP_REPLACE(phone, '\\D', '', 'g'), 10) AS phone10 FROM customers WHERE phone IS NOT NULL
    )
    SELECT c.id, c.created_at, c.customer_id, c.disposition,
           c.ai_extraction_enriched AS asked_source,
           -- All qualifying estimates sent after this call (direct, same-customer,
           -- phone, or same-person duplicate record). JS checks full required
           -- service-line coverage so a partial single-line estimate never clears
           -- a multi-service quote promise.
           (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', e.id, 'service_interest', e.service_interest,
                                                         'estimate_data', e.estimate_data, 'pricing_authority', e.pricing_authority)), '[]'::jsonb)
            ${KEPT_HEAD}
              AND e.id IN (${CANDIDATE_IDS})
              AND ((${KEPT_LEGS}) OR (${DUPLICATE_OWNER_LEG}))) AS candidate_estimates,
           CASE WHEN c.direction = 'outbound' THEN c.to_phone ELSE c.from_phone END AS from_phone,
           c.duration_seconds,
           COALESCE(NULLIF(TRIM(cu.first_name || ' ' || COALESCE(cu.last_name, '')), ''), NULL) AS customer_name,
           LEFT(COALESCE(c.call_summary, c.lead_synopsis, ''), 200) AS summary
    FROM call_log c
    LEFT JOIN customers cu ON cu.id = c.customer_id
    CROSS JOIN LATERAL (SELECT RIGHT(REGEXP_REPLACE(
      CASE WHEN c.direction = 'outbound' THEN c.to_phone ELSE c.from_phone END, '\\D', '', 'g'), 10) AS phone10) AS caller
    WHERE c.created_at < now() - (:graceHours * interval '1 hour')
      ${sinceClause}
      -- No lower date bound: an unresolved promise leaves this lane only
      -- when fulfilled, never merely because its call aged past 30 days.
      -- The PROMISE signal is required: decideDisposition maps a mere
      -- quote_requested to estimate_send too, and a caller who only asked
      -- for pricing is not a broken promise (codex r2).
      -- V2 enriched extraction ONLY (codex r5): V1 ai_extraction is the
      -- deprecated legacy source downstream composers no longer read.
      AND c.ai_extraction_enriched #>> '{service_request,quote_promised}' = 'true'
      -- Only validated V2 payloads: schema_failed extractions are kept for
      -- audit and must not drive owner alerts (codex r6).
      AND c.v2_extraction_status = 'valid'
      AND (c.disposition IS NULL
           OR c.disposition NOT IN ('spam_discarded', 'wrong_number_closed'))
      -- Owned by the Owed lane once the commitments feature tracks this
      -- promise as a row (GATE_CALL_COMMITMENTS on): the queue and its
      -- overdue bell carry it, so this email stands down for that call.
      -- Calls processed before the flip keep this coverage until they
      -- resolve; gate off, every call keeps it (commitmentsHandoffClause).
      ${commitmentsHandoffClause('send_estimate')}
    -- Newest-first (codex r11): oldest-first pinned the same backlog ten
    -- forever while newer broken promises hid in the overflow count.
    ORDER BY c.created_at DESC, c.id DESC
    `,
    bindings,
  );
  // A promise is kept only when the candidate estimate(s) sent after this call
  // cover EVERY required service line the caller asked about (fail-safe: only
  // a clear conflict rejects, so custom/unclassifiable estimates still clear).
  // The page, its total, oldest age and full-set identity are computed AFTER
  // this, so a still-owed promise is never lost to the page limit.
  // Nor is a quote still owed to a customer who has left since the call (owner 2026-12-28).
  const owed = (await require('./customer-stages').loadCustomerLeft(q, rows)).filter((r) => {
    if (r.customer_left_at) return false;
    const candidates = Array.isArray(r.candidate_estimates)
      ? r.candidate_estimates
      : (Array.isArray(r.duplicate_owner_estimates) ? r.duplicate_owner_estimates : []);
    if (!candidates.length) return true;
    const asked = askedServiceLinesRequired(r.asked_source);
    return !estimatesCoverAskedLines(asked, candidates);
  });
  const oldest = owed.reduce((min, r) => (min == null || new Date(r.created_at) < new Date(min) ? r.created_at : min), null);
  const allIds = owed.map((r) => String(r.id));
  const sliced = limit == null ? owed : owed.slice(0, limit);
  return sliced.map(({ asked_source, candidate_estimates: _cand, duplicate_owner_estimates: _dup, ...r }) => ({
    ...r,
    ...(includeAskedSource ? { asked_source } : {}),
    total_count: owed.length,
    oldest_created_at: oldest,
    all_ids: allIds,
  }));
}

function ageDays(createdAt) {
  const ms = Date.now() - new Date(createdAt).getTime();
  return Math.max(1, Math.floor(ms / (24 * 60 * 60 * 1000)));
}

// Pure composition: null = every promise was kept (the common, quiet case).
function composePromisedEstimateDigest(rows) {
  const promises = (rows || []).filter(Boolean);
  if (!promises.length) return null;

  // Oldest across the FULL set (codex r12): the newest-first page hides
  // the true backlog head.
  const oldest = promises[0]?.oldest_created_at
    ? ageDays(promises[0].oldest_created_at)
    : Math.max(...promises.map((r) => ageDays(r.created_at)));
  const total = Number(promises[0]?.total_count) > 0 ? Number(promises[0].total_count) : promises.length;
  const subject = `ACT: ${total} promised quote${total === 1 ? '' : 's'} never went out — oldest ${oldest}d`;

  const lines = promises.map((r) => {
    const day = etDateString(new Date(r.created_at));
    const who = r.customer_name || maskPhone(r.from_phone);
    const mins = r.duration_seconds ? `${Math.round(r.duration_seconds / 60)}min call` : 'call';
    const summary = String(r.summary || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    return { day, who, mins, summary, age: ageDays(r.created_at), callId: r.id };
  });

  const text = [
    `${promises.length} call${promises.length === 1 ? '' : 's'} where a quote was promised and no estimate has been sent since. Oldest is ${oldest} day${oldest === 1 ? '' : 's'} old.`,
    '',
    ...lines.map((l) => `- ${l.day} (${l.age}d ago) ${l.who} — ${l.mins}${l.summary ? `: ${l.summary}` : ''}`),
    ...(total > lines.length ? [`…and ${total - lines.length} more not shown`] : []),
    '',
    `Calls: ${adminPortalUrl()}/admin/communications#tab=calls`,
  ].join('\n');
  const html = [
    `<p>${promises.length} call${promises.length === 1 ? '' : 's'} where a quote was promised and <strong>no estimate has been sent since</strong>. Oldest is ${oldest} day${oldest === 1 ? '' : 's'} old.</p>`,
    `<ul style="margin:0 0 12px 18px;padding:0;">${lines.map((l) =>
      `<li style="margin:0 0 6px 0;">${esc(l.day)} (<strong>${esc(l.age)}d ago</strong>) ${esc(l.who)} — ${esc(l.mins)}${l.summary ? `: ${esc(l.summary)}` : ''}</li>`,
    ).join('')}</ul>`,
    ...(total > lines.length ? [`<p>…and ${total - lines.length} more not shown</p>`] : []),
    `<p><a href="${esc(adminPortalUrl())}/admin/communications#tab=calls">Open call log</a></p>`,
  ].join('\n');

  // Admin-alerts-brevity scope (owner ruling 2026-09-28): short bell copy;
  // the full list still lands in `detail`.
  const headline = `Estimates — ${total} promised quote${total === 1 ? '' : 's'} not sent`;
  const summary = `Oldest is ${oldest} day${oldest === 1 ? '' : 's'}.`;
  // Item identity (admin-alerts-ring-v2 follow-up): the shown page's own
  // call ids — a count-only digest can't otherwise tell "same 25" from "25
  // different calls" when the backlog churns at a flat size.
  // Full-set identity (all_ids rides every row, computed before LIMIT), so
  // a promise past the page cap is still tracked.
  const itemKeys = fullSetItemKeys(promises);
  return { subject, text, html, count: total, oldestDays: oldest, headline, summary, itemKeys };
}

// Durable daily-send guard — same rationale as turf-variance-digest.js.
const SEND_MARKER_KEY = 'promised-estimate-watcher';
const TWENTY_HOURS_MS = 20 * 60 * 60 * 1000;

async function sentRecently() {
  try {
    const row = await db('ops_email_send_state').where({ email_key: SEND_MARKER_KEY }).first('last_sent_at');
    return Boolean(row?.last_sent_at && (Date.now() - new Date(row.last_sent_at).getTime()) < TWENTY_HOURS_MS);
  } catch (err) {
    logger.warn(`[promised-estimate-watcher] send-marker read failed (${err.message}) — proceeding without the guard`);
    return false;
  }
}

async function stampSendMarker() {
  try {
    const now = new Date();
    await db('ops_email_send_state')
      .insert({ email_key: SEND_MARKER_KEY, last_sent_at: now, updated_at: now })
      .onConflict('email_key')
      .merge({ last_sent_at: now, updated_at: now });
  } catch (err) {
    logger.warn(`[promised-estimate-watcher] send-marker write failed (${err.message}) — next tick may re-send`);
  }
}

async function runPromisedEstimateWatcher(opts = {}) {
  let rows;
  try {
    rows = await (opts.loadRows || loadUnkeptPromises)();
  } catch (err) {
    logger.error(`[promised-estimate-watcher] query failed: ${err.message}`);
    return { skipped: 'query_failed' };
  }

  const composed = composePromisedEstimateDigest(rows);
  if (!composed) {
    await retireIfClean('promised-estimate', { lockKey: 'ops-digest:promised-estimate' }); // fall-off: no promised quote outstanding
    return { skipped: 'nothing_found' };
  }

  if (await (opts.sentRecently || sentRecently)()) return { skipped: 'recent_send' };

  if (watcherDisabled()) {
    logger.info(`[promised-estimate-watcher] disabled — would send ${composed.count} row(s)`);
    return { skipped: 'disabled', ...composed };
  }

  const mailer = opts.sendgrid || sendgrid;
  if (typeof mailer.isConfigured === 'function' && !mailer.isConfigured()) {
    logger.warn('[promised-estimate-watcher] mailer not configured — skipping send');
    return { skipped: 'unconfigured', ...composed };
  }

  // FAIL CLOSED: owner/internal inboxes only.
  const to = watcherEmail();
  if (!isInternalEmailRecipient(to)) {
    logger.warn('[promised-estimate-watcher] recipient is not an internal address — skipping send; set a valid PROMISED_ESTIMATE_WATCHER_EMAIL');
    return { skipped: 'recipient', ...composed };
  }

  try {
    await deliverOpsDigest({
      fallOff: true, // retired by retireIfClean on the clean run
      // Standing backlog summary stays on Activity, off the phone bell (owner 2026-09-30 #5, 2026-12-02).
      audience: 'fyi',
      key: 'promised-estimate',
      subject: composed.subject,
      html: composed.html,
      text: composed.text,
      headline: composed.headline,
      summary: composed.summary,
      count: composed.count,
      itemKeys: composed.itemKeys,
      link: '/admin/pipeline',
      // No rolling window: notifyAdmin's window is measured from created_at,
      // which refreshOnDedupe never advances, so a gap standing longer than
      // the window would mint a second row. retireIfClean drops the key on
      // the clean run, so a new episode still rings (pre-push audit P1).
      dedupeKey: 'ops-digest:promised-estimate',
      refreshOnDedupe: true,
      // The quiet policy holds this row while the list stands (RERING
      // 'promised-estimate'); a row it closed before that hold shipped rings
      // again on the next run instead of staying done with 94 calls owed.
      ringAfterQuietClose: true,
      sendEmail: () => mailer.sendOne({
        to,
        fromEmail: fromEmail(),
        fromName: FROM_NAME,
        subject: composed.subject,
        html: composed.html,
        text: composed.text,
        categories: ['ops', 'promised-estimate'],
        suppressErrorLog: true,
      }),
    });
  } catch (err) {
    logger.error(`[promised-estimate-watcher] send failed (status ${Number.isInteger(err?.status) ? err.status : 'network'})`);
    return { sent: false, error: true, ...composed };
  }
  await (opts.stampSendMarker || stampSendMarker)();
  logger.info(`[promised-estimate-watcher] sent: ${composed.count} unkept promise(s), oldest ${composed.oldestDays}d`);
  return { sent: true, ...composed };
}

module.exports = {
  commitmentsHandoffClause,
  runPromisedEstimateWatcher,
  _private: { composePromisedEstimateDigest, loadUnkeptPromises },
};
