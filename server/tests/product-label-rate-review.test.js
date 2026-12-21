// The rate review rides the weather review's flow (product-label-review.js)
// with its own column, gate, prompt and validation. Approved directions are
// stored evidence only: no catalog rate, stamp or weather review changes.
jest.mock('../models/db', () => {
  const db = jest.fn(); db.raw = jest.fn(); db.schema = { hasTable: jest.fn() }; return db;
});
jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn() }));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));
jest.mock('../services/epa-product-label', () => ({
  ...jest.requireActual('../services/epa-product-label'),
  findEpaLabel: jest.fn(), checkEpaSource: jest.fn(),
}));
const db = require('../models/db');
const { recordAuditEvent } = require('../services/audit-log');
const { dispatchWithFallback } = require('../services/llm/call');
const { findEpaLabel, checkEpaSource } = require('../services/epa-product-label');
// EPA's answer now, as checkEpaSource gives it (reads and approval both go through epa-label-check-keep.js).
const epa = (status) => ({ status, checkedAt: Date.now() });
const keep = require('../services/epa-label-check-keep')._test;
const { extractionError, getLabelReview, extractLabelReview, decideLabelReview, revokeLabelReview } = require('../services/product-label-review');
const { reviewedRates, rateFactsError, MAX_DIRECTIONS } = require('../services/product-label-rates');

const PRODUCT_ID = '11111111-2222-4333-8444-555555555555';
const ACTOR_ID = '22222222-2222-4333-8444-555555555555';
const direction = (over = {}) => ({
  useSite: 'Outdoor perimeter of structures', targets: 'Ants, spiders', method: 'Coarse spray',
  quote: 'Synthetic label: mix 0.2 to 0.8 fl oz per gallon of water. Do not apply more than once every 21 days.', page: 2, basis: 'prose', context: [], ...over,
});
const extraction = (directions = [direction()]) => ({ identityMatch: true, registration: '123-456', productName: 'Synthetic test product', facts: { directions } });
const approve = (candidateId, extra = {}) => decideLabelReview(PRODUCT_ID, ACTOR_ID, {
  candidateId, decision: 'approve', identityConfirmed: true, selectedDirections: [0], ...extra,
}, 'rates');
let row;
let changes;
beforeEach(() => {
  process.env.GATE_LABEL_PIPELINE = 'true';
  process.env.GATE_LABEL_RATE_REVIEW = 'true';
  jest.clearAllMocks();
  row = { id: PRODUCT_ID, name: 'Synthetic test product', epa_reg_number: '123-456', formulation: 'SC', label_verified_at: null, default_rate: '9', max_wind_mph: 10, label_weather_review: { revision: 'w1' } };
  changes = [];
  db.mockImplementation(() => {
    const q = {};
    for (const method of ['where', 'select', 'forUpdate']) q[method] = () => q;
    q.first = async () => structuredClone(row);
    q.update = async (patch) => { changes.push(patch); Object.assign(row, patch); return 1; };
    return q;
  });
  db.transaction = async (fn) => fn(db);
  findEpaLabel.mockResolvedValue({ source: { registration: '123-456', productName: row.name, filename: '000123-00456-20260101.pdf', url: 'https://www3.epa.gov/pesticides/chem_search/ppls/000123-00456-20260101.pdf' }, bytes: Buffer.from('%PDF-test'), pageCount: 3, sha256: 'source-hash' });
  // Inventory's read of approved directions goes through the kept check (epa-label-check-keep.js); no answer kept yet.
  checkEpaSource.mockResolvedValue(epa('current'));
  keep.seen.clear();
  dispatchWithFallback.mockResolvedValue({ ok: true, json: extraction() });
});
afterEach(() => { delete process.env.GATE_LABEL_PIPELINE; delete process.env.GATE_LABEL_RATE_REVIEW; });

test.each(['GATE_LABEL_PIPELINE', 'GATE_LABEL_RATE_REVIEW'])('%s off makes no database, source, or model call', async (gate) => {
  delete process.env[gate];
  await expect(extractLabelReview(PRODUCT_ID, ACTOR_ID, 'rates')).rejects.toMatchObject({ statusCode: 404 });
  await expect(getLabelReview(PRODUCT_ID, 'rates')).rejects.toMatchObject({ statusCode: 404 });
  expect(db).not.toHaveBeenCalled(); expect(findEpaLabel).not.toHaveBeenCalled(); expect(dispatchWithFallback).not.toHaveBeenCalled();
});

test('the rate gate being off leaves the weather review working', async () => {
  delete process.env.GATE_LABEL_RATE_REVIEW;
  await expect(getLabelReview(PRODUCT_ID)).resolves.toMatchObject({ enabled: true });
});

