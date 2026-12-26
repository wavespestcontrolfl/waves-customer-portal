// client/src/lib/fast-complete-voice-plan.js
//
// Fast Complete voice fill, the apply half for the pest re-service sheet: turns
// the server's validated fill (products, visit, customerNote, officeNote,
// unclear) into the taps the sheet would otherwise need, as a PLAN the sheet
// applies through its own state setters. Pure: no state, no requests.
//
// Rules (owner 2026-10-02):
//  - the fill only ADDS or SETS EMPTY fields. A value the tech already set is
//    kept, and the difference becomes a Check ("You entered A; heard B");
//  - an amount is set only in a unit the row offers; else it stays as it is
//    and a Check asks for it. "Same as last time" fills only a last-time
//    amount the sheet really has (the house mix's own amount, or a picked
//    product's usual amount); else a Check;
//  - the activity level is ignored when the sheet shows none;
//  - every Check that points at a field clears itself when the tech changes
//    that field (unresolvedChecks), and the rest are dismissed by hand;
//  - one tap per product, and visit taps too (owner 2026-10-02): every product
//    row and visit value the fill sets starts UNCONFIRMED (`confirms`, shown
//    with its "Heard" words) until the tech taps ✓ or changes it, and
//    Complete waits on them like a Check;
//  - a How the tech tapped themselves (form.methodPicked) is never replaced,
//    even when it is the default way.
import { houseMixKey } from './fast-complete-dosage';
import { inUsageUnit } from './lawn-sheet-rows';
import { UNIT_CHOICES, amountText, hasAmount, usualAmountFor } from './fast-complete-products';
import { submittedAmount } from './measure-units';

// The plain-English reason for each code the server's `unclear` items carry.
const REASON_TEXT = {
  ambiguous_product: 'it could be more than one product',
  unknown_product: 'it is not a product on this list',
  not_on_sheet: 'it is not on this sheet',
  not_heard: 'it did not match your words',
  product_not_heard: 'the product name was not clear',
  duplicate_product: 'it was mentioned twice',
  negated_product: 'you said you did not use it',
  too_many_products: 'too many products at once',
  unclear_amount: 'the amount was not clear',
  amount_invalid: 'the amount was not a usable number',
  amount_not_spoken: 'no amount was said for it',
  carrier_volume: 'that sounds like the size of the mix, not an amount of the product',
  unclear_unit: 'that unit is not one this product uses',
  bad_unit: 'that unit is not one this product uses',
  unit_not_heard: 'the unit did not match your words',
  method_not_heard: 'how it went down was not clear',
  same_as_last_not_heard: 'it was not clear that you meant the same as last time',
  linear_ft_not_heard: 'the linear feet were not clear',
  value_not_heard: 'it was not clear which choice you meant',
  other_pest_unnamed: 'the other pest was not named',
  unclear_other: 'I could not tell what this meant',
  product_said_not_filled: 'you named it, but it was not filled in',
  amount_said_not_filled: 'you said an amount, but it was not filled in',
  visit_said_not_filled: 'you said it, but it was not filled in',
  office_said_not_filled: 'you said it for the office, but it is not in the office note',
  note_not_heard: 'those were not your words, so it was left out of the note',
  note_audience_unclear: 'it may have been for the office, so it was left out of the customer note',
  note_safety_claim: 'safety wording cannot go on the customer report',
  note_company_name: 'the company is Waves Pest Control',
  note_over_cap: 'the note was too long for this line',
};
const FALLBACK_REASON = 'I could not match it to a choice';

export function plainReason(reason) {
  const code = String(reason || '').trim();
  if (REASON_TEXT[code]) return REASON_TEXT[code];
  // Already words (not a code): show as is.
  return code.includes(' ') ? code : FALLBACK_REASON;
}

const words = (value) => String(value || '').replace(/_/g, ' ');
const quoted = (heard) => `“${heard}”`;
const rowAmount = (row) => ({ amount: row.totalAmount, unit: row.amountUnit });
const offers = (row, unit) => (UNIT_CHOICES[row.dimension] || []).some((choice) => choice.value === unit);
const textOf = (a) => amountText(a.amount, a.unit);

