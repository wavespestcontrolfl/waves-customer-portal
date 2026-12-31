/**
 * trace_message ("Why didn't they get it?") on real PostgreSQL: each reason comes from a saved row, a missing reason is
 * said to be missing, and the read writes nothing. Nothing here sends. Synthetic names only.
 */
const { randomUUID } = require('crypto');
const { testPhone } = require('./helpers/test-phone');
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
      await db('receipt_delivery_jobs').whereIn('invoice_id', db('invoices').select('id').where({ customer_id: id })).del();
      for (const table of ['service_report_deliveries', 'estimates', 'service_records', 'sms_log', 'messaging_audit_log', 'invoices', 'appointment_reminders', 'scheduled_services', 'property_notification_prefs', 'customer_properties', 'notification_prefs', 'property_preferences']) await db(table).where({ customer_id: id }).del();
      await db('customers').where({ id }).del();
    }
    await db.destroy();
  });

  async function person(over = {}) {
    const id = randomUUID();
    const customer = { id, first_name: 'Fixture', last_name: 'Trail', phone: testPhone(), email: `${id}@example.invalid`, ...over };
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

  const audit = (customer, over) => db('messaging_audit_log').insert({ customer_id: customer.id, to_hash: 'x', to_last4: '0000', audience: 'customer', purpose: 'appointment', channel: 'sms', body_hash: 'x', provider: 'twilio', provider_message_id: `SM${randomUUID()}`, sent_at: new Date(), ...over });
  const type = (name, more) => ({ metadata: JSON.stringify({ original_message_type: name, ...more }) });
  async function paidInvoice(customer, over) {
    const id = randomUUID();
    await db('invoices').insert({ id, customer_id: customer.id, invoice_number: `T-${id.slice(0, 8)}`, token: randomUUID(), status: 'paid', paid_at: new Date(), total: 10, subtotal: 10, ...over });
    return { id, name: `T-${id.slice(0, 8)}` };
  }
  async function visitIn(customer, days, reminder) {
    const { etDateString, addETDays } = require('../utils/datetime-et');
    const [visit] = await db('scheduled_services').insert({ customer_id: customer.id, scheduled_date: etDateString(addETDays(new Date(), days)), window_start: '09:00', window_end: '10:00', service_type: 'Pest Control', status: 'confirmed' }).returning('id');
    await db('appointment_reminders').where({ scheduled_service_id: visit.id }).del();
    await db('appointment_reminders').insert({ customer_id: customer.id, source: 'admin', scheduled_service_id: visit.id, service_type: 'Pest Control', appointment_time: addETDays(new Date(), days), created_at: addETDays(new Date(), -30), ...reminder });
    return visit.id;
  }

  test('only a confirmation counts as one: a move or a welcome text does not, and an app confirmation does', async () => {
    const c = await person();
    for (const name of ['appointment_rescheduled', 'reschedule_series_confirmation', 'auto_new_recurring', 'rain_out_moved_v3']) await audit(c, type(name));
    await audit(c, { purpose: 'appointment_confirmation', ...type('appointment_rescheduled') });
    expect((await trace(c, 'confirmation')).tries).toEqual([]);
    await audit(c, { purpose: 'appointment_confirmation', ...type('confirmation') });
    await audit(c, type('appointment_recurring_placement_confirmed'));
    await audit(c, { purpose: 'appointment_confirmation', channel: 'push', provider: 'push', provider_message_id: 'push:1', ...type('appointment_confirmation') });
    expect((await trace(c, 'confirmation')).tries.map((t) => t.by).sort()).toEqual(['app notice', 'text', 'text']);
  });

  test('a visit summary that carried the receipt or the bill counts for it', async () => {
    const c = await person();
    await audit(c, { purpose: 'service_completion', ...type('visit_summary', { visit_summary_billing_link: 'receipt' }) });
    await audit(c, { purpose: 'service_completion', ...type('visit_summary', { visit_summary_billing_link: 'pay_link' }) });
    await audit(c, { purpose: 'service_completion', ...type('visit_summary') });
    for (const [kind, n] of [['receipt', 1], ['bill', 1], ['report', 3]]) expect((await trace(c, kind)).tries).toHaveLength(n);
  });

  test('each try names the one record it was for, and says when that was not saved', async () => {
    const c = await person();
    const [first, second] = [await paidInvoice(c), await paidInvoice(c)];
    await audit(c, { purpose: 'payment_receipt', invoice_id: first.id, provider_error: 'Twilio 30003', sent_at: null });
    await email(c, 'invoice.receipt', { status: 'delivered', trigger_event_id: `invoice_receipt:${second.id}` });
    await audit(c, { purpose: 'payment_receipt' });
    const { tries } = await trace(c, 'receipt');
    expect(tries.find((t) => t.result === 'not delivered').about).toContain(first.name);
    expect(tries.find((t) => t.by === 'email').about).toContain(second.name);
    expect(tries.find((t) => t.result.startsWith('sent')).about).toMatch(/not saved/);
  });

  test('an email with no clear answer is not called failed, and one that will be tried again says when', async () => {
    const c = await person();
    await email(c, 'invoice.receipt', { status: 'failed', error_message: 'socket hang up', provider_handoff_phase: 'started', provider_handoff_attempt_token: randomUUID() });
    expect((await trace(c, 'receipt')).tries[0]).toMatchObject({ result: 'cannot tell', note: expect.stringMatching(/may or may not/) });
    await db('email_messages').where({ recipient_id: c.id }).update({ provider_retry_next_at: new Date(Date.now() + 3600000), provider_retry_count: 1 });
    expect((await trace(c, 'receipt')).tries[0]).toMatchObject({ result: 'waiting to go', note: expect.stringMatching(/tries again/) });
    await db('email_messages').where({ recipient_id: c.id }).update({ provider_retry_next_at: null, provider_retry_count: 0, provider_handoff_phase: null, provider_handoff_attempt_token: null });
    expect((await trace(c, 'receipt')).tries[0].result).toBe('not delivered');
  });

  test('a reminder that is weeks away is not due yet, and a visit with no arrival time is not blamed on another visit', async () => {
    const c = await person();
    await visitIn(c, 20);
    const far = await trace(c, 'reminder');
    expect(far.records[0]).toMatchObject({ due: 'not yet', because: expect.stringMatching(/3 days before/), three_day_reminder: expect.stringMatching(/^not due yet/), day_before_reminder: expect.stringMatching(/^not due yet/) });
    const near = await person();
    await visitIn(near, 2);
    expect((await trace(near, 'reminder')).records[0]).toMatchObject({ due: 'yes', three_day_reminder: 'due now, not sent yet', day_before_reminder: expect.stringMatching(/^not due yet/) });
    const past = await person();
    await visitIn(past, -1);
    expect((await trace(past, 'reminder')).records[0].day_before_reminder).toMatch(/never sent/);
    const open = await person();
    await visitIn(open, 5, { windows_preclosed: true, suppressed_by_sibling: true, confirmation_sent: true, reminder_72h_sent: true, reminder_24h_sent: true });
    expect((await trace(open, 'reminder')).records[0]).toMatchObject({ due: 'no', because: expect.stringMatching(/no arrival time/) });
  });

  test("on the visit's own day no day-before reminder is due, and a same-day booking owed none", async () => {
    const { etDateString } = require('../utils/datetime-et');
    const c = await person();
    await visitIn(c, 0);
    // The last minute of today, so the visit is still ahead whatever the hour.
    const tonight = require('../utils/datetime-et').parseETDateTime(`${etDateString()}T23:59`);
    await db('appointment_reminders').where({ customer_id: c.id }).update({ appointment_time: tonight, created_at: new Date() });
    expect((await trace(c, 'reminder')).records[0]).toMatchObject({ due: 'no', because: expect.stringMatching(/same day/), day_before_reminder: 'not due: booked for the same day' });
    await db('appointment_reminders').where({ customer_id: c.id }).update({ created_at: new Date(Date.now() - 26 * 3600000) });
    expect((await trace(c, 'reminder')).records[0]).toMatchObject({ due: 'yes', day_before_reminder: 'never sent, and its time has passed' });
  });

  test('an app notice that did not go is never called a text', async () => {
    const c = await person();
    const push = (over) => audit(c, { purpose: 'appointment_confirmation', channel: 'push', provider: 'push', provider_message_id: null, sent_at: null, ...type('appointment_confirmation'), ...over });
    await push({ blocked_code: 'PROVIDER_FAILURE', provider_error: 'push_unavailable' });
    await push({ blocked_code: 'PUSH_IN_FLIGHT', provider_error: 'push_in_flight' });
    const { tries } = await trace(c, 'confirmation');
    expect(tries.map((t) => t.by)).toEqual(['app notice', 'app notice']);
    expect(tries.map((t) => t.result).sort()).toEqual(['cannot tell', 'not delivered']);
    expect(JSON.stringify(tries)).not.toMatch(/text service|number_ending/);
  });

  test("a receipt's record says what its own send queue recorded", async () => {
    const c = await person();
    const { id } = await paidInvoice(c);
    const job = (row) => db('receipt_delivery_jobs').insert({ invoice_id: id, source: 'test', ...row }).onConflict('invoice_id').merge();
    await job({ status: 'completed', sms_result: JSON.stringify({ sent: false, reason: 'receipt_texts_opted_out' }), email_result: JSON.stringify({ ok: false, error: 'No receipt recipient email' }) });
    let [record] = (await trace(c, 'receipt')).records;
    expect(record.because).toMatch(/switched off receipt texts.*no email address/i);
    // A text's reason is never read as an email's: "blocked" is not their email provider refusing us.
    await job({ status: 'completed', sms_result: JSON.stringify({ sent: false, reason: 'SMS blocked', code: 'SUPPRESSED_NON_MOBILE' }), email_result: JSON.stringify({ ok: true }) });
    [record] = (await trace(c, 'receipt')).records;
    expect(record.text_leg).toBe('The number is a landline or cannot receive texts.');
    expect(record).not.toHaveProperty('email_leg');
    await job({ status: 'completed', sms_result: JSON.stringify({ sent: false, reason: 'SMS blocked' }), email_result: JSON.stringify({ ok: true }) });
    [record] = (await trace(c, 'receipt')).records;
    expect(record.text_leg).toMatch(/^The text did not go/);
    await job({ status: 'completed', sms_result: JSON.stringify({ sent: true }), email_result: JSON.stringify({ ok: false, error: 'No receipt recipient email' }) });
    [record] = (await trace(c, 'receipt')).records;
    expect(record.because).toBeUndefined();
    expect(record.email_leg).toMatch(/no email address/i);
    await job({ status: 'queued', next_attempt_at: new Date(Date.now() + 3600000), sms_result: null, email_result: null });
    [record] = (await trace(c, 'receipt')).records;
    expect(record.waiting_to_send).toMatch(/ET$/);
  });

  test('email today is judged at the address and by the settings the sender uses', async () => {
    const c = await person({ email: null });
    const today = async (kind) => (await trace(c, kind)).would_it_go_today.email;
    const prefs = (over) => db('notification_prefs').where({ customer_id: c.id }).update(over);
    expect(await today('receipt')).toMatchObject({ allowed: false, reason: expect.stringMatching(/No email address/) });
    await prefs({ billing_email: `billing-${c.id}@example.invalid` });
    for (const kind of ['receipt', 'bill']) expect(await today(kind)).toMatchObject({ allowed: true, goes_to: expect.stringMatching(/billing email/) });
    await prefs({ payment_receipt: false });
    expect(await today('receipt')).toMatchObject({ allowed: false, reason: expect.stringMatching(/switched off/) });
    expect(await today('bill')).toMatchObject({ allowed: true });
    const d = await person();
    await db('notification_prefs').where({ customer_id: d.id }).update({ service_completed: false });
    expect((await trace(d, 'report')).would_it_go_today.email).toMatchObject({ allowed: false, reason: expect.stringMatching(/switched off/) });
    await db('estimates').insert({ customer_id: c.id, status: 'draft', token: randomUUID(), customer_email: `other-${c.id}@example.invalid`, monthly_total: 50, annual_total: 600 });
    expect(await today('estimate')).toMatchObject({ allowed: true, goes_to: expect.stringMatching(/estimate's own/) });
  });

  test('a report nobody could be emailed says why, not that our mail service failed', async () => {
    const c = await person();
    const { etDateString } = require('../utils/datetime-et');
    const id = randomUUID();
    await db('service_records').insert({ id, customer_id: c.id, service_date: etDateString(), service_type: 'Pest Control', report_generated_at: new Date(), report_view_token: randomUUID(), report_template_version: 'service_report_v1' });
    await db('service_report_deliveries').insert({ service_record_id: id, customer_id: c.id, channel: 'email', status: 'skipped', last_error: 'Suppressed: customer opted out of service report email' });
    expect((await trace(c, 'report')).records[0].because).toMatch(/switched off report emails/);
    await db('service_report_deliveries').where({ service_record_id: id }).update({ last_error: 'No service report recipient email' });
    expect((await trace(c, 'report')).records[0].because).toMatch(/no email address/i);
  });

  test('an estimate the bar refuses to send is never offered, and a draft bill that once went out is not called unsent', async () => {
    const c = await person();
    const estimate = (over) => db('estimates').insert({ customer_id: c.id, status: 'draft', token: randomUUID(), monthly_total: 50, annual_total: 600, ...over });
    await estimate({ status: 'scheduled', scheduled_at: new Date(Date.now() + 86400000) });
    await estimate({ status: 'send_failed' });
    let { records } = await trace(c, 'estimate');
    expect(records.map((r) => r.send_again)).toEqual([undefined, undefined]);
    expect(records.map((r) => r.note).sort()).toEqual([expect.stringMatching(/earlier send .* failed/), expect.stringMatching(/already scheduled/)]);
    await db('estimates').where({ customer_id: c.id }).del();
    await estimate({});
    ({ records } = await trace(c, 'estimate'));
    expect(records[0].send_again).toMatchObject({ first: 'send_estimate' });
    await paidInvoice(c, { status: 'draft', paid_at: null, email_sent_at: new Date(), sent_at: new Date() });
    const [bill] = (await trace(c, 'bill')).records;
    expect(bill.because).toBeUndefined();
    expect(bill.note).toMatch(/went out before/);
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
