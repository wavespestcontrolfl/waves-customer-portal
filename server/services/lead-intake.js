/**
 * SMS lead-intake state machine.
 *
 * Runs when a new lead replies after the quote-request acknowledgment sent
 * by lead-webhook.js. Drives a two-step capture when their message includes
 * service interest:
 *
 *   awaiting_service  →  (classify pest/lawn/pest_lawn/one_time)  →  awaiting_address
 *                                                           ↓
 *                             (address extracted)   →  estimate_drafted
 *
 * On reaching estimate_drafted we create (or update) a draft estimate
 * on the `estimates` table and write an owner alert (notifyAdam) so the
 * office knows a quote is waiting to be priced. Estimate creation is blocked
 * until an address is on file — the owner's hard requirement.
 *
 *   handleIntakeReply(customer, body) -> { handled: boolean, next?: string }
 *
 * Returns handled=false when the reply can't be routed (unknown intent,
 * empty body). The webhook caller should fall through to the normal
 * AI-draft / human-inbox path in that case.
 */

const db = require('../models/db');
const crypto = require('crypto');
const { endOfETDayAfterDays } = require('../utils/datetime-et');
const logger = require('./logger');
const { classifyServiceIntent, parseCallTextReply } = require('./sms-service-intent');
const {
  blockIfAutomatedEstimateDuplicate,
  withAutomatedEstimatePhoneLock,
} = require('./estimate-automation-duplicates');

const SERVICE_LABEL = {
  pest: 'Pest Control',
  lawn: 'Lawn Care',
  // A reply naming both (owner 2026-11-19, "a"): one draft for both, under
  // the label the web form writes for its pest + lawn choice.
  pest_lawn: 'Pest Control + Lawn Care',
  one_time: 'One-Time Service',
};

// Heuristic address match: something that starts with a digit + space +
// letter OR contains a recognizable street suffix. Keeps v1 simple — if
// the customer sends anything address-shaped we save the whole message
// body as address_line1 and let Adam/Virginia clean it up at pricing time.
const STREET_SUFFIX_RE = /\b(st|street|ave|avenue|blvd|boulevard|rd|road|dr|drive|ln|lane|way|ct|court|pl|place|ter|terrace|cir|circle|pkwy|parkway|trl|trail|hwy|highway|loop)\b/i;
const LEADING_NUMBER_RE = /^\s*\d{1,6}\s+[A-Za-z]/;

function looksLikeAddress(body) {
  if (!body || typeof body !== 'string') return false;
  const trimmed = body.trim();
  if (trimmed.length < 6 || trimmed.length > 300) return false;
  if (LEADING_NUMBER_RE.test(trimmed)) return true;
  if (/\d/.test(trimmed) && STREET_SUFFIX_RE.test(trimmed)) return true;
  return false;
}

// Combined replies ("Pest control — 123 Main St, Sarasota") carry the
// address in the SAME message the service classifier consumes. Capture the
// street-shaped tail: among every digit-run start, the LATEST whose tail
// carries a street suffix (latest wins so "I have 2 dogs, ... 123 Main St"
// captures the street, not the dogs). Conservative — no suffix, no capture;
// the awaiting_address state still handles a follow-up reply.
// A KNOWN-service tail on a captured address ("123 Main St, pest control")
// belongs to the service, not the address — the classifier reads the full
// body separately, so the tail is simply dropped here.
const SERVICE_TAIL_RE = /[,\s]+((?:quarterly\s+|monthly\s+|recurring\s+|one[-\s]?time\s+)?(?:pest|lawn|mosquito(?:es)?|termites?|bed\s?bugs?|fleas?|ticks?|rodents?|mice|rats?|ants?|roach(?:es)?|wasps?|spiders?)(?:\s+(?:control|care|service|treatment|program|removal))?)\s*$/i;
const { sharedAddressResolverMode } = require('../config/feature-gates');
const { resolveAddressViaCountyGis, parseGisQueryFromRawAddress, swflCitiesCorroborate } = require('./address-validation/shared-resolver');

