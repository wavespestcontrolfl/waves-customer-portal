/**
 * Staff searches reach every record and accept a phone number the way people type it:
 * referral promoters, document requests, the knowledge base, shadow drafts and review requests.
 *
 * Real migrated PostgreSQL, real routers, real adminAuthenticate with a signed staff token. Synthetic records only;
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
const { etDateString } = require('../utils/datetime-et');

describeOrSkip('Staff search reach', () => {
  let db; let server; let admin; let token;
  const tag = `zq${randomUUID().slice(0, 6)}`;
  // Seven digits no other fixture shares, stored as +1941xxxxxxx.
  const local = String(2000000 + Math.floor(Math.random() * 7999999));
  const phone = `+1941${local}`;
  const typed = `(941) ${local.slice(0, 3)}-${local.slice(3)}`;
  const target = randomUUID();
  const crowd = Array.from({ length: 201 }, () => randomUUID());

  const get = async (path) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    return res.json();
  };
  const q = encodeURIComponent;

  beforeAll(async () => {
    db = require('../models/db');
    const app = express();
    app.use('/api/admin/referrals', require('../routes/admin-referrals-v2'));
    app.use('/api/admin/kb', require('../routes/admin-kb'));
    app.use('/api/admin/agents', require('../routes/admin-agents'));
    app.use('/api/admin/reviews', require('../routes/admin-reviews'));
    app.use((err, _req, res, _next) => res.status(500).json({ error: String(err && err.message) }));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    [admin] = await db('technicians')
      .insert({ name: 'Search Reach Admin', role: 'admin', employment_status: 'active', auth_token_version: 1 }).returning('*');
    token = jwt.sign({ technicianId: admin.id, type: 'access', tokenVersion: 1 }, process.env.JWT_SECRET);

    const person = (id, fields) => ({ id, first_name: 'Crowd', last_name: tag, phone: `+1555${id.slice(0, 7)}`, active: true, ...fields });
    await db('customers').insert([
      person(target, { first_name: 'Quill', phone, last_contact_date: '2020-01-01' }),
      ...crowd.map((id) => person(id, { last_contact_date: '2090-01-01' })),
    ]);
    await db('scheduled_services').insert([target, ...crowd].map((id) => ({
      customer_id: id, scheduled_date: etDateString(new Date()), service_type: 'General Pest Control', status: 'completed',
    })));
    await db('referral_promoters').insert({ customer_phone: phone, first_name: 'Quill', last_name: tag, status: 'active' });
    await db('customer_contracts').insert({ customer_id: target, contract_type: 'document_template', title: `${tag} agreement`, status: 'sent' });
    await db('knowledge_base').insert(['active', 'flagged', 'archived'].map((status) => ({
      path: `${tag}/${status}`, slug: `${tag}-${status}`, title: `${tag} rodenticide ${status}`, content: 'Synthetic', source: 'manual', category: 'general', status,
    })));
    await db('message_drafts').insert([
      { status: 'shadow', drafter: 'house_voice', customer_id: target, inbound_message: `${tag} gate question`, intent: 'general_question', created_at: '2020-01-01' },
      { status: 'shadow', drafter: 'house_voice', customer_id: crowd[0], inbound_message: 'newer text', intent: 'scheduling', created_at: '2090-01-01' },
    ]);
  });

  afterAll(async () => {
    if (!db) return;
    const people = [target, ...crowd];
    await db('message_drafts').whereIn('customer_id', people).del();
    await db('knowledge_base').where('path', 'like', `${tag}/%`).del();
    await db('customer_contracts').whereIn('customer_id', people).del();
    await db('referral_promoters').where({ last_name: tag }).del();
    await db('scheduled_services').whereIn('customer_id', people).del();
    await db('customers').whereIn('id', people).del();
    if (admin) await db('technicians').where({ id: admin.id }).del();
    await new Promise((r) => server.close(r));
    await db.destroy();
  });

  test('a formatted phone number finds the referral promoter, as does the full name in either order', async () => {
    for (const words of [typed, `Quill ${tag}`, `${tag} Quill`]) {
      const { promoters } = await get(`/referrals/promoters?search=${q(words)}`);
      expect(promoters.map((p) => p.last_name)).toEqual([tag]);
    }
  });

  test('a formatted phone number finds the document request, with the same total', async () => {
    const { listDocumentRequests } = require('../services/document-contract-delivery');
    const found = await listDocumentRequests({ status: 'all', search: typed });
    expect([found.total, found.requests.map((r) => r.title)]).toEqual([1, [`${tag} agreement`]]);
  });

  test('a knowledge base search follows the status filter and finds part of a word', async () => {
    const titles = async (extra = '') => (await get(`/kb/search?q=${q(`${tag} rodentic`)}${extra}`)).results.map((r) => r.status).sort();
    expect(await titles()).toEqual(['active', 'archived', 'flagged']);
    expect(await titles('&status=flagged')).toEqual(['flagged']);
  });

  test('other knowledge base readers still get active entries only', async () => {
    const rows = await require('../services/knowledge-base').search(`${tag} rodenticide`);
    expect(rows.map((r) => r.status)).toEqual(['active']);
  });

  test('a shadow draft search reaches past the newest rows', async () => {
    const inbound = async (extra) => (await get(`/agents/shadow-drafts?limit=1${extra}`)).drafts.map((d) => d.inboundMessage);
    expect(await inbound('')).toEqual(['newer text']);
    expect(await inbound(`&search=${tag}%20gate`)).toEqual([`${tag} gate question`]);
  });

  test('a review request search reaches a customer outside the 200 listed, by phone or name', async () => {
    const listed = async (extra) => (await get(`/reviews/outreach-candidates${extra}`)).customers.map((c) => c.id);
    expect(await listed('')).not.toContain(target);
    expect(await listed(`?search=${q(typed)}`)).toEqual([target]);
    expect(await listed(`?search=${q(`Quill ${tag}`)}`)).toEqual([target]);
  });
});
