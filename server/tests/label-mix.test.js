'use strict';
// What two products' own labels say about one tank (services/label-mix.js), over the facts read from the EPA labels.
jest.mock('../models/db', () => jest.fn());
const { FACTS, labelFacts, labelByName } = require('../config/product-label-facts');
const { labelEntries } = require('../services/label-mix');
const { withGroups, isSprayed } = require('../services/product-mix-rules');

const watered = (by) => ({ mode: 'water_in', water_in_by_hours: by });
const dry = (hours) => ({ mode: 'hold', ...(hours ? { hold_hours: hours } : { hold_until: 'dry' }) });
const make = (name, category, epa, active, more) => ({ name, category, epa_reg_number: epa, active_ingredient: active, ...more });
const ANTAPEX = make('Atticus Antapex WSG', 'insecticide', '91234-401', 'Dinotefuran 40%');
const GENTROL = make('Gentrol IGR', 'IGR', '2724-351', 'Hydroprene 9%', { formulation: 'emulsifiable concentrate' });
const TEKKO = make('Tekko Pro IGR', 'IGR', '53883-335', 'Pyriproxyfen + novaluron');
const CROSSCHECK = make('LESCO Crosscheck Plus', 'insecticide', '10404-120', 'Bifenthrin 7.9%', { post_application_watering: dry(24) });
const DEMAND = make('Demand CS', 'insecticide', '100-1066', 'Lambda-cyhalothrin 9.7%');
const TAURUS = make('Taurus SC', 'termiticide / insecticide', '53883-279', 'Fipronil 9.1%');
const BORA = make('Bora-Care', 'termiticide', '64405-1', 'Disodium octaborate tetrahydrate 40%');
const ARENA = make('Arena 50 WDG', 'insecticide', '59639-152', 'Clothianidin 50%', { post_application_watering: watered(24) });
const CELSIUS = make('Celsius WG', 'herbicide', '432-1507', 'Thiencarbazone + iodosulfuron + dicamba', { post_application_watering: dry(24) });
const DIMENSION = make('Dimension 2EW', 'herbicide', '62719-542', 'Dithiopyr 24%', { post_application_watering: watered(336) });
const ACELEPRYN = make('Acelepryn Insecticide', 'insecticide', '100-1489', 'Chlorantraniliprole 18.4%', {
  post_application_watering: { by_target: [{ ...dry(24), match: ['caterpillar'] }, { ...watered(24), match: ['grub'] }] },
});
const VELISTA = make('Velista', 'fungicide', '100-1534', 'Penthiopyrad 50%', { post_application_watering: dry() });
const ARTAVIA = make('Artavia 2 SC (Azoxy)', 'fungicide', '91234-74', 'Azoxystrobin 22.9%');
const NIS = make('LESCO 90/10 Nonionic Surfactant', 'adjuvant', 'N/A', null);

const said = (x, y, ruled = false) => labelEntries(withGroups(x), withGroups(y), ruled).map(({ verdict, reason }) => `${verdict}: ${reason}`);
const verdicts = (x, y) => labelEntries(withGroups(x), withGroups(y), false).map(({ verdict }) => verdict);

test('a yes needs both labels, and always asks for a jar test', () => {
  expect(labelEntries(withGroups(ANTAPEX), withGroups(GENTROL), false)).toEqual([expect.objectContaining({ verdict: 'ok', reason: 'Both labels allow it.', jarTestRequired: true })]);
  expect(said(CROSSCHECK, TEKKO)).toEqual(['ok: Both labels allow it.']);
  // Taurus's label says nothing on sharing a tank.
  expect(said(TAURUS, NIS)).toEqual([]);
});

test('a brand shown with its generic allows only what both labels do', () => {
  const DISMISS = make('Dismiss 64 oz', 'herbicide', '279-3295', 'Sulfentrazone 39.6%');
  expect(said(DISMISS, VELISTA)).toEqual([]);
  expect(said(DISMISS, DIMENSION)).toEqual(['ok: Both labels allow it.']);
});

// Owner 2026-12-30: "we'd never use two IGRs together, or two non-repellents".
test('two growth regulators, or two non-repellents, are never one tank', () => {
  const SUPRADO = make('Suprado Insecticide', 'insecticide', '53883-480', 'Novaluron 10%');
  for (const [x, y] of [[GENTROL, TEKKO], [TEKKO, SUPRADO], [TAURUS, ANTAPEX]]) expect(said(x, y)).toEqual(['caution: Same kind of product. Use one.']);
});

