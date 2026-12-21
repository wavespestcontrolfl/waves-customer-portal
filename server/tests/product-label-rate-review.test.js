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
const { reviewedRates, rateFactsError, MAX_DIRECTIONS, selectedRateFacts } = require('../services/product-label-rates');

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
  const heading = { kind: 'heading', page: 1, quote: 'Synthetic amount (fl oz per gallon)' };
  const instructions = { kind: 'instructions', page: 2, quote: 'Synthetic final volume' };
  const restriction = { kind: 'restriction', page: 3, quote: 'Synthetic site restriction.' };
  const table = direction({ basis: 'table', quote: 'Ants and spiders 2. Apply only in the test area.', context: [heading, instructions, restriction] });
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

  const cut = direction({ quote: 'Synthetic label: mix 2 units per gallon for exterior bands and do not' });
  const partial = { ...table, quote: 'Ants 2. Apply to the test area.' };
  const bases = review => review.draft.facts.directions.map(d => d.basis);

  test('new, cached and reloaded candidates hold fragments without rewriting original evidence', async () => {
    const originals = [partial, cut, direction(), incomplete];
    const draft = await draftWith(originals);
    const cached = await extractLabelReview(PRODUCT_ID, ACTOR_ID, 'rates');
    const fetched = await getLabelReview(PRODUCT_ID, 'rates');
    for (const view of [{ draft }, cached.review, fetched.review]) {
      expect(bases(view)).toEqual(['incomplete', 'incomplete', 'prose', 'incomplete']);
      expect(view.draft.facts.directions.map(d => d.quote)).toEqual(originals.map(d => d.quote));
    }
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
    expect(row.label_rate_review.draft.facts.directions).toEqual(originals);
    await approve(draft.id, { selectedDirections: [2] });
    expect(reviewedRates(row, 'current').directions).toEqual([direction()]);
    expect(recordAuditEvent.mock.calls.at(-1)[0].metadata.previous.draft.facts.directions).toEqual(originals);
  });

  test.each([
    ['partial pest group', partial],
    ['wrong pest', { ...table, targets: 'House flies', quote: 'Fungus gnats 2. Apply to the test area.' }],
    ['unitless heading', { ...table, context: [{ ...heading, quote: 'Test area' }, instructions] }],
    ['unscoped raw number', { ...table, quote: 'Ants and spiders 2.' }],
    ['missing amount', { ...table, quote: 'Ants and spiders. Apply to the test area.' }],
    ['mid-sentence row', { ...table, quote: 'Ants and spiders 2. Apply to any' }],
    ['unattached footnote', { ...table, context: [heading, { ...restriction, quote: 'Maintenance applications only]' }] }],
    ['missing method', { ...table, method: '  ' }],
    ['missing targets', { ...table, targets: '  ' }],
    ['truncated prose', cut],
    ['standalone maximum', direction({ quote: 'Maximum use rate is 2 units per linear foot.' })],
    ['missing rate', direction({ quote: 'Refer to the table on page 2.' })],
  ])('a %s blocks the whole forged selection before a lookup or write', async (_, bad) => {
    const draft = await draftWith([direction(), bad]);
    expect(bases({ draft })).toEqual(['prose', 'incomplete']);
    await expect(approve(draft.id, { selectedDirections: [0, 1] })).rejects.toMatchObject({ statusCode: 400 });
    expect(checkEpaSource).not.toHaveBeenCalled();
    expect(changes).toHaveLength(1);
    expect(row.label_rate_review.active).toBeUndefined();
  });

  test('rechecks the derived hold under lock after the EPA lookup and still allows rejection', async () => {
    const draft = await draftWith([table]);
    checkEpaSource.mockImplementationOnce(async () => {
      row.label_rate_review.draft.facts.directions[0] = partial;
      return epa('current');
    });
    await expect(approve(draft.id)).rejects.toMatchObject({ statusCode: 400 });
    expect(changes).toHaveLength(1);
    await decideLabelReview(PRODUCT_ID, ACTOR_ID, { candidateId: draft.id, decision: 'reject' }, 'rates');
    expect(row.label_rate_review.draft).toBeNull();
    expect(recordAuditEvent.mock.calls.at(-1)[0].metadata.previous.draft.facts.directions).toEqual([partial]);
  });
});

