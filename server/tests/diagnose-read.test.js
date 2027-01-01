// Diagnose: photos become a short list from the approved library, and only an approved answer is ever attached (owner 2026-12-27).
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/product-card-facts', () => ({ ...jest.requireActual('../services/product-card-facts'), yearUseForProduct: jest.fn() }));
jest.mock('../services/inventory-restock-queue', () => ({ orderStateFor: jest.fn() }));
const mockReads = [];
const mockRows = { diagnose_answer_approvals: [], products_catalog: [] };
jest.mock('../models/db', () => {
  const db = (table) => {
    mockReads.push(table);
    const query = { whereIn: () => query, where: () => query, select: async () => mockRows[table] };
    return query;
  };
  return db;
});

const { dispatchWithFallback } = require('../services/llm/call');
const { yearUseForProduct } = require('../services/product-card-facts');
const { orderStateFor } = require('../services/inventory-restock-queue');
const { checkLabel, readDiagnosis } = require('../services/diagnose-read');
const { PROBLEMS, photoSettles, withLookAlikes } = require('../services/diagnose-library');
const { allAnswers, usesFor } = require('../services/diagnose-answers');
const ANSWERS = require('../data/diagnose-answers.json');

const PHOTO = { data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString('base64'), mediaType: 'image/jpeg' };
const viewer = { isAdmin: true, actorId: 'o' };
const productsOf = ({ use, better }) => [use, better].flatMap((part) => (part?.products || []).map((name, i) => ({ name, epa: [part.label].flat()[i]?.epa })));
// The two looks, through the dispatcher's own rule: an answer the caller refuses is never returned as good.
const looks = (...answers) => {
  const left = [...answers];
  dispatchWithFallback.mockImplementation(async (_policy, _payload, { validate }) => {
    const json = left.shift();
    return json && !validate({ json }) ? { ok: true, json } : { ok: false };
  });
};
const picked = (picks, over) => ({ shows: 'problem', grass: 'unknown', picks, text_name: '', text: '', no_writing: [1], ...over });
const best = (...pairs) => ({ best: pairs.map(([slug, sure]) => ({ slug, sure })) });
const read = (over) => readDiagnosis({ images: [PHOTO], viewer, ...over });
const rowNamed = ({ result }, slug) => result.rows.find((row) => row.slug === slug);

async function approve(...slugs) {
  const lines = await allAnswers();
  mockRows.diagnose_answer_approvals = lines.filter(({ slug }) => slugs.includes(slug)).map(({ slug, hash }) => ({ slug, content_hash: hash }));
}

beforeEach(async () => {
  jest.clearAllMocks();
  orderStateFor.mockResolvedValue(new Map());
  yearUseForProduct.mockResolvedValue(null);
  const names = new Map(ANSWERS.flatMap(productsOf).map(({ name, epa }) => [name, epa]));
  mockRows.products_catalog = [...names].map(([name, epa], i) => ({ id: `p${i}`, name, tech_selectable: true, epa_reg_number: epa }));
  await approve(...ANSWERS.map(({ slug }) => slug));
});

test('two looks: the whole approved list, then the picks beside what they are mistaken for', async () => {
  looks(picked(['ghost-ant', 'made-up-ant']), best(['ghost-ant', 'likely'], ['made-up-ant', 'yes'], ['pharaoh-ant', 'no']));
  const { ok, result } = await read();
  expect(ok).toBe(true);
  const [first, second] = dispatchWithFallback.mock.calls.map(([, payload]) => payload.system);
  expect(first).toContain('ghost-ant | ');
  expect(first).not.toMatch(/Advion|0\.5 g/);
  expect(second).toContain('## ghost-ant');
  expect(second).toContain('## pharaoh-ant'); // ghost ant's own page never names it: the link is written on the other side
  expect(result.rows.map(({ slug }) => slug)).toEqual(['ghost-ant', 'pharaoh-ant']);
  expect(rowNamed({ result }, 'ghost-ant')).toMatchObject({ note: 'Dark head, pale body and legs', answer: { answer: 'use', use: { amount: '0.5 g per spot along the trail', products: [{ name: 'Advion Ant Bait Gel' }] } } });
  expect(result.check).toBe('Look at the body color');
});

