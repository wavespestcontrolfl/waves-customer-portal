const {
  uploadShortClip,
  listEligibleFieldClips,
  fetchYouTubeChannelStats,
  validateClipMetadata,
  redactSecrets,
  clearTokenCache,
} = require('../services/youtube-api');
const { isYouTubeAutoPostLive } = require('../config/feature-gates');

function makeResponse({ ok = true, status = 200, json = {}, text = '', headers = {} } = {}) {
  const lowerHeaders = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
  );
  return {
    ok,
    status,
    headers: {
      get: (name) => lowerHeaders[String(name).toLowerCase()] ?? null,
    },
    json: async () => json,
    text: async () => (text || JSON.stringify(json)),
  };
}

describe('youtube-api service', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    clearTokenCache();
    delete process.env.GATE_YOUTUBE_AUTO_POST;
    delete process.env.YOUTUBE_CLIENT_ID;
    delete process.env.YOUTUBE_CLIENT_SECRET;
    delete process.env.YOUTUBE_REFRESH_TOKEN;
    delete process.env.GMAIL_CLIENT_ID;
    delete process.env.GMAIL_CLIENT_SECRET;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('GATE_YOUTUBE_AUTO_POST feature gate', () => {
    test('defaults dark and requires strict "true"', () => {
      expect(isYouTubeAutoPostLive()).toBe(false);
      process.env.GATE_YOUTUBE_AUTO_POST = '1';
      expect(isYouTubeAutoPostLive()).toBe(false);
      process.env.GATE_YOUTUBE_AUTO_POST = 'TRUE';
      expect(isYouTubeAutoPostLive()).toBe(false);
      process.env.GATE_YOUTUBE_AUTO_POST = 'true';
      expect(isYouTubeAutoPostLive()).toBe(true);
    });
  });

  describe('validateClipMetadata (brand & PII safety)', () => {
    test('accepts clean Waves Pest Control metadata', () => {
      const result = validateClipMetadata({
        title: 'Ant Trail Treatment in Sarasota — Waves Pest Control',
        description: 'Quick field clip showing perimeter barrier work by Waves Pest Control.',
        tags: ['pest control', 'Sarasota', 'Waves Pest Control'],
        privacyStatus: 'unlisted',
        madeForKids: false,
      });
      expect(result.mimeType).toBe('video/mp4');
      expect(result.metadata.snippet.title).toBe('Ant Trail Treatment in Sarasota — Waves Pest Control');
      expect(result.metadata.status).toEqual({
        privacyStatus: 'unlisted',
        selfDeclaredMadeForKids: false,
      });
    });

    test('rejects empty title, >100 char title, and >5000 char description', () => {
      expect(() => validateClipMetadata({ title: '   ', description: 'ok' })).toThrow(/title is required/i);
      expect(() => validateClipMetadata({ title: 'a'.repeat(101), description: 'ok' })).toThrow(/100 characters/i);
      expect(() => validateClipMetadata({ title: 'Valid', description: 'b'.repeat(5001) })).toThrow(/5000 characters/i);
    });

    test('rejects raw phone numbers and emails in title, description, or tags', () => {
      expect(() => validateClipMetadata({
        title: 'Call (941) 555-0199 today',
        description: 'Clean',
      })).toThrow(/phone numbers or email/i);

      expect(() => validateClipMetadata({
        title: 'Clean title',
        description: 'Reach us at customer.private@example.com for details',
      })).toThrow(/phone numbers or email/i);

      expect(() => validateClipMetadata({
        title: 'Clean title',
        description: 'Clean desc',
        tags: ['941-555-1234'],
      })).toThrow(/phone numbers or email/i);
    });

    test('rejects banned brand names and enforces Waves Pest Control', () => {
      expect(() => validateClipMetadata({
        title: 'Waves Lawn & Pest tip',
        description: 'Quick tip',
      })).toThrow(/Waves Pest Control/);

      expect(() => validateClipMetadata({
        title: 'Quick tip',
        description: 'Brought to you by Waves Pest Control & Lawn Care',
      })).toThrow(/Waves Pest Control/);
    });
  });

  describe('uploadShortClip', () => {
    test('returns gate_off dry-run with zero network calls when gate is off', async () => {
      const fetchFn = jest.fn();
      const res = await uploadShortClip({
        title: 'Mosquito Mist Demo — Waves Pest Control',
        description: 'Field clip from Sarasota.',
        tags: ['mosquito', 'sarasota'],
        videoBuffer: Buffer.from('fake-mp4-bytes'),
        env: {
          YOUTUBE_CLIENT_ID: 'cid',
          YOUTUBE_CLIENT_SECRET: 'csec-secret-value',
          YOUTUBE_REFRESH_TOKEN: 'rtok-secret-value',
        },
        fetchFn,
      });

      expect(res.uploaded).toBe(false);
      expect(res.skipped).toBe('gate_off');
      expect(res.metadata.snippet.title).toBe('Mosquito Mist Demo — Waves Pest Control');
      expect(fetchFn).not.toHaveBeenCalled();
    });

    test('returns unconfigured dry-run with zero network calls when credentials are missing', async () => {
      process.env.GATE_YOUTUBE_AUTO_POST = 'true';
      const fetchFn = jest.fn();
      const res = await uploadShortClip({
        title: 'Rodent Exclusion Tip — Waves Pest Control',
        description: 'Sealing roofline gaps.',
        videoBuffer: Buffer.from('fake-mp4-bytes'),
        env: {},
        fetchFn,
      });

      expect(res.uploaded).toBe(false);
      expect(res.skipped).toBe('unconfigured');
      expect(fetchFn).not.toHaveBeenCalled();
    });

    test('performs 2-step resumable upload when gate is live and falls back to GMAIL OAuth client', async () => {
      process.env.GATE_YOUTUBE_AUTO_POST = 'true';
      const videoBytes = Buffer.from('0123456789abcdef');
      const uploadLocation = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=abc123';

      const fetchFn = jest.fn()
        // 1. OAuth token refresh
        .mockResolvedValueOnce(makeResponse({
          ok: true,
          status: 200,
          json: { access_token: 'ya29.test-access-token-12345', expires_in: 3600 },
        }))
        // 2. Resumable upload init
        .mockResolvedValueOnce(makeResponse({
          ok: true,
          status: 200,
          headers: { Location: uploadLocation },
        }))
        // 3. Resumable upload PUT bytes
        .mockResolvedValueOnce(makeResponse({
          ok: true,
          status: 200,
          json: { id: 'dQw4w9WgXcQ' },
        }));

      const res = await uploadShortClip({
        title: 'Fire Ant Mound Treatment — Waves Pest Control',
        description: 'How Waves Pest Control treats active fire ant mounds.',
        tags: ['fire ants', 'Florida'],
        videoBuffer: videoBytes,
        mimeType: 'video/mp4',
        privacyStatus: 'unlisted',
        madeForKids: false,
        env: {
          GMAIL_CLIENT_ID: 'gmail-client-id',
          GMAIL_CLIENT_SECRET: 'gmail-client-secret-999',
          YOUTUBE_REFRESH_TOKEN: 'yt-refresh-token-999',
        },
        fetchFn,
      });

      expect(res).toEqual({
        uploaded: true,
        videoId: 'dQw4w9WgXcQ',
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        metadata: {
          snippet: {
            title: 'Fire Ant Mound Treatment — Waves Pest Control',
            description: 'How Waves Pest Control treats active fire ant mounds.',
            tags: ['fire ants', 'Florida'],
            categoryId: '26',
          },
          status: {
            privacyStatus: 'unlisted',
            selfDeclaredMadeForKids: false,
          },
        },
      });

      expect(fetchFn).toHaveBeenCalledTimes(3);
      // Verify token refresh used GMAIL_CLIENT_ID fallback
      const [tokenUrl, tokenOpts] = fetchFn.mock.calls[0];
      expect(tokenUrl).toBe('https://oauth2.googleapis.com/token');
      expect(tokenOpts.body.toString()).toContain('client_id=gmail-client-id');

      // Verify step 1 init call
      const [initUrl, initOpts] = fetchFn.mock.calls[1];
      expect(initUrl).toBe('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status');
      expect(initOpts.method).toBe('POST');
      expect(initOpts.headers['X-Upload-Content-Length']).toBe(String(videoBytes.length));
      expect(initOpts.headers['X-Upload-Content-Type']).toBe('video/mp4');

      // Verify step 2 PUT call
      const [putUrl, putOpts] = fetchFn.mock.calls[2];
      expect(putUrl).toBe(uploadLocation);
      expect(putOpts.method).toBe('PUT');
      expect(putOpts.body).toEqual(videoBytes);
    });

    test('redacts secrets and tokens from errors on upload failure', async () => {
      process.env.GATE_YOUTUBE_AUTO_POST = 'true';
      const secretRefresh = '1//0gSuperSecretRefreshTokenValue';
      const secretClient = 'GOCSPX-SuperSecretClientValue';
      const accessTok = 'ya29.a0SuperSecretAccessTokenValue';

      const fetchFn = jest.fn()
        .mockResolvedValueOnce(makeResponse({
          ok: true,
          status: 200,
          json: { access_token: accessTok, expires_in: 3600 },
        }))
        .mockResolvedValueOnce(makeResponse({
          ok: false,
          status: 500,
          text: `Upstream error leaking Bearer ${accessTok} and ${secretClient} and ${secretRefresh}`,
        }));

      await expect(uploadShortClip({
        title: 'Test Clip — Waves Pest Control',
        description: 'Desc',
        videoBuffer: Buffer.from('mp4'),
        env: {
          YOUTUBE_CLIENT_ID: 'yt-cid',
          YOUTUBE_CLIENT_SECRET: secretClient,
          YOUTUBE_REFRESH_TOKEN: secretRefresh,
        },
        fetchFn,
      })).rejects.toThrow(/\[REDACTED\]/);

      try {
        clearTokenCache();
        await uploadShortClip({
          title: 'Test Clip — Waves Pest Control',
          description: 'Desc',
          videoBuffer: Buffer.from('mp4'),
          env: {
            YOUTUBE_CLIENT_ID: 'yt-cid',
            YOUTUBE_CLIENT_SECRET: secretClient,
            YOUTUBE_REFRESH_TOKEN: secretRefresh,
          },
          fetchFn: jest.fn()
            .mockResolvedValueOnce(makeResponse({
              ok: false,
              status: 400,
              json: { error: 'invalid_grant', error_description: `Bad token ${secretRefresh}` },
            })),
        });
      } catch (err) {
        expect(err.message).not.toContain(secretRefresh);
        expect(err.message).not.toContain(secretClient);
        expect(err.message).not.toContain(accessTok);
      }
    });
  });

  describe('listEligibleFieldClips', () => {
    test('queries visual_service_moments for video clips with youtube_ok_at and strips PII columns', async () => {
      const sampleRows = [
        {
          id: 42,
          job_id: 1001,
          technician_id: 7,
          tag_code: 'ants',
          tag_label: 'Ants',
          tag_group: 'observation',
          service_type: 'pest',
          location_area: 'Perimeter',
          media_type: 'video',
          media_storage_key: 'visual-service-notes/1001/clip.mp4',
          thumbnail_storage_key: null,
          media_duration_seconds: '18.5',
          upload_status: 'uploaded',
          processing_status: 'processed',
          captured_at: '2026-11-28T14:00:00.000Z',
          youtube_ok_at: '2026-11-28T14:05:00.000Z',
          // Extra PII columns that should never be mapped even if a mock returns them
          customer_id: 999,
          gps_latitude: 27.3364,
          note: 'Gate code 1234',
        },
      ];

      const chain = {
        where: jest.fn().mockReturnThis(),
        whereNull: jest.fn().mockReturnThis(),
        whereNotNull: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        select: jest.fn().mockResolvedValue(sampleRows),
      };
      const fakeKnex = jest.fn(() => chain);

      const clips = await listEligibleFieldClips({ limit: 15, knex: fakeKnex });

      expect(fakeKnex).toHaveBeenCalledWith('visual_service_moments');
      expect(chain.where).toHaveBeenCalledWith({ media_type: 'video' });
      expect(chain.whereNull).toHaveBeenCalledWith('deleted_at');
      expect(chain.whereNotNull).toHaveBeenCalledWith('youtube_ok_at');
      expect(chain.orderBy).toHaveBeenCalledWith('captured_at', 'desc');
      expect(chain.limit).toHaveBeenCalledWith(15);

      const selectedCols = chain.select.mock.calls[0][0];
      expect(selectedCols).not.toContain('customer_id');
      expect(selectedCols).not.toContain('property_id');
      expect(selectedCols).not.toContain('gps_latitude');
      expect(selectedCols).not.toContain('note');

      expect(clips).toEqual([
        {
          id: 42,
          jobId: 1001,
          technicianId: 7,
          tagCode: 'ants',
          tagLabel: 'Ants',
          tagGroup: 'observation',
          serviceType: 'pest',
          locationArea: 'Perimeter',
          mediaType: 'video',
          mediaStorageKey: 'visual-service-notes/1001/clip.mp4',
          thumbnailStorageKey: null,
          mediaDurationSeconds: 18.5,
          uploadStatus: 'uploaded',
          processingStatus: 'processed',
          capturedAt: '2026-11-28T14:00:00.000Z',
          youtubeOkAt: '2026-11-28T14:05:00.000Z',
        },
      ]);
      expect(clips[0].customerId).toBeUndefined();
      expect(clips[0].note).toBeUndefined();
    });
  });

  describe('fetchYouTubeChannelStats', () => {
    test('returns unconfigured fallback with zero network calls when YOUTUBE_REFRESH_TOKEN is not set', async () => {
      const fetchFn = jest.fn();
      const res = await fetchYouTubeChannelStats({ days: 28, env: {}, fetchFn });
      expect(res).toEqual({
        configured: false,
        days: 28,
        totals: null,
        videos: [],
      });
      expect(fetchFn).not.toHaveBeenCalled();
    });

    test('parses YouTube Analytics v2 report + Data API v3 video statistics', async () => {
      const fetchFn = jest.fn()
        // 1. OAuth token refresh
        .mockResolvedValueOnce(makeResponse({
          ok: true,
          status: 200,
          json: { access_token: 'ya29.stats-token', expires_in: 3600 },
        }))
        // 2. YouTube Analytics v2 report
        .mockResolvedValueOnce(makeResponse({
          ok: true,
          status: 200,
          json: {
            columnHeaders: [
              { name: 'day' },
              { name: 'views' },
              { name: 'estimatedMinutesWatched' },
              { name: 'averageViewDuration' },
              { name: 'likes' },
              { name: 'subscribersGained' },
            ],
            rows: [
              ['2026-11-27', 100, 50, 30, 10, 2],
              ['2026-11-28', 300, 200, 40, 25, 5],
            ],
          },
        }))
        // 3. YouTube Data v3 search for recent video IDs
        .mockResolvedValueOnce(makeResponse({
          ok: true,
          status: 200,
          json: {
            items: [{ id: { videoId: 'vid1' } }, { id: { videoId: 'vid2' } }],
          },
        }))
        // 4. YouTube Data v3 videos statistics + snippet
        .mockResolvedValueOnce(makeResponse({
          ok: true,
          status: 200,
          json: {
            items: [
              {
                id: 'vid1',
                snippet: {
                  title: 'Termite Swarmers in Florida',
                  publishedAt: '2026-11-28T12:00:00Z',
                  thumbnails: { medium: { url: 'https://i.ytimg.com/vi/vid1/mqdefault.jpg' } },
                },
                statistics: { viewCount: '320', likeCount: '28', commentCount: '4' },
              },
              {
                id: 'vid2',
                snippet: {
                  title: 'Mosquito Yard Barrier',
                  publishedAt: '2026-11-25T12:00:00Z',
                  thumbnails: { default: { url: 'https://i.ytimg.com/vi/vid2/default.jpg' } },
                },
                statistics: { viewCount: '80', likeCount: '7', commentCount: '1' },
              },
            ],
          },
        }));

      const res = await fetchYouTubeChannelStats({
        days: 28,
        env: {
          YOUTUBE_CLIENT_ID: 'yt-cid',
          YOUTUBE_CLIENT_SECRET: 'yt-csec',
          YOUTUBE_REFRESH_TOKEN: 'yt-rtok',
        },
        fetchFn,
        now: new Date('2026-11-28T18:00:00Z'),
      });

      expect(res.configured).toBe(true);
      expect(res.days).toBe(28);
      expect(res.startDate).toBe('2026-11-01');
      expect(res.endDate).toBe('2026-11-28');
      expect(res.totals).toEqual({
        views: 400,
        estimatedMinutesWatched: 250,
        averageViewDuration: 37.5, // (100*30 + 300*40) / 400
        likes: 35,
        subscribersGained: 7,
      });
      expect(res.daily).toHaveLength(2);
      expect(res.videos).toEqual([
        {
          videoId: 'vid1',
          title: 'Termite Swarmers in Florida',
          publishedAt: '2026-11-28T12:00:00Z',
          url: 'https://www.youtube.com/watch?v=vid1',
          thumbnailUrl: 'https://i.ytimg.com/vi/vid1/mqdefault.jpg',
          views: 320,
          likes: 28,
          comments: 4,
        },
        {
          videoId: 'vid2',
          title: 'Mosquito Yard Barrier',
          publishedAt: '2026-11-25T12:00:00Z',
          url: 'https://www.youtube.com/watch?v=vid2',
          thumbnailUrl: 'https://i.ytimg.com/vi/vid2/default.jpg',
          views: 80,
          likes: 7,
          comments: 1,
        },
      ]);
    });

    test('degrades gracefully on 403 Forbidden from YouTube Analytics without throwing', async () => {
      const fetchFn = jest.fn()
        .mockResolvedValueOnce(makeResponse({
          ok: true,
          status: 200,
          json: { access_token: 'ya29.stats-token', expires_in: 3600 },
        }))
        .mockResolvedValueOnce(makeResponse({
          ok: false,
          status: 403,
          json: { error: { message: 'Insufficient Permission' } },
        }));

      const res = await fetchYouTubeChannelStats({
        days: 14,
        env: {
          YOUTUBE_CLIENT_ID: 'yt-cid',
          YOUTUBE_CLIENT_SECRET: 'yt-csec',
          YOUTUBE_REFRESH_TOKEN: 'yt-rtok',
        },
        fetchFn,
      });

      expect(res).toEqual({
        configured: false,
        days: 14,
        totals: null,
        videos: [],
      });
    });

    test('degrades gracefully on 401 from OAuth refresh without throwing', async () => {
      const fetchFn = jest.fn().mockResolvedValueOnce(makeResponse({
        ok: false,
        status: 401,
        json: { error: 'invalid_grant' },
      }));

      const res = await fetchYouTubeChannelStats({
        days: 7,
        env: {
          YOUTUBE_CLIENT_ID: 'yt-cid',
          YOUTUBE_CLIENT_SECRET: 'yt-csec',
          YOUTUBE_REFRESH_TOKEN: 'yt-rtok',
        },
        fetchFn,
      });

      expect(res).toEqual({
        configured: false,
        days: 7,
        totals: null,
        videos: [],
      });
    });
  });

  describe('redactSecrets helper', () => {
    test('redacts Bearer tokens, ya29 tokens, and configured secrets', () => {
      const out = redactSecrets(
        'Failed with Bearer ya29.abc123456 and secret=my-secret-key and refresh_token=tok_999999',
        {
          env: { YOUTUBE_CLIENT_SECRET: 'my-secret-key', YOUTUBE_REFRESH_TOKEN: 'tok_999999' },
        }
      );
      expect(out).not.toContain('ya29.abc123456');
      expect(out).not.toContain('my-secret-key');
      expect(out).not.toContain('tok_999999');
      expect(out).toContain('[REDACTED]');
    });
  });
});
