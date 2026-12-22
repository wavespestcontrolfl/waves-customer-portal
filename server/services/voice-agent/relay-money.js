/**
 * Voice-relay Phase D — money surfaces: get_open_estimates and
 * get_invoice_history. READ-ONLY, gated (VOICE_RELAY_CONTEXT_ENABLED, checked
 * in relay-tools before either body runs). NOTHING here moves money, mints a
 * link, or emits a token.
 *
 * SENT-PRICE DOCTRINE (owner ruling): a sent estimate is quoted at the price
 * it was SENT at — and `buildPricingBundle` (routes/estimate-public.js) is what
 * IMPLEMENTS that ruling, so that is what this module calls. It is the same
 * function the customer's own /estimate/:token page renders from, and it
 * deliberately REJECTS the frozen sendSnapshot and re-derives in six cases
 * (lawn-policy floor, retired quarterly cadence, stale termite row, missing
 * setup fee, un-netted manual discount, totals mismatch). Reading
 * `sendSnapshot.pricingBundle` raw would therefore speak a price the customer's
 * own estimate page refuses to show — the one number they can check us against.
 * generateEstimate (the LIVE quote engine) is still never called here: a test
 * asserts it.
 *
 * PER-APPLICATION PRICE COPY (AGENTS.md, owner rule re-affirmed 2026-07-23):
 * customer-facing price units read "per application", never "per visit", and NO
 * combined plan total ("$X/mo" / "$X/yr") appears on any customer-facing
 * estimate surface — the phone is one of them. The row's persisted
 * monthly_total / annual_total are still read, but only to pick WHICH cadence
 * the estimate was sent at; they are never spoken. Neither is onetime_total: it
 * adds the setup charge and a one-time ALTERNATIVE to the plan into one number
 * the customer's page never shows ($99 + $229 read out as $328). Setup and
 * one-time charges come from the same bundle rows the page renders.
 *
 * TOKENS NEVER LEAVE THEIR CHANNEL (house rule): estimates.token and
 * invoices.token are permanent bearer credentials behind /estimate/:token,
 * /pay/:token and /receipt/:token. Neither is SELECTed here, so no pay link,
 * receipt link, or reservice token can ride a voice reply — the caller is
 * pointed at the portal or the office instead. Tests regex every output.
 *
 * INVOICES reuse the customer-facing loader: openBalanceInvoices /
 * openBalanceSummary (services/open-balance.js), the same self-pay,
 * payer-resolved, credit-netted set the portal's billing balance view shows
 * (routes/billing-v2.js GET /api/billing/balance), with invoiceAmountDue
 * (services/invoice-helpers.js) as the cents-authoritative amount owed.
 * Recently-PAID invoices are read with the same status/payer discipline so
 * "did my payment go through?" can be answered honestly.
 */

const INVOICE_HISTORY_LIMIT = 6;
const ESTIMATE_LIMIT = 5;

// The statuses that mean "sent and still open" — a draft was never presented,
// and accepted/declined/expired are closed. 'scheduled' is a queued send that
// has not gone out yet, so it is NOT quotable.
const OPEN_ESTIMATE_STATUSES = ['sent', 'viewed'];

