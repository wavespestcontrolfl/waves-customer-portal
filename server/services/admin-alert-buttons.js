'use strict';

// Buttons on admin bell rows (docs/admin-notifications.md section 2, part 9; owner 2026-10-29 "ok go"). The
// server sets a row's buttons when it raises the row (composeAdminAlert `buttons`, kept as metadata.buttons);
// this module serves them to the bell and runs a tap. Each kind is a handler that repeats a step a page already
// offers, through the same server function, after reading its record again; it never trusts the row's words.
// Admin role only. One tap runs at a time on a row; each tap is recorded on it, and a successful one closes it.

const db = require('../models/db');
const logger = require('./logger');
const NotificationService = require('./notification-service');
const { buttonViolations } = require('./admin-alert-compose');

// kind -> its handler { live() -> boolean, run({ row, item, technicianId, claimedVersion }), visibleItems? }. A run
// answers { ok: true, message, resolution, closed?, keepOpen? } or { ok: false, code, message, close? }: `closed` says
// the step already closed the row itself (fenced), `keepOpen` that the step leaves the row open (Call: a call can
// ring out, so the row's own done-when closes it), `close` is the resolution for a row whose record was already
// answered elsewhere. The optional `visibleItems(rows)` answers, when the bell list is served, which of each row's
// stored buttons its record allows now (Map row id -> item ids; a row it leaves out serves none); the tap still
// checks again. Required at call time: serving the bell list loads no emitter. A kind whose step texts or emails a customer, moves money or flips a gate needs the owner's ruling
// for that kind first (section 2, part 9).
const KINDS = {
  // Owner 2026-10-29 "ok go": Confirm is offered only when the tap sends nothing and moves no money.
  referral_inbound: () => require('./referral-inbound-bell').buttonHandler,
  // Owner 2026-12-28: a friend a member gave us ahead of time joined. The same rule: a tap sends nothing and moves no money.
  referral_joined: () => require('./referral-joined-bell').buttonHandler,
  // Owner 2026-10-29 "ok go" (PR 2): close-only buttons. The step is the bell's own Done with the button's note.
  close_note: () => closeNoteHandler,
  // Owner 2026-10-29 "bid buttons, as a trial": No bid, and Bid once the due date is confirmed. The Bid desk's save step.
  bid_decision: () => require('./bid-desk/alert-buttons').buttonHandler,
  // Owner 2026-11-02 ("cant we add a call button"): Call on a row about one caller, the linked page's own Call step;
  // the row stays open. A row's close-only button rides along (alert-call-button.js).
  call_back: () => require('./alert-call-button').buttonHandler,
  // Owner 2026-11-02 "C": Save to profile and One visit only on the SMS reader's review bell. Save writes the
  // profile through the SMS lane's shared writer; neither button sends anything to a customer.
  text_note: () => require('./sms-text-note-buttons').buttonHandler,
  // Owner plan A 2026-11-02 "Your word list goes to Google automatically, and the advisor drafts new words for your one-click
  // yes or no. Every block can be undone.": Add / Decline on an ads-advisor word. The Ads page's own decide step; Undo is on that page.
  negative_keyword: () => require('./ads/negative-keyword-buttons').buttonHandler,
  // Owner 2026-11-24 "do whateverr you rec" (Bill and send): on the "Completed first visit needs manual billing" bell,
  // one invoice for the visit and the setup fee, created and sent through the bar's create and send steps.
  // GATE_SETUP_FEE_BILL_BUTTON.
  setup_fee_bill: () => require('./setup-fee-bill-button').buttonHandler,
  // Owner 2026-11-27 ("build hold"): suggest holding a visit when a customer says "I'll get back to you" on a call or text.
  visit_hold_suggestion: () => require('./visit-hold-suggestions').buttonHandler,
  // Account Integrity Phase 3 (GATE_INTEGRITY_PROPOSAL_BUTTONS, $0/mo, zero texts): 1-tap loyalty tier badge sync only.
  integrity_tier_badge: () => require('./account-integrity-tier-button').buttonHandler,
  // Owner 2026-12-14 ("ok do your rec"): 1-tap Approve & send on held AI estimate draft bells (plus Call fallback).
  estimate_draft_send: () => require('./estimate-draft-send-button').buttonHandler,
  // Owner 2026-12-24 ("ok go ahead"): Merge, Tie to home and Not a duplicate on an alert about two customer records.
  customer_duplicate: () => require('./duplicate-alert-buttons').buttonHandler,
  // Owner 2027-01-01 (automatic paychecks): Hold on the notice the day before pay goes out. It only stops money.
  payroll_auto_hold: () => require('./payroll-auto-pay').buttonHandler,
  // Owner 2027-01-01 (returns the portal files itself): Hold, and Try again, which only brings a new notice.
  payroll_efile: () => require('./payroll-efile').buttonHandler,
};