function formatResolvedSmsPatch(resolved) {
  const patch = { address_line1: resolved.street_line_1, state: 'FL' };
  if (resolved.city) patch.city = resolved.city;
  if (resolved.postal_code) patch.zip = resolved.postal_code;
  return patch;
}

function buildGisQueryFromRaw(rawAddress) {
  return parseGisQueryFromRawAddress(rawAddress, 2500);
}

// Fail-open $0 county parcel enrichment for brand-new SMS lead addresses only
// (never overwrites an existing customer's saved address; raw text stays logged).
async function resolveSmsIntakeAddress(rawAddress, { hadExistingAddress = false, resolveCountyGis = resolveAddressViaCountyGis, resolverMode } = {}) {
  const mode = typeof resolverMode === 'string' ? resolverMode : sharedAddressResolverMode();
  if (hadExistingAddress || !rawAddress || mode === 'off') return null;
  try {
    const gis = await resolveCountyGis(buildGisQueryFromRaw(rawAddress));
    if (gis?.status !== 'resolved' || !gis.resolved) return null;
    logger.info('[lead-intake] county GIS exact parcel hit', { mode, county: gis.resolved.county });
    return mode === 'live' ? formatResolvedSmsPatch(gis.resolved) : null;
  } catch (err) {
    logger.warn(`[lead-intake] county GIS address resolution failed open: ${err.message}`);
    return null;
  }
}

function formatCustomerFullAddress(customer) {
  const line1 = String(customer?.address_line1 || '').trim();
  if (!line1) return '';
  const { sharedAddressResolverLive } = require('../config/feature-gates');
  const { streetLineHoldsLocality } = require('../utils/address-normalizer');
  if (!sharedAddressResolverLive() || streetLineHoldsLocality(customer)) return line1;
  const city = String(customer?.city || '').trim();
  const zip = String(customer?.zip || '').trim();
  if (!city && !zip) return line1;
  const tail = [String(customer?.state || '').trim(), zip].filter(Boolean).join(' ');
  return [line1, city, tail].filter(Boolean).join(', ');
}

const normAddrCmp = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const firstNonEmpty = (...vals) => vals.map((v) => String(v || '').trim()).find(Boolean) || '';

function savedLocalityConsistent(saved, rawAddress, patch) {
  const { normalizeState } = require('../utils/address-normalizer');
  const s = saved || {};
  const p = patch || {};
  const parsed = parseGisQueryFromRawAddress(rawAddress);
  const targetZip = firstNonEmpty(p.zip, parsed.zip).slice(0, 5);
  const savedZip = firstNonEmpty(s.zip).slice(0, 5);
  const targetCity = firstNonEmpty(p.city, parsed.city);
  const savedCity = firstNonEmpty(s.city);
  const targetState = normalizeState(firstNonEmpty(p.state, parsed.state));
  const savedState = normalizeState(firstNonEmpty(s.state));
  return [
    !savedZip || !targetZip || savedZip === targetZip,
    !savedCity || !targetCity || swflCitiesCorroborate(savedCity, targetCity, targetZip || savedZip),
    !savedState || !targetState || savedState === targetState,
  ].every(Boolean);
}

function savedCustomerAddressMatches(saved, rawAddress, patch) {
  const savedLine1 = normAddrCmp(saved?.address_line1);
  if (!savedLine1 || !savedLocalityConsistent(saved, rawAddress, patch)) return false;
  if (savedLine1 === normAddrCmp(rawAddress)) return true;
  return Boolean(patch?.address_line1 && savedLine1 === normAddrCmp(patch.address_line1));
}

async function persistSmsIntakeAddressLive(customer, rawAddress, hadExisting) {
  if (hadExisting) {
    if (savedCustomerAddressMatches(customer, rawAddress, null)) return { saved: true };
    const resolved = await resolveSmsIntakeAddress(rawAddress, { hadExistingAddress: false, resolverMode: 'live' });
    return savedCustomerAddressMatches(customer, rawAddress, resolved) ? { saved: true } : { saved: false, conflict: true };
  }
  const patch = (await resolveSmsIntakeAddress(rawAddress, { hadExistingAddress: false, resolverMode: 'live' })) || { address_line1: rawAddress };
  const updatedCount = await db('customers')
    .where({ id: customer.id })
    .where((qb) => qb.whereNull('address_line1').orWhere('address_line1', ''))
    .update(patch);
  const fresh = await db('customers').where({ id: customer.id }).first('address_line1', 'city', 'state', 'zip');
  if (!updatedCount) {
    if (!savedCustomerAddressMatches(fresh, rawAddress, patch)) return { saved: false, conflict: true };
    Object.assign(customer, fresh);
    return { saved: true };
  }
  Object.assign(customer, fresh && fresh.address_line1 ? fresh : patch);
  return { saved: true };
}

