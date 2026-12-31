// The price-match draft list as the route answers it: the waiting drafts by default, the earlier ones a page at a time.
jest.mock('../models/db', () => jest.fn());
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.technician = { name: 'Owner' }; req.technicianId = 'owner'; next(); },
  requireAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/price-scan/price-match-draft', () => ({
  listDrafts: jest.fn(), getDraft: jest.fn(), sendDraft: jest.fn(), dismissDraft: jest.fn(), resetStuckDraft: jest.fn(),
}));
jest.mock('../services/price-scan/weekly-scan', () => ({ runWeeklyScan: jest.fn(), throwIfScanFailed: jest.fn() }));
jest.mock('../services/price-scan/my-list', () => ({ loadWeek: jest.fn(), decide: jest.fn() }));
jest.mock('../services/price-scan/find-prices', () => ({ findPrices: jest.fn() }));
jest.mock('../utils/cron-lock', () => ({ runExclusive: jest.fn() }));

const express = require('express');
const db = require('../models/db');
const draftSvc = require('../services/price-scan/price-match-draft');
const router = require('../routes/admin-price-match');

let server;
let base;
beforeAll(() => {
  const app = express();
  app.use(express.json());
  app.use('/price-match', router);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/price-match`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => jest.clearAllMocks());

const read = async (path, init) => {
  const res = await fetch(`${base}${path}`, init);
  return { status: res.status, body: await res.json() };
};
const lines = (count) => Array.from({ length: count }, (_, i) => ({ id: 100 - i }));
const WAITING = { status: ['pending', 'sending'] };
const OVER = ['sent', 'dismissed', 'superseded'];

describe('GET /drafts', () => {
  test('the waiting drafts by default', async () => {
    draftSvc.listDrafts.mockResolvedValue(lines(2));
    for (const query of ['', '?status=active']) {
      expect(await read(`/drafts${query}`)).toEqual({ status: 200, body: { drafts: lines(2) } });
      expect(draftSvc.listDrafts).toHaveBeenLastCalledWith(db, WAITING);
    }
  });

  test('a list that is gone is refused in words for the tab that asked, never answered with the waiting drafts', async () => {
    draftSvc.listDrafts.mockResolvedValue(lines(2));
    for (const gone of ['sent', 'dismissed', 'all', 'pending']) {
      expect(await read(`/drafts?status=${gone}`)).toEqual({ status: 400, body: { code: 'unknown_status', error: 'This list moved. Reload the page.' } });
    }
    expect(draftSvc.listDrafts).not.toHaveBeenCalled();
  });

  test('the earlier ones five at a time, and whether more follow', async () => {
    draftSvc.listDrafts.mockResolvedValue(lines(6)); // one more than asked for: there is a next page
    expect(await read('/drafts?status=history')).toEqual({ status: 200, body: { drafts: lines(5), more: true } });
    expect(draftSvc.listDrafts).toHaveBeenLastCalledWith(db, { status: OVER, limit: 6, before: null });

    draftSvc.listDrafts.mockResolvedValue(lines(5));
    expect((await read('/drafts?status=history')).body).toEqual({ drafts: lines(5), more: false });
  });

  test('the next page starts after the last line read, as long as the caller asks', async () => {
    draftSvc.listDrafts.mockResolvedValue(lines(2));
    expect((await read('/drafts?status=history&limit=2&before=17')).body).toEqual({ drafts: lines(2), more: false });
    expect(draftSvc.listDrafts).toHaveBeenLastCalledWith(db, { status: OVER, limit: 3, before: 17 });
  });

  test.each([
    ['limit=0', { limit: 6, before: null }],
    ['limit=many', { limit: 6, before: null }],
    ['limit=999', { limit: 51, before: null }], // never more than fifty lines
    ['before=-3', { limit: 6, before: null }],
    ['before=last', { limit: 6, before: null }],
    ['before=99999999999', { limit: 6, before: null }], // past what the id column holds: the first page, not a failed read
    ['limit=7.9&before=12.5', { limit: 8, before: 12 }],
  ])('a size or a place it cannot use (%s) reads the first page of five', async (query, asked) => {
    draftSvc.listDrafts.mockResolvedValue([]);
    expect((await read(`/drafts?status=history&${query}`)).status).toBe(200);
    expect(draftSvc.listDrafts).toHaveBeenLastCalledWith(db, { status: OVER, ...asked });
  });
});

describe('POST /drafts/:id/send, when the email did not go out', () => {
  // The screen shows these three to staff as they stand.
  test.each([
    [{ reason: 'not_configured' }, 'Email sending is not set up on the server, so the email was not sent.'],
    [{ reason: 'rejected', status: 400 }, 'The email was refused (code 400), so it was not sent. Check the address it goes to, then try again.'],
    [{ reason: 'rejected' }, 'The email was refused, so it was not sent. Check the address it goes to, then try again.'],
    [{ reason: 'send_attempt_unrecorded' }, 'Nothing was sent: the send could not be saved first. Try again.'],
  ])('%o says so in staff words', async (refusal, words) => {
    draftSvc.sendDraft.mockResolvedValue({ ok: false, ...refusal });
    const { status, body } = await read('/drafts/7/send', { method: 'POST' });
    expect(status).toBe(409);
    expect(body).toMatchObject({ ok: false, code: refusal.reason, error: words });
    expect(body.error).not.toMatch(/—|SendGrid|HTTP|API|SENDGRID/);
    expect(draftSvc.sendDraft).toHaveBeenCalledWith(db, 7, { actor: 'Owner' });
  });
});