describe('Antapex edition checks use the source page and evidence, independent of passage order', () => {
  const source = { sha256: '844e3d09cfe3ddcf701285c9b61fdd43a247dc8c25ade8de65202f96b6812363', pageCount: 14 };
  const heading = { kind: 'heading', quote: 'Test quantities (grams per gallon)', page: 10 };
  const rowFor = (targets, page, ...context) => direction({
    basis: 'table', page, targets, quote: `${targets} 2. Apply to the test area.`, context: [heading, ...context],
  });
  const note = (quote, page = 11) => ({ kind: 'restriction', page, quote });
  const packet = note('Single-use packets (test size): N/A');
  const equipment = note('Not for use with cold aerosol ULV sprayers, or thermal fogging devices. Do not apply by aircraft. Test near a body of water is prohibited.');
  const mosquito = (...context) => rowFor('Mosquitoes', 11, ...context);
  const complete = direction({ page: 11, targets: 'House flies', context: [
    { kind: 'heading', page: 11, quote: 'Test livestock housing' },
    { kind: 'instructions', page: 11, quote: 'Apply as a coarse, wet spray.' },
    note('Remove animals. Do not contaminate milk, food or drinking water.'),
  ] });
  const review = directions => ({ source, promptVersion: 'epa_rates_v2', facts: { directions } });

  test('a full sentence cannot replace the packet cell or the equipment exclusions', () => {
    const directions = [mosquito(equipment), mosquito(packet), mosquito(packet, { ...equipment, page: 10 }),
      mosquito(note('Single-use packets'), equipment), mosquito(packet, note('Not for use with cold aerosol ULV sprayers.')),
      rowFor('House flies', 11, note('Maintenance applications only]')), rowFor('Carpenter ants', 9),
      rowFor('Bed bugs', 7), rowFor('Crickets', 8), rowFor('Millipedes', 10)];
    const draft = review([complete, ...directions]);
    for (const i of directions.keys()) expect(selectedRateFacts(draft, [i + 1])).toBeNull();
    expect(selectedRateFacts(draft, [0])).toEqual({ directions: [complete] });
    expect(selectedRateFacts(review([mosquito(packet, equipment)]), [0])).not.toBeNull();
  });

  test('only accepts the packet limitation and range notes from their own pages', () => {
    const limit = note('Single-use packets (test size): 2', 7);
    const footnote = note('Maintenance applications only. Test exception for heavy infestations.', 8);
    const bed = (...parts) => rowFor('Bed bugs', 7, ...parts);
    const good = bed(limit, footnote);
    const draft = review([good, bed(limit), bed(limit, { ...footnote, page: 9 }),
      bed({ ...packet, page: 7 }, footnote), rowFor('Unknown pest', 7, limit, footnote)]);
    expect(selectedRateFacts(draft, [0])).toEqual({ directions: [good] });
    for (const i of [1, 2, 3, 4]) expect(selectedRateFacts(draft, [i])).toBeNull();
  });

  test('a prose classification cannot bypass missing food handling or equipment restrictions', () => {
    const bad = [direction({ page: 8, useSite: 'Food handling' }), { ...mosquito(packet), basis: 'prose' }];
    expect(selectedRateFacts(review(bad), [0])).toBeNull();
    expect(selectedRateFacts(review(bad), [1])).toBeNull();
  });
});

