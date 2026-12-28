'use strict';
// What the Bora-Care card is given: the attic and strength the estimate sold, the label, and a picture for everything we have one of.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockHints = jest.fn();
jest.mock('../services/closeout-dosage-hints', () => ({ loadCloseoutDosageHints: (...args) => mockHints(...args) }));
const mockNotice = jest.fn();
jest.mock('../services/consumer-notices', () => ({ findConsumerNotice: (...args) => mockNotice(...args) }));
const logger = require('../services/logger');
const { attachBoraCareCards, withBoraCareCard } = require('../services/bora-care-card');

const conn = (table) => ({ where: () => ({ first: async () => (table === 'products_catalog' ? { label_url: 'https://example.test/bora.pdf' } : { id: 'v1', customer_id: 'c1' }) }) });
const visit = async (boraCare, using = conn) => {
  mockHints.mockResolvedValue(boraCare && { boraCare });
  const procedure = { programKey: 'termite', visitNumber: 5 };
  await attachBoraCareCards([procedure, null], 'v1', using);
  return procedure.boraCare;
};
beforeEach(() => { jest.clearAllMocks(); mockNotice.mockResolvedValue({ source: 'esign' }); });

test('a visit has the attic, the gallons and the strength its estimate sold', async () => {
  const card = await visit({ atticFloorSqFt: 1600, mixGalPerAtticSqFt: 0.01, estimatedFinishedGal: 16, dilutionLabel: '5:1 mix' });
  expect(card).toMatchObject({ atticSqFt: 1600, dilutionLabel: '5:1 mix', hints: { mixGalPerAtticSqFt: 0.01, estimatedFinishedGal: 16 }, labelUrl: 'https://example.test/bora.pdf' });
});

test('an estimate not accepted yet still gives the attic size, as on the Complete sheet', async () => {
  expect((await visit({ atticFloorSqFt: null, unacceptedEstimateAtticSqFt: 1200, dilutionLabel: '1:1 mix' })).atticSqFt).toBe(1200);
});

test('with nothing known it plans a standard attic at 1:1, and a failed read says so in the log', async () => {
  for (const card of [await visit(null), await visit(null, () => { throw new Error('down'); })]) {
    expect(card).toMatchObject({ atticSqFt: null, dilutionLabel: '1:1 mix' });
    expect(card.hints.mixGalPerAtticSqFt * 1600).toBeCloseTo(14);
  }
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('[bora-care-card]'));
});

test('a visit warns when the Florida notice is missing or cannot be read, and says nothing when it is signed', async () => {
  expect((await visit(null)).noticeWarning).toBeNull();
  expect(mockNotice).toHaveBeenCalledWith(conn, 'c1', { onOrBefore: expect.stringMatching(/^\d{4}-\d\d-\d\d$/) });
  mockNotice.mockResolvedValue(null);
  expect((await visit(null)).noticeWarning).toMatch(/^No signed Florida consumer notice on file/);
  mockNotice.mockRejectedValue(new Error('down'));
  expect((await visit(null)).noticeWarning).toMatch(/^Could not check/);
});

test('every picture is there, and the B&G opens its steps', async () => {
  const card = await visit(null);
  expect(Object.entries(card.pictures).filter(([, url]) => !url)).toEqual([]);
  expect(card.steps.bg[0].title).toBe('Safety');
});

test('only a Bora-Care job gets the card: a pre-treat keeps its own', async () => {
  const other = { programKey: 'termite', visitNumber: 7 };
  await attachBoraCareCards([other], 'v1', conn);
  expect(other.boraCare).toBeUndefined();
});

test('an SOP shows the card, with no attic size in the library, and any other SOP stays as it is', async () => {
  const sop = { available: true, service: { programKey: 'termite', visitNumber: 5 } };
  mockHints.mockResolvedValue({ boraCare: { atticFloorSqFt: 900, dilutionLabel: '1:1 mix' } });
  expect((await withBoraCareCard(sop, conn)).boraCare).toMatchObject({ atticSqFt: null, parts: ['Bring', 'Check', 'Mix', 'Spray', 'Finish'] });
  expect((await withBoraCareCard(sop, conn, 'v1')).boraCare.atticSqFt).toBe(900);
  for (const other of [{ ...sop, service: { programKey: 'termite', visitNumber: 3 } }, { available: false }, null]) expect(await withBoraCareCard(other, conn, 'v1')).toBe(other);
});
