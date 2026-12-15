// /api/social/series/media + /posts — the weekly series job's intake (owner
// decision 2026-11-01). Contract: 404 while the token is unset, 401 on a bad
// bearer, a body parsed only after auth, 400 { ok, reason, detail } on every
// refusal, and ONE scheduled social_media_posts row per series id.

const mockInserts = [];
const mockConflictArgs = [];
const mockExisting = { row: null };
const mockInsertResult = { skip: false, error: null };
// GET /numbers reads: rows per table, plus every where/limit call it made.
const mockReads = { social_media_posts: [], social_post_engagement: [], error: null, calls: [] };
jest.mock('../models/db', () => {
  const db = jest.fn((table) => {
    const b = {};
    const note = (name) => jest.fn((...args) => { mockReads.calls.push({ table, name, args }); return b; });
    b.whereIn = note('whereIn');
    b.whereNotNull = note('whereNotNull');
    b.orderBy = note('orderBy');
    b.limit = note('limit');
    b.select = jest.fn(async (...args) => {
      mockReads.calls.push({ table, name: 'select', args });
      if (mockReads.error) throw mockReads.error;
      return mockReads[table] || [];
    });
    b.insert = jest.fn((row) => {
      if (mockInsertResult.error) throw mockInsertResult.error;
      b.row = row;
      return b;
    });
    b.onConflict = jest.fn((arg) => { mockConflictArgs.push(arg); return b; });
    b.ignore = jest.fn(() => b);
    b.returning = jest.fn(async () => {
      if (mockInsertResult.skip) return [];
      mockInserts.push({ table, row: b.row });
      return [{ id: 'row-1', scheduled_for: new Date(b.row.scheduled_for) }];
    });
    b.where = jest.fn((...args) => { mockReads.calls.push({ table, name: 'where', args }); return b; });
    b.first = jest.fn(async () => mockExisting.row);
    return b;
  });
  db.raw = (sql) => ({ sql });
  return db;
});
const mockUploadImage = jest.fn();
const mockUploadVideo = jest.fn();
const mockFlags = {};
const mockLinkedin = { configured: true, getStatus: jest.fn() };
jest.mock('../services/linkedin', () => mockLinkedin);
jest.mock('../services/social-media', () => ({
  SOCIAL_FLAGS: mockFlags,
  uploadImageToS3: (...a) => mockUploadImage(...a),
  uploadVideoToS3: (...a) => mockUploadVideo(...a),
  // Stand-in for the publisher's own check: one banned phrase, one length cap.
  validateContent: (text, platform) => {
    const issues = [];
    if (/guaranteed/i.test(text)) issues.push('Contains safety overclaim');
    if (platform === 'facebook' && text.length > 500) issues.push('Content exceeds facebook limit');
    return issues.length ? { valid: false, issues } : { valid: true, issues: [] };
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const express = require('express');
const router = require('../routes/social-series-ingest');
const { noStore } = require('../middleware/no-store');

const TOKEN = 'series-test-token-0123456789';
const CDN = 'cdn.example.com';
// What POST /media mints (uploadImageToS3 / uploadVideoToS3 under a series-<uuid> name).
const IMG_URL = `https://${CDN}/social-media/series-11111111-2222-4333-8444-555555555555.jpg`;
const VID_URL = `https://${CDN}/social-media/series-66666666-7777-4888-9999-000000000000.mp4`;
const NOW = Date.parse('2026-11-02T12:00:00Z');

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const MP4 = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(32)]);

function appServer() {
  const app = express();
  app.use('/api/social/series', ...router.ingestPreParsers);
  app.use('/api/social/series', router);
  const server = app.listen(0);
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

let server; let baseUrl;
beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask'], now: NOW });
  mockInserts.length = 0;
  mockConflictArgs.length = 0;
  mockExisting.row = null;
  mockInsertResult.skip = false;
  mockInsertResult.error = null;
  mockReads.social_media_posts = [];
  mockReads.social_post_engagement = [];
  mockReads.error = null;
  mockReads.calls = [];
  mockUploadImage.mockReset();
  mockUploadVideo.mockReset();
  mockLinkedin.configured = true;
  mockLinkedin.getStatus.mockReset();
  mockLinkedin.getStatus.mockResolvedValue({
    connected: true,
    companyId: '123456',
    orgVerified: true,
    scope: 'w_organization_social r_organization_social',
  });
  Object.assign(mockFlags, {
    automationEnabled: true,
    scheduledPosts: true,
    facebookEnabled: true,
    instagramEnabled: true,
    gbpEnabled: true,
    linkedinEnabled: true,
  });
  process.env.NODE_ENV = 'test';
  process.env.SOCIAL_SERIES_INGEST_TOKEN = TOKEN;
  process.env.SOCIAL_MEDIA_CDN_DOMAIN = CDN;
  ({ server, baseUrl } = appServer());
});
afterEach(async () => {
  jest.useRealTimers();
  await new Promise((resolve) => server.close(resolve));
  delete process.env.SOCIAL_SERIES_INGEST_TOKEN;
  delete process.env.SOCIAL_MEDIA_CDN_DOMAIN;
});

async function call(path, { method = 'POST', body, type = 'application/json', token = TOKEN } = {}) {
  const res = await fetch(`${baseUrl}/api/social/series${path}`, {
    method,
    headers: { ...(type ? { 'content-type': type } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : (Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body)),
  });
  return { status: res.status, headers: res.headers, json: await res.json() };
}
const post = (body, opts) => call('/posts', { body, ...opts });

const good = (over = {}) => ({
  id: 'week-12-pest-myths',
  title: 'Week 12: pest myths',
  platforms: ['facebook', 'instagram', 'gmb'],
  caption: 'Week 12: three pest myths about Florida homes.',
  mediaUrl: IMG_URL,
  gbpLocation: 'Sarasota',
  scheduleDate: '2026-11-03T09:00:00-05:00',
  ...over,
});

describe('auth and the dark route', () => {
  test('every method and path is the generic 404 while the token is unset', async () => {
    delete process.env.SOCIAL_SERIES_INGEST_TOKEN;
    for (const [method, path] of [['POST', '/posts'], ['POST', '/media'], ['OPTIONS', '/posts'], ['GET', '/anything'], ['GET', '/numbers']]) {
      const res = await fetch(`${baseUrl}/api/social/series${path}`, { method });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: `Route not found: ${method} /api/social/series${path}` });
    }
    expect(mockInserts).toHaveLength(0);
  });

  test('401 on a wrong or missing bearer, before any body is parsed', async () => {
    expect((await post(good(), { token: 'nope' })).json).toEqual({ ok: false, reason: 'invalid_token' });
    expect((await post(good(), { token: null })).status).toBe(401);
    // a malformed body with a bad token is still 401, never 400
    expect((await post('{not json', { token: 'nope' })).status).toBe(401);
    expect((await call('/media', { body: JPEG, type: 'image/jpeg', token: 'nope' })).status).toBe(401);
    expect(mockInserts).toHaveLength(0);
    expect(mockUploadImage).not.toHaveBeenCalled();
  });

  test('privacy headers on the dark 404, the 401 and a 201', async () => {
    const check = (res) => {
      expect(res.headers.get('cache-control')).toContain('no-store');
      expect(res.headers.get('x-robots-tag')).toContain('noindex');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    };
    check(await post(good(), { token: 'nope' }));
    check(await post(good()));
    delete process.env.SOCIAL_SERIES_INGEST_TOKEN;
    check(await post(good()));
  });

  test('layer order: privacy headers, dark, limiter, auth, parsers, body errors; each route starts dark then auth', () => {
    const { darkUnlessConfigured, ingestAuth, ingestBodyErrorHandler } = router._private;
    const chain = router.ingestPreParsers;
    expect(chain[0]).toBe(noStore);
    expect(chain[1]).toBe(darkUnlessConfigured);
    expect(chain[3]).toBe(ingestAuth);
    expect(chain[chain.length - 1]).toBe(ingestBodyErrorHandler);
    for (const layer of router.stack.filter((l) => l.route)) {
      expect(layer.route.stack[0].handle).toBe(darkUnlessConfigured);
      expect(layer.route.stack[1].handle).toBe(ingestAuth);
      expect(layer.route.stack.map((l) => l.handle)).not.toContain(chain[2]);
    }
  });

  test('an invalid JSON body is 400 and an oversized one 413, only after auth', async () => {
    expect((await post('{not json')).json).toEqual({ ok: false, reason: 'invalid_json' });
    const big = await post(JSON.stringify({ id: 'x', caption: 'c'.repeat(300 * 1024) }));
    expect(big.status).toBe(413);
    expect(big.json.reason).toBe('payload_too_large');
    // Express routes /POSTS to the same handler, so the cap must apply there too.
    const upper = await call('/POSTS', { body: JSON.stringify({ id: 'x', caption: 'c'.repeat(300 * 1024) }) });
    expect(upper.status).toBe(413);
  });
});

