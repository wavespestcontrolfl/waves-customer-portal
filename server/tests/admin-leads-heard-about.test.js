// The "How did you find us?" box: a manual lead and a lead's record save the
// answer, staff can change or clear it, and lead history says who did.
jest.mock('../models/db', () => jest.fn());
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.technician = { name: 'Ava Admin' }; next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const express = require('express');
const db = require('../models/db');
const { errorHandler } = require('../middleware/errors');
const leadsRouter = require('../routes/admin-leads');

let saved;
function prime(existing) {
  saved = { activities: [] };
  db.mockImplementation((table) => {
    if (table === 'lead_activities') return { insert: jest.fn(async (row) => { saved.activities.push(row); }) };
    const q = {
      first: jest.fn(async () => existing),
      insert: jest.fn((row) => { saved.insert = row; return { returning: async () => [{ id: 'lead-1', ...row }] }; }),
      update: jest.fn((patch) => { saved.update = patch; return { returning: async () => [{ ...existing, ...patch }] }; }),
    };
    for (const m of ['where', 'whereNull', 'forUpdate']) q[m] = jest.fn(() => q);
    return q;
  });
  db.transaction = jest.fn(async (work) => work(db));
}
async function send(method, path, body) {
  const app = express();
  app.use(express.json());
  app.use('/admin/leads', leadsRouter);
  app.use(errorHandler);
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/admin/leads${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}
const lead = (extra = {}) => ({ id: 'lead-1', status: 'new', heard_about: null, ...extra });

test('a manual lead saves a listed answer, an empty one as NULL, and refuses anything else', async () => {
  prime();
  expect((await send('POST', '', { first_name: 'Test', heard_about: 'yelp' })).status).toBe(200);
  expect(saved.insert.heard_about).toBe('yelp');
  expect((await send('POST', '', { first_name: 'Test', heard_about: '' })).status).toBe(200);
  expect(saved.insert.heard_about).toBeNull();
  prime();
  expect((await send('POST', '', { first_name: 'Test', heard_about: 'radio' })).status).toBe(400);
  expect(saved.insert).toBeUndefined();
});

test('a changed answer drops the old follow-up and history names both answers and the person', async () => {
  prime(lead({ heard_about: 'chatgpt', heard_about_prompt: 'who does ants near me' }));
  expect((await send('PUT', '/lead-1', { heard_about: 'yelp' })).status).toBe(200);
  expect(saved.update).toMatchObject({ heard_about: 'yelp', heard_about_prompt: null });
  expect(saved.activities[0]).toMatchObject({
    description: 'How they found us: ChatGPT → Yelp', performed_by: 'Ava Admin', activity_type: 'updated',
  });
});

test('a cleared answer is saved as empty, not NULL, and stays on record as a staff edit', async () => {
  prime(lead({ heard_about: 'yelp' }));
  expect((await send('PUT', '/lead-1', { heard_about: '' })).status).toBe(200);
  expect(saved.update.heard_about).toBe('');
  expect(saved.activities[0].description).toBe('How they found us: Yelp → blank');
  expect(JSON.parse(saved.activities[0].metadata)).toHaveProperty('heard_about', '');
  prime(lead());
  expect((await send('PUT', '/lead-1', { heard_about: '' })).status).toBe(200);
  expect(saved.update).not.toHaveProperty('heard_about');
});

test('the same answer picked again is recorded as staff\'s own and keeps the follow-up', async () => {
  prime(lead({ heard_about: 'chatgpt', heard_about_prompt: 'ants' }));
  expect((await send('PUT', '/lead-1', { heard_about: 'chatgpt' })).status).toBe(200);
  expect(saved.update).not.toHaveProperty('heard_about_prompt');
  expect(saved.activities[0].description).toBe('How they found us: ChatGPT, confirmed');
  expect(JSON.parse(saved.activities[0].metadata)).toHaveProperty('heard_about', 'chatgpt');
});

test('an unlisted answer is refused, and other edits leave the answer alone', async () => {
  prime(lead({ heard_about: 'yelp' }));
  for (const bad of ['radio', false, 0, ['chatgpt'], {}]) {
    const res = await send('PUT', '/lead-1', { heard_about: bad });
    expect([res.status, res.body.error]).toEqual([400, 'Choose an answer from the list']);
  }
  expect(saved.update).toBeUndefined();
  expect((await send('PUT', '/lead-1', { city: 'Example City' })).status).toBe(200);
  expect(saved.update).not.toHaveProperty('heard_about');
  expect(saved.activities[0].description).toBe('Lead updated: city');
  expect((await send('PUT', '/lead-1', { status: 'contacted', heard_about: 'google_maps' })).status).toBe(200);
  expect(saved.activities[1].description).toBe('Status: new → contacted');
  expect(saved.update.heard_about).toBe('google_maps');
});
