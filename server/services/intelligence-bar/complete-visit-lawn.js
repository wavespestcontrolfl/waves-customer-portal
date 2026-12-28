/**
 * Intelligence Bar — regular lawn visits for complete_visit
 * server/services/intelligence-bar/complete-visit-lawn.js
 *
 * Owner "Yes" 2026-12-28, dark behind GATE_IB_COMPLETE_LAWN. "Everything as planned" takes the products and amounts the lawn
 * sheet opens with (lawn-fast-complete.js); what he names replaces or joins them. The front yard photo is read when it arrives
 * (lawn-front-photo.js) and its findings are confirmed with the card. A spot spray has no planned amount, as on the sheet: he
 * says it. New sod and the May insect check stay on the sheet. The body is the sheet's own (FastCompleteLawnSheet.jsx completionBody).
 */
const db = require('../../models/db');
const RATE_UNITS = require('../../../shared/rate-units.json');
const { normalizeApplicationMethod } = require('../../../shared/application-method.cjs');
const { dateOnlyString } = require('../../utils/date-only');
const { NOTHING_MORE, LAWN_RESERVICE, shortSheetContext, matchProduct } = require('./complete-visit-lines');

const WHOLE_YARD = 'Front yard, Back yard, Side yards'; // LAWN_DEFAULT_AREAS on the sheet
const sameId = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const plannedFor = (ctx, id) => ctx.planned.find((item) => sameId(item.productId, id));
const methodOf = (item) => normalizeApplicationMethod(item?.applicationMethod);
const needsSqft = LAWN_RESERVICE.needsSqft;

// The visit's lawn size with the version the completion checks it against, as the sheet reads it. None on file = none is sent.
async function lawnArea(id) {
  const Areas = require('../property-service-areas');
  if (!Areas.propertyServiceAreasEnabled()) return null;
  const { propertyId, version, areas } = await Areas.readAreaMeasurements({ serviceId: id }, { techRole: 'admin' });
  const treatedSqft = Number(areas.lawn?.sqft);
  return treatedSqft > 0 ? { propertyId, version, kind: 'lawn', treatedSqft } : null;
}

const onItsSheet = (ctx) => ctx.visitType !== 'recurring' || !!ctx.newSod || !!ctx.plannedProducts.tetrinoScout || !!ctx.assessment.unusableReason;

async function lawnContext(id) {
  const ctx = await shortSheetContext(id, (visit) => require('../lawn-fast-complete').buildLawnFastContext(visit, { sodAware: true }));
  if (ctx.eligible !== true) return ctx;
  // A read that failed could hide a product, a hold or the photo.
  if (ctx.readFailures.length || ctx.plannedProductsUnavailable) return { ...ctx, catalogLoadFailed: true };
  if (onItsSheet(ctx)) return { ...ctx, eligible: false };
  const [products, area, photo] = await Promise.all([
    require('../pest-recap').loadRecapCatalogProducts(db),
    lawnArea(id),
    require('../lawn-front-photo').photoOf(id, ctx.assessment),
  ]);
  // Another plan's list is not "the plan".
  const planned = (ctx.plannedProducts.source === 'plan' ? ctx.plannedProducts.items : []).filter((item, i, all) => all.findIndex((other) => sameId(other.productId, item.productId)) === i);
  return { ...ctx, products, area, photo, planned };
}

// What the sheet decides from limits, heat or the photo is decided there: it hides or swaps these products.
function heldToday(row, { plannedProducts: plan, planned }) {
  if (planned.some((item) => sameId(item.productId, row.id))) return null;
  const open = plan.weedMix?.mode === 'lead' ? plan.weedMix.productIds : [];
  const decided = [plan.group11HeldProductIds, plan.takeAllProductIds, plan.weedMix?.groupProductIds, plan.chinch?.rungIds].flatMap((ids) => ids || []);
  return decided.some((id) => sameId(id, row.id)) && !open.some((id) => sameId(id, row.id)) ? `${row.name} has a limit to check first.` : null;
}

// A named product he said no way or size for: the plan's, else the whole lawn.
function fill(said, ctx) {
  const { row } = matchProduct(said.name, ctx.products);
  const item = row && plannedFor(ctx, row.id);
  const method = said.method || methodOf(item);
  return { ...said, method, sqft: said.sqft ?? ((method === methodOf(item) && item?.treatedSqft) || ctx.area?.treatedSqft) };
}

function saidIds(names, ctx) {
  return names.map((name) => matchProduct(name, ctx.products).row?.id).filter(Boolean);
}

const notUsedNames = (input) => (Array.isArray(input.lawn?.not_used) ? input.lawn.not_used : []);