function parseJson(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// ── get_open_estimates ─────────────────────────────────────────────────────

/**
 * The quoted lines for ONE open estimate, from THE sent-price mechanism.
 *
 * ⚠️ WHAT THIS USED TO DO, AND WHY IT NEVER FIRED: it read
 * `sendSnapshot.pricingBundle.lineItems`. There is no `lineItems` key on a
 * pricing bundle. The real bundle is keyed on `frequencies` — which is exactly
 * what estimate-public.js's own snapshot fast-path gates on
 * (`Array.isArray(snapshotBundle.frequencies)`). So the quoted-lines output was
 * dead against real data, and the test fixture that "proved" it worked invented
 * the shape.
 *
 * ⚠️ AND WHY READING THE RAW SNAPSHOT WAS WRONG EVEN WITH THE RIGHT KEY: the
 * house ruling is that a sent estimate replays at the SENT price, and
 * `buildPricingBundle` is what IMPLEMENTS that ruling — including the six cases
 * where it deliberately REJECTS the frozen snapshot and re-derives (lawn-policy
 * floor, retired quarterly cadence, stale termite row, missing setup fee,
 * un-netted manual discount, totals mismatch). Reading the raw JSON therefore
 * speaks a price the customer's OWN `/estimate/:token` page refuses to show —
 * the one number the caller can check against.
 *
 * So this calls buildPricingBundle(estimateRow) and reads its `frequencies`.
 * That is not "re-pricing": it is asking the same function the customer's
 * estimate page asks what this estimate is worth right now, which is the only
 * definition of the sent price that both surfaces agree on.
 *
 * Still true: no engine numbers are invented here, no token is ever selected,
 * and a failure degrades to "do not state a price" rather than guessing.
 */
async function quotedLines(estimateRow) {
  const { buildPricingBundle, estimateRendersMonthlyBilling } = require('../../routes/estimate-public');
  return planLines(estimateRow, await buildPricingBundle(estimateRow), await estimateRendersMonthlyBilling(estimateRow));
}

// A frequency's annual may be its cent-rounded monthly times 12 while the row stores the exact annual ($39.67 x 12 = $476.04
// against $476.00). Rounding can move it by half a cent a month, 6 cents a year; the monthly must still match to the cent.
const ANNUAL_ROUNDING = 0.065;

// Whether a line bills exactly its per-application price. Most bundles flag that on the page's section, not on the combined frequency read
// here, so an unflagged line is not proof of monthly billing: the customer must be billed monthly, or the line be a flat-monthly termite
// plan, which carries a visit count too.
function billsPerApplication(item, bundle, billsMonthly) {
  const section = (bundle.services || []).find((entry) => entry && entry.key === item.service);
  if ((section?.frequencies || []).some((frequency) => frequency?.billedPerApplication === true)) return true;
  return !billsMonthly && item.service !== 'termite_bait' && Number(item.visitsPerYear) > 0;
}

function planLines(estimateRow, bundle, billsMonthly) {
  const { fmtMoney, promptSafeUntrusted } = require('./relay-context');
  const frequencies = (bundle && Array.isArray(bundle.frequencies)) ? bundle.frequencies : [];
  if (!frequencies.length) return [];

  // WHICH cadence was sent: the one whose totals match the estimate row's own
  // persisted monthly/annual — the same correspondence
  // pricingBundleMatchesEstimateTotals uses to decide a snapshot is still
  // honest. No match (a one-time-only estimate, say) ⇒ the first entry.
  // ⭐ EVERY POPULATED TOTAL, NOT EITHER ONE. The canonical predicate
  // (estimate-pricing-bundle-utils.pricingBundleMatchesEstimateTotals) requires
  // both populated totals to agree and DERIVES the annual from the monthly when
  // a frequency carries no explicit one. An OR joined here meant a cadence that
  // happened to share only ONE total with the estimate could win `find()` —
  // quoting another cadence's per-application price at the customer.
  const monthlyTotal = Number(estimateRow.monthly_total);
  const annualTotal = Number(estimateRow.annual_total);
  const moneyMatches = (a, b, tolerance = 0.01) => Number.isFinite(Number(a)) && Math.abs(Number(a) - Number(b)) < tolerance;
  const matches = (f) => {
    const freqMonthly = Number(f && f.monthly);
    const explicitAnnual = Number(f && f.annual);
    const freqAnnual = explicitAnnual > 0
      ? explicitAnnual
      : (freqMonthly > 0 ? freqMonthly * 12 : null);
    const monthlyOk = (Number.isFinite(monthlyTotal) && monthlyTotal > 0) ? moneyMatches(freqMonthly, monthlyTotal) : true;
    const annualOk = (Number.isFinite(annualTotal) && annualTotal > 0) 
      ? moneyMatches(freqAnnual, annualTotal, freqMonthly > 0 && monthlyTotal > 0 ? ANNUAL_ROUNDING : 0.01) : true;
    // Neither total populated ⇒ nothing to match on: fail closed (no lines)
    // rather than let every frequency qualify and pick the first.
    if (!(monthlyTotal > 0) && !(annualTotal > 0)) return false;
    return monthlyOk && annualOk;
  };
  // ⭐ NO MATCH ⇒ NO LINES. The fallback used to be `|| frequencies[0]`, which
  // quotes A cadence rather than THE cadence: buildPricingBundle returns the
  // whole ladder, and when it rejects a mismatched snapshot and re-derives, the
  // first entry can easily be terms this estimate was never sent with — a
  // quarterly customer told a monthly price, on the one number they can check
  // us against. A one-time-only estimate lands here too; its charge comes from
  // oneTimeBits. Failing closed costs a
  // "the office can go over it" line; guessing costs a wrong price.
  const chosen = frequencies.find(matches);
  if (!chosen) return [];
  // The frequency-level flag the customer's own estimate card reads
  // (client/src/components/estimate/PriceCard.jsx `showBilledMonthlyNote`): a
  // FLAGGED per-application row bills exactly its per-application headline and
  // gets no monthly line at all; a legacy monthly-billed row (mosquito seasonal
  // spreads, pre-flag termite monitoring) genuinely charges a flat monthly, and
  // that surface states it as a note UNDER the per-application price.
  const billedPerApplication = chosen.billedPerApplication === true;

  const allTreatments = Array.isArray(chosen.perServiceTreatments) ? chosen.perServiceTreatments : [];
  const lines = allTreatments
    .slice(0, 6)
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const label = promptSafeUntrusted(item.label || item.service, 60);
      if (!label) return null;
      const monthly = fmtMoney(item.monthly);
      // Owner rule: recurring pricing is "per application", never "per visit" —
      // and the per-application price LEADS, exactly as the customer's estimate
      // card does. Leading with (or standing on) a monthly figure presents the
      // service as a flat monthly spread, which AGENTS.md forbids.
      //
      // ⭐ AND IT IS `displayPrice`, NOT `perTreatment`. On a row that receives
      // a tier discount (recurringServiceReceivesTierDiscount — WaveGuard and
      // friends), `perTreatment` is the LIST per-application price and
      // `displayPrice` is the net one the bundle computes from the discounted
      // annual. PriceCard.jsx renders `row.displayPrice ?? row.perTreatment`
      // and prints it as "/ application", and the monthly-total math on the
      // same page reads displayPrice too — so quoting perTreatment made the
      // phone say a HIGHER number than the customer's own estimate page for
      // exactly the discounted customers who are most likely to check.
      const perApp = fmtMoney(item.displayPrice ?? item.perTreatment);
      const bits = [];
      if (perApp) {
        bits.push(`${perApp} per application`);
        if (monthly && !billedPerApplication && !billsPerApplication(item, bundle, billsMonthly)) bits.push(`billed ${monthly} per month`);
      } else if (monthly) {
        // No per-application price on the row at all ⇒ a genuinely
        // monthly-billed line; the monthly IS its unit.
        bits.push(`${monthly} per month`);
      }
      return bits.length ? `${label} at ${bits.join(', ')}` : label;
    })
    .filter(Boolean);
  // ⭐ TRUNCATION IS DISCLOSED, NEVER SILENT. A larger multi-service plan must
  // not be described as if the first six rows were the whole estimate — the
  // caller is told how many more are on the written document.
  if (allTreatments.length > 6) {
    lines.push(`(${allTreatments.length - 6} more service${allTreatments.length - 6 === 1 ? '' : 's'} on the written estimate — `
      + 'tell the caller the full list is on their estimate page)');
  }
  return lines;
}

