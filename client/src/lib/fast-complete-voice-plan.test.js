// Voice fill's plan (lib/fast-complete-voice-plan.js): which taps a fill makes,
// which it leaves alone, and which become Checks. Pure, so each rule is pinned
// on its own; the sheet wiring is in FastCompleteSheet.voice-fill.test.jsx.
import { describe, expect, test } from 'vitest';
import { plainReason, planLawnVoiceFill, planVoiceFill, takenBack, unresolvedChecks } from './fast-complete-voice-plan';

const SPRAY = new Set(['spot_treatment', 'perimeter_spray']);
const row = (id, over = {}) => ({
  productId: id, name: `Product ${id}`, product: { id, name: `Product ${id}` }, dimension: 'liquid', catalogMethod: 'spot_treatment',
  totalAmount: '', amountUnit: 'fl_oz', active: true, added: true, methodInput: null, rateInput: null, ...over,
});
const houseRow = (id, over = {}) => row(id, { added: false, totalAmount: 4, amountUnit: 'fl_oz', ...over });
const rowMethod = (r, visitMethod) => r.methodInput || (SPRAY.has(r.catalogMethod) ? visitMethod : r.catalogMethod);

const OPS = {
  makeRow: (product, { common, visitMethod }) => row(product.id, { product, name: product.name, common, visitMethod }),
  rowMethod,
  followsVisitMethod: (r) => !r.methodInput && SPRAY.has(r.catalogMethod),
  sprayMethods: SPRAY,
  defaultMethod: 'spot_treatment',
  pests: ['Ants', 'Roaches', 'Fleas', 'Other'],
  areas: ['Inside', 'Outside', 'Garage'],
  activityValues: ['none', 'light', 'moderate', 'heavy'],
};
const FORM = { pests: new Set(), otherPest: '', areas: new Set(), method: 'spot_treatment', linearFt: '', activity: '', note: '' };
const CATALOG = [{ id: 'a', name: 'Product a' }, { id: 'b', name: 'Product b' }, { id: 'c', name: 'Product c' }];
const NO_VISIT = { pests: [], otherPest: '', areas: [], method: '', linearFt: null, activity: '', heard: '' };
const product = (productId, over = {}) => ({ productId, amount: null, unit: '', sameAsLast: false, method: '', heard: `heard ${productId}`, ...over });

function plan({ products = [], visit = NO_VISIT, rows = [houseRow('a')], form = FORM, ctx = {}, unclear = [], filled = {}, ...fill } = {}) {
  // ctx.rows are the rows as the sheet opened (the house mix at its starting amounts).
  const context = { rating: { allowed: true }, rows: [houseRow('a')], products: CATALOG, commonProducts: [], ...ctx };
  return planVoiceFill({ fill: { products, visit, unclear, customerNote: '', officeNote: '', ...fill }, rows, form, ctx: context, ops: OPS, filled });
}
const texts = (result) => result.checks.map((c) => c.text);