describe('POST /posts validation', () => {
  const refused = async (over, reason) => {
    const { status, json } = await post(good(over));
    expect(status).toBe(400);
    expect(json).toMatchObject({ ok: false, reason });
    expect(typeof json.detail).toBe('string');
    expect(mockInserts).toHaveLength(0);
  };

  test('a bad id', async () => {
    await refused({ id: 'has spaces' }, 'invalid_id');
    await refused({ id: '' }, 'invalid_id');
    await refused({ id: 'x'.repeat(121) }, 'invalid_id');
    await refused({ id: undefined }, 'invalid_id');
  });

  test('platforms: unknown, empty, repeated (gmb and gbp are one channel)', async () => {
    await refused({ platforms: ['tiktok'] }, 'invalid_platforms');
    await refused({ platforms: ['x'] }, 'invalid_platforms');
    await refused({ platforms: [] }, 'invalid_platforms');
    await refused({ platforms: ['facebook', 'facebook'] }, 'invalid_platforms');
    await refused({ platforms: ['gmb', 'gbp'], gbpLocation: 'all' }, 'invalid_platforms');
  });

  test('a caption is required', async () => {
    await refused({ caption: '   ' }, 'invalid_caption');
    await refused({ caption: undefined }, 'invalid_caption');
    await refused({ captionByPlatform: { tiktok: 'x' } }, 'invalid_caption');
  });

  test('instagram needs media; a video needs media and cannot go to gbp or linkedin', async () => {
    await refused({ mediaUrl: undefined, platforms: ['instagram'] }, 'media_required');
    await refused({ mediaUrl: undefined, isVideo: true, platforms: ['facebook'] }, 'media_required');
    await refused({ isVideo: true, mediaUrl: VID_URL, platforms: ['facebook', 'gbp'] }, 'video_not_supported_on_gbp');
    await refused({ isVideo: true, mediaUrl: VID_URL, platforms: ['facebook', 'linkedin'] }, 'video_not_supported_on_linkedin');
  });

  test('mediaUrl must be a URL /media minted: https, the social CDN host, a series-<uuid> path', async () => {
    await refused({ mediaUrl: 'https://evil.example.com/a.jpg' }, 'invalid_media_url');
    // Another object on the same CDN (a studio image, a blog hero) is refused.
    await refused({ mediaUrl: `https://${CDN}/social-media/studio-ai-scene.jpg` }, 'invalid_media_url');
    await refused({ mediaUrl: `https://${CDN}/social-media/series-1.jpg` }, 'invalid_media_url');
    await refused({ mediaUrl: `${IMG_URL}?x=1` }, 'invalid_media_url');
    await refused({ mediaUrl: IMG_URL.replace('.jpg', '.png') }, 'invalid_media_url');
    await refused({ mediaUrl: `http://${CDN}/a.jpg` }, 'invalid_media_url');
    await refused({ mediaUrl: `https://${CDN}.evil.example.com/a.jpg` }, 'invalid_media_url');
    await refused({ mediaUrl: `https://user@evil.example.com@${CDN}/a.jpg` }, 'invalid_media_url');
    await refused({ mediaUrl: 'not a url' }, 'invalid_media_url');
    delete process.env.SOCIAL_MEDIA_CDN_DOMAIN;
    await refused({}, 'invalid_media_url');
  });

  test('the media kind must match isVideo', async () => {
    await refused({ platforms: ['facebook'], mediaUrl: VID_URL }, 'media_kind_mismatch');
    await refused({ platforms: ['facebook'], mediaUrl: IMG_URL, isVideo: true }, 'media_kind_mismatch');
  });

  test('gbp needs a known location', async () => {
    await refused({ gbpLocation: 'Atlantis' }, 'unknown_gbp_location');
    await refused({ gbpLocation: undefined }, 'unknown_gbp_location');
  });

  test('scheduleDate: needs an offset, not > 1 h past, not > 60 days ahead', async () => {
    await refused({ scheduleDate: '2026-11-03T09:00:00' }, 'invalid_schedule_date');
    await refused({ scheduleDate: 'tomorrow' }, 'invalid_schedule_date');
    await refused({ scheduleDate: '2026-11-02T10:30:00Z' }, 'schedule_date_in_past');
    await refused({ scheduleDate: '2027-02-01T12:00:00Z' }, 'schedule_date_too_far');
  });

  test('copy that the publisher would refuse, GBP over 1500 chars, and LinkedIn over 3000 chars', async () => {
    await refused({ caption: 'Guaranteed results!' }, 'content_rejected');
    await refused({ platforms: ['gbp'], mediaUrl: undefined, caption: 'g'.repeat(1501) }, 'caption_too_long');
    await refused({ platforms: ['linkedin'], mediaUrl: undefined, gbpLocation: undefined, caption: 'l'.repeat(3001) }, 'caption_too_long');
    await refused({ platforms: ['facebook'], mediaUrl: undefined, caption: 'f'.repeat(501) }, 'content_rejected');
  });

  test('a body that is not an object', async () => {
    const { status, json } = await post('[1]');
    expect(status).toBe(400);
    expect(json.reason).toBe('invalid_body');
  });
});

