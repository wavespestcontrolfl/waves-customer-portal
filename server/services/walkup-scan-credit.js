/**
 * Sold by credit for a scanned Quote QR code (owner 2026-12-21, "build all"). The technician shows a code, the
 * neighbor fills in the web form on their own phone (/api/leads with walkup_tech_id) and becomes a lead.
 *
 * The form stamps its verdict on the NEW lead it inserts (leads.extracted_data.walkup_tech.credit). Only 'new' earns
 * automatic credit: no customer on that phone, with that email or at that address, no open lead, and not a click on
 * one of our ads. Anything else rings the office, which decides. The estimate made from that lead then gets
 * sold_by_source 'scan'. Codes shown by an admin credit nobody.
 *
 * A scan alone pays nothing: verified-commission-plan.js re-reads this stamp when an admin checks the sale, and
 * payroll-commission.js records a scanned sale only when that check was for this very sale. What an admin confirmed
 * stays earned if the sale changes later (commission_sales is insert-only); the check then takes no further milestone.
 *
 * A quote link texted from a technician's phone counts as their scan (via: 'text'; walkup-link-text.js finds it by the
 * number the form came back with). Older than 14 days it is 'late_text', and the office decides.
 *
 * Like creditCreator, this does not read GATE_COMMISSION_SOLD_BY: Sold by locks when the customer accepts, so a
 * credit that waits for the switch is lost. Paying commission keeps its own switch.
 */
const db = require('../models/db');
const logger = require('./logger');
const { OPEN_LEAD_STATUSES } = require('./lead-statuses');

const SAME_SCAN_MS = 24 * 60 * 60 * 1000;
const STAMP = "leads.extracted_data->'walkup_tech'";

const walkupScanNote = (walkupTech) => {
  if (!walkupTech) return '';
  if (walkupTech.via !== 'text') return `Walk-up QR scanned on site with ${walkupTech.name}`;
  return `Walk-up quote link texted by ${walkupTech.name}${walkupTech.late ? ' more than 14 days ago' : ''}`;
};

// 'existing_customer' | 'open_lead' | null: who else this email already belongs to.
async function whoHasEmail(database, email, customerId) {
  const wanted = String(email || '').trim().toLowerCase();
  if (!wanted) return null;
  const withEmail = (table) => database(table).whereRaw('LOWER(TRIM(email)) = ?', [wanted]).whereNull('deleted_at');
  if (await withEmail('customers').whereNot({ id: customerId }).first('id')) return 'existing_customer';
  return await withEmail('leads').whereIn('status', OPEN_LEAD_STATUSES).first('id') ? 'open_lead' : null;
}

// 'new' | 'existing_customer' | 'open_lead' | 'ad_lead' | 'unknown'. A failed lookup is 'unknown' and never fails the form.
async function readVerdict({ account, leadSource, customerId, phoneFormatted, email, fullAddress, zip, database }) {
  if (!account?.created) return 'existing_customer'; // the phone already had an account
  const walkup = require('./tech-walkup-estimates');
  const others = (rows) => rows.some((row) => String(row.id) !== String(customerId));
  try {
    if (others(await walkup.findAllCustomersByPhone(database, phoneFormatted))) return 'existing_customer';
    const emailOwner = await whoHasEmail(database, email, customerId);
    if (emailOwner === 'existing_customer') return emailOwner;
    const atAddress = await walkup.findAddressMatchInSavepoint(database, fullAddress, zip);
    // exactMatch false = the matcher cannot tell (another street with that house number and ZIP): the office looks.
    if (others(atAddress.matches.filter((row) => row.exactMatch !== false))) return 'existing_customer';
    if (emailOwner || await walkup.findOpenLeadForWalkup(database, phoneFormatted, null, false)) return 'open_lead';
    if (leadSource?.channel === 'paid') return 'ad_lead'; // the offer letter pays nothing on an ad lead
    return atAddress.lookupFailed || others(atAddress.matches) ? 'unknown' : 'new';
  } catch (err) {
    logger.warn(`[walkup-scan] customer check failed: ${err.code || err.name || 'error'}`);
    return 'unknown';
  }
}

