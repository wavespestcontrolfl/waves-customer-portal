'use strict';

const http = require('http');
const express = require('express');
const sharp = require('sharp');

const mockS3Send = jest.fn(async () => ({}));
const mockSignedUrl = jest.fn(async () => 'https://s3.example.test/signed-photo.jpg');
const mockFetchAerial = jest.fn();
const mockFetchFootprint = jest.fn();
const mockDbFirst = jest.fn();

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(() => ({ send: mockS3Send })),
  PutObjectCommand: jest.fn((args) => ({ type: 'PutObject', args })),
  GetObjectCommand: jest.fn((args) => ({ type: 'GetObject', args })),
}));
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: (...a) => mockSignedUrl(...a) }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => (req.headers['x-test-admin'] === '1' ? next() : res.status(401).json({ error: 'Unauthorized' })),
  requireAdmin: (_req, _res, next) => next(),
}));
jest.mock('../models/db', () => jest.fn(() => ({ where: () => ({ first: (...a) => mockDbFirst(...a) }) })));
jest.mock('../config', () => ({ s3: { bucket: 'waves-test-bucket', region: 'us-east-1' } }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/roof-imagery-geometry', () => {
  const actual = jest.requireActual('../services/roof-imagery-geometry');
  return { ...actual, fetchGeoreferencedAerial: (...a) => mockFetchAerial(...a) };
});
jest.mock('../services/exclusion-starter-footprint', () => ({
  fetchStarterFootprint: (...a) => mockFetchFootprint(...a),
}));

const router = require('../routes/admin-exclusion-imagery');
const EST_ID = '11111111-1111-4111-8111-111111111111';

describe('POST /api/admin/exclusion-imagery & /photo ($0 imagery + S3 proof upload)', () => {
  let server;
  let baseUrl;
  let tinyJpg;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/admin/exclusion-imagery', router);
    server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s)); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    tinyJpg = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 90, g: 110, b: 120 } } }).jpeg().toBuffer();
  });

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => { jest.clearAllMocks(); });

  test('rejects unauthenticated requests with 401', async () => {
    const res = await fetch(`${baseUrl}/api/admin/exclusion-imagery`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lat: 27.49, lng: -82.57 }),
    });
    expect(res.status).toBe(401);
  });

  test('returns $0 georeferenced aerial, non-billable starter wall outline, and Street View / Look Around links', async () => {
    mockFetchAerial.mockResolvedValue({
      imageUrl: 'https://www.mymanatee.org/gisimg/rest/services/2026/AERIAL_2026_RGB/ImageServer/exportImage?f=image',
      source: 'manatee_2026_rgb', year: 2026, label: 'Manatee County 2026 (3-inch)', resolutionM: 0.0762, fallbackUsed: false,
      frame: { groundWidthM: 60, groundHeightM: 60, halfM: 30, centerLat: 27.49, centerLng: -82.57 },
    });
    mockFetchFootprint.mockResolvedValue({
      source: 'fema_usa_structures', kind: 'starter_wall_outline', autoBillable: false, perimeterFt: 184,
      points: [{ x: 0.25, y: 0.25 }, { x: 0.75, y: 0.25 }, { x: 0.75, y: 0.75 }, { x: 0.25, y: 0.75 }],
    });

    const res = await fetch(`${baseUrl}/api/admin/exclusion-imagery`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-admin': '1' },
      body: JSON.stringify({ lat: 27.49, lng: -82.57, county: 'Manatee' }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.status).toBe('ok');
    expect(body.imagery_meta.source).toBe('manatee_2026_rgb');
    expect(body.starter_footprint.autoBillable).toBe(false);
    expect(body.reference_links.streetView).toContain('google.com/maps/@?api=1&map_action=pano');
    expect(body.reference_links.appleLookAround).toContain('maps.apple.com');
  });

  test('falls back cleanly to white_canvas with $0 reference links when aerial imagery is unavailable', async () => {
    mockFetchAerial.mockResolvedValue(null);
    const res = await fetch(`${baseUrl}/api/admin/exclusion-imagery`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-admin': '1' },
      body: JSON.stringify({ lat: 27.33, lng: -82.53, county: 'Sarasota' }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.status).toBe('white_canvas');
    expect(body.image_url).toBeNull();
    expect(body.reference_links.streetView).toBeTruthy();
  });

  test('uploads compressed JPEG under service-photos/exclusion-studio/<estimateId>/ and returns photoKey + presigned photoUrl', async () => {
    mockDbFirst.mockResolvedValue({ id: EST_ID });
    const form = new FormData();
    form.append('estimateId', EST_ID);
    form.append('photo', new Blob([tinyJpg], { type: 'image/jpeg' }), 'entry-gap.jpg');
    const res = await fetch(`${baseUrl}/api/admin/exclusion-imagery/photo`, {
      method: 'POST', headers: { 'x-test-admin': '1' }, body: form,
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.photoKey).toMatch(new RegExp(`^service-photos/exclusion-studio/${EST_ID}/[0-9a-f-]{36}\\.jpg$`));
    expect(body.photoUrl).toBe('https://s3.example.test/signed-photo.jpg');
    expect(mockS3Send).toHaveBeenCalledTimes(1);
  });

  test('returns 404 when estimateId does not exist and 400 for invalid UUID', async () => {
    const badForm = new FormData();
    badForm.append('estimateId', 'not-a-uuid');
    badForm.append('photo', new Blob([tinyJpg], { type: 'image/jpeg' }), 'gap.jpg');
    const badUuid = await fetch(`${baseUrl}/api/admin/exclusion-imagery/photo`, {
      method: 'POST', headers: { 'x-test-admin': '1' }, body: badForm,
    });
    expect(badUuid.status).toBe(400);

    mockDbFirst.mockResolvedValue(null);
    const missingForm = new FormData();
    missingForm.append('estimateId', EST_ID);
    missingForm.append('photo', new Blob([tinyJpg], { type: 'image/jpeg' }), 'gap.jpg');
    const missing = await fetch(`${baseUrl}/api/admin/exclusion-imagery/photo`, {
      method: 'POST', headers: { 'x-test-admin': '1' }, body: missingForm,
    });
    expect(missing.status).toBe(404);
  });
});
