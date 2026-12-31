/**
 * The prices a technician may change on an estimate of a customer on their route (owner 2026-12-30: "change prices and
 * discounts with a reason and a notice to you each time"): line raises, the manual discount, the setup-fee waiver and the
 * first-visit discount. A typed price only goes up; a discount lowers it (owner 2026-12-19). Every other price knob the
 * office set stays as it was saved: the technician's copy is dropped and the saved one put back.
 */
const { ENGINE_PRICE_ADJUSTMENT_KEYS, sanitizePersistedEstimateDataForDisallowedAdjustments } = require('./pricing-engine/operator-price-adjustments');
const { storedLinePriceOverridesOf, normalizeOverridesMap, resolveRecurringPerApp } = require('./pricing-engine/line-price-raises');

// Stands in for a reason the office wrote for itself. Sent back with an unchanged price, it means the saved reason.
const REASON_ON_FILE = 'Already on this estimate';
const REASON_MAX = 300;
const LABEL_MAX = 120;

const isObj = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const obj = (value) => (isObj(value) ? value : {});
const cents = (value) => Math.round((Number(value) || 0) * 100);
const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const refuse = (status, message, code) => new (require('./tech-walkup-estimates').WalkupError)(status, message, code);

// Which prices a technician may change now. One switch turns each off again.
function controls() {
  const gates = require('../config/feature-gates');
  return { raises: gates.techPriceChangesLive() && gates.estimatePriceRaiseLive(), discounts: gates.techEstimateDiscountsLive() };
}

// ── What an estimate, or a request, holds ──

const DISCOUNT_FIELDS = ['source', 'type', 'value', 'label', 'internalReason', 'presetId', 'presetKey', 'catalogName', 'catalogCategory', 'eligibility', 'eligibilityConfirmed', 'floorBreachAcknowledged', 'stack', 'warnings'];

function discountFrom(candidates, data) {
  const found = candidates.find((one) => isObj(one) && ['PERCENT', 'FIXED'].includes(one.type) && Number(one.value) > 0);
  if (!found) return null;
  // A price the office let go under the floor stays there. Only the priced result says so.
  const { storedFloorBreachAcknowledged } = require('./estimate-manual-discount-replay');
  return {
    ...Object.fromEntries(DISCOUNT_FIELDS.filter((key) => found[key] !== undefined).map((key) => [key, found[key]])),
    ...(candidates.some((one) => isObj(one) && storedFloorBreachAcknowledged(data, one)) ? { floorBreachAcknowledged: true } : {}),
  };
}

// Read as the pricing engine reads them: an older estimate holds a bare number.
function raisesFrom(raw) {
  return Object.fromEntries([...normalizeOverridesMap(raw)].map(([service, { hasRaise, rawRaise, rawPrice, reason }]) => (
    [service, { ...(hasRaise ? { raiseAmount: rawRaise } : { price: rawPrice }), reason }]
  )));
}

// A credit on one service, where this estimate holds it. One kept only with the priced result is given again: a service the
// list gives free, at whatever it now costs; any other for the dollars asked for, never more.
function creditsOf(data) {
  const lists = (from) => [from?.serviceSpecificDiscounts, from?.serviceSpecificCredits];
  const held = (all) => all.find((list) => Array.isArray(list) && list.length);
  const priced = held([data.engineResult?.summary, data.result, data.result?.totals].flatMap(lists)) || [];
  // The engine calls every credit free_service unless told otherwise, so its name alone proves nothing.
  const free = ({ service, presetKey, discountType, amount, requestedAmount }) => Boolean(presetKey) && discountType === 'free_service'
    && cents(requestedAmount ?? amount) === cents(amount)
    && (data.engineResult?.lineItems || []).some((line) => line?.service === service && line.serviceSpecificDiscountApplied === true);
  return held([data.engineRequest?.options, data.engineInputs].flatMap(lists))
    || priced.filter((credit) => Number(credit?.amount) > 0).map((credit) => {
      const { amount, requestedAmount = amount, capped: _c, capReason: _cr, serviceLineId: _s, ...rest } = credit;
      return free(credit) ? rest : { ...rest, requestedAmount };
    });
}

