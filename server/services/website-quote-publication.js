const { randomBytes } = require('crypto');
const { isDeepStrictEqual } = require('util');
const db = require('../models/db');
const { CUSTOMER_STAGES, FORMER_CUSTOMER_STAGES } = require('./customer-stages');
const { isMembershipCustomerRow } = require('./waveguard-existing-services');
const { lineRequiresReview, lineHasHeuristicTurf } = require('./estimator-engine/draft-builder');
const { estimateExpiresAt } = require('./admin-estimate-persistence');
const { moneyCents } = require('./estimate-pricing-bundle-utils');
const { recordAuditEvent } = require('./audit-log');
const { lockCustomerComms } = require('../utils/customer-comms-lock');
const { stripSmsUrlScheme } = require('./messaging/sms-link-policy');

// Called only with THIS /calculate run's server result, after its existing
// self-bookability checks. The website may request publication; it never
// supplies an estimate token, a publication verdict, or trusted dollar values.
async function publishWebsiteQuote({ estimateId, leadId, engineInput, engineResult, totals }) {
  const lines = engineResult?.lineItems;
  if (!Array.isArray(lines) || !lines.length || lines.some(line => (
    lineRequiresReview(line) || lineHasHeuristicTurf(line)
    || String(line.pricingConfidence || '').toLowerCase() === 'low'
  ))) return null;

  // A duplicate-customer merge can repoint the draft between the owner peek
  // and the estimate lock. That is not ineligibility: roll back (releasing
  // the stale owner's comms lock) and rerun the whole publication, with
  // every eligibility check, under the current owner. Capped so a
  // pathological repeat-merge fails closed (GitHub Codex #4716 P2).
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await db.transaction(trx => publishInTransaction(trx, { estimateId, leadId, engineInput, engineResult, totals }));
    } catch (err) {
      if (err instanceof EstimateOwnerMovedError && attempt < MAX_OWNER_MOVE_RETRIES) continue;
      if (err instanceof EstimateOwnerMovedError) return null;
      throw err;
    }
  }
}

const MAX_OWNER_MOVE_RETRIES = 2;
class EstimateOwnerMovedError extends Error {}

// The page opens at the price the website just showed. With two shrub programs it adds up each
// service's rounded month, as on an office quote: up to a cent a month, and half a cent times 12
// a year, for each of `roundedServices`.
function pageShowsTotals(bundle, row, roundedServices) {
  if (!(Number(row.annual_total) > 0)) return moneyCents(bundle.anchorOneTimePrice) === moneyCents(row.onetime_total);
  const near = (a, b, cents) => Math.abs(moneyCents(a) - moneyCents(b)) <= cents;
  return bundle.frequencies.some((frequency) => near(frequency.annual, row.annual_total, 6 * roundedServices)
    && near(frequency.monthly, row.monthly_total, roundedServices));
}

async function publishInTransaction(trx, { estimateId, leadId, engineInput, engineResult, totals }) {
  // The customer's comms lock FIRST (lock-order contract,
  // utils/customer-comms-lock.js), resolved → locked → re-verified:
  // wizard-plan activation (booking.js activateWizardSeries) holds this
  // same key before its customer → estimate row locks, so taking it here
  // ahead of this path's estimate → customer row locks serializes the two
  // before either holds a row (#4716 pre-push P1 — they deadlocked).
  const peek = await trx('estimates').where({ id: estimateId }).first('customer_id');
  if (!peek?.customer_id) return null;
  await lockCustomerComms(trx, peek.customer_id);
  // Then the same row order as acceptance: estimate, then customer. A
  // staff edit, another calculation, or a concurrent acceptance cannot
  // cross this mint.
  const row = await trx('estimates')
    .where({ id: estimateId, source: 'quote_wizard', status: 'draft', pricing_authority: 'SERVER' })
    .whereNull('archived_at').whereNull('price_locked_at').forUpdate().first();
  if (!row) return null;
  // Re-verify under the lock: a merge that repointed the draft between the
  // peek and here left this transaction fenced on the wrong key — retry.
  if (String(row.customer_id) !== String(peek.customer_id)) throw new EstimateOwnerMovedError();
  const stored = typeof row.estimate_data === 'string' ? JSON.parse(row.estimate_data) : row.estimate_data;
  const fee = stored.setupFeeQuote || {};
  if (stored.lead_id !== leadId || fee.unverified
    || !isDeepStrictEqual(stored.engineInput, JSON.parse(JSON.stringify(engineInput)))) return null;
  if (['monthly_total', 'annual_total', 'onetime_total'].some(key => (
    moneyCents(row[key]) !== moneyCents(totals[key])
  ))) return null;

  const customer = await trx('customers').where({ id: row.customer_id, active: true })
    .whereNull('deleted_at').whereNotIn('pipeline_stage', [...CUSTOMER_STAGES, ...FORMER_CUSTOMER_STAGES])
    .forUpdate().first();
  if (!customer || isMembershipCustomerRow(customer)) return null;
  // Booked customers can retain a lead stage. Any appointment or completed
  // service is account evidence, even without a membership tier.
  const history = await Promise.all(['scheduled_services', 'service_records'].map(table => (
    trx(table).where({ customer_id: customer.id }).first('id')
  )));
  if (history.some(Boolean)) return null;

  const token = row.token || randomBytes(16).toString('hex');
  // The public wizard stores the singular engineInput carrier. Published
  // estimates use the canonical engineInputs carrier for cadence replay.
  // Convert this newly published row, and retain this run's full engine
  // provenance so later floor/config changes cannot alter its sold basis.
  const { engineInput: _wizardInput, ...estimateData } = stored;
  const publishable = { ...row, token, estimate_data: { ...estimateData, engineInputs: engineInput, engineResult } };
  const delivery = require('../routes/admin-estimates');
  // Reuse the send boundary, including quote-required, linkage, approval,
  // and engine-authority guards. No staff acknowledgement is fabricated.
  delivery._internals.assertAutoSendPricingAuthority(publishable);
  delivery._internals.assertEstimateSendable(publishable);
  const now = new Date();
  const snapshot = await delivery.buildEstimateSendSnapshot(publishable, () => now, { delivered: false });
  const bundle = snapshot.sendSnapshot.pricingBundle;
  if (!bundle || snapshot.sendSnapshot.pricingBundleError || bundle.quoteRequired) return null;
  if (!pageShowsTotals(bundle, row, stored.result ? engineResult.lineItems.length : 0)) return null;
  if (fee.kind === 'waveguard_membership'
    && moneyCents(bundle.setupFee ? bundle.setupFee.amount : 0) !== moneyCents(fee.amount)) return null;

  snapshot.websiteSelfService = { publishedAt: now.toISOString() };
  snapshot.noEngagementAutomation = true;
  await trx('estimates').where({ id: row.id, status: 'draft' }).update({
    token,
    status: 'sent',
    sent_at: now,
    expires_at: estimateExpiresAt(() => now),
    estimate_data: JSON.stringify(snapshot),
    updated_at: now,
  });
  await recordAuditEvent({
    actor_type: 'system', action: 'website_quote_published',
    resource_type: 'estimate', resource_id: row.id,
    metadata: { leadId }, critical: true, trx,
  });
  return { token };
}

