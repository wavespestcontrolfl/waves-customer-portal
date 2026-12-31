'use strict';

/**
 * Bids > Contracts: the contracts other companies hold, and the one next step for each (owner 2026-12-30).
 *   pricing  within 6 months of the end: ask the agency for the old pricing (public records). Never an HOA.
 *   ask      within 3 months: ask the agency about the next bid.
 *   write    within 3 months: write to the HOA or condo.
 * An email goes out only when a person taps Send. The 3-month step also rings the admin bell, once per end date.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { daysLeft } = require('./rules');
const { etParts, parseETDateTime } = require('../../utils/datetime-et');
const { composeAdminAlert, cutAtWord, MAX_WHY_CHARS } = require('../admin-alert-compose');
const { raiseAdminAlertWithReopen, openAdminAlertKeys, closeAdminAlertKeys } = require('../admin-alert-episodes');
const { fitAction, shortDateET } = require('../admin-alert-names');
const { plain } = require('./alerts');

const ALERT_PREFIX = 'bid-desk:contract:';
const AREA = 'Estimates';
const THREE_MONTHS = 92;
const SIX_MONTHS = 183;
const FIELDS = ['name', 'buyer', 'holder', 'yearly_price', 'renewals_left', 'email', 'is_hoa', 'asked_step', 'asked_at', 'asked_unsure'];

// The end date as a moment on that Eastern day, so no time zone moves it to the day before.
const endOf = (row) => parseETDateTime(`${row.ends_on}T12:00`);

function stepOf(row, now = new Date()) {
  const days = daysLeft(endOf(row), now);
  if (days <= THREE_MONTHS) return row.is_hoa ? 'write' : 'ask';
  return days <= SIX_MONTHS && !row.is_hoa ? 'pricing' : null;
}

const read = (conn = db) => conn('bid_contracts').select('id', ...FIELDS, conn.raw('ends_on::text AS ends_on'));

const present = (row, now) => ({
  ...row,
  yearly_price: row.yearly_price == null ? null : Number(row.yearly_price),
  days_left: daysLeft(endOf(row), now),
  step: stepOf(row, now),
});

async function listContracts({ now = new Date() } = {}) {
  const rows = await read().orderBy([{ column: 'ends_on' }, { column: 'name' }, { column: 'id' }]);
  return rows.map((row) => present(row, now));
}

const createContract = (value) => db('bid_contracts').insert(value);

// A new end date starts a new term, so what was sent for the old one no longer counts.
const newTerm = { asked_step: null, asked_at: null, asked_unsure: false };

/** Saves the form. Returns how many contracts it changed (0 = not found). */
function updateContract(id, value) {
  return db('bid_contracts').where({ id }).update({
    ...value,
    asked_step: db.raw('CASE WHEN ends_on = ?::date THEN asked_step END', [value.ends_on]),
    asked_at: db.raw('CASE WHEN ends_on = ?::date THEN asked_at END', [value.ends_on]),
    asked_unsure: db.raw('asked_unsure AND ends_on = ?::date', [value.ends_on]),
    updated_at: db.fn.now(),
  });
}

/** Uses one renewal. `from` is the end date the operator saw, so a second tap never renews twice. */
function renewContract(id, { from, ends_on: endsOn }) {
  return db('bid_contracts').where({ id, ends_on: from }).update({
    ends_on: endsOn, renewals_left: db.raw('GREATEST(renewals_left - 1, 0)'), ...newTerm, updated_at: db.fn.now(),
  });
}

// Records the email as "may have gone out" before Gmail is called, so neither a second tap nor a restart sends it twice. An unsure
// one can be sent again only by someone who saw that it was unsure (`seen`, its asked_at).
function claimSend(row, step, seen, now) {
  return db('bid_contracts').where({ id: row.id, ends_on: row.ends_on })
    .where((q) => q.whereRaw('asked_step IS DISTINCT FROM ?', [step]).orWhere({ asked_unsure: true, asked_at: seen }))
    .update({ asked_step: step, asked_at: now, asked_unsure: true, updated_at: db.fn.now() });
}