describe('amounts', () => {
  test('a spoken amount in a unit the row offers sets the empty row', () => {
    const result = plan({ rows: [row('a')], products: [product('a', { amount: 6, unit: 'gal' })] });
    expect(result.patches.a).toMatchObject({ totalAmount: '6', amountUnit: 'gal' });
    expect(result.checks).toEqual([]);
  });

  test('the house mix\'s starting amount is not a tap: the spoken one replaces it', () => {
    const result = plan({ products: [product('a', { amount: 6, unit: 'fl_oz' })] });
    expect(result.patches.a).toMatchObject({ totalAmount: '6', amountUnit: 'fl_oz' });
    expect(result.checks).toEqual([]);
  });

  test('a spoken amount leaves the gallons entered in a different mix', () => {
    const rows = [houseRow('a', { ownMix: true, plannedGallons: 2, sprayedGallons: 1 })];
    const { patches } = plan({ rows, products: [product('a', { amount: 0.8, unit: 'fl_oz' })] });
    expect(patches.a).toMatchObject({ totalAmount: '0.8' });
    expect(patches.a).not.toHaveProperty('sprayedGallons');
  });

  test('the same amount the sheet already has changes nothing', () => {
    const result = plan({ products: [product('a', { amount: 4, unit: 'fl_oz' })] });
    expect(result.patches).toEqual({});
    expect(result.checks).toEqual([]);
  });

  test('an amount the tech typed is kept, and nothing is asked', () => {
    const typed = [row('b', { totalAmount: '3', amountUnit: 'gal' })];
    const result = plan({ rows: typed, products: [product('b', { amount: 5, unit: 'gal' })] });
    expect(result.patches).toEqual({});
    expect(texts(result)).toEqual([]);
  });

  test('a house amount the tech edited is the tech\'s too', () => {
    const edited = [houseRow('a', { totalAmount: '8' })];
    const result = plan({ rows: edited, products: [product('a', { amount: 6, unit: 'fl_oz' })] });
    expect(result.patches).toEqual({});
    expect(texts(result)).toEqual([]);
  });

  test('a unit the row does not offer: no amount, a Check that says to enter it', () => {
    const result = plan({ rows: [row('a')], products: [product('a', { amount: 6, unit: 'lb', heard: 'six pounds of a' })] });
    expect(result.patches).toEqual({});
    expect(texts(result)).toEqual(['Enter the amount for Product a.']);
    expect(result.checks[0].watch).toBe('amount:a');
  });

  test('a product the sheet does not have is added with its spoken amount', () => {
    const result = plan({ rows: [houseRow('a')], products: [product('b', { amount: 2, unit: 'gal' })] });
    expect(result.added).toHaveLength(1);
    expect(result.added[0]).toMatchObject({ productId: 'b', totalAmount: '2', amountUnit: 'gal', active: true });
  });

  test('a product that is not in the catalog is a Check, never a row', () => {
    const result = plan({ products: [product('zzz', { amount: 2, unit: 'gal', heard: 'the zed' })] });
    expect(result.added).toEqual([]);
    expect(texts(result)).toEqual(['“the zed”: that product is not on this list.']);
  });

  test('a house row the tech turned off stays off', () => {
    const off = [houseRow('a', { active: false })];
    const result = plan({ rows: off, products: [product('a', { amount: 6, unit: 'fl_oz' })] });
    expect(result.patches).toEqual({});
    expect(texts(result)).toEqual([]);
  });
});

describe('"same as last time"', () => {
  test('a house row already at its starting amount: nothing to change, no Check', () => {
    const result = plan({ products: [product('a', { sameAsLast: true })] });
    expect(result.patches).toEqual({});
    expect(result.checks).toEqual([]);
  });

  test('a house row the tech changed is kept', () => {
    const result = plan({ rows: [houseRow('a', { totalAmount: '8' })], products: [product('a', { sameAsLast: true })] });
    expect(result.patches).toEqual({});
    expect(texts(result)).toEqual([]);
  });

  test('a picked product with a usual amount takes it', () => {
    const ctx = { commonProducts: [{ productId: 'b', usualAmount: 2, usualUnit: 'gal' }] };
    const result = plan({ rows: [row('b')], products: [product('b', { sameAsLast: true })], ctx });
    expect(result.patches.b).toMatchObject({ totalAmount: '2', amountUnit: 'gal' });
    expect(result.checks).toEqual([]);
  });

  test('a picked product the sheet has no last-time amount for: a Check, blank stays blank', () => {
    const result = plan({ rows: [row('b')], products: [product('b', { sameAsLast: true, heard: 'same as last time' })] });
    expect(result.patches).toEqual({});
    expect(texts(result)).toEqual(['Enter the amount for Product b.']);
  });

  test('a usual amount in a unit the row does not offer is no last-time amount', () => {
    const ctx = { commonProducts: [{ productId: 'b', usualAmount: 2, usualUnit: 'lb' }] };
    const result = plan({ rows: [row('b')], products: [product('b', { sameAsLast: true })], ctx });
    expect(result.patches).toEqual({});
    expect(result.checks).toHaveLength(1);
  });
});