/**
 * The scan: { walkupTech, verdict }, or null for no technician's code. Read AFTER the form saved its customer and
 * before it inserts its lead, so two forms sent at the same moment see each other and neither earns credit alone.
 * `account` is what createLeadCustomer returned, or nothing for a customer the form found.
 */
async function checkWalkupScan({ walkupTech, database = db, ...form }) {
  if (walkupTech?.role !== 'technician') return null;
  const verdict = await readVerdict({ ...form, database });
  return { walkupTech, verdict: verdict === 'new' && walkupTech.late ? 'late_text' : verdict };
}

/**
 * The stamp for a lead row this form INSERTS, never for a call lead it joins. customer_id is the customer the form
 * just created and estimate_id its own draft: a later merge or move does not rewrite them, so it cannot carry the credit.
 */
function stampWalkupScan(stage, scan, { customerId, draftEstimateId }) {
  if (!scan) return stage;
  const { walkupTech, verdict } = scan;
  return {
    ...stage,
    walkup_tech: {
      id: walkupTech.id, name: walkupTech.name, credit: verdict, customer_id: customerId, estimate_id: draftEstimateId || null,
      ...(walkupTech.via ? { via: walkupTech.via } : {}),
    },
  };
}

// The person this technician was just credited for sends the form again: nothing for the office to decide. Any other
// repeat is held back by the alert's own dedupe key, which counts only an alert that was really saved.
async function alreadyCredited(database, walkupTech, customerId) {
  return Boolean(await database('leads').where({ customer_id: customerId }).whereNull('deleted_at')
    .where('created_at', '>=', new Date(Date.now() - SAME_SCAN_MS))
    .whereRaw(`${STAMP}->>'credit' = 'new'`)
    .whereRaw(`${STAMP}->>'id' = ?`, [walkupTech.id])
    .whereRaw(`${STAMP}->>'customer_id' = ?`, [String(customerId)]) // not a lead a merge brought here
    .first('id'));
}

/** Rings the office when a technician's code was scanned by someone who earns no automatic credit. Never throws. */
async function ringWalkupScanReview(scan, { customerId, firstName, lastName, database = db }) {
  if (!scan || scan.verdict === 'new') return;
  const { walkupTech, verdict } = scan;
  try {
    if (await alreadyCredited(database, walkupTech, customerId)) return;
    await require('./tech-walkup-alerts').ringExistingMatchAlert({
      intake: {
        id: null, customer_id: customerId, technician_id: walkupTech.id,
        submitted_first_name: firstName, submitted_last_name: lastName,
      },
      technicianName: walkupTech.name,
      hasExistingCustomer: verdict === 'existing_customer',
      hasOpenLead: verdict === 'open_lead',
      hasAdLead: verdict === 'ad_lead',
      hasUnknownAddressMatch: verdict === 'unknown',
      textedLink: walkupTech.via === 'text' ? { late: walkupTech.late, onlyLate: verdict === 'late_text' } : null,
      dedupe: { dedupeKey: `walkup-scan-match:${customerId}:${walkupTech.id}`, dedupeWindowMs: SAME_SCAN_MS },
    });
  } catch (err) {
    logger.warn(`[walkup-scan] review alert failed: ${err.code || err.name || 'error'}`);
  }
}

/**
 * The scanned lead this estimate was made from, or null. The estimate must be the lead's own (its linked
 * estimate, or the draft the form made) and still be for the customer the form created. The office's own choice on
 * any estimate of that customer wins, and a scan whose sale is accepted credits no second estimate.
 */
