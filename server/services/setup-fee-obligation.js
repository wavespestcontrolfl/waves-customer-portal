// ============================================================
// setup-fee-obligation.js
//
// Detects an accepted pay-per-application estimate whose WaveGuard setup
// fee (and with it the whole acceptance invoice — setup + first
// application) was NEVER minted. The standard verbal "Mark Won" accept
// skips the acceptance invoice by design (estimate-manual-acceptance:
// scheduling and invoicing stay under operator control), and a public
// accept whose invoice mint failed inside the converter's non-blocking
// try lands in the same state — so the first visit would auto-bill only
// the per-application price and the one-time setup fee silently
// evaporates. Completion billing consults this detector to PARK that
// first visit for manual billing instead (owner ruling 2026-08-24, same
// shape as the canceled-setup-fee parking from #3474), and the
// scheduling surfaces consult it to warn before completion.
//
// "Owed" here means ALL of:
//   - the estimate exists, is accepted, and the customer actually agreed
//     to the fee: the persisted send-snapshot shows it, or — absent
//     affirmative snapshot evidence (fee-less bundles are stale shapes
//     repaired at view time, never proof) — the accept postdates the end
//     of the rule's go-live day (older accepts never promised the fee);
//   - the accepted recurring mix actually carries the fee per the ONE
//     authority (estimate-converter.shouldIncludeWaveGuardSetupFeeForRecurring
//     — existing-customer waiver, operator waiver, bundle rule, solo
//     pest/mosquito rule all live there);
//   - it is not invoice-mode (bill_by_invoice bills through its own
//     proposal invoice) and holds no LIVE annual-prepay term (prepay
//     waives the fee; a cancelled term returned the customer to
//     per-application billing and does not suppress);
//   - the converter actually ran for it (activity_log
//     'estimate_converted' row) — the provenance that the acceptance
//     reached the invoicing decision at all;
//   - NO LIVE invoice stamped "accepted estimate #<id>" exists, and no
//     dead (void/refunded/canceled) stamped invoice that resolves it
//     exists. Resolving = refunded in ANY attachment state (the fee was
//     collected then deliberately refunded — an operator money action,
//     and a bounced refund restores the row to paid; never instruct a
//     re-bill), or canceled/cancelled + a positive setup-fee line +
//     PROVABLY discoverable by #3474's canceledSetupFee lane (attached
//     to a same-estimate visit on the completing visit's scheduled
//     date). Attachment alone proves nothing:
//     findFirstApplicationInvoiceForEstimateService excludes 'void'
//     outright and only joins same-date siblings, so a void attached
//     invoice, or a canceled one on a replaced-and-moved visit, leaves
//     the fee genuinely unbilled and the obligation survives it.
// ============================================================

const db = require('../models/db');

// The solo-plan setup-fee rule went live the EVENING of 2026-07-10 (see
// pricingBundleMissingRequiredSetupFee in estimate-public). Persisted
// acceptance-time display evidence outranks any date: the send snapshot's
// pricing bundle records exactly what the customer was shown. Only when
// no snapshot exists does the date decide, and then the cutoff is the END
// of 2026-07-10 ET — a midnight-UTC calendar proxy would sweep in
// same-day accepts whose estimate predated the evening deploy and demand
// an unagreed $99 (Codex P0, pre-push round 3). Fail-safe direction:
// without display evidence, an ambiguous same-day accept is OUT of scope.
const SETUP_FEE_RULE_SAFE_CUTOFF = '2026-07-11T04:00:00Z'; // 2026-07-11 00:00 ET

// Did the estimate the customer accepted actually SHOW the setup fee?
// Reads the persisted send-snapshot pricing bundle using the same
// service-key recognizers as pricingBundleMissingRequiredSetupFee.
// Returns 'shown' on affirmative evidence, 'feeless' when a bundle
// exists with no fee, null when there is no bundle at all. 'feeless' is
// deliberately NOT no-fee proof for a PUBLIC accept — a fee-less bundle
// on a fee-due mix is exactly the STALE shape estimate-public
// invalidates and recomputes WITH the fee at view time (Codex P0,
// pre-push round 4) — but a MANUAL Mark Won accept involves no page
// view, so there the fee-less snapshot IS the last pricing the customer
// saw (Codex P0, pre-push round 15).
// Returns { evidence: 'shown'|'feeless'|null, amount: number|null } —
// the amount is the FROZEN fee the customer actually accepted (a legacy
// or discounted snapshot may show something other than the current
// constant; the obligation must demand the accepted price, and changing
// WAVEGUARD_SETUP_FEE must never retro-edit outstanding obligations —
// Codex PR r4 P1).
function snapshotShowsSetupFee(estimateData) {
  const bundle = estimateData?.sendSnapshot?.pricingBundle;
  if (!bundle || typeof bundle !== 'object') return { evidence: null, amount: null };
  // Legacy frozen rows carry no normalized service key ("WaveGuard
  // Membership Setup", price 99) — the SAME textual recognizer the public
  // pricing path uses (isWaveGuardSetupOneTimeItem) must count them as
  // fee-shown, or a post-cutoff manual accept of a legacy snapshot would
  // read 'feeless' and disable the guard (Codex PR r3 P1).
  let isLegacySetupItem = () => false;
  let legacyAmount = null;
  try {
    ({
      isWaveGuardSetupOneTimeItem: isLegacySetupItem,
      oneTimeItemAmount: legacyAmount,
    } = require('../routes/estimate-public'));
  } catch { /* route unavailable in some harnesses — service-key check stands */ }
  const isSetupRow = (row) => row?.service === 'waveguard_setup' || isLegacySetupItem(row || {});
  // Amount precedence mirrors the authoritative row parser
  // (oneTimeItemAmount): DISCOUNTED fields outrank the original price —
  // the obligation must demand what the customer actually saw, never the
  // pre-discount figure (Codex PR r5 P1).
  // Zero is AUTHORITATIVE (Codex P0): a fully discounted/legacy $0 fee
  // row means the customer agreed to zero — never fall back to the
  // current constant for a row that exists. null = amount unreadable.
  const rowAmount = (row) => {
    const n = typeof legacyAmount === 'function'
      ? legacyAmount(row || {})
      : Number(row?.priceAfterDiscount ?? row?.totalAfterDiscount ?? row?.amount ?? row?.price ?? row?.total ?? row?.unit_price);
    return Number.isFinite(n) ? Math.max(0, Math.round(n * 100) / 100) : null;
  };
  const hit = (Array.isArray(bundle.firstVisitFees) ? bundle.firstVisitFees : []).find(isSetupRow)
    || (Array.isArray(bundle.oneTimeBreakdown?.items) ? bundle.oneTimeBreakdown.items : []).find(isSetupRow)
    || (bundle.setupFee && isSetupRow(bundle.setupFee) ? bundle.setupFee : null);
  if (hit) return { evidence: 'shown', amount: rowAmount(hit) };
  return { evidence: 'feeless', amount: null };
}

function parseEstimateData(raw) {
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) || {}; } catch { return {}; }
  }
  return raw || {};
}

// Plan membership by DURABLE recurring identity, never by service-type
// text: detectServiceLine only names a report category and defaults
// unknown types to 'pest', so a same-category one-time add-on (a pest
// corrective beside recurring pest service) would pass a text check
// (Codex P0, pre-push round 2). The converter/seeder stamp every billed
// plan row — parent AND children — is_recurring=true; that flag alone is
// the discriminator (Codex PR r3 P1): a non-recurring BOOSTER carries
// recurring_parent_id while explicitly billing its own one-off price
// (admin-schedule booster lane), so a parent link must never classify a
// row as a plan application. The obligation belongs to plan-application
// visits only: a one-time add-on/booster sourced from the same estimate
// must neither trigger the completion hold (suppressing its mint would
// drop its own charge) nor satisfy the first-visit check.
function isPlanApplicationRow(row) {
  return !!(row && row.is_recurring);
}

// Lanes whose first visit is covered without a per-visit completion invoice
// (the 8AM dues cron / the prepaid term pay for it). The completion mint never
// runs there, so a setup-fee stamp on such a customer's series can never be
// consumed — it is not a deferral, it is a stranded claim.
const DUES_COVERED_LANES = new Set(['monthly_membership', 'annual_prepay']);

// The dispatch alert that is the durable owed-fee record of a setup fee parked
// for the office to bill by hand.
const SETUP_FEE_OFFICE_BILLING_ALERT = 'setup_fee_office_billing';