describe('the visit', () => {
  const visit = (over) => ({ ...NO_VISIT, heard: 'what was said', ...over });

  test('pests and where are added to what is there, never removed', () => {
    const form = { ...FORM, pests: new Set(['Fleas']), areas: new Set(['Inside']) };
    const result = plan({ form, visit: visit({ pests: ['Ants'], areas: ['Outside'] }) });
    expect([...result.formPatch.pests].sort()).toEqual(['Ants', 'Fleas']);
    expect([...result.formPatch.areas].sort()).toEqual(['Inside', 'Outside']);
    expect(result.checks).toEqual([]);
  });

  test('a choice that is not on the sheet is a Check, not a tap', () => {
    const result = plan({ visit: visit({ pests: ['Dragons'] }) });
    expect(result.formPatch.pests).toBeUndefined();
    expect(texts(result)).toEqual(['Dragons is not a choice on this sheet.']);
  });

  test('activity: set when empty, kept when the tech tapped another, ignored when the sheet has none', () => {
    expect(plan({ visit: visit({ activity: 'light' }) }).formPatch.activity).toBe('light');
    const tapped = plan({ form: { ...FORM, activity: 'heavy' }, visit: visit({ activity: 'light' }) });
    expect(tapped.formPatch.activity).toBeUndefined();
    expect(texts(tapped)).toEqual([]);
    const same = plan({ form: { ...FORM, activity: 'light' }, visit: visit({ activity: 'light' }) });
    expect(same.checks).toEqual([]);
    const none = plan({ ctx: { rating: { allowed: false } }, visit: visit({ activity: 'light' }) });
    expect(none.formPatch.activity).toBeUndefined();
    expect(none.checks).toEqual([]);
  });

  test('the other pest and the linear feet: set when empty, kept when the tech has a different value', () => {
    const empty = plan({ visit: visit({ pests: ['Other'], otherPest: 'palmetto bugs', linearFt: 120 }) });
    expect(empty.formPatch).toMatchObject({ otherPest: 'palmetto bugs', linearFt: '120' });
    const typed = plan({
      form: { ...FORM, pests: new Set(['Other']), otherPest: 'crickets', linearFt: '90' },
      visit: visit({ pests: ['Other'], otherPest: 'palmetto bugs', linearFt: 120 }),
    });
    expect(typed.formPatch.otherPest).toBeUndefined();
    expect(typed.formPatch.linearFt).toBeUndefined();
    expect(texts(typed)).toEqual([]);
    const same = plan({ form: { ...FORM, linearFt: '120.0' }, visit: visit({ linearFt: 120 }) });
    expect(same.checks).toEqual([]);
  });

  test('the How row: set while it is still the sheet\'s starting pick, kept once the tech chose', () => {
    expect(plan({ visit: visit({ method: 'perimeter_spray' }) }).formPatch.method).toBe('perimeter_spray');
    const chosen = plan({ form: { ...FORM, method: 'perimeter_spray' }, visit: visit({ method: 'spot_treatment' }) });
    expect(chosen.formPatch.method).toBeUndefined();
    expect(texts(chosen)).toEqual([]);
  });
});

describe('a product\'s method', () => {
  test('a spray on a row that follows the How row stands in for the How row when none was said', () => {
    const result = plan({ products: [product('a', { amount: 4, unit: 'fl_oz', method: 'perimeter_spray' })] });
    expect(result.formPatch.method).toBe('perimeter_spray');
    expect(result.patches).toEqual({});
  });

  test('a way the added product goes down is set on that row, and its rate is cleared', () => {
    const baitRow = row('b', { catalogMethod: 'bait_placement' });
    const result = plan({ rows: [baitRow], products: [product('b', { method: 'granular_broadcast' })] });
    expect(result.patches.b).toEqual({ methodInput: 'granular_broadcast', methodFilled: 'granular_broadcast', rateInput: null });
  });

  test('a way the tech picked for the row is kept', () => {
    const picked = row('b', { catalogMethod: 'bait_placement', methodInput: 'granular_broadcast' });
    const result = plan({ rows: [picked], products: [product('b', { method: 'bait_placement' })] });
    expect(result.patches).toEqual({});
    expect(texts(result)).toEqual([]);
  });

  test('a way a house row cannot be set to is a Check', () => {
    const result = plan({ products: [product('a', { method: 'bait_placement' })] });
    expect(result.patches).toEqual({});
    expect(result.checks).toHaveLength(1);
  });
});

