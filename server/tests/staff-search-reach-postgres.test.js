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
    app.use('/api/admin/careers', require('../routes/admin-careers'));
    app.use('/api/admin/schedule', require('../routes/admin-schedule'));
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
    // Found by category or tag alone: neither word is in a title or the text.
    const kb = (n, fields) => ({
      path: `${tag}/more-${n}`, slug: `${tag}-more-${n}`, title: `${tag} entry ${n}`, content: 'Synthetic', source: 'manual', category: 'general', status: 'active', ...fields,
    });
    await db('knowledge_base').insert([
      kb(1, { category: `${tag}-turfcare` }),
      kb(2, { tags: JSON.stringify([`${tag}tagword`, 'synthetic']) }),
      ...[3, 4, 5].map((n) => kb(n, { category: `${tag}-paged`, visible_to_techs: n !== 5 })),
      { ...kb(6, { category: `${tag}-paged`, visible_to_techs: true }), path: `wiki/_${tag}-summary` },
      // A written article filed under wiki/<name>: not one of the compiler's wiki/_ pages.
      { ...kb(7, { category: `${tag}-ask` }), path: `wiki/${tag}-strategy.md` },
    ]);
    await db('message_drafts').insert([
      { status: 'shadow', drafter: 'house_voice', customer_id: target, inbound_message: `${tag} gate question`, intent: 'general_question', created_at: '2020-01-01' },
      { status: 'shadow', drafter: 'house_voice', customer_id: crowd[0], inbound_message: 'newer text', intent: 'scheduling', created_at: '2090-01-01' },
    ]);
  });

  afterAll(async () => {
    if (!db) return;
    await db('job_applications').whereRaw("contact_snapshot->>'name' LIKE ?", [`%${tag}%`]).del();
    const people = [target, ...crowd];
    await db('message_drafts').whereIn('customer_id', people).del();
    await db('knowledge_base').where('slug', 'like', `${tag}-%`).del();
    await db('customer_contracts').whereIn('customer_id', people).del();
    await db('referral_promoters').whereIn('last_name', [tag, `${tag}order`]).del();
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

  test('promoters who brought in customers come first, then those who sent referrals, then A to Z, on every page', async () => {
    const promoter = (n, first_name, sent, converted) => ({
      first_name, last_name: `${tag}order`, customer_phone: `+1942${local.slice(0, 6)}${n}`, status: 'active',
      total_referrals_sent: sent, total_referrals_converted: converted,
    });
    await db('referral_promoters').insert([
      promoter(0, 'Stan', 0, 0), promoter(1, 'bill', 0, 0), promoter(2, 'Zoe', 1, 1), promoter(3, 'Adam', 0, 0),
      promoter(4, 'Yan', 2, 0), promoter(5, 'Walt', 5, 3), promoter(6, 'Carl', null, null),
    ]);
    const names = [];
    for (const page of [1, 2, 3]) {
      const { promoters } = await get(`/referrals/promoters?status=all&limit=3&page=${page}&search=${q(`${tag}order`)}`);
      names.push(...promoters.map((p) => p.first_name));
    }
    expect(names).toEqual(['Walt', 'Zoe', 'Yan', 'Adam', 'bill', 'Carl', 'Stan']);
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

  test('a knowledge base search finds an entry by its category or a tag, the words the removed Category filter offered', async () => {
    const slugs = async (words) => (await get(`/kb/search?q=${q(words)}`)).results.map((r) => r.slug);
    expect(await slugs(`${tag} turfcare`)).toEqual([`${tag}-more-1`]);
    expect(await slugs(`${tag}tagword`)).toEqual([`${tag}-more-2`]);
  });

  test('a knowledge base search pages through every match and reports the full total', async () => {
    const page = (n) => get(`/kb/search?q=${q(`${tag} paged`)}&limit=3&page=${n}`);
    const [first, second] = [await page(1), await page(2)];
    expect([first.total, first.results.length, second.total, second.results.length]).toEqual([4, 3, 4, 1]);
    expect(new Set([...first.results, ...second.results].map((r) => r.slug)).size).toBe(4);
  });

  test('the appointment list reads named visits of any day, and never another technician\'s', async () => {
    const [tech] = await db('technicians')
      .insert({ name: 'Search Reach Named', role: 'technician', employment_status: 'active', auth_token_version: 1 }).returning('*');
    const yesterday = etDateString(new Date(Date.now() - 24 * 60 * 60 * 1000));
    const [mine, other] = await db('scheduled_services').insert([tech.id, null].map((technician_id) => ({
      customer_id: target, technician_id, scheduled_date: yesterday, service_type: 'General Pest Control', status: 'completed',
    }))).returning('*');
    try {
      const path = (ids) => `/schedule/list?ids=${ids}&from=2000-01-01&status=all&limit=100`;
      const both = await get(path(`${mine.id},${other.id},not-a-visit`));
      expect(both.services.map((s) => s.id).sort()).toEqual([mine.id, other.id].sort());
      expect(both.services[0].customerName).toBe(`Quill ${tag}`);
      expect((await get(path('not-a-visit'))).services).toEqual([]);
      const techToken = jwt.sign({ technicianId: tech.id, type: 'access', tokenVersion: 1 }, process.env.JWT_SECRET);
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin${path(`${mine.id},${other.id}`)}`, {
        headers: { Authorization: `Bearer ${techToken}` },
      });
      expect((await res.json()).services.map((s) => s.id)).toEqual([mine.id]);
    } finally {
      await db('scheduled_services').whereIn('id', [mine.id, other.id]).del();
      await db('technicians').where({ id: tech.id }).del();
    }
  });

  test('a technician search page and its total count only what a technician may read', async () => {
    const [tech] = await db('technicians')
      .insert({ name: 'Search Reach Tech', role: 'technician', employment_status: 'active', auth_token_version: 1 }).returning('*');
    try {
      const techToken = jwt.sign({ technicianId: tech.id, type: 'access', tokenVersion: 1 }, process.env.JWT_SECRET);
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/kb/search?q=${q(`${tag} paged`)}&limit=3`, {
        headers: { Authorization: `Bearer ${techToken}` },
      });
      const body = await res.json();
      // Entry 5 is office-only and entry 6 is an internal wiki summary.
      expect([body.total, body.results.map((r) => r.slug).sort()]).toEqual([2, [`${tag}-more-3`, `${tag}-more-4`]]);
    } finally {
      await db('technicians').where({ id: tech.id }).del();
    }
  });

  test('Ask offers an article filed under wiki/<name> and still leaves out the wiki/_ pages', async () => {
    const WikiQA = require('../services/knowledge/wiki-qa');
    const hadKey = process.env.ANTHROPIC_API_KEY;
    // A key only so the question takes the routing path; routing itself is stubbed, nothing is sent.
    process.env.ANTHROPIC_API_KEY = hadKey || 'test-key-never-sent';
    const route = jest.spyOn(WikiQA, 'routeArticlePaths').mockResolvedValue([]);
    const quiet = ['speciesContext', 'liveOperationalContext'].map((name) => jest.spyOn(WikiQA, name).mockResolvedValue([]));
    quiet.push(jest.spyOn(WikiQA, 'logQuery').mockResolvedValue());
    try {
      await WikiQA.query(`${tag} question`, { source: 'admin_manual' });
      const offered = route.mock.calls[0][1].map((row) => row.path).filter((path) => path.includes(tag));
      expect(offered).toContain(`wiki/${tag}-strategy.md`);
      expect(offered).not.toContain(`wiki/_${tag}-summary`);
    } finally {
      [route, ...quiet].forEach((spy) => spy.mockRestore());
      if (hadKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    }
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

  test('an applicant is found by phone however it is typed, by words in any order, and the counts agree', async () => {
    const person = (name, fields) => ({ role: 'technician', status: 'new', contact_snapshot: JSON.stringify({ name, email: `${tag}@example.com`, ...fields }) });
    await db('job_applications').insert([
      person(`Quill ${tag}`, { phone: typed, city: 'Venice' }),
      person(`Other ${tag}`, { phone: '(555) 000-1111', city: 'Sarasota' }),
    ]);
    for (const words of [typed, phone, phone.slice(2), `${tag} Quill`, `Venice ${tag}`]) {
      const body = await get(`/careers?q=${q(words)}`);
      expect(body.applications.map((a) => a.contact_snapshot.name)).toEqual([`Quill ${tag}`]);
      expect(body.counts.new).toBe(1);
    }
    expect((await get(`/careers?q=${q(`Quill ${tag} Sarasota`)}`)).applications).toEqual([]);
  });

  test('a schedule search pages through every visit once, even when all share a date', async () => {
    const page = (n) => get(`/schedule/list?search=${tag}&limit=50&page=${n}&suggest=1&status=all`);
    const pages = await Promise.all([1, 2, 3, 4, 5].map(page));
    const ids = pages.flatMap((p) => p.services.map((s) => s.id));
    expect([pages[0].total, ids.length, new Set(ids).size]).toEqual([202, 202, 202]); // the crowd and the target;
  });

  test('the review request list holds every eligible customer, past the 200 it once stopped at, and a search finds one by phone or name', async () => {
    const listed = async (extra) => (await get(`/reviews/outreach-candidates${extra}`)).customers.map((c) => c.id);
    // The oldest contact date was the first one cut: 46 of 246 eligible customers were missing in production (2026-12-24).
    expect((await listed('')).filter((id) => id === target || crowd.includes(id))).toHaveLength(crowd.length + 1);
    expect(await listed(`?search=${q(typed)}`)).toEqual([target]);
    expect(await listed(`?search=${q(`Quill ${tag}`)}`)).toEqual([target]);
  });
});
