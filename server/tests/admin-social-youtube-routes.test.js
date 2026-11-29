/**
 * Admin social-media YouTube routes:
 *  - GET /api/admin/social-media/youtube/overview
 *  - POST /api/admin/social-media/youtube/upload/:momentId
 * Every external YouTube call and DB query is mocked.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.setTimeout(30000);

let mockRole = 'admin';
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config', () => ({ s3: {} }));
jest.mock('../middleware/admin-auth', () => {
  const actual = jest.requireActual('../middleware/admin-auth');
  return {
    ...actual,
    adminAuthenticate: (req, _res, next) => {
      req.technician = { id: 'staff-1', role: mockRole };
      req.technicianId = 'staff-1';
      req.techRole = mockRole;
      return next();
    },
  };
});
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/linkedin', () => ({ getStatus: jest.fn() }));
jest.mock('../services/social-content-studio', () => ({ AUTONOMOUS_FLAGS: { enabled: true } }));

const mockIsYouTubeAutoPostLive = jest.fn(() => false);
jest.mock('../config/feature-gates', () => {
  const actual = jest.requireActual('../config/feature-gates');
  return {
    ...actual,
    isYouTubeAutoPostLive: (...args) => mockIsYouTubeAutoPostLive(...args),
  };
});

const mockIsYouTubeConfigured = jest.fn(() => false);
const mockListEligibleFieldClips = jest.fn(async () => []);
const mockFetchYouTubeChannelStats = jest.fn(async () => null);
const mockUploadShortClip = jest.fn(async () => ({ uploaded: true, videoId: 'yt-1' }));

jest.mock('../services/youtube-api', () => {
  const actual = jest.requireActual('../services/youtube-api');
  return {
    ...actual,
    isYouTubeConfigured: (...args) => mockIsYouTubeConfigured(...args),
    listEligibleFieldClips: (...args) => mockListEligibleFieldClips(...args),
    fetchYouTubeChannelStats: (...args) => mockFetchYouTubeChannelStats(...args),
    uploadShortClip: (...args) => mockUploadShortClip(...args),
  };
});

const express = require('express');
const router = require('../routes/admin-social-media');

let server;
let baseUrl;

beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/social-media', router);
  server = app.listen(0, () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});

afterAll((done) => {
  server.close(done);
});

beforeEach(() => {
  jest.clearAllMocks();
  mockRole = 'admin';
  mockIsYouTubeAutoPostLive.mockReturnValue(false);
  mockIsYouTubeConfigured.mockReturnValue(false);
  mockListEligibleFieldClips.mockResolvedValue([]);
  mockFetchYouTubeChannelStats.mockResolvedValue(null);
  mockUploadShortClip.mockResolvedValue({ uploaded: true, videoId: 'yt-1' });
});

async function call(method, path, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

describe('GET /api/admin/social-media/youtube/overview', () => {
  test('returns unconfigured state and skips channel stats fetch while returning eligible clips', async () => {
    const sampleClips = [
      {
        id: 'clip-uuid-1',
        jobId: 'job-uuid-1',
        tagCode: 'ant_trail',
        tagLabel: 'Ant Trail Treatment',
        serviceType: 'pest_control',
        locationArea: 'Perimeter',
        mediaType: 'video',
        mediaDurationSeconds: 18,
        youtubeOkAt: '2026-11-28T15:00:00Z',
      },
    ];
    mockListEligibleFieldClips.mockResolvedValue(sampleClips);

    const res = await call('GET', '/api/admin/social-media/youtube/overview');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      configured: false,
      uploadGateLive: false,
      stats: null,
      statsError: null,
      eligibleClips: sampleClips,
    });
    expect(mockListEligibleFieldClips).toHaveBeenCalledWith({ limit: 20 });
    expect(mockFetchYouTubeChannelStats).not.toHaveBeenCalled();
  });

  test('clamps limit (1..50) and days (1..90) and returns channel stats when configured', async () => {
    mockIsYouTubeConfigured.mockReturnValue(true);
    mockIsYouTubeAutoPostLive.mockReturnValue(true);
    const statsPayload = {
      configured: true,
      days: 90,
      totals: { views: 420, estimatedMinutesWatched: 195, averageViewDuration: 27.5, likes: 18, subscribersGained: 4 },
      videos: [{ videoId: 'vid-1', title: 'Fire Ant Short', views: 210, likes: 11, comments: 2 }],
    };
    mockFetchYouTubeChannelStats.mockResolvedValue(statsPayload);

    const high = await call('GET', '/api/admin/social-media/youtube/overview?limit=999&days=365');
    expect(high.status).toBe(200);
    expect(mockListEligibleFieldClips).toHaveBeenCalledWith({ limit: 50 });
    expect(mockFetchYouTubeChannelStats).toHaveBeenCalledWith({ days: 90 });
    expect(high.body.configured).toBe(true);
    expect(high.body.uploadGateLive).toBe(true);
    expect(high.body.stats).toEqual(statsPayload);
    expect(high.body.statsError).toBeNull();

    const low = await call('GET', '/api/admin/social-media/youtube/overview?limit=0&days=-10');
    expect(low.status).toBe(200);
    expect(mockListEligibleFieldClips).toHaveBeenCalledWith({ limit: 1 });
    expect(mockFetchYouTubeChannelStats).toHaveBeenCalledWith({ days: 1 });
  });

  test('captures stats errors into redacted statsError without failing eligibleClips', async () => {
    mockIsYouTubeConfigured.mockReturnValue(true);
    mockListEligibleFieldClips.mockResolvedValue([{ id: 'clip-1', tagLabel: 'Wasp Nest' }]);
    mockFetchYouTubeChannelStats.mockRejectedValue(
      new Error('YouTube Analytics 503 with Bearer ya29.super-secret-oauth-token')
    );

    const res = await call('GET', '/api/admin/social-media/youtube/overview');
    expect(res.status).toBe(200);
    expect(res.body.eligibleClips).toEqual([{ id: 'clip-1', tagLabel: 'Wasp Nest' }]);
    expect(res.body.stats).toBeNull();
    expect(res.body.statsError).toContain('[REDACTED]');
    expect(res.body.statsError).not.toContain('ya29.super-secret-oauth-token');
  });

  test('fails softly to empty eligibleClips when clip query throws', async () => {
    mockListEligibleFieldClips.mockRejectedValue(new Error('DB temporarily unavailable'));
    const res = await call('GET', '/api/admin/social-media/youtube/overview');
    expect(res.status).toBe(200);
    expect(res.body.eligibleClips).toEqual([]);
  });

  test('blocks non-admin staff with 403', async () => {
    mockRole = 'technician';
    const res = await call('GET', '/api/admin/social-media/youtube/overview');
    expect(res.status).toBe(403);
  });
});

describe('POST /api/admin/social-media/youtube/upload/:momentId', () => {
  test('returns skipped: gate_off with zero uploadShortClip calls when gate is off', async () => {
    mockIsYouTubeAutoPostLive.mockReturnValue(false);
    const res = await call('POST', '/api/admin/social-media/youtube/upload/clip-uuid-1', {
      title: 'Ant Trail Treatment — Waves Pest Control',
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ uploaded: false, skipped: 'gate_off' });
    expect(mockUploadShortClip).not.toHaveBeenCalled();
  });

  test('forwards validated payload to uploadShortClip when gate is live', async () => {
    mockIsYouTubeAutoPostLive.mockReturnValue(true);
    mockUploadShortClip.mockResolvedValue({
      uploaded: true,
      videoId: 'yt-short-99',
      url: 'https://www.youtube.com/watch?v=yt-short-99',
    });

    const res = await call('POST', '/api/admin/social-media/youtube/upload/clip-uuid-99', {
      title: 'Perimeter Ant Treatment — Waves Pest Control',
      description: 'Quick perimeter barrier check.',
      tags: ['pest control', 'Sarasota'],
      privacyStatus: 'public',
    });

    expect(res.status).toBe(200);
    expect(res.body.uploaded).toBe(true);
    expect(res.body.videoId).toBe('yt-short-99');
    expect(mockUploadShortClip).toHaveBeenCalledWith({
      momentId: 'clip-uuid-99',
      title: 'Perimeter Ant Treatment — Waves Pest Control',
      description: 'Quick perimeter barrier check.',
      tags: ['pest control', 'Sarasota'],
      privacyStatus: 'public',
    });
  });

  test.each([
    [400, 'METADATA_PII_REJECTED', 'YouTube title must not contain customer PII'],
    [404, 'CLIP_NOT_FOUND', 'Clip not found'],
    [409, 'UPLOAD_IN_PROGRESS', 'YouTube upload already in progress'],
    [502, 'UPSTREAM_ERROR', 'YouTube upstream failed'],
  ])('maps statusCode %i (%s) cleanly', async (statusCode, code, message) => {
    mockIsYouTubeAutoPostLive.mockReturnValue(true);
    const err = new Error(message);
    err.statusCode = statusCode;
    err.code = code;
    mockUploadShortClip.mockRejectedValue(err);

    const res = await call('POST', '/api/admin/social-media/youtube/upload/clip-uuid-1', {
      title: 'Test Title',
    });
    expect(res.status).toBe(statusCode);
    expect(res.body).toEqual({ error: message, code });
  });

  test('redacts OAuth tokens from error messages and maps upstream auth failures to 502', async () => {
    mockIsYouTubeAutoPostLive.mockReturnValue(true);
    const err = new Error('OAuth rejected Bearer ya29.leaked-token-xyz client_secret=topsecret123');
    err.statusCode = 401;
    err.authRejected = true;
    mockUploadShortClip.mockRejectedValue(err);

    const res = await call('POST', '/api/admin/social-media/youtube/upload/clip-uuid-1', {
      title: 'Ant Treatment — Waves Pest Control',
    });
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('[REDACTED]');
    expect(res.body.error).not.toContain('ya29.leaked-token-xyz');
    expect(res.body.error).not.toContain('topsecret123');
  });

  test.each([
    {
      name: 'pet-safe / EPA-approved claim in description',
      payload: {
        title: 'Perimeter barrier check — Waves Pest Control',
        description: 'Our pesticide is pet-safe and EPA-approved.',
        privacyStatus: 'public',
      },
    },
    {
      name: 'fixed re-entry timing claim in description',
      payload: {
        title: 'Perimeter barrier check — Waves Pest Control',
        description: 'Keep pets off treated areas for 30 minutes.',
        privacyStatus: 'public',
      },
    },
    {
      name: 'overclaim in tags',
      payload: {
        title: 'Perimeter barrier check — Waves Pest Control',
        description: 'Quick perimeter barrier check.',
        tags: ['pet-safe', 'Waves Pest Control'],
        privacyStatus: 'unlisted',
      },
    },
  ])('rejects compliance violation before upload ($name)', async ({ payload }) => {
    mockIsYouTubeAutoPostLive.mockReturnValue(true);

    const res = await call('POST', '/api/admin/social-media/youtube/upload/clip-uuid-1', payload);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('METADATA_COMPLIANCE_REJECTED');
    expect(Array.isArray(res.body.issues)).toBe(true);
    expect(res.body.issues.length).toBeGreaterThan(0);
    expect(mockUploadShortClip).not.toHaveBeenCalled();
  });

  test('real youtube-api validator accepts sentence-cased default catalog titles', () => {
    const actualYoutube = jest.requireActual('../services/youtube-api');
    for (const label of ['Moisture issue (front yard)', 'Access issue', 'Conducive condition (garage side)', 'No major activity (perimeter)']) {
      expect(() =>
        actualYoutube.validateClipMetadata({
          title: `${label} — Waves Pest Control`,
          description: `Field clip showing ${label.toLowerCase()} by Waves Pest Control.`,
          tags: ['pest_control', 'pest control', 'Waves Pest Control'],
        })
      ).not.toThrow();
    }
  });
});