describe('server unclear items and notes', () => {
  test('each unclear item is a Check in plain English', () => {
    const result = plan({ unclear: [{ heard: 'the fuzzy one', reason: 'ambiguous_product' }] });
    expect(texts(result)).toEqual(['“the fuzzy one”: it could be more than one product.']);
    expect(result.checks[0].watch).toBeUndefined();
  });

  test('plainReason: a code is worded, free words stay, anything else has a fallback', () => {
    expect(plainReason('carrier_volume')).toMatch(/size of the mix/);
    expect(plainReason('Needs a closer look')).toBe('Needs a closer look');
    expect(plainReason('weird_new_code')).toBe('I could not match it to a choice');
  });

  test('both notes come back for the sheet to place', () => {
    const result = plan({ customerNote: ' Treated the garage. ', officeNote: ' Gate is stuck. ', products: [product('a', { amount: 4, unit: 'fl_oz' })] });
    expect(result.customerNote).toBe('Treated the garage.');
    expect(result.officeNote).toBe('Gate is stuck.');
  });

  test('no fill at all plans nothing', () => {
    const result = planVoiceFill({ fill: null, rows: [], form: FORM, ctx: { rows: [], products: [], commonProducts: [] }, ops: OPS });
    expect(result).toMatchObject({ added: [], patches: {}, formPatch: {}, checks: [], customerNote: '', officeNote: '' });
  });
});

describe('Checks that watch a field', () => {
  test('fixing the field clears the Check; other changes and unwatched Checks stay', () => {
    const result = plan({ rows: [row('b')], products: [product('b', { sameAsLast: true })], unclear: [{ heard: 'x', reason: 'unclear_other' }] });
    const checks = result.checks.map((check, index) => ({ ...check, id: index }));
    expect(checks).toHaveLength(2);

    expect(unresolvedChecks(checks, [row('b')], FORM)).toBe(checks);
    // The amount Check (second) clears; the unclear item (first) stays.
    expect(unresolvedChecks(checks, [row('b', { totalAmount: '2' })], FORM).map((c) => c.id)).toEqual([0]);
  });

});

describe('the tech is trusted (owner 2026-12-28): newer words correct a fill, never the tech', () => {
  const applied = (rows, result) => rows.map((r) => ({ ...r, ...result.patches[r.productId] }));

  test('a fill hands back no confirms and no quotes', () => {
    const result = plan({ rows: [row('a')], products: [product('a', { amount: 6, unit: 'gal' })], visit: { ...NO_VISIT, pests: ['Ants'], heard: 'ants' } });
    expect(Object.keys(result).sort()).toEqual(['added', 'checks', 'customerNote', 'formPatch', 'officeNote', 'patches']);
    expect(result.checks).toEqual([]);
  });

  test('an amount a fill set follows the corrected words; one the tech then typed stays', () => {
    const rows = applied([row('a')], plan({ rows: [row('a')], products: [product('a', { amount: 6, unit: 'gal' })] }));
    const corrected = plan({ rows, products: [product('a', { amount: 5, unit: 'gal' })] });
    expect(corrected.patches.a).toMatchObject({ totalAmount: '5', amountUnit: 'gal' });
    const typed = plan({ rows: [{ ...rows[0], totalAmount: '7' }], products: [product('a', { amount: 5, unit: 'gal' })] });
    expect(typed.patches).toEqual({});
    expect(typed.checks).toEqual([]);
  });

  test('a way a fill set follows the corrected words', () => {
    const start = [row('b', { catalogMethod: 'bait_placement' })];
    const rows = applied(start, plan({ rows: start, products: [product('b', { method: 'granular_broadcast' })] }));
    expect(plan({ rows, products: [product('b', { method: 'bait_placement' })] }).patches.b).toMatchObject({ methodInput: null });
  });

  test('a visit field a fill set follows the corrected words; one the tech changed stays', () => {
    const visit = { ...NO_VISIT, activity: 'light', linearFt: 120 };
    const run = (form) => planVoiceFill({
      fill: { products: [], visit, unclear: [] }, rows: [], form, ctx: { rating: { allowed: true }, rows: [], products: [], commonProducts: [] }, ops: OPS,
      filled: { activity: 'heavy', linearFt: '90' },
    }).formPatch;
    expect(run({ ...FORM, activity: 'heavy', linearFt: '90' })).toMatchObject({ activity: 'light', linearFt: '120' });
    expect(run({ ...FORM, activity: 'moderate', linearFt: '80' })).toEqual({});
  });

  test.each(['duplicate_product', 'negated_product'])('%s lost nothing, so nothing is asked', (reason) => {
    expect(plan({ unclear: [{ heard: 'the same one', reason }] }).checks).toEqual([]);
  });
});