// What the office reviews an AI draft by. It stays flagged after a technician's save, until somebody checks it at the send.
const REVIEW_KEYS = ['lane', 'laneReasons', 'reviewNotes', 'evidence', 'constraintFlags', 'operationalNotes', 'propertyFacts', 'propertyFactsV2', 'comps', 'calibration', 'composer'];
function reviewOf({ estimatorEngine: engine }) {
  if (engine?.lane !== 'yellow') return {};
  return { estimatorEngine: Object.fromEntries(REVIEW_KEYS.filter((key) => key in engine).map((key) => [key, engine[key]])) };
}

// A new home's waiver and a returning customer's are rules, not a choice somebody made on this estimate.
function waiverFrom(data) {
  const adjustment = obj(data.operatorPriceAdjustment);
  if (adjustment.waiveSetupFee !== true || data.move || require('./returning-setup-fee-waiver').returningSetupFeeWaiverOf(data)) return null;
  return { reason: text(adjustment.internalReason, REASON_MAX) };
}

function firstVisitFrom(raw) {
  const { amount, label, internalReason } = obj(raw);
  return cents(amount) > 0 ? { amount: cents(amount) / 100, label: text(label, LABEL_MAX), reason: text(internalReason, REASON_MAX) } : null;
}

function termsOf(data = {}) {
  const adjustment = obj(data.operatorPriceAdjustment);
  return {
    raises: raisesFrom(storedLinePriceOverridesOf(data)),
    discount: discountFrom([
      data.engineRequest?.options?.manualDiscount, data.engineInputs?.manualDiscount,
      ...require('./estimate-manual-discount-replay').storedManualDiscountCandidates(data),
      { ...adjustment, source: 'agent_operator', eligibilityConfirmed: true, type: adjustment.type === 'PERCENT' ? 'PERCENT' : 'FIXED' },
    ], data),
    waiver: waiverFrom(data),
    firstVisit: firstVisitFrom(data.firstVisitDiscount),
  };
}

// The reasons already on an estimate, which a technician's page never shows.
function savedReasons(estimate) {
  const { raises, discount, waiver, firstVisit } = termsOf(require('./tech-client-estimates').dataOf(estimate));
  return [...Object.values(raises).map((raise) => raise.reason), discount?.internalReason, waiver?.reason, firstVisit?.reason].filter(Boolean);
}

// ── What a technician's request may change ──

function reasonFor(reason, what) {
  if (reason && reason !== REASON_ON_FILE) return reason;
  throw refuse(400, `Enter a reason for the ${what}.`, 'PRICE_REASON_REQUIRED');
}

const sameRaise = (a, b) => Boolean(b) && ('raiseAmount' in a) === ('raiseAmount' in b) && cents(a.raiseAmount ?? a.price) === cents(b.raiseAmount ?? b.price);

function settleRaises(posted, saved) {
  return Object.fromEntries(Object.entries(posted).map(([service, entry]) => (
    sameRaise(entry, saved[service]) ? [service, saved[service]] : [service, { ...entry, reason: reasonFor(entry.reason, 'higher price') }]
  )));
}

async function settleDiscount(database, posted, saved) {
  if (!posted) return null;
  const presetKey = posted.presetKey || null;
  const same = (other) => other && other.type === posted.type && cents(other.value) === cents(posted.value);
  // A discount that is no longer on the technician's list comes back without its key. The same amount is the same discount.
  if (same(saved) && [null, saved.presetKey].includes(presetKey)) return { ...saved, label: text(posted.label, LABEL_MAX) || saved.label };
  if (posted.type === 'PERCENT' && Number(posted.value) > 100) throw refuse(400, 'A discount cannot be more than 100%.', 'DISCOUNT_INVALID');
  const internalReason = reasonFor(text(posted.internalReason, REASON_MAX), 'discount');
  const listed = presetKey ? await require('./pricing-engine/tech-catalog-discount').resolveCatalogDiscount(database, presetKey) : null;
  if (same(listed)) return { ...listed, internalReason };
  return { source: 'legacy_custom', type: posted.type, value: Number(posted.value), label: text(posted.label, LABEL_MAX), internalReason };
}