function sameAmount(a, b) {
  const x = submittedAmount(a.amount, a.unit);
  const y = submittedAmount(b.amount, b.unit);
  return x.amountUnit === y.amountUnit && Math.abs(Number(x.totalAmount) - Number(y.totalAmount)) < 1e-6;
}

// ── Checks that watch a field ─────────────────────────────────────────────
// A Check about a field records that field's value when it was raised; the
// tech changing it (to anything) is the fix.
const WATCHERS = {
  row: (row) => (row ? `${row.totalAmount ?? ''}|${row.amountUnit}|${row.active}|${row.methodInput ?? ''}` : 'gone'),
  amount: (row) => (row ? `${row.totalAmount ?? ''}|${row.amountUnit}` : 'gone'),
  active: (row) => (row ? String(row.active) : 'gone'),
  rowMethod: (row) => (row ? String(row.methodInput ?? '') : 'gone'),
};

export function watchValue(watch, rowsByKey, form) {
  const [kind, key] = watch.split(':');
  if (kind === 'form') {
    const value = form[key];
    return value instanceof Set ? [...value].sort().join(',') : String(value ?? '');
  }
  return WATCHERS[kind](rowsByKey.get(key));
}

// ── Checks the product list already answers ───────────────────────────────
// "A non-repellent solution" describes a spray and names none, and "this surfactant" is the one on the list (owner
// 2026-12-26): neither is asked about once the list has it. Any other word ("the pink stuff") is still asked about.
const POINTING_WORDS = 'a|an|another|the|this|that|some|our|my|of|other|same';
const SPRAY_WORDS = 'non|repellent|nonrepellent|solution|spray|mix|mixture|product|products|treatment|liquid|chemical|chemicals|material|application';
const DESCRIBED_SPRAY_RE = new RegExp(`^(?:(?:${POINTING_WORDS}) )*(?:${SPRAY_WORDS})(?: (?:${POINTING_WORDS}|${SPRAY_WORDS}))*$`);
const DESCRIBED_SURFACTANT_RE = new RegExp(`^(?:(?:${POINTING_WORDS}|non|ionic|nonionic) )*surfactant(?: (?:solution|mix|product))?$`);
const DESCRIPTION_REASONS = new Set(['unknown_product', 'ambiguous_product', 'product_said_not_filled']);
const isSurfactant = (row) => /surfactant/i.test(row.name || '');