// Close-only buttons an emitter puts on its row: Handled on a customer's texts, Called back on a call-back
// follow-up and a missed call. A tap sends no reply and places no call.
const CLOSE_NOTES = { handled: 'Handled', called_back: 'Called back' };
const closeNoteButtons = (id) => ({ kind: 'close_note', items: [{ id, label: CLOSE_NOTES[id] }] });

// The bell's own Done (PUT /api/admin/notifications/:id/done), with the button's label as the resolution: the
// row is marked done by the person, then a text follow-up it speaks for is settled, as Done settles it. Fenced
// like Done: only while the row is still the version this tap claimed, so a new text that rewrote the row
// meanwhile is never marked handled unseen.
const closeNoteHandler = {
  live: () => true,
  async run({ row, item, technicianId, claimedVersion }) {
    const resolution = Object.hasOwn(CLOSE_NOTES, item.id) ? CLOSE_NOTES[item.id] : null;
    if (!resolution) return { ok: false, code: 'unknown_action', message: 'This button is not known.' };
    const updated = await NotificationService.markAdminDone([row.id], {
      by: String(technicianId), resolution, role: 'admin', expectedVersion: claimedVersion,
    });
    if (!updated) return { ok: false, code: 'changed' };
    try {
      await require('./sms-operational-actions').settleCommitmentsForDoneAlert(db, row.id, { reviewedBy: technicianId });
    } catch (err) {
      logger.warn(`[alert-buttons] follow-up not settled for alert ${row.id}: ${err.message}`);
    }
    // Closed above on the claimed version: the runner must not close it again unfenced, or a new text that
    // reopened the row since would be closed unseen.
    return { ok: true, closed: true, message: `Marked ${resolution.toLowerCase()}.`, resolution };
  },
};

function parseMetadata(value) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(value || '{}') || {}; } catch { return {}; }
}

// The row's own buttons, or null when it has none this server knows how to run.
function storedButtons(row) {
  const { buttons } = parseMetadata(row?.metadata);
  if (!buttons || buttonViolations(buttons).length || !Object.hasOwn(KINDS, buttons.kind)) return null;
  return buttons;
}

function kindLive(kind) {
  try {
    return KINDS[kind]().live() === true;
  } catch (err) {
    logger.warn(`[alert-buttons] ${kind} gate read failed: ${err.message}`);
    return false;
  }
}

// The bell list with each open row's `actions` ({ id, label, prompt? }) added: for the admin role only, never on
// a `live:` overlay row, and only while the row's kind is on. A tap sends back only the action id.
async function withAlertButtons(rows, { role } = {}) {
  if (role !== 'admin' || !Array.isArray(rows)) return rows;
  const live = new Map();
  const byKind = new Map();
  const served = rows.map((row) => {
    if (row?.done_at != null || String(row?.id || '').startsWith('live:')) return null;
    const buttons = storedButtons(row);
    if (!buttons) return null;
    if (!live.has(buttons.kind)) live.set(buttons.kind, kindLive(buttons.kind));
    if (!live.get(buttons.kind)) return null;
    if (!byKind.has(buttons.kind)) byKind.set(buttons.kind, []);
    byKind.get(buttons.kind).push({ id: row.id, metadata: parseMetadata(row.metadata) });
    return buttons;
  });
  // kind -> Map(row id -> item ids) for a kind that checks its records at serve time; no entry = every stored button.
  const allowed = new Map();
  for (const [kind, kindRows] of byKind) {
    const { visibleItems } = KINDS[kind]();
    if (typeof visibleItems !== 'function') continue;
    try {
      allowed.set(kind, await visibleItems(kindRows));
    } catch (err) {
      logger.warn(`[alert-buttons] ${kind} button check failed: ${err.message}`);
      allowed.set(kind, new Map());
    }
  }
  return rows.map((row, i) => {
    const buttons = served[i];
    if (!buttons) return row;
    const ids = allowed.get(buttons.kind)?.get(row.id);
    const items = allowed.has(buttons.kind) ? buttons.items.filter((item) => (ids || []).includes(item.id)) : buttons.items;
    if (!items.length) return row;
    return { ...row, actions: items.map(({ id, label, prompt }) => ({ id, label, ...(prompt ? { prompt } : {}) })) };
  });
}

// A tap that crashed before it finished leaves a claim; after this long another tap may take the row.
const CLAIM_TTL_SECONDS = 120;

// Claim the row for one tap, in one conditional write: only while the row is open, still the version the bell
// served, and not claimed by another tap. Of two taps at once, one runs and the other answers 409. Returns the
// row's version after the claim (the claim changes it; a step that writes the row fences on it), or null when
// this tap does not hold the row.
async function claimTap(id, version, { by, action }) {
  const VERSION = NotificationService._private.NOTIFICATION_VERSION_SQL;
  const result = await db.raw(`UPDATE notifications
       SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('buttonClaim', jsonb_build_object('by', ?::text, 'action', ?::text, 'at', now()))
     WHERE id = ? AND recipient_type = 'admin' AND done_at IS NULL AND ${VERSION} = ?
       AND (metadata->'buttonClaim' IS NULL OR (metadata->'buttonClaim'->>'at')::timestamptz < now() - (? * interval '1 second'))
     RETURNING ${VERSION} AS version`, [by, action, id, version, CLAIM_TTL_SECONDS]);
  return result?.rows?.[0]?.version || null;
}

