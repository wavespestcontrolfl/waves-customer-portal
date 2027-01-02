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
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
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

  const read = async (path) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/leads${path}`, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    return res.json();
  };
  const SCREENS = '../../client/src';
  const screen = (file) => readFileSync(join(__dirname, SCREENS, file), 'utf8');

  test('a listed lead leaves out only what no lead screen reads; the open lead still has it all', async () => {
    const extracted_data = { enriched: { text: 'property look-up' }, landing_url: 'https://example.com', pain_points: 'ants', quote_requested: true, quote_promised: true, quiz: { kind: 'pest' }, timeline: 'now', preferred_date_time: '2027-02-10T09:00', additional_properties: ['2 Oak'], address_unverified: { reason: 'no such number' } };
    await db('leads').where({ id: ids.town }).update({ extracted_data, lead_synopsis: 'long words', gclid: 'click' });
    const [listed] = (await read(`?id=${ids.town}`)).leads;
    const { lead: opened } = await read(`/${ids.town}`);
    const { enriched: _enriched, landing_url: _landing, ...shown } = extracted_data;
    expect(listed.extracted_data).toEqual(shown);
    expect(opened.extracted_data).toEqual(extracted_data);
    const gone = Object.keys(opened).filter((key) => !(key in listed));
    expect(gone).toEqual(expect.arrayContaining(['lead_synopsis', 'gclid']));
    const files = ['pages/admin/LeadsTabs.jsx', 'pages/admin/EstimatesPageV2.jsx', 'pages/admin/AgentEstimatePage.jsx', 'pages/admin/PhotoAssessmentDetailSheet.jsx', 'hooks/useQuotePeople.js',
      'components/admin/LeadDetails.jsx', 'components/admin/LeadHeardAbout.jsx', 'components/admin/LeadSourceCell.jsx',
      ...['pages/admin/quotes', 'lib'].flatMap((dir) => readdirSync(join(__dirname, SCREENS, dir)).filter((name) => /\.jsx?$/.test(name) && !/\.test\./.test(name) && (dir !== 'lib' || name.startsWith('lead'))).map((name) => `${dir}/${name}`))];
    const words = new Set(files.flatMap((file) => screen(file).match(/\w+/g)));
    expect(gone.filter((key) => words.has(key))).toEqual([]);
    // Every saved answer a lead screen reads is one the list sends.
    const answers = ['components/admin/LeadDetails.jsx', 'lib/leadAppointmentDraft.js'].flatMap((file) => [...screen(file).matchAll(/\bextracted\.(\w+)/g)].map(([, key]) => key));
    expect(answers.length).toBeGreaterThan(5);
    expect(answers.filter((key) => !(key in listed.extracted_data))).toEqual([]);
  });

  test('the draft preview of a listed lead is the one its whole saved estimate gives', async () => {
    const automation = {
      leadEstimateAutomation: { review: ['check the roof'], text: 'unread' },
      draftEstimateAutomation: { provisionalTotals: { monthly: 41, annual: 492, oneTimeTotal: 99 }, review: ['check the lawn'], sizeSource: 'lookup', measurements: { homeSqFt: 2000 }, quoteRequiredReason: 'roof' },
    };
    const priced = { automation, quoteRequiredReason: 'size', result: { recurring: { services: [{ name: 'Pest Control', mo: 40 }] } }, sendSnapshot: { text: 'frozen copy' } };
    const saved = [
      { status: 'draft' }, { status: 'draft', token: null }, { status: 'draft', source: 'quote_wizard' }, { status: 'sent' }, { status: 'accepted', archived_at: new Date() },
      { status: 'draft', estimate_data: { ...priced, addressUnverified: true } }, { status: 'sent', estimate_data: { quoteRequiredReason: 'size' } },
      { status: 'sent', estimate_data: null }, { status: 'sent', estimate_data: JSON.stringify('words') }, { status: 'draft', estimate_data: JSON.stringify([]) },
    ];
    const reads = [];
    const onRead = (rows, { sql }) => { if (sql.includes('_est_data')) reads.push(JSON.stringify(rows.rows || rows)); };
    db.client.on('query-response', onRead);
    const previews = [];
    const { withEstimatePreview } = require('../routes/admin-leads')._estimatePreview;
    try {
      for (const fields of saved) {
        const row = { id: randomUUID(), token: randomUUID(), source: 'lead_webhook', monthly_total: 40, pricing_authority: 'SERVER', estimate_data: priced, ...fields };
        await db('estimates').insert(row);
        await db('leads').where({ id: ids.stage }).update({ estimate_id: row.id });
        const stored = await db('estimates').where({ id: row.id }).first();
        const [{ estimate_preview }] = (await read(`?id=${ids.stage}`)).leads;
        const [whole] = withEstimatePreview([{
          estimate_id: row.id, estimate_status: stored.status, _est_source: stored.source, _est_monthly: stored.monthly_total, _est_annual: stored.annual_total, _est_onetime: stored.onetime_total, _est_authority: stored.pricing_authority,
          _est_has_link: Boolean(stored.token), _est_archived_at: stored.archived_at, _est_sent_at: stored.sent_at, _est_scheduled_at: stored.scheduled_at, _est_created_at: stored.created_at, _est_data: stored.estimate_data,
        }]);
        expect({ fields, estimate_preview }).toEqual({ fields, estimate_preview: whole.estimate_preview });
        previews.push(estimate_preview?.sendReady);
        await db('leads').where({ id: ids.stage }).update({ estimate_id: null });
        await db('estimates').where({ id: row.id }).del();
      }
    } finally { db.client.off('query-response', onRead); }
    expect(previews.slice(0, 4)).toEqual([true, false, false, false]);
    // Only a draft that could be sent comes whole.
    expect(reads.map((text) => text.includes('frozen copy'))).toEqual([true, false, false, false, false, true, false, false, false, false]);
  });

  test('the estimate builder lookup still matches names and contact details only', async () => {
    expect((await search('olive', '&estimate_attachable=1')).ids).toEqual([ids.town]);
    expect(await search('contacted', '&estimate_attachable=1')).toEqual({ ids: [], total: 0 });
  });
});
