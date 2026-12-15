const http = require('http');
const express = require('express');
const featureGates = require('../config/feature-gates');
const { CONSENT_VERSION } = require('../services/payment-method-consent-text');

const mockLoadSecureCardPageData = jest.fn();
const mockReplaceSecureCardIntent = jest.fn();

jest.mock('../models/db', () => jest.fn(() => ({ where: () => ({ first: jest.fn(async () => null) }) })));

jest.mock('../services/appointment-card-request', () => ({
  loadSecureCardPageData: (...args) => mockLoadSecureCardPageData(...args),
  completeSecureCardCapture: jest.fn(),
  replaceSecureCardIntent: (...args) => mockReplaceSecureCardIntent(...args),
}));

jest.mock('../services/in-person-handoff', () => ({
  buildTermsPayload: jest.fn(async () => null),
  recordHandoffTermsAcceptance: jest.fn(),
  TERMS_REQUIRED_MESSAGE: 'Terms required',
}));

jest.mock('../services/customer-page-views', () => ({
  recordPageView: jest.fn(async () => {}),
  logViewFailure: jest.fn(),
}));

const secureCardPublicRouter = require('../routes/secure-card-public');

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/api/public/secure-card', secureCardPublicRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('GATE_WALLET_CARD_SAVE (owner 2026-12-14 ALL REC)', () => {
  const prev = process.env.GATE_WALLET_CARD_SAVE;

  afterEach(() => {
    if (prev === undefined) delete process.env.GATE_WALLET_CARD_SAVE;
    else process.env.GATE_WALLET_CARD_SAVE = prev;
    jest.clearAllMocks();
  });

  test('defaults dark (false) and only turns on for strict "true"', () => {
    delete process.env.GATE_WALLET_CARD_SAVE;
    expect(featureGates.walletCardSaveLive()).toBe(false);

    process.env.GATE_WALLET_CARD_SAVE = '1';
    expect(featureGates.walletCardSaveLive()).toBe(false);

    process.env.GATE_WALLET_CARD_SAVE = 'false';
    expect(featureGates.walletCardSaveLive()).toBe(false);

    process.env.GATE_WALLET_CARD_SAVE = 'true';
    expect(featureGates.walletCardSaveLive()).toBe(true);
  });

  test('billing-v2, recurring-card-on-file, appointment-card-request, and secure-card-public guard walletCardSave behind walletCardSaveLive()', () => {
    const fs = require('fs');
    const path = require('path');
    const files = [
      path.join(__dirname, '../routes/billing-v2.js'),
      path.join(__dirname, '../services/recurring-card-on-file.js'),
      path.join(__dirname, '../services/appointment-card-request.js'),
      path.join(__dirname, '../routes/secure-card-public.js'),
    ];
    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      expect(src).toContain('walletCardSaveLive');
      expect(src).toContain('walletCardSave');
    }
  });

  test.each([
    ['visit-scoped', { state: 'ready', kind: 'visit', clientSecret: 'seti_secret_v', setupIntentId: 'seti_v' }],
    ['standalone Auto Pay', { state: 'ready', kind: 'customer', clientSecret: 'seti_secret_c', setupIntentId: 'seti_c' }],
  ])('secure-card-public GET and replace-intent honor GATE_WALLET_CARD_SAVE for %s links', async (_label, pageData) => {
    await withServer(async (baseUrl) => {
      const token = 'a'.repeat(64);
      const getUrl = `${baseUrl}/api/public/secure-card/${token}?consentTextVersion=${encodeURIComponent(CONSENT_VERSION)}`;
      const replaceUrl = `${baseUrl}/api/public/secure-card/${token}/replace-intent`;
      const replaceOpts = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ setupIntentId: pageData.setupIntentId, consentTextVersion: CONSENT_VERSION }),
      };

      delete process.env.GATE_WALLET_CARD_SAVE;
      mockLoadSecureCardPageData.mockResolvedValue({ ...pageData });
      const offGet = await (await fetch(getUrl)).json();
      expect(offGet.walletCardSave).toBeUndefined();

      mockReplaceSecureCardIntent.mockResolvedValue({
        ok: true,
        retired: true,
        intent: { clientSecret: 'seti_secret_2', setupIntentId: 'seti_2', paymentMethodTypes: ['card'], capturedMethodType: null },
      });
      const offReplace = await (await fetch(replaceUrl, replaceOpts)).json();
      expect(offReplace.walletCardSave).toBeUndefined();

      process.env.GATE_WALLET_CARD_SAVE = 'true';
      mockLoadSecureCardPageData.mockResolvedValue({ ...pageData });
      const onGet = await (await fetch(getUrl)).json();
      expect(onGet.walletCardSave).toBe(true);

      const onReplace = await (await fetch(replaceUrl, replaceOpts)).json();
      expect(onReplace.walletCardSave).toBe(true);
    });
  });
});
