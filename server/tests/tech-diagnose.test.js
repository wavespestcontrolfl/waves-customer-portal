// Diagnose's route: the owner's login only for now, checked before it is paid for, and nothing about a photo in the log.
const http = require('http');
const express = require('express');

let mockRole;
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.technicianId = 'owner-1'; req.techRole = mockRole; next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/intelligence-bar/ib-access', () => ({ ibFullAccess: (req) => req.techRole === 'admin' }));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/diagnose-reads', () => ({ saveRead: jest.fn(async () => 'read-1'), noteRead: jest.fn(async () => true), visitPhoto: jest.fn(async () => null) }));
jest.mock('../services/technician-visit-scope', () => ({ ...jest.requireActual('../services/technician-visit-scope'), technicianServicesCustomer: jest.fn(async () => true) }));
jest.mock('../services/diagnose-visit', () => ({ diagnoseVisit: jest.fn(async () => null) }));
jest.mock('../services/diagnose-answers', () => ({ ...jest.requireActual('../services/diagnose-answers'), usesFor: jest.fn(async () => ({ 'ghost-ant': ['p1'] })) }));

const logger = require('../services/logger');
const { dispatchWithFallback } = require('../services/llm/call');
const { diagnoseVisit } = require('../services/diagnose-visit');
const { usesFor } = require('../services/diagnose-answers');
const { noteRead, saveRead, visitPhoto } = require('../services/diagnose-reads');
const { technicianServicesCustomer } = require('../services/technician-visit-scope');
const { technicianMayReach } = require('../middleware/technician-scope');
const router = require('../routes/tech-snap-id');

const PHOTO = { data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString('base64'), mediaType: 'image/jpeg' };
const ID = '00000000-0000-4000-8000-000000000001';
const says = (over) => dispatchWithFallback.mockImplementation(async (_policy, _payload, { validate }) => {
  const json = { shows: 'problem', grass: 'unknown', picks: [], text_name: '', text: '', no_writing: [1], ...over };
  return validate({ json }) ? { ok: false } : { ok: true, json };
});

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
beforeEach(() => { jest.clearAllMocks(); mockRole = 'admin'; process.env.GATE_TECH_SNAP_ID = 'true'; router._resetRateLimiter(); says({}); });
afterEach(() => { if (saved === undefined) delete process.env.GATE_TECH_SNAP_ID; else process.env.GATE_TECH_SNAP_ID = saved; });
const send = (path, body, method = 'POST') => fetch(url + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('the owner gets an answer with its saved id; a technician, or the gate off, gets a 404 and no paid read', async () => {
  const res = await send('/read', { images: [PHOTO], line: 'pest' });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ id: 'read-1', readAt: expect.any(String), result: { shows: 'problem', rows: [] } });
  expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
  mockRole = 'technician';
  expect((await send('/read', { images: [PHOTO] })).status).toBe(404);
  mockRole = 'admin';
  delete process.env.GATE_TECH_SNAP_ID;
  expect((await send('/read', { images: [PHOTO] })).status).toBe(404);
  expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
});

test('a label or a gate code is read and never saved, and a photo that may show one is saved without its picture', async () => {
  says({ shows: 'gate_code', text: '4821#' });
  const res = await (await send('/read', { images: [PHOTO] })).json();
  expect(res).toMatchObject({ id: null, result: { text: { category: 'gate_code', extractedText: '4821#' } } });
  expect(saveRead).not.toHaveBeenCalled();
  says({ no_writing: [] });
  await send('/read', { images: [PHOTO] });
  expect(saveRead).toHaveBeenCalledWith(expect.objectContaining({ technicianId: 'owner-1', photos: [] }));
});

test('what Use would put down on the stop now is read without a photo, for this login\'s own stop only', async () => {
  const get = (id, slugs = 'ghost-ant,cat-flea') => fetch(`${url}/visit/${id}/uses?slugs=${slugs}`);
  expect((await get('nope')).status).toBe(400);
  expect((await get(ID)).status).toBe(404);
  expect(usesFor).not.toHaveBeenCalled();
  diagnoseVisit.mockResolvedValueOnce({ id: ID, line: 'pest' });
  expect(await (await get(ID)).json()).toEqual({ uses: { 'ghost-ant': ['p1'] } });
  expect(usesFor).toHaveBeenCalledWith(['ghost-ant', 'cat-flea'], expect.objectContaining({ line: 'pest', viewer: { isAdmin: true, actorId: 'owner-1' } }));
  expect(dispatchWithFallback).not.toHaveBeenCalled();
  mockRole = 'technician';
  expect((await get(ID)).status).toBe(404);
});