async function findScanForEstimate(trx, estimate) {
  return trx('leads')
    .joinRaw(`JOIN technicians ON technicians.id::text = ${STAMP}->>'id'`)
    .where({ 'technicians.role': 'technician', 'technicians.employment_type': 'w2', 'technicians.active': true })
    .where('leads.customer_id', estimate.customer_id)
    .whereNull('leads.deleted_at')
    .whereRaw(`${STAMP}->>'credit' = 'new'`)
    .whereRaw(`${STAMP}->>'customer_id' = ?`, [String(estimate.customer_id)])
    .where((q) => q.where('leads.estimate_id', estimate.id).orWhereRaw(`${STAMP}->>'estimate_id' = ?`, [String(estimate.id)]))
    .whereNotExists(function decidedElsewhere() {
      this.select(trx.raw('1')).from('estimates as other').whereNot('other.id', estimate.id)
        .where((q) => q
          .where((o) => o.where('other.customer_id', estimate.customer_id).whereIn('other.sold_by_source', ['office', 'cleared']))
          .orWhere((o) => o.whereRaw('other.sold_by_lead_id = leads.id').whereNotNull('other.accepted_at')));
    })
    .orderBy('leads.created_at', 'desc')
    // SKIP LOCKED because this save already holds its estimate row. KEY SHARE, not FOR UPDATE: an ordinary update of
    // the lead (triage writing its notes) must not hide it, or the credit is lost once the customer accepts. One scan
    // for one sale does not rest on this lock: assertFirstSaleOfScan enforces it at the check.
    .forKeyShare('leads').skipLocked()
    .first('leads.id as lead_id', 'technicians.id as technician_id');
}

/** Fills Sold by from a scan, inside the estimate's write transaction. Returns the columns it wrote, or null. */
async function creditWalkupScan(trx, estimate, { at, columns }) {
  if (!estimate.customer_id) return null;
  const scan = await findScanForEstimate(trx, estimate);
  if (!scan) return null;
  const [filled] = await trx('estimates')
    .where({ id: estimate.id }).whereNull('accepted_at').whereNull('sold_by_source')
    .update({
      sold_by_technician_id: scan.technician_id, sold_by_source: 'scan', sold_by_lead_id: scan.lead_id, sold_by_set_at: at,
    })
    .returning(columns);
  return filled || null;
}

/**
 * The lead that proves a 'scan' sale to the commission check: this technician's code, this customer, new, before the
 * sale. Two drafts can hold one scan, so it is refused too when the office's choice on the customer's other estimate, as
 * it stood at the sale (audit log: the estimate keeps only its latest), was someone else or no one.
 */
async function readScanLeadId(trx, estimateId, sale) {
  if (sale.sold_by_source !== 'scan' || !sale.sold_by_lead_id) return null;
  // A plain read: locking the lead while holding the sale row could deadlock with a lead write.
  const lead = await trx('leads').where({ id: sale.sold_by_lead_id, customer_id: sale.customer_id }).whereNull('deleted_at')
    .where('created_at', '<=', sale.sale_at)
    .whereRaw(`${STAMP}->>'credit' = 'new'`)
    .whereRaw(`${STAMP}->>'id' = ?`, [String(sale.technician_id)])
    .whereRaw(`${STAMP}->>'customer_id' = ?`, [String(sale.customer_id)])
    .whereRaw(`NOT EXISTS (
      SELECT 1 FROM estimates other
        CROSS JOIN LATERAL (SELECT a.metadata->>'technician_id' AS technician_id FROM audit_log a
          WHERE a.action = 'estimate.sold_by_set' AND a.resource_type = 'estimate' AND a.resource_id = other.id
            AND a.created_at <= ? ORDER BY a.created_at DESC LIMIT 1) choice
       WHERE other.customer_id = ? AND other.id <> ? AND choice.technician_id IS DISTINCT FROM ?)`,
    [sale.sale_at, sale.customer_id, estimateId, String(sale.technician_id)])
    .first('id');
  return lead?.id ?? null;
}

/** One scan pays for one sale. The caller holds the technician's row, so two checks cannot both pass. */
async function assertFirstSaleOfScan(trx, estimateId, scanLeadId) {
  if (!scanLeadId) return;
  const paid = await trx('commission_plan_events as p').join('estimates as e', 'e.id', 'p.estimate_id')
    .where({ 'e.sold_by_source': 'scan', 'e.sold_by_lead_id': scanLeadId }).whereNot('e.id', estimateId).first('p.id');
  if (paid) throw new Error('This scan already counted for another sale');
}

module.exports = {
  walkupScanNote, checkWalkupScan, stampWalkupScan, ringWalkupScanReview, creditWalkupScan, readScanLeadId, assertFirstSaleOfScan,
};