// The up-front fees and one-time work the customer's page lists, each named with its own price. A one-time service offered INSTEAD of
// the plan is said as a choice, never added to it.
function oneTimeBits(bundle, { planQuoted }) {
  const { fmtMoney, promptSafeUntrusted } = require('./relay-context');
  const priced = (row) => Number(row?.amount) > 0;
  const say = (row, fallback) => `${promptSafeUntrusted(row.label || row.name, 60) || fallback} ${fmtMoney(row.amount)}`;
  const listed = bundle.firstVisitFees?.length ? bundle.firstVisitFees : [bundle.setupFee];
  const fees = [...listed, bundle.rodentBaitSetupFee, bundle.mistingInstallFee, bundle.palmLabTestFee].filter(priced);
  const feeServices = new Set(fees.map((fee) => fee.service).filter(Boolean));
  const breakdown = bundle.oneTimeBreakdown || {};
  // An alternative to the plan keeps every row: a first-visit charge can be owed on either path.
  const instead = planQuoted && breakdown.choiceAligned === true;
  const work = (breakdown.items || []).filter((row) => Number(row?.amount) && (instead || !feeServices.has(row.service)));
  const bits = fees.map((fee) => `one-time charge${planQuoted ? ' with the plan' : ''}: ${say(fee, 'setup')}`
    + (fee.waivedWithPrepay === true ? ' (waived if they prepay the year)' : ''));
  if (breakdown.quoteRequired === true) {
    bits.push('some one-time work still needs a price from the office — do NOT state a one-time total');
    return bits;
  }
  // Discounts are rows with a negative amount, so the sum of the rows is what the page totals.
  // An older one-time-only estimate has no rows at all: the page shows the bundle's anchor price.
  const itemized = Math.round(work.reduce((sum, row) => sum + Number(row.amount), 0) * 100) / 100;
  const total = !planQuoted && !fees.length && !(breakdown.items || []).length ? Number(bundle.anchorOneTimePrice) : itemized;
  if (!(total > 0)) return bits;
  const names = work.filter(priced).map((row) => promptSafeUntrusted(row.label || row.name, 60)).filter(Boolean).slice(0, 6).join(', ');
  bits.push(`${instead ? 'OR, instead of the plan, ' : ''}one-time work${names ? ` (${names})` : ''} totalling ${fmtMoney(total)}`);
  return bits;
}

