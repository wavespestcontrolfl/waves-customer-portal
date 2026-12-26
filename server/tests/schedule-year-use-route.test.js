// GET /admin/schedule/:id/year-use: who may ask, and what is passed to the limit read. Synthetic data only.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.technicianId = 'tech-1'; req.techRole = req.headers['x-test-role'] || 'admin'; return next(); },
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/product-card-facts', () => ({ yearUseForProduct: jest.fn(async () => ({ text: '1 of 2 used this year', alert: null, details: [] })) }));
jest.mock('../models/db', () => jest.fn());
const express = require('express');
const db = require('../models/db');
const { yearUseForProduct } = require('../services/product-card-facts');
const { etDateString } = require('../utils/datetime-et');
const router = require('../routes/admin-schedule');

const PRODUCT = '11111111-1111-4111-8111-111111111111';
const visits = [
  { id: 'mine', technician_id: 'tech-1', status: 'confirmed', scheduled_date: etDateString() },
  { id: 'theirs', technician_id: 'tech-2', status: 'confirmed', scheduled_date: etDateString() },
];
const column = (name) => String(name).replace(/^scheduled_services\./, '');
db.mockImplementation(() => {
  const tests = [];
  const q = {
    where: (a, op, value) => {
      if (typeof a === 'object') Object.entries(a).forEach(([key, wanted]) => tests.push((row) => row[column(key)] === wanted));
      else tests.push(op === '>=' ? (row) => String(row[column(a)]) >= value : (row) => row[column(a)] === op);
      return q;
    },
    whereNotIn: (key, values) => { tests.push((row) => !values.includes(row[column(key)])); return q; },
    modify: (change) => { change(q); return q; },
    first: async () => visits.find((row) => tests.every((passes) => passes(row))),
  };
  return q;
});

let server;
let base;
beforeAll((done) => {
  server = express().use('/schedule', router).listen(0, () => { base = `http://127.0.0.1:${server.address().port}/schedule`; done(); });
});
afterAll((done) => { server.close(done); });
beforeEach(() => yearUseForProduct.mockClear());
const ask = (id, query, role = 'technician') => fetch(`${base}/${id}/year-use?${new URLSearchParams(query)}`, { headers: { 'x-test-role': role } });

test('a technician gets the words for their own visit, at the rate picked', async () => {
  const res = await ask('mine', { productId: PRODUCT, rate: '0.2938', unit: 'oz' });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ yearUse: { text: '1 of 2 used this year', alert: null, details: [] } });
  expect(yearUseForProduct).toHaveBeenCalledWith(db, expect.objectContaining({ id: 'mine' }), PRODUCT, { ratePer1000: 0.2938, unit: 'oz' });
});

test('no rate, or one that is not a number, is asked without one', async () => {
  await ask('mine', { productId: PRODUCT });
  await ask('mine', { productId: PRODUCT, rate: 'x', unit: 'oz' });
  expect(yearUseForProduct.mock.calls.map((call) => call[3])).toEqual([null, null]);
});

test("another technician's visit is not found, and a product id is needed", async () => {
  expect((await ask('theirs', { productId: PRODUCT })).status).toBe(404);
  expect((await ask('theirs', { productId: PRODUCT }, 'admin')).status).toBe(200);
  expect((await ask('mine', { productId: 'nope' })).status).toBe(400);
  expect(yearUseForProduct).toHaveBeenCalledTimes(1);
});