test('rows read A to Z, never by how sure the model is', async () => {
  looks(picked(['white-footed-ant']), best(['white-footed-ant', 'likely'], ['ghost-ant', 'no']));
  expect((await read()).result.rows.map(({ name }) => name)).toEqual(['Ghost Ant', 'White-Footed Ant'].map((name) => expect.stringMatching(new RegExp(`^${name}$`, 'i'))));
});

test('a line he has not approved, or approved and then changed, is Ask Adam with none of its words', async () => {
  for (const approvals of [[], [{ slug: 'ghost-ant', content_hash: 'an older reading' }]]) {
    mockRows.diagnose_answer_approvals = approvals;
    looks(picked(['ghost-ant']), best(['ghost-ant', 'yes']));
    const outcome = await read();
    expect(rowNamed(outcome, 'ghost-ant').answer).toEqual({ answer: 'adam' });
    expect(outcome.result.check).toBeNull();
    expect(JSON.stringify(outcome.result)).not.toMatch(/Advion|0\.5 g|Dark head, pale body and legs/);
  }
});

test('a product hidden from technicians is never shown: Ask Adam, or the better pick left out', async () => {
  const kieserite = mockRows.products_catalog.find(({ name }) => name === 'Kieserite');
  kieserite.tech_selectable = false;
  mockRows.products_catalog.find(({ name }) => name === 'PT Wasp-Freeze II').tech_selectable = false;
  looks(picked(['paper-wasp', 'magnesium-deficiency-palm']), best(['paper-wasp', 'likely'], ['magnesium-deficiency-palm', 'no']));
  const outcome = await read();
  expect(rowNamed(outcome, 'paper-wasp').answer.answer).toBe('adam');
  expect(rowNamed(outcome, 'magnesium-deficiency-palm').answer).toMatchObject({ answer: 'use', better: null });
  expect(JSON.stringify(outcome.result)).not.toMatch(/Wasp-Freeze|Kieserite/);
});

test('a brown patch always shows all four, and none of them opens by itself', async () => {
  looks(picked(['large-patch']), best(['large-patch', 'yes']));
  const { result } = await read();
  expect(result.rows.map(({ slug }) => slug).sort()).toEqual(['chinch-bug', 'drought-irrigation-stress', 'large-patch', 'take-all-root-rot']);
  expect(result.open).toBeNull();
  await approve(); // nothing approved: all four read Ask Adam, and still none opens
  looks(picked(['large-patch']), best(['large-patch', 'yes']));
  expect((await read()).result.open).toBeNull();
});

describe('opens by itself', () => {
  const openOf = async (...pairs) => { looks(picked(pairs.map(([slug]) => slug)), best(...pairs)); return (await read()).result.open; };
  test('only when the sign is seen and nothing else is as sure', async () => {
    expect(await openOf(['white-footed-ant', 'yes'], ['ghost-ant', 'no'])).toBe('white-footed-ant');
    expect(await openOf(['white-footed-ant', 'likely'])).toBeNull();
    expect(await openOf(['white-footed-ant', 'yes'], ['ghost-ant', 'yes'])).toBeNull();
  });
  test('never when a photo cannot settle it', () => {
    expect(photoSettles('bed-bug')).toBe(false);
    expect(photoSettles('potassium-deficiency-palm')).toBe(false); // lethal bronzing is told apart by hand
    expect(photoSettles('lethal-bronzing')).toBe(false);
    expect([...PROBLEMS.keys()].filter(photoSettles).length).toBeGreaterThan(20);
  });
  test('never when a look-alike reads any differently on this stop', async () => {
    expect(await openOf(['ghost-ant', 'yes'])).toBeNull(); // pharaoh ant: the same bait and amount, but spraying splits them
    await approve('white-footed-ant');
    expect(await openOf(['white-footed-ant', 'yes'])).toBeNull(); // ghost ant is not approved yet
  });
  test('never when something else it could be, linked or not, reads differently', async () => {
    expect(await openOf(['white-footed-ant', 'yes'], ['pharaoh-ant', 'likely'])).toBeNull();
    expect(await openOf(['white-footed-ant', 'yes'], ['pharaoh-ant', 'no'])).toBe('white-footed-ant');
  });
  test('what is shown and what opens come from one read of the approvals', async () => {
    mockReads.length = 0;
    await openOf(['white-footed-ant', 'yes']);
    expect(mockReads.filter((table) => table === 'diagnose_answer_approvals')).toHaveLength(1);
  });
  test('never when the second look failed', async () => {
    looks(picked(['ghost-ant']));
    const { result } = await read();
    expect(result.rows).toHaveLength(1);
    expect(result.open).toBeNull();
  });
});

