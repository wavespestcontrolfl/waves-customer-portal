const http = require('http');
const express = require('express');

jest.mock('../services/email/email-sync', () => ({
  syncEmails: jest.fn(() => Promise.resolve({ newEmails: 1 })),
}));

jest.mock('../services/google-business', () => ({
  syncAllReviews: jest.fn(() => Promise.resolve({ synced: 2, new: 1 })),
  syncSingleReview: jest.fn(() => Promise.resolve({ synced: 1, new: 1 })),
  _getClient: jest.fn(),
}));

jest.mock('../services/email/gmail-client', () => ({
  isConnected: jest.fn(),
  getGmail: jest.fn(),
}));

const emailSync = require('../services/email/email-sync');
const googleBusiness = require('../services/google-business');
const gmailClient = require('../services/email/gmail-client');
const {
  verifyPubSubPushRequest,
  handlePubSubPush,
  renewGmailWatch,
  configureGbpNotifications,
  resetCooldowns,
} = require('../services/google-pubsub-alerts');
const webhookRouter = require('../routes/webhooks-google-pubsub');

function encodeEnvelope(obj) {
  return {
    message: {
      data: Buffer.from(JSON.stringify(obj), 'utf8').toString('base64'),
      messageId: 'msg-1',
    },
    subscription: 'projects/waves/subscriptions/push-sub',
  };
}

const { noStore } = require('../middleware/no-store');
const { errorHandler } = require('../middleware/errors');

function buildApp(jsonLimit = '1mb') {
  const app = express();
  app.use('/api/webhooks/google-pubsub', noStore);
  app.use(express.json({ limit: jsonLimit }));
  app.use('/api/webhooks/google-pubsub', webhookRouter);
  app.use('/api/webhooks/google-pubsub', webhookRouter.pubsubJsonErrorHandler);
  app.use(errorHandler);
  return app;
}