function plannedUsed(input, { ctx, named }, missing) {
  const mix = named.filter((product) => product.unit === 'gal').map((product) => `how many ounces of ${product.name} went in, not the gallons of mix`);
  missing.push(...mix);
  if (input.lawn?.as_planned !== true) return [];
  const other = [...saidIds(named.map((product) => product.name), ctx), ...saidIds(notUsedNames(input), ctx)];
  return ctx.planned.filter((item) => !other.some((id) => sameId(id, item.productId))).map((item) => ({ name: item.name, planned: item }));
}

// A planned product at the plan's amount. Undefined for one he named, null while something is still to be said.
function plannedProduct(row, { planned: item }, { ctx }, missing) {
  if (!item) return undefined;
  const Voice = require('../fast-complete-voice-fill');
  const method = methodOf(item);
  const unit = Voice.sheetUnit(item.amountUnit, Voice.productMeasure(row));
  const sqft = needsSqft(row, method) ? item.treatedSqft || ctx.area?.treatedSqft : null;
  // Under the spot rules the plan only guesses how much of the lawn has spots.
  const unknown = [
    [!unit || !(item.amount > 0) || (ctx.spotRules && method === 'spot_treatment'), `how much ${row.name}`],
    [!method, `how ${row.name} was applied`],
    [needsSqft(row, method) && !sqft, `how many square feet got ${row.name}`],
  ].filter(([is]) => is).map(([, words]) => words);
  missing.push(...unknown);
  return unknown.length ? null : { row, amount: Number(item.amount), unit, method, asPlanned: true, ...(sqft ? { sqft } : {}) };
}

function lawnWork(input, ctx, missing) {
  if (ctx.photo.asks) missing.push(ctx.photo.asks);
  const asPlanned = input.lawn?.as_planned === true;
  const off = saidIds(notUsedNames(input), ctx).filter((id) => plannedFor(ctx, id));
  if (off.length < notUsedNames(input).length) missing.push('which planned product was not used');
  const named = saidIds((input.products || []).map((product) => product?.name), ctx);
  const has = (ids, item) => ids.some((id) => sameId(id, item.productId));
  const skipped = ctx.planned.filter((item) => has(off, item) || (!asPlanned && !has(named, item)));
  return { skipped: skipped.map((item) => ({ productId: String(item.productId).toLowerCase(), productName: String(item.name).trim().slice(0, 180) })), seen: ctx.photo.seen };
}

const workWords = ({ skipped, seen }) => [
  skipped.length && `Planned but not used: ${skipped.map((item) => item.productName).join(', ')}`,
  seen ? `The front yard photo shows ${seen.length ? seen.join(', ') : 'no major problem'}` : 'The lawn photos were confirmed on the lawn sheet',
].filter(Boolean);

const rateUnit = (unit) => {
  const spelled = String(unit || '').trim().toLowerCase().replace(/\s+/g, '_');
  return RATE_UNITS.includes(spelled) ? spelled : null;
};

function onProduct({ row, asPlanned }, { ctx }) {
  const item = plannedFor(ctx, row.id);
  const unit = asPlanned && item.ratePer1000 > 0 && rateUnit(item.rateUnit);
  return { applicationArea: item ? WHOLE_YARD : '', ...(unit ? { rate: Number(item.ratePer1000), rateUnit: unit } : {}) };
}

const andList = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]);

const LAWN = {
  ...NOTHING_MORE,
  serviceLine: 'lawn',
  keys: { has: (key) => require('../service-report/lawn-program-line').isRecurringLawnPlanKey(key) },
  methods: LAWN_RESERVICE.methods,
  areas: [],
  brief: true,
  read: lawnContext,
  needsSqft,
  sizeHint: () => '',
  refuses: heldToday,
  fill,
  planRow: ({ planned }, ctx) => ({ row: ctx.products.find((row) => sameId(row.id, planned.productId)) || null, options: [] }),
  mixed: plannedUsed,
  mixOf: plannedProduct,
  work: lawnWork,
  workWords,
  onProduct,
  // Without words of his own it claims only what the card lists.
  report: (said, products) => said || (products.length ? `We treated your lawn today with ${andList(products.map(({ row }) => row.name))}.` : ''),
  body: ({ ctx, work }) => ({
    expectedVisit: { ...ctx.service, scheduledDate: dateOnlyString(ctx.service.scheduledDate) },
    lawnFast: { visitType: ctx.visitType },
    lawnAssessmentId: ctx.photo.id,
    ...(work.skipped.length ? { lawnProtocolCompletion: { skippedProducts: work.skipped } } : {}),
    ...(ctx.area ? { propertyServiceArea: ctx.area } : {}),
    includePayLink: true, requestReview: true, reviewTiming: 'auto',
  }),
};

module.exports = { LAWN };
