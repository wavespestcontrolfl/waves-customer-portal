'use strict';
// What the WDO inspection card is given, and which visits show it.
const { attachStepCards, withStepCard } = require('../services/step-cards');

const attach = async (programKey, visitNumber) => {
  const procedure = { programKey, visitNumber };
  await attachStepCards([{ procedure }], { visitId: 'v1', conn: () => { throw new Error('the card reads nothing'); } }).catch(() => {});
  return procedure.wdo;
};

test('a WDO inspection has its steps, and every piece of equipment has its picture', async () => {
  for (const visitNumber of [1, '1']) {
    const card = await attach('termite', visitNumber);
    expect(card.parts).toEqual(['Bring', 'Check', 'Inspect', 'Identify', 'Finish']);
    expect(Object.keys(card.gear)).toEqual(['flashlight', 'screwdriver', 'headlamp', 'ladder', 'gloves', 'wdo_notice']);
    expect(Object.values(card.gear).filter(({ photo }) => !photo)).toEqual([]);
  }
});

test('a member termite inspection, which has no state form, and any other program have no WDO card', async () => {
  for (const [programKey, visitNumber] of [['termite', 8], ['termite', 6], ['rodent', 1], ['bed_bug', 1]]) expect(await attach(programKey, visitNumber)).toBeUndefined();
});

test('the SOP of a WDO inspection shows the card, and any other SOP stays as it is', async () => {
  const sop = { available: true, service: { programKey: 'termite', visitNumber: 1 } };
  expect((await withStepCard(sop, null)).wdo.parts).toHaveLength(5);
  for (const other of [{ ...sop, service: { programKey: 'termite', visitNumber: 6 } }, { available: false }]) expect(await withStepCard(other, null)).toBe(other);
});