describe('google-pubsub-alerts', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...savedEnv };
    delete process.env.GATE_GOOGLE_PUBSUB_ALERTS;
    delete process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN;
    delete process.env.GOOGLE_PUBSUB_OIDC_AUDIENCE;
    delete process.env.GOOGLE_PUBSUB_OIDC_EMAIL;
    delete process.env.GOOGLE_PUBSUB_GMAIL_TOPIC;
    delete process.env.GOOGLE_PUBSUB_GBP_TOPIC;
    resetCooldowns();
    jest.clearAllMocks();
    emailSync.syncEmails.mockResolvedValue({ newEmails: 1 });
    googleBusiness.syncAllReviews.mockResolvedValue({ synced: 2, new: 1 });
    googleBusiness.syncSingleReview.mockResolvedValue({ synced: 1, new: 1 });
  });

  afterEach(() => {
    resetCooldowns();
  });

  afterAll(() => {
    process.env = savedEnv;
  });

  describe('verifyPubSubPushRequest', () => {
    test('fails closed with 503 when neither token nor complete OIDC config (audience + email) is set', async () => {
      const res = await verifyPubSubPushRequest({
        headers: { 'x-goog-pubsub-token': 'anything' },
      });
      expect(res).toEqual({
        ok: false,
        status: 503,
        reason: 'verification_token_not_configured',
      });

      // Audience without expected service-account email must still fail closed!
      process.env.GOOGLE_PUBSUB_OIDC_AUDIENCE = 'https://portal.wavespestcontrol.com/api/webhooks/google-pubsub';
      const resMissingEmail = await verifyPubSubPushRequest({
        headers: { authorization: 'Bearer any.oidc.jwt' },
      });
      expect(resMissingEmail).toEqual({
        ok: false,
        status: 503,
        reason: 'verification_token_not_configured',
      });
    });

    test('returns 401 when no token or Bearer header is provided', async () => {
      process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN = 'secret-token-123';
      const res = await verifyPubSubPushRequest({ headers: {}, query: {} });
      expect(res).toEqual({
        ok: false,
        status: 401,
        reason: 'missing_token',
      });
    });

    test('returns 403 for wrong static token (different length and same length)', async () => {
      process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN = 'secret-token-123';
      expect(await verifyPubSubPushRequest({
        headers: { 'x-goog-pubsub-token': 'short' },
      })).toEqual({ ok: false, status: 403, reason: 'invalid_token' });

      expect(await verifyPubSubPushRequest({
        headers: { 'x-goog-pubsub-token': 'secret-token-124' },
      })).toEqual({ ok: false, status: 403, reason: 'invalid_token' });
    });

    test('accepts valid static token via header, Bearer, or query param — even when an OIDC Bearer header is also present', async () => {
      process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN = 'secret-token-123';

      expect(await verifyPubSubPushRequest({
        headers: { 'x-goog-pubsub-token': 'secret-token-123' },
      })).toEqual({ ok: true, method: 'token' });

      expect(await verifyPubSubPushRequest({
        headers: { authorization: 'Bearer secret-token-123' },
      })).toEqual({ ok: true, method: 'token' });

      // Authenticated Pub/Sub subscription sends an OIDC JWT in Authorization
      // alongside ?token=<static-secret>: the Bearer header must not shadow ?token=.
      expect(await verifyPubSubPushRequest({
        headers: { authorization: 'Bearer eyJhbGciOiJSUzI1NiJ9.payload.sig' },
        query: { token: 'secret-token-123' },
      })).toEqual({ ok: true, method: 'token' });
    });

    test('verifies OIDC Bearer ID token audience and optional service account email', async () => {
      process.env.GOOGLE_PUBSUB_OIDC_AUDIENCE = 'https://portal.wavespestcontrol.com/api/webhooks/google-pubsub';
      process.env.GOOGLE_PUBSUB_OIDC_EMAIL = 'pubsub-push@waves.iam.gserviceaccount.com';

      const verifyIdToken = jest.fn().mockResolvedValue({
        getPayload: () => ({
          email: 'pubsub-push@waves.iam.gserviceaccount.com',
          email_verified: true,
        }),
      });

      const ok = await verifyPubSubPushRequest(
        { headers: { authorization: 'Bearer valid.oidc.jwt' } },
        { verifyIdToken }
      );
      expect(ok).toEqual({
        ok: true,
        method: 'oidc',
        email: 'pubsub-push@waves.iam.gserviceaccount.com',
      });
      expect(verifyIdToken).toHaveBeenCalledWith({
        idToken: 'valid.oidc.jwt',
        audience: 'https://portal.wavespestcontrol.com/api/webhooks/google-pubsub',
      });

      // Mismatched service account email -> 403
      verifyIdToken.mockResolvedValueOnce({
        getPayload: () => ({
          email: 'other@evil.iam.gserviceaccount.com',
          email_verified: true,
        }),
      });
      expect(await verifyPubSubPushRequest(
        { headers: { authorization: 'Bearer wrong.email.jwt' } },
        { verifyIdToken }
      )).toEqual({ ok: false, status: 403, reason: 'oidc_email_mismatch' });

      // Signature verification throws -> 403
      verifyIdToken.mockRejectedValueOnce(new Error('invalid signature'));
      expect(await verifyPubSubPushRequest(
        { headers: { authorization: 'Bearer bad.sig.jwt' } },
        { verifyIdToken }
      )).toEqual({ ok: false, status: 403, reason: 'invalid_oidc_token' });
    });
  });

  describe('handlePubSubPush', () => {
    test('rejects missing or malformed base64/JSON message data with 400', async () => {
      expect((await handlePubSubPush({})).status).toBe(400);
      expect((await handlePubSubPush({ message: {} })).status).toBe(400);
      // Malformed base64 with invalid characters must be rejected even if Buffer.from would ignore them
      const validB64 = Buffer.from(JSON.stringify({ emailAddress: 'a@b.com', historyId: '1' }), 'utf8').toString('base64');
      expect(await handlePubSubPush({
        message: { data: `!@#${validB64}` },
      })).toMatchObject({ ok: false, status: 400 });
      expect(await handlePubSubPush({
        message: { data: Buffer.from('not-json', 'utf8').toString('base64') },
      })).toMatchObject({ ok: false, status: 400 });
      expect(await handlePubSubPush({
        message: { data: Buffer.from('[1,2,3]', 'utf8').toString('base64') },
      })).toMatchObject({ ok: false, status: 400 });
    });

    test('triggers awaited Gmail incremental sync and returns retryable 429 during cooldown', async () => {
      const envelope = encodeEnvelope({
        emailAddress: 'contact@wavespestcontrol.com',
        historyId: '987654',
      });

      const first = await handlePubSubPush(envelope, { now: 10_000, cooldownMs: 5000 });
      expect(first).toEqual({ ok: true, kind: 'gmail', triggered: true });
      expect(emailSync.syncEmails).toHaveBeenCalledTimes(1);

      // Within cooldown — returns retryable 429 so Pub/Sub durably redelivers
      const second = await handlePubSubPush(envelope, { now: 12_000, cooldownMs: 5000 });
      expect(second).toEqual({
        ok: false,
        status: 429,
        error: 'Sync cooldown active — retry',
        retryAfterSec: 3,
      });
      expect(emailSync.syncEmails).toHaveBeenCalledTimes(1);

      // After cooldown expires — triggers again
      const third = await handlePubSubPush(envelope, { now: 15_001, cooldownMs: 5000 });
      expect(third).toEqual({ ok: true, kind: 'gmail', triggered: true });
      expect(emailSync.syncEmails).toHaveBeenCalledTimes(2);
    });

    test('returns 500 when Gmail sync rejects OR resolves with an error/incomplete result', async () => {
      emailSync.syncEmails.mockRejectedValueOnce(new Error('DB connection lost'));
      const rejected = await handlePubSubPush(encodeEnvelope({
        emailAddress: 'contact@wavespestcontrol.com',
        historyId: '101',
      }));
      expect(rejected).toEqual({ ok: false, status: 500, error: 'Gmail incremental sync failed' });

      emailSync.syncEmails.mockResolvedValueOnce({ newEmails: 0, error: 'Gmail not connected' });
      const resolvedErr = await handlePubSubPush(encodeEnvelope({
        emailAddress: 'contact@wavespestcontrol.com',
        historyId: '102',
      }));
      expect(resolvedErr).toEqual({ ok: false, status: 500, error: 'Gmail incremental sync incomplete' });

      // Cursor held due to failed message -> 500
      emailSync.syncEmails.mockResolvedValueOnce({ newEmails: 0, lastHistoryId: '103', held: 1 });
      const heldRes = await handlePubSubPush(encodeEnvelope({
        emailAddress: 'contact@wavespestcontrol.com',
        historyId: '103',
      }));
      expect(heldRes).toEqual({ ok: false, status: 500, error: 'Gmail incremental sync incomplete' });

      // Joined an earlier poll whose historyId is behind the push -> 500
      emailSync.syncEmails.mockResolvedValueOnce({ newEmails: 0, lastHistoryId: '100', held: 0 });
      const behindRes = await handlePubSubPush(encodeEnvelope({
        emailAddress: 'contact@wavespestcontrol.com',
        historyId: '105',
      }));
      expect(behindRes).toEqual({ ok: false, status: 500, error: 'Gmail incremental sync incomplete' });
    });

    test('uses targeted syncSingleReview and returns retryable 500 on busy lock or storage failure', async () => {
      const reviewName = 'accounts/111/locations/222/reviews/abc123';
      const newReview = encodeEnvelope({
        type: 'NEW_REVIEW',
        review: reviewName,
      });

      const first = await handlePubSubPush(newReview, { now: 20_000, cooldownMs: 5000 });
      expect(first).toEqual({
        ok: true,
        kind: 'gbp_review',
        eventType: 'NEW_REVIEW',
        review: reviewName,
        triggered: true,
      });
      expect(googleBusiness.syncSingleReview).toHaveBeenCalledWith(reviewName);
      expect(googleBusiness.syncAllReviews).not.toHaveBeenCalled();

      // Burst UPDATED_REVIEW during cooldown returns retryable 429
      const updatedReviewName = 'accounts/111/locations/222/reviews/xyz789';
      const second = await handlePubSubPush(
        encodeEnvelope({ notificationType: 'UPDATED_REVIEW', review: updatedReviewName }),
        { now: 21_000, cooldownMs: 5000 }
      );
      expect(second).toEqual({
        ok: false,
        status: 429,
        error: 'Sync cooldown active — retry',
        retryAfterSec: 4,
      });

      // After cooldown, busy lock returns retryable 500
      googleBusiness.syncSingleReview.mockResolvedValueOnce({ synced: 0, new: 0, skipped: 'lease_held' });
      const locked = await handlePubSubPush(
        encodeEnvelope({ notificationType: 'UPDATED_REVIEW', review: updatedReviewName }),
        { now: 26_000, cooldownMs: 5000 }
      );
      expect(locked).toEqual({ ok: false, status: 500, error: 'GBP review sync incomplete' });

      // Unknown location is non-retryable 200 no-op
      googleBusiness.syncSingleReview.mockResolvedValueOnce({ synced: 0, new: 0, skipped: 'unknown_location' });
      const unknown = await handlePubSubPush(
        encodeEnvelope({ type: 'NEW_REVIEW', review: 'accounts/999/locations/888/reviews/r1' }),
        { now: 26_001, cooldownMs: 5000 }
      );
      expect(unknown).toMatchObject({
        ok: true,
        kind: 'gbp_review',
        triggered: false,
        reason: 'unknown_location',
      });
    });

    test('rejects malformed review resource name with 400 without launching syncAllReviews, and retries concurrent_skip', async () => {
      const malformed = await handlePubSubPush(
        encodeEnvelope({ type: 'NEW_REVIEW', review: 'accounts/111/bad-review-path' }),
        { now: 30_000, cooldownMs: 5000 }
      );
      expect(malformed).toEqual({ ok: false, status: 400, error: 'Invalid GBP review resource name' });
      expect(googleBusiness.syncAllReviews).not.toHaveBeenCalled();

      // Valid fallback without review name, but one location had concurrent_skip -> 500
      googleBusiness.syncAllReviews.mockResolvedValueOnce({
        synced: 1,
        new: 0,
        errors: [],
        sources: { bradenton: 'gbp', venice: 'concurrent_skip' },
      });
      const skippedRes = await handlePubSubPush(
        encodeEnvelope({ type: 'NEW_REVIEW', location: 'accounts/111/locations/222' }),
        { now: 30_001, cooldownMs: 5000 }
      );
      expect(skippedRes).toEqual({ ok: false, status: 500, error: 'GBP review sync incomplete' });
    });

    test('falls back to syncAllReviews only when GBP push has no review resource name', async () => {
      const res = await handlePubSubPush(
        encodeEnvelope({ type: 'NEW_REVIEW', location: 'accounts/111/locations/222' }),
        { now: 30_000, cooldownMs: 5000 }
      );
      expect(res).toEqual({
        ok: true,
        kind: 'gbp_review',
        eventType: 'NEW_REVIEW',
        review: null,
        triggered: true,
      });
      expect(googleBusiness.syncAllReviews).toHaveBeenCalledTimes(1);
    });

    test('returns kind unknown without triggering any sync for unrelated JSON payloads', async () => {
      const res = await handlePubSubPush(encodeEnvelope({ foo: 'bar' }));
      expect(res).toEqual({ ok: true, kind: 'unknown', triggered: false });
      expect(emailSync.syncEmails).not.toHaveBeenCalled();
      expect(googleBusiness.syncAllReviews).not.toHaveBeenCalled();
      expect(googleBusiness.syncSingleReview).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/webhooks/google-pubsub route', () => {
    let server;
    let baseUrl;

    beforeAll((done) => {
      server = http.createServer(buildApp());
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        done();
      });
    });

    afterAll((done) => {
      server.close(done);
    });

    async function postWebhook(pathSuffix, { headers = {}, body = {} } = {}) {
      const res = await fetch(`${baseUrl}/api/webhooks/google-pubsub${pathSuffix}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      return { status: res.status, headers: res.headers, body: json };
    }

    test('verifies auth BEFORE checking gate and sets privacy headers', async () => {
      const r503 = await postWebhook('');
      expect(r503.status).toBe(503);
      expect(r503.headers.get('cache-control')).toBe('no-store');
      expect(r503.headers.get('x-robots-tag')).toBe('noindex');
      expect(r503.headers.get('referrer-policy')).toBe('no-referrer');

      process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN = 'valid-secret';

      const r401 = await postWebhook('');
      expect(r401.status).toBe(401);

      const r403 = await postWebhook('', {
        headers: { 'x-goog-pubsub-token': 'wrong-secret' },
      });
      expect(r403.status).toBe(403);
    });

    test('returns 200 { ok: true, skipped: "gate_off" } when gate is off and auth is valid', async () => {
      process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN = 'valid-secret';
      const res = await postWebhook('', {
        headers: { 'x-goog-pubsub-token': 'valid-secret' },
        body: encodeEnvelope({ emailAddress: 'contact@wavespestcontrol.com', historyId: '100' }),
      });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, skipped: 'gate_off' });
      expect(emailSync.syncEmails).not.toHaveBeenCalled();
    });

    test('processes push and returns 200 when gate is on and auth is valid', async () => {
      process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN = 'valid-secret';
      process.env.GATE_GOOGLE_PUBSUB_ALERTS = 'true';

      const res = await postWebhook('', {
        headers: { Authorization: 'Bearer valid-secret' },
        body: encodeEnvelope({ emailAddress: 'contact@wavespestcontrol.com', historyId: '200' }),
      });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, kind: 'gmail', triggered: true });
      expect(emailSync.syncEmails).toHaveBeenCalledTimes(1);
    });

    test('returns 500 when sync fails so Pub/Sub retries delivery', async () => {
      process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN = 'valid-secret';
      process.env.GATE_GOOGLE_PUBSUB_ALERTS = 'true';
      emailSync.syncEmails.mockRejectedValueOnce(new Error('transient error'));

      const res = await postWebhook('', {
        headers: { 'x-goog-pubsub-token': 'valid-secret' },
        body: encodeEnvelope({ emailAddress: 'contact@wavespestcontrol.com', historyId: '201' }),
      });

      expect(res.status).toBe(500);
      expect(res.body.ok).toBe(false);
    });

    test('returns 400 on malformed JSON body and 413 on oversized body through production errorHandler with privacy headers', async () => {
      const smallAppServer = http.createServer(buildApp('256b'));
      await new Promise((resolve) => smallAppServer.listen(0, '127.0.0.1', resolve));
      try {
        const { port } = smallAppServer.address();
        const url = `http://127.0.0.1:${port}/api/webhooks/google-pubsub`;

        const badJsonRes = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{"broken":',
        });
        expect(badJsonRes.status).toBe(400);
        expect(badJsonRes.headers.get('cache-control')).toBe('no-store');
        expect(badJsonRes.headers.get('x-robots-tag')).toBe('noindex');
        expect(badJsonRes.headers.get('referrer-policy')).toBe('no-referrer');

        const hugeRes = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pad: 'x'.repeat(1024) }),
        });
        expect(hugeRes.status).toBe(413);
        expect(hugeRes.headers.get('cache-control')).toBe('no-store');
      } finally {
        await new Promise((resolve) => smallAppServer.close(resolve));
      }
    });

    test('returns 400 on malformed message data when gate is on', async () => {
      process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN = 'valid-secret';
      process.env.GATE_GOOGLE_PUBSUB_ALERTS = 'true';

      const res = await postWebhook('?token=valid-secret', {
        body: { message: { data: 'bm90LWpzb24=' } },
      });

      expect(res.status).toBe(400);
      expect(res.body.ok).toBe(false);
    });
  });

  describe('renewGmailWatch', () => {
    test('no-ops when gate is off', async () => {
      process.env.GOOGLE_PUBSUB_GMAIL_TOPIC = 'projects/waves/topics/gmail';
      const res = await renewGmailWatch();
      expect(res).toEqual({ ok: false, skipped: 'gate_off' });
      expect(gmailClient.isConnected).not.toHaveBeenCalled();
    });

    test('skips when topic is missing or Gmail is not connected', async () => {
      process.env.GATE_GOOGLE_PUBSUB_ALERTS = 'true';
      expect(await renewGmailWatch()).toEqual({ ok: false, skipped: 'missing_topic' });

      process.env.GOOGLE_PUBSUB_GMAIL_TOPIC = 'projects/waves/topics/gmail';
      gmailClient.isConnected.mockResolvedValue(false);
      expect(await renewGmailWatch()).toEqual({ ok: false, skipped: 'gmail_not_connected' });
    });

    test('calls gmail.users.watch with INBOX label when gate is on and Gmail is connected', async () => {
      process.env.GATE_GOOGLE_PUBSUB_ALERTS = 'true';
      process.env.GOOGLE_PUBSUB_GMAIL_TOPIC = 'projects/waves/topics/gmail';
      gmailClient.isConnected.mockResolvedValue(true);
      const watchMock = jest.fn().mockResolvedValue({
        data: { historyId: '555123', expiration: '1799999999000' },
      });
      gmailClient.getGmail.mockResolvedValue({ users: { watch: watchMock } });

      const res = await renewGmailWatch();
      expect(watchMock).toHaveBeenCalledWith({
        userId: 'me',
        requestBody: {
          topicName: 'projects/waves/topics/gmail',
          labelIds: ['INBOX'],
        },
      });
      expect(res).toEqual({
        ok: true,
        historyId: '555123',
        expiration: '1799999999000',
      });
    });
  });

  describe('configureGbpNotifications', () => {
    test('no-ops when gate is off', async () => {
      const res = await configureGbpNotifications({
        accountName: 'accounts/12345',
        topicName: 'projects/waves/topics/gbp',
      });
      expect(res).toEqual({ ok: false, skipped: 'gate_off' });
    });

    test('rejects invalid accountName to prevent path traversal', async () => {
      process.env.GATE_GOOGLE_PUBSUB_ALERTS = 'true';
      const res = await configureGbpNotifications({
        accountName: 'accounts/123/../../evil',
        topicName: 'projects/waves/topics/gbp',
        accessToken: 'tok',
      });
      expect(res).toEqual({ ok: false, skipped: 'missing_or_invalid_config' });
    });

    test('reads existing setting, merges notificationTypes, and PATCHes when topic matches or is unset', async () => {
      process.env.GATE_GOOGLE_PUBSUB_ALERTS = 'true';
      const fetchMock = jest.fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            name: 'accounts/12345/notificationSetting',
            pubsubTopic: 'projects/waves/topics/gbp',
            notificationTypes: ['NEW_QUESTION'],
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            name: 'accounts/12345/notificationSetting',
            pubsubTopic: 'projects/waves/topics/gbp',
            notificationTypes: ['NEW_QUESTION', 'NEW_REVIEW', 'UPDATED_REVIEW'],
          }),
        });

      const res = await configureGbpNotifications({
        accountName: 'accounts/12345',
        topicName: 'projects/waves/topics/gbp',
        accessToken: 'gbp-access-token',
        fetchImpl: fetchMock,
      });

      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        'https://mybusinessnotifications.googleapis.com/v1/accounts/12345/notificationSetting',
        expect.objectContaining({ method: 'GET' })
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        'https://mybusinessnotifications.googleapis.com/v1/accounts/12345/notificationSetting?updateMask=pubsubTopic,notificationTypes',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({
            name: 'accounts/12345/notificationSetting',
            pubsubTopic: 'projects/waves/topics/gbp',
            notificationTypes: ['NEW_QUESTION', 'NEW_REVIEW', 'UPDATED_REVIEW'],
          }),
        })
      );
      expect(res.ok).toBe(true);
    });

    test('refuses to overwrite a different existing pubsubTopic without forceOverwriteTopic', async () => {
      process.env.GATE_GOOGLE_PUBSUB_ALERTS = 'true';
      const fetchMock = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          name: 'accounts/12345/notificationSetting',
          pubsubTopic: 'projects/other/topics/existing',
          notificationTypes: ['NEW_QUESTION'],
        }),
      });

      const res = await configureGbpNotifications({
        accountName: 'accounts/12345',
        topicName: 'projects/waves/topics/gbp',
        accessToken: 'gbp-access-token',
        fetchImpl: fetchMock,
      });

      expect(res).toEqual({
        ok: false,
        error: 'Existing pubsubTopic mismatch',
        existingTopic: 'projects/other/topics/existing',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('stops before PATCH when GET returns 200 with empty or unreadable JSON', async () => {
      process.env.GATE_GOOGLE_PUBSUB_ALERTS = 'true';
      const fetchMock = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => '',
      });

      const res = await configureGbpNotifications({
        accountName: 'accounts/12345',
        topicName: 'projects/waves/topics/gbp',
        accessToken: 'gbp-access-token',
        fetchImpl: fetchMock,
      });

      expect(res).toEqual({
        ok: false,
        status: 200,
        error: 'Unreadable GBP notificationSetting response',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});
