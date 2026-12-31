/** Video and photos on Complete service, through the real routes and PostgreSQL, with a real ffmpeg where one is installed. Storage and the models are fakes; synthetic data. */
const { execFileSync, spawnSync } = require('child_process');
const { testPhone } = require('./helpers/test-phone');
const { randomUUID } = require('crypto');
const { once } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const sharp = require('sharp');

const mockStored = new Map();
const mockStaff = { techRole: 'technician', technicianId: null };
const mockAsk = jest.fn();
const mockHear = jest.fn();
const mockCountyPhoto = jest.fn();
const mockHasFfmpeg = !spawnSync('ffmpeg', ['-version']).error;
const mockFfmpeg = jest.fn();
const mockLap = {};
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, mockStaff); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/llm/call', () => ({ ...jest.requireActual('../services/llm/call'), dispatchWithFallback: mockAsk }));
jest.mock('../services/llm/gemini-transcribe', () => ({ transcribeGeminiClip: mockHear }));
jest.mock('../services/station-placement-read', () => ({ ...jest.requireActual('../services/station-placement-read'), countyMapPhoto: mockCountyPhoto }));
// Without ffmpeg (CI), a filmed lap is eight copies of one picture and some sound.
jest.mock('../services/service-report/recap-transcode', () => {
  const real = jest.requireActual('../services/service-report/recap-transcode');
  const { writeFile } = require('fs').promises;
  const fake = async (out) => {
    if (!out.includes('%05d')) return writeFile(out, 'sound');
    return Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map((n) => writeFile(out.replace('%05d', `0000${n}`), mockLap.picture)));
  };
  return { ...real, runFfmpeg: (args) => { mockFfmpeg(args); return mockHasFfmpeg ? real.runFfmpeg(args) : fake(args.at(-1)); } };
});
jest.mock('../services/photos', () => ({ getViewUrl: async (key) => `https://storage.test/${key}`, CUSTOMER_DWELL_TTL_SECONDS: 60 }));
jest.mock('@aws-sdk/client-s3', () => {
  const { Readable } = require('stream');
  const command = (kind) => class { constructor(input) { this.kind = kind; this.input = input; } };
  return {
    S3Client: class {
      async send({ kind, input }) {
        if (kind === 'delete') return mockStored.delete(input.Key);
        if (kind === 'get') return { Body: Readable.from([mockStored.get(input.Key)]) };
        if (Buffer.isBuffer(input.Body)) return mockStored.set(input.Key, input.Body);
        const parts = [];
        for await (const part of input.Body) parts.push(part);
        return mockStored.set(input.Key, Buffer.concat(parts));
      }
    },
    PutObjectCommand: command('put'), GetObjectCommand: command('get'), DeleteObjectCommand: command('delete'), HeadObjectCommand: command('head'),
  };
});

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

