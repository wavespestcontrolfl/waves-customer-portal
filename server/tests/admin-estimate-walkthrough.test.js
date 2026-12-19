'use strict';

const http = require('node:http');
const express = require('express');
const sharp = require('sharp');

let mockAuth = { ok: true, role: 'admin', technicianId: '11111111-1111-4111-8111-111111111111' };

jest.mock('../services/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));
jest.mock('../services/photos', () => ({
  CUSTOMER_DWELL_TTL_SECONDS: 86400,
  putPhotoBuffer: jest.fn(async () => {}),
  deletePhoto: jest.fn(async () => {}),
  getViewUrl: jest.fn(async (key) => `https://signed.example/${encodeURIComponent(key)}`),
}));
jest.mock('../services/heic-to-jpeg', () => ({
  MAX_HEIC_BYTES: 5 * 1024 * 1024,
  convertHeicToJpeg: jest.fn(),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    if (!mockAuth.ok) return res.status(401).json({ error: 'Unauthorized' });
    req.technicianId = mockAuth.technicianId;
    req.adminRole = mockAuth.role;
    return next();
  },
  requireAdmin: (req, res, next) => {
    if (mockAuth.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    return next();
  },
}));

const PhotoService = require('../services/photos');
const { convertHeicToJpeg } = require('../services/heic-to-jpeg');
const walkthroughService = require('../services/estimate-walkthrough-photos');
const {
  detectImageType,
  normalizeUploadedPhoto,
} = walkthroughService;

describe('estimate walkthrough image normalization and EXIF stripping', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('detects JPEG, PNG, WebP, and HEIC magic bytes and rejects non-images', async () => {
    const jpeg = await sharp({ create: { width: 32, height: 24, channels: 3, background: { r: 20, g: 80, b: 120 } } }).jpeg().toBuffer();
    const png = await sharp({ create: { width: 32, height: 24, channels: 3, background: { r: 20, g: 80, b: 120 } } }).png().toBuffer();
    const webp = await sharp({ create: { width: 32, height: 24, channels: 3, background: { r: 20, g: 80, b: 120 } } }).webp().toBuffer();
    const heicFake = Buffer.from('00000018667479706865696300000000', 'hex');

    expect(detectImageType(jpeg)).toBe('jpeg');
    expect(detectImageType(png)).toBe('png');
    expect(detectImageType(webp)).toBe('webp');
    expect(detectImageType(heicFake)).toBe('heic');
    expect(detectImageType(Buffer.from('<html>not an image</html>'))).toBeNull();
  });

  test('strips EXIF metadata and downscales oversized photos to <= 1400px JPEG', async () => {
    const withExif = await sharp({
      create: { width: 2000, height: 1000, channels: 3, background: { r: 60, g: 120, b: 40 } },
    })
      .withExif({ IFD0: { Make: 'SyntheticCam', Copyright: 'Private GPS Test' } })
      .jpeg()
      .toBuffer();

    const beforeMeta = await sharp(withExif).metadata();
    expect(beforeMeta.exif).toBeDefined();

    const cleaned = await normalizeUploadedPhoto(withExif);
    const afterMeta = await sharp(cleaned).metadata();
    expect(afterMeta.format).toBe('jpeg');
    expect(afterMeta.exif).toBeUndefined();
    expect(afterMeta.width).toBeLessThanOrEqual(1400);
    expect(afterMeta.height).toBeLessThanOrEqual(1400);
  });

  test('routes HEIC through isolated worker and surfaces 503 when converter is busy', async () => {
    const validJpeg = await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 10, g: 20, b: 30 } } }).jpeg().toBuffer();
    const heicBuf = Buffer.concat([Buffer.from('000000186674797068656963', 'hex'), Buffer.alloc(64)]);

    convertHeicToJpeg.mockResolvedValueOnce(validJpeg);
    const out = await normalizeUploadedPhoto(heicBuf);
    expect(convertHeicToJpeg).toHaveBeenCalledTimes(1);
    expect(detectImageType(out)).toBe('jpeg');

    convertHeicToJpeg.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'HEIC_CAPACITY' }));
    await expect(normalizeUploadedPhoto(heicBuf)).rejects.toMatchObject({ statusCode: 503, isOperational: true });
  });

  test('rejects empty, oversized, and non-image uploads with clear operational errors', async () => {
    await expect(normalizeUploadedPhoto(Buffer.alloc(0))).rejects.toMatchObject({ statusCode: 400 });
    await expect(normalizeUploadedPhoto(Buffer.alloc(10 * 1024 * 1024 + 1))).rejects.toMatchObject({ statusCode: 413 });
    await expect(normalizeUploadedPhoto(Buffer.from('plain text payload'))).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('admin estimate walkthrough HTTP router guards', () => {
  let server;
  let baseUrl;
  const EST_ID = '22222222-2222-4222-8222-222222222222';

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/admin/estimates', require('../routes/admin-estimate-walkthrough'));
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    mockAuth = { ok: true, role: 'admin', technicianId: '11111111-1111-4111-8111-111111111111' };
    delete process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH;
    jest.clearAllMocks();
  });

  test('returns 404 { enabled: false } across all routes when dark gate is off', async () => {
    const r1 = await fetch(`${baseUrl}/api/admin/estimates/${EST_ID}/walkthrough-photos`);
    expect(r1.status).toBe(404);
    expect(await r1.json()).toMatchObject({ enabled: false });

    const r2 = await fetch(`${baseUrl}/api/admin/estimates/${EST_ID}/walkthrough-photos`, { method: 'POST' });
    expect(r2.status).toBe(404);
    expect(PhotoService.putPhotoBuffer).not.toHaveBeenCalled();

    const r3 = await fetch(`${baseUrl}/api/admin/estimates/${EST_ID}/walkthrough-photos/publish`, { method: 'POST' });
    expect(r3.status).toBe(404);
  });

  test('blocks unauthenticated and non-admin callers before gate or upload parsing', async () => {
    process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH = 'true';
    mockAuth = { ok: false, role: 'admin' };
    const r1 = await fetch(`${baseUrl}/api/admin/estimates/${EST_ID}/walkthrough-photos`);
    expect(r1.status).toBe(401);

    mockAuth = { ok: true, role: 'technician' };
    const r2 = await fetch(`${baseUrl}/api/admin/estimates/${EST_ID}/walkthrough-photos`, { method: 'POST' });
    expect(r2.status).toBe(403);
  });

  test('captures upload origin before reading multipart body and requires a photo file', async () => {
    process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH = 'true';
    const originSpy = jest.spyOn(walkthroughService, 'captureUploadOrigin').mockResolvedValueOnce({
      estimate: { id: EST_ID, address: '200 Synthetic Grove Rd, Bradenton, FL 34212', customer_id: null, customer_changes: 0 },
      origin: { customerId: null, customerChanges: 0, address: '200 Synthetic Grove Rd, Bradenton, FL 34212' },
    });
    const form = new FormData();
    form.append('title', 'No file attached');
    const res = await fetch(`${baseUrl}/api/admin/estimates/${EST_ID}/walkthrough-photos`, { method: 'POST', body: form });
    expect(originSpy).toHaveBeenCalledWith(EST_ID);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: /Select a photo/i });
    originSpy.mockRestore();
  });

  test('returns 503 when explicit publish snapshot storage is skipped', async () => {
    process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH = 'true';
    const pubSpy = jest.spyOn(walkthroughService, 'publishWalkthroughPhotos').mockResolvedValueOnce({
      status: 'skipped',
      publishedCount: 0,
      skippedCount: 0,
      skippedReasons: ['storage_error'],
      publishedAt: new Date().toISOString(),
    });
    const res = await fetch(`${baseUrl}/api/admin/estimates/${EST_ID}/walkthrough-photos/publish`, { method: 'POST' });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: /Could not publish/i });
    pubSpy.mockRestore();
  });
});
