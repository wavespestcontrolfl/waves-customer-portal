/**
 * The Reviews list by view: Open holds the reviews that can still be answered, Removed holds the ones Google
 * took down, and All holds both.
 *
 * Real migrated PostgreSQL, the real router, real adminAuthenticate with a signed staff token. Synthetic rows only;
 * deleted in afterAll.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.setTimeout(60000);

const SKIP = !process.env.DATABASE_URL;
const describeOrSkip = SKIP ? describe.skip : describe;
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const { randomUUID } = require('node:crypto');

describeOrSkip('Reviews list views', () => {
  let db; let server; let admin; let token;
  const tag = `zq${randomUUID().slice(0, 8)}`;
  const removedOn = '2026-08-08T12:00:00.000Z';
  const reviews = {
    waiting: { review_reply: null, missing_since: null },
    answered: { review_reply: 'Thank you.', missing_since: null },
    removedUnanswered: { review_reply: null, missing_since: removedOn },
    removedAnswered: { review_reply: 'Thank you.', missing_since: removedOn },
  };
  const listed = async (query) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/reviews?search=${tag}${query}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    return (await res.json()).reviews.map((r) => r.reviewerName.replace(` ${tag}`, '')).sort();
  };

  beforeAll(async () => {
    db = require('../models/db');
    const app = express();
    app.use('/api/admin/reviews', require('../routes/admin-reviews'));
    app.use((err, _req, res, _next) => res.status(500).json({ error: String(err && err.message) }));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    [admin] = await db('technicians')
      .insert({ name: 'Reviews List Admin', role: 'admin', employment_status: 'active', auth_token_version: 1 }).returning('*');
    token = jwt.sign({ technicianId: admin.id, type: 'access', tokenVersion: 1 }, process.env.JWT_SECRET);
    await db('google_reviews').insert(Object.entries(reviews).map(([name, fields]) => ({
      google_review_id: `${tag}-${name}`, location_id: 'sarasota', reviewer_name: `${name} ${tag}`, star_rating: 5,
      review_text: 'Synthetic', review_created_at: '2026-08-01T12:00:00.000Z', ...fields,
    })));
  });

  afterAll(async () => {
    if (!db) return;
    await db('google_reviews').where('google_review_id', 'like', `${tag}-%`).del();
    if (admin) await db('technicians').where({ id: admin.id }).del();
    await new Promise((r) => server.close(r));
    await db.destroy();
  });

  test('Open leaves out a review Google removed, answered or not', async () => {
    expect(await listed('&responded=false')).toEqual(['waiting']);
  });

  test('Removed holds every removed review, and All holds all four', async () => {
    expect(await listed('&missing=true')).toEqual(['removedAnswered', 'removedUnanswered']);
    expect(await listed('')).toEqual(['answered', 'removedAnswered', 'removedUnanswered', 'waiting']);
  });

  test('the search understands stars, answered or not, the location and the day', async () => {
    const typed = (words) => listed(encodeURIComponent(` ${words}`));
    await db('google_reviews').where('google_review_id', `${tag}-answered`)
      .update({ star_rating: 1, location_id: 'bradenton', review_created_at: '2026-07-01T03:59:30.000Z' });
    expect(await typed('5 star')).toEqual(['removedAnswered', 'removedUnanswered', 'waiting']);
    expect(await typed('one-star reviews')).toEqual(['answered']);
    expect(await typed('unanswered')).toEqual(['waiting']);
    expect(await typed('answered')).toEqual(['answered', 'removedAnswered']);
    expect(await typed('lakewood ranch')).toEqual(['answered']);
    expect(await typed('june 2026')).toEqual(['answered']);
    expect(await typed('5 star august 2026 sarasota')).toEqual(['removedAnswered', 'removedUnanswered', 'waiting']);
    expect(await typed('2 star')).toEqual([]);
  });
});
