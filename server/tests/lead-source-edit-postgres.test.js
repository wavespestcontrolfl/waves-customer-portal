/**
 * Edit and delete for lead sources and their logged costs, over the real router on migrated PostgreSQL.
 * Synthetic rows only; removed in afterEach.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.setTimeout(60000);

const describeOrSkip = process.env.DATABASE_URL ? describe : describe.skip;
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const { randomUUID } = require('node:crypto');

describeOrSkip('lead source edit and delete', () => {
  let db; let server; let baseUrl; let staff; let source;

  beforeAll(async () => {
    db = require('../models/db');
    const app = express();
    app.use(express.json());
    app.use('/api/admin/leads', require('../routes/admin-leads'));
    app.use(require('../middleware/errors').errorHandler);
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${server.address().port}/api/admin/leads/sources`;
    staff = await db('technicians').insert(['admin', 'technician'].map((role) => ({ name: `Source ${role}`, role, employment_status: 'active', auth_token_version: 1 }))).returning('*');
  });
  beforeEach(async () => {
    [source] = await db('lead_sources').insert({ id: randomUUID(), name: 'Synthetic mailer', source_type: 'other', monthly_cost: 10 }).returning('*');
  });
  afterEach(async () => {
    await db('leads').where({ lead_source_id: source.id }).del();
    await db('lead_source_costs').where({ lead_source_id: source.id }).del();
    await db('marketing_campaigns').where({ lead_source_id: source.id }).del();
    await db('lead_sources').where({ id: source.id }).del();
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await db('technicians').whereIn('id', staff.map(({ id }) => id)).del();
    await db.destroy();
  });

  const call = async (method, path, body, role = 'admin') => {
    const token = jwt.sign({ technicianId: staff.find((s) => s.role === role).id, type: 'access', tokenVersion: 1 }, process.env.JWT_SECRET);
    const res = await fetch(baseUrl + path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return [res.status, await res.json()];
  };
  const lastAudit = (action) => db('audit_log').where({ resource_id: source.id, action }).orderBy('created_at', 'desc').first('metadata');
  const seed = (values) => db('lead_sources').where({ id: source.id }).update(values);

  test('an edit saves what changed and keeps what it was', async () => {
    const [status, body] = await call('PUT', `/${source.id}`, { name: 'Spring mailer', source_type: 'other', twilio_phone_number: '', monthly_cost: '25' });
    expect([status, body.source.name, body.source.twilio_phone_number, body.source.monthly_cost]).toEqual([200, 'Spring mailer', null, '25.00']);
    expect((await lastAudit('lead_source.updated')).metadata).toEqual({ before: { name: 'Synthetic mailer', monthly_cost: '10.00' }, after: { name: 'Spring mailer', monthly_cost: '25' } });
    expect((await call('PUT', `/${source.id}`, { name: ' ' }))[0]).toBe(400);
  });

  test.each([
    ['its type', { source_type: 'gbp' }], ['Nextdoor', { source_type: 'marketplace', channel: 'social_organic' }], ['a Facebook name', { name: 'Facebook page', source_type: 'social_organic' }],
    ['the referral row', { source_type: 'referral', channel: 'referral' }], ['the technician row', { source_type: 'direct', channel: 'field_observation' }],
  ])('a source leads are matched to by %s keeps its name and stays, but its cost can change', async (_label, values) => {
    await seed(values);
    expect((await call('GET', ''))[1].sources.find(({ id }) => id === source.id).built_in).toBe(true);
    expect((await call('PUT', `/${source.id}`, { name: 'Renamed' }))[0]).toBe(409);
    expect((await call('DELETE', `/${source.id}`))[0]).toBe(409);
    expect((await call('PUT', `/${source.id}`, { monthly_cost: '99' }))[1].source.monthly_cost).toBe('99.00');
  });

  test('of the sources the migrations put in, only the two nothing looks up can be renamed', async () => {
    const { isBuiltIn } = require('../services/lead-source-edit');
    const seeded = await db('lead_sources').whereNot({ id: source.id });
    expect(seeded.length).toBeGreaterThan(20);
    expect(seeded.filter((row) => !isBuiltIn(row)).map(({ name }) => name).sort()).toEqual(['Walk-In', 'Yelp']);
  });

  test('delete removes an unused source, and refuses one with leads or costs', async () => {
    const [{ id: leadId }] = await db('leads').insert({ lead_source_id: source.id, status: 'new', lead_type: 'inbound_call', first_contact_at: new Date(), deleted_at: new Date() }).returning('id');
    expect(await call('DELETE', `/${source.id}`)).toEqual([409, { error: 'Synthetic mailer has 1 lead, so it was not deleted.' }]);
    await db('leads').where({ id: leadId }).del();
    await call('POST', `/${source.id}/cost`, { month: '2026-11-01', cost_amount: 40 });
    expect((await call('DELETE', `/${source.id}`))[1].error).toMatch('1 logged cost');
    await db('lead_source_costs').where({ lead_source_id: source.id }).del();
    expect(await call('DELETE', `/${source.id}`)).toEqual([200, { deleted: true }]);
    expect((await call('DELETE', `/${source.id}`))[0]).toBe(404);
    expect((await lastAudit('lead_source.deleted')).metadata.source.name).toBe('Synthetic mailer');
  });

  test.each([['phone number', { twilio_phone_number: '+19415550123' }], ['domain', { domain: 'synthetic.example' }]])('a source that leads find by its %s is deleted only once that is cleared', async (word, values) => {
    await seed(values);
    expect(await call('DELETE', `/${source.id}`)).toEqual([409, { error: `Synthetic mailer still has a ${word} that brings in leads. Clear the ${word} and save, then delete it.` }]);
    expect((await call('PUT', `/${source.id}`, { [Object.keys(values)[0]]: '' }))[0]).toBe(200);
    expect((await call('DELETE', `/${source.id}`))[0]).toBe(200);
  });

  test('a delete waits for a cost being logged, then refuses; nothing is filed under a deleted source', async () => {
    const { fileUnderSource } = require('../services/lead-source-edit');
    let finish; let locked;
    const holding = new Promise((resolve) => { locked = resolve; });
    const logging = fileUnderSource(source.id, async (trx) => {
      await trx('lead_source_costs').insert({ lead_source_id: source.id, month: '2026-11-01', cost_amount: 40, cost_category: 'ad_spend' });
      locked();
      await new Promise((resolve) => { finish = resolve; });
    });
    await holding;
    let answered = false;
    const deleting = call('DELETE', `/${source.id}`).finally(() => { answered = true; });
    for (let waiting = 0; !waiting && !answered;) {
      waiting = Number((await db.raw("select count(*) n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%lead_sources%'")).rows[0].n);
    }
    finish();
    await logging;
    expect((await deleting)[1].error).toMatch('1 logged cost');

    await db('lead_source_costs').where({ lead_source_id: source.id }).del();
    const [, { campaign }] = await call('POST', '/../campaigns', { name: 'Synthetic campaign', lead_source_id: source.id });
    expect((await call('DELETE', `/${source.id}`))[1].error).toMatch('1 campaign');
    expect((await call('PUT', `/../campaigns/${campaign.id}`, { lead_source_id: null }))[1].campaign.lead_source_id).toBeNull();
    expect((await call('DELETE', `/${source.id}`))[0]).toBe(200);
    expect((await call('POST', `/${source.id}/cost`, { cost_amount: 40 }))[0]).toBe(404);
    expect((await call('PUT', `/../campaigns/${campaign.id}`, { lead_source_id: source.id }))[0]).toBe(404);
    await db('marketing_campaigns').where({ id: campaign.id }).del();
  });

  test('a lead cannot be added to or moved to a deleted source; one already on it can still be edited', async () => {
    const [, { lead }] = await call('POST', '/..', { first_name: 'Synthetic', lead_source_id: source.id });
    expect((await call('DELETE', `/${source.id}`))[1].error).toMatch('1 lead');
    const gone = randomUUID();
    const refused = [404, { error: 'Source not found' }];
    expect(await call('POST', '/..', { first_name: 'Synthetic', lead_source_id: gone })).toEqual(refused);
    expect(await call('PUT', `/../${lead.id}`, { lead_source_id: gone })).toEqual(refused);
    expect(await db('leads').where({ lead_source_id: gone })).toEqual([]);
    await db('leads').where({ id: lead.id }).update({ lead_source_id: gone });
    expect((await call('PUT', `/../${lead.id}`, { lead_source_id: gone, city: 'Venice' }))[1].lead.city).toBe('Venice');
    expect((await call('PUT', `/../${lead.id}`, { lead_source_id: null }))[1].lead.lead_source_id).toBeNull();
    await db('lead_activities').where({ lead_id: lead.id }).del();
    await db('leads').where({ id: lead.id }).del();
  });

  test('a logged cost can be listed, moved to another month and deleted; two never share a month and category', async () => {
    for (const month of ['2026-10-01', '2026-11-01']) await call('POST', `/${source.id}/cost`, { month, cost_amount: 40, cost_category: 'ad_spend' });
    const [, { costs }] = await call('GET', `/${source.id}/costs`);
    expect(costs.map(({ month }) => month)).toEqual(['2026-11-01', '2026-10-01']);
    const one = `/${source.id}/costs/${costs[0].id}`;
    const cost = { month: '2026-12-01', cost_amount: '55.5', cost_category: 'ad_spend', notes: '' };
    expect((await call('PUT', one, cost))[1].cost).toMatchObject({ month: '2026-12-01', cost_amount: '55.50', notes: null });
    expect((await call('PUT', one, { ...cost, month: '2026-10-01' }))[0]).toBe(409);
    expect((await call('PUT', one, { ...cost, cost_amount: '' }))[0]).toBe(400);
    expect((await call('PUT', `/${randomUUID()}/costs/${costs[0].id}`, cost))[0]).toBe(404);
    expect(await call('DELETE', one)).toEqual([200, { deleted: true }]);
    expect((await lastAudit('lead_source.cost_deleted')).metadata.cost).toMatchObject({ month: '2026-12-01', cost_amount: '55.50' });
  });

  test('a technician can do none of it', async () => {
    for (const [method, path] of [['PUT', ''], ['DELETE', ''], ['GET', '/costs'], ['PUT', '/costs/1'], ['DELETE', '/costs/1']]) {
      expect((await call(method, `/${source.id}${path}`, method === 'GET' ? undefined : {}, 'technician'))[0]).toBe(403);
    }
  });
});
