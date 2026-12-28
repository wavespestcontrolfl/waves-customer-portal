const {
  uploadShortClip,
  uploadSocialVideo,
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

function makeClaimKnex({ claimedRows = [], existingRow = null, stillApprovedBeforePut = true } = {}) {
  const updateFn = jest.fn();
  const returningFn = jest.fn().mockResolvedValue(claimedRows);
  const firstFn = jest.fn().mockImplementation((...cols) => {
    if (cols.length === 1 && cols[0] === 'id') {
      return Promise.resolve(stillApprovedBeforePut ? { id: claimedRows[0]?.id || 42 } : null);
    }
    return Promise.resolve(existingRow);
  });

  const chain = {
    where: jest.fn().mockReturnThis(),
    whereNull: jest.fn().mockReturnThis(),
    whereNotNull: jest.fn().mockReturnThis(),
    whereRaw: jest.fn().mockReturnThis(),
    first: firstFn,
    update: updateFn,
    returning: returningFn,
  };
  // update() returns the chain (which is both thenable for plain updates and has .returning())
  updateFn.mockImplementation(() => Object.assign(Promise.resolve(1), chain));

  const knex = jest.fn(() => chain);
  knex.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  return { knex, chain, updateFn, returningFn, firstFn };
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

    test('rejects raw phone numbers, emails, and street addresses in title, description, or tags', () => {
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

      expect(() => validateClipMetadata({
        title: 'Ant treatment at 4867 Maple Street',
        description: 'Backyard perimeter check.',
      })).toThrow(/customer PII/i);

      // Customer names in titles and tags without any prefix must be rejected
      expect(() => validateClipMetadata({
        title: 'John Smith termite treatment — Waves Pest Control',
        description: 'Field clip from Sarasota.',
      })).toThrow(/customer PII \(name\)/i);

      expect(() => validateClipMetadata({
        title: 'Termite Treatment — Waves Pest Control',
        description: 'Field clip from Sarasota.',
        tags: ['John Smith'],
      })).toThrow(/customer PII \(name\)/i);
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
    test('returns gate_off dry-run with zero network or DB calls when gate is off', async () => {
      const fetchFn = jest.fn();
      const { knex } = makeClaimKnex();
      const res = await uploadShortClip({
        momentId: 42,
        title: 'Mosquito Mist Demo — Waves Pest Control',
        description: 'Field clip from Sarasota.',
        tags: ['mosquito', 'sarasota'],
        knex,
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
      expect(knex).not.toHaveBeenCalled();
    });

    test('returns unconfigured dry-run with zero network calls when credentials are missing', async () => {
      process.env.GATE_YOUTUBE_AUTO_POST = 'true';
      const fetchFn = jest.fn();
      const res = await uploadShortClip({
        momentId: 42,
        title: 'Rodent Exclusion Tip — Waves Pest Control',
        description: 'Sealing roofline gaps.',
        env: {},
        fetchFn,
      });

      expect(res.uploaded).toBe(false);
      expect(res.skipped).toBe('unconfigured');
      expect(fetchFn).not.toHaveBeenCalled();
    });

    test('rejects upload when momentId is missing or clip is not approved/deleted', async () => {
      process.env.GATE_YOUTUBE_AUTO_POST = 'true';
      const fetchFn = jest.fn();
      const env = {
        YOUTUBE_CLIENT_ID: 'cid',
        YOUTUBE_CLIENT_SECRET: 'csec',
        YOUTUBE_REFRESH_TOKEN: 'rtok',
      };

      await expect(uploadShortClip({
        title: 'Unbound Clip — Waves Pest Control',
        description: 'Should fail without momentId',
        env,
        fetchFn,
      })).rejects.toThrow(/momentId is required/i);

      const { knex } = makeClaimKnex({ claimedRows: [], existingRow: null });
      await expect(uploadShortClip({
        momentId: 99,
        title: 'Revoked Clip — Waves Pest Control',
        description: 'Should fail when row is not approved',
        knex,
        env,
        fetchFn,
      })).rejects.toThrow(/not eligible for YouTube upload/i);

      expect(fetchFn).not.toHaveBeenCalled();
    });

    test('skips duplicate upload when moment metadata already has youtube_video_id', async () => {
      process.env.GATE_YOUTUBE_AUTO_POST = 'true';
      const fetchFn = jest.fn();
      const { knex } = makeClaimKnex({
        claimedRows: [],
        existingRow: {
          id: 42,
          metadata: { youtube_video_id: 'existingVid123', youtube_upload_status: 'uploaded' },
        },
      });

      const res = await uploadShortClip({
        momentId: 42,
        title: 'Pest control field clip — Waves Pest Control',
        description: 'Should not duplicate.',
        knex,
        env: {
          YOUTUBE_CLIENT_ID: 'cid',
          YOUTUBE_CLIENT_SECRET: 'csec',
          YOUTUBE_REFRESH_TOKEN: 'rtok',
        },
        fetchFn,
      });

      expect(res.uploaded).toBe(false);
      expect(res.skipped).toBe('already_uploaded');
      expect(res.videoId).toBe('existingVid123');
      expect(res.url).toBe('https://www.youtube.com/watch?v=existingVid123');
      expect(fetchFn).not.toHaveBeenCalled();
    });

    test('rejects concurrent upload when atomic claim is already held (uploading)', async () => {
      process.env.GATE_YOUTUBE_AUTO_POST = 'true';
      const fetchFn = jest.fn();
      const { knex } = makeClaimKnex({
        claimedRows: [],
        existingRow: {
          id: 42,
          metadata: { youtube_upload_status: 'uploading' },
        },
      });

      await expect(uploadShortClip({
        momentId: 42,
        title: 'Concurrent Clip — Waves Pest Control',
        description: 'Already uploading.',
        knex,
        env: {
          YOUTUBE_CLIENT_ID: 'cid',
          YOUTUBE_CLIENT_SECRET: 'csec',
          YOUTUBE_REFRESH_TOKEN: 'rtok',
        },
        fetchFn,
      })).rejects.toThrow(/already in progress/i);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    test('claims approved clip, loads bytes from approved storage key, performs 2-step resumable upload, and merges videoId atomically', async () => {
      process.env.GATE_YOUTUBE_AUTO_POST = 'true';
      const videoBytes = Buffer.from('0123456789abcdef');
      const uploadLocation = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=abc123';
      const { knex, updateFn } = makeClaimKnex({
        claimedRows: [{
          id: 42,
          media_storage_key: 'visual-service-notes/1001/clip.mp4',
          youtube_ok_at: '2026-11-28T14:05:00.000Z',
        }],
      });
      const loadClipBuffer = jest.fn().mockResolvedValue(videoBytes);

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
        momentId: 42,
        title: 'Fire Ant Mound Treatment — Waves Pest Control',
        description: 'How Waves Pest Control treats active fire ant mounds.',
        tags: ['fire ants', 'Florida'],
        mimeType: 'video/mp4',
        privacyStatus: 'unlisted',
        madeForKids: false,
        knex,
        loadClipBuffer,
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

      expect(loadClipBuffer).toHaveBeenCalledWith('visual-service-notes/1001/clip.mp4');
      // 1st update = atomic claim, 2nd update = atomic success merge
      expect(updateFn).toHaveBeenCalledTimes(2);
      expect(knex.raw).toHaveBeenCalledWith(
        "COALESCE(metadata, '{}'::jsonb) || ?::jsonb",
        [expect.stringContaining('"youtube_video_id":"dQw4w9WgXcQ"')]
      );

      expect(fetchFn).toHaveBeenCalledTimes(3);
      const [tokenUrl, tokenOpts] = fetchFn.mock.calls[0];
      expect(tokenUrl).toBe('https://oauth2.googleapis.com/token');
      expect(tokenOpts.body.toString()).toContain('client_id=gmail-client-id');

      const [initUrl, initOpts] = fetchFn.mock.calls[1];
      expect(initUrl).toBe('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status');
      expect(initOpts.method).toBe('POST');
      expect(initOpts.headers['X-Upload-Content-Length']).toBe(String(videoBytes.length));
      expect(initOpts.headers['X-Upload-Content-Type']).toBe('video/mp4');

      const [putUrl, putOpts] = fetchFn.mock.calls[2];
      expect(putUrl).toBe(uploadLocation);
      expect(putOpts.method).toBe('PUT');
      expect(putOpts.body).toEqual(videoBytes);
    });

    describe('of a finished social video', () => {
      const env = { GMAIL_CLIENT_ID: 'gmail-client-id', GMAIL_CLIENT_SECRET: 'gmail-client-secret-999', YOUTUBE_REFRESH_TOKEN: 'yt-refresh-token-999' };
      const token = makeResponse({ json: { access_token: 'ya29.synthetic-token', expires_in: 3600 } });
      const init = makeResponse({ headers: { Location: 'https://upload.test/session' } });
      const upload = (replies, over) => {
        const fetchFn = jest.fn();
        replies.forEach((reply) => (reply instanceof Error ? fetchFn.mockRejectedValueOnce(reply) : fetchFn.mockResolvedValueOnce(reply)));
        return { fetchFn, sent: uploadSocialVideo({ title: 'Wasps by the door', description: 'A nest came down.', buffer: Buffer.from('film'), env, fetchFn, ...over }) };
      };
      beforeEach(() => { process.env.GATE_YOUTUBE_AUTO_POST = 'true'; });

      test('is public and gives back the video id', async () => {
        const { fetchFn, sent } = upload([token, init, makeResponse({ json: { id: 'yt1' } })]);
        await expect(sent).resolves.toBe('yt1');
        expect(JSON.parse(fetchFn.mock.calls[1][1].body).status.privacyStatus).toBe('public');
        expect(fetchFn.mock.calls[2][1].body).toEqual(Buffer.from('film'));
      });

      test('takes a headline in title case, which is not a name', async () => {
        const { sent } = upload([token, init, makeResponse({ json: { id: 'yt1' } })], { title: 'Check Your Weep Holes', description: 'We checked weep holes in Lakewood Ranch today.' });
        await expect(sent).resolves.toBe('yt1');
        await expect(upload([], { description: 'A nest came down for customer John Smith.' }).sent).rejects.toMatchObject({ code: 'METADATA_PII_REJECTED', uploadStarted: false });
      });

      test('says whether YouTube was sent anything when it fails', async () => {
        await expect(upload([token, makeResponse({ ok: false, status: 500 })]).sent).rejects.toMatchObject({ uploadStarted: false });
        await expect(upload([], { title: 'Call 941-555-0100' }).sent).rejects.toMatchObject({ uploadStarted: false });
        await expect(upload([init, new Error('timed out')]).sent).rejects.toMatchObject({ uploadStarted: true });
      });

      test('sends nothing with the gate off', async () => {
        delete process.env.GATE_YOUTUBE_AUTO_POST;
        const { fetchFn, sent } = upload([]);
        await expect(sent).rejects.toMatchObject({ code: 'YOUTUBE_OFF', uploadStarted: false });
        expect(fetchFn).not.toHaveBeenCalled();
      });
    });

    test('aborts before PUT if technician approval is revoked during S3 load / upload init', async () => {
      process.env.GATE_YOUTUBE_AUTO_POST = 'true';
      const uploadLocation = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=revoked123';
      const { knex } = makeClaimKnex({
        claimedRows: [{
          id: 42,
          media_storage_key: 'visual-service-notes/1001/clip.mp4',
          youtube_ok_at: '2026-11-28T14:05:00.000Z',
        }],
        stillApprovedBeforePut: false,
      });
      const loadClipBuffer = jest.fn().mockResolvedValue(Buffer.from('mp4-bytes'));
      const fetchFn = jest.fn()
        .mockResolvedValueOnce(makeResponse({
          ok: true,
          status: 200,
          json: { access_token: 'ya29.test-token', expires_in: 3600 },
        }))
        .mockResolvedValueOnce(makeResponse({
          ok: true,
          status: 200,
          headers: { Location: uploadLocation },
        }));

      await expect(uploadShortClip({
        momentId: 42,
        title: 'Backyard perimeter clip — Waves Pest Control',
        description: 'Backyard clip.',
        knex,
        loadClipBuffer,
        env: {
          YOUTUBE_CLIENT_ID: 'yt-cid',
          YOUTUBE_CLIENT_SECRET: 'yt-csec',
          YOUTUBE_REFRESH_TOKEN: 'yt-rtok',
        },
        fetchFn,
      })).rejects.toThrow(/approval was revoked/i);

      // Token + init ran, PUT never ran!
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });

    test('redacts secrets and tokens from errors on upload failure', async () => {
      process.env.GATE_YOUTUBE_AUTO_POST = 'true';
      const secretRefresh = '1//0gSuperSecretRefreshTokenValue';
      const secretClient = 'GOCSPX-SuperSecretClientValue';
      const accessTok = 'ya29.a0SuperSecretAccessTokenValue';
      const { knex } = makeClaimKnex({
        claimedRows: [{
          id: 42,
          media_storage_key: 'visual-service-notes/1001/clip.mp4',
          youtube_ok_at: '2026-11-28T14:05:00.000Z',
        }],
      });
      const loadClipBuffer = jest.fn().mockResolvedValue(Buffer.from('mp4'));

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
        momentId: 42,
        title: 'Test Clip — Waves Pest Control',
        description: 'Desc',
        knex,
        loadClipBuffer,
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
          momentId: 42,
          title: 'Test Clip — Waves Pest Control',
          description: 'Desc',
          knex,
          loadClipBuffer,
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
    test('queries unposted approved video clips and strips PII and storage keys', async () => {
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
          media_storage_key: 'visual-service-notes/1001/John_Smith_123_Main_St.mp4',
          media_duration_seconds: '18.5',
          upload_status: 'uploaded',
          processing_status: 'processed',
          captured_at: '2026-11-28T14:00:00.000Z',
          youtube_ok_at: '2026-11-28T14:05:00.000Z',
          customer_id: 999,
          gps_latitude: 27.3364,
          note: 'Gate code 1234',
        },
      ];

      const chain = {
        where: jest.fn().mockReturnThis(),
        whereNull: jest.fn().mockReturnThis(),
        whereNotNull: jest.fn().mockReturnThis(),
        whereRaw: jest.fn().mockReturnThis(),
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
      expect(chain.whereRaw).toHaveBeenCalledWith(expect.stringContaining('youtube_upload_status'));
      expect(chain.whereRaw).toHaveBeenCalledWith(expect.stringContaining('youtube_video_id'));
      expect(chain.orderBy).toHaveBeenCalledWith('captured_at', 'desc');
      expect(chain.limit).toHaveBeenCalledWith(15);

      const selectedCols = chain.select.mock.calls[0][0];
      expect(selectedCols).not.toContain('customer_id');
      expect(selectedCols).not.toContain('property_id');
      expect(selectedCols).not.toContain('gps_latitude');
      expect(selectedCols).not.toContain('note');
      expect(selectedCols).not.toContain('media_storage_key');
      expect(selectedCols).not.toContain('thumbnail_storage_key');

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
          mediaDurationSeconds: 18.5,
          uploadStatus: 'uploaded',
          processingStatus: 'processed',
          capturedAt: '2026-11-28T14:00:00.000Z',
          youtubeOkAt: '2026-11-28T14:05:00.000Z',
        },
      ]);
      expect(clips[0].customerId).toBeUndefined();
      expect(clips[0].mediaStorageKey).toBeUndefined();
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

    test('uses Eastern calendar dates at 8 PM ET (next day in UTC) and parses Analytics v2 + Data v3 stats', async () => {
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
        now: new Date('2026-11-29T01:30:00Z'),
      });

      expect(res.configured).toBe(true);
      expect(res.days).toBe(28);
      expect(res.startDate).toBe('2026-11-01');
      expect(res.endDate).toBe('2026-11-28');
      expect(res.totals).toEqual({
        views: 400,
        estimatedMinutesWatched: 250,
        averageViewDuration: 37.5,
        likes: 35,
        subscribersGained: 7,
      });
      expect(res.daily).toHaveLength(2);
      expect(res.videos).toHaveLength(2);
      expect(res.videos[0].videoId).toBe('vid1');
      expect(res.videos[0].views).toBe(320);
    });

    test('deduplicates and caps explicit videoIds to maxVideos', async () => {
      const fetchFn = jest.fn()
        .mockResolvedValueOnce(makeResponse({
          ok: true,
          status: 200,
          json: { access_token: 'ya29.stats-token', expires_in: 3600 },
        }))
        .mockResolvedValueOnce(makeResponse({
          ok: true,
          status: 200,
          json: { columnHeaders: [], rows: [] },
        }))
        .mockResolvedValueOnce(makeResponse({
          ok: true,
          status: 200,
          json: {
            items: [
              { id: 'vidA', snippet: { title: 'A' }, statistics: { viewCount: '10', likeCount: '1', commentCount: '0' } },
            ],
          },
        }));

      const res = await fetchYouTubeChannelStats({
        days: 7,
        videoIds: ['vidA', 'vidA', 'vidB', 'vidC'],
        maxVideos: 1,
        env: {
          YOUTUBE_CLIENT_ID: 'yt-cid',
          YOUTUBE_CLIENT_SECRET: 'yt-csec',
          YOUTUBE_REFRESH_TOKEN: 'yt-rtok',
        },
        fetchFn,
      });

      expect(res.configured).toBe(true);
      expect(res.videosStatus).toBe('ok');
      expect(res.videosError).toBeNull();
      const videosReqUrl = fetchFn.mock.calls[2][0];
      expect(videosReqUrl).toContain('id=vidA');
      expect(videosReqUrl).not.toContain('vidB');
    });

    test('distinguishes unavailable video stats (HTTP 500) from an empty channel while preserving totals', async () => {
      const fetchFn = jest.fn()
        .mockResolvedValueOnce(makeResponse({
          ok: true,
          status: 200,
          json: { access_token: 'ya29.stats-token', expires_in: 3600 },
        }))
        .mockResolvedValueOnce(makeResponse({
          ok: true,
          status: 200,
          json: {
            columnHeaders: [{ name: 'day' }, { name: 'views' }],
            rows: [['2026-11-28', 50]],
          },
        }))
        .mockResolvedValueOnce(makeResponse({
          ok: false,
          status: 500,
          json: { error: { message: 'Backend Error' } },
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

      expect(res.configured).toBe(true);
      expect(res.totals.views).toBe(50);
      expect(res.videos).toEqual([]);
      expect(res.videosStatus).toBe('unavailable');
      expect(res.videosError).toMatch(/500/);
    });

    test('preserves channel totals when the secondary video stats request times out or throws', async () => {
      const fetchFn = jest.fn()
        .mockResolvedValueOnce(makeResponse({
          ok: true,
          status: 200,
          json: { access_token: 'ya29.stats-token-secret', expires_in: 3600 },
        }))
        .mockResolvedValueOnce(makeResponse({
          ok: true,
          status: 200,
          json: {
            columnHeaders: [{ name: 'day' }, { name: 'views' }, { name: 'likes' }],
            rows: [['2026-11-28', 120, 9]],
          },
        }))
        .mockRejectedValueOnce(new Error('The operation was aborted due to timeout'));

      const res = await fetchYouTubeChannelStats({
        days: 7,
        env: {
          YOUTUBE_CLIENT_ID: 'yt-cid',
          YOUTUBE_CLIENT_SECRET: 'yt-csec',
          YOUTUBE_REFRESH_TOKEN: 'yt-rtok',
        },
        fetchFn,
      });

      expect(res.configured).toBe(true);
      expect(res.totals.views).toBe(120);
      expect(res.totals.likes).toBe(9);
      expect(res.daily).toHaveLength(1);
      expect(res.videos).toEqual([]);
      expect(res.videosStatus).toBe('unavailable');
      expect(res.videosError).toMatch(/timeout/i);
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