async function persistSmsIntakeAddress(customer, rawAddress) {
  const mode = sharedAddressResolverMode();
  const hadExisting = Boolean(customer.address_line1 && String(customer.address_line1).trim());
  // Preserve legacy persistence byte-identically when gate is off or shadow.
  if (mode !== 'live') {
    await db('customers').where({ id: customer.id }).update({ address_line1: rawAddress });
    customer.address_line1 = rawAddress;
    if (mode === 'shadow' && !hadExisting) {
      resolveSmsIntakeAddress(rawAddress, { hadExistingAddress: false, resolverMode: 'shadow' }).catch(() => {});
    }
    return { saved: true };
  }
  return persistSmsIntakeAddressLive(customer, rawAddress, hadExisting);
}

async function persistAddressAndMarkClarified(customer, rawAddress) {
  const saved = await persistSmsIntakeAddress(customer, rawAddress);
  if (!saved.saved) return false;
  try {
    const { recordClarifyAnswer } = require('./estimate-clarify-asks');
    await recordClarifyAnswer({ phone: customer.phone, items: ['street_address'] });
  } catch (e) {
    logger.warn(`[lead-intake] clarify bookkeeping failed: ${e.message}`);
  }
  return true;
}

function stripServiceTailFromAddress(address) {
  let out = String(address || '').trim();
  while (SERVICE_TAIL_RE.test(out)) {
    out = out.replace(SERVICE_TAIL_RE, '').replace(/[,\s]+$/, '').trim();
  }
  return out;
}

function extractAddressCandidate(body) {
  const text = String(body || '');
  let best = null;
  for (const match of text.matchAll(/\d{1,6}\s+[A-Za-z]/g)) {
    // Cut the tail at the first clause boundary so trailing prose ("… 123
    // Main St for ants, they're everywhere") doesn't ride into
    // address_line1 — commas stay (city/zip live after them).
    // Clause boundary first, then service-introducing prose ("123 Main St
    // for ants") — connector words end the address ("Fort Myers" survives:
    // \bfor\b never matches inside Fort).
    const clause = text.slice(match.index).split(/[.;!?\n]/)[0];
    const candidate = clause.split(/\s+(?:for|about|regarding|because|since|need|want|please|thanks)\b/i)[0].trim();
    if (candidate.length >= 6 && candidate.length <= 160 && STREET_SUFFIX_RE.test(candidate)) {
      best = candidate;
    }
  }
  if (best) {
    const stripped = stripServiceTailFromAddress(best);
    best = stripped.length >= 6 ? stripped : null;
  }
  return best;
}

