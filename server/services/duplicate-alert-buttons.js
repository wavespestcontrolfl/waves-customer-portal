'use strict';

// Merge / Tie to home / Not a duplicate on an alert about two customer records (owner 2026-12-24 "ok go ahead";
// docs/admin-notifications.md section 2, part 9, kind customer_duplicate). Each is the Duplicates page's own step, checked
// again at the tap. No step texts, emails or bills anyone.
//
// Merge is offered only for a pair the page can merge without losing anything: not two Stripe profiles, not two addresses
// (the page asks which one to keep) and not two people. A tap refuses when the merge would clear a permission to text.

const db = require('../models/db');
const { fullName } = require('./admin-alert-names');
const { buttonViolations } = require('./admin-alert-compose');

const KIND = 'customer_duplicate';
const PAIR_KINDS = ['phone', 'same_address'];
const nameOf = (row) => fullName(row) || 'the customer with no name';

function mergePrompt(winner, loser) {
  const [kept, other] = [nameOf(winner), nameOf(loser)];
  const end = 'which cannot be undone with one tap?';
  const asked = kept.toLowerCase() === other.toLowerCase() ? `Merge the two ${kept} records, ${end}` : `Merge ${other} into ${kept}, ${end}`;
  // A name can break the alert rules ("J. Sample" reads as two sentences), and then the alert would never ring.
  const broken = buttonViolations({ kind: KIND, items: [{ id: 'merge', label: 'Merge', prompt: asked }] }).length;
  return broken ? `Merge these two records, ${end}` : asked;
}

const mergeable = ({ kind, tier, reasons = [], winner, loser }) => PAIR_KINDS.includes(kind) && tier !== 'red'
  && !(winner.has_stripe && loser.has_stripe) && !reasons.some((reason) => reason.startsWith('address_'));

function duplicateButtons(pair) {
  const args = { winner: String(pair.winner.id), loser: String(pair.loser.id), pairKind: pair.kind };
  return {
    kind: KIND,
    items: [
      ...(mergeable(pair) ? [{ id: 'merge', label: 'Merge', prompt: mergePrompt(pair.winner, pair.loser), args }] : []),
      { id: 'tie_home', label: 'Tie to home', args },
      { id: 'not_duplicate', label: 'Not a duplicate', args },
    ],
  };
}

const refuse = (code, message) => ({ ok: false, code, message });
const onPage = (reason) => refuse('refused', `${reason} Open the alert to finish it on the Duplicates page.`);

// The page's own two checks (still listed, and again inside the merge under its lock).
async function merge({ winner, loser, pairKind }, by) {
  const dedupe = require('./customer-dedupe');
  const verdict = await dedupe.duplicatePairEligibility(winner, loser, undefined, { kind: pairKind });
  if (!verdict.eligible) return onPage('These two can no longer be merged from here.');
  const rows = new Map((await db('customers').whereIn('id', [winner, loser]).select('*', db.raw('updated_at::text AS version'))).map((row) => [String(row.id), row]));
  if (rows.get(winner)?.service_contacts_consent_at && dedupe.predictWinnerBackfills(rows.get(winner), rows.get(loser)).backfills.service_contacts_consent_at === null) {
    return onPage('This merge would clear a permission to text.');
  }
  try {
    await dedupe.executeMerge({
      winnerId: winner, loserId: loser, mode: 'manual', performedBy: by.name, performedById: by.id, requireQueueEligibility: true,
      // Checked under the merge's lock: an edit since the permission check above stops it.
      expectedVersions: { winner: rows.get(winner)?.version, loser: rows.get(loser)?.version },
      evidence: { via: 'admin_alert_button', ...(pairKind === 'phone' ? {} : { kind: pairKind }) }, ...(pairKind === 'phone' ? {} : { pairKind }),
    });
  } catch (err) {
    require('./logger').warn(`[duplicate-buttons] merge refused: ${err.message}`);
    return onPage('The merge was refused and nothing changed.');
  }
  return { ok: true, message: 'Merged.', resolution: 'Merged' };
}

async function tieHome({ winner, loser }, by) {
  const home = require('./home-people');
  try {
    await home.setHomePerson({ homeId: winner, personId: loser, role: 'other', setBy: by.name, onlyNew: true });
  } catch (err) {
    // Somebody tied them after the alert rang: their role stays.
    if (err.code === 'already_tied') return { ok: true, message: 'Already tied to one home.', resolution: 'Tied to one home' };
    if (!(err instanceof home.HomePeopleError)) throw err;
    return refuse(err.code, err.message);
  }
  return { ok: true, message: 'Tied to one home. Pick the role on the customer page.', resolution: 'Tied to one home' };
}

async function notDuplicate({ winner, loser }, by) {
  await require('./duplicate-answers').recordNotDuplicate({ idA: winner, idB: loser, by: by.name });
  return { ok: true, message: 'Marked not a duplicate.', resolution: 'Not a duplicate' };
}

const STEPS = { merge, tie_home: tieHome, not_duplicate: notDuplicate };

async function run({ item, technicianId }) {
  if (!Object.hasOwn(STEPS, item.id)) return refuse('unknown_action', 'This button is not known.');
  const staff = await db('technicians').where({ id: technicianId }).first('name');
  return STEPS[item.id](item.args, { id: technicianId, name: `admin:${staff?.name || technicianId}` });
}

module.exports = { duplicateButtons, buttonHandler: { live: () => true, run } };