// Everything the phone may say about one estimate's price: all of it, or none. An estimate with a plan whose lines cannot be read back
// gets no price at all, so a lone setup charge never sounds like the whole quote.
async function pricedBits(row) {
  const { buildPricingBundle, estimateRendersMonthlyBilling } = require('../../routes/estimate-public');
  const bundle = await buildPricingBundle(row) || {};
  const lines = planLines(row, bundle, await estimateRendersMonthlyBilling(row));
  if (bundle.quoteRequired === true) return []; // the page asks for an office price instead of showing one
  const hasPlan = Number(row.monthly_total) > 0 || Number(row.annual_total) > 0;
  if (hasPlan && !lines.length) return [];
  return [
    ...(lines.length ? [`quoted lines: ${lines.join('; ')}`] : []),
    ...oneTimeBits(bundle, { planQuoted: lines.length > 0 }),
  ];
}

/**
 * Open (sent/viewed) estimates for an account.
 *   - full tier (ANI-matched): line items + the sent prices + totals
 *   - redacted tier (looked-up ref): existence + date only, NO amounts
 */
async function openEstimatesText(customerId, { tier = 'redacted' } = {}) {
  const redacted = tier !== 'full';
  const db = require('../../models/db');
  const { speakDate } = require('./relay-context');
  const rows = await db('estimates')
    .where({ customer_id: customerId })
    .whereIn('status', OPEN_ESTIMATE_STATUSES)
    .orderBy('created_at', 'desc')
    // ⭐ OVERFETCH, BECAUSE THE FILTER RUNS AFTER THE LIMIT. Viewability
    // (archived / expired / linkage-invalidated) is a predicate this query
    // cannot express, so limiting to five FIRST let five newer hidden rows mask
    // an older valid estimate and make the agent say there are none open —
    // worse than saying nothing, because it is a confident wrong answer. Read a
    // wider page and cut to ESTIMATE_LIMIT after filtering.
    .limit(ESTIMATE_LIMIT * 5)
    // NOTE the absence of `token`: the estimate view link is a bearer
    // credential and never rides a voice reply.
    //
    // ⭐ THE PROJECTION IS PART OF THE SENT-PRICE CONTRACT. quotedLines hands
    // this row to buildPricingBundle — the same function the customer's own
    // /estimate/:token page asks — and that function reads more than the
    // totals: `customer_id` / `customer_phone` are how
    // estimateRendersMonthlyBilling identifies a legacy monthly member
    // (estimate-public.js estimateCustomerPreservesMonthlyBilling returns
    // false outright when BOTH are absent, so a thin projection silently
    // classified every estimate as per-application and suppressed the
    // truthful "billed $X per month" line), and `show_one_time_option` /
    // `waveguard_tier` shape the bundle itself. Selecting them is what keeps
    // the phone and the estimate page quoting the same estimate.
    // `archived_at` rides along for the viewability predicate below.
    .select('id', 'status', 'created_at', 'sent_at', 'expires_at', 'archived_at',
      'monthly_total', 'annual_total', 'onetime_total', 'estimate_data',
      'customer_id', 'customer_phone', 'show_one_time_option', 'waveguard_tier',
      // The pricing-authority verdict reads these (uncapped codex P1 r28).
      'pricing_authority', 'price_locked_at', 'estimate_group_id',
      // Read by the page's pricing code (buildPricingBundle and what it calls).
      'source', 'category', 'updated_at', 'pricing_version');
  // ⭐ STATUS IS NOT THE SAME QUESTION AS "CAN THE CUSTOMER SEE THIS?".
  // `sent`/`viewed` is a status the expiry sweep has to come along and change;
  // until it does — or if it fails — the row still reads as open while
  // /estimate/:token already refuses it. Quoting from it would put a price on
  // the call that the customer's own estimate page will not show, which is the
  // exact failure the sent-price contract exists to prevent. Same predicate
  // that page uses (estimate-public.isEstimateCustomerViewable): archived,
  // linkage-invalidated and past-expiry rows all drop out here too.
  const { isEstimateCustomerViewable } = require('../../routes/estimate-public');
  // Judge EVERY viewable overfetched row before the ESTIMATE_LIMIT cut
  // (uncapped codex P1 r29): if the newest rows are withheld, older
  // engine-verified ones must still be quotable.
  let viewable = rows.filter((row) => isEstimateCustomerViewable(row));
  // Engine-authoritative pricing gate (#3750, GH codex P1 r27): the voice
  // channel is a customer send like any other. While the gate is on, an open
  // estimate the shared group-aware verdict refuses (a delivered
  // CLIENT_FALLBACK / unstamped row, or a group link showing one) is never
  // quoted — it is acknowledged as awaiting an office price check so the
  // agent neither guesses nor reads it back.
  const withheld = [];
  {
    const { estimateDeliverableUnderGate } = require('../pricing-authority-gate');
    const quotable = [];
    for (const row of viewable) {
      if (!(await estimateDeliverableUnderGate(db, row))) withheld.push(row);
      else quotable.push(row);
    }
    viewable = quotable.slice(0, ESTIMATE_LIMIT);
  }
  const withheldNote = withheld.length
    ? `${withheld.length === 1 ? 'One open estimate on this account is' : `${withheld.length} open estimates on this account are`} awaiting an office price check — do NOT state a price for ${withheld.length === 1 ? 'it' : 'those'}, and do not guess; a team member will confirm. `
    : '';
  if (!viewable.length) {
    if (withheld.length) return withheldNote + 'Do not guess at a quote — get_pricing gives standard plan pricing.';
    return 'No open estimates on this account. Do not guess at a quote — get_pricing gives standard plan '
      + 'pricing, and a team member can put a written estimate together.';
  }

  if (redacted) {
    const lines = viewable.map((row) => {
      const when = speakDate(row.sent_at || row.created_at);
      return `an estimate sent ${when || 'recently'}`;
    });
    return `There ${viewable.length === 1 ? 'is' : 'are'} ${viewable.length} open estimate${viewable.length === 1 ? '' : 's'} `
      + `on that account (${lines.join('; ')}). Do NOT state any amounts — the account holder can see the `
      + 'estimate in their portal, or the office can go over it with them directly.';
  }

  const rendered = await Promise.all(viewable.map(async (row) => {
    const when = speakDate(row.sent_at || row.created_at);
    const expires = speakDate(row.expires_at);
    const bits = [];
    bits.push(`Estimate sent ${when || 'recently'}`);
    // THE sent-price mechanism. The per-application lines ARE the price — there
    // is no combined-total fallback behind them (see below), so a bundle
    // failure degrades to "don't state a price", never to a guessed or
    // engine-invented number.
    let priced = [];
    try {
      priced = await pricedBits(row);
    } catch (err) {
      require('../logger').warn(`[voice-relay-money] pricing bundle unavailable for estimate ${row.id}: ${err.message}`);
    }
    if (priced.length) {
      bits.push(...priced);
    } else {
      bits.push('the price could not be read back, so do NOT state a price for this one — '
        + 'the account holder can see it in their portal, or a team member can go over it');
    }
    // ⭐ NO COMBINED PLAN TOTALS. AGENTS.md ("Per application" price copy,
    // owner rule re-affirmed 2026-07-23): customer-facing price units read
    // "per application" and no combined "$X/mo" / "$X/yr" plan total appears on
    // ANY customer-facing estimate surface — the phone is one.
    if (expires) bits.push(`good through ${expires}`);
    return bits.join('; ');
  }));

  return withheldNote + `Open estimates on this account: ${rendered.join(' || ')}. `
    + 'These are the prices the estimate was SENT at — quote them exactly as written, never re-price, '
    + 'discount, or update them. Recurring prices are PER APPLICATION: say them in exactly that unit, and '
    + 'never add them up into a combined monthly or yearly plan total. Do not read out a link; the estimate '
    + 'is in their portal, or a team member can resend it.';
}