async function createOrUpdateDraftEstimate(customer, interest) {
  // Update ONLY the intake's own shell (unpriced sms_intake/lead_webhook
  // row) — a newer priced or quote-wizard draft on the same customer must
  // never have its service/address overwritten by an intake reply. With no
  // shell, the create path's phone duplicate guard decides.
  const existingDraft = await db('estimates')
    .where({ customer_id: customer.id, status: 'draft' })
    // An archived shell is retired work, never the intake's live draft.
    .whereNull('archived_at')
    .whereIn('source', ['sms_intake', 'lead_webhook'])
    .where(function unpriced() {
      this.whereNull('monthly_total').orWhere('monthly_total', 0);
    })
    .where(function noOnetime() {
      this.whereNull('onetime_total').orWhere('onetime_total', 0);
    })
    .where(function noAnnual() {
      this.whereNull('annual_total').orWhere('annual_total', 0);
    })
    .orderBy('created_at', 'desc')
    .first();

  const serviceLabel = SERVICE_LABEL[interest] || interest;
  const customerName = `${customer.first_name || ''} ${customer.last_name || ''}`.trim() || 'Lead';

  if (existingDraft) {
    // updated_at is stamped: a customer completing this shell is fresh work
    // (the draft-retire sweep reads it to keep drafts touched after a send).
    const updates = {
      service_interest: serviceLabel,
      updated_at: new Date(),
    };
    const fullAddr = formatCustomerFullAddress(customer);
    if (!existingDraft.address && fullAddr) updates.address = fullAddr;
    if (!existingDraft.customer_phone && customer.phone) updates.customer_phone = customer.phone;
    if (!existingDraft.customer_email && customer.email) updates.customer_email = customer.email;
    // Conditional on still being live: if an archive won the race, fall
    // through to the create path and its duplicate guard.
    const updated = await db('estimates').where({ id: existingDraft.id }).whereNull('archived_at').update(updates);
    if (updated) return existingDraft;
  }

  // 128-bit bearer token, matching every other estimate creation path
  // (draft-builder, booking-predraft, commercial-proposal, admin
  // persistence). The old name-derived slug + 4 hex bytes was ~32 bits of
  // guessable entropy AND could overflow the varchar(64) token column on a
  // long customer name — booking-predraft.js documents this exact trap.
  const token = crypto.randomBytes(16).toString('hex');
  const expiresAt = endOfETDayAfterDays(new Date(), 7);

  const result = await withAutomatedEstimatePhoneLock(customer.phone, async (trx) => {
    const duplicateBlock = await blockIfAutomatedEstimateDuplicate(customer.phone, { database: trx });
    if (duplicateBlock) {
      logger.info(`[lead-intake] Draft creation blocked by duplicate estimate ${duplicateBlock.existingEstimateId} for customer ${customer.id}`);
      return {
        automationBlockedDuplicate: true,
        existingEstimateId: duplicateBlock.existingEstimateId,
        status: duplicateBlock.existingStatus,
        source: duplicateBlock.existingSource,
        message: duplicateBlock.message,
      };
    }

    const [estimate] = await trx('estimates').insert({
      customer_id: customer.id,
      customer_name: customerName,
      customer_phone: customer.phone,
      customer_email: customer.email || null,
      address: formatCustomerFullAddress(customer),
      status: 'draft',
      source: 'sms_intake',
      service_interest: serviceLabel,
      lead_source: customer.lead_source || null,
      lead_source_detail: customer.lead_source_detail || null,
      token,
      expires_at: expiresAt,
      // estimates.notes is CUSTOMER-VISIBLE via the public endpoint — every
      // newer draft lane leaves it NULL. service_interest already records
      // the selection; the source column records the provenance.
      notes: null,
    }).returning('*');

    return estimate;
  });

  return result;
}

// A quiet owner alert (services/owner-alerts.js; Activity and the needs-me list): the lead's own text already
// rang its thread bell. It was a text to the owner's phone that reached nobody since about 2026-09-01.
async function notifyAdam(customer, interest, estimate) {
  const serviceLabel = String(SERVICE_LABEL[interest] || interest || 'a service').replace(/_/g, ' ');
  const name = `${customer.first_name || ''} ${customer.last_name || ''}`.trim() || 'Lead';
  const address = formatCustomerFullAddress(customer) || '(no address)';
  const blocked = !!estimate?.automationBlockedDuplicate;
  const estimateId = blocked ? estimate.existingEstimateId : estimate?.id;
  try {
    const { fitAction } = require('./admin-alert-names');
    await require('./owner-alerts').recordOwnerAlert('sms-lead', {
      action: fitAction('Leads', name, blocked
        ? [(who) => `check ${who}'s existing estimate`]
        : [(who) => `price ${who}'s draft estimate`]),
      why: blocked
        ? `Texted for ${serviceLabel}; an open estimate blocked a new draft.`
        : `Texted for ${serviceLabel}; the draft estimate needs a price.`,
      link: estimateId
        ? `/admin/estimates?estimateId=${encodeURIComponent(estimateId)}`
        : `/admin/customers?customerId=${encodeURIComponent(customer.id)}`,
      subject: estimateId ? { type: 'estimate', id: String(estimateId) } : { type: 'customer', id: String(customer.id) },
      text: blocked
        ? `Duplicate estimate blocked by automation: ${name}, ${address}. Service: ${serviceLabel}. Existing estimate: ${estimate.existingEstimateId}. Create a new estimate by hand if needed.`
        : `New SMS lead ready to price: ${name}, ${address}. Service: ${serviceLabel}.`,
      dedupeKey: `owner-alert:sms-lead:${customer.id}:${estimateId || interest}`,
      itemKeys: [String(estimateId || customer.id)],
      metadata: { customerId: customer.id },
    });
  } catch (e) {
    logger.error(`[lead-intake] owner alert failed: ${e.message}`);
  }
}