// True when this estimate's own series carries the setup fee as a durable
// per-series claim: ANY live stamp on a series root of this estimate (the
// stamp IS the fee — a stamp at another amount is still the figure the
// completion mint bills, so calling the obligation "owed" on a cents mismatch
// would park the visit for a manual bill AND let the stamp auto-bill on top of
// it later). A NEGATIVE stamp is a completion's in-progress marker and always
// counts (resume mints or heals it); a positive stamp counts when its series
// can still consume it AND the customer's lane runs completion mints. The
// immutable setup_fee_claims record of a non-dead invoice on such a series
// (the claim consumed by the first performed completion; a stamp never
// outlives the mint, the record does) counts at whatever amount it billed. Query
// failures propagate: the caller fails CLOSED exactly as it does for the
// invoice reads below.
//
// A setup_fee_office_billing alert (open OR resolved) naming one of this
// estimate's series also counts: the fee was PARKED for the office to bill by
// hand (parkSetupFeeStampForOffice) and the stamp is cleared, so the office
// owns the fee and nothing may park a second manual bill or auto-bill it.
//
// Returns { covers, unconsumableStamps }: live positive stamps this estimate's
// series carries that NO completion can ever consume (dues-covered lane / a
// series with no live consumer). When the obligation is then owed the
// completion parks these for the office (never clears them to nothing), so the
// fee is billed once, by hand.
const rows = (value) => (Array.isArray(value) ? value : []);
// An invoice in these states collected nothing, so its claim proves nothing.
const UNCOLLECTED_INVOICE_STATUSES = new Set(['void', 'canceled', 'cancelled']);

// TRUE when the office already owns the setup fee of any of these series: a
// setup_fee_office_billing alert (open OR resolved: a resolved alert means the
// office billed or dismissed it) names one of them. The stamp is cleared when
// a fee is parked, so every reader that would otherwise re-derive the fee (the
// first-visit detector, the direct rodent obligation, a second series booked
// from the same estimate) must ask this first.
async function officeParkedSetupFeeSeries(conn, seriesIds) {
  const ids = rows(seriesIds).filter((id) => id != null).map(String);
  if (!ids.length) return false;
  const parked = await conn('dispatch_alerts')
    .where({ type: SETUP_FEE_OFFICE_BILLING_ALERT })
    .whereRaw(`payload->>'seriesId' IN (${ids.map(() => '?').join(', ')})`, ids)
    .first('id');
  return !!parked;
}

// Cents an invoice's line items bill for a one-time setup fee (the line the
// completion mint and the office write, "… one-time setup fee"). Unreadable
// lines count as nothing, so an unclear invoice never retires a fee.
function setupLineCents(lineItems, setupLineRe = /one-time setup fee/i) {
  let lines = lineItems;
  if (typeof lines === 'string') { try { lines = JSON.parse(lines); } catch { lines = []; } }
  return rows(lines)
    .filter((li) => setupLineRe.test(String(li?.description || '')))
    .reduce((sum, li) => {
      const qty = Number(li?.quantity ?? 1);
      const value = li?.amount != null ? Number(li.amount) : Number(li?.unit_price) * (Number.isFinite(qty) ? qty : 1);
      return sum + (Number.isFinite(value) && value > 0 ? Math.round(value * 100) : 0);
    }, 0);
}

// The visits whose invoices may already bill a setup: the series', or the ones the caller found (a replaced series too).
function setupBillVisitIds(trx, parentId, billedVisitIds) {
  return billedVisitIds || trx('scheduled_services').select('id').where(function series() {
    this.where({ id: parentId }).orWhere({ recurring_parent_id: parentId });
  });
}

// The series an estimate's setup fee can live on: its own roots, plus the
// series PARENT of any appointment the accept adopted (source_estimate_id
// stays on that CHILD while the fee is stamped on its parent, which may belong
// to an older or unlinked series). Shared by the first-visit detector and the
// annual-prepay switch's waiver so both see the same stamps.
async function estimateSetupSeries(conn, estimate) {
  const scope = { source_estimate_id: estimate.id, customer_id: estimate.customer_id };
  const roots = rows(await conn('scheduled_services').where(scope).whereNull('recurring_parent_id')
    .select('id', 'status', 'pending_setup_fee'));
  const knownRootIds = new Set(roots.map((r) => String(r.id)));
  const adoptedParentIds = [...new Set(rows(await conn('scheduled_services').where(scope)
    .whereNotNull('recurring_parent_id').select('recurring_parent_id'))
    .map((c) => c.recurring_parent_id).filter((id) => id != null && !knownRootIds.has(String(id))))];
  const adoptedParents = adoptedParentIds.length
    ? rows(await conn('scheduled_services').whereIn('id', adoptedParentIds)
      .where({ customer_id: estimate.customer_id }).select('id', 'status', 'pending_setup_fee'))
    : [];
  return [...roots, ...adoptedParents].filter((r) => r && r.id != null);
}

// Owner ruling 2026-10-01 ("decide at the visit"): annual prepay waives the
// WaveGuard setup fee. A setup fee a pay-after-first-visit accept DEFERRED to
// the first visit (its estimate carries setupFeeDeferredToFirstVisit — on the
// series root, or on an adopted appointment under it) is neither billed nor
// parked while a live annual-prepay term covers the visit: the stamp simply
// waits, and a performed visit bills it once no prepay covers it. No switch,
// refund or revival bookkeeping, so the prepay lifecycle cannot drift from it.
// Rodent (bait-station) setup is NOT waived by prepay and never matches here.
// TRUE when a pay-after-first-visit accept deferred this series' setup fee:
// the estimate flag setupFeeDeferredToFirstVisit on any estimate tied to the
// series — the root, any child (an accept that adopted an existing appointment
// leaves its estimate on that CHILD while the fee sits on the parent), plus
// any extra estimate ids a caller already holds. One provenance check for
// every reader (the at-visit prepay waiver, the refund restoration).
async function seriesSetupFeeDeferredByPaf(conn, seriesIds, extraEstimateIds = []) {
  const ids = rows(seriesIds).filter((id) => id != null);
  const estimateIds = new Set(rows(extraEstimateIds).filter(Boolean).map(String));
  if (ids.length) {
    for (const row of rows(await conn('scheduled_services').whereIn('id', ids).select('source_estimate_id'))) {
      if (row.source_estimate_id) estimateIds.add(String(row.source_estimate_id));
    }
    for (const row of rows(await conn('scheduled_services').whereIn('recurring_parent_id', ids)
      .whereNotNull('source_estimate_id').select('source_estimate_id'))) {
      estimateIds.add(String(row.source_estimate_id));
    }
  }
  for (const id of estimateIds) {
    const estimate = await conn('estimates').where({ id }).first('estimate_data');
    if (parseEstimateData(estimate?.estimate_data).setupFeeDeferredToFirstVisit === true) return true;
  }
  return false;
}

async function prepayWaivesDeferredSetupFee(conn, { seriesId, visit } = {}) {
  if (!seriesId || !visit) return false;
  if (!(await seriesSetupFeeDeferredByPaf(conn, [seriesId]))) return false;
  // The ONE coverage authority for a visit (term status, plan scope, termite
  // grace): judged on the PERFORMED visit itself, strict — an unverifiable
  // coverage throws, so every caller fails closed (nothing billed, nothing
  // parked) instead of guessing.
  return require('./annual-prepay-renewals').annualPrepayCoversVisit(visit, conn, { throwOnError: true });
}

async function deferredSetupFeeCovers(conn, estimate, { completingVisitId = null, completingParentId = null } = {}) {
  const none = { covers: false, unconsumableStamps: [] };
  const covered = { covers: true, unconsumableStamps: [] };
  const rootRows = await estimateSetupSeries(conn, estimate);
  if (!rootRows.length) return none;
  const { seriesCanStillConsume } = require('./secure-appointment-plans');
  const { resolveBillingLane } = require('./billing-lane');
  const customerRow = await conn('customers').where({ id: estimate.customer_id })
    .first('billing_mode', 'waveguard_tier', 'monthly_rate');
  const laneMode = resolveBillingLane(customerRow || {}).mode;
  // The completing visit is itself a live consumer of its own series: a
  // parent already completed (a declined first visit) with the claim still
  // queued is consumed by THIS child, whatever status the row reads mid-
  // completion.
  const completingIds = new Set([completingVisitId, completingParentId].filter(Boolean).map(String));
  const completingVisit = completingVisitId ? await conn('scheduled_services').where({ id: completingVisitId }).first() : null;
  // An annual-prepay customer's visit is dues-covered only while a live term
  // covers it (the same canonical, strict coverage read): a performed visit no
  // term covers (expired/refunded term, a stale billing_mode) bills on its own
  // completion, so it consumes the stamp like any per-visit lane.
  const lanePaysAtCompletion = !DUES_COVERED_LANES.has(laneMode)
    || (laneMode === 'annual_prepay' && !!completingVisit
      && !(await require('./annual-prepay-renewals').annualPrepayCoversVisit(completingVisit, conn, { throwOnError: true })));
  const unconsumableStamps = [];
  for (const root of rootRows) {
    // No stamp, an unreadable one or a zero carries no fee (Number(null) is 0).
    const stamp = Number(root.pending_setup_fee);
    if (!stamp) continue;
    // A negative stamp is a completion mid-mint: deferred by definition; a
    // stamp an annual prepay waives right now is not owed either.
    if (stamp < 0 || await prepayWaivesDeferredSetupFee(conn, { seriesId: root.id, visit: completingVisit })) return covered;
    if (lanePaysAtCompletion && (completingIds.has(String(root.id)) || await seriesCanStillConsume(conn, root))) return covered;
    unconsumableStamps.push({ parentId: root.id, rawAmount: root.pending_setup_fee, amount: Math.round(stamp * 100) / 100 });
  }
  const rootIds = rootRows.map((r) => r.id);
  // ANY positive claim amount counts, symmetric with the queued stamp above
  // (the claim IS the fee the completion mint billed, so a stamp at another
  // amount reads as billed after collection exactly as it read as deferred
  // before it). A REFUNDED claim-backed invoice still resolves the obligation
  // (no re-bill of a deliberately refunded fee); only a voided / canceled
  // invoice collected nothing.
  for (const claim of rows(await conn('setup_fee_claims').whereIn('scheduled_service_id', rootIds).select('invoice_id', 'amount'))) {
    if (!(Math.round(Number(claim.amount) * 100) > 0)) continue;
    const invoice = await conn('invoices').where({ id: claim.invoice_id }).first('status');
    if (invoice && !UNCOLLECTED_INVOICE_STATUSES.has(String(invoice.status || '').toLowerCase())) return covered;
  }
  if (await officeParkedSetupFeeSeries(conn, rootIds)) return covered;
  return { covers: false, unconsumableStamps };
}

