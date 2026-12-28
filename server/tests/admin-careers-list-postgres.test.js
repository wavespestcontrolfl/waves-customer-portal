/**
 * GET /api/admin/careers on Staff > Recruiting: a typed role finds its applicants (the list has no role filter), and
 * two applicants with one score and one applied time keep their order from page to page.
 *
 * Real migrated PostgreSQL, real router, real adminAuthenticate with a signed staff token. Synthetic records only;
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

describeOrSkip('Recruiting list search and order', () => {
  let db; let server; let admin; let token;
  // Every applicant carries the tag in its name, so each search below is held to these four. The tag holds random
  // hex, so the searched words need a letter past f.
  const tag = `zq${randomUUID().slice(0, 8)}`;
  const ids = { sales: randomUUID(), other: randomUUID(), tieA: randomUUID(), tieB: randomUUID() };
  const applied = new Date('2026-12-01T15:00:00Z');

  beforeAll(async () => {
    db = require('../models/db');
    const app = express();
    app.use('/api/admin/careers', require('../routes/admin-careers'));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    [admin] = await db('technicians')
      .insert({ name: 'Recruiting List Admin', role: 'admin', employment_status: 'active', auth_token_version: 1 }).returning('*');
    token = jwt.sign({ technicianId: admin.id, type: 'access', tokenVersion: 1 }, process.env.JWT_SECRET);
    const row = (id, first, fields) => ({
      id, status: 'new', role: 'technician', ai_score: 70, created_at: applied, updated_at: applied,
      contact_snapshot: JSON.stringify({ name: `${first} ${tag}` }), ...fields,
    });
    await db('job_applications').insert([
      row(ids.sales, 'Imogen', { role: 'sales', ai_score: 90 }),
      row(ids.other, 'Jonty', { role: 'other', ai_score: 80 }),
      row(ids.tieA, 'Kip'),
      row(ids.tieB, 'Lux'),
    ]);
  });

  afterAll(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (db) {
      await db('job_applications').whereIn('id', Object.values(ids)).del();
      if (admin) await db('technicians').where({ id: admin.id }).del();
      await db.destroy();
    }
  });

  async function list(words, extra = '') {
    const res = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/careers?status=new&q=${encodeURIComponent(`${tag} ${words}`.trim())}${extra}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    return { ids: body.applications.map((row) => row.id), total: body.counts.new || 0 };
  }

  test('a typed role finds its applicants, in the rows and in the stage count', async () => {
    expect(await list('sales')).toEqual({ ids: [ids.sales], total: 1 });
    expect(await list('technician')).toEqual({ ids: [ids.tieA, ids.tieB].sort(), total: 2 });
  });

  test('a role is matched as a whole word: a name that is part of "technician" does not find every technician', async () => {
    expect(await list('ian')).toEqual({ ids: [], total: 0 });
    expect(await list('nic')).toEqual({ ids: [], total: 0 });
    expect(await list('kip')).toEqual({ ids: [ids.tieA], total: 1 });
  });

  test('the old role filter is gone: role= no longer narrows the list', async () => {
    expect((await list('', '&role=sales')).total).toBe(4);
  });

  test('applicants with one score and one applied time come back in one order, page after page', async () => {
    const tied = [ids.tieA, ids.tieB].sort();
    expect((await list('')).ids).toEqual([ids.sales, ids.other, ...tied]);
    expect((await list('', '&limit=1&offset=2')).ids).toEqual([tied[0]]);
    expect((await list('', '&limit=1&offset=3')).ids).toEqual([tied[1]]);
  });
});
