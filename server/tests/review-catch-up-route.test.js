// The catch-up list answers the owner's login only; every other office login is refused and nothing is read.
jest.mock('../models/db', () => jest.fn());
for (const path of ['google-business', 'review-incentives', 'review-reply/publisher', 'review-reply/drafter', 'review-reply/grounding', 'review-reply/runner']) {
  jest.doMock(`../services/${path}`, () => ({}));
}
jest.mock('../services/review-request', () => ({ firstAskLockVisit: jest.fn(async () => null), sendGatedAsk: jest.fn() }));
jest.mock('../services/review-catch-up', () => ({ reviewCatchUpList: jest.fn(async () => ({ days: 180, more: false, customers: [] })) }));
const mockStaff = {};
jest.mock('../middleware/admin-auth', () => {
  const adminAuthenticate = (req, _res, next) => { Object.assign(req, mockStaff); next(); };
  const requireAdmin = (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' }));
  return { ...jest.requireActual('../middleware/admin-auth'), adminAuthenticate, requireAdmin, requireTechOrAdmin: (_req, _res, next) => next() };
});

const express = require('express');
const { reviewCatchUpList } = require('../services/review-catch-up');

describe('GET /api/admin/reviews/catch-up', () => {
  let server; let url;
  beforeAll((done) => {
    const app = express();
    app.use('/api/admin/reviews', require('../routes/admin-reviews'));
    server = app.listen(0, '127.0.0.1', () => { url = `http://127.0.0.1:${server.address().port}/api/admin/reviews/catch-up`; done(); });
  });
  afterAll((done) => { server.close(() => done()); });
  beforeEach(() => reviewCatchUpList.mockClear());

  it.each([
    ['the owner', 'admin', 'contact@wavespestcontrol.com', 200],
    ['another office login', 'admin', 'office@example.test', 403],
    ['a technician', 'technician', 'tech@example.test', 403],
  ])('%s', async (_label, techRole, email, status) => {
    Object.assign(mockStaff, { techRole, technicianId: 'x', technician: { id: 'x', email, role: techRole } });
    expect((await fetch(url)).status).toBe(status);
    expect(reviewCatchUpList).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  });
});