describe('prepared Inventory passages', () => {
  const editions = require('../data/prepared-label-passages.json');
  const existing = (index = 0) => {
    const { product, source } = editions[index];
    const draft = {
      id: 'original', promptVersion: index === 0 ? 'epa_rates_v2' : 'epa_rates_v1',
      productSnapshot: { ...product }, source: { ...source }, createdAt: new Date().toISOString(),
      facts: { directions: [direction()] },
    };
    Object.assign(row, product, { label_rate_review: { draft } });
    return draft;
  };
  const read = async () => (await getLabelReview(PRODUCT_ID, 'rates')).review;

  test.each([[0, 6], [1, 1], [2, 1]])('edition %i offers only prepared passages without activating, writing or extracting', async (index, count) => {
    const original = existing(index);
    const { draft, preparedDraft } = await read();
    // The original Antapex test row has no packet evidence and stays held.
    expect(draft.id).toEqual(original.id);
    expect(draft.facts.directions[0].basis).toBe(index === 0 ? 'incomplete' : 'prose');
    expect(row.label_rate_review.draft.facts.directions[0].basis).toBe('prose');
    expect(preparedDraft.id).not.toBe(draft.id);
    expect(preparedDraft).toMatchObject({ preparedFrom: draft.id, createdAt: draft.createdAt, source: draft.source, promptVersion: 'epa_rates_v2' });
    expect(preparedDraft.facts.directions).toHaveLength(count);
    expect(preparedDraft.facts.directions.every(d => d.context.length > 0)).toBe(true);
    expect((await extractLabelReview(PRODUCT_ID, ACTOR_ID, 'rates')).review.preparedDraft).toEqual(preparedDraft);
    expect(reviewedRates(row, 'current')).toBeNull();
    expect(row.label_rate_review).toEqual({ draft: original });
    expect(changes).toEqual([]);
    expect(dispatchWithFallback).not.toHaveBeenCalled();
    expect(checkEpaSource).not.toHaveBeenCalled();
    expect(findEpaLabel).not.toHaveBeenCalled();
  });

  // Technicians see these quotes without the rest of the label, so an outdoor
  // rate has to carry the water and crop limits printed on other pages.
  test.each([
    [0, 'Outdoor trails and structural entry points', /do not apply directly to water/i],
    [0, 'Outdoor shaded pet resting areas', /do not apply directly to water/i],
    [0, 'Nest or wall void', /do not apply directly to water/i],
    [1, 'Florida, exterior foundation perimeter of listed structures', /do not apply within 15 feet of bodies of fresh water/i],
    [2, 'Outdoor residential resting sites, non-agricultural', /do not apply by ground within 25 feet of lakes/i],
    [2, 'Outdoor residential resting sites, non-agricultural', /do not use on edible crops/i],
  ])('edition %i keeps the limit on %s: %s', async (index, useSite, limit) => {
    existing(index);
    const { directions } = (await read()).preparedDraft.facts;
    const { context } = directions.find(d => d.useSite === useSite);
    expect(context.some(c => c.kind === 'restriction' && limit.test(c.quote))).toBe(true);
  });

  test('uses only confirmed indexes from the matching server packet and audits the unchanged original', async () => {
    const original = existing();
    const { preparedDraft } = await read();
    const { id, facts } = preparedDraft;
    await expect(approve(id, { identityConfirmed: false })).rejects.toMatchObject({ statusCode: 400 });
    for (const selectedDirections of [[], [0, 0], [6]]) {
      await expect(approve(id, { selectedDirections })).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(checkEpaSource).not.toHaveBeenCalled();
    await approve(id, { selectedDirections: [4], facts: { directions: [direction()] } });
    expect(checkEpaSource).toHaveBeenCalledTimes(1);
    expect(reviewedRates(row, 'current').directions).toEqual([facts.directions[4]]);
    expect(row.label_rate_review.active.preparedFrom).toBe(original.id);
    expect(row.label_rate_review.draft).toBeNull();
    expect((await read()).preparedDraft).toBeUndefined();
    expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'product_label_rate.approved', critical: true,
      metadata: expect.objectContaining({ previous: { draft: original } }),
    }));
  });

  test.each(['registration', 'filename', 'sha256', 'pageCount', 'url'])('a changed %s removes the proposal and invalidates its id', async field => {
    const draft = existing();
    const { preparedDraft } = await read();
    draft.source[field] = 'different';
    expect((await read()).preparedDraft).toBeUndefined();
    await expect(approve(preparedDraft.id)).rejects.toMatchObject({ statusCode: 409 });
    expect(checkEpaSource).not.toHaveBeenCalled();
    expect(changes).toEqual([]);
  });

  test('requires an unchanged formulation, draft and original seven-day window', async () => {
    const draft = existing(1);
    const { preparedDraft } = await read();
    await expect(approve(draft.id)).rejects.toMatchObject({ statusCode: 400 });
    row.formulation = 'different';
    expect((await read()).preparedDraft).toBeUndefined();
    await expect(approve(preparedDraft.id)).rejects.toMatchObject({ statusCode: 409 });
    row.formulation = draft.productSnapshot.formulation;
    draft.id = 'replacement';
    const replacement = (await read()).preparedDraft;
    expect(replacement.id).not.toEqual(preparedDraft.id);
    await expect(approve(preparedDraft.id)).rejects.toMatchObject({ statusCode: 409 });
    draft.createdAt = new Date(Date.now() - 7 * 86400000).toISOString();
    expect((await read()).preparedDraft).toBeUndefined();
    await expect(approve(replacement.id)).rejects.toMatchObject({ statusCode: 409 });
    expect(checkEpaSource).not.toHaveBeenCalled();
    expect(changes).toEqual([]);
  });

  test('withdrawn sources and a replacement under lock block approval', async () => {
    const draft = existing(2);
    const { preparedDraft } = await read();
    checkEpaSource.mockResolvedValueOnce(epa('superseded'));
    await expect(approve(preparedDraft.id)).rejects.toMatchObject({ statusCode: 409 });
    db.transaction = async fn => { draft.id = 'replacement'; return fn(db); };
    await expect(approve(preparedDraft.id)).rejects.toMatchObject({ statusCode: 409 });
    expect(changes).toEqual([]);
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });

  test('only rejecting the original closes both views, without approval', async () => {
    const draft = existing(1);
    const { preparedDraft } = await read();
    const reject = candidateId => decideLabelReview(PRODUCT_ID, ACTOR_ID, { decision: 'reject', candidateId }, 'rates');
    await expect(reject(preparedDraft.id)).rejects.toMatchObject({ statusCode: 409 });
    await reject(draft.id);
    expect((await read()).preparedDraft).toBeUndefined();
    expect(reviewedRates(row, 'current')).toBeNull();
    expect(checkEpaSource).not.toHaveBeenCalled();
  });
});
