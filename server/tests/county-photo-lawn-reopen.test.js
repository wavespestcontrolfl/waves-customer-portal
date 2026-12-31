// A quote saved while GATE_COUNTY_PHOTO_LAWN was on, reopened through the real route.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.techRole = 'admin'; next(); },
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../models/db', () => jest.fn(() => ({ where: () => ({ first: async () => mockEstimate }) })));

const express = require('express');

const profile = { lotSqFt: 6275, turfObservation: 'unobservable', countyPhotoLawn: { turfSf: 3200 } };
const mockEstimate = { id: 'estimate-1', status: 'draft', estimate_data: { inputs: { svcLawn: true }, engineRequest: { profile, selectedServices: ['LAWN'] } } };
const saved = process.env.GATE_COUNTY_PHOTO_LAWN;
let server;

beforeAll((done) => {
  const app = express();
  app.use(require('../routes/admin-estimates'));
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  server = app.listen(0, done);
});
afterAll((done) => {
  if (saved === undefined) delete process.env.GATE_COUNTY_PHOTO_LAWN; else process.env.GATE_COUNTY_PHOTO_LAWN = saved;
  server.close(done);
});

test.each([['on', 'true', { turfSf: 3200 }], ['off', '', undefined]])('with the switch %s', async (_state, value, reading) => {
  process.env.GATE_COUNTY_PHOTO_LAWN = value;
  const response = await fetch(`http://127.0.0.1:${server.address().port}/estimate-1/edit-source`);
  const body = await response.json();
  expect(body.engineProfile).toMatchObject({ lotSqFt: 6275, turfObservation: 'unobservable' });
  expect(body.engineProfile.countyPhotoLawn).toEqual(reading);
  expect(body.engineRequest.profile.countyPhotoLawn).toEqual(reading);
  expect(body.engineRequest.selectedServices).toEqual(['LAWN']);
});