test('extract → source review → approved directions; only label_rate_review is written', async () => {
  const result = await extractLabelReview(PRODUCT_ID, ACTOR_ID, 'rates');
  expect(result.review.active).toBeUndefined();
  expect(reviewedRates(row, 'current')).toBeNull();
  const request = dispatchWithFallback.mock.calls[0][1];
  expect(request.promptVersion).toBe('epa_rates_v2');
  expect(request.system).toMatch(/The quote is the only place an amount appears/);
  expect(JSON.stringify(request.jsonSchema)).not.toMatch(/maxLength|minLength|minimum|minItems|maxItems/);
  const candidateId = result.review.draft.id;
  await expect(decideLabelReview(PRODUCT_ID, ACTOR_ID, { candidateId, decision: 'approve' }, 'rates')).rejects.toMatchObject({ statusCode: 400 });
  await approve(candidateId);
  expect(reviewedRates(row, 'current')).toMatchObject({ verified: true, directions: [{ useSite: 'Outdoor perimeter of structures', targets: 'Ants, spiders', method: 'Coarse spray', quote: expect.stringContaining('0.2 to 0.8 fl oz per gallon of water'), page: 2 }] });
  expect(row.label_verified_at).toBeNull(); expect(row.default_rate).toBe('9');
  expect(row.label_weather_review).toEqual({ revision: 'w1' });
  expect(changes.every((p) => Object.keys(p).sort().join(',') === 'label_rate_review,updated_at')).toBe(true);
  expect(recordAuditEvent).toHaveBeenLastCalledWith(expect.objectContaining({ trx: db, critical: true, action: 'product_label_rate.approved' }));
  expect((await getLabelReview(PRODUCT_ID, 'rates')).activeCurrent).toBe(true);
});

test('a weather-column edit does not retire a rate review; an identity edit does', async () => {
  const { review } = await extractLabelReview(PRODUCT_ID, ACTOR_ID, 'rates');
  await approve(review.draft.id);
  row.max_wind_mph = 15;
  expect(reviewedRates(row, 'current')).toMatchObject({ verified: true });
  row.formulation = 'WG';
  expect(reviewedRates(row, 'current')).toMatchObject({ verified: false, directions: [] });
});

test.each(['superseded', 'unavailable', 'inactive'])('approved directions are withheld when the EPA source is %s', async (status) => {
  const { review } = await extractLabelReview(PRODUCT_ID, ACTOR_ID, 'rates');
  await approve(review.draft.id);
  expect(reviewedRates(row, status)).toMatchObject({ verified: false, directions: [] });
  // No earlier answer kept (memory cleared, no stored row): an outage reads unverified too.
  keep.seen.clear();
  checkEpaSource.mockResolvedValue(epa(status));
  const result = await getLabelReview(PRODUCT_ID, 'rates');
  expect(result.activeCurrent).toBe(false);
  expect(result.activeReason).toMatch(/EPA/);
});

test('revoke withdraws the directions and keeps the decision trail', async () => {
  const { review } = await extractLabelReview(PRODUCT_ID, ACTOR_ID, 'rates');
  await approve(review.draft.id);
  await revokeLabelReview(PRODUCT_ID, ACTOR_ID, review.draft.id, 'rates');
  expect(reviewedRates(row, 'current')).toMatchObject({ verified: false, directions: [] });
  expect(row.label_rate_review.active.facts.directions[0].quote).toContain('Synthetic');
});

test('the gate going off hides approved directions from readers', async () => {
  const { review } = await extractLabelReview(PRODUCT_ID, ACTOR_ID, 'rates');
  await approve(review.draft.id);
  delete process.env.GATE_LABEL_RATE_REVIEW;
  expect(reviewedRates(row, 'current')).toBeNull();
});

test('a failed extraction stores nothing', async () => {
  dispatchWithFallback.mockResolvedValue({ ok: true, json: extraction([direction({ quote: ' ' })]) });
  await expect(extractLabelReview(PRODUCT_ID, ACTOR_ID, 'rates')).rejects.toMatchObject({ statusCode: 422 });
  expect(changes).toHaveLength(0);
});

test('an unknown kind is refused', async () => {
  await expect(getLabelReview(PRODUCT_ID, 'pricing')).rejects.toMatchObject({ statusCode: 400 });
  await expect(getLabelReview(PRODUCT_ID, 'constructor')).rejects.toMatchObject({ statusCode: 400 });
});