postgres('video and photos on Complete service', () => {
  const db = require('../models/db');
  const config = require('../config');
  const MODELS = require('../config/models');
  const { normalizeModelId } = require('../services/llm-cost');
  const { etDateString } = require('../utils/datetime-et');
  const { MAX_BYTES, checkVideo, keepStations } = require('../services/visit-capture');
  const budget = require('../services/visit-capture/budget');
  const { WORK } = require('../services/visit-capture/work');
  const { saveStationMap } = require('../services/station-map-save');
  const { framesOf, pickFrames, wordsOf } = require('../services/visit-capture/media');
  const app = express();
  app.use(express.json({ limit: '20mb' }), require('../routes/admin-visit-captures'));
  const [mine, other] = [randomUUID(), randomUUID()];
  const { primary, fallback } = MODELS.TEXT_POLICIES.visitCapture;
  const PHOTO_NAME = 'manatee_2026_rgb/27.44000,-82.46000';
  let customerId; let visitId; let server; let video; let picture; let dir;

  const call = async (method, url, { type = 'application/json', body } = {}) => {
    const reply = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers: body ? { 'Content-Type': type } : {}, body });
    return { status: reply.status, body: await reply.json() };
  };
  const film = (work = 'trapping') => call('POST', `/visits/${visitId}/video?work=${work}`, { type: 'video/mp4', body: video });
  const snap = (work = 'general', photos = [picture]) => call('POST', `/visits/${visitId}/photos`, { body: JSON.stringify({ work, photos }) });
  const whenRead = async (id) => {
    for (;;) {
      const { body: { capture } } = await call('GET', `/visits/${visitId}/captures/${id}`);
      if (!['waiting', 'reading'].includes(capture.status)) return capture;
      await new Promise((next) => { setTimeout(next, 50); });
    }
  };
  const says = (json) => mockAsk.mockResolvedValue({ ok: true, json, provider: primary.provider, usage: { input_tokens: 10000, output_tokens: 1000 }, failures: [] });
  const cost = async () => Number((await db('visit_captures').where({ scheduled_service_id: visitId }).sum({ cents: 'cost_cents' }).first()).cents);
  const NOTHING = { note: '', places: [], pictures: [] };

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'visit-capture-test-'));
    const file = path.join(dir, 'lap.mp4');
    if (mockHasFfmpeg) execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10:duration=4', '-f', 'lavfi', '-i', 'sine=duration=4', '-pix_fmt', 'yuv420p', '-shortest', file]);
    video = mockHasFfmpeg ? fs.readFileSync(file) : Buffer.from('a lap');
    mockLap.picture = await sharp({ create: { width: 320, height: 240, channels: 3, background: '#7a8' } }).jpeg().toBuffer();
    picture = `data:image/jpeg;base64,${mockLap.picture.toString('base64')}`;
    mockCountyPhoto.mockResolvedValue({ name: PHOTO_NAME, buffer: mockLap.picture });
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    config.s3 = { ...config.s3, bucket: 'test' };
    await db('technicians').insert([{ id: mine, name: 'Test Tech' }, { id: other, name: 'Other Tech' }]);
    await db('llm_model_prices').insert([primary, fallback].map(({ model, provider }) => ({ model_key: normalizeModelId(model), provider, source: 'test', source_model_id: model, input_per_mtok: 1, output_per_mtok: 5, fetched_at: new Date() }))).onConflict('model_key').merge();
  });
  beforeEach(async () => {
    process.env.GATE_VISIT_CAPTURE = 'true';
    Object.assign(mockStaff, { techRole: 'technician', technicianId: mine });
    mockStored.clear();
    mockAsk.mockReset();
    mockHear.mockReset().mockResolvedValue({ text: 'attic', timedWords: [{ text: 'attic', start: 1.1, end: 1.4 }] });
    [customerId, visitId] = [randomUUID(), randomUUID()];
    await db('customers').insert({ id: customerId, first_name: 'Test', last_name: 'Capture', phone: testPhone(), latitude: 27.44, longitude: -82.46, zip: '34202' });
    await db('scheduled_services').insert({
      id: visitId, customer_id: customerId, technician_id: mine, scheduled_date: etDateString(new Date()), service_type: 'Rodent Trapping', status: 'on_site',
    });
  });
  afterEach(async () => {
    delete process.env.VISIT_CAPTURE_MONTH_CAP_CENTS;
    await db('termite_stations').where({ customer_id: customerId }).del();
    await db('visit_captures').where({ scheduled_service_id: visitId }).del();
    await db('scheduled_services').where({ id: visitId }).del();
    await db('customers').where({ id: customerId }).del();
  });
  afterAll(async () => {
    delete process.env.GATE_VISIT_CAPTURE;
    fs.rmSync(dir, { recursive: true, force: true });
    // Both are let go whatever failed before, or the run would hang.
    server?.close();
    await db('technicians').whereIn('id', [mine, other]).del().finally(() => db.destroy());
  });

  it('answers 404 with the gate off, and 403 for another technician’s visit', async () => {
    mockStaff.technicianId = other;
    expect((await film()).status).toBe(403);
    delete process.env.GATE_VISIT_CAPTURE;
    expect(await film()).toEqual({ status: 404, body: { enabled: false } });
    expect(mockStored.size).toBe(0);
  });

  it('turns a filmed lap into a note, pins on the county photo and pictures', async () => {
    says({
      note: 'Droppings in the attic.',
      places: [{ name: 'Attic', frame: 2, on_map: true, x: 500, y: 250 }, { name: 'Garage', frame: 5, on_map: false, x: 0, y: 0 }],
      pictures: [{ frame: 2, caption: 'Trap in the attic', slot: 'none' }],
    });
    const { status, body: { capture: { id } } } = await film();
    expect(status).toBe(200);
    const capture = await whenRead(id);
    expect(capture).toMatchObject({
      status: 'ready', heard: true, note: 'Droppings in the attic.',
      places: [{ name: 'Attic', frame: 2, pin: { cx: 0.5, cy: 0.25 } }, { name: 'Garage', frame: 5, pin: null }],
      map: { photo: PHOTO_NAME, width: 640, height: 340, url: `https://storage.test/station-maps/${PHOTO_NAME}.jpg` },
    });
    expect(Object.keys(capture.stills)).toEqual(['2', '5']);
    expect(capture.stills[2]).toMatch(/^data:image\/jpeg;base64,\/9j/);
    const [, asked] = mockAsk.mock.calls[0];
    expect(asked.images.map((image) => image.label)).toEqual(['Aerial', ...Array.from({ length: 8 }, (_, i) => `Frame ${i + 1}`)]);
    // The next visit shows each saved trap with its picture, whatever the technician named it.
    const shape = (cx) => ({ type: 'circle', cx, cy: 0.5, r: 0.03 });
    const stations = [{ label: 'Garage door', shape: shape(0.2), from: { capture: id, place: 1 } }, { label: 'Shed', shape: shape(0.4) }, { label: 'Attic', shape: shape(0.6), from: { capture: id, place: 0 } }];
    await saveStationMap(db, { customerId, body: { program: 'trapping', stations }, onSaved: (idOf) => keepStations({ visitId, stations, idOf }) });
    const saved = Object.fromEntries((await db('termite_stations').where({ customer_id: customerId })).map((trap) => [trap.label, trap.id]));
    expect((await call('GET', `/visits/${visitId}?work=trapping`)).body).toEqual({
      enabled: true, video: true,
      pictures: { [saved.Attic]: `https://storage.test/visit-captures/${id}/still-2.jpg`, [saved['Garage door']]: `https://storage.test/visit-captures/${id}/still-5.jpg` },
    });
    // Said at 1.1 s, over the picture taken at 1.0 s.
    expect(asked.text).toContain('Frame 3: attic');
  });

  it('keeps the clear picture over a blurred one with more contrast', async () => {
    const stripes = (dark, light) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><defs><pattern id="p" width="8" height="8" patternUnits="userSpaceOnUse"><rect width="8" height="8" fill="${light}"/><rect width="4" height="8" fill="${dark}"/></pattern></defs><rect width="320" height="240" fill="url(#p)"/><rect width="160" height="240" fill="${dark}"/></svg>`);
    const [blurred, clear] = ['blurred.png', 'clear.png'].map((name) => path.join(dir, name));
    await sharp(stripes('#000', '#fff')).blur(8).toFile(blurred);
    await sharp(stripes('#777', '#999')).toFile(clear);
    expect((await pickFrames([{ at: 0, file: blurred }, { at: 0.5, file: clear }], 1)).map((frame) => frame.file)).toEqual([clear]);
  });

  it('listens only to the five minutes it looks at', async () => {
    const lap = path.join(dir, 'listen.mp4');
    fs.writeFileSync(lap, video);
    mockFfmpeg.mockClear();
    await framesOf(lap, dir);
    await wordsOf(lap, dir);
    const read = mockFfmpeg.mock.calls.map(([args]) => args.slice(args.indexOf('-t'), args.indexOf('-i') + 2));
    expect(read).toEqual([['-t', '300', '-i', lap], ['-t', '300', '-i', lap]]);
  });

  it('places no pins once the home has traps on its map', async () => {
    await db('termite_stations').insert({ customer_id: customerId, program: 'trapping', station_number: 1, geometry_image: '{}' });
    says({ ...NOTHING, places: [{ name: 'Attic', frame: 1, on_map: true, x: 500, y: 250 }] });
    const { body: { capture } } = await snap('trapping');
    expect(capture).toMatchObject({ places: [{ name: 'Attic', frame: 1, pin: null }], map: null, stills: {} });
    expect(mockAsk.mock.calls[0][1].images.map((image) => image.label)).toEqual(['Frame 1']);
    // Traps taken away since leave the map empty again.
    await db('termite_stations').where({ customer_id: customerId }).update({ is_active: false });
    expect((await snap('trapping')).body.capture.places).toEqual([{ name: 'Attic', frame: 1, pin: { cx: 0.5, cy: 0.25 } }]);
  });

  it('keeps the picture of each place it found in photos, and tells two in one room apart', async () => {
    says({ ...NOTHING, places: [{ name: 'Garage', frame: 1, on_map: false, x: 0, y: 0 }, { name: 'Garage', frame: 1, on_map: false, x: 0, y: 0 }] });
    const { body: { capture } } = await snap('trapping');
    expect(capture.places.map((place) => place.name)).toEqual(['Garage', 'Garage 2']);
    expect([...mockStored.keys()]).toContain(`visit-captures/${capture.id}/still-1.jpg`);
  });

  it('keeps wording off a caption that would refuse the finished visit', async () => {
    says({ ...NOTHING, pictures: [{ frame: 1, caption: 'Completely safe and guaranteed pest free', slot: 'none' }, { frame: 1, caption: 'Ant trail by the door', slot: 'none' }] });
    const { body: { capture } } = await snap();
    expect(capture.pictures.map((one) => one.caption)).toEqual(['', 'Ant trail by the door']);
  });

  it('fills each named lawn photo once', async () => {
    says({ ...NOTHING, pictures: [{ frame: 1, caption: 'Front lawn', slot: 'front' }, { frame: 1, caption: 'Front again', slot: 'front' }] });
    expect((await snap('lawn')).body.capture.pictures.map((one) => one.slot)).toEqual(['front', null]);
  });

  it('charges what a read really cost', async () => {
    says(NOTHING);
    await snap();
    // 10,000 in at $1 and 1,000 out at $5 a million.
    expect(await cost()).toBeCloseTo(1.5, 3);
  });

  it('sends nothing once the month has no room, also for reads at the same moment', async () => {
    says(NOTHING);
    // One read books 1.32 + 4.096 cents before it is sent: two never fit in 6.
    const before = Number((await db('visit_captures').sum({ cents: 'cost_cents' }).first()).cents) || 0;
    process.env.VISIT_CAPTURE_MONTH_CAP_CENTS = String(before + 6);
    let open;
    mockAsk.mockImplementation(() => new Promise((answer) => { open = () => answer({ ok: true, json: NOTHING, provider: primary.provider, usage: { input_tokens: 10000, output_tokens: 1000 }, failures: [] }); }));
    const both = [snap(), snap()];
    const refused = await Promise.race(both);
    expect(refused).toEqual({ status: 409, body: { error: 'This month’s limit for AI reading is used up. Fill in the form by hand.' } });
    open();
    expect((await Promise.all(both)).map((reply) => reply.status).sort()).toEqual([200, 409]);
    expect(mockAsk).toHaveBeenCalledTimes(1);
  });

  it('counts a read in the month it runs, not the month it was filmed', async () => {
    process.env.VISIT_CAPTURE_MONTH_CAP_CENTS = String(await budget.monthCents(db) + 100);
    const lastMonth = new Date(Date.now() - 40 * 86400000);
    const filmed = { scheduled_service_id: visitId, work: 'trapping', created_at: lastMonth, updated_at: lastMonth };
    const [one, two] = await db('visit_captures').insert([filmed, filmed]).returning('id');
    expect(await budget.book(one.id, 60)).toBe(true);
    expect(await budget.book(two.id, 60)).toBe(false);
    expect(await cost()).toBe(60);
  });

  it('says so when no model answers, and keeps the most it may have cost', async () => {
    mockAsk.mockResolvedValue({ ok: false, reason: 'all_providers_failed', failures: [{ provider: primary.provider, reason: 'gemini_timeout' }] });
    expect(await snap()).toEqual({ status: 502, body: { error: 'The pictures could not be read. Fill in the form by hand.' } });
    expect(await cost()).toBeGreaterThan(5);
  });

  it('takes a video on every kind of visit, and stops at $25 a month unless another limit is set', async () => {
    says(NOTHING);
    for (const work of Object.keys(WORK)) {
      const { status, body } = await film(work);
      expect([work, status]).toEqual([work, 200]);
      expect((await whenRead(body.capture.id)).status).toBe('ready');
      expect((await call('GET', `/visits/${visitId}?work=${work}`)).body).toMatchObject({ enabled: true, video: true });
    }
    expect(budget.capCents()).toBe(2500);
  });

  it('reads the pictures when the talking could not be heard, and says it was not', async () => {
    mockHear.mockRejectedValue(new Error('down'));
    says(NOTHING);
    const { body: { capture: { id } } } = await film('lawn');
    expect(await whenRead(id)).toMatchObject({ status: 'ready', heard: false });
  });

  it('refuses work it does not know, a file that is not a video, and one that is too large', async () => {
    expect((await film('toString')).status).toBe(400);
    expect((await call('POST', `/visits/${visitId}/video?work=lawn`, { type: 'image/png', body: 'x' })).status).toBe(415);
    expect(() => checkVideo({ contentType: 'video/mp4', bytes: MAX_BYTES + 1 })).toThrow('too large');
    expect((await snap('general', ['data:image/jpeg;base64,AAAA'])).status).toBe(400);
    expect(await db('visit_captures').where({ scheduled_service_id: visitId })).toEqual([]);
  });
});