describe('on a visit', () => {
  const visit = { id: 'v1', row: { id: 'v1' }, line: 'pest', grassType: 'st_augustine', otherGrasses: [], cultivar: null, taurusHigh: true };
  const answerOn = async (slug, line, over) => { looks(picked([slug]), best([slug, 'likely'])); return rowNamed(await read({ line: 'pest', visit: { ...visit, line, ...over } }), slug).answer; };
  test('another service\'s problem is Ask Adam', async () => {
    expect((await answerOn('ghost-ant', 'pest')).answer).toBe('use');
    for (const line of ['lawn', 'termite', 'mosquito', 'rodent']) expect((await answerOn('ghost-ant', line)).answer).toBe('adam');
    expect((await answerOn('mealybug', 'tree_shrub')).answer).toBe('use');
    expect((await answerOn('mealybug', 'pest')).answer).toBe('adam');
  });
  test('a lawn product waits when the grass is not known or the label keeps off it', async () => {
    expect(await answerOn('doveweed', 'lawn')).toMatchObject({ answer: 'use' });
    expect((await answerOn('doveweed', 'lawn', { grassType: null })).answer).toBe('adam');
    for (const grassType of ['bahia', 'mixed', 'unknown', 'centipede']) expect((await answerOn('doveweed', 'lawn', { grassType })).answer).toBe('adam');
  });
  test('an answer for one grass only waits on every other', async () => {
    expect((await answerOn('chinch-bug', 'lawn')).answer).toBe('use');
    for (const grassType of ['bermuda', 'zoysia', 'bahia']) expect((await answerOn('chinch-bug', 'lawn', { grassType })).answer).toBe('adam');
    const saysOnly = ANSWERS.filter(({ use, where }) => use && /(Augustine|bermuda|zoysia|bahia)\w* only\b/i.test(where || '')).map(({ slug }) => slug);
    expect(saysOnly).toEqual(['chinch-bug']);
  });
  test('a variety the answer stays off waits, however it is written', async () => {
    const on = async (cultivar) => (await answerOn('crabgrass', 'lawn', { grassType: 'bermuda', cultivar })).answer;
    expect([await on('Tifway 419'), await on('Tifgreen 328'), await on('tifgreen_328'), await on('328')]).toEqual(['use', 'adam', 'adam', 'adam']);
  });
  test('the yearly limit comes with the product, counted with this amount on top, and one that cannot be read says so', async () => {
    yearUseForProduct.mockResolvedValue({ text: '1 of 1 used', alert: 'Yearly limit reached.', details: [] });
    expect((await answerOn('chinch-bug', 'lawn')).use.products[0].yearUse.alert).toBe('Yearly limit reached.');
    expect(yearUseForProduct).toHaveBeenCalledWith(expect.any(Function), { id: 'v1' }, expect.any(String), { ratePer1000: 0.22, unit: 'oz' });
    yearUseForProduct.mockRejectedValue(new Error('down'));
    expect((await answerOn('chinch-bug', 'lawn')).use.products[0].yearUse.alert).toBe('Yearly limit could not be checked.');
  });
  test('one product at two rates is counted at each answer\'s own', async () => {
    yearUseForProduct.mockImplementation(async (_db, _row, _id, proposed) => ({ text: `at ${proposed?.ratePer1000}`, alert: null, details: [] }));
    for (const slugs of [['mole-cricket', 'american-cockroach'], ['american-cockroach', 'mole-cricket']]) {
      looks(picked(slugs), best(...slugs.map((slug) => [slug, 'likely'])));
      expect(rowNamed(await read({ line: 'lawn', visit: { ...visit, line: 'lawn' } }), 'mole-cricket').answer.use.products[0].yearUse.text).toBe('at 0.5');
    }
  });
  test('a strong Taurus spray waits unless this home has room for it this year', async () => {
    expect((await answerOn('carpenter-ant', 'pest')).answer).toBe('use');
    expect((await answerOn('carpenter-ant', 'pest', { taurusHigh: false })).answer).toBe('adam');
  });
  test('a flea follow-up is Ask Adam: the answer is the first treatment\'s mix', async () => {
    expect((await answerOn('cat-flea', 'pest')).answer).toBe('use');
    expect((await answerOn('cat-flea', 'pest', { fleaFollowup: true })).answer).toBe('adam');
    expect((await answerOn('ghost-ant', 'pest', { fleaFollowup: true })).answer).toBe('use');
  });
  test('off a visit the grass picked counts, and none picked is St. Augustine', async () => {
    const off = async (grassType) => { looks(picked(['doveweed']), best(['doveweed', 'likely'])); return rowNamed(await read({ line: 'lawn', grassType }), 'doveweed').answer.answer; };
    expect([await off(''), await off('bahia')]).toEqual(['use', 'adam']);
  });
  test('off a visit the home is not known, so Taurus waits', async () => {
    looks(picked(['carpenter-ant']), best(['carpenter-ant', 'likely']));
    expect(rowNamed(await read({ line: 'pest' }), 'carpenter-ant').answer.answer).toBe('adam');
  });
});