describe('rate direction validation', () => {
  const error = (directions, pageCount = 3) => extractionError(extraction(directions), '123-456', pageCount, 'rates');
  test('a quoted label passage passes, whatever units or wording the label uses', () => {
    expect(error([
      direction(),
      direction({ quote: 'Synthetic label: 2 oz per 1,000 board feet.' }),
      direction({ quote: 'Synthetic label: 1/3 to 2 2/3 fl oz per 100 linear feet.' }),
      direction({ quote: 'Synthetic label: one packet per acre.' }),
      direction({ quote: 'Synthetic label: see the rate table by pest on page 6.' }),
    ])).toBeNull();
  });
  test.each([
    ['no directions', [], 'invalid_label_shape'],
    ['too many directions', Array.from({ length: MAX_DIRECTIONS + 1 }, () => direction()), 'invalid_label_shape'],
    ['a page past the document', [direction({ page: 4 })], 'invalid_label_page'],
    ['no quote', [direction({ quote: ' ' })], 'missing_label_evidence'],
    ['a blank use site', [direction({ useSite: '  ' })], 'missing_label_evidence'],
    ['a model-made number beside the quote', [{ ...direction(), low: 0.2 }], 'invalid_label_shape'],
    ['a model-made unit code beside the quote', [{ ...direction(), unit: 'fl_oz' }], 'invalid_label_shape'],
    ['an extracted rate beside the quote', [{ ...direction(), rateText: '0.2 to 0.8 fl oz per gallon of water' }], 'invalid_label_shape'],
    ['a model note beside the quote', [{ ...direction(), note: 'Use 0.5 fl oz.' }], 'invalid_label_shape'],
  ])('%s is rejected', (_name, directions, code) => {
    expect(error(directions)).toBe(code);
  });
  test('identity mismatch is rejected before the facts are read', () => {
    expect(extractionError({ ...extraction(), identityMatch: false }, '123-456', 3, 'rates')).toBe('label_identity_unresolved');
    expect(rateFactsError(extraction().facts, 3)).toBeNull();
  });
});


describe('rate context and selective approval', () => {
  const heading = { kind: 'heading', page: 1, quote: 'Synthetic column units' };
  const instructions = { kind: 'instructions', page: 2, quote: 'Synthetic final volume' };
  const restriction = { kind: 'restriction', page: 3, quote: 'Synthetic packet exception' };
  const table = direction({ basis: 'table', quote: 'Synthetic table row', context: [heading, instructions, restriction] });
  const incomplete = direction({ basis: 'incomplete' });
  const draftWith = async directions => {
    dispatchWithFallback.mockResolvedValue({ ok: true, json: extraction(directions) });
    return (await extractLabelReview(PRODUCT_ID, ACTOR_ID, 'rates')).review.draft;
  };

  test('keeps linked citations and only selected stored quotes through approval and audit', async () => {
    const draft = await draftWith([direction(), table, incomplete]);
    expect(dispatchWithFallback.mock.calls[0][1].maxTokens).toBe(16000);
    const forged = { directions: [{ ...table, quote: 'Untrusted client text' }] };
    await approve(draft.id, { selectedDirections: [1], facts: forged });
    expect(reviewedRates(row, 'current').directions).toEqual([table]);
    expect(recordAuditEvent.mock.calls.at(-1)[0].metadata.previous.draft.facts.directions).toHaveLength(3);
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
  });

  test.each([undefined, [], '0', [-1], [2], [0.5], [0, 0], [0, 1], [1]].map(v => [v]))(
    'refuses missing, invalid or incomplete selections %j before EPA checks', async selectedDirections => {
      const draft = await draftWith([table, incomplete]);
      await expect(approve(draft.id, { selectedDirections })).rejects.toMatchObject({ statusCode: 400 });
      expect(checkEpaSource).not.toHaveBeenCalled();
      expect(changes).toHaveLength(1);
      expect(row.label_rate_review.draft.id).toBe(draft.id);
    },
  );

  test('v1 drafts stay readable and rejectable without another model call or blanket approval', async () => {
    const draft = await draftWith([table]);
    row.label_rate_review.draft.promptVersion = 'epa_rates_v1';
    await expect(approve(draft.id)).rejects.toMatchObject({ statusCode: 400 });
    expect((await extractLabelReview(PRODUCT_ID, ACTOR_ID, 'rates')).review.draft.id).toBe(draft.id);
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
    await decideLabelReview(PRODUCT_ID, ACTOR_ID, { candidateId: draft.id, decision: 'reject' }, 'rates');
    expect(row.label_rate_review.draft).toBeNull();
  });

  test.each([
    ['unrecognized basis', { basis: 'chart' }],
    ['no context assessment', { context: undefined }],
    ['missing heading', { context: [instructions] }],
    ['untrusted URL', { context: [{ ...heading, url: 'https://example.test' }] }],
    ['unknown kind', { context: [heading, { ...restriction, kind: 'amount' }] }],
    ['invalid page', { context: [{ ...heading, page: 0 }] }],
    ['outside PDF', { context: [heading, { ...restriction, page: 4 }] }],
    ['fractional page', { context: [{ ...heading, page: 1.5 }] }],
    ['empty quote', { context: [{ ...heading, quote: '  ' }] }],
    ['too many', { context: Array(9).fill(heading) }],
  ])('rejects %s in a rate citation', (_reason, over) => {
    expect(extractionError(extraction([{ ...table, ...over }]), '123-456', 3, 'rates')).toBeTruthy();
  });

  test('rechecks the stored context under lock if it changes during EPA validation', async () => {
    const draft = await draftWith([table]);
    checkEpaSource.mockImplementationOnce(async () => {
      row.label_rate_review.draft.facts.directions[0] = incomplete;
      return epa('current');
    });
    await expect(approve(draft.id)).rejects.toMatchObject({ statusCode: 400 });
    expect(changes).toHaveLength(1);
  });
});