function unclearCheck({ heard, reason }) {
  const check = { text: `Heard ${quoted(heard || '…')} — ${plainReason(reason)}.` };
  if (!DESCRIPTION_REASONS.has(reason)) return check;
  const said = String(heard || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join(' ');
  if (DESCRIBED_SURFACTANT_RE.test(said)) return { ...check, describes: 'surfactant' };
  return DESCRIBED_SPRAY_RE.test(said) ? { ...check, describes: 'spray' } : check;
}

/** Whether what a Check describes is on the list now. The surfactant is no spray of its own; rodent bait is another visit's. */
export function answeredByList(check, rows) {
  if (!check.describes) return false;
  return rows.some((row) => row.active !== false && !row.forBaitVisit && isSurfactant(row) === (check.describes === 'surfactant'));
}

/** The Checks still open: those the list does not answer, and not about a field the tech has since changed. */
export function unresolvedChecks(checks, rows, form) {
  const rowsByKey = new Map(rows.map((row) => [String(row.productId), row]));
  const open = checks.filter((check) => !answeredByList(check, rows)).filter((check) => !check.watch || watchValue(check.watch, rowsByKey, form) === check.baseline);
  return open.length === checks.length ? checks : open;
}

// ── The plan under construction ───────────────────────────────────────────
function newPlan({ rows, form, ctx, ops }) {
  const keyed = (list, key) => new Map(list.map((item) => [String(item[key]), item]));
  return {
    ops,
    ratingAllowed: ctx.rating?.allowed === true,
    rows: keyed(rows, 'productId'),
    initial: keyed(ctx.rows || [], 'productId'),
    catalog: keyed(ctx.products || [], 'id'),
    common: keyed(ctx.commonProducts || [], 'productId'),
    form: { ...form },
    newKeys: new Set(),
    patches: {},
    formPatch: {},
    heard: { products: {}, visit: '' },
    checks: [],
    confirms: [],
    sprayHints: [],
  };
}

function addCheck(plan, text, watch = null) {
  plan.checks.push(watch ? { text, watch } : { text });
}

function patchRow(plan, key, patch) {
  plan.rows.set(key, { ...plan.rows.get(key), ...patch });
  if (!plan.newKeys.has(key)) plan.patches[key] = { ...plan.patches[key], ...patch };
}

function setField(plan, field, value) {
  plan.form[field] = value;
  plan.formPatch[field] = value;
}

// ── Products ──────────────────────────────────────────────────────────────
// What "same as last time" means on this sheet: the house mix's own amount, or
// a picked product's usual amount on these visits. null when it has none.
function lastTimeAmount(plan, key, row) {
  const initial = plan.initial.get(key);
  if (initial) return hasAmount(initial) ? { amount: Number(initial.totalAmount), unit: initial.amountUnit } : null;
  const usual = usualAmountFor(row.product, plan.common.get(key));
  return usual && offers(row, usual.unit) ? usual : null;
}

// The tech's own entry: an amount that is not the house mix's starting one.
function amountIsTechs(plan, key, row) {
  // typed (or confirmed) by the tech, even when it equals the starting amount
  if (row.amountPicked) return true;
  const initial = plan.initial.get(key);
  return !(initial && hasAmount(initial) && sameAmount(rowAmount(row), rowAmount(initial)));
}

// The amount this product was given, and whether the tech said it as a number.
function wantedAmount(plan, key, row, p) {
  if (p.amount != null && p.unit) return offers(row, p.unit) ? { amount: p.amount, unit: p.unit } : null;
  return lastTimeAmount(plan, key, row);
}

// An amount that was said is not the one worked out for the home: that one's gallons and rate go with it.
const NOT_SIZED = { rateInput: null, rateMethod: null, rateUnitOverride: null, rateAutoSized: false, plannedGallons: null, sprayedGallons: '', gallonsOther: false };

// An amount typed on a spray is no longer what its gallons came to, so it goes without them and without a rate; the gallons can still
// be tapped after it.
export const typedPatch = (row, totalAmount) => ({ ...NOT_SIZED, rateInput: '', tapGallons: Boolean(houseMixKey(row.name)), amountTyped: totalAmount !== '', totalAmount });

function applyAmount(plan, key, p) {
  const saidNumber = p.amount != null && p.unit;
  if (!saidNumber && !p.sameAsLast) return;
  const row = plan.rows.get(key);
  const want = wantedAmount(plan, key, row, p);
  if (!want) {
    addCheck(plan, `Heard ${quoted(p.heard)} — enter the amount for ${row.name}.`, `amount:${key}`);
    return;
  }
  const current = rowAmount(row);
  if (hasAmount(row) && sameAmount(current, want)) return;
  if (hasAmount(row) && amountIsTechs(plan, key, row)) {
    addCheck(plan, `You entered ${textOf(current)}; heard ${textOf(want)} for ${row.name}.`, `amount:${key}`);
    return;
  }
  patchRow(plan, key, { totalAmount: String(want.amount), amountUnit: want.unit, ...(saidNumber && row.rateAutoSized && NOT_SIZED) });
}

// A product's method: a spray on a row that follows the How row is a hint for
// the visit's How; any other way goes to an added product's own method (the
// only place the sheet lets the tech set it).
function applyProductMethod(plan, key, p) {
  const { ops } = plan;
  const row = plan.rows.get(key);
  if (!p.method) return;
  // A spray on a row that follows How is a hint even when it matches How now:
  // the visit's How is settled after every product (planVisitMethod).
  if (ops.followsVisitMethod(row) && ops.sprayMethods.has(p.method)) {
    plan.sprayHints.push({ method: p.method, heard: p.heard, name: row.name });
    return;
  }
  if (ops.rowMethod(row, plan.form.method) === p.method) return;
  if (!row.added) {
    addCheck(plan, `Heard ${quoted(p.heard)} — ${row.name} has no way to set that; check how it went down.`);
    return;
  }
  // the tech's own pick, including the row's standard way (methodPicked)
  if (row.methodInput || row.methodPicked) {
    addCheck(plan, `You picked ${words(ops.rowMethod(row, plan.form.method))}; heard ${words(p.method)} for ${row.name}.`, `rowMethod:${key}`);
    return;
  }
  const standard = ops.sprayMethods.has(row.catalogMethod) ? plan.form.method : row.catalogMethod;
  patchRow(plan, key, { methodInput: p.method === standard ? null : p.method, rateInput: null });
}

// The row for a product: the one on the sheet, or the catalog product added
// the way "+ Other product" adds it. null (with a Check) when it is neither.
function rowFor(plan, key, p) {
  if (plan.rows.has(key)) return plan.rows.get(key);
  const product = plan.catalog.get(key);
  if (!product) {
    addCheck(plan, `Heard ${quoted(p.heard)} — that product is not on this list.`);
    return null;
  }
  plan.rows.set(key, plan.ops.makeRow(product, { common: plan.common.get(key), visitMethod: plan.form.method }));
  plan.newKeys.add(key);
  return plan.rows.get(key);
}

function planProduct(plan, p) {
  const key = String(p.productId);
  const row = rowFor(plan, key, p);
  if (!row) return;
  plan.heard.products[key] = p.heard;
  // A product still waiting for its first tap was never turned off, and one the technician added and took off comes back when it is
  // said again, as it would from the search.
  if (!row.active && row.waiting) patchRow(plan, key, { active: true, waiting: false });
  else if (!row.active && row.added) patchRow(plan, key, { active: true, totalAmount: '', amountPicked: false, sprayedGallons: '', gallonsOther: false });
  else if (!row.active) {
    addCheck(plan, `You turned off ${row.name}; heard ${quoted(p.heard)}.`, `active:${key}`);
    return;
  }
  applyAmount(plan, key, p);
  applyProductMethod(plan, key, p);
}

// ── The visit ─────────────────────────────────────────────────────────────
function addToSet(plan, field, values, allowed, heard) {
  const known = values.filter((value) => allowed.includes(value));
  for (const value of values.filter((v) => !known.includes(v))) {
    addCheck(plan, `Heard ${quoted(heard || value)} — ${value} is not a choice on this sheet.`);
  }
  const fresh = known.filter((value) => !plan.form[field].has(value));
  if (fresh.length) setField(plan, field, new Set([...plan.form[field], ...fresh]));
}

// A single-value field: set when empty, left alone when it already says the
// same, a Check when the tech has a different value.
function setOrCheck(plan, { field, want, same, label }) {
  const current = plan.form[field];
  if (!String(current).trim()) {
    setField(plan, field, want);
  } else if (!same(current, want)) {
    addCheck(plan, `You ${label.verb} ${label.show(current)}; heard ${label.show(want)}.`, `form:${field}`);
  }
}

const sameText = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
const sameNumber = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-6;
const titled = (value) => {
  const text = words(value);
  return text.charAt(0).toUpperCase() + text.slice(1);
};

function planVisitMethod(plan, visit) {
  const hints = plan.sprayHints;
  const wanted = visit.method || hints[0]?.method || '';
  if (!wanted) return;
  const current = plan.form.method;
  if (current === wanted) {
    // already how it is
  } else if (current === plan.ops.defaultMethod && !plan.form.methodPicked) {
    setField(plan, 'method', wanted);
  } else {
    addCheck(plan, `You tapped ${titled(current)}; heard ${titled(wanted)}.`, 'form:method');
  }
  for (const hint of hints.filter((h) => h.method !== wanted)) {
    addCheck(plan, `Heard ${quoted(hint.heard)} — ${hint.name} went down a different way from the How row.`, 'form:method');
  }
}

function planVisitFields(plan, visit) {
  const { ops } = plan;
  addToSet(plan, 'pests', visit.pests || [], ops.pests, visit.heard);
  addToSet(plan, 'areas', visit.areas || [], ops.areas, visit.heard);
  if (visit.otherPest && plan.form.pests.has('Other')) {
    setOrCheck(plan, { field: 'otherPest', want: visit.otherPest, same: sameText, label: { verb: 'named', show: (v) => quoted(v) } });
  }
  if (visit.linearFt != null) {
    setOrCheck(plan, { field: 'linearFt', want: String(visit.linearFt), same: sameNumber, label: { verb: 'entered', show: (v) => `${v} ft` } });
  }
  if (plan.ratingAllowed && ops.activityValues.includes(visit.activity)) {
    setOrCheck(plan, { field: 'activity', want: visit.activity, same: (a, b) => a === b, label: { verb: 'tapped', show: titled } });
  }
}

function planVisit(plan, visit) {
  const safe = visit && typeof visit === 'object' ? visit : {};
  planVisitFields(plan, safe);
  planVisitMethod(plan, safe);
  if (safe.heard) plan.heard.visit = safe.heard;
}

// ── Confirm taps ──────────────────────────────────────────────────────────
// What the fill SET (a row added or changed, a visit field filled) is a
// suggestion until the tech confirms it. A value the tech had already set and
// the fill left alone needs nothing.
const VISIT_LABELS = { pests: 'Pests', areas: 'Where', otherPest: 'Other pest', linearFt: 'Linear feet', activity: 'Activity', method: 'How' };
function visitValueText(field, value) {
  if (value instanceof Set) return [...value].join(', ');
  if (field === 'linearFt') return `${value} ft`;
  return titled(value);
}
function addConfirms(plan) {
  for (const key of new Set([...plan.newKeys, ...Object.keys(plan.patches)])) {
    const row = plan.rows.get(key);
    if (!row) continue;
    const amount = hasAmount(row) ? ` — ${textOf(rowAmount(row))}` : '';
    // a way the fill set on the row is part of what the tech confirms
    const setWay = plan.newKeys.has(key) ? row.methodInput : plan.patches[key]?.methodInput;
    const way = setWay ? ` · ${titled(setWay)}` : '';
    plan.confirms.push({ text: `${row.name}${amount}${way}`, heard: plan.heard.products[key] || '', watch: `row:${key}` });
  }
  for (const field of Object.keys(plan.formPatch)) {
    plan.confirms.push({ text: `${VISIT_LABELS[field] || titled(field)}: ${visitValueText(field, plan.formPatch[field])}`, heard: plan.heard.visit, watch: `form:${field}` });
  }
}

/**
 * The taps a fill makes, as a plan:
 *   added      rows to add (a product not yet on the sheet)
 *   patches    { [productId]: patch } for rows already there
 *   formPatch  the visit fields to set (`method` is applied through the How tap)
 *   customerNote / officeNote  text to append to each note
 *   heard      { products: { [productId]: words }, visit: words }
 *   checks     [{ text, watch?, baseline? }] to show as Check chips
 *   confirms   [{ text, heard, watch, baseline }] what the fill set, each held
 *              unconfirmed until the tech taps ✓ or changes it
 * `rows` and `form` are the sheet's state right now; `ctx` its loaded context;
 * `ops` the sheet's own row rules (see FastCompleteSheet.jsx VOICE_SHEET_OPS).
 */
export function planVoiceFill({ fill, rows, form, ctx, ops }) {
  const plan = newPlan({ rows, form, ctx, ops });
  for (const item of Array.isArray(fill?.unclear) ? fill.unclear : []) {
    plan.checks.push(unclearCheck(item));
  }
  for (const p of Array.isArray(fill?.products) ? fill.products : []) planProduct(plan, p);
  planVisit(plan, fill?.visit);
  addConfirms(plan);
  plan.checks = plan.checks.filter((check) => !answeredByList(check, [...plan.rows.values()]));
  for (const check of [...plan.checks, ...plan.confirms]) {
    if (check.watch) check.baseline = watchValue(check.watch, plan.rows, plan.form);
  }
  return {
    added: [...plan.newKeys].map((key) => plan.rows.get(key)),
    patches: plan.patches,
    formPatch: plan.formPatch,
    customerNote: String(fill?.customerNote || '').trim(),
    officeNote: String(fill?.officeNote || '').trim(),
    heard: plan.heard,
    checks: plan.checks,
    confirms: plan.confirms,
  };
}

// ── The lawn re-service sheet ─────────────────────────────────────────────
// Its rows differ from the pest sheet's: a suggestion tile is off until tapped,
// every row picks its own way (none follows a How row), and an amount starts only
// from what the last visit recorded (`fromLast`). The same rules apply: the fill
// only turns on, adds or sets what the tech has not set; a value the tech set is
// kept and the difference is a Check; everything the fill sets waits on a ✓.

/** What a lawn row's confirm or Check watches: the tech changing any of it answers it. */
export const lawnRowWatch = (row) => (row ? `${row.totalAmount ?? ''}|${row.amountUnit}|${row.active}|${row.method ?? ''}` : 'gone');

function lawnAmountPatch(row, p, techsRow, checks, key) {
  if (p.amount == null || !p.unit) {
    // "Same as last time" is the amount the tile already shows from last time.
    if (p.sameAsLast && !(hasAmount(row) && row.fromLast)) checks.push({ text: `Heard ${quoted(p.heard)} — enter the amount for ${row.name}.`, watch: key });
    return {};
  }
  if (!offers(row, p.unit)) {
    checks.push({ text: `Heard ${quoted(p.heard)} — enter the amount for ${row.name}.`, watch: key });
    return {};
  }
  // Heard in ounces, shown in the one unit the product is used in.
  const want = rowAmount(inUsageUnit({ ...row, totalAmount: p.amount, amountUnit: p.unit }));
  if (hasAmount(row) && sameAmount(rowAmount(row), want)) return {};
  // An amount on a row the tech turned on and typed is the tech's own (planned/last-visit defaults can be updated by voice).
  if (techsRow && hasAmount(row) && !row.fromLast && !row.fromPlan) {
    checks.push({ text: `You entered ${textOf(rowAmount(row))}; heard ${textOf(want)} for ${row.name}.`, watch: key });
    return {};
  }
  return { totalAmount: String(want.amount), amountUnit: want.unit, fromLast: false };
}

function lawnWayPatch(row, p, techsRow, methods, checks, key) {
  if (!p.method || !methods.includes(p.method) || row.method === p.method) return {};
  if (techsRow && row.method) {
    checks.push({ text: `You picked ${words(row.method)}; heard ${words(p.method)} for ${row.name}.`, watch: key });
    return {};
  }
  return { method: p.method };
}

/**
 * The taps a products read makes on the lawn re-service sheet:
 *   added     rows to add (a catalog product not yet on the sheet), each on
 *   patches   { [productId]: patch } for rows already there (a tile turned on,
 *             an amount, a way)
 *   heard     { [productId]: words }
 *   checks    [{ text, watch? }]   confirms  [{ text, heard, watch }]
 * `watch` is a product id; the sheet's hook holds each against lawnRowWatch.
 * `rows` are the sheet's rows now; `catalog` its products; `methods` the way
 * values it offers; `makeRow(product)` builds a row the way "+ Other product" does.
 */
export function planLawnVoiceFill({ fill, rows, catalog, methods, makeRow }) {
  const byKey = new Map(rows.map((row) => [String(row.productId), row]));
  const products = new Map((catalog || []).map((product) => [String(product.id), product]));
  const plan = { added: [], patches: {}, heard: {}, checks: [], confirms: [] };
  for (const item of Array.isArray(fill?.unclear) ? fill.unclear : []) {
    plan.checks.push(unclearCheck(item));
  }
  for (const p of Array.isArray(fill?.products) ? fill.products : []) {
    const key = String(p.productId);
    const existing = byKey.get(key);
    const product = products.get(key);
    if (!existing && !product) {
      plan.checks.push({ text: `Heard ${quoted(p.heard)} — that product is not on this list.` });
      continue;
    }
    const row = existing || makeRow(product);
    // A row already on is the tech's: what it holds is kept (Regular Lawn rows omit `active` and are always on).
    const techsRow = !!existing && existing.active !== false;
    plan.heard[key] = p.heard;
    const patch = {
      ...lawnAmountPatch(row, p, techsRow, plan.checks, key),
      ...lawnWayPatch(row, p, techsRow, methods, plan.checks, key),
      ...(row.active === false ? { active: true } : {}),
    };
    // A row already on that the read leaves as it is needs nothing. A product
    // not yet on the sheet is added even with nothing said for it: the sheet
    // then asks for its amount and way.
    if (existing && !Object.keys(patch).length) continue;
    const filled = { ...row, ...patch };
    if (existing) plan.patches[key] = patch;
    else plan.added.push(filled);
    byKey.set(key, filled);
    const amount = hasAmount(filled) ? ` — ${textOf(rowAmount(filled))}` : '';
    const way = patch.method ? ` · ${titled(patch.method)}` : '';
    plan.confirms.push({ text: `${filled.name}${amount}${way}`, heard: p.heard, watch: key });
  }
  plan.checks = plan.checks.filter((check) => !answeredByList(check, [...byKey.values()]));
  return plan;
}