// Engine supersede (GATE_ESTIMATOR_SMS_DRAFTS): instead of the unpriced
// sms_intake shell + raw "ready to price" SMS, the estimator engine drafts a
// PRICED estimate off the thread — or bells red when it can't, which is the
// same "quote this manually" signal the shell delivered. Ordering matters:
// startSmsThreadDraft AWAITS a durable owed-quote bell before detaching the
// composer, and only after it reports started does the intake status flip —
// the customer leaves the state machine only once a manual-task artifact
// exists. Any handoff failure falls back to the shell path — the supersede
// must never lose a lead.
// Returns { drafted, terminal }:
//  - drafted: the engine owns this reply; the caller is done.
//  - terminal: the engine's SCOPE GUARDS refused the request (out-of-scope
//    work, or coordination on an already-booked job). That is a decision,
//    NOT an operational failure — the shell fallback must not run, or
//    "power wash my yard" still produces an estimate and an owner alert.
//    Anything else (gate off, cooldown, bell failure, exception) is
//    operational and keeps the fallback so a lead is never lost.
// scopeCheckOnly: with an open shell present the engine must not draft
// (the duplicate guard would block it), but the SCOPE GUARDS still get
// their say — otherwise 'power wash my yard' with an open form shell
// patches the shell, stamps estimate_drafted, and alerts the owner.
// The engine runs only its veto ladder (no bell, no draft) and reports
// terminal refusals; anything else lets the legacy shell path proceed.
async function engineDraftHandoff(customer, body, reason, { scopeCheckOnly = false, precomputedTriage, triggerSmsLogId } = {}) {
  try {
    const { smsThreadDraftsEnabled, startSmsThreadDraft } = require('./estimator-engine/sms-thread');
    if (!smsThreadDraftsEnabled()) return { drafted: false, terminal: false };
    const started = await startSmsThreadDraft({
      phone: customer.phone,
      triggerBody: body,
      triggerSmsLogId,
      skipIntentGate: true,
      ...(scopeCheckOnly ? { scopeCheckOnly: true } : {}),
      // Threads the pre-check's triage into the real run so the awaited
      // veto/triage/classifier ladder executes exactly ONCE per reply —
      // the Twilio webhook awaits this handler, and a doubled ladder
      // doubled its latency.
      ...(precomputedTriage !== undefined ? { precomputedTriage } : {}),
    });
    if (scopeCheckOnly) {
      // Scope verdict only — NEVER a draft or a status stamp, whatever the
      // engine returned. The triage rides back for reuse.
      if (started?.terminal) {
        logger.info(`[lead-intake] scope check refused as out-of-scope (${started.skipped})`);
        return { drafted: false, terminal: true, triage: started?.triage };
      }
      return { drafted: false, terminal: false, triage: started?.triage };
    }
    if (!started?.started) {
      if (started?.terminal) {
        logger.info(`[lead-intake] engine handoff refused as out-of-scope (${started.skipped}) — no shell fallback`);
        return { drafted: false, terminal: true };
      }
      logger.warn(`[lead-intake] engine handoff not started (${started?.skipped || 'unknown'}) — falling back to shell`);
      return { drafted: false, terminal: false };
    }
    await db('customers').where({ id: customer.id }).update({
      lead_intake_status: 'estimate_drafted',
      updated_at: new Date(),
    });
    logger.info(`[lead-intake] Engine handoff for customer ${customer.id} — ${reason}`);
    return { drafted: true, terminal: false };
  } catch (e) {
    logger.error(`[lead-intake] engine handoff failed (falling back to shell): ${e.message}`);
    return { drafted: false, terminal: false };
  }
}