describe('photos that may be kept', () => {
  const kept = async (over) => { looks(picked(['ghost-ant'], over), best(['ghost-ant', 'likely'])); return (await read({ images: [PHOTO, PHOTO] })).photos.length; };
  test('only when every one is sure to show no label and no code', async () => {
    expect(await kept({ no_writing: [1, 2] })).toBe(2);
    expect(await kept({ no_writing: [1] })).toBe(0);
    expect(await kept({ no_writing: undefined })).toBe(0);
    expect(await kept({ no_writing: [1, 2], text: '4821#' })).toBe(0);
    expect(await kept({ no_writing: [1, 2], text_name: 'Taurus SC' })).toBe(0);
    expect(await kept({ shows: 'unreadable', no_writing: [1, 2] })).toBe(0);
  });
});

test('termites are never a product, whatever is approved', async () => {
  looks(picked(['drywood-termite']), best(['drywood-termite', 'yes']));
  expect(rowNamed(await read(), 'drywood-termite').answer).toMatchObject({ answer: 'adam' });
});

test('the read says which grass its lawn answers are for: the stop\'s own, the one picked, or St. Augustine', async () => {
  await approve('doveweed');
  const grassFor = async (over, slug = 'doveweed') => { looks(picked([slug]), best([slug, 'likely'])); return (await read(over)).result.lawnGrass; };
  const stop = { id: 'v1', row: { id: 'v1' }, line: 'lawn', otherGrasses: [], cultivar: null, taurusHigh: true };
  expect(await grassFor({ line: 'lawn', grassType: 'st_augustine', visit: { ...stop, grassType: 'zoysia' } })).toBe('zoysia');
  expect(await grassFor({ line: '', visit: { ...stop, grassType: null } })).toBeNull();
  expect(await grassFor({ line: '' })).toBe('st_augustine');
  expect(await grassFor({ line: 'pest', grassType: '' }, 'ghost-ant')).toBeNull();
});

test('something that stings carries its safety line', async () => {
  looks(picked(['fire-ant']), best(['fire-ant', 'likely']));
  expect(rowNamed(await read(), 'fire-ant').safety).toMatch(/Stings burn/);
});

test('any other warning in the library comes with its row, for when it is opened', async () => {
  looks(picked(['nile-monitor']), best(['nile-monitor', 'likely']));
  const row = rowNamed(await read(), 'nile-monitor');
  expect(row.caution).toMatch(/serious bite/);
  expect(row.safety).toBeUndefined();
});

test('every problem with an answer of its own can be named, bermudagrass too', () => {
  expect(ANSWERS.map(({ slug }) => slug).filter((slug) => !PROBLEMS.has(slug))).toEqual([]);
  expect(PROBLEMS.has('bermudagrass')).toBe(true);
  expect(PROBLEMS.has('st-augustinegrass')).toBe(false);
});

test('nothing on the list fits: no rows, and no second look is paid for', async () => {
  looks(picked([]));
  expect((await read()).result).toMatchObject({ shows: 'problem', rows: [], open: null });
  expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
});