/** The price terms a technician's request ends up with: what they changed, with its reason, and what was saved for the rest. */
async function settleTerms({ database, posted, saved }) {
  const may = controls();
  const wanted = termsOf(posted);
  const kept = termsOf(saved);
  const terms = { ...kept };
  if (may.raises) terms.raises = settleRaises(wanted.raises, kept.raises);
  if (!may.discounts) return terms;
  terms.discount = await settleDiscount(database, wanted.discount, kept.discount);
  terms.waiver = wanted.waiver && (kept.waiver || { reason: reasonFor(wanted.waiver.reason, 'setup fee') });
  if (wanted.firstVisit && cents(wanted.firstVisit.amount) === cents(kept.firstVisit?.amount)) terms.firstVisit = { ...kept.firstVisit, label: wanted.firstVisit.label };
  else terms.firstVisit = wanted.firstVisit && { ...wanted.firstVisit, reason: reasonFor(wanted.firstVisit.reason, 'first-visit discount') };
  return terms;
}

// ── Writing them on the estimate ──

// Handled above, or decided by the save itself from the saved row.
const NOT_KNOBS = new Set(['manualDiscount', 'linePriceOverrides', 'operatorPriceAdjustment', 'firstVisitDiscount', 'operatorFirstVisitDiscount', 'operatorSetupFeeWaiver', 'operatorTermiteTerms', 'setupFeeQuote', 'proposal', 'waiveSetupFee', 'waiveWaveGuardSetupFee', 'manualDiscountPreset', 'manualDiscountValue', 'firstVisitDiscountAmount']);
const KNOBS = [...Object.values(ENGINE_PRICE_ADJUSTMENT_KEYS).flat().filter((key) => !NOT_KNOBS.has(key)), 'pestProgramFloorArmed'];
// How often a business is serviced and whether a home is by the water: choices on the form, which the price filter also drops.
const CHOICES = ['commercialPestCadence', 'commercialLawnCadence', 'nearWaterManualOverride'];

function copy(keys, from, to) {
  if (!isObj(from) || !isObj(to)) return;
  for (const key of keys) if (from[key] !== undefined && from[key] !== null && from[key] !== '') to[key] = from[key];
}

function discountFields(discount) {
  if (!discount) return { manualDiscountPreset: '', manualDiscountType: 'NONE', manualDiscountValue: '', manualDiscountLabel: '', manualDiscountInternalReason: '' };
  return {
    manualDiscountPreset: discount.presetKey || '__custom__',
    manualDiscountType: discount.type,
    manualDiscountValue: String(discount.value),
    manualDiscountLabel: discount.label || '',
    manualDiscountInternalReason: discount.internalReason || '',
  };
}

// The same terms as the builder's own form fields, so a reopened estimate shows them.
function formFields({ raises, discount, waiver, firstVisit }) {
  return {
    linePriceOverrides: raises,
    ...discountFields(discount),
    waiveWaveGuardSetupFee: Boolean(waiver),
    waiveWaveGuardSetupFeeReason: waiver?.reason || '',
    firstVisitDiscountAmount: firstVisit ? String(firstVisit.amount) : '',
    firstVisitDiscountLabel: firstVisit?.label || '',
    firstVisitDiscountReason: firstVisit?.reason || '',
  };
}

/** A technician's estimate data with only the given price terms on it, and the office's other price knobs as saved. */
function withTerms(posted, saved, terms) {
  const engineRequest = obj(posted.engineRequest);
  const clean = sanitizePersistedEstimateDataForDisallowedAdjustments(structuredClone({
    engineRequest: { ...engineRequest, options: obj(engineRequest.options), profile: obj(engineRequest.profile) },
    ...(isObj(posted.inputs) ? { inputs: posted.inputs } : {}),
  }), false);
  const { options, profile } = clean.engineRequest;
  copy(CHOICES, engineRequest.profile, profile);
  copy(CHOICES, posted.inputs, clean.inputs);
  const before = obj(saved.engineRequest);
  copy(KNOBS, before.options, options);
  copy(KNOBS, before.profile, profile);
  copy(KNOBS, before.options?.palmInjection, options.palmInjection);
  copy([...KNOBS, 'exclWaive'], saved.inputs, clean.inputs);
  const credits = creditsOf(saved);
  if (credits.length) options.serviceSpecificDiscounts = credits;
  if (Object.keys(terms.raises).length) options.linePriceOverrides = terms.raises;
  if (terms.discount) options.manualDiscount = terms.discount;
  if (clean.inputs) Object.assign(clean.inputs, formFields(terms), { tierExtensionPick: saved.inputs?.tierExtensionPick || null });
  if (terms.waiver) clean.operatorPriceAdjustment = { waiveSetupFee: true, internalReason: terms.waiver.reason };
  if (terms.firstVisit) clean.firstVisitDiscount = { amount: terms.firstVisit.amount, label: terms.firstVisit.label, internalReason: terms.firstVisit.reason };
  return Object.assign(clean, reviewOf(saved));
}