// PARKS a live POSITIVE setup-fee stamp for the office, in the caller's
// transaction (owner ruling 2026-10-01). A setup fee that cannot ride the first
// visit's own completion invoice (a dues-covered lane, a closeout the packet
// hands to the office, a first visit that billed nothing) is never turned into
// a free-standing invoice - that skips the invoice rules (payer lock, NET-terms
// statements, ...). The stamp is cleared and ONE durable owed-fee record is
// written: a setup_fee_office_billing dispatch alert (the office bills the fee
// by hand). No invoice, no setup_fee_claims row. The detector reads that alert
// as covered (deferredSetupFeeCovers), so no later completion parks a second
// manual bill or bills the fee again.
//
// Compare-and-swap on the exact stamp value (a stamp that moved since the read
// is left alone and null is returned); a negative stamp is a completion
// mid-mint that bills the fee itself and is never touched here. Failures
// propagate so the stamp clear and the alert commit or roll back together.
async function parkSetupFeeStampForOffice(trx, { parentId, rawAmount, customerId, estimateId = null, origin = '', alertContext = null, billToScheduledServiceId = null, visit = null, setupLineRe, billedVisitIds } = {}) {
  if (!parentId || !customerId || !(Number(rawAmount) > 0)) return null;
  // An annual prepay covering the PERFORMED visit waives this fee: it waits,
  // it is not the office's.
  if (await prepayWaivesDeferredSetupFee(trx, { seriesId: parentId, visit })) return null;
  const amount = Math.round(Number(rawAmount) * 100) / 100;
  // Lock the series parent FIRST (pre-push audit P1), as the un-void path
  // does: a completion claim or an office invoice racing this park then lands
  // before the billed-by-hand scan below, never between it and the clear.
  await trx('scheduled_services').where({ id: parentId }).forUpdate().first('id');
  // Already billed by hand: a live (not void / canceled / refunded) invoice on
  // the series carries a setup-fee line. That invoice owns the fee: record the
  // claim against it and retire the stamp (exact value), never ask the office
  // to bill it again — the same healing the completion mint applies to an
  // orphaned claim.
  // Only a setup line that actually bills the whole fee counts (pre-push audit
  // P0): a $0 or partial setup line is not the fee billed — the office gets it.
  const feeCents = Math.round(amount * 100);
  // Linked to a series visit directly OR through its service record (the
  // same direct-or-service-record linkage completion honors).
  const seriesVisitIds = setupBillVisitIds(trx, parentId, billedVisitIds);
  const candidates = await trx('invoices')
    .where((qb) => {
      qb.whereIn('scheduled_service_id', seriesVisitIds)
        .orWhereIn('service_record_id', trx('service_records').select('id').whereIn('scheduled_service_id', seriesVisitIds));
    })
    .whereNotIn('status', ['void', 'cancelled', 'canceled', 'refunded'])
    .select('id', 'line_items');
  const setupCharges = rows(candidates)
    .map((inv) => ({ invoiceId: String(inv.id), cents: setupLineCents(inv.line_items, setupLineRe) }))
    .filter((c) => c.cents > 0);
  const billedByHand = setupCharges.find((c) => c.cents >= feeCents) ? { id: setupCharges.find((c) => c.cents >= feeCents).invoiceId } : null;
  // Partly billed (one $40 line, or several lines that only add up to the
  // fee): those invoices stay collectible, so the office is handed only the
  // REMAINDER, with the existing setup charges listed to reconcile.
  const alreadyBilledCents = setupCharges.reduce((sum, c) => sum + c.cents, 0);
  if (billedByHand) {
    const retired = await trx('scheduled_services')
      .where({ id: parentId, pending_setup_fee: rawAmount })
      .update({ pending_setup_fee: null, updated_at: new Date() });
    if (retired === 1) {
      await require('./secure-appointment-plans').recordSetupFeeClaimForInvoice(trx, {
        invoiceId: billedByHand.id, anchorId: parentId, amount, estimateId,
      });
    }
    return null;
  }
  const updated = await trx('scheduled_services')
    .where({ id: parentId, pending_setup_fee: rawAmount })
    .update({ pending_setup_fee: null, updated_at: new Date() });
  if (updated !== 1) return null;
  // Provenance for un-void: a stamp a VOID put back (the voided invoice's
  // claim is kept on this series) carries that invoice id, so reinstating it
  // reconciles this handoff (retireRodentSetupObligationForReinstatedInvoice).
  let sourceInvoiceId = alertContext?.sourceInvoiceId || null;
  if (!sourceInvoiceId) {
    const voidedSource = await trx('setup_fee_claims as c')
      .join('invoices as i', 'i.id', 'c.invoice_id')
      .where('c.scheduled_service_id', parentId)
      .where('i.status', 'void')
      .orderBy('i.updated_at', 'desc')
      .first('c.invoice_id');
    sourceInvoiceId = voidedSource?.invoice_id ? String(voidedSource.invoice_id) : null;
  }
  const owedAmount = Math.max(0, feeCents - alreadyBilledCents) / 100;
  const alert = await require('./dispatch-alerts').createAlert({
    type: SETUP_FEE_OFFICE_BILLING_ALERT, severity: 'warn', jobId: parentId, trx,
    payload: {
      amount: owedAmount, seriesId: parentId, estimateId, customerId, billToScheduledServiceId, origin, ...(alertContext || {}),
      ...(sourceInvoiceId ? { sourceInvoiceId } : {}),
      ...(alreadyBilledCents > 0 ? {
        feeAmount: amount,
        existingSetupCharges: setupCharges.map((c) => ({ invoiceId: c.invoiceId, amount: c.cents / 100 })),
      } : {}),
    },
  });
  return { parentId, amount: owedAmount, alertId: alert?.id || null };
}

// ONE "is this customer's setup fee already settled somewhere else?" predicate.
// The unminted-setup-fee alert, the
// completion hold it drives (both via findUnmintedSetupFeeObligation) and the
// alert reconcile (setup-fee-alert-reconcile.js) all ask it, so they can never
// disagree. The note-based checks above only see invoices that cite
// "accepted estimate #<id>"; a fee collected on an ordinary invoice (cash on a
// visit invoice, a waived $0 line, an annual prepay bundle) carries no such
// stamp and used to read as "never billed". Settled means, for this customer:
//   - a PAID invoice line that is the setup / membership fee
//     (">= expectedFeeCents" summed, same cents-exact rule as the stamped
//     scan), or
//   - a live invoice with an explicit waived setup-fee line ("waived" in the
//     description, or a $0 setup-fee line); a waived line riding a positive
//     amount (the prepay bundle) needs the invoice PAID, or
//   - a covered annual-prepay term on the visit's date, or a PAID annual-prepay
//     invoice from the last 13 months.
// Pass `lock: true` inside
// a transaction to read the invoices FOR UPDATE (the reconcile does).
// Not settled, it also lists the open invoices whose fee lines this rule counts
// once they are paid (`open`: id, invoice number, cents), so the reconcile can say
// "already billed, do NOT bill again" (GATE_SETUP_FEE_OPEN_INVOICE_NOTICE).
const SETUP_FEE_SETTLED_PREPAY_WINDOW_MS = 400 * 24 * 60 * 60 * 1000;

// An invoice the customer is still asked to pay, which turns 'paid' when they do —
// never a draft (it may never be sent) or a 'prepaid' one (which is already settled).
const OPEN_FEE_INVOICE_STATUSES = new Set(['scheduled', 'sent', 'viewed', 'overdue', 'partially_paid']);
// Collected / settled invoice statuses: credit-settled ('prepaid') counts identically to 'paid'.
const SETTLED_FEE_INVOICE_STATUSES = new Set(['paid', 'prepaid']);

function earlierTimestamp(a, b) {
  const ta = a ? new Date(a).getTime() : NaN;
  const tb = b ? new Date(b).getTime() : NaN;
  if (Number.isFinite(ta) && Number.isFinite(tb)) return ta <= tb ? a : b;
  if (Number.isFinite(ta)) return a;
  if (Number.isFinite(tb)) return b;
  return null;
}

