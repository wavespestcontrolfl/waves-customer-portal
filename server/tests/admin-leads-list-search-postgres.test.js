/**
 * GET /api/admin/leads?search= on the Leads page finds a lead by town, ZIP, recorded source and stage words, in the rows
 * and in the total. The estimate builder's short lookup (estimate_attachable=1) does not: there a word like "new" would
 * push out the lead being looked for.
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

describeOrSkip('Leads page search', () => {
  let db; let server; let admin; let token;
  const source = randomUUID();
  const tag = `zq${randomUUID().slice(0, 8)}`;
  const ids = { town: randomUUID(), stage: randomUUID(), source: randomUUID() };

  beforeAll(async () => {
    db = require('../models/db');
    const app = express();
    app.use('/api/admin/leads', require('../routes/admin-leads'));
    app.use((err, _req, res, _next) => res.status(500).json({ error: String(err && err.message) }));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    [admin] = await db('technicians')
      .insert({ name: 'Lead Search Admin', role: 'admin', employment_status: 'active', auth_token_version: 1 }).returning('*');
    token = jwt.sign({ technicianId: admin.id, type: 'access', tokenVersion: 1 }, process.env.JWT_SECRET);
    await db('lead_sources').insert({ id: source, name: 'Synthetic Billboard', source_type: 'website_organic' });
    // Every lead carries the tag as its last name, so each search below can be held to these three. The tag and the
    // phones hold random hex, so a searched name needs a letter past f: "ada" once matched the tag, and all three.
    const lead = (id, fields) => ({ id, last_name: tag, phone: `+1555${id.slice(0, 7)}`, status: 'new', ...fields });
    await db('leads').insert([
      lead(ids.town, { first_name: 'Olive', city: 'Synthville', zip: '00951' }),
      lead(ids.stage, { first_name: 'Ben', status: 'estimate_sent' }),
      lead(ids.source, { first_name: 'Cy', status: 'contacted', lead_source_id: source }),
    ]);
  });

  afterAll(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (db) {
      await db('leads').whereIn('id', Object.values(ids)).del();
      await db('lead_sources').where({ id: source }).del();
      if (admin) await db('technicians').where({ id: admin.id }).del();
      await db.destroy();
    }
  });

  async function search(words, extra = '') {
    const res = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/leads?search=${encodeURIComponent(`${tag} ${words}`)}${extra}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    return { ids: body.leads.map((row) => row.id), total: Number(body.total) };
  }

  test.each([
    ['synthville', 'town'],
    ['00951', 'town'],
    ['estimate sent', 'stage'],
    ['billboard', 'source'],
  ])('"%s" finds the lead by its %s', async (words, found) => {
    expect(await search(words)).toEqual({ ids: [ids[found]], total: 1 });
  });

  test('the estimate builder lookup still matches names and contact details only', async () => {
    expect((await search('olive', '&estimate_attachable=1')).ids).toEqual([ids.town]);
    expect(await search('contacted', '&estimate_attachable=1')).toEqual({ ids: [], total: 0 });
  });
});