// Lead CALL / TEXT preference. Called by the SMS webhook for a lead in
// intake whose reply the intake machine did NOT consume. A bare CALL / TEXT
// reply is noted once on the customer's newest lead so the owner sees the
// choice on the lead and on the admin bell for THAT text. Nothing else is
// stored and nothing is sent; lead_intake_status is never changed.
// The customer row is locked and its status re-read first: a service reply
// processed at the same moment may have advanced intake to estimate_drafted, and
// then the note would describe a lead that is no longer waiting. Returns
// 'call' | 'text' only when the note was written, else undefined (not
// a bare CALL / TEXT, intake over, no lead, or an error: no label when nothing
// was saved). Errors are logged by customer id only.
async function recordCallTextReply(customer, body, { triggerSmsLogId } = {}) {
  const choice = parseCallTextReply(body);
  if (!choice) return undefined;
  try {
    return await db.transaction(async (trx) => {
      const locked = await trx('customers').where({ id: customer.id }).forUpdate().first('lead_intake_status');
      if (!locked?.lead_intake_status || locked.lead_intake_status === 'estimate_drafted') return undefined;
      const lead = await trx('leads')
        .where({ customer_id: customer.id })
        .whereNull('deleted_at')
        .orderBy('created_at', 'desc')
        .first('id');
      if (!lead) return undefined;
      await trx('lead_activities').insert({
        lead_id: lead.id,
        activity_type: 'contact_preference',
        description: choice === 'call'
          ? 'Lead replied CALL: wants a phone call'
          : 'Lead replied TEXT: prefers text',
        performed_by: 'system',
        metadata: JSON.stringify({ choice, source: 'sms_reply', smsLogId: triggerSmsLogId || null }),
      });
      return choice;
    });
  } catch (e) {
    logger.error(`[lead-intake] call/text note failed for customer ${customer.id}: ${e.message}`);
    return undefined;
  }
}