function etDayOf(value) {
  if (!value) return null;
  if (typeof value === 'string' && require('../utils/date-only').validDateOnly(value.trim())) return value.trim();
  const dt = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(dt.getTime())) return null;
  return require('../utils/datetime-et').etDateString(dt);
}

function invoiceStreetKeyFromSnapshot(snapshot) {
  if (!snapshot) return null;
  let obj = snapshot;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch { return null; }
  }
  if (!obj || typeof obj !== 'object') return null;
  const { normalizedStampedStreet, normalizedEstimateStreet } = require('./estimate-property-linkage');
  const stamped = normalizedStampedStreet(obj.address_line1, obj.address_line2, obj.city, obj.zip);
  if (stamped) return stamped;
  return obj.address ? normalizedEstimateStreet(obj.address) : null;
}

async function loadEstimateScopeRow(conn, sourceEstimateId) {
  if (!sourceEstimateId) return null;
  try {
    return await conn('estimates')
      .where({ id: sourceEstimateId })
      .first('id', 'created_at', 'accepted_at', 'property_id', 'address');
  } catch { return null; }
}

async function resolveScopeStreetKey(conn, resolvedAddress, resolvedPropertyId) {
  const { normalizedEstimateStreet, normalizedStampedStreet } = require('./estimate-property-linkage');
  if (resolvedAddress) return normalizedEstimateStreet(resolvedAddress);
  if (!resolvedPropertyId) return null;
  try {
    const prop = await conn('customer_properties')
      .where({ id: resolvedPropertyId })
      .first('address_line1', 'address_line2', 'city', 'zip');
    return prop ? normalizedStampedStreet(prop.address_line1, prop.address_line2, prop.city, prop.zip) : null;
  } catch { return null; }
}

function isDateOnlyBound(value) {
  return typeof value === 'string' && require('../utils/date-only').validDateOnly(value.trim());
}

async function resolveSettlementScope(conn, { sourceEstimateId, sinceDate, propertyId, serviceAddress }) {
  const needsEst = Boolean(sourceEstimateId) && (!sinceDate || (!propertyId && !serviceAddress));
  const est = needsEst ? await loadEstimateScopeRow(conn, sourceEstimateId) : null;
  const resolvedPropertyId = propertyId || est?.property_id || null;
  const resolvedAddress = serviceAddress || est?.address || null;
  const streetKey = await resolveScopeStreetKey(conn, resolvedAddress, resolvedPropertyId);
  const rawBound = sinceDate || earlierTimestamp(est?.created_at, est?.accepted_at);
  let sinceDay = null;
  let sinceInstantMs = null;
  if (rawBound) {
    if (isDateOnlyBound(rawBound)) {
      sinceDay = rawBound.trim();
    } else {
      const ms = new Date(rawBound).getTime();
      if (Number.isFinite(ms)) sinceInstantMs = ms;
      else sinceDay = etDayOf(rawBound);
    }
  }
  return {
    sinceDay,
    sinceInstantMs,
    propertyId: resolvedPropertyId ? String(resolvedPropertyId) : null,
    streetKey: streetKey || null,
  };
}

function invoicePassesDateLowerBound(row, scopeOrSinceDay) {
  if (!scopeOrSinceDay || !row?.created_at) return true;
  if (typeof scopeOrSinceDay === 'string') {
    const invDay = etDayOf(row.created_at);
    return !invDay || invDay >= scopeOrSinceDay;
  }
  if (scopeOrSinceDay.sinceInstantMs != null) {
    const invMs = new Date(row.created_at).getTime();
    return !Number.isFinite(invMs) || invMs >= scopeOrSinceDay.sinceInstantMs;
  }
  if (scopeOrSinceDay.sinceDay) {
    const invDay = etDayOf(row.created_at);
    return !invDay || invDay >= scopeOrSinceDay.sinceDay;
  }
  return true;
}

async function lookupPropertyStreet(conn, propertyId, cache) {
  if (!propertyId) return null;
  const key = String(propertyId);
  if (!cache.props.has(key)) {
    try {
      const { normalizedStampedStreet } = require('./estimate-property-linkage');
      const prop = await conn('customer_properties').where({ id: propertyId }).first('address_line1', 'address_line2', 'city', 'zip');
      cache.props.set(key, prop ? normalizedStampedStreet(prop.address_line1, prop.address_line2, prop.city, prop.zip) : null);
    } catch { cache.props.set(key, null); }
  }
  return cache.props.get(key) || null;
}

async function loadVisitScopeRow(conn, visitId) {
  try {
    return await conn('scheduled_services')
      .where({ id: visitId })
      .first(
        'id', 'property_id', 'recurring_parent_id', 'source_estimate_id',
        'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip',
      );
  } catch { return null; }
}

function hasScopeLocality(key) {
  if (!key) return false;
  const { scopeKeysShareLocality } = require('./estimate-property-linkage');
  return Boolean(scopeKeysShareLocality(key, key));
}

function mergeStreetKey(current, candidate) {
  if (!candidate) return current;
  if (!current) return candidate;
  if (!hasScopeLocality(current) && hasScopeLocality(candidate)) return candidate;
  return current;
}

async function fillScopeFromServiceRow(conn, ss, acc, cache) {
  if (!ss) return;
  const { normalizedStampedStreet } = require('./estimate-property-linkage');
  if (!acc.propertyId && ss.property_id) acc.propertyId = String(ss.property_id);
  const stamped = normalizedStampedStreet(
    ss.service_address_line1, ss.service_address_line2, ss.service_address_city, ss.service_address_zip,
  );
  acc.streetKey = mergeStreetKey(acc.streetKey, stamped);
  if (!hasScopeLocality(acc.streetKey) && ss.property_id) {
    acc.streetKey = mergeStreetKey(acc.streetKey, await lookupPropertyStreet(conn, ss.property_id, cache));
  }
}

async function resolveVisitScope(conn, visitId, cache) {
  const key = String(visitId);
  if (cache.visits.has(key)) return cache.visits.get(key);
  const ss = await loadVisitScopeRow(conn, visitId);
  const acc = { propertyId: null, streetKey: null };
  await fillScopeFromServiceRow(conn, ss, acc, cache);
  let parent = null;
  if (ss && ss.recurring_parent_id && (!acc.propertyId || !hasScopeLocality(acc.streetKey))) {
    parent = await loadVisitScopeRow(conn, ss.recurring_parent_id);
    await fillScopeFromServiceRow(conn, parent, acc, cache);
  }
  const estId = (ss && ss.source_estimate_id) || (parent && parent.source_estimate_id);
  if (estId && (!acc.propertyId || !hasScopeLocality(acc.streetKey))) {
    const est = await loadEstimateScopeRow(conn, estId);
    if (est) {
      if (!acc.propertyId && est.property_id) acc.propertyId = String(est.property_id);
      if (!hasScopeLocality(acc.streetKey) && est.address) {
        acc.streetKey = mergeStreetKey(
          acc.streetKey,
          require('./estimate-property-linkage').normalizedEstimateStreet(est.address),
        );
      }
      if (!hasScopeLocality(acc.streetKey) && est.property_id) {
        acc.streetKey = mergeStreetKey(acc.streetKey, await lookupPropertyStreet(conn, est.property_id, cache));
      }
    }
  }
  cache.visits.set(key, acc);
  return acc;
}

async function resolveInvoiceVisitId(conn, row, cache) {
  if (row.scheduled_service_id) return row.scheduled_service_id;
  if (!row.service_record_id) return null;
  const key = String(row.service_record_id);
  if (!cache.records.has(key)) {
    try {
      const sr = await conn('service_records').where({ id: row.service_record_id }).first('scheduled_service_id');
      cache.records.set(key, sr?.scheduled_service_id || null);
    } catch { cache.records.set(key, null); }
  }
  return cache.records.get(key);
}

function scopeEvidenceMatches(candidate, scope) {
  if (!candidate) return null;
  if (scope.propertyId && candidate.propertyId) return String(candidate.propertyId) === scope.propertyId;
  if (scope.streetKey && candidate.streetKey) {
    const { sameScopeKey, scopeKeysShareLocality } = require('./estimate-property-linkage');
    return sameScopeKey(candidate.streetKey, scope.streetKey)
      && scopeKeysShareLocality(candidate.streetKey, scope.streetKey);
  }
  return null;
}

async function invoiceMatchesPropertyScope(conn, row, scope, cache) {
  if (!scope.propertyId && !scope.streetKey) return true;
  const visitId = await resolveInvoiceVisitId(conn, row, cache);
  if (visitId) {
    const visitVerdict = scopeEvidenceMatches(await resolveVisitScope(conn, visitId, cache), scope);
    if (visitVerdict !== null) return visitVerdict;
  }
  const { AUTO_MINT_RE, namedIn } = require('./payment-refund-facts');
  const { acceptedEstimateIdFromNotes } = require('./setup-fee-alert-reconcile');
  const mintedEstimateId = namedIn(row.notes, AUTO_MINT_RE)[0] || acceptedEstimateIdFromNotes(row.notes) || null;
  if (mintedEstimateId) {
    const est = await loadEstimateScopeRow(conn, mintedEstimateId);
    if (est) {
      const estScope = {
        propertyId: est.property_id ? String(est.property_id) : null,
        streetKey: est.address ? require('./estimate-property-linkage').normalizedEstimateStreet(est.address) : null,
      };
      const estVerdict = scopeEvidenceMatches(estScope, scope);
      if (estVerdict !== null) return estVerdict;
    }
  }
  // Never infer the serviced property from customer_address_snapshot: treat unlinked/ambiguous invoices as unresolved.
  return false;
}