// The current services the office picked for the new member level, as its own save sends them. Without them the save picks.
function memberPick(saved) {
  const pick = obj(obj(saved.inputs).tierExtensionPick);
  if (!Array.isArray(pick.offered)) return {};
  const unticked = Array.isArray(pick.unticked) ? pick.unticked : [];
  return {
    tierExtensionKeys: pick.offered.filter((key) => !unticked.includes(key)),
    tierExtensionKeptKeys: pick.offered.filter((key) => unticked.includes(key)),
  };
}

/** A technician's price preview: the request as the office's own handler takes it, with only the terms they may change. */
async function previewRequest({ database, body: raw, saved }) {
  const body = obj(raw);
  const posted = {
    engineRequest: { profile: body.profile, selectedServices: body.selectedServices, options: body.options },
    operatorPriceAdjustment: body.operatorSetupFeeWaiver,
    firstVisitDiscount: body.operatorFirstVisitDiscount,
  };
  const terms = await settleTerms({ database, posted, saved });
  const { engineRequest, operatorPriceAdjustment, firstVisitDiscount } = withTerms(posted, saved, terms);
  return {
    ...engineRequest,
    operatorSetupFeeWaiver: operatorPriceAdjustment,
    operatorFirstVisitDiscount: firstVisitDiscount,
    ...require('./pricing-engine/termite-operator-terms').operatorTermiteTermsReplay(saved),
  };
}

// ── What changed, for the reason and the notice ──

const usd = (value) => `$${(cents(value) / 100).toFixed(2)}`;
const nameOf = (service) => String(service).replace(/_/g, ' ');

// What one line costs on an estimate, in the unit a set price changes. `ours`: before a set price, `set`: one is on it.
function priceOf(data, service) {
  const install = service === 'termite_bait_installation';
  const line = (data.engineResult?.lineItems || []).find((item) => item?.service === (install ? 'termite_bait' : service));
  const row = install ? line?.installation : line;
  if (!row) return null;
  const set = row.priceRaised === true || row.priceOverridden === true;
  if (line.priceRaiseUnit === 'per_application' && !install) return { price: resolveRecurringPerApp(line), ours: line.enginePerApp, unit: ' a visit', set };
  return { price: row.price ?? row.total, ours: row.enginePrice ?? row.engineTotal, unit: install ? ' to install' : '', set };
}

function raiseChanges(before, after) {
  return [...new Set([...Object.keys(before.terms.raises), ...Object.keys(after.terms.raises)])].flatMap((service) => {
    const [was, is] = [before.terms.raises[service], after.terms.raises[service]];
    const [old, now] = [priceOf(before.data, service), priceOf(after.data, service)];
    // A set price that left with its service is not a price change, nor is one the engine never used.
    if (!now || (is ? sameRaise(is, was) || !now.set : old?.set === false)) return [];
    const from = old ? old.price : now.ours;
    return [{ text: `${nameOf(service)} ${from === undefined ? 'back' : usd(from)} to ${usd(now.price)}${now.unit}`, reason: is?.reason, removed: !is }];
  });
}

const discountText = (discount) => (discount ? `${discount.type === 'PERCENT' ? `${Number(discount.value)}%` : usd(discount.value)} off` : 'no discount');

const discountKey = (discount) => (discount ? `${discount.type}:${cents(discount.value)}` : '');

function discountChange(was, is) {
  if (discountKey(was) === discountKey(is)) return [];
  return [{ text: `${discountText(was)} to ${discountText(is)}`, reason: is?.internalReason, removed: !is }];
}