async function handleIntakeReply(customer, body, { triggerSmsLogId } = {}) {
  if (!customer || !body || typeof body !== 'string') return { handled: false };
  const status = customer.lead_intake_status;
  if (!status || status === 'estimate_drafted') return { handled: false };

  // ── State: awaiting_service ────────────────────────────────────────
  if (status === 'awaiting_service') {
    const cls = await classifyServiceIntent(body);
    if (!cls || !cls.interest) {
      // Couldn't classify — fall through to AI draft / human inbox.
      return { handled: false };
    }

    // TERMINAL SCOPE CHECK before ANYTHING records or advances: the scope
    // refusal used to live inside the hasAddress branch, so an
    // address-LESS 'power wash my yard' recorded a lawn interest, advanced
    // to awaiting_address, and parked an address clarification — for work
    // Waves does not do. A terminal veto refuses regardless of address
    // presence: no interest recorded, no stage advance, no clarify parked.
    // Operational outcomes (gate off, engine trouble) proceed unchanged;
    // the downstream handoff keeps its own check as defense in depth.
    const scopePreCheck = await engineDraftHandoff(
      customer, body, 'scope pre-check (awaiting_service)', { scopeCheckOnly: true, triggerSmsLogId },
    );
    // terminal:true = consumed for DRAFTING only. NOTHING was said to the
    // customer and no state advanced, so the webhook must NOT treat this as
    // a fully handled reply: it still owes the message the normal inbound
    // bell/push/owner-forward. Suppressing the quote was right; suppressing
    // the notification would bury real service instructions ("this is for
    // Friday's visit, please treat the backyard") in the comms log.
    if (scopePreCheck.terminal) return { handled: true, terminal: true, next: status };

    await db('customers').where({ id: customer.id }).update({
      lead_service_interest: cls.interest,
    });
    customer.lead_service_interest = cls.interest;

    // Clarify lifecycle bookkeeping: this state machine consumes replies
    // itself, so a sent clarify that asked for these items must be stamped
    // answered here — otherwise its cooldown suppresses a later
    // independent ask. Fail-soft, bookkeeping only.
    try {
      const { recordClarifyAnswer } = require('./estimate-clarify-asks');
      await recordClarifyAnswer({ phone: customer.phone, items: ['specific_service'] });
    } catch (e) {
      logger.warn(`[lead-intake] clarify bookkeeping failed: ${e.message}`);
    }

    let hasAddress = !!(customer.address_line1 && String(customer.address_line1).trim());
    if (!hasAddress) {
      // Combined-reply capture: without it the machine advances to
      // awaiting_address, DROPS the address it was just given, and the
      // clarify cooldown suppresses the re-ask — the quote strands.
      const combinedAddress = extractAddressCandidate(body);
      if (combinedAddress) {
        if (!(await persistAddressAndMarkClarified(customer, combinedAddress))) {
          return { handled: true, terminal: true, next: status };
        }
        hasAddress = true;
      }
    }
    if (hasAddress) {
      // Shell-aware handoff: a pre-existing open shell (form leads) would
      // block the engine's priced draft via the conservative duplicate
      // guard — running the DEEP composer into that wall wastes the run
      // and strands an incomplete shell. With a shell present, the legacy
      // path below patches it (address/service) and notifies; the engine
      // lane is for shell-less SMS-origin leads only.
      const existingShell = await db('estimates')
        .where({ customer_id: customer.id, status: 'draft' })
        .whereNull('archived_at')
        // Only true SHELLS bypass the engine: unpriced intake/webhook rows.
        // An unrelated priced draft (existing customer) must not disable
        // the lane — the engine's address-aware duplicate guard owns that.
        .whereIn('source', ['sms_intake', 'lead_webhook'])
        .where(function unpriced() {
          this.whereNull('monthly_total').orWhere('monthly_total', 0);
        })
        .where(function noOnetime() {
          this.whereNull('onetime_total').orWhere('onetime_total', 0);
        })
        .orderBy('created_at', 'desc')
        .first();
      // The scope verdict already rendered in the pre-check above — the
      // shell branch needs nothing further, and the full handoff reuses
      // the pre-check's triage so the ladder never runs twice.
      const handoff = existingShell
        ? { drafted: false, terminal: false }
        : await engineDraftHandoff(
          customer, body, `service selected (${cls.interest})`,
          { precomputedTriage: scopePreCheck.triage, triggerSmsLogId },
        );
      if (handoff.drafted) return { handled: true, next: 'estimate_drafted' };
      // Scope-refused: handled, but nothing was drafted and nothing is
      // owed. The state stays put (an 'estimate_drafted' stamp would be a
      // lie) so a genuine in-scope follow-up still gets the machine.
      // Same contract as the pre-check above: no draft, nothing said, so
      // the inbound message still flows into normal notification handling.
      if (handoff.terminal) return { handled: true, terminal: true, next: status };
      const estimate = await createOrUpdateDraftEstimate(customer, cls.interest);
      await db('customers').where({ id: customer.id }).update({
        lead_intake_status: 'estimate_drafted',
      });
      await notifyAdam(customer, cls.interest, estimate);
      if (estimate?.automationBlockedDuplicate) {
        logger.info(`[lead-intake] Duplicate estimate blocked for customer ${customer.id} (${cls.interest}) — classifier=${cls.method}`);
      } else {
        logger.info(`[lead-intake] Drafted estimate for customer ${customer.id} (${cls.interest}) — classifier=${cls.method}`);
      }
      return { handled: true, next: 'estimate_drafted' };
    }

    await db('customers').where({ id: customer.id }).update({
      lead_intake_status: 'awaiting_address',
    });
    // Ask-the-customer loop (GATE_ESTIMATE_CLARIFY_ASKS): the machine now
    // WAITS for an address but nothing asks for one — the auto-reply's menu
    // prompt was deliberately removed. Park an approval-gated clarifying
    // SMS so the question goes out only on the owner's click. Fail-soft.
    try {
      const { parkClarifyAsk } = require('./estimate-clarify-asks');
      await parkClarifyAsk({
        missing: ['street_address'],
        phone: customer.phone,
        firstName: customer.first_name,
        customerId: customer.id,
        source: 'lead_intake_awaiting_address',
        // Mid-SMS-conversation — the contact is texting this number now.
        channelProvenance: 'sms',
      });
    } catch (e) {
      logger.error(`[lead-intake] clarify ask failed: ${e.message}`);
    }
    logger.info(`[lead-intake] Awaiting address from customer ${customer.id} after selecting ${cls.interest}`);
    return { handled: false };
  }

  // ── State: awaiting_address ────────────────────────────────────────
  if (status === 'awaiting_address') {
    if (!looksLikeAddress(body)) {
      return { handled: false };
    }

    // TERMINAL SCOPE CHECK before ANY persist — same before-writes
    // contract as the awaiting_service branch: '100 Palm Ave — actually
    // looking for power washing' must not write address_line1 and stamp
    // the clarify answered on its way to a refusal.
    const scopePreCheck = await engineDraftHandoff(
      customer, body, 'scope pre-check (awaiting_address)', { scopeCheckOnly: true, triggerSmsLogId },
    );
    // terminal:true = consumed for DRAFTING only. NOTHING was said to the
    // customer and no state advanced, so the webhook must NOT treat this as
    // a fully handled reply: it still owes the message the normal inbound
    // bell/push/owner-forward. Suppressing the quote was right; suppressing
    // the notification would bury real service instructions ("this is for
    // Friday's visit, please treat the backyard") in the comms log.
    if (scopePreCheck.terminal) return { handled: true, terminal: true, next: status };

    if (!(await persistAddressAndMarkClarified(customer, body.trim()))) {
      return { handled: true, terminal: true, next: status };
    }

    const interest = customer.lead_service_interest;
    if (!interest) {
      // Shouldn't normally happen, but guard against it — fall through.
      return { handled: false };
    }

    // Shell-aware handoff — same rule as the awaiting_service branch: the
    // engine only runs when no open shell would block its priced draft.
    const existingShell = await db('estimates')
      .where({ customer_id: customer.id, status: 'draft' })
      .whereNull('archived_at')
      .whereIn('source', ['sms_intake', 'lead_webhook'])
      .where(function unpriced() {
        this.whereNull('monthly_total').orWhere('monthly_total', 0);
      })
      .where(function noOnetime() {
        this.whereNull('onetime_total').orWhere('onetime_total', 0);
      })
      .where(function noAnnual() {
        this.whereNull('annual_total').orWhere('annual_total', 0);
      })
      .orderBy('created_at', 'desc')
      .first();
    // Verdict already rendered in the pre-check above; the full handoff
    // reuses its triage so the ladder never runs twice.
    const handoff = existingShell
      ? { drafted: false, terminal: false }
      : await engineDraftHandoff(
        customer, body, `address captured (${interest})`,
        { precomputedTriage: scopePreCheck.triage, triggerSmsLogId },
      );
    if (handoff.drafted) return { handled: true, next: 'estimate_drafted' };
    // Scope-refused — same contract as the awaiting_service branch above:
    // handled, no estimate, no owner alert, state unchanged.
    // Same contract as the pre-check above: no draft, nothing said, so
    // the inbound message still flows into normal notification handling.
    if (handoff.terminal) return { handled: true, terminal: true, next: status };

    const estimate = await createOrUpdateDraftEstimate(customer, interest);
    await db('customers').where({ id: customer.id }).update({
      lead_intake_status: 'estimate_drafted',
      updated_at: new Date(),
    });
    await notifyAdam(customer, interest, estimate);
    if (estimate?.automationBlockedDuplicate) {
      logger.info(`[lead-intake] Duplicate estimate blocked for customer ${customer.id} (${interest}) after address capture`);
    } else {
      logger.info(`[lead-intake] Drafted estimate for customer ${customer.id} (${interest}) after address capture`);
    }
    return { handled: true, next: 'estimate_drafted' };
  }

  return { handled: false };
}

module.exports = { handleIntakeReply, recordCallTextReply, resolveSmsIntakeAddress, _test: { savedCustomerAddressMatches } };