function paymentMatchesInvoice(payment, row) {
  if (row.stripe_payment_intent_id && payment.stripe_payment_intent_id
    && String(payment.stripe_payment_intent_id) === String(row.stripe_payment_intent_id)) return true;
  if (row.stripe_charge_id && payment.stripe_charge_id
    && String(payment.stripe_charge_id) === String(row.stripe_charge_id)) return true;
  let meta = payment.metadata;
  if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = null; } }
  const { PAYMENT_INVOICE_METADATA_KEYS, COMBINED_ANCHOR_INVOICE_KEY } = require('./payment-refund-facts');
  const targetId = String(row.id);
  if ([...PAYMENT_INVOICE_METADATA_KEYS, COMBINED_ANCHOR_INVOICE_KEY].some((k) => meta?.[k] && String(meta[k]) === targetId)) {
    return true;
  }
  if (Array.isArray(meta?.invoice_ids) && meta.invoice_ids.map(String).includes(targetId)) return true;
  return false;
}

async function loadPartiallyRefundedInvoiceIds(conn, customerId, candidateRows) {
  const result = new Set();
  const paidRows = candidateRows.filter((r) => {
    const st = String(r.status || '').toLowerCase();
    if (st === 'partially_refunded') result.add(String(r.id));
    return st === 'paid';
  });
  if (!paidRows.length) return result;
  let refundPayments = [];
  try {
    const { paymentRefundShownSql } = require('./payment-refund-facts');
    refundPayments = await conn('payments')
      .where({ customer_id: customerId })
      .whereRaw(`(${paymentRefundShownSql('payments')} OR payments.refund_status IN ('partial', 'full'))`)
      .select('id', 'stripe_payment_intent_id', 'stripe_charge_id', 'refund_amount', 'refund_status', 'metadata');
  } catch { return result; }
  if (!Array.isArray(refundPayments) || !refundPayments.length) return result;
  for (const row of paidRows) {
    if (refundPayments.some((p) => paymentMatchesInvoice(p, row))) {
      result.add(String(row.id));
    }
  }
  return result;
}

async function resolveTermPropertyScope(conn, term) {
  const { normalizedEstimateStreet } = require('./estimate-property-linkage');
  const cache = { props: new Map(), visits: new Map(), records: new Map() };
  const acc = { propertyId: null, streetKey: null };
  if (term.source_estimate_id) {
    const termEst = await loadEstimateScopeRow(conn, term.source_estimate_id);
    if (termEst?.property_id) acc.propertyId = String(termEst.property_id);
    if (termEst?.address) acc.streetKey = normalizedEstimateStreet(termEst.address);
    if (acc.propertyId || acc.streetKey) return acc;
  }
  const linkedRows = await conn('scheduled_services')
    .where({ annual_prepay_term_id: term.id })
    .select(
      'id', 'property_id', 'recurring_parent_id', 'source_estimate_id',
      'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip',
    )
    .catch(() => []);
  for (const row of linkedRows || []) {
    await fillScopeFromServiceRow(conn, row, acc, cache);
    if (acc.propertyId && acc.streetKey) break;
  }
  if (!acc.propertyId && !acc.streetKey && term.prepay_invoice_id) {
    const inv = await loadEstimateScopeRowFromInvoice(conn, term.prepay_invoice_id, cache);
    if (inv) return inv;
  }
  return acc.propertyId || acc.streetKey ? acc : null;
}

async function loadEstimateScopeRowFromInvoice(conn, invoiceId, cache) {
  try {
    const inv = await conn('invoices').where({ id: invoiceId }).first('id', 'scheduled_service_id', 'service_record_id', 'notes');
    if (!inv) return null;
    const visitId = await resolveInvoiceVisitId(conn, inv, cache);
    if (visitId) return resolveVisitScope(conn, visitId, cache);
    return null;
  } catch { return null; }
}

async function termMatchesPropertyScope(conn, term, scope, sourceEstimateId) {
  if (!term) return false;
  if (!scope.propertyId && !scope.streetKey) return true;
  if (term.source_estimate_id && sourceEstimateId
    && String(term.source_estimate_id).toLowerCase() === String(sourceEstimateId).toLowerCase()) {
    return true;
  }
  const termScope = await resolveTermPropertyScope(conn, term);
  const verdict = scopeEvidenceMatches(termScope, scope);
  return verdict === true;
}

async function findMatchingCoveredPrepayTerm(conn, { customerId, visitDate, scope, sourceEstimateId }) {
  const AnnualPrepayRenewals = require('./annual-prepay-renewals');
  const baseQ = AnnualPrepayRenewals.coveredTermsAsOf(conn, visitDate || require('../utils/datetime-et').etDateString(new Date()))
    .where('t.customer_id', customerId)
    .whereNull('t.annual_plan_version'); // a termite annual plan never waives the WaveGuard fee
  if (!scope.propertyId && !scope.streetKey) {
    return baseQ.first('t.id', 't.source_estimate_id');
  }
  const terms = await baseQ.select('t.id', 't.source_estimate_id', 't.prepay_invoice_id');
  for (const term of terms || []) {
    if (await termMatchesPropertyScope(conn, term, scope, sourceEstimateId)) return term;
  }
  return null;
}

// Other services' own one-time fees (the rodent "Bait Station Setup — one-time
// setup fee", a termite install) are not the WaveGuard fee and never settle it.
const NON_WAVEGUARD_FEE_RE = /\b(?:bait|rodent|station|termite|install)/i;

function waveguardFeeLine(li) {
  return !NON_WAVEGUARD_FEE_RE.test(String(li?.description || '')) && !NON_WAVEGUARD_FEE_RE.test(String(li?.category || ''));
}

function settledFeeLineName(li) {
  const desc = String(li?.description || '').trim();
  const cat = String(li?.category || '').trim();
  if (!waveguardFeeLine(li)) return false;
  return /(?:setup|membership) fee/i.test(desc)
    || /^waveguard membership$/i.test(desc)
    || /^waveguard membership$/i.test(cat);
}

function settledLineCents(li) {
  const qty = li?.quantity != null ? Number(li.quantity) : 1;
  const amt = li?.amount != null ? Number(li.amount) : Number(li?.unit_price) * qty;
  return Number.isFinite(amt) ? Math.round(amt * 100) : null;
}

// Whether an invoice carries a WaveGuard setup or membership fee line of any amount, a $0 waiver included
// (settledFeeLineName: description or category; never a bait-station setup), whatever its status. The bell's Bill and
// send reads drafts with it.
function carriesWaveguardFeeLine(row) {
  return invoiceLineItems(row).some((li) => settledFeeLineName(li));
}

async function settledVisitDate(conn, visitId) {
  if (!visitId) return null;
  const row = await conn('scheduled_services').where({ id: visitId }).first('scheduled_date');
  return row?.scheduled_date ? require('./estimate-first-application-invoice').dateOnly(row.scheduled_date) : null;
}

function invoiceLineItems(row) {
  if (Array.isArray(row.line_items)) return row.line_items;
  try {
    const items = JSON.parse(row.line_items);
    return Array.isArray(items) ? items : [];
  } catch { return []; }
}

function isWaivedFeeLine(desc, cents) {
  return /(?:setup|membership) fee/i.test(desc) && (/waiv/i.test(desc) || cents === 0);
}

function isRecentAnnualPrepayLine(li, createdAt) {
  if (!createdAt || !/annual prepay/i.test(String(li?.category || ''))) return false;
  return Date.now() - new Date(createdAt).getTime() <= SETUP_FEE_SETTLED_PREPAY_WINDOW_MS;
}

const REFUNDED_FEE_INVOICE_STATUSES = new Set(['refunded', 'partially_refunded']);

// What one invoice line proves about the WaveGuard fee: { kind: 'waived' },
// { kind: 'annual_prepay' }, { kind: 'paid', cents, partiallyRefunded? } or null.
// Both 'paid' and credit-settled 'prepaid' count as settled. Every waived line
// ($0 or positive) and annual-prepay line requires a settled, non-refunded
// invoice; a positive setup-fee line collected and later refunded (full or
// partial) stays recognized so we never instruct a duplicate re-bill.
function feeLineEvidence(li, status, createdAt, { hasRefund = false, allowPendingPrepayZeroWaiver = false } = {}) {
  const cents = settledLineCents(li);
  if (cents === null || !waveguardFeeLine(li)) return null;
  const isSettled = SETTLED_FEE_INVOICE_STATUSES.has(status);
  const isRefunded = REFUNDED_FEE_INVOICE_STATUSES.has(status) || hasRefund;
  if (isWaivedFeeLine(String(li?.description || ''), cents)) {
    const canCountUnsettledZero = allowPendingPrepayZeroWaiver && cents === 0;
    return !isRefunded && (isSettled || canCountUnsettledZero) ? { kind: 'waived' } : null;
  }
  if (cents <= 0) return null;
  if (isSettled && !isRefunded && isRecentAnnualPrepayLine(li, createdAt)) return { kind: 'annual_prepay' };
  const collected = isSettled || REFUNDED_FEE_INVOICE_STATUSES.has(status);
  if (!collected || !settledFeeLineName(li)) return null;
  return { kind: 'paid', cents, partiallyRefunded: status !== 'refunded' && isRefunded };
}

