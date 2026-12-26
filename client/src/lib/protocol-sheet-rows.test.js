import { describe, expect, test } from 'vitest';
import { eachGallon, gallonsPatches, sharesGallons } from './pest-sheet-rows';
import { listsProducts, onPestLines, protocolRows } from './protocol-sheet-rows';

const row = (productId, name, unit, rate) => ({
  productId, name, product: { id: productId, name, default_rate: rate, default_unit: `${unit}/gal` }, dimension: unit === 'g' ? 'weight' : 'liquid',
  amountUnit: unit, totalAmount: '', methodInput: 'spot_treatment', active: true,
});
const ANTAPEX = row('antapex', 'Atticus Antapex WSG', 'g', '10-30');
const TEKKO = row('tekko', 'Tekko Pro IGR', 'fl_oz', '1');
const CROSSFIRE = row('crossfire', 'MGK Crossfire Bed Bug Concentrate', 'fl_oz', '13');
const ONSLAUGHT = row('onslaught', 'Onslaught Fastcap', 'fl_oz', '0.5-1');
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

test('a pest visit keeps its own lines', () => { expect(onPestLines({ programKey: 'pest' })).toBe(false); });
