/**
 * Draft→sent learning loop for AI-composed estimates (estimator backlog PR4).
 *
 * The problem: reviseAdminEstimate replaces estimate_data WHOLESALE (only
 * lead_id/scheduled_service_id survive), so the AI's original composition is
 * destroyed by the first admin edit and nothing measures how much the
 * operator changed a draft before sending it. This module captures that
 * baseline lazily — on the first PRE-SEND revise — and stamps one learning
 * event per estimate at first send with a structured edit summary.
 *
 * Lazy capture is correct by construction: every operator EDIT funnels
 * through reviseAdminEstimate, and the one write path that replaces a
 * draft's composition without it — Agent Estimate's revise-in-place, where
 * the AGENT re-composes the draft — resets the baseline instead (see
 * resetDraftBaseline). Invariant: "no baseline row at send time" proves the
 * draft went out exactly as the AI last composed it. No creation-site hooks
 * needed.
 *
 * Concurrency contract: the WRITE paths (baseline capture, baseline reset)
 * run inside their caller's transaction — atomic with the composition
 * change they describe, so no commit gap can let a concurrent send diff
 * against a missing or obsolete baseline, and the estimates row lock
 * serializes racing writers. Inside a transaction there is no try/catch: a
 * caught PG error still poisons the enclosing transaction, so pretending
 * to be fail-soft there would be a lie. The statements are a guarded
 * insert/update/delete on our own tables — realistic failures are
 * connection-level, where the transaction is doomed regardless. The SEND
 * path stamp (recordSentLearningEvent) stays fail-soft on the root
 * connection: it runs after the send finalized and must never turn a
 * delivered estimate into an error.
 *
 * Internal-only data: edit summaries hold keys/booleans/numbers, never free
 * text, and nothing here may touch the estimates.notes column (that column
 * is customer-visible via the public estimate endpoint).
 */

const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');

// Two AI composers write sendable drafts today: the call-triggered engine
// AND the Agent Estimate workspace both stamp source='estimator_engine'
// (the SMS-thread lane included — it shares the engine pipeline); the
// legacy IB quoting tool stamps source='ai_agent'. Everything else
// (manual, quote_wizard, email_inquiry, lead_webhook, sms_intake,
// lead_agent, booking_assessment) is out of scope for edit distance —
// human-authored, customer-self-served, template-built, or bare unpriced
// intake shells (booking_assessment included: an assessment pre-draft
// carries no AI-composed pricing to measure edits against).
const AI_DRAFT_SOURCES = new Set(['estimator_engine', 'ai_agent']);

function parseData(raw) {
  try {
    return typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
  } catch {
    return {};
  }
}

function money(value) {
  const num = parseFloat(value);
  return Number.isFinite(num) ? Math.round(num * 100) / 100 : 0;
}

