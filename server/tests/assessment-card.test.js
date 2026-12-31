'use strict';
// What the Waves Assessment card, a sales brief, is given, and which visits show it.
const { attachStepCards, withStepCard } = require('../services/step-cards');

const attach = async (programKey, visitNumber) => {
  const procedure = { programKey, visitNumber };
  await attachStepCards([{ procedure }], { visitId: 'v1', conn: () => { throw new Error('the card reads nothing'); } }).catch(() => {});
  return procedure.assessment;
};

test('an assessment has its five steps, and brings only the iPad, with its picture', async () => {
  const card = await attach('assessment', 1);
  expect(card.parts).toEqual(['Prep', 'Ask', 'Walk', 'Offer', 'Close']);
  expect(Object.entries(card.gear).map(([key, { photo }]) => [key, Boolean(photo)])).toEqual([['ipad', true]]);
});

test('an inspection has no assessment card', async () => {
  for (const [programKey, visitNumber] of [['termite', 1], ['termite', 8], ['rodent', 1]]) expect(await attach(programKey, visitNumber)).toBeUndefined();
});

test('the SOP of an assessment shows the card, and any other SOP stays as it is', async () => {
  const sop = { available: true, service: { programKey: 'assessment', visitNumber: 1 } };
  expect((await withStepCard(sop, null)).assessment.parts).toHaveLength(5);
  const other = { ...sop, service: { programKey: 'termite', visitNumber: 6 } };
  expect(await withStepCard(other, null)).toBe(other);
});