// The tap's record, appended to the row's `buttonTaps` (a later tap never erases an earlier one), and the claim
// released. Also writes a zero-PII audit_log event for tap measurement. Best effort: the step already ran.
async function finishTap(id, tap, { category = null, buttonKind = null } = {}) {
  try {
    await db('notifications').where({ id, recipient_type: 'admin' }).update({
      metadata: db.raw("(COALESCE(metadata, '{}'::jsonb) - 'buttonClaim') || jsonb_build_object('buttonTaps', COALESCE(metadata->'buttonTaps', '[]'::jsonb) || jsonb_build_array(?::jsonb))", [JSON.stringify(tap)]),
    });
  } catch (err) {
    logger.warn(`[alert-buttons] tap not recorded on ${id}: ${err.message}`);
  }
  try {
    await require('./audit-log').auditBellButtonTap({
      actorId: tap.by,
      notificationId: id,
      category,
      buttonKind,
      actionId: tap.action,
      outcome: tap.outcome,
    });
  } catch (err) {
    logger.warn(`[alert-buttons] tap audit failed on ${id}: ${err.message}`);
  }
}

// Why a claim was lost: the row closed meanwhile, another tap holds it, or its content changed.
async function lostClaim(id) {
  const row = await db('notifications').where({ id, recipient_type: 'admin' }).first('done_at', 'metadata');
  if (!row || row.done_at != null) return reply(409, { error: 'done', message: 'That alert was already handled.' });
  if (parseMetadata(row.metadata).buttonClaim) return reply(409, { error: 'busy', message: 'Someone is already acting on this alert.' });
  return reply(409, { error: 'changed' });
}

const reply = (status, body) => ({ status, body });

/**
 * One tap: `version` is the content version the bell served for the row (the Done fence), so a button runs only
 * on the row the admin saw. Returns { status, body } for the route: 200 { success, message } when the step ran
 * (the row is then done; 200 { success, message, open: true } when the step leaves it open), 409 { error, message? }
 * when the row changed, was handled, or the step refused.
 */
async function runAlertButton({ notificationId, actionId, version, technicianId, role }) {
  if (role !== 'admin' || !technicianId) return reply(403, { error: 'Admin access required' });
  const row = await db('notifications').where({ id: notificationId, recipient_type: 'admin' })
    .first('id', 'category', 'done_at', 'metadata', db.raw(`${NotificationService._private.NOTIFICATION_VERSION_SQL} AS version`));
  if (!row) return reply(404, { error: 'not_found' });
  // A second tap, or a row closed meanwhile: nothing runs again.
  if (row.done_at != null) return reply(409, { error: 'done', message: 'That alert was already handled.' });
  if (row.version !== version) return reply(409, { error: 'changed' });
  const buttons = storedButtons(row);
  const item = buttons?.items.find((button) => button.id === actionId);
  if (!item) return reply(400, { error: 'unknown_action' });
  if (!kindLive(buttons.kind)) return reply(409, { error: 'off', message: 'These buttons are turned off. Open the alert to act on it.' });

  const by = String(technicianId);
  const claimedVersion = await claimTap(notificationId, version, { by, action: item.id });
  if (!claimedVersion) return lostClaim(notificationId);
  const tap = { action: item.id, by, at: new Date().toISOString() };
  const auditCtx = { category: row.category || null, buttonKind: buttons.kind };
  let result;
  try {
    result = await KINDS[buttons.kind]().run({ row, item, technicianId, claimedVersion });
  } catch (err) {
    await finishTap(notificationId, { ...tap, outcome: 'error' }, auditCtx);
    throw err;
  }
  await finishTap(notificationId, { ...tap, outcome: result.ok ? (result.keepOpen ? 'started' : 'done') : result.code }, auditCtx);
  // A step that leaves the row open: the bell keeps the row and reads the list again for its new version.
  if (result.ok && result.keepOpen) return reply(200, { success: true, message: result.message, open: true });
  if (result.ok) {
    // A step that answered its record elsewhere (the referral's own close) may have closed the row already;
    // this keeps that close (markAdminDone writes only an open row). A step that closed the row itself, fenced,
    // is not closed again.
    if (!result.closed) await NotificationService.markAdminDone([notificationId], { by, resolution: result.resolution, role });
    return reply(200, { success: true, message: result.message });
  }
  if (result.close) await NotificationService.markAdminDone([notificationId], { by: 'alert-button', resolution: result.close });
  return reply(409, { error: result.code, message: result.message });
}

module.exports = { withAlertButtons, runAlertButton, closeNoteButtons, _private: { KINDS, storedButtons, CLOSE_NOTES, closeNoteHandler } };
