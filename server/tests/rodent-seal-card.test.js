'use strict';
// What the rodent sealing card is given: its equipment, the trap steps of its own visit, and what the estimate sold.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const { attachStepCards, withStepCard } = require('../services/step-cards');
const { rodent } = require('../config/protocols.json');
const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');

const connWith = (estimateData) => (table) => {
  const rows = { scheduled_services: { id: 'v1', customer_id: 'c1', source_estimate_id: 'e1' }, estimates: estimateData && { estimate_data: estimateData, pricing_authority: 'SERVER' } };
  const q = { where: () => q, whereIn: () => q, whereNull: () => q, orderBy: () => q, limit: () => q, select: async () => [], first: async () => rows[table] || null };
  return q;
};
const attach = async (visitNumber, estimateData, programKey = 'rodent') => {
  const procedure = { programKey, visitNumber };
  await attachStepCards([{ procedure }], { visitId: 'v1', conn: connWith(estimateData) });
  return procedure.rodentSeal;
};
const sold = (more, data) => ({ result: { oneTime: { items: [{ service: 'rodent_exclusion', name: 'Rodent Exclusion', price: 900, ...more }] } }, ...data });
const WHOLE = { sealScope: 'whole_home', includesReentryGuarantee: true, reentryGuaranteeMonths: 12 };

test('sealing alone and sealing with trapping have the card, every piece of equipment with its picture', async () => {
  for (const visitNumber of [3, '6']) {
    const card = await attach(visitNumber);
    expect(card.parts).toEqual(['Bring', 'Check', 'Seal', 'Traps', 'Finish']);
    expect(Object.keys(card.gear)).toEqual(expect.arrayContaining(['hardware_cloth', 'sheet_metal', 'mortar', 'hex_screws', 'fender_washers', 'seal_washers', 'concrete_screws']));
    expect(Object.values(card.gear).filter(({ photo }) => !photo)).toEqual([]);
  }
});

test('trapping alone, a re-inspection, the job with sanitation and other programs do not', async () => {
  for (const [program, visit] of [['rodent', 2], ['rodent', 7], ['rodent', 11], ['termite', 3]]) expect(await attach(visit, null, program)).toBeUndefined();
});

test('the trap steps are the visit\'s own, and none of the sealing steps are among them', async () => {
  const [alone, both] = [(await attach(3)).traps, (await attach(6)).traps];
  expect(alone).toHaveLength(3);
  expect(alone[1]).toMatch(/^Ask the customer: leave the traps in/);
  expect(both).toHaveLength(5);
  expect(both[0]).toMatch(/^Attic only: set as many/);
  expect([...alone, ...both].filter((line) => /sealant|mesh|call the home sealed/i.test(line))).toEqual([]);
});

test('every rodent safety rule stays, with how to handle a dead rat and its droppings, and so do the steps before leaving', async () => {
  for (const visit of [3, 6]) {
    const { safety } = await attach(visit);
    expect(safety).toEqual(rodent.safety_rules);
    expect(safety.join(' ')).toMatch(/1 part bleach to 9 parts water, wait 5 minutes, then double-bag.*Never sweep or vacuum dry droppings/);
  }
  expect((await attach(3)).leaving).toEqual([expect.stringMatching(/^Flag inaccessible or declined repairs/), expect.stringMatching(/^Recommend sanitation/)]);
  expect((await attach(6)).leaving).toEqual([]);
});

test('a whole home with the guarantee, and spots without one', async () => {
  expect(await attach(6, sold(WHOLE))).toMatchObject({ whole: true, guaranteeMonths: 12, visitId: 'v1' });
  expect(await attach(6, JSON.stringify(sold({})))).toMatchObject({ whole: false, guaranteeMonths: null });
});

test('reads an estimate the pricing engine wrote', async () => {
  const priced = generateEstimate({ homeSqFt: 2000, lotSqFt: 8000, stories: 1, services: { exclusion: { pricingVersion: 'v2', standardWireMeshPoints: 3 } } });
  expect(await attach(3, { result: mapV1ToLegacyShape(priced), engineResult: priced })).toMatchObject({ whole: false, guaranteeMonths: null });
});

test('no estimate, no sealing on it, or a proposal written by hand: neither the scope nor a guarantee is said', async () => {
  for (const data of [null, { result: { oneTime: { items: [{ service: 'rodent_trapping' }] } } }, sold(WHOLE, { proposal: { enabled: true } })]) {
    expect(await attach(6, data)).toMatchObject({ whole: null, guaranteeMonths: null });
  }
});

test('the SOP shows the card with the job of its visit, the library with none, and any other SOP stays as it is', async () => {
  const sop = { available: true, service: { programKey: 'rodent', visitNumber: 6 } };
  expect((await withStepCard(sop, connWith(sold(WHOLE)), 'v1')).rodentSeal).toMatchObject({ whole: true, visitId: 'v1' });
  expect((await withStepCard(sop, null)).rodentSeal).toMatchObject({ whole: null, visitId: null });
  for (const other of [{ ...sop, service: { programKey: 'rodent', visitNumber: 2 } }, { available: false }]) expect(await withStepCard(other, null)).toBe(other);
});