function evaluateCandidateFeeRow(row, hasRefund, { allowPendingPrepayZeroWaiver = false } = {}) {
  const status = String(row.status || '').toLowerCase();
  if (row.setup_fee_waived === true && SETTLED_FEE_INVOICE_STATUSES.has(status) && !hasRefund) {
    return { settledNow: { settled: true, reason: 'waived', invoiceId: row.id } };
  }
  let cents = 0;
  let partiallyRefunded = false;
  for (const li of invoiceLineItems(row)) {
    const evidence = feeLineEvidence(li, status, row.created_at, { hasRefund, allowPendingPrepayZeroWaiver });
    if (evidence && evidence.kind !== 'paid') return { settledNow: { settled: true, reason: evidence.kind, invoiceId: row.id } };
    if (evidence) {
      cents += evidence.cents;
      if (evidence.partiallyRefunded) partiallyRefunded = true;
    }
  }
  return { cents, partiallyRefunded };
}

async function loadPendingPrepayWaivedInvoiceIds(conn, customerId, rows, partiallyRefundedIds) {
  const candidateIds = rows
    .filter((row) => {
      const st = String(row.status || '').toLowerCase();
      if (SETTLED_FEE_INVOICE_STATUSES.has(st) || REFUNDED_FEE_INVOICE_STATUSES.has(st)) return false;
      if (partiallyRefundedIds.has(String(row.id))) return false;
      return invoiceLineItems(row).some((li) => {
        const cents = settledLineCents(li);
        return cents === 0 && waveguardFeeLine(li) && isWaivedFeeLine(String(li?.description || ''), cents);
      });
    })
    .map((row) => row.id);
  if (!candidateIds.length) return new Set();
  try {
    const terms = await conn('annual_prepay_terms as t')
      .where({ 't.customer_id': customerId, 't.status': 'payment_pending' })
      .whereNull('t.annual_plan_version')
      .whereIn('t.prepay_invoice_id', candidateIds)
      .select('t.prepay_invoice_id');
    return new Set((terms || []).map((t) => String(t.prepay_invoice_id)));
  } catch { return new Set(); }
}

async function filterLiveInvoicesInScope(conn, rows, scope) {
  const dead = new Set([...require('./invoice').CANCELLED_SERVICE_RESOLVED_STATUSES, 'void', 'draft']);
  dead.delete('refunded');
  const scopeCache = { visits: new Map(), props: new Map(), records: new Map() };
  const kept = [];
  for (const row of rows) {
    if (dead.has(String(row.status || '').toLowerCase())) continue;
    if (!invoicePassesDateLowerBound(row, scope)) continue;
    if (!(await invoiceMatchesPropertyScope(conn, row, scope, scopeCache))) continue;
    kept.push(row);
  }
  return kept;
}

function collectOpenFeeInvoices(liveInScope) {
  return liveInScope
    .filter((row) => OPEN_FEE_INVOICE_STATUSES.has(String(row.status || '').toLowerCase()))
    .map((row) => ({
      id: String(row.id),
      invoiceNumber: row.invoice_number,
      cents: invoiceLineItems(row).reduce((sum, li) => sum + (feeLineEvidence(li, 'paid', row.created_at)?.cents || 0), 0),
    }))
    .filter((invoice) => invoice.cents > 0);
}

async function setupFeeSettledElsewhere(conn, {
  customerId, expectedFeeCents = 0, visitDate, lock,
  sourceEstimateId = null, sinceDate = null, propertyId = null, serviceAddress = null,
} = {}) {
  if (!customerId) return { settled: false };
  const scope = await resolveSettlementScope(conn, { sourceEstimateId, sinceDate, propertyId, serviceAddress });
  let query = conn('invoices')
    .where({ customer_id: customerId })
    .whereRaw(`(setup_fee_waived = true OR line_items::text ILIKE '%fee%' OR line_items::text ILIKE '%membership%' OR line_items::text ILIKE '%prepay%' OR line_items::text ILIKE '%prepaid%')`);
  if (lock) query = query.forUpdate();
  const rows = await query.select(
    'id', 'invoice_number', 'status', 'line_items', 'notes', 'created_at',
    'setup_fee_waived', 'scheduled_service_id', 'service_record_id', 'customer_address_snapshot',
    'stripe_payment_intent_id', 'stripe_charge_id',
  );
  const liveInScope = await filterLiveInvoicesInScope(conn, rows, scope);
  const partiallyRefundedIds = await loadPartiallyRefundedInvoiceIds(conn, customerId, liveInScope);
  const pendingPrepayWaivedIds = await loadPendingPrepayWaivedInvoiceIds(conn, customerId, liveInScope, partiallyRefundedIds);
  const paidByInvoice = new Map();
  let anyPartiallyRefunded = false;
  for (const row of liveInScope) {
    const rowId = String(row.id);
    const evaluated = evaluateCandidateFeeRow(row, partiallyRefundedIds.has(rowId), {
      allowPendingPrepayZeroWaiver: pendingPrepayWaivedIds.has(rowId),
    });
    if (evaluated.settledNow) return evaluated.settledNow;
    if (evaluated.cents > 0) {
      paidByInvoice.set(String(row.id), (paidByInvoice.get(String(row.id)) || 0) + evaluated.cents);
      if (evaluated.partiallyRefunded) anyPartiallyRefunded = true;
    }
  }
  const paidFeeCents = [...paidByInvoice.values()].reduce((a, b) => a + b, 0);
  if (paidFeeCents > 0 && paidFeeCents >= expectedFeeCents) {
    return {
      settled: true,
      reason: 'paid_fee',
      invoiceId: [...paidByInvoice.keys()][0],
      ...(anyPartiallyRefunded ? { partiallyRefunded: true } : {}),
    };
  }
  const term = await findMatchingCoveredPrepayTerm(conn, { customerId, visitDate, scope, sourceEstimateId });
  if (term) return { settled: true, reason: 'annual_prepay_term', termId: term.id };
  return {
    settled: false,
    ...(paidByInvoice.size ? { partial: [...paidByInvoice].map(([id, cents]) => ({ id, cents })) } : {}),
    open: collectOpenFeeInvoices(liveInScope),
  };
}

// Cents of the elsewhere-partial payments the caller has NOT already counted: per
// invoice id, only what exceeds the fee cents the caller's own scan took from that
// same row (sumPositiveSetupFeeCents) — no money is ever counted twice.
function partialElsewhereCents(partial, countedRows = []) {
  if (!Array.isArray(partial) || !partial.length) return 0;
  const { sumPositiveSetupFeeCents } = require('./estimate-first-application-invoice');
  const counted = new Map(countedRows.map((r) => [String(r.id), sumPositiveSetupFeeCents(r)]));
  return partial.reduce((sum, p) => sum + Math.max(0, p.cents - (counted.get(String(p.id)) || 0)), 0);
}

/**
 * @param {object} params
 * @param {string} params.sourceEstimateId  the visit's source_estimate_id
 * @param {string|null} params.customerId   when given, must match the
 *   estimate's customer (a re-linked visit must not park another
 *   customer's obligation)
 * @param {string|null} params.excludeScheduledServiceId  the visit being
 *   completed — excluded from the prior-completed-visit check
 * @param {{is_recurring?: boolean, recurring_parent_id?: string|null}|null}
 *   params.visitPlanRow  the completing visit's recurrence identity; when
 *   given, a NON-plan row (a one-time add-on from the same estimate:
 *   is_recurring falsy, including a linked booster) reports not-owed so
 *   its own mint is never suppressed
 * @param {object} conn  knex connection/transaction
 * @returns {Promise<{owed: boolean, setupFee?: number, estimateId?: string,
 *   estimateSlug?: string|null, firstVisitAlreadyCompleted?: boolean,
 *   deadInvoice?: {id: string, invoiceNumber: string|null, status: string}|null}>}
 *   Throws on query failure — the completion caller fails CLOSED on it,
 *   the display caller catches and degrades to "no warning".
 */
