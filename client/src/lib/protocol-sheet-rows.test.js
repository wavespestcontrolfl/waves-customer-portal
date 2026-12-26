import { describe, expect, test } from 'vitest';
import { crosscheckWarning, eachGallon, gallonsPatches, sharesGallons, tapPatches } from './pest-sheet-rows';
import { listsProducts, onPestLines, protocolRows } from './protocol-sheet-rows';

const row = (productId, name, unit, rate) => ({
  productId, name, product: { id: productId, name, default_rate: rate, default_unit: `${unit}/gal` }, dimension: unit === 'g' ? 'weight' : 'liquid',
  amountUnit: unit, totalAmount: '', methodInput: 'spot_treatment', active: true,
});
const ANTAPEX = row('antapex', 'Atticus Antapex WSG', 'g', '10-30');
const TEKKO = row('tekko', 'Tekko Pro IGR', 'fl_oz', '1');
const CROSSFIRE = row('crossfire', 'MGK Crossfire Bed Bug Concentrate', 'fl_oz', '13');
const ONSLAUGHT = row('onslaught', 'Onslaught Fastcap', 'fl_oz', '0.5-1');
const TAURUS = row('taurus', 'Taurus SC', 'fl_oz', '0.2-0.8');
const DUST = { ...row('dust', 'Delta Dust', 'lb', null), product: { id: 'dust', name: 'Delta Dust', default_rate_per_1000: 0.5, default_unit: 'lb' }, dimension: 'weight' };
const all = [ANTAPEX, TEKKO, CROSSFIRE, ONSLAUGHT];
const open = (programKey, reason, rows, homeSqft = null, cardRates = [], cardProducts = []) => protocolRows({
  rows, card: { programKey, matchedVisit: { reason }, cardRates, products: cardProducts }, products: all.map((item) => item.product),
  makeRow: (product) => all.find((item) => item.productId === product.id), home: { dosageHints: { homeSqft } },
});
const strengths = (rows) => rows.map((item) => [item.productId, eachGallon(item, item.methodInput)]);

describe('a flea visit', () => {
  test('puts both products in one tank, a gallon for each 1,000 sq ft of the home', () => {
    const rows = open('flea', 'flea_service', [ANTAPEX, TEKKO], 2000);
    expect(strengths(rows)).toEqual([['antapex', { amount: 10, unit: 'g' }], ['tekko', { amount: 0.66, unit: 'fl_oz' }]]);
    expect(rows.map((item) => [item.plannedGallons, item.totalAmount])).toEqual([[2, '20'], [2, '1.32']]);
    expect(sharesGallons(rows, rows[1])).toBe(true);
    const patches = gallonsPatches(rows, rows[0], { amount: 10, unit: 'g' }, { sprayedGallons: 1, gallonsOther: false });
    expect([patches.antapex.totalAmount, patches.tekko.totalAmount]).toEqual(['10', '0.66']);
  });

  test('plans no gallons for a home with no size on file', () => {
    expect(open('flea', 'flea_service', [ANTAPEX, TEKKO]).map((item) => [item.plannedGallons, item.totalAmount])).toEqual([[undefined, ''], [undefined, '']]);
  });

  test('fills in no strength or amount for a product whose rate the server withholds', () => {
    const held = { ...TEKKO, product: { ...TEKKO.product, default_rate: '' } };
    const rows = open('flea', 'flea_service', [ANTAPEX, held], 2000, [], [{ id: 'tekko', labelUseRate: true, defaultRate: '' }]);
    expect(strengths(rows)).toEqual([['antapex', { amount: 10, unit: 'g' }], ['tekko', null]]);
    expect(rows.map((item) => [item.plannedGallons, item.totalAmount])).toEqual([[2, '20'], [undefined, '']]);
  });

  test('treatment 2 offers Onslaught, off, and no growth regulator', () => {
    const rows = open('flea', 'flea_followup', []);
    expect(rows.map((item) => [item.productId, item.active])).toEqual([['onslaught', false]]);
    expect(strengths(rows)).toEqual([['onslaught', { amount: 0.5, unit: 'fl_oz' }]]);
  });
});

describe('a bed bug visit', () => {
  test('mixes Crossfire and Antapex in their own tanks at the card strengths', () => {
    const rows = open('bed_bug', 'bed_bug_treatment', [CROSSFIRE, ANTAPEX], 2000);
    expect(strengths(rows)).toEqual([['crossfire', { amount: 13, unit: 'fl_oz' }], ['antapex', { amount: 20, unit: 'g' }]]);
    expect(rows.map((item) => sharesGallons(rows, item))).toEqual([false, false]);
    expect(rows.every((item) => !item.plannedGallons)).toBe(true);
  });

  test('leaves the strength blank when another booked card mixes the product differently', () => {
    const [antapex] = open('bed_bug', 'bed_bug_treatment', [{ ...ANTAPEX, mixRate: '' }]);
    expect([antapex.mixRate, eachGallon(antapex, antapex.methodInput)]).toEqual(['', null]);
  });

  test('a follow-up offers both, off', () => {
    expect(open('bed_bug', 'bed_bug_followup', []).map((item) => [item.productId, item.active])).toEqual([['crossfire', false], ['antapex', false]]);
  });

  test('a follow-up leaves a strength blank when the server withholds it, and keeps the others', () => {
    const rows = open('bed_bug', 'bed_bug_followup', [], null, [{ id: 'antapex', cardStartRate: '' }]);
    expect(strengths(rows)).toEqual([['crossfire', { amount: 13, unit: 'fl_oz' }], ['antapex', null]]);
  });

  test('an inspection lists no product', () => {
    expect(listsProducts({ programKey: 'bed_bug', matchedVisit: { reason: 'bed_bug_inspection' } })).toBe(false);
  });
});