test('an activity the tech tapped is kept, even the same one an earlier fill set', () => {
  const said = { filled: { activity: 'light' }, visit: { ...NO_VISIT, activity: 'heavy' } };
  expect(plan({ ...said, form: { ...FORM, activity: 'light', byHand: { activity: true } } }).formPatch.activity).toBeUndefined();
  expect(plan({ ...said, form: { ...FORM, activity: 'light' } }).formPatch.activity).toBe('heavy');
});

test('a product the note takes back leaves unless the tech set its amount', () => {
  const filledRow = row('a', { totalAmount: '4', amountUnit: 'fl_oz', amountFilled: '4|fl_oz' });
  const back = (rows) => takenBack({ notUsed: ['a'] }, rows, new Set(['a']));
  expect(back([filledRow])).toEqual(['a']);
  expect(back([{ ...filledRow, amountFilled: '', amountByHand: true }])).toEqual([]);
  expect(back([{ ...filledRow, totalAmount: '', amountFilled: '', amountByHand: true }])).toEqual(['a']);
});

describe('a How the tech tapped themselves', () => {
  test('is never replaced, even when it is the default way', () => {
    const result = plan({ form: { ...FORM, methodPicked: true }, visit: { ...NO_VISIT, method: 'perimeter_spray', heard: 'perimeter' } });
    expect(result.formPatch.method).toBeUndefined();
    expect(texts(result)).toEqual([]);
  });

  test('is never replaced when an earlier fill had set that same way', () => {
    const result = plan({ form: { ...FORM, method: 'perimeter_spray', methodPicked: true }, filled: { method: 'perimeter_spray' }, visit: { ...NO_VISIT, method: 'spot_treatment', heard: 'spot' } });
    expect(result.formPatch.method).toBeUndefined();
  });

  test('the untouched default is still filled', () => {
    const result = plan({ visit: { ...NO_VISIT, method: 'perimeter_spray', heard: 'perimeter' } });
    expect(result.formPatch.method).toBe('perimeter_spray');
  });
});

test.each([
  'product_said_not_filled', 'amount_said_not_filled', 'visit_said_not_filled', 'office_said_not_filled', 'note_not_heard',
  'note_audience_unclear', 'note_safety_claim', 'note_company_name', 'note_over_cap',
])('the server reason %s reads as plain words', (code) => {
  expect(plainReason(code)).not.toBe('I could not match it to a choice');
  expect(plainReason(code)).not.toContain('_');
});

test('a product said as the current How still holds when the fill changes How', () => {
  const result = plan({
    rows: [row('a')],
    products: [product('a', { method: 'spot_treatment', heard: 'spot treated with a' })],
    visit: { ...NO_VISIT, method: 'perimeter_spray', heard: 'perimeter' },
  });
  expect(result.formPatch.method).toBe('perimeter_spray');
  expect(texts(result)).toContain('Product a went down a different way from the How row.');
});