// The text that carries a website quote's link went out: the customer was reached,
// which is the delivery evidence the booked-win reclaim and the cohorts anchor on
// (estimate-conversion-guard.js, estimate-winloss.js sentAnchorMs). Recorded only on
// REAL provider acceptance (sent, deliveryOutcome 'accepted', not deduped) AND when the
// body the provider was handed (`sentBody`, after every pipeline transform) contains the
// link (scheme-stripped, as SMS links are); a suppressed or blocked send, a template
// without the link, or a link the pipeline rewrote or wrapped records nothing (fails
// closed). Stored as its OWN top-level key, never deliveryState (a staff send rebuilds
// that) and never firstDeliveredAt (lead-reach and the watchers read it as a person's
// handoff). One atomic write that only fires while the key is absent: first text wins.
// Returns whether it recorded.
// The link as a WHOLE whitespace-delimited token of the sent text (one leading '(' and one
// trailing sentence punctuation and/or ')' removed), equal to the URL with or without its
// scheme. Never a part of another URL, a path segment or a query.
// (GATE_SMS_LINK_WRAP is dark; a link the pipeline wrapped no longer matches, so no receipt: fail closed, no win.)
function carriesLinkWhole(body, url) {
  const bare = stripSmsUrlScheme(String(url || ''));
  return String(body || '').split(/\s+/).some((raw) => {
    const token = raw.replace(/^\(/, '').replace(/[.,!?]$/, '').replace(/\)$/, '');
    return token !== '' && (token === url || token === bare);
  });
}

async function recordWebsiteLinkTexted(estimateId, { result, url, conn = db } = {}) {
  const accepted = result?.sent === true && result.deliveryOutcome === 'accepted' && result.deduped !== true;
  // The receipt's time is the provider handoff (result.sentAt); without it, nothing is recorded.
  const at = result?.sentAt ? new Date(result.sentAt) : null;
  if (!accepted || !url || !at || Number.isNaN(at.getTime()) || !carriesLinkWhole(result.sentBody, url)) return false;
  // No receipt on any error path (a thrown write included): the quote then has no anchor, which fails closed.
  const providerMessageId = typeof result.providerMessageId === 'string' && result.providerMessageId.trim()
    ? result.providerMessageId.trim()
    : null;
  const receipt = { at: at.toISOString(), ...(providerMessageId ? { providerMessageId } : {}) };
  const updated = await conn('estimates')
    .where({ id: estimateId })
    .whereRaw("(estimate_data -> 'websiteLinkText') IS NULL")
    .update({
      estimate_data: conn.raw(
        "COALESCE(estimate_data, '{}'::jsonb) || jsonb_build_object('websiteLinkText', ?::jsonb)",
        [JSON.stringify(receipt)],
      ),
    });
  return updated > 0;
}

module.exports = { publishWebsiteQuote, recordWebsiteLinkTexted };