const CROSSCHECK = { ...row('crosscheck', 'LESCO Crosscheck Plus', 'fl_oz', '0.33-1'), mixRate: '1' };
const openCard = (card, rows, home = {}) => protocolRows({
  rows, card: { source: 'none', products: [], ...card }, products: [...all, CROSSCHECK, TAURUS, DUST].map((item) => item.product),
  makeRow: (product) => [...all, CROSSCHECK, TAURUS, DUST].find((item) => item.productId === product.id), home: { propertySizedAutofill: true, ...home },
});

describe('a tick visit', () => {
  const tick = { programKey: 'pest', matchedVisit: { reason: 'tick_service' } };
  const yard = (lawnSqft, rows = [CROSSCHECK, { ...TEKKO, mixRate: '1' }], more = {}) => openCard(tick, rows, { dosageHints: { lawnSqft }, ...more });

  test('is on the pest lines, by its card or by the sheet that holds it', () => {
    expect([onPestLines(tick), onPestLines({ programKey: 'pest', visitReason: 'tick_service' })]).toEqual([true, true]);
  });

  test('puts both products in one tank, with gallons that never go over the rate for the lawn', () => {
    expect(yard(5750).map((item) => [item.plannedGallons, item.totalAmount])).toEqual([[5.5, '5.5'], [5.5, '5.5']]);
    expect(yard(750)[0].plannedGallons).toBe(0.7);
    const rows = yard(5750);
    const patches = gallonsPatches(rows, rows[0], { amount: 1, unit: 'fl_oz' }, { sprayedGallons: 2, gallonsOther: false });
    expect([patches.crosscheck.totalAmount, patches.tekko.totalAmount]).toEqual(['2', '2']);
  });

  test('plans nothing with no lawn size, with the sizes off, or at a withheld strength', () => {
    expect(yard(null)[0].plannedGallons).toBeUndefined();
    expect(yard(5750, undefined, { propertySizedAutofill: false })[0].plannedGallons).toBeUndefined();
    expect(yard(5750, [{ ...CROSSCHECK, mixRate: '' }])[0]).toMatchObject({ mixRate: '', totalAmount: '' });
  });

  test('warns over the label limit for the yard, not for the feet around the home', () => {
    const [row] = yard(5750);
    expect(crosscheckWarning([{ ...row, totalAmount: '5.5' }], 215)).toBeNull();
    expect(crosscheckWarning([{ ...row, totalAmount: '8' }], 215)).toBe('Over the label limit for 5,750 sq ft: 5.75 fl oz.');
  });
});

describe('a fire ant visit', () => {
  const topchoice = { ...row('topchoice', 'Topchoice Granular Insecticide', 'lb', null), dimension: 'weight' };
  const open2 = (topchoiceYearly) => openCard({ programKey: 'pest', matchedVisit: { reason: 'fire_ant_service' } }, [topchoice], { dosageHints: { lawnSqft: 5750 }, topchoiceYearly })[0];

  test('works the pounds out from the lawn, once a year', () => {
    expect(open2({ eligible: true })).toMatchObject({ totalAmount: '11.5', amountUnit: 'lb', rateNote: '2 lb per 1,000 sq ft · 5,750 sq ft' });
    expect([open2({ eligible: false }).totalAmount, open2(null).totalAmount]).toEqual(['', '']);
  });
});

describe('a bee and wasp visit', () => {
  const nest = (rates) => ({
    programKey: 'bee_wasp', matchedVisit: { reason: 'bee_wasp_removal' }, cardRates: Object.entries(rates).map(([id, cardStartRate]) => ({ id, cardStartRate })),
    pickerProducts: ['dust', 'antapex', 'crosscheck', 'taurus', 'not-in-the-catalog'].map((id) => ({ id })),
  });

  test('offers what the card names, off, at the strengths for a nest', () => {
    const card = nest({ antapex: 30, crosscheck: 1, taurus: 0.8 });
    const rows = openCard(card, []);
    expect([onPestLines(card), listsProducts(card)]).toEqual([true, true]);
    expect(rows.map((item) => item.active)).toEqual([false, false, false, false]);
    expect(strengths(rows)).toEqual([['dust', null], ['antapex', { amount: 30, unit: 'g' }], ['crosscheck', { amount: 1, unit: 'fl_oz' }], ['taurus', { amount: 0.8, unit: 'fl_oz' }]]);
    expect(rows[0]).toMatchObject({ amountUnit: 'g', rateNote: '2 to 3 g per sq yd' });
  });

  test('puts one product on at a time, and holds Crosscheck to no feet around the home', () => {
    const rows = openCard(nest({ antapex: 30, crosscheck: 1, taurus: 0.8 }), []);
    expect(Object.keys(tapPatches(rows, rows[2]))).toEqual(['crosscheck']);
    const patches = gallonsPatches(rows, rows[3], { amount: 0.8, unit: 'fl_oz' }, { sprayedGallons: 0.5, gallonsOther: false });
    expect([Object.keys(patches), patches.taurus.totalAmount]).toEqual([['taurus'], '0.4']);
    expect(crosscheckWarning([{ ...rows[2], active: true, totalAmount: '2' }], 215)).toBeNull();
  });

  test('leaves a strength blank when the server withholds it', () => {
    expect(eachGallon(openCard(nest({ antapex: '' }), [])[1], 'spot_treatment')).toBeNull();
  });
});

test('a pest visit keeps its own lines', () => { expect(onPestLines({ programKey: 'pest' })).toBe(false); });
