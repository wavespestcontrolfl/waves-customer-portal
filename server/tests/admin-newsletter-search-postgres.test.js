/**
 * The staff Newsletter screen against real Postgres (audit 2026-12-24):
 * - the two search boxes find by more than one column, and a state word finds
 *   exactly that state;
 * - events that are over leave the inbox rows and counts; "past" shows only those;
 * - the History list no longer carries the newsletter bodies, and says when a
 *   Resume would mail the whole audience;
 * - adding a subscriber says what happened and never quietly re-adds someone
 *   who unsubscribed; an unsubscribe names the address it was meant for;
 * - an automation step refuses a delay that is not a whole number of hours.
 * Self-skips unless DATABASE_URL is set (CI's DB-gated suites step).
 * Safe on a shared database: synthetic rows, found by a run tag, removed after.
 */
jest.setTimeout(60000);

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../models/db', () => require('knex')({
  client: 'pg',
  connection: process.env.DATABASE_URL,
  pool: { min: 0, max: 4 },
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technician = { id: 'admin-1', role: 'admin', email: 'owner@example.invalid' };
    req.technicianId = 'admin-1';
    req.techRole = 'admin';
    return next();
  },
  requireAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));

const { randomUUID } = require('crypto');

postgres('Newsletter admin search and answers (real Postgres)', () => {
  const express = require('express');
  const db = require('../models/db');
  const tag = `zq${randomUUID().slice(0, 8)}`;
  const DAY = 24 * 60 * 60 * 1000;
  const address = (name) => `${tag}-${name}@example.invalid`;
  let server;
  let base;
  let sourceId;

  const call = async (method, path, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* the CSV route answers text */ }
    return { status: res.status, json, text };
  };
  const emails = async (q) => (await call('GET', `/admin/newsletter/subscribers?limit=1000&q=${encodeURIComponent(q)}`)).json.subscribers.map((s) => s.email);
  const titles = async (query) => (await call('GET', `/admin/newsletter/events/inbox?limit=100&${query}`)).json.events.map((e) => e.title);

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/admin/newsletter', require('../routes/admin-newsletter'));
    app.use('/admin/automations', require('../routes/admin-automations'));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;

    await db('newsletter_subscribers').insert([
      { email: address('avery'), first_name: 'Averyq', last_name: `Sample${tag}`, status: 'active', source: 'public_form' },
      { email: address('blake'), first_name: 'Blakeq', last_name: `Sample${tag}`, status: 'pending', source: 'public_form' },
      { email: address('casey'), first_name: 'Caseyq', last_name: `Sample${tag}`, status: 'unsubscribed', source: 'public_form', unsubscribed_at: new Date(Date.now() - 3 * DAY) },
      { email: address('pending-desk'), first_name: 'Devonq', last_name: `Sample${tag}`, status: 'active', source: 'public_form' },
      { email: address('50%off'), first_name: 'Emeryq', last_name: `Sample${tag}`, status: 'active', source: 'public_form', bounce_count: 2 },
      { email: address('quiet'), first_name: 'Finleyq', last_name: `Sample${tag}`, status: 'inactive', source: 'public_form' },
      { email: address('waiting'), first_name: 'Grayq', last_name: `Sample${tag}`, status: 'waitlist', source: 'inspection_waitlist' },
    ]);
    [{ id: sourceId }] = await db('event_sources')
      .insert({ name: `Synthetic gazette ${tag}`, url: 'https://example.invalid', feed_url: `https://example.invalid/${tag}.rss`, feed_type: 'rss' })
      .returning(['id']);
    const event = (suffix, row) => ({ source_id: sourceId, external_id: `${tag}-${suffix}`, title: `Synthetic ${tag} ${suffix}`, admin_status: 'pending', freshness_status: 'needs_review', ...row });
    await db('events_raw').insert([
      event('soon', { start_at: new Date(Date.now() + 3 * DAY), city: 'Palmetto', venue_name: 'Riverside Hall', region_zone: 'south_sarasota', freshness_status: 'fresh_one_time' }),
      event('undated', { start_at: null, city: 'Parrish', freshness_status: 'stale_recurring' }),
      event('running', { start_at: new Date(Date.now() - 2 * DAY), end_at: new Date(Date.now() + 2 * DAY), city: 'Venice' }),
      event('over', { start_at: new Date(Date.now() - 30 * DAY), city: 'Palmetto', freshness_status: 'expired' }),
      event('fresh-market', { start_at: new Date(Date.now() + 4 * DAY), city: 'Venice', freshness_status: 'stale_recurring' }),
    ]);
  });

  afterAll(async () => {
    await db('newsletter_sends').where('subject', 'like', `%${tag}%`).del();
    await db('newsletter_subscribers').where('email', 'like', `${tag}-%`).del();
    await db('events_raw').where('external_id', 'like', `${tag}-%`).del();
    await db('event_sources').where({ id: sourceId }).del();
    await db('automation_steps').where({ template_key: tag }).del();
    await db('automation_templates').where({ key: tag }).del();
    await new Promise((resolve) => server.close(resolve));
    await db.destroy();
  });

  test('subscriber search matches name and address, every word, in any state', async () => {
    expect(await emails('averyq')).toEqual([address('avery')]);
    expect(await emails(`blakeq sample${tag}`)).toEqual([address('blake')]);
    expect(await emails(`${tag}-casey`)).toEqual([address('casey')]);
    expect(await emails(`averyq sample${tag} nobody`)).toEqual([]);
  });

  test('a state word finds exactly the rows its filter button found', async () => {
    const filtered = async (status) => (await call('GET', `/admin/newsletter/subscribers?limit=1000&status=${status}&q=sample${tag}`)).json.subscribers.map((s) => s.email).sort();
    for (const state of ['active', 'pending', 'unsubscribed', 'bounced']) {
      expect((await emails(`sample${tag} ${state}`)).sort()).toEqual(await filtered(state));
    }
    // An active address that holds the word "pending" is not pending.
    expect(await emails(`sample${tag} pending`)).toEqual([address('blake')]);
    expect(await emails(`pending-desk sample${tag}`)).toEqual([address('pending-desk')]);
    expect(await emails(`sample${tag} bounced`)).toEqual([address('50%off')]);
    expect(await emails(`sample${tag} all`)).toHaveLength(7);
  });

  test('a typed percent sign is text, not a wildcard, and the export uses the same search', async () => {
    expect(await emails(`${tag}-50%off`)).toEqual([address('50%off')]);
    expect(await emails(`${tag}-a%y`)).toEqual([]);
    const csv = await call('GET', `/admin/newsletter/subscribers.csv?q=${encodeURIComponent(`sample${tag} averyq`)}`);
    expect(csv.text.split('\n').filter((line) => line.includes(tag))).toHaveLength(1);
    expect(csv.text).toContain(address('avery'));
  });

  test('adding says what happened, and an unsubscribed address needs a second yes', async () => {
    const add = (body) => call('POST', '/admin/newsletter/subscribers', body);
    const statusOf = async (name) => (await db('newsletter_subscribers').where({ email: address(name) }).first()).status;
    for (const email of ['not-an-address', 'a@', ['x@example.invalid'], '']) {
      const refused = await add({ email });
      expect(refused.status).toBe(400);
      expect(refused.json).toEqual({ error: 'Enter a valid email address.' });
    }
    expect((await add({ email: address('new') })).json.action).toBe('created');
    expect((await add({ email: address('new').toUpperCase() })).json.action).toBe('already_active');
    expect((await add({ email: address('blake') })).json.action).toBe('confirmed');
    expect((await add({ email: address('waiting') })).json.action).toBe('resubscribed');
    expect((await add({ email: address('quiet') })).json.action).toBe('skipped_inactive');
    expect(await statusOf('quiet')).toBe('inactive');

    const refused = await add({ email: address('casey') });
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({ code: 'UNSUBSCRIBED' });
    expect(refused.json.unsubscribedAt).toBeTruthy();
    expect(await statusOf('casey')).toBe('unsubscribed');

    const back = await add({ email: address('casey'), confirmResubscribe: true });
    expect(back.json).toMatchObject({ action: 'resubscribed', resubscribed: true });
    expect(await statusOf('casey')).toBe('active');
  });

  test('a name is corrected for the address on the screen; the address and the unsubscribe stay', async () => {
    const [row] = await db('newsletter_subscribers')
      .insert({ email: address('drew'), first_name: 'Drewq', status: 'unsubscribed', source: 'public_form', unsubscribed_at: new Date(Date.now() - 3 * DAY) }).returning('*');
    const rename = (id, body) => call('PATCH', `/admin/newsletter/subscribers/${id}`, body);
    const names = { firstName: ' Drewfixed ', lastName: `Sample${tag}` };
    expect((await rename(row.id, { email: address('blake'), ...names })).status).toBe(409);
    expect((await rename(row.id, { email: row.email })).status).toBe(400);
    expect((await rename('x', { email: row.email, ...names })).status).toBe(400);
    expect((await rename(row.id, { email: row.email, ...names, firstName: 'x'.repeat(101) })).status).toBe(400);
    expect((await rename(row.id, { email: row.email, ...names })).status).toBe(200);
    const after = await db('newsletter_subscribers').where({ id: row.id }).first();
    expect(after).toMatchObject({ first_name: 'Drewfixed', email: row.email, status: 'unsubscribed', unsubscribed_at: row.unsubscribed_at });
  });

  test('an unsubscribe names the address it was meant for and keeps an earlier date', async () => {
    const row = await db('newsletter_subscribers').where({ email: address('avery') }).first();
    const unsubscribe = (id, email) => call('DELETE', `/admin/newsletter/subscribers/${id}`, email ? { email } : undefined);

    const wrong = await unsubscribe(row.id, address('someone-else'));
    expect(wrong.status).toBe(409);
    expect(wrong.json).toMatchObject({ code: 'SUBSCRIBER_CHANGED' });
    expect((await db('newsletter_subscribers').where({ id: row.id }).first()).status).toBe('active');

    expect((await unsubscribe(row.id, address('avery').toUpperCase())).json).toEqual({ success: true, alreadyUnsubscribed: false });
    const first = await db('newsletter_subscribers').where({ id: row.id }).first();
    expect(first.status).toBe('unsubscribed');
    expect((await unsubscribe(row.id)).json).toEqual({ success: true, alreadyUnsubscribed: true });
    const second = await db('newsletter_subscribers').where({ id: row.id }).first();
    expect(new Date(second.unsubscribed_at).getTime()).toBe(new Date(first.unsubscribed_at).getTime());

    // A public re-signup that is still waiting for its click is revoked: the
    // date moves past the confirmation that was sent, so its link is void.
    const sentAt = new Date(Date.now() - 60 * 60 * 1000);
    await db('newsletter_subscribers').where({ id: row.id }).update({
      unsubscribed_at: new Date(sentAt.getTime() - 60 * 60 * 1000), confirmation_sent_at: sentAt, confirmation_token: randomUUID(),
    });
    expect((await unsubscribe(row.id)).json).toEqual({ success: true, alreadyUnsubscribed: false });
    const third = await db('newsletter_subscribers').where({ id: row.id }).first();
    expect(third.status).toBe('unsubscribed');
    expect(new Date(third.unsubscribed_at).getTime()).toBeGreaterThan(sentAt.getTime());
    expect((await unsubscribe(row.id)).json).toEqual({ success: true, alreadyUnsubscribed: true });

    await db('newsletter_subscribers').where({ id: row.id }).del();
    expect((await unsubscribe(row.id)).status).toBe(409);
  });

  test('event search reads town, venue, source and area; the freshness words are states', async () => {
    const mine = (list) => list.filter((title) => title.includes(tag)).map((title) => title.split(' ').pop()).sort();
    expect(mine(await titles(`q=${tag}`))).toEqual(['fresh-market', 'running', 'soon', 'undated']);
    expect(mine(await titles(`q=${tag}+palmetto`))).toEqual(['soon']);
    expect(mine(await titles(`q=${tag}+riverside`))).toEqual(['soon']);
    expect(mine(await titles(`q=${tag}+gazette`))).toEqual(['fresh-market', 'running', 'soon', 'undated']);
    expect(mine(await titles(`q=${tag}+south+sarasota`))).toEqual(['soon']);
    // Each word finds what its old Freshness choice found; a stale event with "fresh" in its title is not fresh.
    for (const [word, choice] of [['fresh', 'fresh'], ['stale', 'stale'], ['needs+review', 'needs_review'], ['review', 'needs_review']]) {
      expect(mine(await titles(`q=${tag}+${word}`))).toEqual(mine(await titles(`q=${tag}&freshness=${choice}`)));
    }
    expect(mine(await titles(`q=${tag}+fresh`))).toEqual(['soon']);
    expect(mine(await titles(`q=${tag}+stale`))).toEqual(['fresh-market', 'undated']);
    expect(mine(await titles(`q=${tag}+market`))).toEqual(['fresh-market']);
  });

  test('events that are over stay out of the rows and the counts; "past" shows only those', async () => {
    const mine = (list) => list.filter((title) => title.includes(tag)).map((title) => title.split(' ').pop()).sort();
    expect(mine(await titles(`q=${tag}+past`))).toEqual(['over']);
    expect(mine(await titles(`q=${tag}+past+stale`))).toEqual(['over']);
    expect(mine(await titles(`q=${tag}+past+fresh`))).toEqual([]);
    // A caller that names its own dates gets those dates, over or not.
    expect(mine(await titles(`q=${tag}&date_from=2000-01-01`))).toEqual(['fresh-market', 'over', 'running', 'soon']);

    const pending = async (query) => (await call('GET', `/admin/newsletter/events/inbox?limit=1&${query}`)).json.counts.pending;
    const current = await pending('q=');
    const past = await pending('q=past');
    await db('events_raw').where({ external_id: `${tag}-over` }).del();
    expect(await pending('q=past')).toBe(past - 1);
    expect(await pending('q=')).toBe(current);
    await db('events_raw').where({ external_id: `${tag}-soon` }).del();
    expect(await pending('q=')).toBe(current - 1);
    expect(await pending('q=past')).toBe(past - 1);
  });

  test('the History list carries a quiz flag and neither newsletter body', async () => {
    await db('newsletter_sends').insert([
      { subject: `Synthetic quiz ${tag}`, status: 'draft', html_body: '<p>Vote: {{quiz:pest-pressure-v1}}</p>', text_body: 'Vote', auto_share_social: false },
      { subject: `Synthetic plain ${tag}`, status: 'draft', html_body: '<p>No vote</p>', text_body: 'No vote', auto_share_social: false },
    ]);
    const { json } = await call('GET', '/admin/newsletter/sends');
    const quiz = json.sends.find((s) => s.subject === `Synthetic quiz ${tag}`);
    const plain = json.sends.find((s) => s.subject === `Synthetic plain ${tag}`);
    expect(quiz.has_quiz).toBe(true);
    expect(plain.has_quiz).toBe(false);
    for (const key of ['html_body', 'text_body', 'has_deliveries']) expect(quiz).not.toHaveProperty(key);
    expect(quiz.rates).toBeDefined();
    // Lifetime totals are no longer part of the answer: nothing reads them.
    expect(json).not.toHaveProperty('aggregate');
  });

  test('a campaign record answer carries no delivery rows and neither newsletter body', async () => {
    const [row] = await db('newsletter_sends').insert(
      { subject: `Synthetic record ${tag}`, subject_b: `Synthetic second ${tag}`, status: 'sent', html_body: '<p>x</p>', text_body: 'x', auto_share_social: false },
    ).returning(['id']);
    const reader = await db('newsletter_subscribers').where({ email: address('blake') }).first();
    // Stored the way the feedback page stores it (newsletter-feedback.js).
    await db('newsletter_send_deliveries').insert({ send_id: row.id, subscriber_id: reader.id, email: reader.email, status: 'sent', ab_variant: 'a', feedback_reaction: 'needs-work', feedback_missing: JSON.stringify(['local-news']) });
    try {
      const { status, json } = await call('GET', `/admin/newsletter/sends/${row.id}`);
      expect(status).toBe(200);
      expect(json).not.toHaveProperty('deliveries');
      for (const key of ['html_body', 'text_body']) expect(json.send).not.toHaveProperty(key);
      // What the record reads is still there.
      expect(json.send.subject).toBe(`Synthetic record ${tag}`);
      expect(json.variantStats.a.total).toBe(1);
      expect(json.feedback).toEqual({ reactions: { 'needs-work': 1 }, missing: { 'local-news': 1 } });
    } finally {
      await db('newsletter_send_deliveries').where({ send_id: row.id }).del();
    }
  });

  test('the History list says when a Resume would mail the whole audience', async () => {
    const [untouched, partly, draft] = await db('newsletter_sends').insert([
      { subject: `Synthetic never queued ${tag}`, status: 'failed', html_body: '<p>x</p>', text_body: 'x', auto_share_social: false },
      { subject: `Synthetic part sent ${tag}`, status: 'failed', html_body: '<p>x</p>', text_body: 'x', auto_share_social: false },
      { subject: `Synthetic unsent ${tag}`, status: 'draft', html_body: '<p>x</p>', text_body: 'x', auto_share_social: false },
    ]).returning(['id']);
    const reader = await db('newsletter_subscribers').where({ email: address('blake') }).first();
    await db('newsletter_send_deliveries').insert({ send_id: partly.id, subscriber_id: reader.id, email: reader.email, status: 'failed' });
    try {
      const { json } = await call('GET', '/admin/newsletter/sends');
      const flag = (id) => json.sends.find((s) => s.id === id).resume_sends_to_all;
      expect(flag(untouched.id)).toBe(true);
      expect(flag(partly.id)).toBe(false);
      expect(flag(draft.id)).toBe(false);
    } finally {
      await db('newsletter_send_deliveries').where({ send_id: partly.id }).del();
    }
  });

  test('an automation step refuses a delay that is not a whole number of hours and keeps the saved one', async () => {
    await db('automation_templates').insert({ key: tag, name: `Synthetic automation ${tag}` });
    const refusedNew = await call('POST', `/admin/automations/templates/${tag}/steps`, { delayHours: -1 });
    expect(refusedNew.status).toBe(400);
    expect(await db('automation_steps').where({ template_key: tag })).toHaveLength(0);

    const made = await call('POST', `/admin/automations/templates/${tag}/steps`, { delayHours: 24 });
    expect(made.json.step.delay_hours).toBe(24);
    const save = (body) => call('PUT', `/admin/automations/steps/${made.json.step.id}`, body);
    // A blank, a space, false and an empty list all read as 0 to Number(): none may save "send at once".
    for (const delayHours of [-5, 1.5, 'soon', '', ' ', false, [], 100000]) {
      const refused = await save({ delayHours });
      expect(refused.status).toBe(400);
      expect(refused.json.error).toMatch(/whole number of hours/);
    }
    const saved = async () => (await db('automation_steps').where({ id: made.json.step.id }).first()).delay_hours;
    expect(await saved()).toBe(24);
    // Wording saved alone leaves the delay as it was.
    expect((await save({ subject: 'Synthetic subject' })).json.step).toMatchObject({ delay_hours: 24, subject: 'Synthetic subject' });
    expect((await save({ delayHours: '48' })).json.step.delay_hours).toBe(48);
    expect((await save({ delayHours: 0 })).json.step.delay_hours).toBe(0);
  });
});
