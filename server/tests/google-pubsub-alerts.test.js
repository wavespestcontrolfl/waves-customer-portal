const http = require('http');
const express = require('express');

jest.mock('../services/email/email-sync', () => ({
  syncEmails: jest.fn(() => Promise.resolve({ newEmails: 1 })),
}));

jest.mock('../services/google-business', () => ({
  syncAllReviews: jest.fn(() => Promise.resolve({ synced: 2, new: 1 })),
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

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/webhooks/google-pubsub', webhookRouter);
  return app;
}

describe('google-pubsub-alerts', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...savedEnv };
    delete process.env.GATE_GOOGLE_PUBSUB_ALERTS;
    delete process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN;
    delete process.env.GOOGLE_PUBSUB_GMAIL_TOPIC;
    delete process.env.GOOGLE_PUBSUB_GBP_TOPIC;
    resetCooldowns();
    jest.clearAllMocks();
  });

  afterAll(() => {
    process.env = savedEnv;
  });

  describe('verifyPubSubPushRequest', () => {
    test('fails closed with 503 when GOOGLE_PUBSUB_VERIFICATION_TOKEN is not configured', () => {
      const res = verifyPubSubPushRequest({
        headers: { 'x-goog-pubsub-token': 'anything' },
      });
      expect(res).toEqual({
        ok: false,
        status: 503,
        reason: 'verification_token_not_configured',
      });
    });

    test('returns 401 when no token is provided', () => {
      process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN = 'secret-token-123';
      const res = verifyPubSubPushRequest({ headers: {}, query: {} });
      expect(res).toEqual({
        ok: false,
        status: 401,
        reason: 'missing_token',
      });
    });

    test('returns 403 for wrong token (different length and same length)', () => {
      process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN = 'secret-token-123';
      expect(verifyPubSubPushRequest({
        headers: { 'x-goog-pubsub-token': 'short' },
      })).toEqual({ ok: false, status: 403, reason: 'invalid_token' });

      expect(verifyPubSubPushRequest({
        headers: { 'x-goog-pubsub-token': 'secret-token-124' },
      })).toEqual({ ok: false, status: 403, reason: 'invalid_token' });
    });

    test('accepts valid token via x-goog-pubsub-token header, Bearer header, or query param', () => {
      process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN = 'secret-token-123';

      expect(verifyPubSubPushRequest({
        headers: { 'x-goog-pubsub-token': 'secret-token-123' },
      })).toEqual({ ok: true });

      expect(verifyPubSubPushRequest({
        headers: { authorization: 'Bearer secret-token-123' },
      })).toEqual({ ok: true });

      expect(verifyPubSubPushRequest({
        headers: {},
        query: { token: 'secret-token-123' },
      })).toEqual({ ok: true });
    });
  });

  describe('handlePubSubPush', () => {
    test('rejects missing or malformed base64/JSON message data with 400', () => {
      expect(handlePubSubPush({}).status).toBe(400);
      expect(handlePubSubPush({ message: {} }).status).toBe(400);
      expect(handlePubSubPush({
        message: { data: Buffer.from('not-json', 'utf8').toString('base64') },
      })).toMatchObject({ ok: false, status: 400 });
      expect(handlePubSubPush({
        message: { data: Buffer.from('[1,2,3]', 'utf8').toString('base64') },
      })).toMatchObject({ ok: false, status: 400 });
    });

    test('triggers Gmail incremental sync on Gmail watch push and debounces bursts', () => {
      const envelope = encodeEnvelope({
        emailAddress: 'contact@wavespestcontrol.com',
        historyId: '987654',
      });

      const first = handlePubSubPush(envelope, { now: 10_000, cooldownMs: 5000 });
      expect(first).toEqual({ ok: true, kind: 'gmail', triggered: true });
      expect(emailSync.syncEmails).toHaveBeenCalledTimes(1);

      // Within 5s cooldown — debounced
      const second = handlePubSubPush(envelope, { now: 12_000, cooldownMs: 5000 });
      expect(second).toEqual({ ok: true, kind: 'gmail', triggered: false, reason: 'cooldown' });
      expect(emailSync.syncEmails).toHaveBeenCalledTimes(1);

      // After cooldown expires — triggers again
      const third = handlePubSubPush(envelope, { now: 15_001, cooldownMs: 5000 });
      expect(third).toEqual({ ok: true, kind: 'gmail', triggered: true });
      expect(emailSync.syncEmails).toHaveBeenCalledTimes(2);
    });

    test('triggers GBP review sync on NEW_REVIEW and UPDATED_REVIEW pushes with cooldown', () => {
      const newReview = encodeEnvelope({
        type: 'NEW_REVIEW',
        location: 'accounts/1/locations/2',
      });
      const updatedReview = encodeEnvelope({
        notificationType: 'UPDATED_REVIEW',
        location: 'accounts/1/locations/2',
      });

      const first = handlePubSubPush(newReview, { now: 20_000, cooldownMs: 5000 });
      expect(first).toEqual({
        ok: true,
        kind: 'gbp_review',
        eventType: 'NEW_REVIEW',
        triggered: true,
      });
      expect(googleBusiness.syncAllReviews).toHaveBeenCalledTimes(1);

      // Burst within cooldown
      const second = handlePubSubPush(updatedReview, { now: 21_000, cooldownMs: 5000 });
      expect(second).toEqual({
        ok: true,
        kind: 'gbp_review',
        eventType: 'UPDATED_REVIEW',
        triggered: false,
        reason: 'cooldown',
      });
      expect(googleBusiness.syncAllReviews).toHaveBeenCalledTimes(1);

      // After cooldown
      const third = handlePubSubPush(updatedReview, { now: 25_001, cooldownMs: 5000 });
      expect(third).toEqual({
        ok: true,
        kind: 'gbp_review',
        eventType: 'UPDATED_REVIEW',
        triggered: true,
      });
      expect(googleBusiness.syncAllReviews).toHaveBeenCalledTimes(2);
    });

    test('returns kind unknown without triggering any sync for unrelated JSON payloads', () => {
      const res = handlePubSubPush(encodeEnvelope({ foo: 'bar' }));
      expect(res).toEqual({ ok: true, kind: 'unknown', triggered: false });
      expect(emailSync.syncEmails).not.toHaveBeenCalled();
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
      return { status: res.status, body: json };
    }

    test('verifies auth BEFORE checking gate (unauthenticated callers get 401/403/503 even when dark)', async () => {
      // Unset token -> 503
      const r503 = await postWebhook('');
      expect(r503.status).toBe(503);

      process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN = 'valid-secret';

      // Missing token -> 401
      const r401 = await postWebhook('');
      expect(r401.status).toBe(401);

      // Wrong token -> 403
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

    test('PATCHes mybusinessnotifications v1 notificationSetting when gate is on', async () => {
      process.env.GATE_GOOGLE_PUBSUB_ALERTS = 'true';
      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          name: 'accounts/12345/notificationSetting',
          pubsubTopic: 'projects/waves/topics/gbp',
          notificationTypes: ['NEW_REVIEW', 'UPDATED_REVIEW'],
        }),
      });

      const res = await configureGbpNotifications({
        accountName: 'accounts/12345',
        topicName: 'projects/waves/topics/gbp',
        accessToken: 'gbp-access-token',
        fetchImpl: fetchMock,
      });

      expect(fetchMock).toHaveBeenCalledWith(
        'https://mybusinessnotifications.googleapis.com/v1/accounts/12345/notificationSetting?updateMask=pubsubTopic,notificationTypes',
        expect.objectContaining({
          method: 'PATCH',
          headers: expect.objectContaining({
            Authorization: 'Bearer gbp-access-token',
          }),
        })
      );
      expect(res.ok).toBe(true);
      expect(res.setting.notificationTypes).toEqual(['NEW_REVIEW', 'UPDATED_REVIEW']);
    });
  });
});
