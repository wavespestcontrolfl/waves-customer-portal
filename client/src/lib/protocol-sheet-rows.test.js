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
const SURFACTANT = row('surfactant', 'LESCO 90/10 Nonionic Surfactant', 'fl_oz', null);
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

  test('never plans more than the label allows for the home, and shows the size it used', () => {
    for (let sqft = 250; sqft <= 8000; sqft += 50) {
      const [antapex, tekko] = open('flea', 'flea_service', [ANTAPEX, TEKKO], sqft);
      expect(Number(antapex.totalAmount) / (sqft / 1000)).toBeLessThanOrEqual(10);
      expect(Number(tekko.totalAmount) / (sqft / 1500)).toBeLessThanOrEqual(1);
    }
    expect(open('flea', 'flea_service', [ANTAPEX, TEKKO], 1250)[0]).toMatchObject({ plannedGallons: 1.25, sizeText: 'Home 1,250 sq ft' });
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
  test('mixes Crossfire at the card strength, with no gallons planned', () => {
    const rows = open('bed_bug', 'bed_bug_treatment', [CROSSFIRE], 2000);
    expect(strengths(rows)).toEqual([['crossfire', { amount: 13, unit: 'fl_oz' }]]);
    expect(rows.every((item) => !item.plannedGallons)).toBe(true);
  });

  test('leaves the strength blank when another booked card mixes the product differently', () => {
    const [crossfire] = open('bed_bug', 'bed_bug_treatment', [{ ...CROSSFIRE, mixRate: '' }]);
    expect([crossfire.mixRate, eachGallon(crossfire, crossfire.methodInput)]).toEqual(['', null]);
  });

  test('a follow-up offers Crossfire, off', () => {
    expect(open('bed_bug', 'bed_bug_followup', []).map((item) => [item.productId, item.active])).toEqual([['crossfire', false]]);
  });

  test('a follow-up leaves a strength blank when the server withholds it', () => {
    const rows = open('bed_bug', 'bed_bug_followup', [], null, [{ id: 'crossfire', cardStartRate: '' }]);
    expect(strengths(rows)).toEqual([['crossfire', null]]);
    expect(rows[0].rateInput).toBe('');
  });

  test('an inspection lists no product', () => {
    expect(listsProducts({ programKey: 'bed_bug', matchedVisit: { reason: 'bed_bug_inspection' } })).toBe(false);
  });
});

const CROSSCHECK = { ...row('crosscheck', 'LESCO Crosscheck Plus', 'fl_oz', '0.33-1'), mixRate: '1' };
const openCard = (card, rows, home = {}) => protocolRows({
  rows, card: { source: 'none', products: [], ...card }, products: [...all, CROSSCHECK, TAURUS, SURFACTANT].map((item) => item.product),
  makeRow: (product) => [...all, CROSSCHECK, TAURUS, SURFACTANT].find((item) => item.productId === product.id), home: { propertySizedAutofill: true, ...home },
});

test('a tick visit keeps its own look', () => { expect(onPestLines({ programKey: 'pest', matchedVisit: { reason: 'tick_service' } })).toBe(false); });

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
    pickerProducts: ['surfactant', 'antapex', 'crosscheck', 'taurus', 'not-in-the-catalog'].map((id) => ({ id })),
  });

  test('offers what the card names, off, at the strengths for a nest', () => {
    const card = nest({ antapex: 30, crosscheck: 1, taurus: 0.8 });
    const rows = openCard(card, []);
    expect([onPestLines(card), listsProducts(card)]).toEqual([true, true]);
    expect(rows.map((item) => item.active)).toEqual([false, false, false, false]);
    expect(strengths(rows)).toEqual([['surfactant', { amount: 0.0625, unit: 'fl_oz' }], ['antapex', { amount: 30, unit: 'g' }], ['crosscheck', { amount: 1, unit: 'fl_oz' }], ['taurus', { amount: 0.8, unit: 'fl_oz' }]]);
  });

  test('puts one tank on at a time, Crosscheck with its surfactant, and holds Crosscheck to no feet around the home', () => {
    const rows = openCard(nest({ antapex: 30, crosscheck: 1, taurus: 0.8 }), []);
    expect(Object.keys(tapPatches(rows, rows[2])).sort()).toEqual(['crosscheck', 'surfactant']);
    expect(Object.keys(tapPatches(rows, rows[1]))).toEqual(['antapex']);
    const patches = gallonsPatches(rows, rows[3], { amount: 0.8, unit: 'fl_oz' }, { sprayedGallons: 0.5, gallonsOther: false });
    expect([Object.keys(patches), patches.taurus.totalAmount]).toEqual([['taurus'], '0.4']);
    expect(crosscheckWarning([{ ...rows[2], active: true, totalAmount: '2' }], 215)).toBeNull();
  });

  test('leaves a strength blank when the server withholds it', () => {
    const rows = openCard(nest({ antapex: '', crosscheck: '' }), []);
    expect([eachGallon(rows[1], 'spot_treatment'), eachGallon(rows[2], 'spot_treatment')]).toEqual([null, null]);
  });
});

test('a pest visit keeps its own lines', () => { expect(onPestLines({ programKey: 'pest' })).toBe(false); });