function norm(value) {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function notesDigest(notes) {
  return crypto.createHash('sha256').update(norm(notes)).digest('hex').slice(0, 16);
}

function baselineFieldsFrom(row) {
  return {
    address: row.address || null,
    customer_name: row.customer_name || null,
    customer_phone: row.customer_phone || null,
    customer_email: row.customer_email || null,
    monthly_total: money(row.monthly_total),
    annual_total: money(row.annual_total),
    onetime_total: money(row.onetime_total),
    waveguard_tier: row.waveguard_tier || null,
    service_interest: row.service_interest || null,
    category: row.category || null,
    notes_digest: notesDigest(row.notes),
    show_one_time_option: Boolean(row.show_one_time_option),
    bill_by_invoice: Boolean(row.bill_by_invoice),
  };
}

// Service keys across the persisted shapes: engine + ai_agent drafts store
// pricing inputs at engineInputs.services (object keyed by ENGINE service
// key: pest, lawn, oneTimePest); the admin builder's save persists the raw
// /calculate-estimate payload, whose engineRequest.selectedServices is an
// ARRAY of BUILDER codes (PEST, LAWN, OT_PEST). The two vocabularies are
// different names for the same services, so a code array is run through the
// builder's own translator (translateV2CallToV1Input, the same one the save
// path reprices with) before the diff. Comparing them raw reported a remove
// plus an add on every send (60-day read 2026-10-03: 37 of 49 "service
// changes" were pest vs PEST). Absent a readable shape, or when the codes
// cannot be translated, the side is not comparable and the diff omits the
// service arrays rather than reporting a false change or a false empty set.
function translateBuilderCodes(engineRequest, codes) {
  if (!codes.length) return [];
  let translate;
  try {
    // Lazy: the route adapter requires services that require this module.
    translate = require('../routes/property-lookup-v2').translateV2CallToV1Input;
  } catch {
    return null;
  }
  if (typeof translate !== 'function') return null;
  try {
    const input = translate(engineRequest.profile || {}, codes, engineRequest.options || {});
    const keys = Object.keys(input?.services || {});
    // Codes the translator does not know yield nothing: unknown, not "none".
    return keys.length ? canonicalEngineKeys(keys) : null;
  } catch {
    return null;
  }
}

// Engine keys the pricing engine reads as one service (estimate-engine.js:
// `services.termite || services.termiteBait || services.termite_bait`, and
// the same for palm, BoraCare, pre-slab, flea and recurring foam). Both
// sides are reduced to one spelling so an alias is never an add plus a remove.
const ENGINE_KEY_ALIASES = Object.freeze({
  termiteBait: 'termite',
  termite_bait: 'termite',
  palm: 'palmInjection',
  bora_care: 'boraCare',
  pre_slab_termiticide: 'preSlabTermiticide',
  preSlab: 'preSlabTermiticide',
  // The builder's PRESLAB emits preSlabTermiticide; the Termidor keys are
  // the legacy spelling of the same treatment.
  preSlabTermidor: 'preSlabTermiticide',
  pre_slab_termidor: 'preSlabTermiticide',
  fleaExterior: 'flea',
  foam_recurring: 'foamRecurring',
});
const canonicalEngineKeys = (keys) => [...new Set(keys.map((k) => ENGINE_KEY_ALIASES[k] || k))].sort();

function serviceKeysFrom(data) {
  const services = data?.engineInputs?.services
    || data?.engineRequest?.services
    || data?.inputs?.services;
  if (services && typeof services === 'object' && !Array.isArray(services)) {
    return canonicalEngineKeys(Object.keys(services));
  }
  const selected = data?.engineRequest?.selectedServices;
  if (Array.isArray(selected)) {
    const codes = [...new Set(selected.filter((key) => typeof key === 'string'))];
    return translateBuilderCodes(data.engineRequest, codes);
  }
  return null;
}

// The same address in another FORMAT is not an edit. The engine draft holds
// the address as the caller gave it; the builder's save replaces it with the
// autocomplete form. Sameness is the estimator engine's own comparator
// (address-compare.js sameStreetAddress: whole street line with suffix,
// direction, route and unit forms canonicalized; city and ZIP must agree
// when both sides carry one), with the unit required to match exactly, so an
// added, dropped or changed unit is a change. Its limits are the shared
// parser's (a unit written after the ZIP is not read as a unit); they are
// kept in that one module rather than re-decided here.
function sameProperty(a, b) {
  if (norm(a) === norm(b)) return true;
  // Lazy: the engine module tree is not needed by the write paths here.
  const { sameStreetAddress } = require('./estimator-engine/address-compare');
  if (!sameStreetAddress(a, b, { requireExactUnit: true })) return false;
  // The comparator checks street, unit, city and ZIP; a different state with
  // neither ZIP given is a different place too.
  const { parseRawAddress } = require('../utils/address-normalizer');
  const [stateA, stateB] = [a, b].map((raw) => norm(parseRawAddress(raw)?.state));
  return !(stateA && stateB && stateA !== stateB);
}

// The builder's save folds the WaveGuard setup fee into the stored one-time
// total (result.oneTime.membershipFee); the engine draft's stored total
// leaves it out (60-day read 2026-10-03: 34 of 36 one-time changes were
// exactly this fee). Whether a given draft already owed that fee depends on
// its recurring service mix and waivers, which this diff does not decide.
// So the totals are compared exactly as stored, and the fee the sent row
// carries is recorded beside them (sentSetupFee) for the reader to weigh.
function builderSetupFee(data) {
  if (!Array.isArray(data?.engineRequest?.selectedServices)) return 0;
  const root = data.result && typeof data.result === 'object' ? data.result : data;
  const fee = parseFloat(root?.oneTime?.membershipFee);
  return Number.isFinite(fee) && fee > 0 ? money(fee) : 0;
}

function quotedSetupFeeOverride(data) {
  const quote = data?.setupFeeQuote;
  if (!quote || typeof quote !== 'object') return null;
  if (quote.waived) return 0;
  const quoted = parseFloat(quote.amount);
  return Number.isFinite(quoted) ? (quoted > 0 ? money(quoted) : 0) : null;
}

function baselineEngineSetupFee(data) {
  if (!data || typeof data !== 'object') return 0;
  if (data.membershipSnapshot?.isExistingCustomer === true || data.operatorPriceAdjustment?.waiveSetupFee === true) return 0;
  const override = quotedSetupFeeOverride(data);
  if (override !== null) return override;
  const v1Result = data.engineResult;
  if (!v1Result || v1Result.membershipSetupFeeWaived === true || !Array.isArray(v1Result.lineItems)) return 0;
  const recurring = v1Result.lineItems.filter((item) => item && item.type !== 'one_time' && item.recurring !== false && item.quoteRequired !== true);
  if (!recurring.length || !require('./estimate-converter').recurringMixHasMembershipFeeService(recurring)) return 0;
  const pestLI = recurring.find((item) => item.service === 'pest' || item.service === 'pest_control');
  const rawFee = pestLI ? parseFloat(pestLI.initialFee) : Number(require('./pricing-engine/constants').PEST.initialFee);
  return Number.isFinite(rawFee) && rawFee > 0 ? money(rawFee) : 0;
}

function effectiveSetupFee(data) {
  if (Array.isArray(data?.engineRequest?.selectedServices)) return builderSetupFee(data);
  return baselineEngineSetupFee(data);
}

// True when the ONLY total that moved is onetime_total increasing by the exact
// setup fee that the engine baseline already owed (stored separately on engine drafts).
function isSetupFeeOnlyTotalChange(totals, sentSetupFee, baselineFee) {
  if (!totals || !sentSetupFee) return false;
  const keys = Object.keys(totals);
  if (keys.length !== 1 || keys[0] !== 'onetime_total') return false;
  const expected = money(sentSetupFee);
  if (baselineFee !== expected) return false;
  const { from, to } = totals.onetime_total;
  return money(to - from) === expected;
}

function compareDisplayOptions(fields, sentRow, summary) {
  const comparable = typeof fields.show_one_time_option === 'boolean'
    && typeof fields.bill_by_invoice === 'boolean';
  if (comparable && (
    fields.show_one_time_option !== Boolean(sentRow.show_one_time_option)
    || fields.bill_by_invoice !== Boolean(sentRow.bill_by_invoice)
  )) {
    summary.optionsChanged = true;
  }
  return comparable;
}

function hasAnyTrackedDiff(summary, hasSubstantiveTotalsChange) {
  return Boolean(
    hasSubstantiveTotalsChange
    || summary.addressChanged
    || summary.contactChanged
    || summary.tierChanged
    || summary.serviceInterestChanged
    || summary.categoryChanged
    || summary.notesChanged
    || summary.optionsChanged
    || summary.setupFeeChanged
    || summary.servicesAdded
    || summary.servicesRemoved,
  );
}

/**
 * Pure diff between the captured baseline row and the sent estimate row.
 * baseline === null ⇒ never revised ⇒ sent exactly as composed.
 */
function computeEditSummary({ baseline, sentRow }) {
  if (!baseline) {
    return { reviseCount: 0, baselineCapture: null, sentUnedited: true };
  }
  const fields = parseData(baseline.baseline_fields);
  const baselineData = parseData(baseline.baseline_estimate_data);
  const sentData = parseData(sentRow.estimate_data);
  const summary = {
    reviseCount: baseline.revise_count || 0,
    baselineCapture: baseline.capture_point || 'first_revise',
  };

  const totals = {};
  for (const key of ['monthly_total', 'annual_total', 'onetime_total']) {
    const from = money(fields[key]);
    const to = money(sentRow[key]);
    if (from !== to) totals[key] = { from, to };
  }
  if (Object.keys(totals).length) summary.totalsChanged = totals;
  const sentSetupFee = builderSetupFee(sentData);
  if (sentSetupFee && !builderSetupFee(baselineData)) summary.sentSetupFee = sentSetupFee;

  if (!sameProperty(fields.address, sentRow.address)) summary.addressChanged = true;
  if (
    norm(fields.customer_name) !== norm(sentRow.customer_name)
    || norm(fields.customer_phone) !== norm(sentRow.customer_phone)
    || norm(fields.customer_email) !== norm(sentRow.customer_email)
  ) summary.contactChanged = true;
  if (norm(fields.waveguard_tier) !== norm(sentRow.waveguard_tier)) summary.tierChanged = true;
  if (norm(fields.category) !== norm(sentRow.category)) summary.categoryChanged = true;

  const baseKeys = serviceKeysFrom(baselineData);
  const sentKeys = serviceKeysFrom(sentData);
  if (baseKeys && sentKeys) {
    const added = sentKeys.filter((k) => !baseKeys.includes(k));
    const removed = baseKeys.filter((k) => !sentKeys.includes(k));
    if (added.length) summary.servicesAdded = added;
    if (removed.length) summary.servicesRemoved = removed;
    summary.servicesComparable = true;
  } else {
    summary.servicesComparable = false;
  }
  // service_interest is a display label: the engine writes the caller's
  // words ("Quarterly Pest Control Service"), the builder its own category
  // name ("Pest Control"). When the service keys are comparable they are the
  // record of what changed; the label counts only when they are not.
  if (!summary.servicesComparable && norm(fields.service_interest) !== norm(sentRow.service_interest)) {
    summary.serviceInterestChanged = true;
  }

  const notesComparable = typeof fields.notes_digest === 'string' && fields.notes_digest.length > 0;
  if (notesComparable && fields.notes_digest !== notesDigest(sentRow.notes)) {
    summary.notesChanged = true;
  }
  const optionsComparable = compareDisplayOptions(fields, sentRow, summary);

  const baselineFee = effectiveSetupFee(baselineData);
  const sentFee = effectiveSetupFee(sentData);
  const setupFeeOnlyChange = isSetupFeeOnlyTotalChange(summary.totalsChanged, summary.sentSetupFee, baselineFee);
  if (setupFeeOnlyChange) summary.setupFeeOnlyChange = true;
  if (baselineFee !== sentFee
    || Boolean(baselineData?.operatorPriceAdjustment?.waiveSetupFee) !== Boolean(sentData?.operatorPriceAdjustment?.waiveSetupFee)) {
    summary.setupFeeChanged = { from: baselineFee, to: sentFee };
  }
  const hasSubstantiveTotalsChange = Boolean(summary.totalsChanged) && !setupFeeOnlyChange;

  summary.sentUnedited = summary.servicesComparable !== false
    && notesComparable
    && optionsComparable
    && !hasAnyTrackedDiff(summary, hasSubstantiveTotalsChange);
  return summary;
}

/**
 * Called by reviseAdminEstimate INSIDE its revise transaction (pass trx),
 * after the guarded UPDATE won, with the PRE-EDIT row. Atomicity matters:
 * were the rewrite committed before this insert, a concurrent send would
 * read the revised draft as "unedited", and an Agent Estimate recompose
 * could reset nothing and then have a stale baseline appear afterward.
 * First pre-send revise captures the baseline; later ones only bump the
 * counter. Post-send revises are the edit-of-sent lane, not draft
 * calibration — skipped.
 */
async function recordPreSendRevision({ priorEstimate, trx = db }) {
  if (!priorEstimate?.id) return null;
  if (!AI_DRAFT_SOURCES.has(priorEstimate.source)) return null;
  if (priorEstimate.sent_at) return null;

  const inserted = await trx('estimate_draft_baselines')
    .insert({
      estimate_id: priorEstimate.id,
      source: priorEstimate.source,
      baseline_estimate_data: JSON.stringify(parseData(priorEstimate.estimate_data)),
      baseline_fields: JSON.stringify(baselineFieldsFrom(priorEstimate)),
      capture_point: 'first_revise',
      revise_count: 1,
      first_revised_at: trx.fn.now(),
      last_revised_at: trx.fn.now(),
    })
    .onConflict('estimate_id')
    .ignore()
    .returning('id');

  if (!inserted || !inserted.length) {
    await trx('estimate_draft_baselines')
      .where({ estimate_id: priorEstimate.id })
      .update({
        revise_count: trx.raw('revise_count + 1'),
        last_revised_at: trx.fn.now(),
        updated_at: trx.fn.now(),
      });
  }
  return true;
}

// "No baseline ⇒ never edited" only holds for drafts created after the
// capture hook was LIVE — an AI draft edited before that but sent after
// has no baseline because the hook didn't exist, not because it went out
// untouched. knex_migrations gives when the ledger migration ran, but
// Railway runs migrations BEFORE the app rollout, so old hook-less pods
// keep writing for a few more minutes — the margin conservatively covers
// that migrate→rollout window (drafts inside it read as unknown, never as
// falsely unedited). A lookup failure is not cached (retry next send) and
// degrades to 0 = treat drafts as post-cutover.
const LEDGER_ROLLOUT_MARGIN_MS = 60 * 60 * 1000;
let ledgerCutoverPromise = null;
function ledgerCutoverMs() {
  if (!ledgerCutoverPromise) {
    ledgerCutoverPromise = db('knex_migrations')
      .where('name', 'like', '%estimate_learning_loop%')
      .first()
      .then((migrationRow) => {
        const ts = new Date(migrationRow?.migration_time ?? NaN).getTime();
        if (!Number.isFinite(ts) || ts <= 0) {
          // Absent/unreadable row — don't cache, retry on the next send.
          ledgerCutoverPromise = null;
          return 0;
        }
        return ts;
      })
      .catch((err) => {
        logger.warn(`[estimate-learning] ledger cutover lookup failed: ${err.message}`);
        ledgerCutoverPromise = null;
        return 0;
      });
  }
  return ledgerCutoverPromise;
}

/**
 * Called from the send path after the send finalizes. Stamps one 'sent'
 * learning event per estimate (first send wins; the unique constraint makes
 * resends no-ops). Lane comes from the baseline's estimatorEngine snapshot
 * when a revise destroyed it on the live row. Drafts that predate the
 * ledger stamp an explicit unknown (sent_unedited: null) instead of a
 * false "unedited".
 *
 * sentRow is REQUIRED and must be the caller's claimed PRE-FINALIZE
 * snapshot, never a re-read of the live row, for two reasons: a customer
 * can accept between delivery and this stamp (routine on the superseded
 * path), and acceptance rewrites totals and estimate_data with the
 * CUSTOMER's frequency/service choices — which must never read as
 * pre-send operator edits. And the snapshot's own sent_at gates first-send
 * detection: a resend's snapshot carries the prior send's timestamp and is
 * skipped, so a first-send stamp that was lost to a transient failure can
 * never be back-filled later by a resend's post-edit composition.
 */
// How far above the calculated price each repeating service went out (learned-prices.js), on a draft the engine made from a
// call or a text and a person sent. An automatic send says nothing about what a person would charge.
function lineRaisesSent(baseline, row) {
  const sent = parseData(row.estimate_data);
  const drafted = baseline ? parseData(baseline.baseline_estimate_data) : sent;
  const { callLogId, smsThreadKey } = drafted?.estimatorEngine || {};
  if (!callLogId && !smsThreadKey) return {};
  if (sent?.automation?.autoSend?.claimedAt) return {};
  const lineRaises = require('./learned-prices').lineRaisesOf(sent, serviceKeysFrom(sent));
  return Object.keys(lineRaises).length ? { lineRaises } : {};
}

async function recordSentLearningEvent({ estimateId, sentRow = null }) {
  try {
    if (!estimateId || !sentRow) return null;
    const row = sentRow;
    if (!AI_DRAFT_SOURCES.has(row.source)) return null;
    if (row.sent_at) return null;
    // Commercial proposal rows are excluded from edit calibration: the
    // proposal PUT is an operator-authored layer that never passes through
    // reviseAdminEstimate (which itself refuses COMMERCIAL rows), so a
    // missing baseline on a proposal send proves nothing about edits. The
    // commercial lane gets its own instrumentation when it gets its own
    // composer.
    if (String(row.category || '').toUpperCase() === 'COMMERCIAL'
      || parseData(row.estimate_data)?.proposal) return null;

    const baseline = await db('estimate_draft_baselines')
      .where({ estimate_id: row.id })
      .first();
    let summary;
    if (baseline) {
      summary = computeEditSummary({ baseline, sentRow: row });
    } else {
      // No baseline: "never edited" and "edited before the ledger was live"
      // are distinguished only by the cutover. When that lookup fails, the
      // stamp is unknown — first-send-wins makes a wrong guess permanent.
      const createdMs = new Date(row.created_at ?? NaN).getTime();
      const cutoverMs = await ledgerCutoverMs();
      if (!cutoverMs) {
        summary = { reviseCount: null, baselineCapture: 'cutover_unknown', sentUnedited: null };
      } else if (Number.isFinite(createdMs) && createdMs < cutoverMs + LEDGER_ROLLOUT_MARGIN_MS) {
        summary = { reviseCount: null, baselineCapture: 'pre_ledger', sentUnedited: null };
      } else {
        summary = computeEditSummary({ baseline: null, sentRow: row });
      }
    }
    Object.assign(summary, lineRaisesSent(baseline, row));
    const lane = (baseline && parseData(baseline.baseline_estimate_data)?.estimatorEngine?.lane)
      || parseData(row.estimate_data)?.estimatorEngine?.lane
      || null;

    await db('estimate_learning_events')
      .insert({
        estimate_id: row.id,
        event_type: 'sent',
        source: row.source,
        lane,
        edit_summary: JSON.stringify(summary),
        sent_unedited: summary.sentUnedited ?? null,
      })
      .onConflict(['estimate_id', 'event_type'])
      .ignore();
    return summary;
  } catch (err) {
    logger.warn(`[estimate-learning] sent event failed for estimate ${estimateId}: ${err.message}`);
    return null;
  }
}

/**
 * Called when an AI composer REPLACES a draft's composition wholesale
 * (Agent Estimate's revise-in-place). The captured baseline describes the
 * replaced composition — drop it so the live row is once again "the latest
 * AI composition" and a later operator edit captures a fresh baseline.
 * Keeping it would count the agent's own re-composition as operator edit
 * distance.
 *
 * Unlike the capture paths, this runs INSIDE the recomposition's
 * transaction (pass trx): the delete must be atomic with the composition
 * swap — a commit gap would let a concurrent send diff the new composition
 * against the obsolete baseline — and a rollback then preserves the
 * baseline automatically. The trade-off is accepted: a delete can only
 * realistically fail on connection-level errors, where the enclosing
 * transaction is doomed regardless, so joining it cannot poison an
 * otherwise-healthy revise. No try/catch here — inside an aborted PG
 * transaction a caught error would still poison the caller.
 */
async function resetDraftBaseline({ estimateId, trx = db }) {
  if (!estimateId) return null;
  await trx('estimate_draft_baselines').where({ estimate_id: estimateId }).del();
  return true;
}

module.exports = {
  AI_DRAFT_SOURCES,
  computeEditSummary,
  recordPreSendRevision,
  recordSentLearningEvent,
  resetDraftBaseline,
  _private: {
    baselineFieldsFrom,
    serviceKeysFrom,
    sameProperty,
    builderSetupFee,
    money,
    norm,
    // Test-only: the cutover is cached for the process lifetime.
    resetLedgerCutoverCache: () => {
      ledgerCutoverPromise = null;
    },
  },
};
