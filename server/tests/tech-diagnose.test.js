const http = require('http');
const express = require('express');

jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.technicianId = 'tech-1'; req.techRole = 'technician'; next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));
jest.mock('../services/lawn-seen-products', () => ({ lawnSeenProducts: jest.fn(async (grass = 'st_augustine') => (grass === 'bahia' ? null : { grass, month: 'Dec', products: [] })) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const MODELS = require('../config/models');
const logger = require('../services/logger');
const { dispatchWithFallback } = require('../services/llm/call');
const { diagnosePhotos } = require('../services/tech-diagnose');
const { technicianMayReach } = require('../middleware/technician-scope');
const router = require('../routes/tech-snap-id');

const PHOTO = { data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString('base64'), mediaType: 'image/jpeg' };
const finding = (over) => ({ name: 'Spanish needles', scientific_name: 'Bidens alba', kind: 'weed', problem: 'weed_spots', confidence: 'high', severity: 'moderate', check: 'Look for the white flowers with yellow centers.', ...over });
const answer = (over = {}) => ({ shows: 'problem', grass: 'unknown', findings: [finding()], text_name: '', text: '', ...over });
// The dispatcher's own rule: an answer the caller refuses is never returned as good.
const says = (json) => dispatchWithFallback.mockImplementation(async (_policy, _payload, { validate }) => {
  const reason = validate({ json });
  return reason ? { ok: false, reason } : { ok: true, json, provider: 'gemini', model: 'm', fallbackUsed: false };
});
const read = async (json, line = 'lawn') => { says(json); return diagnosePhotos({ images: [PHOTO], line }); };
const only = async (over, line) => (await read(answer({ findings: [finding(over)] }), line)).result.findings[0];

beforeEach(() => jest.clearAllMocks());

test('all the photos go to the model in one read, in order, with a backup model behind it', async () => {
  says(answer());
  const { ok, result } = await diagnosePhotos({ images: [PHOTO, PHOTO, PHOTO, PHOTO], line: 'lawn' });
  expect(ok).toBe(true);
  expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
  const [policy, payload, options] = dispatchWithFallback.mock.calls[0];
  expect(policy).toBe(MODELS.TEXT_POLICIES.techSnapId);
  expect(payload.images.map(({ label }) => label)).toEqual(['Photo 1', 'Photo 2', 'Photo 3', 'Photo 4']);
  expect(options).toMatchObject({ reserveFallbackBudget: true, hardDeadline: true });
  expect(result.findings).toEqual([{
    name: 'Spanish needles', scientificName: 'Bidens alba', kind: 'weed', problem: 'weed_spots', confidence: 'high', severity: 'moderate', check: 'Look for the white flowers with yellow centers.', inspect: false,
  }]);
});

test('a weed that is plain in the photo stays High', async () => {
  expect((await only({})).confidence).toBe('high');
});

test.each([
  ['chinch bugs', { name: 'Southern chinch bugs', kind: 'insect', problem: 'chinch_bugs' }],
  ['chinch bugs filed as something else', { name: 'Chinch bug damage', kind: 'condition', problem: 'none' }],
  ['a lawn disease', { name: 'Large patch', kind: 'disease', problem: 'large_patch' }],
  ['a disease filed as a condition', { name: 'Gray leaf spot', kind: 'condition', problem: 'none' }],
  ['a palm disease', { name: 'Lethal bronzing', kind: 'condition', problem: 'none' }],
  ['drought', { name: 'Thirsty turf', kind: 'drought', problem: 'none' }],
])('%s is never High from photos alone', async (_what, over) => {
  expect((await only(over)).confidence).toBe('medium');
  expect((await only({ ...over, confidence: 'low' })).confidence).toBe('low');
});

test('at most three findings, worst first, then the surer one, and one name once', async () => {
  const { result } = await read(answer({ findings: [
    finding({ name: 'A', severity: 'mild' }), finding({ name: 'B', severity: 'severe', confidence: 'low' }), finding({ name: 'C', severity: 'severe' }),
    finding({ name: 'c', severity: 'severe' }), finding({ name: 'D', severity: 'moderate' }),
  ] }));
  expect(result.findings.map(({ name }) => name)).toEqual(['C', 'B', 'D']);
});

test('a check is one short line, cut at a word', async () => {
  expect((await only({ check: 'Tug blades at the patch edge. Then take a close-up of the crowns.' })).check).toBe('Tug blades at the patch edge.');
  const { check } = await only({ check: 'Part the grass along the sunny driveway edge and look down at the soil line for small black and white insects moving' });
  expect(check.length).toBeLessThanOrEqual(90);
  expect('Part the grass along the sunny driveway edge and look down at the soil line for small black and white insects moving'.startsWith(`${check} `)).toBe(true);
});

test('termites and wood damage are marked for an inspection', async () => {
  expect(await only({ name: 'Drywood termite pellets', kind: 'insect', problem: 'none' }, 'pest')).toMatchObject({ inspect: true });
});

test('a lawn problem is only named for a lawn, so a shrub never gets the lawn weed mix', async () => {
  expect((await only({}, 'tree_shrub')).problem).toBeNull();
  expect((await only({ problem: 'none' }, 'lawn')).problem).toBeNull();
});

test('clear photos with nothing wrong are an answer; a problem with no name, or an empty label, goes to the backup', async () => {
  expect((await read(answer({ shows: 'nothing_wrong', findings: [] }))).result).toMatchObject({ shows: 'nothing_wrong', findings: [] });
  expect((await read(answer({ shows: 'unreadable', findings: [] }))).result.shows).toBe('unreadable');
  for (const bad of [answer({ findings: [] }), answer({ findings: [finding({ name: ' ' })] }), answer({ shows: 'label', findings: [] }), answer({ shows: 'gate_code', findings: [] }), { shows: 'problem' }, answer({ shows: 'something' }), null]) {
    expect(await read(bad)).toMatchObject({ ok: false, status: 503 });
  }
});

test('a label is read with its warnings, and a gate code with its digits', async () => {
  const label = (await read(answer({ shows: 'label', findings: [], text_name: 'LESCO Crosscheck Plus', text: 'EPA Reg. No. 10404-120' }))).result;
  expect(label.findings).toEqual([]);
  expect(label.text).toMatchObject({ category: 'label', name: 'LESCO Crosscheck Plus', extractedText: 'EPA Reg. No. 10404-120' });
  expect(label.text.safetyNotes.join(' ')).toMatch(/25 ft/);
  const code = (await read(answer({ shows: 'gate_code', findings: [], text: '4821#' }))).result;
  expect(code.text).toMatchObject({ category: 'gate_code', extractedText: '4821#', protocol: null });
});

test('nothing it answers with is a product or a rate', async () => {
  const { result } = await read(answer({ findings: [{ ...finding(), product: 'Celsius WG', rate: '1 oz' }] }));
  expect(JSON.stringify(result)).not.toMatch(/celsius|1 oz/i);
});

test.each([
  ['no photo', { images: [] }, 'Add a photo.'],
  ['six photos', { images: Array(6).fill(PHOTO) }, 'Only 5 photos at a time.'],
  ['one that is not a photo', { images: [PHOTO, { data: 'aGVsbG8=', mediaType: 'image/jpeg' }] }, 'Photo bytes do not match the declared image format.'],
  ['an unknown service', { images: [PHOTO], line: 'constructor' }, 'Unsupported service.'],
])('refuses %s before any paid read', async (_what, request, error) => {
  expect(await diagnosePhotos(request)).toEqual({ ok: false, status: 400, error });
  expect(dispatchWithFallback).not.toHaveBeenCalled();
});

describe('POST /api/tech/snap-id/diagnose', () => {
  const saved = process.env.GATE_TECH_SNAP_ID;
  let server;
  let url;
  beforeAll(async () => {
    const app = express().use(express.json({ limit: '10mb' })).use('/api/tech/snap-id', router);
    server = http.createServer(app);
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    url = `http://127.0.0.1:${server.address().port}/api/tech/snap-id`;
  });
  afterAll(() => new Promise((resolve) => { server.close(resolve); }));
  beforeEach(() => { process.env.GATE_TECH_SNAP_ID = 'true'; router._resetRateLimiter(); });
  afterEach(() => { if (saved === undefined) delete process.env.GATE_TECH_SNAP_ID; else process.env.GATE_TECH_SNAP_ID = saved; });
  const post = (path, body) => fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  test('a technician may use it', () => {
    expect(technicianMayReach('POST', '/api/tech/snap-id/diagnose')).toBeTruthy();
    expect(technicianMayReach('POST', '/api/tech/snap-id/other')).toBeFalsy();
  });

  test('gives a technician the lawn program\'s products for a grass, without a read, and is off with the gate', async () => {
    expect(technicianMayReach('GET', '/api/tech/snap-id/lawn-products')).toBeTruthy();
    expect(await (await fetch(`${url}/lawn-products?grass=zoysia`)).json()).toMatchObject({ grass: 'zoysia' });
    expect(await (await fetch(`${url}/lawn-products?grass=a&grass=b`)).json()).toMatchObject({ grass: 'st_augustine' });
    expect((await fetch(`${url}/lawn-products?grass=bahia`)).status).toBe(404);
    delete process.env.GATE_TECH_SNAP_ID;
    expect((await fetch(`${url}/lawn-products`)).status).toBe(404);
    expect(dispatchWithFallback).not.toHaveBeenCalled();
  });

  test('answers, and is off with the gate', async () => {
    says(answer());
    const res = await post('/diagnose', { images: [PHOTO], line: 'lawn' });
    expect(res.status).toBe(200);
    expect((await res.json()).result.findings[0].name).toBe('Spanish needles');
    delete process.env.GATE_TECH_SNAP_ID;
    expect((await post('/diagnose', { images: [PHOTO] })).status).toBe(404);
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
  });

  test('five photos count as one of the 20 reads an hour, shared with Identify', async () => {
    says(answer());
    for (let i = 0; i < 20; i += 1) expect((await post('/diagnose', { images: Array(5).fill(PHOTO) })).status).toBe(200);
    expect((await post('/diagnose', { images: [PHOTO] })).status).toBe(429);
    expect((await post('/analyze', { image: PHOTO })).status).toBe(429);
    expect(dispatchWithFallback).toHaveBeenCalledTimes(20);
  });

  test('a failure tells the technician to try again and never logs the photo', async () => {
    dispatchWithFallback.mockRejectedValue(new Error(PHOTO.data));
    const res = await post('/diagnose', { images: [PHOTO] });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Could not read the photos. Try again.' });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(PHOTO.data);
  });
});