describe('POST /posts storage', () => {
  test('201 and ONE scheduled row with the exact stored shape', async () => {
    const { status, json } = await post(good({
      captionByPlatform: { instagram: 'IG copy', gmb: 'GBP copy' },
    }));
    expect(status).toBe(201);
    expect(json).toEqual({ ok: true, id: 'row-1', deduped: false, scheduledFor: '2026-11-03T14:00:00.000Z' });
    expect(mockInserts).toHaveLength(1);
    const { table, row } = mockInserts[0];
    expect(table).toBe('social_media_posts');
    expect(row).toMatchObject({
      title: 'Week 12: pest myths',
      description: 'Week 12: three pest myths about Florida homes.',
      source_type: 'series',
      source_guid: 'series:week-12-pest-myths',
      status: 'scheduled',
      publish_status: 'pending',
      scheduled_for: '2026-11-03T14:00:00.000Z',
      image_url: IMG_URL,
      video_url: null,
    });
    // jsonb columns are sent as JSON text, requested channels only (gbp spelling)
    expect(JSON.parse(row.platforms_posted)).toEqual(['facebook', 'instagram', 'gbp']);
    expect(JSON.parse(row.custom_content)).toEqual({
      facebook: 'Week 12: three pest myths about Florida homes.',
      instagram: 'IG copy',
      gbp: 'GBP copy',
    });
    expect(JSON.parse(row.gbp_location_ids)).toEqual(['sarasota']);
    expect(row.created_at).toBeInstanceOf(Date);
    // the insert is idempotent on the partial unique index
    expect(mockConflictArgs[0].sql).toBe("(source_guid) where source_type = 'series'");
  });

  test('title defaults to the id; omitted scheduleDate is now; gbpLocation all stores null; a video row stores video_url', async () => {
    const { status } = await post({
      id: 'reel-1',
      platforms: ['facebook', 'gbp'].filter((p) => p !== 'gbp'),
      caption: 'A short reel.',
      mediaUrl: VID_URL,
      isVideo: true,
    });
    expect(status).toBe(201);
    const { row } = mockInserts[0];
    expect(row.title).toBe('reel-1');
    expect(row.scheduled_for).toBe(new Date(NOW).toISOString());
    expect(row.video_url).toBe(VID_URL);
    expect(row.image_url).toBeNull();
    expect(row.gbp_location_ids).toBeNull();
    expect(JSON.parse(row.custom_content)).toEqual({ facebook: 'A short reel.' });

    mockInserts.length = 0;
    await post(good({ id: 'all-locs', gbpLocation: 'all' }));
    expect(mockInserts[0].row.gbp_location_ids).toBeNull();
    expect(JSON.parse(mockInserts[0].row.custom_content).gbp).toBeTruthy();
  });

  test('a location id, a name and a service city all resolve; gbp spelling gmb or gbp both work', async () => {
    for (const [spelling, location, expected] of [['gbp', 'venice', ['venice']], ['gmb', 'Lakewood Ranch', ['bradenton']], ['gbp', 'siesta key', ['sarasota']]]) {
      mockInserts.length = 0;
      await post(good({ platforms: [spelling], mediaUrl: undefined, gbpLocation: location }));
      expect(JSON.parse(mockInserts[0].row.gbp_location_ids)).toEqual(expected);
    }
  });

  test('linkedin is accepted alone or paired with gmb and respects captionByPlatform.linkedin', async () => {
    const solo = await post(good({
      id: 'week-12-linkedin-only',
      platforms: ['linkedin'],
      gbpLocation: undefined,
      captionByPlatform: { linkedin: 'LinkedIn specific copy.' },
    }));
    expect(solo.status).toBe(201);
    expect(JSON.parse(mockInserts[0].row.platforms_posted)).toEqual(['linkedin']);
    expect(JSON.parse(mockInserts[0].row.custom_content)).toEqual({ linkedin: 'LinkedIn specific copy.' });
    expect(mockInserts[0].row.gbp_location_ids).toBeNull();
    expect(mockInserts[0].row.image_url).toBe(IMG_URL);

    mockInserts.length = 0;
    const paired = await post(good({
      id: 'week-12-gbp-linkedin',
      platforms: ['gmb', 'linkedin'],
      gbpLocation: 'Bradenton',
    }));
    expect(paired.status).toBe(201);
    expect(JSON.parse(mockInserts[0].row.platforms_posted)).toEqual(['gbp', 'linkedin']);
    expect(JSON.parse(mockInserts[0].row.gbp_location_ids)).toEqual(['bradenton']);
    expect(mockInserts[0].row.image_url).toBe(IMG_URL);
  });

  test('a stored id answers deduped before the time window and the switches: a retry never reads as failed', async () => {
    mockExisting.row = { id: 'row-old', scheduled_for: new Date('2026-10-01T13:05:00Z') };
    const late = await post(good({ scheduleDate: '2026-10-01T09:05:00-04:00' }));
    expect(late.status).toBe(200);
    expect(late.json).toMatchObject({ ok: true, id: 'row-old', deduped: true });
    mockFlags.scheduledPosts = false;
    mockFlags.instagramEnabled = false;
    expect((await post(good())).json).toMatchObject({ ok: true, id: 'row-old', deduped: true });
    expect(mockInserts).toHaveLength(0);
  });

  test('a failed dedupe lookup is a retryable 503', async () => {
    const db = require('../models/db');
    db.mockImplementationOnce(() => { throw new Error('db down'); });
    const { status, json } = await post(good());
    expect(status).toBe(503);
    expect(json).toEqual({ ok: false, reason: 'store_failed' });
  });

  test('200 deduped when the id is already stored: nothing else is written', async () => {
    mockInsertResult.skip = true;
    mockExisting.row = { id: 'row-old', scheduled_for: new Date('2026-11-05T14:00:00Z') };
    const { status, json } = await post(good());
    expect(status).toBe(200);
    expect(json).toEqual({ ok: true, id: 'row-old', deduped: true, scheduledFor: '2026-11-05T14:00:00.000Z' });
    expect(mockInserts).toHaveLength(0);
  });

  test('dryRun validates and answers the row it would store, with no insert', async () => {
    const { status, json } = await post(good({ dryRun: true }));
    expect(status).toBe(200);
    expect(json.dryRun).toBe(true);
    expect(json.row).toMatchObject({ source_type: 'series', source_guid: 'series:week-12-pest-myths', status: 'scheduled', gbp_location_ids: ['sarasota'] });
    expect(mockInserts).toHaveLength(0);
    // a dry run of a bad post is still refused
    expect((await post(good({ dryRun: true, id: 'bad id' }))).status).toBe(400);
  });

  test('409 scheduled_posts_disabled when the scheduler would never post the row (dry run too); nothing stored', async () => {
    for (const flag of ['automationEnabled', 'scheduledPosts']) {
      mockFlags[flag] = false;
      for (const dryRun of [false, true]) {
        const { status, json } = await post(good({ dryRun }));
        expect(status).toBe(409);
        expect(json).toEqual({ ok: false, reason: 'scheduled_posts_disabled' });
      }
      mockFlags[flag] = true;
    }
    expect(mockInserts).toHaveLength(0);
  });

  test('409 platform_disabled names a requested channel whose own flag is off; other channels may be off', async () => {
    mockFlags.instagramEnabled = false;
    const refused = await post(good());
    expect(refused.status).toBe(409);
    expect(refused.json).toEqual({ ok: false, reason: 'platform_disabled', detail: 'instagram' });
    mockFlags.gbpEnabled = false;
    expect((await post(good({ platforms: ['gmb'], mediaUrl: undefined }))).json).toEqual({ ok: false, reason: 'platform_disabled', detail: 'gbp' });
    mockFlags.linkedinEnabled = false;
    expect((await post(good({ platforms: ['linkedin'], gbpLocation: undefined }))).json).toEqual({ ok: false, reason: 'platform_disabled', detail: 'linkedin' });
    mockFlags.linkedinEnabled = true;

    // LinkedIn flag on, but OAuth / company / org verification is not ready → 409 platform_disabled.
    mockLinkedin.configured = false;
    expect((await post(good({ platforms: ['linkedin'], gbpLocation: undefined }))).json).toEqual({ ok: false, reason: 'platform_disabled', detail: 'linkedin' });
    mockLinkedin.configured = true;
    const liScope = 'w_organization_social r_organization_social';
    for (const badStatus of [
      { connected: false, companyId: '123456', orgVerified: true, scope: liScope },
      { connected: true, companyId: null, orgVerified: true, scope: liScope },
      { connected: true, companyId: '123456', orgVerified: false, scope: liScope },
      // Connected grant missing publishing permission (read-only scope).
      { connected: true, companyId: '123456', orgVerified: true, scope: 'r_organization_social' },
      // Expired access token with no refresh token, or with an expired refresh token.
      { connected: true, companyId: '123456', orgVerified: true, scope: liScope, tokenExpiresAt: '2026-11-01T00:00:00Z', hasRefreshToken: false },
      {
        connected: true,
        companyId: '123456',
        orgVerified: true,
        scope: liScope,
        tokenExpiresAt: '2026-11-01T00:00:00Z',
        hasRefreshToken: true,
        refreshTokenExpiresAt: '2026-11-02T11:00:00Z',
      },
      // Valid at ingest time (NOW = 2026-11-02T12:00Z), but expires BEFORE scheduleDate (2026-11-03T14:00Z) or within the 20m scheduler tick buffer.
      { connected: true, companyId: '123456', orgVerified: true, scope: liScope, tokenExpiresAt: '2026-11-03T00:00:00Z', hasRefreshToken: false },
      { connected: true, companyId: '123456', orgVerified: true, scope: liScope, tokenExpiresAt: '2026-11-03T14:10:00Z', hasRefreshToken: false },
      {
        connected: true,
        companyId: '123456',
        orgVerified: true,
        scope: liScope,
        tokenExpiresAt: '2026-11-03T00:00:00Z',
        hasRefreshToken: true,
        refreshTokenExpiresAt: '2026-11-03T10:00:00Z',
      },
    ]) {
      mockLinkedin.getStatus.mockResolvedValueOnce(badStatus);
      const res = await post(good({ platforms: ['linkedin'], gbpLocation: undefined }));
      expect(res.status).toBe(409);
      expect(res.json).toEqual({ ok: false, reason: 'platform_disabled', detail: 'linkedin' });
    }
    expect(mockInserts).toHaveLength(0);

    // Expired access token WITH a valid refresh token is still publish-ready (refreshes at publish time).
    mockLinkedin.getStatus.mockResolvedValueOnce({
      connected: true,
      companyId: '123456',
      orgVerified: true,
      scope: liScope,
      tokenExpiresAt: '2026-11-01T00:00:00Z',
      hasRefreshToken: true,
      refreshTokenExpiresAt: '2026-12-01T00:00:00Z',
    });
    expect((await post(good({ id: 'li-refreshable', platforms: ['linkedin'], gbpLocation: undefined }))).status).toBe(201);
    mockInserts.length = 0;

    // orgVerified: null (soft-verify skipped) does not block publishing.
    mockLinkedin.getStatus.mockResolvedValueOnce({ connected: true, companyId: '123456', orgVerified: null, scope: liScope });
    expect((await post(good({ id: 'li-soft-verify', platforms: ['linkedin'], gbpLocation: undefined }))).status).toBe(201);
    mockInserts.length = 0;

    // Dedupe still wins before LinkedIn readiness check on a retry.
    mockExisting.row = { id: 'row-li-old', scheduled_for: new Date('2026-11-03T14:00:00Z') };
    mockLinkedin.configured = false;
    expect((await post(good({ platforms: ['linkedin'], gbpLocation: undefined }))).json).toMatchObject({ ok: true, id: 'row-li-old', deduped: true });
    mockExisting.row = null;
    mockLinkedin.configured = true;
    // a channel nobody asked for being off does not matter
    const ok = await post(good({ platforms: ['facebook'], mediaUrl: undefined }));
    expect(ok.status).toBe(201);
  });

  test('a refused payload stays 400 while a flag is off (validation first)', async () => {
    mockFlags.automationEnabled = false;
    expect((await post(good({ id: 'bad id' }))).status).toBe(400);
  });

  test('a database failure is a retryable 503, not a false success', async () => {
    mockInsertResult.error = new Error('db down');
    const { status, json } = await post(good());
    expect(status).toBe(503);
    expect(json.reason).toBe('store_failed');
  });
});