async function findUnmintedSetupFeeObligation({
  sourceEstimateId,
  customerId = null,
  excludeScheduledServiceId = null,
  visitPlanRow = null,
} = {}, conn = db) {
  if (!sourceEstimateId) return { owed: false };
  const estimate = await conn('estimates').where({ id: sourceEstimateId }).first();
  if (!estimate) return { owed: false };
  if (String(estimate.status || '').toLowerCase() !== 'accepted') return { owed: false };
  if (customerId && String(estimate.customer_id) !== String(customerId)) return { owed: false };
  if (estimate.bill_by_invoice) return { owed: false };
  const acceptedAt = estimate.accepted_at ? new Date(estimate.accepted_at) : null;
  if (!acceptedAt || Number.isNaN(acceptedAt.getTime())) return { owed: false };

  const EstimateConverter = require('./estimate-converter');
  const estimateData = parseEstimateData(estimate.estimate_data);
  // Display evidence first, date proxy second: a snapshot that shows the
  // fee puts the accept in scope regardless of date. Otherwise only
  // accepts after the rule day fully ended qualify, and even then a
  // FEE-LESS snapshot accepted via manual Mark Won stays OUT of scope
  // (Codex P0, pre-push round 15): a public accept necessarily rendered
  // the repaired page with the fee, but a Mark Won accept involves no
  // page view — the fee-less snapshot is the last pricing the customer
  // saw, and billing an unagreed $99 is never fail-safe.
  const { evidence: feeEvidence, amount: snapshotFeeAmount } = snapshotShowsSetupFee(estimateData);
  // A shown fee row whose accepted amount is zero (fully discounted) or
  // unreadable proves no POSITIVE agreed fee — nothing to park (Codex
  // P0): the current constant substitutes only when NO fee row exists
  // (date-rule path below).
  if (feeEvidence === 'shown' && !(snapshotFeeAmount > 0)) return { owed: false };
  if (feeEvidence !== 'shown') {
    if (acceptedAt < new Date(SETUP_FEE_RULE_SAFE_CUTOFF)) return { owed: false };
    if (feeEvidence === 'feeless'
      && String(estimate.price_locked_by || '') !== 'customer_accept') {
      // Consent needs POSITIVE proof (Codex P0, pre-push round 16): the
      // activity-log row a manual accept writes is best-effort (its
      // insert failure is swallowed), so its absence proves nothing. The
      // DURABLE atomic marker is estimates.price_locked_by — only
      // 'customer_accept' proves the customer rendered the repaired page
      // with the fee; 'manual_accept', 'backfill', or null leave the
      // fee-less snapshot as the last pricing the customer saw.
      return { owed: false };
    }
  }
  const recurringServices = EstimateConverter.recurringServicesFromEstimateData(estimateData);
  if (!EstimateConverter.shouldIncludeWaveGuardSetupFeeForRecurring({ recurringServices, estimateData })) {
    return { owed: false };
  }

  // A completing visit that is not a plan-application row (a one-time
  // add-on sourced from the same estimate) never owns the obligation —
  // holding ITS mint would silently drop the add-on charge.
  if (visitPlanRow != null && !isPlanApplicationRow(visitPlanRow)) {
    return { owed: false };
  }

  // A COVERED annual-prepay term means the accept took (or switched to)
  // the prepay path and its money actually stands — the fee is waived by
  // that policy and the prepay invoice is its own billing record.
  // Coverage comes from the ONE canonical predicate
  // (annual-prepay-renewals.coveredTermsAsOf — Codex P0, pre-push rounds
  // 13 and 18): a cancelled/refunded term, a payment_pending term whose
  // invoice never settled, or a decided term whose backing payment was
  // clawed back all read NOT covered, and none of them may erase the
  // setup-fee obligation.
  const AnnualPrepayRenewals = require('./annual-prepay-renewals');
  const coveredPrepayTerm = await AnnualPrepayRenewals.coveredTermsAsOf(conn, null)
    .where('t.source_estimate_id', estimate.id)
    .first('t.id');
  if (coveredPrepayTerm) return { owed: false };

  // Every accept-time mint (converter setup/prepay draft, public inline
  // pay-per-application mint, invoice-mode mint) stamps
  // "accepted estimate #<id>" into the invoice notes — invoices carry no
  // estimate_id column, so the stamp is the deterministic linkage (same
  // convention as estimate-payment-context / buildAlreadyAcceptedSuccessPayload).
  // A stamped invoice satisfies the obligation only when it actually
  // BILLED the fee (invoiceHasPositiveSetupFeeLine, strict — no notes
  // fallback, round-17 P0; round-5 P0: stamped
  // "first application only" invoices are legitimate converter output):
  //   - LIVE + fee line → minted, done;
  //   - refunded + fee line, ANY attachment → the fee was collected then
  //     deliberately refunded; never instruct a re-bill (see below);
  //   - canceled/cancelled + attached + fee line → #3474's
  //     canceledSetupFee parking lane surfaces it.
  // Everything else — application-only rows in any status, void rows
  // (attachment proves nothing, findFirstApplicationInvoiceForEstimate
  // Service excludes 'void' outright), canceled fee rows unattached —
  // leaves the fee genuinely unbilled, so the obligation survives it
  // (Codex P0, round 1) and the alert names a dead fee-carrying invoice
  // so the office can distinguish "voided without replacement" from
  // "never minted".
  const DEAD_STATUSES = new Set([...require('./invoice').CANCELLED_SERVICE_RESOLVED_STATUSES, 'void']);
  const {
    invoiceHasPositiveSetupFeeLine, invoiceBillsBaseApplication, sumPositiveSetupFeeCents,
  } = require('./estimate-first-application-invoice');
  // CENTS-EXACT clearing (Codex P0): a $9.90 partial line must not clear
  // a frozen $99 obligation — live/canceled resolution requires SUMMED
  // fee cents >= the accepted amount. (Refunded keeps the any-positive
  // doctrine: refunded money is never re-instructed, rounds 5/13/19.)
  // Amount authority ladder (Codex PR r10 P1): display-frozen snapshot
  // amount → accept-frozen stamp (public accepts of fee-less snapshots
  // persist the rendered fee as acceptedSetupFeeAmount) → the current
  // constant only when neither frozen figure exists.
  const acceptedFrozenFee = Number(estimateData?.acceptedSetupFeeAmount);
  const authoritativeFee = snapshotFeeAmount != null
    ? snapshotFeeAmount
    : (Number.isFinite(acceptedFrozenFee) && acceptedFrozenFee > 0
      ? Math.round(acceptedFrozenFee * 100) / 100
      : EstimateConverter.WAVEGUARD_SETUP_FEE);
  const expectedFeeCents = Math.round(Number(authoritativeFee) * 100);
  const stampedRows = await conn('invoices')
    .where({ customer_id: estimate.customer_id })
    .where('notes', 'ilike', `%accepted estimate #${estimate.id}%`)
    .select('id', 'invoice_number', 'status', 'scheduled_service_id', 'service_record_id', 'line_items', 'notes');
  // Every clearing path requires the invoice to have ACTUALLY BILLED the
  // fee (Codex P0, pre-push round 5): the converter legitimately mints
  // stamped "first application only" invoices (waived-then-changed data,
  // office edits, fee-less prior mints), and clearing on the stamp alone
  // would let completion proceed unparked while the $99 was never billed.
  // An application-only live stamped invoice leaves the obligation OWED —
  // the completion hold then suppresses the duplicate application mint
  // and the alert's revalidation directs staff to bill only the fee.
  const liveStampedFeeCents = stampedRows
    .filter((r) => !DEAD_STATUSES.has(String(r.status || '').toLowerCase()))
    .reduce((sum, r) => sum + sumPositiveSetupFeeCents(r), 0);
  // REFUNDED fee cents CREDIT the obligation regardless of attachment
  // (Codex PR r2 P1 → final-round P0): the refunded amount was collected
  // and deliberately refunded — the no-rebill doctrine holds for THAT
  // amount (no refund-event clock; refund.failed restores it to paid) —
  // but a $9.90 partial refund never clears a $99 obligation: only full
  // cents coverage resolves, and the REMAINDER stays owed.
  const refundedFeeCents = stampedRows
    .filter((r) => String(r.status || '').toLowerCase() === 'refunded')
    .reduce((sum, r) => sum + sumPositiveSetupFeeCents(r), 0);
  const coveredFeeCents = liveStampedFeeCents + refundedFeeCents;
  if (coveredFeeCents >= expectedFeeCents) return { owed: false };
  // The fee was paid, waived or prepaid on an
  // invoice that never cited this estimate (the stamped scan above cannot see it).
  const settledElsewhere = await setupFeeSettledElsewhere(conn, {
    customerId: estimate.customer_id,
    expectedFeeCents,
    visitDate: await settledVisitDate(conn, excludeScheduledServiceId),
    sourceEstimateId: estimate.id,
    sinceDate: earlierTimestamp(estimate.created_at, estimate.accepted_at),
    propertyId: estimate.property_id,
    serviceAddress: estimate.address,
  });
  if (settledElsewhere.settled) return { owed: false, settledElsewhere };
  // Partial fee money paid elsewhere (not already counted by the stamped scan)
  // reduces the remainder; together with stamped coverage it can settle the fee.
  const elsewhereCents = partialElsewhereCents(settledElsewhere.partial, stampedRows);
  if (coveredFeeCents + elsewhereCents >= expectedFeeCents) {
    return { owed: false, settledElsewhere: { settled: true, reason: 'paid_fee_combined' } };
  }
  const remainingFeeCents = expectedFeeCents - coveredFeeCents - elsewhereCents;
  // A CANCELED fee-carrying invoice satisfies only when #3474's
  // canceledSetupFee lane can PROVABLY discover it (Codex P0, pre-push
  // round 14): findFirstApplicationInvoiceForEstimateService joins
  // invoices by scheduled_service_id to a same-estimate visit ON THE
  // COMPLETING VISIT'S scheduled date. A canceled invoice attached to a
  // visit that was itself canceled and replaced on another date is
  // invisible to that lane — the obligation must survive it or the
  // replacement visit mints bare. Without a completing-visit context
  // (display callers) the attachment is unprovable → owed.
  const canceledAttachedFee = stampedRows.find((r) => {
    const status = String(r.status || '').toLowerCase();
    return (status === 'canceled' || status === 'cancelled')
      && r.scheduled_service_id && sumPositiveSetupFeeCents(r) >= expectedFeeCents;
  });
  if (canceledAttachedFee && excludeScheduledServiceId) {
    const attachedRow = await conn('scheduled_services')
      .where({ id: canceledAttachedFee.scheduled_service_id })
      .first('scheduled_date', 'source_estimate_id');
    const completingRow = await conn('scheduled_services')
      .where({ id: excludeScheduledServiceId })
      .first('scheduled_date');
    const { dateOnly } = require('./estimate-first-application-invoice');
    const discoverable = !!(attachedRow && completingRow
      && String(attachedRow.source_estimate_id) === String(estimate.id)
      && dateOnly(attachedRow.scheduled_date)
      && dateOnly(attachedRow.scheduled_date) === dateOnly(completingRow.scheduled_date));
    if (discoverable) return { owed: false };
  }
  // Name only a dead FEE-CARRYING invoice — a dead application-only row
  // never billed the fee, so "never invoiced" is the accurate story.
  const deadInvoice = stampedRows.find((r) => DEAD_STATUSES.has(String(r.status || '').toLowerCase())
    && invoiceHasPositiveSetupFeeLine(r)) || null;

  // Fee DEFERRED to the first performed visit (pay after first visit,
  // GATE_PAF_SETUP_FEE): the accept stamped the fee on the series parent
  // (scheduled_services.pending_setup_fee) instead of minting an invoice
  // whose notes say "accepted estimate #<id>", so the note-based checks above
  // would call it "never minted" and park the first visit for manual billing
  // while completion is about to bill it on the visit's own invoice. ANY live
  // claim (positive = queued, negative = a completion mid-mint) that a
  // completion can still consume, or the immutable setup_fee_claims record of a live
  // series invoice that already carries it, is "deferred / billed", not
  // "missing". Deliberately NOT behind the sub-gate: it only ever matches a
  // stamp this estimate's own series carries, and a stamp written while the
  // gate was on must stay recognised after a flip back off.
  const deferral = await deferredSetupFeeCovers(conn, estimate, {
    completingVisitId: excludeScheduledServiceId,
    completingParentId: visitPlanRow?.recurring_parent_id || null,
  });
  if (deferral.covers) {
    return { owed: false, deferredToFirstVisit: true };
  }
  // Converter provenance: the accept actually ran the conversion (tier
  // flip, activity row) and still minted nothing. Accepts that never
  // converted (legacy paths, pre-converter rows) are out of scope.
  const converted = await conn('activity_log')
    .where({ customer_id: estimate.customer_id, action: 'estimate_converted' })
    .where('description', 'like', `Estimate #${estimate.id} converted:%`)
    .first('id');
  if (!converted) return { owed: false };

  // The obligation resolves to sweep territory only on DURABLE BILLING
  // EVIDENCE: an earlier PLAN visit of this estimate that completed AND
  // carries a live invoice (billed bare, pre-fix — parking a LATER
  // routine visit would misdirect the office). Completion status alone
  // proves nothing (Codex P0, pre-push round 3): an inspection_only /
  // customer_declined outcome or a coverage-suppressed billing still
  // marks the row completed while minting nothing — clearing the
  // obligation on it would let every later performed application bypass
  // parking and lose the fee permanently. Only plan rows (is_recurring)
  // count either way: a completed one-time add-on /
  // inspection from the same estimate must not release the hold on the
  // actual first application (Codex P0, round 1).
  let priorQuery = conn('scheduled_services')
    .where({ source_estimate_id: estimate.id })
    .where('status', 'completed');
  if (excludeScheduledServiceId) priorQuery = priorQuery.whereNot('id', excludeScheduledServiceId);
  const priorCompletedRows = await priorQuery.select('id', 'is_recurring', 'recurring_parent_id', 'estimated_price');
  const priorPlanRows = (priorCompletedRows || []).filter(isPlanApplicationRow);
  let priorCompleted = null;
  let billedPriorPlanVisitIds = [];
  if (priorPlanRows.length) {
    const planIds = priorPlanRows.map((r) => r.id);
    const priorRecords = await conn('service_records')
      .whereIn('scheduled_service_id', planIds)
      .select('id', 'scheduled_service_id');
    const priorRecordToVisit = new Map(priorRecords.map((r) => [String(r.id), String(r.scheduled_service_id)]));
    const priorRecordIds = priorRecords.map((r) => r.id);
    const priorBilledRows = await conn('invoices')
      .where((qb) => {
        qb.whereIn('scheduled_service_id', planIds);
        if (priorRecordIds.length) qb.orWhereIn('service_record_id', priorRecordIds);
      })
      .whereNotIn('status', Array.from(DEAD_STATUSES))
      .select('id', 'line_items', 'notes', 'scheduled_service_id', 'service_record_id');
    // The evidence must be the plan APPLICATION being billed, not any
    // invoice that happens to hang off the visit (Codex P0, pre-push
    // round 6) — a setup-only or otherwise fee-marked attached invoice
    // proves nothing about the application and must not clear the guard.
    // Only the durable base-application identity counts (round 18 —
    // linkage alone is insufficient money evidence). The EXACT billed
    // visit ids ride the result (final-round P0): the historic fee-only
    // alert persists them, and its reconciliation revalidates ONLY those
    // — a completed inspection_only/declined visit that never billed is
    // never re-listed as owed.
    // FULL cents coverage per visit (Codex PR r19 P1): a $10 partial line
    // on a $100 visit is not a billed application — boolean only when the
    // row carries no price to compare against.
    const { sumBaseApplicationCents } = require('./estimate-first-application-invoice');
    const priorPriceCents = new Map(priorPlanRows.map((r) => {
      const n = Number(r.estimated_price);
      return [String(r.id), Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null];
    }));
    billedPriorPlanVisitIds = planIds.map(String).filter((visitId) => {
      const rowsFor = (priorBilledRows || []).filter((r) => (
        String(r.scheduled_service_id || '') === visitId
        || priorRecordToVisit.get(String(r.service_record_id || '')) === visitId));
      const expect = priorPriceCents.get(visitId);
      if (expect === null || expect === undefined) return rowsFor.some(invoiceBillsBaseApplication);
      return rowsFor.reduce((sum, r) => sum + sumBaseApplicationCents(r), 0) >= expect;
    });
    priorCompleted = billedPriorPlanVisitIds.length ? { id: billedPriorPlanVisitIds[0] } : null;
  }

  return {
    owed: true,
    // setupFee = the FULL frozen obligation (Codex P0: consumers like the
    // completion alert subtract live coverage themselves — returning the
    // remainder here deducted partial coverage twice). The remainder is
    // exposed separately for display consumers.
    setupFee: authoritativeFee,
    setupFeeRemainingCents: Math.round(remainingFeeCents),
    ...(settledElsewhere.partial ? { settledElsewherePartial: settledElsewhere.partial } : {}),
    estimateId: estimate.id,
    estimateSlug: estimate.estimate_slug || null,
    firstVisitAlreadyCompleted: !!priorCompleted,
    billedPriorPlanVisitIds,
    // Live positive stamps no completion can ever consume (dues-covered lane /
    // no live consumer): the completion parks them for the office (never clears
    // them to nothing), so the fee can never bill twice.
    unconsumableStamps: deferral.unconsumableStamps,
    deadInvoice: deadInvoice
      ? { id: deadInvoice.id, invoiceNumber: deadInvoice.invoice_number || null, status: String(deadInvoice.status || '') }
      : null,
  };
}

module.exports = {
  seriesSetupFeeDeferredByPaf,
  prepayWaivesDeferredSetupFee,
  estimateSetupSeries,
  officeParkedSetupFeeSeries,
  findUnmintedSetupFeeObligation,
  setupFeeSettledElsewhere,
  carriesWaveguardFeeLine,
  partialElsewhereCents,
  settledVisitDate,
  parkSetupFeeStampForOffice,
  isPlanApplicationRow,
  SETUP_FEE_OFFICE_BILLING_ALERT,
  _private: {
    SETUP_FEE_RULE_SAFE_CUTOFF, parseEstimateData, isPlanApplicationRow, snapshotShowsSetupFee,
  },
};