// ── get_invoice_history ────────────────────────────────────────────────────

/**
 * Itemized invoices for the ANI-matched caller ONLY (enforced in
 * relay-tools): numbers, dates, amounts, paid/unpaid, and the open-balance
 * total. Reuses open-balance.js for the open set — the same loader the
 * portal's billing balance view uses.
 */
async function invoiceHistoryText(customerId, { tier = 'redacted' } = {}) {
  // Itemized billing detail is FULL-TIER ONLY, and the tier defaults to
  // redacted so an exported helper cannot fail open. relay-tools already
  // refuses the looked-up case; this is the in-body backstop that also covers
  // a caller recognised on a secondary contact slot (spouse/tenant/prior
  // occupant), whose voice authenticates nothing.
  if (tier !== 'full') {
    return 'Invoice detail is only available for the account whose own phone number the caller is '
      + 'calling from. Do NOT state any invoice numbers, dates, or amounts. Tell the caller the account '
      + 'holder can see their billing in the Waves portal, or a team member can go over it with them.';
  }
  const db = require('../../models/db');
  const { fmtMoney, speakDate, promptSafe } = require('./relay-context');
  const { openBalanceSummary } = require('../open-balance');
  const { invoiceAmountDue } = require('../invoice-helpers');

  const summary = await openBalanceSummary(customerId, { displayLimit: INVOICE_HISTORY_LIMIT })
    .catch(() => null);

  // Recently settled invoices, the SAME self-pay discipline as the open set —
  // and that discipline is not the SQL nulls alone. open-balance.js records the
  // pre-push P0: a payer assigned AFTER the invoice row was written (per-visit,
  // or the customer's default payer) leaves the row payer-null, so payer-null
  // SQL plus a LIVE per-row re-resolution is the invariant, failing toward DROP.
  // A payer-billed invoice is the third party's debt and must never be read out
  // to the homeowner. No token column is selected, so no receipt or pay link can
  // leak either.
  const candidatePaidRows = await db('invoices')
    .where({ customer_id: customerId })
    .whereIn('status', ['paid', 'processing', 'prepaid'])
    .whereNull('payer_id')
    .whereNull('payer_statement_id')
    .orderBy('created_at', 'desc')
    // ⭐ OVERFETCH: the payer test below is LIVE, not SQL. The null-column
    // filter above is a cheap pre-cut, and a row that passes it can still
    // resolve to a third-party payer at read time — so limiting to six first
    // let six newer payer-billed invoices consume the page and hide an older
    // self-pay one, leaving "did my payment go through?" unanswerable. Cut to
    // the limit AFTER resolution.
    .limit(INVOICE_HISTORY_LIMIT * 5)
    .select('invoice_number', 'status', 'service_type', 'service_date', 'created_at', 'total',
      'credit_applied', 'scheduled_service_id');
  const PayerService = require('../payer');
  const paidRows = [];
  for (const row of candidatePaidRows) {
    try {
      const resolved = await PayerService.resolveForInvoice({
        customerId: String(customerId),
        ...(row.scheduled_service_id ? { scheduledServiceId: String(row.scheduled_service_id) } : {}),
        throwOnError: true,
      });
      if (resolved && resolved.payerId) continue; // somebody else's bill
    } catch (err) {
      require('../logger').warn(`[voice-relay-money] payer resolve failed for invoice ${row.invoice_number} — dropping from the spoken history (fail closed): ${err.message}`);
      continue;
    }
    paidRows.push(row);
    if (paidRows.length >= INVOICE_HISTORY_LIMIT) break; // enough SELF-PAY rows
  }

  const parts = [];
  const openRows = (summary && Array.isArray(summary.invoices) ? summary.invoices : []);
  if (openRows.length) {
    const lines = openRows.map((inv) => {
      const number = promptSafe(inv.invoice_number, 30);
      const due = fmtMoney(invoiceAmountDue(inv));
      const when = speakDate(inv.service_date || inv.created_at);
      const service = promptSafe(inv.service_type, 40);
      return `${number ? `Invoice ${number}` : 'An invoice'}${when ? ` from ${when}` : ''}`
        + `${service ? ` for ${service}` : ''}${due ? `, ${due} still owed` : ''}`;
    });
    parts.push(`UNPAID: ${lines.join(' | ')}.`);
    const total = fmtMoney(summary.total);
    if (total) {
      parts.push(`Total open balance: ${total} across ${summary.count} invoice${summary.count === 1 ? '' : 's'}.`);
    }
    if (summary.moreCount > 0) parts.push(`(${summary.moreCount} older open invoice${summary.moreCount === 1 ? '' : 's'} not listed.)`);
  } else if (summary) {
    parts.push('UNPAID: none — the account is paid up.');
  } else {
    parts.push('The open balance could not be checked right now — do not guess at what is owed.');
  }

  if (paidRows.length) {
    const lines = paidRows.map((inv) => {
      const number = promptSafe(inv.invoice_number, 30);
      const when = speakDate(inv.service_date || inv.created_at);
      const status = String(inv.status);
      // ⭐ 'prepaid' IS NOT 'paid'. That status means the invoice was covered
      // by ACCOUNT CREDIT — no payment happened — so announcing "<gross> paid"
      // told the customer money moved when it did not. And a paid/processing
      // row can carry partial credit: the cash figure is the cents-authoritative
      // net (invoiceAmountDue: total minus credit_applied), the same money
      // truth every charge path uses — never the raw gross total.
      let amount;
      let state;
      if (status === 'prepaid') {
        amount = fmtMoney(inv.total);
        state = 'covered by account credit (no payment was made)';
      } else {
        const credited = Number(inv.credit_applied) > 0;
        amount = fmtMoney(invoiceAmountDue(inv));
        state = (status === 'processing' ? 'payment processing' : 'paid')
          + (credited ? ' (remainder covered by account credit)' : '');
      }
      return `${number ? `Invoice ${number}` : 'An invoice'}${when ? ` from ${when}` : ''}`
        + `${amount ? `, ${amount}` : ''} — ${state}`;
    });
    parts.push(`RECENTLY SETTLED: ${lines.join(' | ')}.`);
  }

  parts.push('You may state these amounts to the matched caller about their own account. Never read out a '
    + 'payment link, receipt link, or any code — they can pay in the Waves customer portal, or a team member '
    + 'can help them directly. Never take a card number over this call.');
  return parts.join(' ');
}

module.exports = {
  openEstimatesText,
  invoiceHistoryText,
  quotedLines,
  OPEN_ESTIMATE_STATUSES,
  INVOICE_HISTORY_LIMIT,
  ESTIMATE_LIMIT,
};