describe('POST /media', () => {
  test('an image goes through uploadImageToS3 as base64 under a series-<uuid> name', async () => {
    mockUploadImage.mockResolvedValue(`https://${CDN}/social-media/series-x.jpg`);
    const { status, json } = await call('/media', { body: PNG, type: 'image/png' });
    expect(status).toBe(201);
    expect(json).toEqual({ ok: true, url: `https://${CDN}/social-media/series-x.jpg`, kind: 'image' });
    const [base64, filename] = mockUploadImage.mock.calls[0];
    expect(Buffer.from(base64, 'base64').equals(PNG)).toBe(true);
    expect(filename).toMatch(/^series-[0-9a-f-]{36}\.png$/);
    expect(mockUploadVideo).not.toHaveBeenCalled();
  });

  test('a video goes through uploadVideoToS3 as a buffer', async () => {
    mockUploadVideo.mockResolvedValue(`https://${CDN}/social-media/series-v.mp4`);
    const { status, json } = await call('/media', { body: MP4, type: 'video/mp4' });
    expect(status).toBe(201);
    expect(json).toEqual({ ok: true, url: `https://${CDN}/social-media/series-v.mp4`, kind: 'video' });
    const [buffer, filename] = mockUploadVideo.mock.calls[0];
    expect(Buffer.isBuffer(buffer)).toBe(true);
    expect(buffer.equals(MP4)).toBe(true);
    expect(filename).toMatch(/^series-[0-9a-f-]{36}\.mp4$/);
    expect(mockUploadImage).not.toHaveBeenCalled();
  });

  test('a helper that returns null (or throws) is 503 media_hosting_unavailable', async () => {
    mockUploadImage.mockResolvedValue(null);
    const a = await call('/media', { body: JPEG, type: 'image/jpeg' });
    expect(a.status).toBe(503);
    expect(a.json).toEqual({ ok: false, reason: 'media_hosting_unavailable' });
    mockUploadVideo.mockRejectedValue(new Error('s3 down'));
    expect((await call('/media', { body: MP4, type: 'video/mp4' })).status).toBe(503);
  });

  test('a wrong content type is 415; an empty body or mismatched bytes is 400', async () => {
    expect((await call('/media', { body: 'hello', type: 'text/plain' })).status).toBe(415);
    expect((await call('/media', { body: JSON.stringify({ a: 1 }), type: 'application/json' })).status).toBe(415);
    expect((await call('/media', { body: Buffer.alloc(0), type: 'image/jpeg' })).json.reason).toBe('empty_body');
    const mismatch = await call('/media', { body: Buffer.from('this is not a jpeg at all'), type: 'image/jpeg' });
    expect(mismatch.status).toBe(400);
    expect(mismatch.json.reason).toBe('content_type_mismatch');
    expect(mockUploadImage).not.toHaveBeenCalled();
  });
});