test('a repellent stays out of a non-repellent, around the home only', () => {
  for (const x of [CROSSCHECK, DEMAND]) expect(said(x, ANTAPEX)).toEqual(['caution: The repellent works against the non-repellent. Use two tanks.']);
  const ZYLAM = make('Zylam Insecticide', 'insecticide', '2217-937', 'Dinotefuran 10%');
  expect(said(CROSSCHECK, ZYLAM).join()).not.toMatch(/repellent/);
});

test('a home product and a lawn product are apart, even when a label is silent', () => {
  expect(said(TAURUS, DIMENSION)).toEqual(['caution: They go in different places. Use two tanks.']);
});

test('either order gives the same answer', () => {
  for (const [x, y] of [[ARENA, CELSIUS], [TAURUS, BORA], [ACELEPRYN, CELSIUS], [NIS, ARENA], [ARTAVIA, GENTROL]]) {
    expect(verdicts(x, y).sort()).toEqual(verdicts(y, x).sort());
  }
});

test('one watered in and one kept dry is a clash, unless there is time for both', () => {
  expect(said(ARENA, CELSIUS)[0]).toBe('caution: Watering clash: water in Arena 50 WDG, but keep Celsius WG dry for 24 hours.');
  expect(said(ACELEPRYN, CELSIUS)[0]).toBe('caution: Watering clash: water in Acelepryn Insecticide for grubs, but keep Celsius WG dry for 24 hours.');
  // Velista only has to dry before Arena is watered in; Dimension has two weeks.
  expect(said(ARENA, VELISTA)).toEqual(['ok: Both labels allow it.']);
  expect(said(DIMENSION, CELSIUS).join()).not.toMatch(/Watering/);
});

test('what a label forbids stays under a rule of the office; the rest does not', () => {
  expect(said(TAURUS, BORA, true)).toEqual(['never: Label: never in a tank that held borate.']);
  expect(said(ARENA, CELSIUS, true)).toEqual([]);
});

test('two of one kind, and two for different places, are not a yes', () => {
  expect(said(CROSSCHECK, DEMAND)[0]).toBe('caution: Same kind of product. Use one.');
  expect(said(DEMAND, { ...VELISTA, epa_reg_number: '8033-106', category: 'insecticide' })).toEqual(['ok: Both labels allow it.']);
  expect(said({ ...ANTAPEX, epa_reg_number: '1021-2574' }, VELISTA)).toEqual(['caution: They go in different places. Use two tanks.']);
});

test('a surfactant goes by the other product\'s label', () => {
  expect(said(ARENA, NIS)).toEqual(['ok: The label allows it.']);
  expect(said(ARTAVIA, NIS)).toEqual(['ok: The label allows it.']);
  expect(said(ARTAVIA, { ...NIS, name: 'Organosilicone surfactant' })).toEqual(['caution: Label: no silicone surfactant.']);
  expect(said(VELISTA, NIS)[0]).toMatch(/^caution: Label: only if/);
  expect(said(TAURUS, NIS)).toEqual([]);
});

test('a bait, a station and a spreader granule are not sprayed', () => {
  expect([ANTAPEX, NIS, TAURUS].map(isSprayed)).toEqual([true, true, true]);
  expect([{ name: 'Gel', category: 'bait' }, { name: 'Dylox 6.2 G', category: 'insecticide', formulation: 'granular' }, { name: 'In2Care', category: 'mosquito' }].map(isSprayed)).toEqual([false, false, false]);
});

test('the facts are complete, and are found by a reseller\'s number and by the program\'s name', () => {
  for (const [epa, facts] of Object.entries(FACTS)) {
    expect(epa).toMatch(/^\d+-\d+$/);
    expect([facts.name, Boolean(facts.mixes) && !facts.sites]).toEqual([facts.name, false]);
  }
  expect(labelFacts('8033-106-1001').name).toBe('TriStar 8.5 SL');
  expect(labelFacts('N/A')).toBeNull();
  expect(labelByName('TriTek 1%')[0]).toBe('48813-1');
});

test('a bait is not a tank partner, and the active on the label is there for a row without one', () => {
  expect(labelFacts('91234-145').active).toBe('Bifenthrin');
  expect(isSprayed(make('Extinguish Plus', 'insecticide', '2724-496', 'S-methoprene'))).toBe(false);
  expect(isSprayed(make('Maxforce Complete Granular Insect Bait', 'insecticide', null, 'Hydramethylnon'))).toBe(false);
});

test('what one label warns of holds when the other says nothing', () => {
  const FLUDIOXONIL = make('Fludioxonil SC Fungicide', 'fungicide', '42750-255', 'Fludioxonil 40.3%');
  const SUFFOIL = make('SuffOil-X', 'insecticide', null, 'Mineral oil 80%');
  expect(said(FLUDIOXONIL, SUFFOIL)).toEqual(['caution: Label: oil can damage plants in this mix.']);
});
