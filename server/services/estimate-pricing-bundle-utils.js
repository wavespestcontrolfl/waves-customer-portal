function moneyCents(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

function moneyMatches(left, right) {
  const a = moneyCents(left);
  const b = moneyCents(right);
  return a != null && b != null && Math.abs(a - b) <= 1;
}

function pricingBundleMatchesEstimateTotals(bundle = {}, estimate = {}) {
  const monthly = Number(estimate.monthly_total ?? estimate.monthlyTotal ?? 0);
  const annual = Number(estimate.annual_total ?? estimate.annualTotal ?? 0);
  if (!(monthly > 0) && !(annual > 0)) return true;

  const frequencies = Array.isArray(bundle.frequencies) ? bundle.frequencies : [];
  return frequencies.some((freq) => {
    const freqMonthly = Number(freq?.monthly);
    const explicitAnnual = Number(freq?.annual);
    const freqAnnual = explicitAnnual > 0
      ? explicitAnnual
      : (freqMonthly > 0 ? freqMonthly * 12 : null);
    const monthlyOk = monthly > 0 ? moneyMatches(freqMonthly, monthly) : true;
    const annualOk = annual > 0 ? moneyMatches(freqAnnual, annual) : true;
    return monthlyOk && annualOk;
  });
}

// The entry the estimate page opens a service on (client EstimateViewPage
// pricingServices + defaultSelectedForServices; keep in step): that
// service's section, then its defaultFrequencyKey, else its first entry. A
// bundle with no services[] split renders as one pest section.
function openingEntryForService(bundle, serviceKey) {
  const sections = Array.isArray(bundle?.services) && bundle.services.length
    ? bundle.services
    : [{ key: 'pest_control', frequencies: bundle?.frequencies }];
  const section = sections.find((candidate) => candidate?.key === serviceKey);
  const frequencies = Array.isArray(section?.frequencies) ? section.frequencies : [];
  return frequencies.find((entry) => entry?.key === section.defaultFrequencyKey) || frequencies[0] || null;
}

// The per-application price the estimate page's price card leads with on a
// service section, and the visits it covers (client PriceCard
// perApplicationNetForFrequency and its quote and range guards; keep in
// step): the one priced treatment row's net displayPrice, or with no priced
// row the entry's own perTreatment. null when the card leads with anything
// else (a quote-required note, a price range, several priced rows).
function displayedPerApplication(entry) {
  if (!entry || entry.quoteRequired === true || Number(entry.lowConfidenceRangePct) > 0) return null;
  const round2 = (n) => Math.round(Number(n) * 100) / 100;
  const rows = Array.isArray(entry.perServiceTreatments) ? entry.perServiceTreatments : [];
  const priced = rows
    .map((row) => ({ price: Number(row?.displayPrice ?? row?.perTreatment), monthly: Number(row?.monthly), visits: Number(row?.visitsPerYear) }))
    .filter((row) => (Number.isFinite(row.price) && row.price > 0) || (Number.isFinite(row.monthly) && row.monthly > 0));
  if (priced.length > 1) return null;
  if (priced.length === 1) {
    return priced[0].price > 0 && priced[0].visits > 0 ? { amount: round2(priced[0].price), visits: priced[0].visits } : null;
  }
  const CADENCE_VISITS = { quarterly: 4, bi_monthly: 6, monthly: 12 };
  const visitRows = rows.filter((row) => Number(row?.visitsPerYear) > 0);
  const visits = Number(entry.visitsPerYear) > 0
    ? Number(entry.visitsPerYear)
    : (visitRows.length === 1
      ? Number(visitRows[0].visitsPerYear)
      : (visitRows.length === 0 ? (CADENCE_VISITS[entry.key] || null) : null));
  const perTreatment = Number(entry.perTreatment);
  return perTreatment > 0 && Number.isFinite(visits) && visits > 0 ? { amount: round2(perTreatment), visits } : null;
}

// A plan-start quote (estimates.source 'plan_start', GATE_PORTAL_PLAN_START)
// opens on one entry, which the mint checked against the portal card to the
// cent. That entry's yearly figure is its monthly x 12, so it sits cents off
// a yearly total the monthly cannot carry exactly (quarterly pest: 4 x $113
// = $452 billed, 37.67 x 12 = $452.04 shown). pricingBundleMatchesEstimateTotals
// then misses and the page would rebuild the offer on live pricing. The page
// (sentSnapshotServesAsIs) and the mint accept such a snapshot when its
// opening entry carries the row's monthly to the cent, and its displayed
// per-application price times its visits is the row's yearly total to the cent.
function planStartSnapshotMatchesTotals(bundle, estimate, estData) {
  if (estimate?.source !== 'plan_start') return false;
  const families = estData?.planStart?.families;
  if (!Array.isArray(families) || families.length !== 1) return false;
  const entry = openingEntryForService(bundle, families[0]);
  const perApplication = displayedPerApplication(entry);
  const monthly = moneyCents(estimate.monthly_total);
  const annual = moneyCents(estimate.annual_total);
  return Boolean(perApplication) && monthly > 0 && annual > 0
    && moneyCents(entry.monthly) === monthly
    && moneyCents(perApplication.amount) * perApplication.visits === annual;
}

// A plan-restart quote (estimates.source 'plan_restart') hits the same
// monthly x 12 rounding gap on quarterly plans (e.g. 4 x $95 = $380/yr while
// $31.67 x 12 = $380.04, 4 cents over pricingBundleMatchesEstimateTotals's
// 1-cent tolerance). Accept the frozen snapshot when it carries the row's
// monthly to the cent and the per-application visit totals sum to the row's
// annual total to the cent.
function planRestartSnapshotMatchesTotals(bundle, estimate, estData) {
  if (estimate?.source !== 'plan_restart') return false;
  const families = estData?.planRestart?.families;
  if (!Array.isArray(families) || !families.length) return false;
  const monthly = moneyCents(estimate.monthly_total);
  const annual = moneyCents(estimate.annual_total);
  if (!(monthly > 0) || !(annual > 0)) return false;
  if (families.length === 1) {
    const entry = openingEntryForService(bundle, families[0]);
    const perApplication = displayedPerApplication(entry);
    return Boolean(perApplication)
      && moneyCents(entry.monthly) === monthly
      && moneyCents(perApplication.amount) * perApplication.visits === annual;
  }
  const frequencies = Array.isArray(bundle?.frequencies) ? bundle.frequencies : [];
  return frequencies.some((freq) => {
    if (!freq || freq.quoteRequired === true || Number(freq.lowConfidenceRangePct) > 0) return false;
    if (moneyCents(freq.monthly) !== monthly) return false;
    const rows = Array.isArray(freq.perServiceTreatments) ? freq.perServiceTreatments : [];
    if (!rows.length) return false;
    let sumCents = 0;
    for (const row of rows) {
      const priceCents = moneyCents(row?.displayPrice ?? row?.perTreatment);
      const visits = Number(row?.visitsPerYear);
      if (!(priceCents > 0) || !Number.isFinite(visits) || !(visits > 0)) return false;
      sumCents += priceCents * visits;
    }
    return sumCents === annual;
  });
}

// Curve provenance for an UNSTAMPED pest replay (codex #2966 r7-r9 P1s,
// extended to the public read path 2026-07-28): stored engineInputs and
// persisted Admin-V2 engineRequests predate version stamping, and agent
// drafts persist raw engineResult lineItems. The provenance signal is the
// STORED RESULT — an unstamped pest input with a priced stored pest line is
// a replay of that line's curve (unstamped line = v1). No stored pest line
// = pest was just added: genuinely new, caller keeps the live default.
function resolveStoredPestPricingVersion(estimateData) {
  if (!estimateData || typeof estimateData !== 'object') return null;
  const root = estimateData.result && typeof estimateData.result === 'object'
    ? estimateData.result
    : estimateData;
  const storedPestLine = (Array.isArray(root?.recurring?.services) ? root.recurring.services : [])
    .find((svc) => svc?.service === 'pest_control')
    || root?.results?.pest
    || (Array.isArray(estimateData?.engineResult?.lineItems) ? estimateData.engineResult.lineItems : [])
      .find((li) => li?.service === 'pest_control')
    || null;
  if (!storedPestLine) {
    // No stored pest line normally means pest was just added (caller keeps the
    // live default) — but a service opt-out DELETES the stored rows, and its
    // removal event captured this very resolver's answer at removal time
    // precisely because the evidence was about to disappear. Without the
    // fallback, an Admin V2 estimate replaying from engineRequest (no flat
    // input carrier to re-stamp) restores pest onto the live default curve
    // instead of the customer's quote-time curve (codex #3684 r1 P1). Latest
    // removal event wins — its provenance was captured while the line still
    // existed.
    const events = estimateData?.serviceOptOut?.events;
    if (Array.isArray(events)) {
      const lastRemoval = events
        .filter((e) => e && e.serviceKey === 'pest_control' && e.included === false
          && e.provenance && typeof e.provenance === 'object')
        .pop();
      const captured = lastRemoval?.provenance?.pestPricingVersion;
      if (captured) return captured === 'v2' ? 'v2' : 'v1';
    }
    return null;
  }
  return storedPestLine.pricingVersion === 'v2' ? 'v2' : 'v1';
}

const FALLBACK_PER_APP_SERVICES = new Set(['pest_control', 'foam_recurring', 'rodent_bait', 'bed_weed_control']);
const FALLBACK_RECURRING_ENGINE_KEYS = new Set([
  'pest_control', 'lawn_care', 'tree_shrub', 'mosquito', 'mosquito_misting',
  'termite_bait', 'palm_injection', 'rodent_bait', 'foam_recurring', 'bed_weed_control',
  'commercial_lawn', 'commercial_tree_shrub', 'commercial_pest',
  'commercial_mosquito', 'commercial_termite_bait', 'commercial_rodent_bait',
  'termite_bond', 'termite_station_rental',
]);

function isRecurringEngineLine(item, serviceKeyOf) {
  if (!item || typeof item !== 'object') return false;
  if (FALLBACK_RECURRING_ENGINE_KEYS.has(serviceKeyOf(item))) return true;
  return Number(item.monthly) > 0 || Number(item.annual) > 0;
}

function lineHasNonQuarterlyCadence(line) {
  for (const raw of [line?.frequency, line?.cadence]) {
    if (raw == null || raw === '') continue;
    const token = String(raw).toLowerCase().replace(/[^a-z0-9]/g, '');
    if (token && token !== 'quarterly' && token !== '4') return true;
  }
  return false;
}

function fallbackLineNeedsReview(line) {
  return [
    line?.quoteRequired === true,
    line?.requiresManualReview === true,
    line?.requiresMeasurement === true,
    Array.isArray(line?.manualReviewReasons) && line.manualReviewReasons.length > 0,
  ].some(Boolean);
}

function firstFiniteNumber(values) {
  for (const raw of values) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return null;
}

function reconciledFallbackMoney(line, estimate) {
  if (!line || !estimate) return null;
  const visits = firstFiniteNumber([line.visitsPerYear, line.visits, line.appsPerYear]);
  if (visits !== 4) return null;
  const perAppCents = moneyCents(firstFiniteNumber([line.perApp, line.perVisit]));
  const lineAnnualCents = moneyCents(line.annual);
  const rowAnnualCents = moneyCents(estimate.annual_total);
  const lineMonthlyCents = moneyCents(line.monthly);
  const rowMonthlyCents = moneyCents(estimate.monthly_total);
  const amounts = [perAppCents, lineAnnualCents, rowAnnualCents, lineMonthlyCents, rowMonthlyCents];
  if (!amounts.every((c) => c > 0)) return null;
  if (perAppCents * visits !== lineAnnualCents || lineAnnualCents !== rowAnnualCents) return null;
  if (lineMonthlyCents !== rowMonthlyCents) return null;
  if (Math.abs(Math.round(rowAnnualCents / 12) - rowMonthlyCents) > 1) return null;
  return { perApp: perAppCents / 100, monthly: rowMonthlyCents / 100, visitsPerYear: visits };
}

function entryHasExistingPerApp(entry) {
  const fields = [entry.perVisit, entry.perTreatment, entry.visitsPerYear, entry.sameDayTreatmentTotal];
  if (fields.some((value) => value != null)) return true;
  return Array.isArray(entry.perServiceTreatments) && entry.perServiceTreatments.length > 0;
}

function fallbackEntryEligibleForRepair(bundle, estimate) {
  if (!bundle || !estimate || bundle.fallback !== 'no_engine_inputs' || bundle.quoteRequired === true) return null;
  const freqs = Array.isArray(bundle.frequencies) ? bundle.frequencies : [];
  if (freqs.length !== 1 || Number(bundle.manualDiscount && bundle.manualDiscount.amount) > 0) return null;
  const entry = freqs[0];
  if (!entry || entry.key !== 'quarterly' || entryHasExistingPerApp(entry)) return null;
  const entryBlocked = [
    entry.quoteRequired === true,
    Number(entry.lowConfidenceRangePct) > 0,
    Number(entry.manualDiscount && entry.manualDiscount.amount) > 0,
    moneyCents(entry.monthly) !== moneyCents(estimate.monthly_total),
    moneyCents(entry.annual) !== moneyCents(estimate.annual_total),
  ].some(Boolean);
  return entryBlocked ? null : entry;
}

function acceptedRecurringMatchesKey(acceptedRecurringKeys, serviceKey) {
  if (!Array.isArray(acceptedRecurringKeys)) return true;
  return acceptedRecurringKeys.length === 1 && acceptedRecurringKeys[0] === serviceKey;
}

function singleEligibleFallbackLine(estData, serviceKeyOf, acceptedRecurringKeys) {
  const engineLines = estData && estData.engineResult && estData.engineResult.lineItems;
  const resultLines = estData && estData.result && estData.result.lineItems;
  if (!Array.isArray(engineLines) || (Array.isArray(resultLines) && resultLines.length > 0)) return null;
  const recurring = engineLines.filter((li) => isRecurringEngineLine(li, serviceKeyOf));
  if (recurring.length !== 1) return null;
  const line = recurring[0];
  const serviceKey = serviceKeyOf(line);
  if (!FALLBACK_PER_APP_SERVICES.has(serviceKey)) return null;
  if (serviceKey === 'rodent_bait' && line.perApplicationBilled !== true) return null;
  if (!acceptedRecurringMatchesKey(acceptedRecurringKeys, serviceKey)) return null;
  if (fallbackLineNeedsReview(line) || lineHasNonQuarterlyCadence(line)) return null;
  return { line, serviceKey };
}

function buildFallbackTreatmentRow(match, money, ctx) {
  const { line, serviceKey } = match;
  const duration = firstFiniteNumber([line.estimatedDurationMinutes, line.estimated_duration_minutes]);
  const named = ctx.displayNameOf ? ctx.displayNameOf(serviceKey) : null;
  const label = named || line.name || line.displayName || serviceKey;
  return {
    service: serviceKey,
    label,
    perTreatment: money.perApp,
    displayPrice: money.perApp,
    visitsPerYear: money.visitsPerYear,
    monthlyBase: money.monthly,
    monthly: money.monthly,
    waveGuardDiscountEligible: Boolean(ctx.tierDiscountEligibleOf && ctx.tierDiscountEligibleOf(line)),
    ...(line.pricingVersion ? { pricingVersion: line.pricingVersion } : {}),
    ...(duration ? { estimatedDurationMinutes: duration } : {}),
  };
}

function fallbackDataHasDisqualifyingFlag(estimate, estData) {
  if (!estimate || !estData) return true;
  if (estimate.quote_required === true || estimate.is_one_time_only === true) return true;
  if (String(estimate.category || '').toUpperCase() === 'COMMERCIAL') return true;
  if (estData.quoteRequired === true || estData.isOneTimeOnly === true) return true;
  if (estData.proposal && estData.proposal.enabled === true) return true;
  return Array.isArray(estData.manualQuoteLines) && estData.manualQuoteLines.length > 0;
}

function fallbackDataHasDiscountOrOptOut(estData) {
  const summaryManual = estData.engineResult && estData.engineResult.summary
    && estData.engineResult.summary.manualDiscount;
  if (Number(estData.manualDiscount && estData.manualDiscount.amount) > 0) return true;
  if (Number(summaryManual && summaryManual.amount) > 0) return true;
  if (Number(estData.operatorPriceAdjustment && estData.operatorPriceAdjustment.value) > 0) return true;
  const optOut = estData.serviceOptOut;
  if (!optOut || typeof optOut !== 'object') return false;
  return Array.isArray(optOut.events) ? optOut.events.length > 0 : Object.keys(optOut).length > 0;
}

// With no per-application price on the bundle the page takes the monthly average x 3, right only while every line is
// quarterly. A quote with the yearly bait plan on it needs each line's own price: its yearly total over its visits.
// A one-time treatment on the quote has no yearly total and is not part of this. Null unless the lines add up to the
// quote's own totals.
function yearlyBaitPlanRows(estData, estimate, serviceKeyOf, ctx) {
  const lines = (Array.isArray(estData.engineResult?.lineItems) ? estData.engineResult.lineItems : [])
    .filter((li) => Number(li?.annual) > 0);
  if (!lines.some((li) => li.service === 'termite_bait' && li.plan === 'annual_monitoring')) return null;
  // A revision can leave the old quote's lines behind: they must be the services this quote sells now.
  if (ctx.acceptedRecurringKeys && [...ctx.acceptedRecurringKeys].sort().join() !== lines.map(serviceKeyOf).sort().join()) return null;
  const rows = lines.map((line) => {
    const visitsPerYear = firstFiniteNumber([line.visitsPerYear, line.visits, line.appsPerYear, line.frequency]);
    if (fallbackLineNeedsReview(line) || !visitsPerYear) return null;
    const perApp = Math.round(moneyCents(line.annual) / visitsPerYear) / 100;
    const row = buildFallbackTreatmentRow({ line, serviceKey: serviceKeyOf(line) }, { perApp, monthly: line.monthly, visitsPerYear }, ctx);
    // An older bait row can carry a per-visit price and still bill monthly, so a proposal needs this one to say it does not.
    return line.service === 'termite_bait' ? { ...row, billedPerApplication: true } : row;
  });
  const sum = (key) => lines.reduce((total, line) => total + moneyCents(line[key]), 0);
  if (!rows.every(Boolean) || Math.abs(sum('annual') - moneyCents(estimate.annual_total)) > 1) return null;
  return Math.abs(sum('monthly') - moneyCents(estimate.monthly_total)) > lines.length ? null : rows;
}

// Reconcile per-application fields for a no_engine_inputs fallback bundle (and
// read-time repair of already-sent snapshots with that shape) from a single
// stored quarterly engineResult.lineItems row. Fails closed on any ambiguity,
// discount, review flag, commercial scope, or cent mismatch.
function withReconciledFallbackPerApplication(bundle, estimate, estData, ctx = {}) {
  if (ctx.blocked || fallbackDataHasDisqualifyingFlag(estimate, estData)) return bundle;
  if (fallbackDataHasDiscountOrOptOut(estData)) return bundle;
  const entry = fallbackEntryEligibleForRepair(bundle, estimate);
  if (!entry) return bundle;
  const serviceKeyOf = ctx.serviceKeyOf || ((li) => String((li && li.service) || '').toLowerCase());
  const yearlyBaitRows = yearlyBaitPlanRows(estData, estimate, serviceKeyOf, ctx);
  if (yearlyBaitRows) {
    const sameDayTreatmentTotal = yearlyBaitRows.reduce((cents, row) => cents + moneyCents(row.displayPrice), 0) / 100;
    return { ...bundle, frequencies: [{ ...entry, sameDayTreatmentTotal, perServiceTreatments: yearlyBaitRows }] };
  }
  if (ctx.lawn) return bundle;
  const match = singleEligibleFallbackLine(estData, serviceKeyOf, ctx.acceptedRecurringKeys);
  if (!match) return bundle;
  const money = reconciledFallbackMoney(match.line, estimate);
  if (!money) return bundle;
  const treatmentRow = buildFallbackTreatmentRow(match, money, ctx);
  return {
    ...bundle,
    frequencies: [{
      ...entry,
      perVisit: money.perApp,
      perTreatment: money.perApp,
      visitsPerYear: money.visitsPerYear,
      sameDayTreatmentTotal: money.perApp,
      perServiceTreatments: [treatmentRow],
    }],
  };
}

module.exports = {
  moneyCents,
  moneyMatches,
  pricingBundleMatchesEstimateTotals,
  openingEntryForService,
  displayedPerApplication,
  planStartSnapshotMatchesTotals,
  planRestartSnapshotMatchesTotals,
  resolveStoredPestPricingVersion,
  withReconciledFallbackPerApplication,
};