describe('GET /numbers', () => {
  const get = (query = '', opts = {}) => call(`/numbers${query}`, { method: 'GET', type: null, ...opts });

  test('401 on a wrong or missing bearer', async () => {
    expect((await get('', { token: 'nope' })).json).toEqual({ ok: false, reason: 'invalid_token' });
    expect((await get('', { token: null })).status).toBe(401);
    expect(mockReads.calls).toHaveLength(0);
  });

  test('days must be a whole number from 1 to 60 (default 14); anything else is 400 and reads nothing', async () => {
    for (const bad of ['0', '61', '-1', 'abc', '1.5', '', '7&days=8', '1e1', '1000']) {
      const res = await get(`?days=${bad}`);
      expect(res.status).toBe(400);
      expect(res.json.reason).toBe('invalid_days');
    }
    expect(mockReads.calls).toHaveLength(0);
    expect((await get()).json.days).toBe(14);
    expect((await get('?days=60')).json.days).toBe(60);
    expect((await get('?days=1')).json.days).toBe(1);
  });

  test('200 lists series posts newest first with per-platform numbers; not-measured reach and views stay null', async () => {
    mockReads.social_media_posts = [
      { id: 'p2', source_guid: 'series:week-13-ants', title: 'Week 13: ants', published_at: new Date('2026-11-01T14:00:00Z'), video_url: `https://${CDN}/social-media/series-v.mp4` },
      { id: 'p1', source_guid: 'series:week-12-pest-myths', title: 'Week 12: pest myths', published_at: new Date('2026-10-25T14:00:00Z'), video_url: null },
    ];
    mockReads.social_post_engagement = [
      { post_id: 'p1', platform: 'facebook', likes_count: 12, comments_count: 2, shares_count: 1, reach: 940, views: 1310, last_success_at: new Date('2026-11-02T09:15:00Z') },
      { post_id: 'p1', platform: 'instagram', likes_count: 30, comments_count: 4, shares_count: null, reach: 0, views: null, last_success_at: new Date('2026-11-02T09:15:00Z') },
    ];
    const { status, json } = await get('?days=14');
    expect(status).toBe(200);
    expect(json).toEqual({
      ok: true,
      days: 14,
      count: 2,
      posts: [
        { id: 'week-13-ants', title: 'Week 13: ants', publishedAt: '2026-11-01T14:00:00.000Z', isVideo: true, platforms: [] },
        {
          id: 'week-12-pest-myths',
          title: 'Week 12: pest myths',
          publishedAt: '2026-10-25T14:00:00.000Z',
          isVideo: false,
          platforms: [
            { platform: 'facebook', likes: 12, comments: 2, shares: 1, reach: 940, views: 1310, syncedAt: '2026-11-02T09:15:00.000Z' },
            { platform: 'instagram', likes: 30, comments: 4, shares: null, reach: 0, views: null, syncedAt: '2026-11-02T09:15:00.000Z' },
          ],
        },
      ],
    });
    const call0 = (table, name) => mockReads.calls.filter((c) => c.table === table && c.name === name);
    const wheres = call0('social_media_posts', 'where').map((c) => c.args);
    expect(wheres).toContainEqual([{ source_type: 'series' }]);
    expect(wheres).toContainEqual(['published_at', '>=', new Date(NOW - 14 * 86400000)]);
    expect(call0('social_media_posts', 'limit')[0].args).toEqual([200]);
    expect(call0('social_media_posts', 'orderBy')[0].args).toEqual(['published_at', 'desc']);
    expect(call0('social_post_engagement', 'whereNotNull')[0].args).toEqual(['last_success_at']);
    expect(call0('social_post_engagement', 'whereIn')[0].args).toEqual(['post_id', ['p2', 'p1']]);
  });

  test('no series posts in the window: 200 with an empty list and no engagement read', async () => {
    const { status, json } = await get('?days=3');
    expect(status).toBe(200);
    expect(json).toEqual({ ok: true, days: 3, count: 0, posts: [] });
    expect(mockReads.calls.filter((c) => c.table === 'social_post_engagement')).toHaveLength(0);
  });

  test('a database failure is a retryable 503', async () => {
    mockReads.error = new Error('db down');
    const { status, json } = await get();
    expect(status).toBe(503);
    expect(json).toEqual({ ok: false, reason: 'read_failed' });
  });
});
