/** The clip on Complete service, through the real routes on PostgreSQL. Storage is a fake; synthetic data. */
const { randomUUID } = require('crypto');
const { testPhone } = require('./helpers/test-phone');
const { once } = require('events');
const fs = require('fs');
const http = require('http');
const os = require('os');
const express = require('express');

const mockStored = new Map();
const mockStaff = { techRole: 'technician', technicianId: null };
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockRunEdits = jest.fn();
jest.mock('../services/social-videos/edit', () => ({ runEdits: mockRunEdits }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, mockStaff); next(); },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('@aws-sdk/client-s3', () => {
  const command = (kind) => class { constructor(input) { this.kind = kind; this.input = input; } };
  return {
    S3Client: class {
      async send({ kind, input }) {
        if (kind === 'delete') return mockStored.delete(input.Key);
        const parts = [];
        for await (const part of input.Body) parts.push(part);
        return mockStored.set(input.Key, Buffer.concat(parts).toString());
      }
    },
    PutObjectCommand: command('put'), GetObjectCommand: command('get'), DeleteObjectCommand: command('delete'),
  };
});
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: async (_client, { kind, input }) => `https://storage.test/${kind}/${input.Key}` }));

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

postgres('social clips on a visit', () => {
  const db = require('../models/db');
  const config = require('../config');
  const { etDateString } = require('../utils/datetime-et');
  const { MAX_BYTES, checkClip } = require('../services/social-videos/clips');
  const app = express();
  app.use(express.json(), require('../routes/admin-social-videos'));
  const [mine, other] = [randomUUID(), randomUUID()];
  let customerId; let visitId;
  const clipUrl = (rest = '') => `/visits/${visitId}/clip${rest}`;
  const waitFor = async (done) => {
    while (!done()) await new Promise((next) => { setTimeout(next, 10); });
  };
  let server;
  const call = async (method, path, { type, body } = {}) => {
    const reply = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: type ? { 'Content-Type': type } : {}, body });
    return { status: reply.status, body: await reply.json() };
  };
  const add = (type = 'video/quicktime', body = 'a clip') => call('POST', clipUrl(), { type, body });
  const read = async () => (await call('GET', clipUrl())).body;

  beforeAll(async () => {
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    config.s3 = { ...config.s3, bucket: 'test' };
    await db('technicians').insert([{ id: mine, name: 'Test Tech' }, { id: other, name: 'Other Tech' }]);
  });
  beforeEach(async () => {
    process.env.GATE_SOCIAL_VIDEOS = 'true';
    Object.assign(mockStaff, { techRole: 'technician', technicianId: mine });
    mockStored.clear();
    [customerId, visitId] = [randomUUID(), randomUUID()];
    await db('customers').insert({ id: customerId, first_name: 'Test', last_name: 'Clip', phone: testPhone() });
    await db('scheduled_services').insert({
      id: visitId, customer_id: customerId, technician_id: mine, scheduled_date: etDateString(new Date()), service_type: 'Pest Control', status: 'on_site',
    });
  });
  afterEach(async () => {
    await db('social_videos').where({ scheduled_service_id: visitId }).del();
    await db('scheduled_services').where({ id: visitId }).del();
    await db('customers').where({ id: customerId }).del();
  });
  afterAll(async () => {
    delete process.env.GATE_SOCIAL_VIDEOS;
    await db('technicians').whereIn('id', [mine, other]).del();
    await new Promise((done) => { server.close(done); });
    await db.destroy();
  });

  it('answers 404 with the gate off', async () => {
    delete process.env.GATE_SOCIAL_VIDEOS;
    expect(await add()).toEqual({ status: 404, body: { enabled: false } });
    expect(mockStored.size).toBe(0);
  });

  it('keeps one clip a visit and shows it back', async () => {
    expect(await read()).toEqual({ clip: null });
    const [one, two] = await Promise.all([add(), add()]);
    expect([one.status, two.status].sort()).toEqual([200, 409]);
    expect([...mockStored.values()]).toEqual(['a clip']);
    expect(mockRunEdits).toHaveBeenCalledTimes(1);
    const [key] = mockStored.keys();
    const { clip } = await read();
    expect(clip).toEqual({ id: expect.any(String), url: `https://storage.test/get/${key}`, removable: true });
    expect(await db('social_videos').where({ id: clip.id }).first('technician_id', 'status', 'bytes'))
      .toEqual({ technician_id: mine, status: 'queued', bytes: '6' });
  });

  it('gives the list and its buttons to the office only', async () => {
    await add();
    const [key] = mockStored.keys();
    const { clip: { id } } = await read();
    await db('social_videos').where({ id }).update({ status: 'held' });
    const press = (path, body) => call('POST', `/${id}/${path}`, { type: 'application/json', body });
    expect((await call('GET', '/')).status).toBe(403);
    for (const path of ['post', 'blur', 'retry', 'reject']) expect((await press(path)).status).toBe(403);

    mockStaff.techRole = 'admin';
    const { body } = await call('GET', '/');
    expect(body.videos.find((video) => video.id === id)).toMatchObject({ status: 'held', technician: 'Test Tech', problems: [], posts: [] });
    expect(JSON.stringify(body)).not.toContain(key);
    expect((await press('post', '{"platforms":["facebook"],"caption":"Hi"}')).body).toEqual({ error: 'Pick where to post.' });
    expect((await press('reject')).body).toEqual({ ok: true });
    expect(await read()).toEqual({ clip: null });
  });

  it('refuses a file that is not a video, an empty one and one that is too large', async () => {
    expect((await add('image/png')).status).toBe(415);
    expect((await add('video/mp4', '')).status).toBe(400);
    expect(() => checkClip({ contentType: 'video/mp4', bytes: MAX_BYTES + 1 })).toThrow('too large');
    expect(await read()).toEqual({ clip: null });
  });

  it('keeps nothing of an upload that breaks off', async () => {
    const scratch = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('social-clip-'));
    const before = scratch();
    const upload = http.request({
      port: server.address().port, host: '127.0.0.1', method: 'POST', path: clipUrl(), headers: { 'Content-Type': 'video/mp4', 'Content-Length': 9e6 },
    });
    upload.on('error', () => {});
    upload.write(Buffer.alloc(1e6));
    await waitFor(() => scratch().length > before.length);
    upload.destroy();
    await waitFor(() => scratch().length === before.length);
    expect(mockStored.size).toBe(0);
    expect(await read()).toEqual({ clip: null });
  });

  it('takes a clip off, but not once it is posting', async () => {
    const { id } = (await add()).body.clip;
    await db('social_videos').where({ id }).update({ status: 'posting' });
    expect((await call('DELETE', clipUrl(`/${id}`))).status).toBe(409);
    await db('social_videos').where({ id }).update({ status: 'held' });
    expect((await call('DELETE', clipUrl(`/${id}`))).status).toBe(200);
    expect(mockStored.size).toBe(0);
    expect(await read()).toEqual({ clip: null });
  });

  it('leaves room for another clip after a rejected one', async () => {
    const { id } = (await add()).body.clip;
    await db('social_videos').where({ id }).update({ status: 'rejected' });
    expect(await read()).toEqual({ clip: null });
    expect((await add()).status).toBe(200);
  });

  it('keeps a technician to their own visit; the office reaches any', async () => {
    mockStaff.technicianId = other;
    expect((await add()).status).toBe(403);
    expect((await call('GET', clipUrl())).status).toBe(403);
    Object.assign(mockStaff, { techRole: 'admin', technicianId: null });
    expect((await add()).status).toBe(200);
  });
});
