'use strict';

/**
 * What a reply draft may know about the estimate of a lead who writes back.
 *
 * A lead has no customer record, so the customer facts never load for them and the draft could not tell that we had
 * already sent an estimate. These lines ride the TRUSTED system channel, so they hold only fixed service names, our own
 * dates, our own status words and the price sentences the texting agent uses for an open estimate (owner 2026-12-28: a draft may
 * repeat the price already on that person's estimate). Never an address, or anything the lead typed.
 *
 * Read only for mail that provably came from the address on the lead. Fail-soft: any error drafts without the facts.
 */
const defaultDb = require('../../models/db');
const logger = require('../logger');
const { normalizeAddress, domainFromAddress } = require('./spam-blocker');
const { formatETDayDate } = require('../../utils/datetime-et');
const { inferEstimateServiceLines, SERVICE_LINE_LABELS } = require('../estimate-service-lines');
const { extractEstimateLeadIds } = require('../composer-lead-estimate-link');
const { applyOpenLeadPredicate } = require('../lead-statuses');

const MAX_ESTIMATES = 3;

// The sender passed strict authentication as their own From address, and a reply goes back to that same address.
function provenSender(email) {
  const from = normalizeAddress(email.from_address);
  if (!from || email.reply_to_invalid !== false) return null;
  if (normalizeAddress(email.reply_to || email.from_address) !== from) return null;
  const { hasAlignedAuth } = require('./inbox-hygiene');
  return hasAlignedAuth(email.authentication_results, domainFromAddress(from), { strict: true }) ? from : null;
}

// The lead this email joined or, for an email sorted as a request, the one open lead with this address.
async function findSenderLead(conn, sender, leadId) {
  const query = applyOpenLeadPredicate(conn('leads').whereNull('deleted_at').whereRaw('LOWER(TRIM(email)) = ?', [sender]));
  if (leadId) query.where({ id: leadId });
  const rows = await query.limit(2).select('id', 'estimate_id');
  return rows.length === 1 ? rows[0] : null;
}

// Only an estimate its own page would show them. An expired one is judged without its end date: its line says that it expired.
async function estimateMayBeNamed(conn, row) {
  return await require('../sms-staff-facts').estimateOnCustomerSurface({ ...row, expires_at: null }, conn) === true
    && require('../pricing-authority-gate').estimateDeliverableUnderGate(conn, row);
}

// An estimate is theirs when it names their address, or names no address and is tied to this lead alone.
function belongsToSender(estimate, lead, sender) {
  const addressed = normalizeAddress(estimate.customer_email);
  if (addressed) return addressed === sender;
  return extractEstimateLeadIds(estimate).every((id) => id === String(lead.id));
}

async function findSentEstimates(conn, lead, sender) {
  const rows = await conn('estimates')
    .whereNull('archived_at')
    .whereNotNull('sent_at')
    .whereIn('status', ['sent', 'viewed', 'expired'])
    .where(function forThisLead() {
      this.whereRaw('LOWER(TRIM(customer_email)) = ?', [sender])
        .orWhereRaw("estimate_data ->> 'lead_id' = ?", [String(lead.id)])
        .orWhereRaw("estimate_data ->> 'leadId' = ?", [String(lead.id)]);
      if (lead.estimate_id) this.orWhere('id', lead.estimate_id);
    })
    .orderBy('sent_at', 'desc')
    .select('*');
  const theirs = [];
  for (const row of rows) {
    if (belongsToSender(row, lead, sender) && await estimateMayBeNamed(conn, row)) theirs.push(row);
  }
  return theirs;
}

function estimateLine(estimate, now) {
  const names = [...new Set(inferEstimateServiceLines(estimate).map((line) => SERVICE_LINE_LABELS[line.key]).filter(Boolean))];
  const expires = estimate.expires_at ? new Date(estimate.expires_at) : null;
  const expired = estimate.status === 'expired' || Boolean(expires && expires < now);
  return `- ${[
    names.length ? `includes ${names.join(', ')}` : 'services not listed here',
    `sent ${formatETDayDate(new Date(estimate.sent_at))}`,
    expired ? 'EXPIRED: it needs a new one before they can approve it'
      : `open${expires ? ` until ${formatETDayDate(expires)}` : ''}: they can approve it from the estimate we sent`,
  ].join(' | ')}`;
}

// The price of the one estimate they can still approve. With two open, a price could be the wrong estimate's, so neither is given.
// `estimates` is every one they were sent, not only the newest few that are listed.
async function priceLines(conn, estimates, now) {
  const open = estimates.filter((estimate) => estimate.status !== 'expired' && !(estimate.expires_at && new Date(estimate.expires_at) < now));
  const facts = open.length === 1 ? await require('../sms-staff-facts').loadEstimateFacts(open[0], { db: conn, soleOpen: true }) : null;
  const sentences = facts ? require('../payment-status-contract').estimatePriceSentences(facts) : [];
  return sentences.length
    ? ['What it costs. State a price only with these words, and nothing worked out from them:', ...sentences.map((text) => `- ${text}`)]
    : ['Its price is not here: never state or guess one, and point them to the estimate for it.'];
}

async function loadOpenLeadFacts(email, { leadId = null, db: conn = defaultDb, now = new Date() } = {}) {
  try {
    const sender = provenSender(email);
    const lead = sender && await findSenderLead(conn, sender, leadId);
    if (!lead) return '';
    const estimates = await findSentEstimates(conn, lead, sender);
    if (!estimates.length) return '';
    return [
      'ESTIMATE WE ALREADY SENT THIS PERSON (Waves records):',
      ...estimates.slice(0, MAX_ESTIMATES).map((estimate) => estimateLine(estimate, now)),
      'Refer to it as "the estimate we sent".',
      ...await priceLines(conn, estimates, now),
    ].join('\n');
  } catch (err) {
    logger.warn(`[open-lead-facts] estimate facts skipped (email ${email?.id}): ${err.message}`);
    return '';
  }
}

// Adds the facts for a lead who writes back, and for a request from someone who is not a customer yet.
async function withOpenLeadFacts(prompt, { email, customer, tone, leadId }) {
  if (tone !== 'open_lead' && (tone !== 'service' || customer)) return prompt;
  const facts = await loadOpenLeadFacts(email, { leadId: leadId || email.lead_id || null });
  return facts ? { ...prompt, system: `${prompt.system}\n${facts}` } : prompt;
}

module.exports = { estimateLine, estimateMayBeNamed, loadOpenLeadFacts, withOpenLeadFacts };