test.each([
  ['no photo', { images: [] }, 400, 'Add a photo.'],
  ['six photos', { images: Array(6).fill(PHOTO) }, 400, 'Only 5 photos at a time.'],
  ['one that is not a photo', { images: [PHOTO, { data: 'aGVsbG8=', mediaType: 'image/jpeg' }] }, 400, 'Photo bytes do not match the declared image format.'],
  ['an unknown service', { images: [PHOTO], line: 'constructor' }, 400, 'Unsupported service.'],
  ['a visit that is not a visit', { images: [PHOTO], visitId: '1 OR 1=1' }, 400, 'Invalid visit'],
  ['a visit this login may not read', { images: [PHOTO], visitId: ID }, 404, 'That visit was not found.'],
])('refuses %s before any paid read', async (_what, body, status, error) => {
  const res = await send('/read', body);
  expect([res.status, await res.json()]).toEqual([status, { error }]);
  expect(dispatchWithFallback).not.toHaveBeenCalled();
});

test('five photos count as one of the 20 reads an hour, shared with Identify', async () => {
  for (let i = 0; i < 20; i += 1) expect((await send('/read', { images: Array(5).fill(PHOTO) })).status).toBe(200);
  expect((await send('/read', { images: [PHOTO] })).status).toBe(429);
  expect((await send('/analyze', { image: PHOTO })).status).toBe(429);
  expect(dispatchWithFallback).toHaveBeenCalledTimes(20);
});

test('a failure says to try again and never logs the photo', async () => {
  dispatchWithFallback.mockRejectedValue(new Error(PHOTO.data));
  const res = await send('/read', { images: [PHOTO] });
  expect([res.status, await res.json()]).toEqual([500, { error: 'That did not work. Try again.' }]);
  expect(JSON.stringify(logger.error.mock.calls)).not.toContain(PHOTO.data);
});

test('a note goes to the read\'s own maker, and an id that is not one is refused', async () => {
  expect((await send(`/read/${ID}`, { tapped: 'ghost-ant', seconds: 3 }, 'PATCH')).status).toBe(200);
  expect(noteRead).toHaveBeenCalledWith(expect.objectContaining({ id: ID, technicianId: 'owner-1', tapped: 'ghost-ant' }));
  expect((await send('/read/nope', {}, 'PATCH')).status).toBe(400);
  expect(technicianMayReach('POST', '/api/tech/snap-id/diagnose')).toBeFalsy();
  expect([technicianMayReach('GET', `/api/tech/snap-id/visit/${ID}/uses`), technicianMayReach('GET', '/api/tech/snap-id/visit/all/uses')]).toEqual([true, false]);
});

test('a visit\'s photo opens for staff who may open that customer, with the gate off too, and is not fetched for anyone else', async () => {
  delete process.env.GATE_TECH_SNAP_ID;
  mockRole = 'technician';
  const load = jest.fn(async () => ({ buffer: Buffer.from('hi'), contentType: 'image/png' }));
  visitPhoto.mockResolvedValue({ customerId: 'cust-1', load });
  const get = (path) => fetch(`${url}/read/${path}`);
  const res = await get(`${ID}/photo/0`);
  expect([res.status, res.headers.get('content-type'), res.headers.get('cache-control'), await res.text()]).toEqual([200, 'image/png', 'private, max-age=3600', 'hi']);
  technicianServicesCustomer.mockResolvedValueOnce(false);
  expect((await get(`${ID}/photo/0`)).status).toBe(404);
  expect(technicianServicesCustomer).toHaveBeenLastCalledWith(expect.objectContaining({ techRole: 'technician' }), 'cust-1');
  expect(load).toHaveBeenCalledTimes(1);
  visitPhoto.mockReset().mockResolvedValue(null);
  expect((await get(`${ID}/photo/3`)).status).toBe(404);
  expect((await get('nope/photo/0')).status).toBe(404);
  expect(visitPhoto).toHaveBeenCalledTimes(1);
  expect(technicianMayReach('GET', `/api/tech/snap-id/read/${ID}/photo/0`)).toBe(true);
});