test('a label is read as Identify reads it; an answer off the list, or no photo, is refused', async () => {
  looks(picked([], { shows: 'label', text_name: 'LESCO Crosscheck Plus', text: 'EPA Reg. No. 10404-120' }));
  expect((await read()).result.text).toMatchObject({ category: 'label', name: 'LESCO Crosscheck Plus' });
  looks(picked(['not-a-slug']));
  expect(await read()).toMatchObject({ ok: false, status: 503 });
  expect(await readDiagnosis({ images: [], viewer })).toMatchObject({ ok: false, status: 400 });
});

test('a label on a stop is checked for the stop, and what was picked only fills in what the stop does not say', async () => {
  const guide = async (visit, labelJob) => {
    looks(picked([], { shows: 'label', text_name: 'LESCO Crosscheck Plus', text: 'EPA Reg. No. 10404-120' }));
    const { result: { text, pickJob } } = await read({ visit: { id: 'v1', ...visit }, labelJob });
    return { text: JSON.stringify(text), pickJob };
  };
  const bahia = await guide({ line: 'lawn', grassType: 'bahia' });
  const unknown = await guide({ line: 'lawn', grassType: null });
  expect([bahia.pickJob, unknown.pickJob]).toEqual([null, { line: 'lawn', grassType: null }]);
  looks(picked([], { shows: 'label', text_name: 'LESCO Crosscheck Plus', text: 'EPA Reg. No. 10404-120' }));
  const { result: off } = await read({ line: 'lawn', grassType: 'bahia' });
  expect([JSON.stringify(off.text), off.pickJob]).toEqual([bahia.text, { line: null, grassType: null }]);
  expect(unknown.text).not.toBe(bahia.text);
  expect((await guide({ line: 'lawn', grassType: null }, { line: 'lawn', grassType: 'bahia' })).text).toBe(bahia.text);
  expect((await guide({ line: 'lawn', grassType: 'bahia' }, { line: 'pest', grassType: 'zoysia' })).text).toBe(bahia.text);
});

test('a label already read is checked for another job by its words, as a photo of it would be', async () => {
  const visit = { id: 'v1', line: 'lawn', grassType: null };
  const labelJob = { line: 'lawn', grassType: 'bahia' };
  looks(picked([], { shows: 'label', text_name: 'LESCO Crosscheck Plus', text: 'EPA Reg. No. 10404-120' }));
  const { result } = await read({ visit, labelJob });
  const label = { name: result.text.name, text: result.text.extractedText };
  expect(checkLabel({ label, visit, labelJob })).toMatchObject({ ok: true, photos: [], result: { shows: 'label', rows: [], text: result.text, pickJob: result.pickJob } });
  expect(checkLabel({ label: { name: '', text: null }, visit, labelJob })).toMatchObject({ ok: false, status: 400 });
  expect(checkLabel({ label, visit, labelJob: { line: 'roof' } })).toMatchObject({ ok: false, status: 400 });
});

test('what Use puts down now: the answer\'s products, or none once the stop makes it Ask Adam', async () => {
  const lawn = { id: 'v1', row: { id: 'v1' }, line: 'lawn', grassType: 'st_augustine', otherGrasses: [], cultivar: null, taurusHigh: true };
  expect((await usesFor(['doveweed'], lawn)).doveweed.length).toBeGreaterThan(0);
  expect(await usesFor(['doveweed', 'made-up'], { ...lawn, grassType: 'bahia' })).toEqual({ doveweed: [], 'made-up': [] });
  expect(await usesFor(['doveweed'], { ...lawn, grassType: null, unread: ['grass'] })).toEqual({}); // not learned, so nothing to drop
});

test('a grass that could not be read says nothing about a flea pick, and the other way round', async () => {
  const pest = { id: 'v1', row: { id: 'v1' }, line: 'pest', grassType: null, otherGrasses: [], cultivar: null, taurusHigh: true, fleaFollowup: true };
  expect(await usesFor(['cat-flea'], { ...pest, unread: ['grass'] })).toEqual({ 'cat-flea': [] });
  expect(await usesFor(['cat-flea'], { ...pest, unread: ['flea'] })).toEqual({});
  expect((await usesFor(['ghost-ant'], { ...pest, unread: ['flea', 'grass'] }))['ghost-ant'].length).toBeGreaterThan(0);
});

test('the look-alikes of every pick fit in one look', () => {
  expect(withLookAlikes(['ghost-ant'], 10)).toContain('pharaoh-ant');
  expect(withLookAlikes([...PROBLEMS.keys()].slice(0, 5), 10)).toHaveLength(10);
});
