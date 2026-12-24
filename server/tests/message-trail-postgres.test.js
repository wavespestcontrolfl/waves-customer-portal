/**
 * trace_message ("Why didn't they get it?") on real PostgreSQL: each reason comes from a saved row, a missing reason is
 * said to be missing, and the read writes nothing. Nothing here sends. Synthetic names only.
 */
const { randomUUID } = require('crypto');
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.setTimeout(60000);

(process.env.DATABASE_URL ? describe : describe.skip)('trace_message (real PG)', () => {
  let db;
  let trace;
  const made = [];

  beforeAll(() => {
    // Real rows are written: only a dedicated QA database (or CI's), never anything else.
    const url = new URL(process.env.DATABASE_URL);
    const ok = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname) || (process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test');
    if (!ok) throw new Error('A dedicated waves_qa_<32 hex> database is required');
    db = require('../models/db');
    const { executeCommsTool } = require('../services/intelligence-bar/comms-tools');
    trace = (customer, kind) => executeCommsTool('trace_message', { customer_id: customer.id, kind });
  });
  afterAll(async () => {
    if (!db) return;
    for (const { id, email } of made) {
      await db('email_suppressions').where({ email }).del();
      await db('email_messages').where({ recipient_id: id }).del();
      for (const table of ['service_report_deliveries', 'estimates', 'service_records', 'sms_log', 'messaging_audit_log', 'invoices', 'appointment_reminders', 'scheduled_services', 'property_notification_prefs', 'customer_properties', 'notification_prefs', 'property_preferences']) await db(table).where({ customer_id: id }).del();
      await db('customers').where({ id }).del();
    }
    await db.destroy();
  });

  async function person(over = {}) {
    const id = randomUUID();
    const customer = { id, first_name: 'Fixture', last_name: 'Trail', phone: `+1202555${String(Math.floor(1000 + Math.random() * 8999))}`, email: `${id}@example.invalid`, ...over };
    await db('customers').insert(customer);
    await db('notification_prefs').insert({ customer_id: id, sms_enabled: true }).onConflict('customer_id').merge();
    made.push(customer);
    return customer;
  }
  async function text(customer, purpose, { blocked, ...log } = {}) {
    const sid = blocked ? null : `SM${randomUUID().replace(/-/g, '')}`;
    await db('messaging_audit_log').insert({
      customer_id: customer.id, to_hash: 'x', to_last4: customer.phone.slice(-4), audience: 'customer', purpose, channel: 'sms', body_hash: 'x', provider_message_id: sid, sent_at: blocked ? null : new Date(), blocked_code: blocked || null,
    });
    if (sid) await db('sms_log').insert({ customer_id: customer.id, direction: 'outbound', from_phone: '+12025550100', to_phone: customer.phone, twilio_sid: sid, message_type: purpose, status: 'delivered', ...log });
  }
  const email = (customer, templateKey, over) => db('email_messages').insert({ recipient_type: 'customer', recipient_id: customer.id, recipient_email_snapshot: customer.email, template_key: templateKey, ...over });

  test('a reminder the carrier could not deliver says so in plain words', async () => {
    const c = await person();
    await text(c, 'appointment_reminder_24h', { status: 'undelivered', metadata: JSON.stringify({ twilio_error_code: '30003' }) });
    await text(c, 'payment_receipt');
    const trail = await trace(c, 'reminder');
    expect(trail.tries).toHaveLength(1);
    expect(trail.tries[0]).toMatchObject({ by: 'text', result: 'not delivered', because: 'The phone was off or out of reach.', to_number_ending: c.phone.slice(-4) });
    expect(trail.reason_on_file).toBe(true);
  });

  test('a stopped email gives the reason, whether one would go today, and the way to send the receipt again', async () => {
    const c = await person();
    const invoice = randomUUID();
    await db('invoices').insert({ id: invoice, customer_id: c.id, invoice_number: `T-${invoice.slice(0, 8)}`, token: randomUUID(), status: 'paid', paid_at: new Date(), total: 10, subtotal: 10 });
    await email(c, 'invoice.receipt', { status: 'blocked', error_message: 'Suppressed: bounce' });
    await db('email_suppressions').insert({ email: c.email, suppression_type: 'bounce', status: 'active' });
    const trail = await trace(c, 'receipt');
    const bounced = 'An earlier email to this address bounced, so our emails to it are stopped.';
    expect(trail.tries[0]).toMatchObject({ by: 'email', result: 'stopped', because: bounced });
    expect(trail.would_it_go_today).toMatchObject({ text: { allowed: true }, email: { allowed: false, reason: bounced } });
    expect(trail.records[0]).toMatchObject({ due: 'yes', receipt_sent: 'no send recorded', send_again: { first: 'resend_receipt', with: { invoice_id: invoice } } });
  });

  test('email stops follow the sender: an unsubscribe never stops a receipt, a bounce stops everything', async () => {
    const c = await person();
    const today = async (kind) => (await trace(c, kind)).would_it_go_today.email;
    await db('email_suppressions').insert({ email: c.email, suppression_type: 'unsubscribe', group_key: 'service_operational', status: 'active' });
    expect(await today('receipt')).toEqual({ allowed: true });
    expect(await today('estimate')).toMatchObject({ allowed: false, reason: 'They unsubscribed from these emails.' });
    await db('email_suppressions').where({ email: c.email }).update({ suppression_type: 'bounce', group_key: 'marketing_newsletter' });
    expect(await today('receipt')).toMatchObject({ allowed: false });
  });

  test("a provider that calls our mail spam is not the customer's complaint", async () => {
    const c = await person();
    await email(c, 'invoice.receipt', { status: 'failed', error_message: '550 Message rejected as spam by provider policy' });
    expect((await trace(c, 'receipt')).tries[0].because).toBe('Their email provider refused our mail.');
  });

  test('only the newest report is offered to send again, and a failed report email gives its reason', async () => {
    const c = await person();
    const { etDateString, addETDays } = require('../utils/datetime-et');
    const [older, newer] = [randomUUID(), randomUUID()];
    for (const [id, back] of [[older, 5], [newer, 1]]) await db('service_records').insert({ id, customer_id: c.id, service_date: etDateString(addETDays(new Date(), -back)), service_type: 'Pest Control', report_generated_at: new Date(), report_view_token: randomUUID(), report_template_version: 'service_report_v1' });
    await db('service_report_deliveries').insert({ service_record_id: older, customer_id: c.id, channel: 'email', status: 'failed', last_error: 'SendGrid not configured' });
    const trail = await trace(c, 'report');
    expect(trail.records.map((r) => Boolean(r.send_again))).toEqual([true, false]);
    expect(trail.records[1]).toMatchObject({ because: 'The report email did not go: Our mail service could not send it.', note: expect.stringMatching(/only the newest/) });
    expect(trail.reason_on_file).toBe(true);
  });

  test('a visit nobody drove to yet owed no on-the-way message', async () => {
    const c = await person();
    const { etDateString } = require('../utils/datetime-et');
    await db('scheduled_services').insert({ id: randomUUID(), customer_id: c.id, scheduled_date: etDateString(), window_start: '09:00', window_end: '10:00', service_type: 'Pest Control', status: 'confirmed' });
    expect((await trace(c, 'on_the_way')).records[0]).toMatchObject({ due: 'no', because: expect.stringMatching(/Nobody tapped En route/) });
    // Arrived without tapping En route: the arrival message was owed.
    await db('scheduled_services').where({ customer_id: c.id }).update({ arrived_at: new Date() });
    const [record] = (await trace(c, 'on_the_way')).records;
    expect(record.due).toBe('yes');
    expect(record.because).toBeUndefined();
  });

  test('our own text service, a carrier, an unclear answer and a delivered text are told apart', async () => {
    const c = await person();
    const failed = (error, sentAt = null) => db('messaging_audit_log').insert({ customer_id: c.id, to_hash: 'x', to_last4: '0000', audience: 'customer', purpose: 'payment_receipt', channel: 'sms', body_hash: 'x', provider_error: error, sent_at: sentAt });
    await failed('Twilio 21606: From number cannot send');
    await failed('Request timed out');
    await text(c, 'payment_receipt', { status: 'undelivered', metadata: JSON.stringify({ twilio_error_code: '30034' }) });
    await text(c, 'payment_receipt');
    await db('messaging_audit_log').where({ customer_id: c.id }).whereNull('provider_error').whereIn('provider_message_id', db('sms_log').select('twilio_sid').where({ customer_id: c.id, status: 'delivered' })).update({ provider_error: 'after the hand-off' });
    const said = (await trace(c, 'receipt')).tries.map(({ result, because, note }) => [result, because || note || null]);
    expect(said).toEqual(expect.arrayContaining([
      ['not delivered', 'Our text service refused it (code 21606), so it never reached their phone carrier.'],
      ['cannot tell', 'The text service gave no clear answer, so it may or may not have gone.'],
      ['not delivered', 'The phone carrier refused it (code 30034).'], ['delivered', null],
    ]));
    expect(said).toHaveLength(4);
  });

  test('an app notice is not a text and is listed once, and a report text that carries the receipt counts for both', async () => {
    const c = await person();
    const row = { customer_id: c.id, to_hash: 'x', to_last4: '0000', audience: 'customer', channel: 'sms', body_hash: 'x', sent_at: new Date() };
    await db('messaging_audit_log').insert({ ...row, purpose: 'appointment_reminder_24h', provider: 'push', provider_message_id: `push:${randomUUID()}` });
    await db('sms_log').insert({ customer_id: c.id, direction: 'outbound', from_phone: 'push', to_phone: c.phone, message_type: 'appointment_reminder', status: 'sent', metadata: JSON.stringify({ channel: 'push' }) });
    expect((await trace(c, 'reminder')).tries).toEqual([expect.objectContaining({ by: 'app notice', result: 'sent to their phone' })]);
    await db('messaging_audit_log').insert({ ...row, purpose: 'service_completion', provider: 'twilio', provider_message_id: 'SMx', metadata: JSON.stringify({ original_message_type: 'service_complete_paid_receipt' }) });
    expect((await trace(c, 'receipt')).tries).toHaveLength(1);
    expect((await trace(c, 'report')).tries).toHaveLength(1);
    expect((await trace(c, 'bill')).tries).toHaveLength(0);
  });

  test("the visit link is offered for the next visit only, and a payer's receipt is not judged by the customer's settings", async () => {
    const c = await person();
    const { etDateString, addETDays } = require('../utils/datetime-et');
    for (const days of [9, 5]) {
      const [visit] = await db('scheduled_services').insert({ customer_id: c.id, scheduled_date: etDateString(addETDays(new Date(), days)), window_start: '09:00', window_end: '10:00', service_type: 'Pest Control', status: 'confirmed' }).returning('id');
      await db('appointment_reminders').where({ scheduled_service_id: visit.id }).del();
      await db('appointment_reminders').insert({ customer_id: c.id, source: 'admin', scheduled_service_id: visit.id, service_type: 'Pest Control', appointment_time: addETDays(new Date(), days) });
    }
    const { records } = await trace(c, 'reminder');
    expect(records.map((r) => Boolean(r.send_again))).toEqual([true, false]);
    expect(records[1].note).toMatch(/only the next visit/);
    const [payer] = await db('payers').insert({ display_name: 'Fixture Payer' }).returning('id');
    await db('invoices').insert({ customer_id: c.id, payer_id: payer.id, invoice_number: `T-${randomUUID().slice(0, 8)}`, token: randomUUID(), status: 'paid', paid_at: new Date(), total: 10, subtotal: 10 });
    const paid = await trace(c, 'receipt');
    expect(paid.records[0]).toMatchObject({ to_payer: true });
    expect(paid.would_it_go_today.note).toMatch(/goes to that payer/);
    expect(paid.reason_on_file).toBe(true);
    await db('invoices').where({ customer_id: c.id }).del();
    await db('payers').where({ id: payer.id }).del();
  });

  test('with only the 3-day reminder switched off, each reminder gets its own answer', async () => {
    const c = await person();
    await db('notification_prefs').where({ customer_id: c.id }).update({ service_reminder_72h: false });
    const trail = await trace(c, 'reminder');
    expect(trail.would_it_go_today.text).toMatchObject({ allowed: 'some', reason: expect.stringMatching(/3-day reminder: .*switched off.*; Day-before reminder: on/) });
    expect(trail.reason_on_file).toBe(true);
  });

  test('an older sent estimate is never sent again as the newest one', async () => {
    const c = await person();
    await db('estimates').insert([1, 2].map((n) => ({ customer_id: c.id, status: 'sent', token: randomUUID(), sent_at: new Date(), created_at: new Date(Date.now() - n * 86400000), expires_at: new Date(Date.now() + 9e8), monthly_total: 50, annual_total: 600 })));
    const { records } = await trace(c, 'estimate');
    expect(records).toHaveLength(2);
    expect(records[1].send_again).toBeUndefined();
    expect(records[1].note).toMatch(/only the newest open estimate/);
  });

  test('a reminder skipped for a late booking, an open with no delivery notice, and the completed notice are all reported', async () => {
    const c = await person();
    const { etDateString, addETDays } = require('../utils/datetime-et');
    const [visit] = await db('scheduled_services').insert({ customer_id: c.id, scheduled_date: etDateString(addETDays(new Date(), 2)), window_start: '09:00', window_end: '10:00', service_type: 'Pest Control', status: 'confirmed' }).returning('id');
    await db('appointment_reminders').where({ scheduled_service_id: visit.id }).del();
    await db('appointment_reminders').insert({ customer_id: c.id, source: 'admin', scheduled_service_id: visit.id, service_type: 'Pest Control', appointment_time: addETDays(new Date(), 2) });
    const reminder = await trace(c, 'reminder');
    expect(reminder.records[0].because).toMatch(/3-day reminder was skipped: .*less than 3 days ahead/);
    expect(reminder.reason_on_file).toBe(true);
    // The same late booking says nothing about why a confirmation did not arrive.
    expect(await trace(c, 'confirmation')).toMatchObject({ reason_on_file: false });

    await email(c, 'estimate.delivery', { status: 'sent', opened_at: new Date() });
    expect((await trace(c, 'estimate')).tries[0].result).toBe('opened, with no delivery notice on file');

    await db('notifications').insert({ recipient_type: 'customer', recipient_id: c.id, category: 'service', title: 'Service completed', body: 'x', read_at: new Date(), metadata: JSON.stringify({ pushState: 'accepted' }) });
    expect((await trace(c, 'report')).tries).toEqual([expect.objectContaining({ by: 'app notice', what: 'Service completed', result: 'sent to their phone', opened: true })]);
    await db('notifications').where({ recipient_id: c.id }).del();
  });

  test('nothing sent and nothing stopping it: no reason is on file', async () => {
    const trail = await trace(await person(), 'estimate');
    expect(trail).toMatchObject({ tries: [], records: [], reason_on_file: false });
    expect(trail.could_not_read).toBeUndefined();
  });

  test("another mail system's error never shows an address, and our own fault is not blamed on them", async () => {
    const c = await person();
    await email(c, 'estimate.delivery', { status: 'failed', error_message: `554 refused <${c.email}> for policy` });
    await email(c, 'estimate.extended', { status: 'failed', error_message: 'connect ECONNREFUSED 127.0.0.1:1' });
    const said = JSON.stringify((await trace(c, 'estimate')).tries);
    expect(said).not.toContain(c.email);
    expect(said).not.toMatch(/ECONN/);
    expect(said).toMatch(/Our mail service could not send it/);
  });

  test('a log that cannot be read is named, never taken for "nothing was sent"', async () => {
    const c = await person();
    const partlyDown = Object.assign((table) => { if (table === 'email_messages') throw Object.assign(new Error('down'), { code: '42P01' }); return db(table); }, { raw: db.raw.bind(db) });
    let messageTrail;
    jest.isolateModules(() => {
      jest.doMock('../models/db', () => partlyDown);
      ({ messageTrail } = require('../services/message-trail'));
    });
    jest.dontMock('../models/db');
    expect((await messageTrail(c, { kind: 'receipt' })).could_not_read).toEqual(['email log']);
  });
});
