const http = require('http');
const express = require('express');

jest.mock('../services/email/email-sync', () => ({
  syncEmails: jest.fn(() => Promise.resolve({ newEmails: 1 })),
}));

jest.mock('../services/google-business', () => ({
  syncAllReviews: jest.fn(() => Promise.resolve({ synced: 2, new: 1 })),
  syncSingleReview: jest.fn(() => Promise.resolve({ synced: 1, new: 1 })),
  syncLocationRecentReviews: jest.fn(() => Promise.resolve({ synced: 1, new: 1, errors: [] })),
  _getClient: jest.fn(),
}));

jest.mock('../services/email/gmail-client', () => ({
  isConnected: jest.fn(),
  getGmail: jest.fn(),
}));

const emailSync = require('../services/email/email-sync');
const googleBusiness = require('../services/google-business');
const gmailClient = require('../services/email/gmail-client');
const { WAVES_LOCATIONS } = require('../config/locations');
const googlePubsubAlerts = require('../services/google-pubsub-alerts');
const {
  verifyPubSubPushRequest,
  handlePubSubPush,
  renewGmailWatch,
  configureGbpNotifications,
  resetCooldowns,
} = googlePubsubAlerts;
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
    googleBusiness.syncLocationRecentReviews.mockResolvedValue({ synced: 1, new: 1, errors: [] });
  });

  afterEach(() => {
    jest.restoreAllMocks();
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

    test('short-circuits concurrent Gmail burst pushes while sync is in flight with 429 (no stampede, no 500)', async () => {
      let resolveFirst;
      emailSync.syncEmails.mockImplementationOnce(() => new Promise((resolve) => {
        resolveFirst = resolve;
      }));

      const envelope = encodeEnvelope({
        emailAddress: 'contact@wavespestcontrol.com',
        historyId: '300',
      });
      const firstPromise = handlePubSubPush(envelope, { now: 10_000, cooldownMs: 5000 });
      // Wait a tick so first sync is actively in flight
      await Promise.resolve();

      const concurrent = await handlePubSubPush(
        encodeEnvelope({ emailAddress: 'contact@wavespestcontrol.com', historyId: '301' }),
        { now: 10_500, cooldownMs: 5000 }
      );
      expect(concurrent).toEqual({
        ok: false,
        status: 429,
        error: 'Sync already in progress — retry',
        retryAfterSec: 5,
        inFlight: true,
      });
      expect(emailSync.syncEmails).toHaveBeenCalledTimes(1);

      resolveFirst({ newEmails: 1 });
      const firstResult = await firstPromise;
      expect(firstResult).toEqual({ ok: true, kind: 'gmail', triggered: true });
    });

    test('stamps post-completion Date.now() so a slow (>5s) Gmail sync still enforces full cooldown afterward', async () => {
      let currentTime = 100_000;
      jest.spyOn(Date, 'now').mockImplementation(() => currentTime);

      emailSync.syncEmails.mockImplementationOnce(async () => {
        // Simulate a 6-second sync (longer than the 5-second cooldown window)
        currentTime += 6_000;
        return { newEmails: 1 };
      });

      const envelope = encodeEnvelope({
        emailAddress: 'contact@wavespestcontrol.com',
        historyId: '400',
      });
      const first = await handlePubSubPush(envelope, { cooldownMs: 5000 });
      expect(first).toEqual({ ok: true, kind: 'gmail', triggered: true });

      // 1 second after completion (7s after start): cooldown must STILL be active!
      currentTime += 1_000;
      const duringCooldown = await handlePubSubPush(envelope, { cooldownMs: 5000 });
      expect(duringCooldown).toEqual({
        ok: false,
        status: 429,
        error: 'Sync cooldown active — retry',
        retryAfterSec: 4,
      });
      expect(emailSync.syncEmails).toHaveBeenCalledTimes(1);

      // 5.001 seconds after completion: cooldown expires and next sync proceeds
      currentTime += 4_001;
      const afterCooldown = await handlePubSubPush(envelope, { cooldownMs: 5000 });
      expect(afterCooldown).toEqual({ ok: true, kind: 'gmail', triggered: true });
      expect(emailSync.syncEmails).toHaveBeenCalledTimes(2);
    });

    test('short-circuits concurrent GBP bursts, stamps post-completion cooldown after >5s sync, and releases lock on failure', async () => {
      const bradenton = WAVES_LOCATIONS.find((l) => l.id === 'bradenton');
      const reviewA = `${bradenton.googleLocationResourceName}/reviews/revA`;
      const reviewB = `${bradenton.googleLocationResourceName}/reviews/revB`;

      let currentTime = 200_000;
      jest.spyOn(Date, 'now').mockImplementation(() => currentTime);

      let resolveSync;
      googleBusiness.syncSingleReview.mockImplementationOnce(() => new Promise((resolve) => {
        resolveSync = resolve;
      }));

      const firstPromise = handlePubSubPush(
        encodeEnvelope({ type: 'NEW_REVIEW', review: reviewA }),
        { cooldownMs: 5000 }
      );
      await Promise.resolve();

      // Concurrent GBP push while first is in flight -> 429 inFlight (no duplicate sync)
      currentTime += 500;
      const concurrent = await handlePubSubPush(
        encodeEnvelope({ type: 'NEW_REVIEW', review: reviewB }),
        { cooldownMs: 5000 }
      );
      expect(concurrent).toEqual({
        ok: false,
        status: 429,
        error: 'Sync already in progress — retry',
        retryAfterSec: 5,
        inFlight: true,
      });
      expect(googleBusiness.syncSingleReview).toHaveBeenCalledTimes(1);

      // Concurrent Gmail push is an independent kind and is NOT blocked by in-flight GBP sync
      const gmailDuringGbp = await handlePubSubPush(
        encodeEnvelope({ emailAddress: 'contact@wavespestcontrol.com', historyId: '500' }),
        { cooldownMs: 5000 }
      );
      expect(gmailDuringGbp).toEqual({ ok: true, kind: 'gmail', triggered: true });

      // First GBP sync finishes after 6.5s (> 5s cooldown)
      currentTime += 6_000;
      resolveSync({ synced: 1, new: 1, errors: [] });
      expect(await firstPromise).toMatchObject({ ok: true, kind: 'gbp_review', triggered: true });

      // 2s after completion -> cooldown still active (retryAfterSec: 3)
      currentTime += 2_000;
      const cooled = await handlePubSubPush(
        encodeEnvelope({ type: 'NEW_REVIEW', review: reviewB }),
        { cooldownMs: 5000 }
      );
      expect(cooled).toEqual({
        ok: false,
        status: 429,
        error: 'Sync cooldown active — retry',
        retryAfterSec: 3,
      });

      // After cooldown expires, a failed sync releases in-flight lock without stamping cooldown
      currentTime += 3_001;
      googleBusiness.syncSingleReview.mockRejectedValueOnce(new Error('transient 503'));
      const failed = await handlePubSubPush(
        encodeEnvelope({ type: 'NEW_REVIEW', review: reviewB }),
        { cooldownMs: 5000 }
      );
      expect(failed).toEqual({ ok: false, status: 500, error: 'GBP review sync failed' });

      // Immediate retry succeeds without cooldown delay
      const retry = await handlePubSubPush(
        encodeEnvelope({ type: 'NEW_REVIEW', review: reviewB }),
        { cooldownMs: 5000 }
      );
      expect(retry).toMatchObject({ ok: true, kind: 'gbp_review', triggered: true });
    });

    test('falls back to location recent-review list sync when syncSingleReview returns Google 404 for a valid location', async () => {
      const parrish = WAVES_LOCATIONS.find((l) => l.id === 'parrish');
      const reviewName = `${parrish.googleLocationResourceName}/reviews/brandNew404`;
      const err404 = Object.assign(new Error('GBP getReview 404 NOT_FOUND'), { googleStatus: 404 });
      googleBusiness.syncSingleReview.mockRejectedValueOnce(err404);
      googleBusiness.syncLocationRecentReviews.mockResolvedValueOnce({ synced: 1, new: 1, errors: [] });

      const res = await handlePubSubPush(
        encodeEnvelope({ type: 'NEW_REVIEW', review: reviewName }),
        { now: 50_000, cooldownMs: 5000 }
      );

      expect(res).toEqual({
        ok: true,
        kind: 'gbp_review',
        eventType: 'NEW_REVIEW',
        review: reviewName,
        triggered: true,
        fallback: 'location_list',
      });
      expect(googleBusiness.syncSingleReview).toHaveBeenCalledWith(reviewName);
      expect(googleBusiness.syncLocationRecentReviews).toHaveBeenCalledWith(
        'parrish',
        expect.objectContaining({ reviewResourceName: reviewName })
      );
      expect(googleBusiness.syncAllReviews).not.toHaveBeenCalled();
    });

    test('does NOT fall back on non-404 syncSingleReview errors or unknown locations, and retries 500 when fallback finds nothing', async () => {
      const venice = WAVES_LOCATIONS.find((l) => l.id === 'venice');
      const veniceReview = `${venice.googleLocationResourceName}/reviews/rev500`;

      // Non-404 error (500) -> no fallback
      googleBusiness.syncSingleReview.mockRejectedValueOnce(
        Object.assign(new Error('GBP getReview 500 INTERNAL'), { googleStatus: 500 })
      );
      const res500 = await handlePubSubPush(
        encodeEnvelope({ type: 'NEW_REVIEW', review: veniceReview }),
        { now: 60_000, cooldownMs: 0 }
      );
      expect(res500).toEqual({ ok: false, status: 500, error: 'GBP review sync failed' });
      expect(googleBusiness.syncLocationRecentReviews).not.toHaveBeenCalled();
      expect(googleBusiness.syncAllReviews).not.toHaveBeenCalled();

      // 404 on unknown location -> no fallback
      googleBusiness.syncSingleReview.mockRejectedValueOnce(
        Object.assign(new Error('GBP getReview 404 NOT_FOUND'), { googleStatus: 404 })
      );
      const resUnknown = await handlePubSubPush(
        encodeEnvelope({ type: 'NEW_REVIEW', review: 'accounts/999/locations/888/reviews/unknown1' }),
        { now: 60_001, cooldownMs: 0 }
      );
      expect(resUnknown).toEqual({ ok: false, status: 500, error: 'GBP review sync failed' });
      expect(googleBusiness.syncLocationRecentReviews).not.toHaveBeenCalled();
      expect(googleBusiness.syncAllReviews).not.toHaveBeenCalled();

      // 404 on valid location, but target review not yet in list (synced: 0) -> retryable 500
      googleBusiness.syncSingleReview.mockRejectedValueOnce(
        Object.assign(new Error('GBP getReview 404 NOT_FOUND'), { googleStatus: 404 })
      );
      googleBusiness.syncLocationRecentReviews.mockResolvedValueOnce({ synced: 0, new: 0, errors: [] });
      const resNotInList = await handlePubSubPush(
        encodeEnvelope({ type: 'NEW_REVIEW', review: veniceReview }),
        { now: 60_002, cooldownMs: 0 }
      );
      expect(resNotInList).toEqual({ ok: false, status: 500, error: 'GBP review sync incomplete' });
      expect(googleBusiness.syncLocationRecentReviews).toHaveBeenCalledTimes(1);
    });

    test('bounds single-review 404 fallback by the same awaitBounded timeout budget and aborts signal', async () => {
      const sarasota = WAVES_LOCATIONS.find((l) => l.id === 'sarasota');
      const reviewName = `${sarasota.googleLocationResourceName}/reviews/slow404`;
      let observedSignal = null;

      googleBusiness.syncSingleReview.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        throw Object.assign(new Error('GBP getReview 404 NOT_FOUND'), { googleStatus: 404 });
      });
      googleBusiness.syncLocationRecentReviews.mockImplementationOnce((_locId, { signal }) => {
        observedSignal = signal;
        return new Promise((resolve) => {
          const t = setTimeout(() => resolve({ synced: 1, new: 1, errors: [] }), 200);
          signal?.addEventListener('abort', () => {
            clearTimeout(t);
            resolve({ synced: 0, new: 0, errors: [] });
          }, { once: true });
        });
      });

      const res = await handlePubSubPush(
        encodeEnvelope({ type: 'NEW_REVIEW', review: reviewName }),
        { now: 70_000, cooldownMs: 0, ackTimeoutMs: 75 }
      );

      expect(res).toEqual({ ok: false, status: 500, error: 'GBP review sync failed' });
      expect(observedSignal).not.toBeNull();
      expect(observedSignal.aborted).toBe(true);
    });

    test('does not launch an orphaned location fallback if syncSingleReview rejects with 404 after timeout abort', async () => {
      const bradenton = WAVES_LOCATIONS.find((l) => l.id === 'bradenton');
      const reviewName = `${bradenton.googleLocationResourceName}/reviews/late404`;
      let rejectSingle;
      googleBusiness.syncSingleReview.mockImplementationOnce(() => new Promise((_, reject) => {
        rejectSingle = reject;
      }));

      const res = await handlePubSubPush(
        encodeEnvelope({ type: 'NEW_REVIEW', review: reviewName }),
        { now: 71_000, cooldownMs: 0, ackTimeoutMs: 30 }
      );
      expect(res).toEqual({ ok: false, status: 500, error: 'GBP review sync failed' });

      rejectSingle(Object.assign(new Error('GBP getReview 404 NOT_FOUND'), { googleStatus: 404 }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(googleBusiness.syncLocationRecentReviews).not.toHaveBeenCalled();
      expect(googleBusiness.syncAllReviews).not.toHaveBeenCalled();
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

    test('catches unexpected async rejections from verifyPubSubPushRequest and handlePubSubPush with 500 JSON and privacy headers', async () => {
      process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN = 'valid-secret';
      process.env.GATE_GOOGLE_PUBSUB_ALERTS = 'true';

      jest.spyOn(googlePubsubAlerts, 'verifyPubSubPushRequest').mockRejectedValueOnce(new Error('secret internal crash'));
      const authBoom = await postWebhook('', {
        headers: { 'x-goog-pubsub-token': 'valid-secret' },
        body: encodeEnvelope({ emailAddress: 'contact@wavespestcontrol.com', historyId: '900' }),
      });
      expect(authBoom.status).toBe(500);
      expect(authBoom.body).toEqual({ ok: false, error: 'Internal server error' });
      expect(authBoom.headers.get('cache-control')).toBe('no-store');
      expect(authBoom.headers.get('x-robots-tag')).toBe('noindex');
      expect(authBoom.headers.get('referrer-policy')).toBe('no-referrer');

      jest.spyOn(googlePubsubAlerts, 'handlePubSubPush').mockRejectedValueOnce(new Error('unexpected push crash'));
      const pushBoom = await postWebhook('', {
        headers: { 'x-goog-pubsub-token': 'valid-secret' },
        body: encodeEnvelope({ emailAddress: 'contact@wavespestcontrol.com', historyId: '901' }),
      });
      expect(pushBoom.status).toBe(500);
      expect(pushBoom.body).toEqual({ ok: false, error: 'Internal server error' });
      expect(pushBoom.headers.get('cache-control')).toBe('no-store');
      expect(pushBoom.headers.get('x-robots-tag')).toBe('noindex');
      expect(pushBoom.headers.get('referrer-policy')).toBe('no-referrer');
    });

    test('returns 429 with Retry-After header when a concurrent burst push arrives while sync is in flight', async () => {
      process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN = 'valid-secret';
      process.env.GATE_GOOGLE_PUBSUB_ALERTS = 'true';

      let resolveSync;
      emailSync.syncEmails.mockImplementationOnce(() => new Promise((resolve) => {
        resolveSync = resolve;
      }));

      const firstReq = postWebhook('', {
        headers: { 'x-goog-pubsub-token': 'valid-secret' },
        body: encodeEnvelope({ emailAddress: 'contact@wavespestcontrol.com', historyId: '902' }),
      });
      // Give the first HTTP request a moment to reach emailSync.syncEmails
      await new Promise((resolve) => setTimeout(resolve, 25));

      const burstReq = await postWebhook('', {
        headers: { 'x-goog-pubsub-token': 'valid-secret' },
        body: encodeEnvelope({ emailAddress: 'contact@wavespestcontrol.com', historyId: '903' }),
      });
      expect(burstReq.status).toBe(429);
      expect(burstReq.headers.get('retry-after')).toBeTruthy();
      expect(burstReq.headers.get('cache-control')).toBe('no-store');
      expect(burstReq.body.ok).toBe(false);

      resolveSync({ newEmails: 1 });
      const firstRes = await firstReq;
      expect(firstRes.status).toBe(200);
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
    const bradentonAccount = `accounts/${WAVES_LOCATIONS.find((l) => l.id === 'bradenton').googleAccountId}`;

    test('no-ops when gate is off', async () => {
      const res = await configureGbpNotifications({
        accountName: bradentonAccount,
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

    test('resolves locationId from accountName for every Waves office instead of defaulting to bradenton', async () => {
      process.env.GATE_GOOGLE_PUBSUB_ALERTS = 'true';

      for (const loc of WAVES_LOCATIONS) {
        const accountName = `accounts/${loc.googleAccountId}`;
        const clientGetToken = jest.fn().mockResolvedValue({ token: `tok-${loc.id}` });
        const gbpStub = {
          _getClient: jest.fn().mockResolvedValue({ getAccessToken: clientGetToken }),
        };
        const fetchMock = jest.fn()
          .mockResolvedValueOnce({
            ok: false,
            status: 404,
            text: async () => '',
          })
          .mockResolvedValueOnce({
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              name: `${accountName}/notificationSetting`,
              pubsubTopic: 'projects/waves/topics/gbp',
              notificationTypes: ['NEW_REVIEW', 'UPDATED_REVIEW'],
            }),
          });

        const res = await configureGbpNotifications({
          accountName,
          topicName: 'projects/waves/topics/gbp',
          googleBusiness: gbpStub,
          fetchImpl: fetchMock,
        });

        expect(res.ok).toBe(true);
        expect(res.locationId).toBe(loc.id);
        expect(gbpStub._getClient).toHaveBeenCalledWith(loc.id);
        expect(fetchMock).toHaveBeenNthCalledWith(
          1,
          `https://mybusinessnotifications.googleapis.com/v1/${accountName}/notificationSetting`,
          expect.objectContaining({
            headers: expect.objectContaining({ Authorization: `Bearer tok-${loc.id}` }),
          })
        );
      }
    });

    test('fails closed for unknown GBP accounts and mismatched explicit locationId', async () => {
      process.env.GATE_GOOGLE_PUBSUB_ALERTS = 'true';
      const fetchMock = jest.fn();
      const gbpStub = { _getClient: jest.fn() };

      const unknownRes = await configureGbpNotifications({
        accountName: 'accounts/999999999999999999999',
        topicName: 'projects/waves/topics/gbp',
        googleBusiness: gbpStub,
        fetchImpl: fetchMock,
      });
      expect(unknownRes).toEqual({
        ok: false,
        error: 'Unknown GBP account: accounts/999999999999999999999',
      });
      expect(gbpStub._getClient).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();

      const parrish = WAVES_LOCATIONS.find((l) => l.id === 'parrish');
      const mismatchRes = await configureGbpNotifications({
        accountName: `accounts/${parrish.googleAccountId}`,
        locationId: 'bradenton',
        topicName: 'projects/waves/topics/gbp',
        googleBusiness: gbpStub,
        fetchImpl: fetchMock,
      });
      expect(mismatchRes).toEqual({
        ok: false,
        error: `GBP account accounts/${parrish.googleAccountId} does not match location bradenton`,
      });
      expect(gbpStub._getClient).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    test('reads existing setting, merges notificationTypes, and PATCHes when topic matches or is unset', async () => {
      process.env.GATE_GOOGLE_PUBSUB_ALERTS = 'true';
      const fetchMock = jest.fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            name: `${bradentonAccount}/notificationSetting`,
            pubsubTopic: 'projects/waves/topics/gbp',
            notificationTypes: ['NEW_QUESTION'],
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            name: `${bradentonAccount}/notificationSetting`,
            pubsubTopic: 'projects/waves/topics/gbp',
            notificationTypes: ['NEW_QUESTION', 'NEW_REVIEW', 'UPDATED_REVIEW'],
          }),
        });

      const res = await configureGbpNotifications({
        accountName: bradentonAccount,
        topicName: 'projects/waves/topics/gbp',
        accessToken: 'gbp-access-token',
        fetchImpl: fetchMock,
      });

      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        `https://mybusinessnotifications.googleapis.com/v1/${bradentonAccount}/notificationSetting`,
        expect.objectContaining({ method: 'GET' })
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        `https://mybusinessnotifications.googleapis.com/v1/${bradentonAccount}/notificationSetting?updateMask=pubsubTopic,notificationTypes`,
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({
            name: `${bradentonAccount}/notificationSetting`,
            pubsubTopic: 'projects/waves/topics/gbp',
            notificationTypes: ['NEW_QUESTION', 'NEW_REVIEW', 'UPDATED_REVIEW'],
          }),
        })
      );
      expect(res.ok).toBe(true);
      expect(res.locationId).toBe('bradenton');
    });

    test('refuses to overwrite a different existing pubsubTopic without forceOverwriteTopic', async () => {
      process.env.GATE_GOOGLE_PUBSUB_ALERTS = 'true';
      const fetchMock = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          name: `${bradentonAccount}/notificationSetting`,
          pubsubTopic: 'projects/other/topics/existing',
          notificationTypes: ['NEW_QUESTION'],
        }),
      });

      const res = await configureGbpNotifications({
        accountName: bradentonAccount,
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
        accountName: bradentonAccount,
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