test('a product\'s standard way the tech picked themselves is kept', () => {
  const picked = [row('b', { catalogMethod: 'bait_placement', methodInput: null, methodPicked: true })];
  const result = plan({ rows: picked, products: [product('b', { method: 'granular_broadcast' })] });
  expect(result.patches).toEqual({});
  expect(texts(result)).toEqual([]);
  // untouched, the same fill sets it
  const untouched = plan({ rows: [row('b', { catalogMethod: 'bait_placement' })], products: [product('b', { method: 'granular_broadcast' })] });
  expect(untouched.patches.b).toMatchObject({ methodInput: 'granular_broadcast' });
});

test('a spray row whose way the tech picked (stored, sticky) is not moved by a dictated How', () => {
  const picked = [row('b', { catalogMethod: 'spot_treatment', methodInput: 'spot_treatment', methodPicked: true })];
  const result = plan({ rows: picked, products: [product('b', { method: 'perimeter_spray', heard: 'b around the perimeter' })], visit: { ...NO_VISIT, method: 'perimeter_spray', heard: 'perimeter' } });
  expect(result.patches).toEqual({});
  expect(texts(result)).toEqual([]);
});

test('an amount the tech typed is kept even when it equals the starting amount', () => {
  const typed = [houseRow('a', { amountPicked: true })];
  const result = plan({ rows: typed, products: [product('a', { amount: 6, unit: 'fl_oz' })] });
  expect(result.patches).toEqual({});
  expect(texts(result)).toEqual([]);
});

describe('a description the product list already answers (owner 2026-12-26)', () => {
  const SURFACTANT = houseRow('s', { name: 'LESCO 90/10 Nonionic Surfactant' });
  const unknown = (heard) => ({ heard, reason: 'unknown_product' });
  const SPRAYS_SAID = ['a repellent solution', 'a non-repellent solution', 'another non-repellent solution'];
  const lawn = (rows, unclear) => planLawnVoiceFill({ fill: { products: [], unclear }, rows, catalog: CATALOG, methods: [], makeRow: (item) => row(item.id) });

  test('asks nothing once the list has a spray and the surfactant, on the pest and the lawn sheets', () => {
    const unclear = [...SPRAYS_SAID.map(unknown), { heard: 'this surfactant', reason: 'ambiguous_product' }];
    expect(plan({ rows: [houseRow('a'), SURFACTANT], unclear }).checks).toEqual([]);
    expect(lawn([houseRow('a'), SURFACTANT], unclear).checks).toEqual([]);
  });

  test.each([['no products', []], ['only the surfactant', [SURFACTANT]], ['a product turned off', [houseRow('a', { active: false })]], ['another visit\'s bait', [houseRow('a', { forBaitVisit: true })]]])('a described spray is asked about with %s on the list', (_, rows) => {
    expect(plan({ rows, unclear: [unknown(SPRAYS_SAID[0])] }).checks).toHaveLength(1);
    expect(lawn(rows, [unknown(SPRAYS_SAID[0])]).checks).toHaveLength(1);
  });

  test('the surfactant is asked about until one is on the list', () => {
    const { checks } = plan({ unclear: [{ heard: 'this surfactant', reason: 'ambiguous_product' }] });
    expect(checks).toHaveLength(1);
    expect(unresolvedChecks(checks, [houseRow('a')], FORM)).toHaveLength(1);
    expect(unresolvedChecks(checks, [houseRow('a'), SURFACTANT], FORM)).toEqual([]);
  });

  test.each(['the pink stuff', 'the Talak', 'a gel', 'a herbicide', 'two ounces of a repellent solution', 'the LESCO surfactant'])('"%s" is still asked about', (heard) => {
    expect(plan({ rows: [houseRow('a'), SURFACTANT], unclear: [unknown(heard)] }).checks).toHaveLength(1);
  });

  test('an amount that was not clear is still asked about', () => {
    expect(plan({ unclear: [{ heard: 'the solution', reason: 'unclear_amount' }] }).checks).toHaveLength(1);
  });
});