/**
 * Sends the step's email from the office mailbox and records it. `step`, `ends_on` and `asked_at` are what the operator saw.
 * Returns { status, json } for the route; 202 means Gmail may have sent it, and the contract then says so.
 */
async function sendContractEmail(id, { step, ends_on: endsOn, asked_at: seen, to, subject, message }, { now = new Date() } = {}) {
  const row = await read().where({ id }).first();
  if (!row) return { status: 404, json: { error: 'Not found' } };
  if (row.ends_on !== endsOn || stepOf(row, now) !== step) return { status: 409, json: { error: 'This contract changed since you opened it. Reload and try again.' } };
  if (!(await claimSend(row, step, seen, now))) return { status: 409, json: { error: 'This email may have already gone out. Check the Sent folder, then reload.' } };
  const { sendEmailMessage, encodeEmailBody } = require('../email/send-message');
  const sent = await sendEmailMessage({ to, subject, body: encodeEmailBody(message) });
  const claimed = db('bid_contracts').where({ id, asked_step: step, asked_at: now });
  if (sent.status === 200) {
    await claimed.update({ asked_unsure: false, email: db.raw("COALESCE(NULLIF(email, ''), ?)", [to]), updated_at: db.fn.now() });
    return { status: 200, json: { ok: true } };
  }
  // Gmail refused it: the contract goes back to what it said before.
  if (sent.status !== 202) await claimed.update({ asked_step: row.asked_step, asked_at: row.asked_at, asked_unsure: row.asked_unsure });
  return sent;
}

// ---------- the 3-month alert ----------

const keyOf = (row) => `${ALERT_PREFIX}${row.id}:${row.ends_on}`;

function renewalWords(row) {
  if (row.is_hoa) return '';
  if (!row.renewals_left) return ' with no renewals left';
  return ` with ${row.renewals_left} renewal${row.renewals_left === 1 ? '' : 's'} left`;
}

function contractSpec(row) {
  const buyer = plain(row.buyer, 'the agency');
  const tail = ` ends ${shortDateET(endOf(row))}${renewalWords(row)}.`;
  return {
    area: AREA,
    action: fitAction(AREA, buyer, row.is_hoa ? [(n) => `write to ${n}`] : [(n) => `ask ${n} about the new bid`, (n) => `ask ${n}`]),
    why: `${cutAtWord(plain(row.name, 'The contract'), MAX_WHY_CHARS - tail.length)}${tail}`,
    severity: 'needs-you',
    link: `/admin/bids?tab=contracts&contract=${row.id}`,
    subject: { type: 'lead', id: row.id },
    doneWhen: 'contract_asked',
    who: 'person',
  };
}

function inHours(now) {
  const { hour, dayOfWeek } = etParts(now);
  return dayOfWeek !== 0 && hour >= 8 && hour < 18;
}

/** Rings for each contract at its 3-month step and closes the alerts that are done. Never throws. */
async function syncContractAlerts({ now = new Date() } = {}) {
  try {
    const isSent = (row) => row.asked_step === stepOf(row, now) && !row.asked_unsure;
    const due = (await read()).filter((row) => ['ask', 'write'].includes(stepOf(row, now)) && !isSent(row));
    const wanted = new Set(due.map(keyOf));
    const open = await openAdminAlertKeys(db, ALERT_PREFIX);
    await closeAdminAlertKeys(db, open.filter((key) => !wanted.has(key)), 'contract_asked', { now, resolution: 'Written to, or the end date changed' });
    if (!inHours(now)) return due.length;
    // One that already ended stays in the list but never rings.
    for (const row of due.filter((entry) => daysLeft(endOf(entry), now) >= 0)) {
      const { headline, why, link, metadata } = composeAdminAlert(contractSpec(row));
      await raiseAdminAlertWithReopen('lead', headline, why, { bell: true, dedupeKey: keyOf(row), link, metadata });
    }
    return due.length;
  } catch (err) {
    logger.error(`[bid-desk] contract alerts failed: ${require('../notification-service').safeErrorSummary(err)}`);
    return 0;
  }
}

module.exports = { listContracts, createContract, updateContract, renewContract, sendContractEmail, syncContractAlerts, stepOf, contractSpec };