function waiverChange(was, is) {
  if (Boolean(was) === Boolean(is)) return [];
  return [{ text: is ? 'setup fee waived' : 'setup fee charged again', reason: is?.reason, removed: !is }];
}

function firstVisitChange(was, is) {
  if (cents(was?.amount) === cents(is?.amount)) return [];
  return [{ text: `first visit ${usd(was?.amount)} off to ${usd(is?.amount)} off`, reason: is?.reason, removed: !is }];
}

function changesBetween(savedBefore, savedAfter) {
  const before = { data: savedBefore, terms: termsOf(savedBefore) };
  const after = { data: savedAfter, terms: termsOf(savedAfter) };
  return [
    ...raiseChanges(before, after),
    ...discountChange(before.terms.discount, after.terms.discount),
    ...(savedAfter.move ? [] : waiverChange(before.terms.waiver, after.terms.waiver)),
    ...firstVisitChange(before.terms.firstVisit, after.terms.firstVisit),
  ];
}

function totalsText({ monthly_total: monthly, onetime_total: oneTime }) {
  return [Number(monthly) > 0 && `${usd(monthly)} a month`, Number(oneTime) > 0 && `${usd(oneTime)} one time`].filter(Boolean).join(' and ') || '$0.00';
}

/**
 * Inside the save's own transaction: every price a technician changed has a reason, and the owner's notice is written with
 * the change or neither is. `before` is the row the save started from, null for a new estimate.
 */
async function recordPriceChanges(trx, { before, estimate, technician, removalReason, dryRun }) {
  const parse = (row) => (typeof row?.estimate_data === 'string' ? JSON.parse(row.estimate_data) : obj(row?.estimate_data));
  const changes = changesBetween(parse(before), parse(estimate));
  if (!changes.length) return;
  const why = text(removalReason, REASON_MAX);
  if (changes.some((change) => change.removed) && !why) {
    const taken = changes.filter((change) => change.removed).map((change) => change.text).join(', ');
    throw refuse(409, `Why did the price change? ${taken[0].toUpperCase()}${taken.slice(1)}.`, 'PRICE_CHANGE_REASON_REQUIRED');
  }
  if (dryRun) return;
  await tellOwner(trx, { before, estimate, technician, changes: changes.map((change) => ({ ...change, reason: change.reason || why })) });
}

async function tellOwner(trx, { before, estimate, technician, changes }) {
  const { raiseAdminAlert, cutAtWord, breaksAlertRules, MAX_WHY_CHARS } = require('./admin-alert-compose');
  const { whoFor, techFirstName } = require('./tech-estimate-office-bell');
  const tech = techFirstName(technician);
  const id = String(estimate.id);
  const first = changes[0];
  const plain = `${tech} changed the price: ${first.text}${changes.length > 1 ? `, and ${changes.length - 1} more` : ''}`;
  const why = [`${plain}, “${first.reason}”.`, `${plain}.`].find((line) => line.length <= MAX_WHY_CHARS && !breaksAlertRules(line)) || cutAtWord(plain, MAX_WHY_CHARS);
  const who = await whoFor(estimate);
  await raiseAdminAlert('estimate', {
    area: 'Estimates',
    action: require('./admin-alert-names').fitAction('Estimates', who, [(name) => `check ${tech}'s price change for ${name}`]),
    why,
    severity: 'needs-you',
    link: `/admin/estimates?estimateId=${encodeURIComponent(id)}`,
    subject: { type: 'estimate', id },
    doneWhen: 'admin_reviewed',
    who: 'person',
  }, {
    bell: true,
    trx,
    dedupeKey: `tech-price-change:${id}:${require('./admin-estimate-persistence').estimateEditVersion(estimate).slice(0, 16)}`,
    detail: [
      ...changes.map((change) => `${change.text[0].toUpperCase()}${change.text.slice(1)}. Reason: ${change.reason}`),
      `The estimate is now ${totalsText(estimate)}.${before ? ` It was ${totalsText(before)}.` : ''}`,
    ].join('\n'),
    metadata: { estimateId: id, customerId: estimate.customer_id || null, technicianId: technician.id },
  });
}

module.exports = { REASON_ON_FILE, controls, termsOf, savedReasons, formFields, settleTerms, withTerms, memberPick, previewRequest, changesBetween, recordPriceChanges };
