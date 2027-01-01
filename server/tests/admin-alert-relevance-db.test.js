/**
 * admin-alert-relevance.js against live Postgres, the SQL as the sweep runs
 * it: the re-arm pass (this module's stamp and its window, the put-back fenced
 * on the version read — a millisecond done_at compared exactly), a new
 * lead's booking evidence (after the bell, never a visit that did not run) and
 * the customer-contact classes (the shared
 * witnesses as SQL: the Messages reader, a person's text and call, a visit, a
 * quote, a person's email reply), the voicemail rule (a visit that ran after a
 * voicemail), the lead_contacted Leads bells, a portal chat hand-off bell answered by
 * a person, and a staff action (a visit a
 * person booked, or a payment a person recorded) answering a text: the alert witness
 * and the Messages reader. The rules themselves are covered by admin-alert-relevance.test.js.
 */
// The new-lead re-alert pass (new-lead-reminder.js) is not this suite's subject. It has no gate, so the sweep run here in
// office hours would judge, stamp and push every open lead bell in the connected database. Its own suite
// (new-lead-reminder-postgres.test.js) runs it inside rolled-back transactions with the push mocked.
jest.mock('../services/new-lead-reminder', () => ({ runNewLeadReminder: jest.fn(async () => ({ skipped: true, reason: 'not_this_suite' })) }));
const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

const { etDateString } = require('../utils/datetime-et');

const DAY = 24 * 60 * 60 * 1000;

maybeDescribe('alert relevance re-arm (live Postgres)', () => {
  let db;
  let relevance;
  const made = { notifications: [], message_drafts: [], sms_log: [], call_log: [], emails: [], reschedule_log: [], scheduled_services: [], invoices: [], estimates: [], leads: [], customers: [] };

  beforeAll(() => {
    db = require('../models/db');
    relevance = require('../services/admin-alert-relevance');
  });
  afterAll(async () => {
    if (made.notifications.length) await db('audit_log').where({ resource_type: 'notification' }).whereIn('resource_id', made.notifications).del();
    for (const table of ['notifications', 'message_drafts', 'sms_log', 'call_log', 'emails', 'reschedule_log', 'scheduled_services', 'invoices', 'leads', 'estimates', 'customers']) {
      if (made[table].length) await db(table).whereIn('id', made[table]).del();
    }
    await db.destroy();
  }, 120000);

  const insert = async (table, row) => {
    const [r] = await db(table).insert(row).returning('*');
    made[table].push(r.id);
    return r;
  };
  const bell = (row) => insert('notifications', { recipient_type: 'admin', title: 'Fixture alert', ...row, metadata: JSON.stringify(row.metadata) });
  const stamp = (reason, at) => ({ retired: { by: 'alert-relevance', reason, at: at.toISOString() } });
  const get = (id) => db('notifications').where({ id }).first();

  test('takes over a person\'s Done once its subject moved on (no Reopen), fenced on that exact close; one still relevant stays theirs', async () => {
    const now = new Date();
    const customer = await insert('customers', { first_name: 'Takeover', phone: '+15555557009' });
    const pastDay = etDateString(new Date(now.getTime() - 3 * DAY));
    const done = await insert('scheduled_services', { customer_id: customer.id, scheduled_date: pastDay, service_type: 'General Pest Control', status: 'completed' });
    const stuck = await insert('scheduled_services', { customer_id: customer.id, scheduled_date: pastDay, service_type: 'General Pest Control', status: 'on_site' });
    const person = '0b1f6c1e-3c64-4f8e-9d7a-5a2f3e9b1c10';
    const at = new Date(now.getTime() - 60 * 60 * 1000);
    const movedOn = await bell({ category: 'alert', read_at: at, done_at: at, done_by: person, resolution: 'Called the tech',
      metadata: { dedupeKey: `stale-visit:${done.id}:takeover`, scheduled_service_id: done.id } });
    const stillStale = await bell({ category: 'alert', read_at: at, done_at: at, done_by: person, resolution: 'On it',
      metadata: { dedupeKey: `stale-visit:${stuck.id}:takeover`, scheduled_service_id: stuck.id } });

    await relevance.runAdminAlertRelevanceSweep({ now });

    const a = await get(movedOn.id);
    expect(a.done_by).toBe('relevance');
    expect([a.done_at.getTime(), a.resolution, a.read_at.getTime()]).toEqual([at.getTime(), 'Called the tech', at.getTime()]);
    expect(JSON.parse(JSON.stringify(a.metadata)).retired).toBeUndefined();
    const NotificationService = require('../services/notification-service');
    const token = (await db('notifications').where({ id: movedOn.id }).first(db.raw('done_at::text AS t'))).t;
    expect(await NotificationService.reopenAdminDone(movedOn.id, { expectedDoneAt: token })).toBe('not_reopenable');
    expect((await get(stillStale.id)).done_by).toBe(person);
  });

  test('a customer who left: bells about selling to them close; money, messages and bells from after they left stay; coming back puts them back', async () => {
    const now = new Date();
    const at = (hours) => new Date(now.getTime() - hours * 60 * 60 * 1000);
    const customer = await insert('customers', { first_name: 'Leaver', phone: '+15555557010', pipeline_stage: 'churned', active: false, churned_at: etDateString(at(2)), pipeline_stage_changed_at: at(2) });
    const lead = await insert('leads', { first_name: 'Leaver', phone: '+15555557010', status: 'new', customer_id: customer.id });
    const leadBell = (created_at) => bell({ category: 'new_lead', link: `/admin/leads?lead=${lead.id}`, created_at, metadata: { triggerKey: 'new_lead', payload: { leadId: lead.id } } });
    const quoteAsk = await bell({ category: 'alert', created_at: at(5), metadata: { dedupeKey: `portal-chat-escalation:${customer.id}`, topic: 'add_service', customerId: customer.id } });
    const [before, after] = [await leadBell(at(5)), await leadBell(at(1))];
    // A quote call's bell names only its call; two possible customers settle nothing.
    const other = await insert('customers', { first_name: 'Stayer', phone: '+15555557011', pipeline_stage: 'active_customer' });
    const quoteCall = async (sid, alsoLeadOf) => {
      await insert('call_log', { direction: 'inbound', from_phone: '+15555557010', to_phone: '+15555550100', customer_id: customer.id, status: 'completed', twilio_call_sid: sid, created_at: at(6) });
      if (alsoLeadOf) await insert('leads', { first_name: 'Fixture', phone: '+15555557011', status: 'new', customer_id: alsoLeadOf.id, twilio_call_sid: sid });
      return bell({ category: 'lead', created_at: at(5), link: '/admin/leads', metadata: { callSid: sid, estimator_engine: true, quote_promised: true, lane: 'residential', promise: true } });
    };
    const owedQuote = await quoteCall(`CALEFT${Date.now()}a`);
    const twoCustomers = await quoteCall(`CALEFT${Date.now()}b`, other);
    const draft = await insert('message_drafts', { status: 'pending', intent: 'estimate_clarify', draft_response: 'Fixture', flags: JSON.stringify({ lead_id: lead.id }) });
    const clarify = await bell({ category: 'lead', created_at: at(5), link: `/admin/leads?lead=${lead.id}`, metadata: { dedupeKey: `estimate-clarify:${draft.id}`, estimate_clarify: true, draftId: draft.id } });
    const kept = [
      twoCustomers, clarify,
      await bell({ category: 'customer', created_at: at(5), metadata: { dedupeKey: `call-complaint:${customer.id}`, customerId: customer.id } }),
      await bell({ category: 'billing', created_at: at(5), metadata: { dedupeKey: `invoice-overdue:${customer.id}`, customerId: customer.id } }),
      await bell({ category: 'inbound_sms', created_at: at(5), metadata: { triggerKey: 'sms_reply', customerId: customer.id } }),
      after,
    ];
    await relevance.runAdminAlertRelevanceSweep({ now });
    expect(await get(before.id)).toMatchObject({ done_by: 'relevance', resolution: 'The customer left' });
    expect(await get(quoteAsk.id)).toMatchObject({ resolution: 'The customer left' });
    expect(await get(owedQuote.id)).toMatchObject({ resolution: 'The customer left' });
    for (const row of kept) expect((await get(row.id)).done_at).toBeNull();

    await db('customers').where({ id: customer.id }).update({ pipeline_stage: 'active_customer', active: true });
    await relevance.runAdminAlertRelevanceSweep({ now: new Date() });
    expect((await get(before.id)).done_at).toBeNull();
  });

  test('puts back what it retired in the window once the subject is relevant again (keeping a person\'s read); older retirements, and a person\'s own reopen, are final', async () => {
    const now = new Date();
    // As the sweep writes it: millisecond-exact, and the stamp's `at` is that same done_at (and, on an unread row, read_at).
    const recent = new Date(now.getTime() - DAY);
    const old = new Date(now.getTime() - 20 * DAY);
    const customer = await insert('customers', { first_name: 'Rearm', phone: '+15555557001' });
    // Stale again: from before today (ET), back in on_site.
    const pastDay = etDateString(new Date(now.getTime() - 3 * DAY));
    const visit = await insert('scheduled_services', {
      customer_id: customer.id, scheduled_date: pastDay, service_type: 'General Pest Control', status: 'on_site',
    });

    // A stale-visit bell the sweep retired whose visit is stuck in progress again.
    const reopened = await bell({ category: 'alert', read_at: recent,
      done_at: recent, done_by: 'relevance', resolution: 'Visit is no longer in progress',
      metadata: { dedupeKey: `stale-visit:${visit.id}`, scheduled_service_id: visit.id, ...stamp('Visit is no longer in progress', recent) } });
    // The same, retired before the window: final.
    const final = await bell({ category: 'alert', read_at: old, done_at: old, done_by: 'relevance', resolution: 'Visit is no longer in progress',
      metadata: { dedupeKey: `stale-visit:${visit.id}:old`, scheduled_service_id: visit.id, ...stamp('Visit is no longer in progress', old) } });
    // Retired in the window, then READ by a person (a later read_at than the stamp's): read is not done,
    // so the put-back reopens it, and their read stands.
    const personRead = new Date(now.getTime() - 60 * 60 * 1000);
    const readByPerson = await bell({ category: 'alert', read_at: personRead, done_at: recent, done_by: 'relevance', resolution: 'Visit is no longer in progress',
      metadata: { dedupeKey: `stale-visit:${visit.id}:read`, scheduled_service_id: visit.id, ...stamp('Visit is no longer in progress', recent) } });
    // Retired in the window, then REOPENED by a person (done cleared, the stamp survives): theirs, never put back or re-retired.
    const reopenedByPerson = await bell({ category: 'alert', read_at: recent,
      metadata: { dedupeKey: `stale-visit:${visit.id}:reopened`, scheduled_service_id: visit.id, ...stamp('Visit is no longer in progress', recent) } });

    const result = await relevance.runAdminAlertRelevanceSweep({ now });
    expect(result.rearmed).toBeGreaterThanOrEqual(1);
    // Unread again, and the retire pass right after left it: the visit is still stale.
    const back = await get(reopened.id);
    expect(back.read_at).toBeNull();
    // A put-back returns the row to the bell: the done fields clear with the read.
    expect([back.done_at, back.done_by, back.resolution]).toEqual([null, null, null]);
    // The put-back also stamps the quiet fall-off's hold (it is news: 72 quiet hours from now).
    expect(back.metadata).toEqual({ dedupeKey: `stale-visit:${visit.id}`, scheduled_service_id: visit.id, quietHoldFrom: expect.any(String) });
    const kept = await get(final.id);
    expect(kept.read_at).toEqual(old);
    expect(kept.done_at).toEqual(old);
    expect(kept.metadata.retired).toMatchObject({ by: 'alert-relevance' });
    const read = await get(readByPerson.id);
    expect(read.read_at).toEqual(personRead);
    expect([read.done_at, read.done_by, read.resolution]).toEqual([null, null, null]);
    expect(read.metadata.retired).toBeUndefined();
    const theirReopen = await get(reopenedByPerson.id);
    expect(theirReopen.done_at).toBeNull();
    expect(theirReopen.read_at).toEqual(recent);
    expect(theirReopen.metadata.retired).toMatchObject({ by: 'alert-relevance' });

    // Moved on again: the next sweep retires the bell once more.
    await db('scheduled_services').where({ id: visit.id }).update({ status: 'completed' });
    await relevance.runAdminAlertRelevanceSweep({ now: new Date() });
    const again = await get(reopened.id);
    expect(again.read_at).toBeInstanceOf(Date);
    expect(again.done_at).toBeInstanceOf(Date);
    expect([again.done_by, again.resolution]).toEqual(['relevance', 'Visit is no longer in progress']);
    expect(again.metadata.retired).toMatchObject({ by: 'alert-relevance', reason: 'Visit is no longer in progress' });
  });

  test('a new-lead bell is judged only by what happened after it: an earlier estimate, a conversion or a booking that never ran does not count, a live booking does', async () => {
    const now = new Date();
    const bellAt = new Date(now.getTime() - 2 * 60 * 60 * 1000);
    const customer = await insert('customers', { first_name: 'Lead', phone: '+15555557002' });
    const estimate = await insert('estimates', { status: 'sent', customer_id: customer.id, sent_at: new Date(bellAt.getTime() - DAY) });
    // Converted by a booking after the bell — that visit was then a no-show (below).
    const lead = await insert('leads', { first_name: 'Lead', phone: '+15555557002', status: 'estimate_sent', customer_id: customer.id, estimate_id: estimate.id,
      converted_at: new Date(bellAt.getTime() + 60 * 60 * 1000) });
    const leadBell = await bell({ category: 'new_lead', link: `/admin/leads?lead=${lead.id}`, created_at: bellAt,
      metadata: { triggerKey: 'new_lead', payload: { leadId: lead.id } } });
    const booked = (status) => insert('scheduled_services', { customer_id: customer.id, scheduled_date: etDateString(new Date(now.getTime() + 7 * DAY)),
      service_type: 'General Pest Control', status, created_at: new Date(bellAt.getTime() + 60 * 60 * 1000) });

    // A status and an estimate from before the bell, a conversion after it, and the visit booked after it a no-show: still relevant.
    await booked('no_show');
    await relevance.runAdminAlertRelevanceSweep({ now });
    const open = await get(leadBell.id);
    expect([open.read_at, open.done_at]).toEqual([null, null]);
    // A live visit booked after the bell: moved on.
    await booked('confirmed');
    await relevance.runAdminAlertRelevanceSweep({ now });
    const retired = await get(leadBell.id);
    expect(retired.read_at).toBeInstanceOf(Date);
    expect(retired.done_at).toBeInstanceOf(Date);
    expect(retired.metadata.retired).toMatchObject({ by: 'alert-relevance', reason: 'A visit was booked' });
  });

  test('a "called back, we still owe" bell closes when En route is pressed after it that day, for that customer only (owner 2026-12-27)', async () => {
    // Noon Eastern yesterday, so "the same day" never crosses midnight.
    const bellAt = new Date(`${etDateString(new Date(Date.now() - DAY))}T17:00:00Z`);
    const mins = (m) => new Date(bellAt.getTime() + m * 60 * 1000);
    const cases = { after: [mins(5), 'relevance'], before: [mins(-5), null], nextDay: [mins(24 * 60), null] };
    const rows = {};
    for (const [i, [name, [enRouteAt]]] of Object.entries(cases).entries()) {
      const phone = `+1555555710${i}`;
      const customer = await insert('customers', { first_name: name, phone });
      await insert('scheduled_services', { customer_id: customer.id, scheduled_date: etDateString(enRouteAt), service_type: 'General Pest Control', status: 'confirmed', created_at: mins(-DAY / 60000), en_route_at: enRouteAt });
      rows[name] = await bell({ category: 'missed_call', created_at: bellAt, metadata: { triggerKey: 'promise_chaser', dedupeKey: `promise_chaser:${name}:0:x`, payload: { customerId: customer.id, phone } } });
    }
    await relevance.runAdminAlertRelevanceSweep({ now: new Date() });
    for (const [name, [, doneBy]] of Object.entries(cases)) expect([name, (await get(rows[name].id)).done_by]).toEqual([name, doneBy]);
  });

  test('an add-a-service portal chat bell closes on a real handoff to its customer after the bell, never on sent_at alone, an earlier delivery or another customer\'s estimate (owner 2026-10-03)', async () => {
    const now = new Date();
    const bellAt = new Date(now.getTime() - 3 * 60 * 60 * 1000);
    const after = new Date(bellAt.getTime() + 60 * 60 * 1000);
    const before = new Date(bellAt.getTime() - DAY);
    const delivered = (at) => JSON.stringify({ deliveryState: { firstDeliveredAt: at.toISOString(), lastDeliveredAt: at.toISOString() } });
    const customer = await insert('customers', { first_name: 'Chat', phone: '+15555557004' });
    const other = await insert('customers', { first_name: 'Other', phone: '+15555557005' });
    const chat = (topic, key) => bell({ category: 'alert', created_at: bellAt,
      metadata: { dedupeKey: `portal-chat-escalation:${key}`, customerId: customer.id, topic } });
    const asked = await chat('add_service', `${customer.id}:a`);
    const cancel = await chat('cancellation', `${customer.id}:b`);
    // A suppressed send (sent_at stamped, nothing delivered), a delivery from
    // before the question, and another customer's delivery: still open.
    await insert('estimates', { status: 'sent', customer_id: customer.id, sent_at: after });
    await insert('estimates', { status: 'sent', customer_id: customer.id, sent_at: before, estimate_data: delivered(before) });
    await insert('estimates', { status: 'sent', customer_id: other.id, sent_at: after, estimate_data: delivered(after) });
    await relevance.runAdminAlertRelevanceSweep({ now });
    expect((await get(asked.id)).done_at).toBeNull();
    // Delivered after the question with sent_at still null (accepted during
    // its first send): the handoff witness, so the bell closes. The
    // cancellation bell for the same customer is never judged.
    await insert('estimates', { status: 'accepted', customer_id: customer.id, estimate_data: delivered(after) });
    await relevance.runAdminAlertRelevanceSweep({ now });
    const closed = await get(asked.id);
    expect([closed.done_by, closed.resolution]).toEqual(['relevance', 'Estimate was sent']);
    expect((await get(cancel.id)).done_at).toBeNull();
  });

  test('a repeat-form alert closes on a real handoff to its customer after its latest form, never on a suppressed send (sent_at alone)', async () => {
    const now = new Date();
    const bellAt = new Date(now.getTime() - 3 * 60 * 60 * 1000);
    const after = new Date(bellAt.getTime() + 60 * 60 * 1000);
    const delivered = (at) => JSON.stringify({ deliveryState: { firstDeliveredAt: at.toISOString(), lastDeliveredAt: at.toISOString() } });
    const customer = await insert('customers', { first_name: 'Repeat', phone: '+15555557006' });
    const lead = await insert('leads', { first_name: 'Repeat', phone: '+15555557006', status: 'new', customer_id: customer.id });
    const alert = await bell({ category: 'lead', link: `/admin/leads?lead=${lead.id}`, created_at: bellAt,
      metadata: { dedupeKey: `lead-repeat-form:${customer.id}`, customerId: customer.id, leadId: lead.id, source: 'lead_repeat_form' } });
    // A suppressed send after the form (sent_at stamped, nothing delivered): still open.
    await insert('estimates', { status: 'sent', customer_id: customer.id, sent_at: after });
    await relevance.runAdminAlertRelevanceSweep({ now });
    expect((await get(alert.id)).done_at).toBeNull();
    // A real delivery after the form closes it.
    await insert('estimates', { status: 'sent', customer_id: customer.id, sent_at: after, estimate_data: delivered(after) });
    await relevance.runAdminAlertRelevanceSweep({ now });
    const closed = await get(alert.id);
    expect([closed.done_by, closed.resolution]).toEqual(['relevance', 'Estimate was sent']);
  });

  test('an estimator call bell closes on a real handoff or a live booking after the CALL STARTED (even before the bell), never on sent_at alone, a quote from before the call or another customer\'s; a text-origin bell is left; it comes back when the witness goes (owner 2026-11-09)', async () => {
    const now = new Date();
    const hour = 60 * 60 * 1000;
    const callAt = new Date(now.getTime() - 3 * hour);
    const quoteAt = new Date(callAt.getTime() + 10 * 60 * 1000);
    const bellAt = new Date(callAt.getTime() + 20 * 60 * 1000);
    const delivered = (at) => JSON.stringify({ deliveryState: { firstDeliveredAt: at.toISOString(), lastDeliveredAt: at.toISOString() } });
    const customer = await insert('customers', { first_name: 'Callquote', phone: '+15555557021' });
    const other = await insert('customers', { first_name: 'Elsewhere', phone: '+15555557022' });
    let n = 0;
    const call = (who, over = {}) => {
      n += 1;
      const sid = `CAQ${String(Date.now()).slice(-8)}${n}${Math.random().toString(36).slice(2, 10)}`;
      return insert('call_log', { direction: 'inbound', from_phone: '+15555557021', to_phone: '+19415550100', customer_id: who?.id || null, status: 'completed',
        twilio_call_sid: sid, created_at: callAt, ...over }).then((row) => ({ row, sid }));
    };
    const callBell = (sid, over = {}) => bell({ category: 'lead', created_at: bellAt, link: '/admin/leads',
      metadata: { callSid: sid, estimator_engine: true, quote_promised: true, lane: 'residential', promise: true, ...over } });
    const verdicts = async (...bells) => {
      await relevance.runAdminAlertRelevanceSweep({ now });
      return Promise.all(bells.map((b) => get(b.id)));
    };

    const quoted = await call(customer);
    const suppressed = await call(customer);
    const earlier = await call(customer);
    const stranger = await call(other);
    const noCall = await callBell(`CAQ-no-call-${Math.random().toString(36).slice(2, 10)}`);
    const quotedBell = await callBell(quoted.sid);
    const suppressedBell = await callBell(suppressed.sid);
    const textBell = await bell({ category: 'lead', created_at: bellAt, link: '/admin/leads',
      metadata: { smsThreadKey: `sms-thread:${customer.id}`, estimator_engine: true, quote_promised: true } });
    // Another customer's call (their own quote, below, is theirs), and a call whose customer has only a pre-call delivery.
    const strangerBell = await callBell(stranger.sid);
    const earlierBell = await callBell(earlier.sid);

    // sent_at alone (a suppressed send) and a delivery from before the call: still open. Another customer's quote too.
    await insert('estimates', { status: 'sent', customer_id: customer.id, sent_at: quoteAt });
    await insert('estimates', { status: 'sent', customer_id: customer.id, sent_at: new Date(callAt.getTime() - hour), estimate_data: delivered(new Date(callAt.getTime() - hour)) });
    // (The other customer's delivered quote is theirs: it closes the other customer's bell, below.)
    await insert('estimates', { status: 'sent', customer_id: other.id, sent_at: quoteAt, estimate_data: delivered(quoteAt) });
    let rows = await verdicts(noCall, quotedBell, suppressedBell, textBell, strangerBell, earlierBell);
    expect(rows.map((r) => r.done_at != null)).toEqual([false, false, false, false, true, false]);
    expect([rows[4].done_by, rows[4].resolution]).toEqual(['relevance', 'Estimate was sent']);

    // A real delivery after the call started, written before the bell: closes the first customer's bells (same call
    // start rule), and the call-less and text-origin bells stay open.
    const delivery = await insert('estimates', { status: 'sent', customer_id: customer.id, sent_at: quoteAt, estimate_data: delivered(quoteAt) });
    rows = await verdicts(noCall, quotedBell, suppressedBell, textBell, earlierBell);
    expect(rows.map((r) => r.done_at != null)).toEqual([false, true, true, false, true]);
    expect(rows[1].resolution).toBe('Estimate was sent');

    // The witness goes (the delivery is wiped): the bells come back unread.
    await db('estimates').where({ id: delivery.id }).update({ estimate_data: JSON.stringify({}) });
    rows = await verdicts(quotedBell, suppressedBell);
    expect(rows.map((r) => [r.done_at, r.metadata.retired])).toEqual([[null, undefined], [null, undefined]]);

    // A live top-level visit booked after the call started closes it; a cancelled one does not.
    const visitCustomer = await insert('customers', { first_name: 'Visitquote', phone: '+15555557023' });
    const visitCall = await call(visitCustomer);
    const visitBell = await callBell(visitCall.sid);
    const bookedDay = etDateString(new Date(now.getTime() + 3 * DAY));
    const visit = await insert('scheduled_services', { customer_id: visitCustomer.id, scheduled_date: bookedDay, service_type: 'General Pest Control', status: 'cancelled', created_at: quoteAt });
    expect((await verdicts(visitBell))[0].done_at).toBeNull();
    await db('scheduled_services').where({ id: visit.id }).update({ status: 'confirmed' });
    const [closedByVisit] = await verdicts(visitBell);
    expect([closedByVisit.done_by, closedByVisit.resolution]).toEqual(['relevance', 'A visit was booked']);
  });

  // Alert audit 2026-12-30: three kinds nothing ever closed.
  test('closes a quote bell kept in the Activity list, the accept that asked for nothing, and a reschedule-page alert; each waits for its own proof', async () => {
    const now = new Date();
    const at = (hours) => new Date(now.getTime() - hours * 60 * 60 * 1000);
    const tag = Math.random().toString(36).slice(2, 10);
    const delivered = JSON.stringify({ deliveryState: { firstDeliveredAt: at(40).toISOString(), lastDeliveredAt: at(40).toISOString() } });
    const day = etDateString(new Date(now.getTime() + 3 * DAY));
    const sweep = async (...rows) => { await relevance.runAdminAlertRelevanceSweep({ now }); return Promise.all(rows.map(async (row) => (await get(row.id)).resolution)); };

    const customer = await insert('customers', { first_name: 'Clearing', phone: '+15555557031' });
    const callBell = async (sid, extra) => {
      await insert('call_log', { direction: 'inbound', from_phone: customer.phone, to_phone: '+15555550100', customer_id: customer.id, status: 'completed', twilio_call_sid: sid, created_at: at(48) });
      return bell({ category: 'lead', created_at: at(47), link: '/admin/leads', metadata: { callSid: sid, estimator_engine: true, quote_promised: true, feed: 'activity', ...extra } });
    };
    const quote = await callBell(`CACLR${tag}`, {});
    // Another class in the Activity list is still left alone.
    const otherActivity = await bell({ category: 'alert', created_at: at(47), metadata: { feed: 'activity', dedupeKey: `portal-chat-escalation:${customer.id}`, topic: 'add_service', customerId: customer.id } });
    expect(await sweep(quote, otherActivity)).toEqual([null, null]);
    await insert('estimates', { status: 'sent', customer_id: customer.id, sent_at: at(40), estimate_data: delivered });
    expect(await sweep(quote, otherActivity)).toEqual(['Estimate was sent', null]);

    const mover = await insert('customers', { first_name: 'Mover', phone: '+15555557032' });
    const visit = (status) => insert('scheduled_services', { customer_id: mover.id, scheduled_date: day, service_type: 'Lawn Care', status, created_at: at(90) });
    const pageBell = (kind, visitId) => bell({ category: 'ops_digest', created_at: at(20), metadata: { ownerAlert: kind, dedupeKey: `owner-alert:${kind}:${visitId}`, subject: { type: 'visit', id: visitId }, customerId: mover.id } });
    const [cancelled, moved, waiting] = [await visit('confirmed'), await visit('confirmed'), await visit('confirmed')];
    const skipped = await pageBell('reschedule-request', (await visit('skipped')).id);
    const bells = [skipped, await pageBell('reschedule-request', cancelled.id), await pageBell('reschedule-left', moved.id), await pageBell('reschedule-request', waiting.id)];
    const before = etDateString(new Date(now.getTime() + 2 * DAY));
    const move = (id, initiated_by, original_date = before, notes = null) => db('reschedule_log').insert({ scheduled_service_id: id, customer_id: mover.id, original_date, new_date: day, initiated_by, notes, created_at: at(10) });
    // The overnight planner's move answers nobody, and a new technician on the same slot is no move.
    await move(waiting.id, 'auto_dispatch');
    await move(waiting.id, 'admin', day);
    // Nor is a rain-out's placeholder day while the customer picks one.
    await move(waiting.id, 'admin', before, 'customer_pick');
    try {
      expect(await sweep(...bells)).toEqual([null, null, null, null]);
      await db('scheduled_services').where({ id: cancelled.id }).update({ status: 'cancelled' });
      await move(moved.id, 'sms_offer_ai');
      expect(await sweep(...bells)).toEqual([null, 'Visit is cancelled', 'Visit was moved', null]);
    } finally {
      await db('reschedule_log').whereIn('scheduled_service_id', [cancelled.id, moved.id, waiting.id]).del();
    }

    const accepter = await insert('customers', { first_name: 'Accepter', phone: '+15555557033' });
    const estimate = await insert('estimates', { status: 'accepted', customer_id: accepter.id, accepted_at: at(48), sent_at: at(60) });
    const accepted = (created_at) => bell({ category: 'estimate', created_at, metadata: { triggerKey: 'estimate_accepted', doneWhen: 'already_done', estimateId: estimate.id, customerId: accepter.id } });
    const [old, today] = [await accepted(at(47)), await accepted(at(12))];
    expect(await sweep(old, today)).toEqual([null, null]);
    await insert('scheduled_services', { customer_id: accepter.id, source_estimate_id: estimate.id, scheduled_date: day, service_type: 'General Pest Control', status: 'confirmed', created_at: at(46) });
    expect(await sweep(old, today)).toEqual(['Nothing is left to schedule', null]);
    // The customer leaving does not cut the day short: an overnight accept still gets its 8 AM banner.
    await db('customers').where({ id: accepter.id }).update({ active: false, pipeline_stage: 'churned' });
    expect(await sweep(today)).toEqual([null]);
  });

  test('an estimator call bell with no call customer and no lead of its own follows the lead the call is stamped with (metadata lead_id or relay_lead_id) or that carries the call\'s sid; a deleted one leaves it open', async () => {
    const now = new Date();
    const hour = 60 * 60 * 1000;
    const callAt = new Date(now.getTime() - 3 * hour);
    const quoteAt = new Date(callAt.getTime() + 10 * 60 * 1000);
    const bellAt = new Date(callAt.getTime() + 20 * 60 * 1000);
    const delivered = JSON.stringify({ deliveryState: { firstDeliveredAt: quoteAt.toISOString(), lastDeliveredAt: quoteAt.toISOString() } });
    const stamped = async (stampKey, label, phone) => {
      const customer = await insert('customers', { first_name: label, phone });
      const sid = `CAL${String(Date.now()).slice(-8)}${Math.random().toString(36).slice(2, 10)}`;
      // stampKey null: no stamp on the call; the lead carries the call's sid instead.
      const lead = await insert('leads', { first_name: label, phone, status: 'new', customer_id: customer.id, ...(stampKey ? {} : { twilio_call_sid: sid }) });
      await insert('call_log', { direction: 'inbound', from_phone: phone, to_phone: '+19415550100', customer_id: null, status: 'completed',
        twilio_call_sid: sid, created_at: callAt, metadata: JSON.stringify(stampKey ? { [stampKey]: lead.id } : {}) });
      const callBell = await bell({ category: 'lead', created_at: bellAt, link: '/admin/estimates?estimateId=00000000-0000-4000-8000-000000000533',
        metadata: { callSid: sid, estimator_engine: true, quote_promised: true, lane: 'residential', promise: true } });
      return { customer, lead, callBell };
    };
    const viaLeadId = await stamped('lead_id', 'Stampone', '+15555557031');
    const viaRelay = await stamped('relay_lead_id', 'Stamprelay', '+15555557032');
    const deleted = await stamped('lead_id', 'Stampgone', '+15555557033');
    await db('leads').where({ id: deleted.lead.id }).update({ deleted_at: now });
    const viaSid = await stamped(null, 'Sidlinked', '+15555557034');
    // Two live leads on one sid: the sid adds no customer (resolveLeadLinkage's rule), the bell stays open.
    const twice = await stamped(null, 'Sidtwice', '+15555557035');
    const sidOf = (await db('leads').where({ id: twice.lead.id }).first()).twilio_call_sid;
    await insert('leads', { first_name: 'Sidtwin', phone: '+15555557036', status: 'new', twilio_call_sid: sidOf });
    for (const who of [viaLeadId, viaRelay, deleted, viaSid, twice]) {
      await insert('estimates', { status: 'sent', customer_id: who.customer.id, sent_at: quoteAt, estimate_data: delivered });
    }
    await relevance.runAdminAlertRelevanceSweep({ now });
    const [a, b, c, d, e] = await Promise.all([viaLeadId, viaRelay, deleted, viaSid, twice].map((w) => get(w.callBell.id)));
    expect([a.done_at != null, b.done_at != null, c.done_at != null, d.done_at != null, e.done_at != null]).toEqual([true, true, false, true, false]);
    expect([a.done_by, a.resolution]).toEqual(['relevance', 'Estimate was sent']);
  });

  test('a quote sent to the lead\'s customer after the bell keeps its bell retired when a newer draft takes over the lead\'s estimate pointer', async () => {
    const now = new Date();
    const bellAt = new Date(now.getTime() - 3 * 60 * 60 * 1000);
    const customer = await insert('customers', { first_name: 'Quoted', phone: '+15555557003' });
    const sent = await insert('estimates', { status: 'sent', customer_id: customer.id, sent_at: new Date(bellAt.getTime() + 60 * 60 * 1000) });
    const lead = await insert('leads', { first_name: 'Quoted', phone: '+15555557003', status: 'new', customer_id: customer.id, estimate_id: sent.id });
    const leadBell = await bell({ category: 'new_lead', link: `/admin/leads?lead=${lead.id}`, created_at: bellAt,
      metadata: { triggerKey: 'new_lead', payload: { leadId: lead.id } } });
    await relevance.runAdminAlertRelevanceSweep({ now });
    const retired = await get(leadBell.id);
    expect(retired.metadata.retired).toMatchObject({ reason: 'Estimate was sent' });
    // A newer draft takes over leads.estimate_id; the next run's re-arm pass keeps the retirement.
    const draft = await insert('estimates', { status: 'draft', customer_id: customer.id });
    await db('leads').where({ id: lead.id }).update({ estimate_id: draft.id });
    await relevance.runAdminAlertRelevanceSweep({ now: new Date() });
    const kept = await get(leadBell.id);
    expect([kept.read_at, kept.done_at]).toEqual([retired.read_at, retired.done_at]);
  });
  // ---- customer-contact classes -------------------
  describe('customer-contact classes', () => {
    const BIZ = '+15555559000';
    let n = 0;
    const sid = (prefix) => `${prefix}${String(Date.now()).slice(-8)}${String((n += 1)).padStart(6, '0')}`;
    const mins = (base, m) => new Date(base.getTime() + m * 60 * 1000);
    const sweep = (now = new Date()) => relevance.runAdminAlertRelevanceSweep({ now });
    const customerWith = (phone, extra = {}) => insert('customers', { first_name: 'Contact', phone, ...extra });
    // An inbound text and the bell that rang for it (a known sender's shared thread row, or an unknown sender's per-text row).
    const text = async ({ customer = null, phone, at, body = 'Can you come out on Tuesday?', known = true }) => {
      const messageSid = sid('SMI');
      await insert('sms_log', { direction: 'inbound', from_phone: phone, to_phone: BIZ, customer_id: customer?.id || null, message_body: body,
        message_type: 'customer_reply', status: 'received', twilio_sid: messageSid, created_at: at });
      const row = await bell({ category: 'inbound_sms', created_at: mins(at, 1),
        link: known && customer ? `/admin/communications?thread=${customer.id}&message=${messageSid}` : `/admin/communications?message=${messageSid}`,
        metadata: { triggerKey: 'sms_reply', ...(known && customer ? { dedupeKey: `sms-thread:${customer.id}` } : { dedupeKey: `sms-reply:${messageSid}` }),
          payload: { twilioSid: messageSid, threadId: known && customer ? customer.id : null } } });
      return { messageSid, row };
    };
    const staffText = (customer, phone, at, over = {}) => insert('sms_log', { direction: 'outbound', from_phone: BIZ, to_phone: phone, customer_id: customer?.id || null,
      message_body: 'Yes, Tuesday works.', message_type: 'manual', status: 'delivered', twilio_sid: sid('SMO'), metadata: JSON.stringify({ human_authored: true }), created_at: at, ...over });
    const staffCall = (customer, phone, at, over = {}) => insert('call_log', { direction: 'outbound', from_phone: BIZ, to_phone: phone, customer_id: customer?.id || null,
      status: 'completed', source: 'admin-click', duration_seconds: 180, v2_extraction_status: 'valid', ai_extraction_enriched: JSON.stringify({ meta: { is_voicemail: 'false' } }),
      twilio_call_sid: sid('CAO'), created_at: at, ...over });

    test('a text a person answered is closed with the reason', async () => {
      const t0 = mins(new Date(), -120);
      const customer = await customerWith('+15555558002');
      const { row } = await text({ customer, phone: customer.phone, at: t0 });
      await staffText(customer, customer.phone, mins(t0, 5));
      await sweep();
      const closed = await get(row.id);
      expect([closed.done_by, closed.resolution]).toEqual(['relevance', 'Answered by text']);
      expect(closed.read_at).toBeInstanceOf(Date);
      expect(closed.metadata.retired).toMatchObject({ by: 'alert-relevance', reason: 'Answered by text' });
    });

    test('a text whose every request has its own follow-up alert is closed; one with a second question stays', async () => {
      const t0 = mins(new Date(), -180);
      const asked = async (phone, { earlier = null, second = false, reply = null, before = 'Your visit is tomorrow, between 1:00 PM and 3:00 PM.', otherLine = null } = {}) => {
        const customer = await customerWith(phone);
        await staffText(customer, phone, mins(t0, -45), { message_body: before, message_type: 'appointment_reminder', metadata: null });
        if (earlier) await insert('sms_log', { direction: 'inbound', from_phone: phone, to_phone: BIZ, customer_id: customer.id, message_body: earlier,
          message_type: 'customer_reply', status: 'received', twilio_sid: sid('SMI'), created_at: mins(t0, -30) });
        if (otherLine) await staffText(customer, phone, mins(t0, otherLine), { from_phone: '+15555559001', message_body: 'Your visit is tomorrow.' });
        if (reply) await staffText(customer, phone, mins(t0, -20), { status: reply });
        const { messageSid, row } = await text({ customer, phone, at: t0, body: 'Hey can we schedule the visit' });
        const source = await db('sms_log').where({ twilio_sid: messageSid }).first('id');
        const ask = async (key) => (await db('call_commitments').insert({ sms_log_id: source.id, commitment_key: `waves:${key}:test`, party: 'waves', kind: 'other', status: 'open',
          description: key, due_at: mins(t0, 60), sms_context: JSON.stringify({ basis: 'request', customer_id: customer.id }) }).returning('id'))[0];
        const first = await ask('schedule');
        const bill = second && await ask('bill');
        return { row, first, bill };
      };
      const followUp = (promise) => bell({ category: 'schedule', metadata: { triggerKey: 'sms_operational_followup', commitment_ids: [promise.id] } });
      const plain = await asked('+15555558031', { earlier: 'Ok' });
      const older = await asked('+15555558032', { earlier: 'Is my bill right?' });
      const failed = await asked('+15555558034', { earlier: 'Is my bill right?', reply: 'undelivered' });
      const answered = await asked('+15555558035', { earlier: 'Is my bill right?', reply: 'delivered' });
      const timeYes = await asked('+15555558036', { earlier: 'Ok', before: 'Does Friday at 9 work?' });
      const askedElsewhere = await asked('+15555558039', { earlier: 'Ok', before: 'Does Friday at 9 work?', otherLine: -35 });
      const answeredElsewhere = await asked('+15555558040', { earlier: 'Is my bill right?', otherLine: -20 });
      const two = await asked('+15555558033', { second: true });
      const partly = await asked('+15555558037', { second: true });
      const settled = await asked('+15555558038');
      await db('call_commitments').whereIn('id', [partly.bill.id, settled.first.id]).update({ status: 'fulfilled' });
      await sweep();
      expect((await get(plain.row.id)).done_at).toBeNull(); // nothing has rung for the request yet
      const [own] = [await followUp(plain.first), await followUp(older.first), await followUp(two.first), await followUp(failed.first), await followUp(answered.first), await followUp(timeYes.first), await followUp(partly.first), await followUp(askedElsewhere.first), await followUp(answeredElsewhere.first)];
      await sweep();
      expect(await get(plain.row.id)).toMatchObject({ done_by: 'relevance', resolution: 'Its follow-up has its own alert' });
      expect((await get(own.id)).done_at).toBeNull();
      expect((await get(older.row.id)).done_at).toBeNull();
      expect((await get(two.row.id)).done_at).toBeNull();
      expect((await get(partly.row.id)).resolution).toBe('Its follow-up has its own alert'); // the bill part is settled and off the list
      expect((await get(settled.row.id)).resolution).not.toBe('Its follow-up has its own alert'); // no follow-up ever rang
      expect((await get(failed.row.id)).done_at).toBeNull(); // our answer to the bill question never reached them
      expect((await get(timeYes.row.id)).done_at).toBeNull(); // their yes to a time still wants booking
      for (const { row } of [askedElsewhere, answeredElsewhere]) expect((await get(row.id)).done_at).toBeNull(); // our text went out on another line
      expect((await get(answered.row.id)).done_at).not.toBeNull();
      // A person puts one back: the follow-up that closed it does not close it again.
      const { token } = await db('notifications').where({ id: answered.row.id }).first(db.raw('done_at::text as token'));
      await require('../services/notification-service').reopenAdminDone(answered.row.id, { expectedDoneAt: token });
      expect((await get(answered.row.id)).done_at).toBeNull();
      await sweep();
      expect((await get(answered.row.id)).done_at).toBeNull();
      // Handled there: the text's alert does not come back.
      await db('notifications').where({ id: own.id }).update({ done_at: new Date(), done_by: 'claude' });
      await sweep();
      expect((await get(plain.row.id)).done_at).not.toBeNull();
    });

    test('our text only promised to take them off the schedule: the alert stays until the calendar shows it (owner 2026-12-27)', async () => {
      const t0 = mins(new Date(), -120);
      const customer = await customerWith('+15555558002');
      const { row } = await text({ customer, phone: customer.phone, at: t0, body: 'Please skip tomorrow.' });
      const sent = await staffText(customer, customer.phone, mins(t0, 5), { message_body: "No problem, I'll pull you off the schedule for tomorrow.", operational_analysis: JSON.stringify({ version: 'test' }) });
      const [promise] = await db('call_commitments').insert({ sms_log_id: sent.id, commitment_key: 'waves:other:test', party: 'waves', kind: 'other', status: 'open',
        description: 'pull you off the schedule for tomorrow', due_at: mins(new Date(), 60),
        sms_context: JSON.stringify({ basis: 'promise', customer_id: customer.id, calendar: { type: 'remove', day: '2026-12-28' } }) }).returning('id'); // goes with its text
      await sweep();
      expect((await get(row.id)).done_at).toBeNull();
      await db('call_commitments').where({ id: promise.id }).update({ status: 'fulfilled' });
      await sweep();
      expect(await get(row.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered by text' });
    });

    test('their "See you then!" after our promise does not close the alert before the calendar shows it (owner 2026-12-27)', async () => {
      const t0 = mins(new Date(), -60);
      const customer = await customerWith('+15555558077');
      const sent = await staffText(customer, customer.phone, t0, { message_body: "We'll be there at 9 a.m.", operational_analysis: JSON.stringify({ version: 'test' }) });
      const [promise] = await db('call_commitments').insert({ sms_log_id: sent.id, commitment_key: 'waves:other:test', party: 'waves', kind: 'other', status: 'open',
        description: 'be there at 9 a.m.', due_at: mins(t0, 120),
        sms_context: JSON.stringify({ basis: 'promise', customer_id: customer.id, calendar: { type: 'visit', day: '2026-12-28' } }) }).returning('id');
      const { row } = await text({ customer, phone: customer.phone, at: mins(t0, 5), body: "We'll see you then!" });
      await sweep();
      expect((await get(row.id)).done_at).toBeNull();
      await db('call_commitments').where({ id: promise.id }).update({ status: 'fulfilled' });
      await sweep();
      expect(await get(row.id)).toMatchObject({ done_by: 'relevance' });
    });

    test('one alert per call: the next step closes once a lead alert for that call, or the same customer\'s next call, has one (owner 2026-12-27)', async () => {
      const t0 = mins(new Date(), -120);
      const customer = await customerWith('+15555558002');
      const step = async (at) => {
        const callSid = sid('CAN');
        const call = await insert('call_log', { direction: 'inbound', from_phone: customer.phone, to_phone: BIZ, status: 'completed', twilio_call_sid: callSid, customer_id: customer.id, created_at: at });
        return { call, row: await bell({ category: 'live_call_next_step', created_at: mins(at, 5), metadata: { dedupeKey: `live-call-next-step:${callSid}`, callSid, customerId: customer.id } }) };
      };
      const first = await step(t0);
      const later = await step(mins(t0, 90));
      await sweep();
      expect([(await get(first.row.id)).done_at, (await get(later.row.id)).done_at]).toEqual([null, null]); // over an hour apart
      const second = await step(mins(t0, 30));
      await sweep();
      expect(await get(first.row.id)).toMatchObject({ done_by: 'relevance', resolution: 'Covered by a newer alert for this customer' });
      expect((await get(later.row.id)).done_at).toBeNull();
      // Neither the activity log nor an FYI asks anybody for anything.
      await bell({ category: 'lead', created_at: mins(t0, 98), metadata: { feed: 'activity', payload: { callLogId: later.call.id } } });
      await bell({ category: 'new_lead', created_at: mins(t0, 99), metadata: { severity: 'fyi', payload: { callLogId: later.call.id } } });
      await sweep();
      expect((await get(later.row.id)).done_at).toBeNull();
      await bell({ category: 'voicemail_callback', created_at: mins(t0, 100), metadata: { callLogId: later.call.id } });
      await sweep();
      expect((await get(later.row.id)).resolution).toBe('Covered by a newer alert for this customer');
      expect(second.row.id).toBeTruthy();
    });

    test('a promised quote: an older link accepted since, or a resend held back, is not it; a real delivery is (owner 2026-12-27)', async () => {
      const t0 = mins(new Date(), -120);
      const customer = await customerWith('+15555558078');
      const { row } = await text({ customer, phone: customer.phone, at: t0, body: 'Can you send me a lawn quote?' });
      const sent = await staffText(customer, customer.phone, mins(t0, 5), { message_body: "I'll send that quote over.", operational_analysis: JSON.stringify({ version: 'test' }) });
      await db('call_commitments').insert({ sms_log_id: sent.id, commitment_key: 'waves:send_estimate:test', party: 'waves', kind: 'send_estimate', status: 'open',
        description: 'send the quote', sms_context: JSON.stringify({ basis: 'promise', customer_id: customer.id }) });
      const stamp = (at) => JSON.stringify({ deliveryState: { firstDeliveredAt: mins(t0, -600).toISOString(), lastDeliveredAt: at.toISOString() } });
      const quote = await insert('estimates', { status: 'accepted', customer_id: customer.id, sent_at: mins(t0, 20), accepted_at: mins(t0, 30), estimate_data: stamp(mins(t0, -600)) });
      await sweep();
      expect((await get(row.id)).done_at).toBeNull();
      await db('estimates').where({ id: quote.id }).update({ estimate_data: stamp(mins(t0, 40)) });
      await sweep();
      expect(await get(row.id)).toMatchObject({ done_by: 'relevance' });
    });

    test('a live-call upset alert closes when the call ends (owner 2026-12-27)', async () => {
      const callSid = sid('CAU');
      const call = await insert('call_log', { direction: 'inbound', from_phone: '+15555558002', to_phone: BIZ, status: 'in-progress', twilio_call_sid: callSid });
      const row = await bell({ category: 'live_call_upset', metadata: { dedupeKey: `live-call-upset:${callSid}` } });
      await sweep();
      expect((await get(row.id)).done_at).toBeNull();
      await db('call_log').where({ id: call.id }).update({ status: 'completed' });
      await sweep();
      expect(await get(row.id)).toMatchObject({ done_by: 'relevance', resolution: 'The call ended' });
    });

    test('Undo on a text somebody answered: the same answer never closes it again, the next one does (owner 2026-12-24)', async () => {
      const NotificationService = require('../services/notification-service');
      const t0 = mins(new Date(), -120);
      const customer = await customerWith('+15555558002');
      const { row } = await text({ customer, phone: customer.phone, at: t0 });
      await staffText(customer, customer.phone, mins(t0, 5));
      await sweep();
      const { token } = await db('notifications').where({ id: row.id }).first(db.raw('done_at::text AS token'));
      expect(await NotificationService.reopenAdminDone(row.id, { expectedDoneAt: token })).toBe('reopened');
      await sweep();
      expect(await get(row.id)).toMatchObject({ done_at: null, read_at: null });
      await staffText(customer, customer.phone, mins(new Date(), 1));
      await sweep(mins(new Date(), 2));
      expect((await get(row.id)).done_by).toBe('relevance');
    });

    test.each([
      ['an estimate', 'Estimate was sent', (customer, at) => insert('estimates', { status: 'sent', customer_id: customer.id, sent_at: at,
        estimate_data: JSON.stringify({ deliveryState: { firstDeliveredAt: at.toISOString(), lastDeliveredAt: at.toISOString() } }) })],
      ['a visit booked by a person', null, (customer, at) => insert('scheduled_services', { customer_id: customer.id, scheduled_date: etDateString(new Date(Date.now() + 7 * DAY)),
        service_type: 'General Pest Control', status: 'confirmed', source_action: require('../services/sms-staff-action-answers').STAFF_VISIT_SOURCE_ACTIONS[0], created_at: at })],
    ])('Undo on a text answered by %s: that one never closes it again, a new one does', async (_name, resolution, answer) => {
      const NotificationService = require('../services/notification-service');
      const t0 = mins(new Date(), -120);
      const customer = await customerWith('+15555558002');
      const { row } = await text({ customer, phone: customer.phone, at: t0 });
      await answer(customer, mins(t0, 5));
      await sweep();
      const closed = await db('notifications').where({ id: row.id }).first('*', db.raw('done_at::text AS token'));
      expect(closed.done_by).toBe('relevance');
      if (resolution) expect(closed.resolution).toBe(resolution);
      // The visit's close is not one Undo offers; a person's Done on the same alert is.
      if (!closed.metadata.retired.undo) await db('notifications').where({ id: row.id }).update({ done_by: '00000000-0000-4000-8000-000000000001' });
      expect(await NotificationService.reopenAdminDone(row.id, { expectedDoneAt: closed.token })).toBe('reopened');
      await sweep();
      expect((await get(row.id)).done_at).toBeNull();
      await answer(customer, mins(new Date(), 1));
      await sweep(mins(new Date(), 2));
      expect(await get(row.id)).toMatchObject({ done_by: 'relevance', resolution: closed.resolution });
    });

    test('a text: answered by a person\'s text, by a person\'s call, or no reply needed (a courtesy text) closes it; an unanswered one, a reply from before the text and an automated text do not', async () => {
      const t0 = mins(new Date(), -240);
      const answeredBy = await customerWith('+15555558003');
      const calledBy = await customerWith('+15555558004');
      const courtesy = await customerWith('+15555558005');
      const unanswered = await customerWith('+15555558006');
      const earlierReply = await customerWith('+15555558007');
      const automated = await customerWith('+15555558008');
      const a = await text({ customer: answeredBy, phone: answeredBy.phone, at: t0 });
      const b = await text({ customer: calledBy, phone: calledBy.phone, at: t0 });
      // A courtesy text counts as one only after something we sent that asked nothing (the Messages reader's prior-context rule).
      await insert('sms_log', { direction: 'outbound', from_phone: BIZ, to_phone: courtesy.phone, customer_id: courtesy.id, message_body: 'Your visit is complete.',
        message_type: 'service_complete', status: 'delivered', twilio_sid: sid('SMO'), created_at: mins(t0, -60) });
      const c = await text({ customer: courtesy, phone: courtesy.phone, at: t0, body: 'Thank you!' });
      const d = await text({ customer: unanswered, phone: unanswered.phone, at: t0 });
      const e = await text({ customer: earlierReply, phone: earlierReply.phone, at: t0 });
      const f = await text({ customer: automated, phone: automated.phone, at: t0 });
      await staffText(answeredBy, answeredBy.phone, mins(t0, 10));
      await staffCall(calledBy, calledBy.phone, mins(t0, 10));
      await staffText(earlierReply, earlierReply.phone, mins(t0, -30));
      await staffText(automated, automated.phone, mins(t0, 10), { message_type: 'review_request', metadata: JSON.stringify({}) });
      await sweep();
      expect(await get(a.row.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered by text' });
      expect(await get(b.row.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered by a call' });
      expect(await get(c.row.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered, or no reply needed' });
      for (const open of [d, e, f]) expect((await get(open.row.id)).done_at).toBeNull();
    });

    test('a text from an unknown sender is never judged: whatever is sent to that number, its bell stays open', async () => {
      const t0 = mins(new Date(), -240);
      const phone = '+15555558009';
      const unknown = await text({ phone, at: t0, known: false });
      await staffText(null, phone, mins(t0, 10));
      await staffCall(null, phone, mins(t0, 12));
      await sweep();
      expect((await get(unknown.row.id)).done_at).toBeNull();
    });

    test('a tracking-line text from a number with no customer record (owner 2026-11-04, "D"): a person\'s text or call back to that number closes its row; an unanswered one and a reply from before the text keep theirs', async () => {
      const t0 = mins(new Date(), -240);
      // The new_lead row a text to a website line rings: no lead or customer behind it, and it names its text.
      const trackingText = async (phone) => {
        const messageSid = sid('SMT');
        await insert('sms_log', { direction: 'inbound', from_phone: phone, to_phone: BIZ, customer_id: null, message_body: 'Do you treat roaches?',
          message_type: 'domain_lead', status: 'received', twilio_sid: messageSid, created_at: t0 });
        return bell({ category: 'new_lead', created_at: mins(t0, 1), link: `/admin/communications?message=${messageSid}`,
          metadata: { triggerKey: 'new_lead', dedupeKey: `sms-tracking-thread:${messageSid}`, payload: { twilioSid: messageSid, name: 'Unknown sender', phone: `***${phone.slice(-4)}` } } });
      };
      const texted = await trackingText('+15555557301');
      const called = await trackingText('+15555557302');
      const unanswered = await trackingText('+15555557303');
      const earlier = await trackingText('+15555557304');
      await staffText(null, '+15555557301', mins(t0, 10));
      await staffCall(null, '+15555557302', mins(t0, 10));
      await staffText(null, '+15555557304', mins(t0, -30));
      await sweep();
      expect(await get(texted.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered by text' });
      expect(await get(called.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered by a call' });
      for (const open of [unanswered, earlier]) expect((await get(open.id)).done_at).toBeNull();

      // The sender's next text rewrites the closed row (the emitter's own refresh, sms-reply-alert-delivery.js
      // ringTrackingLineTextBell): it rings again, unread and open, and the sweep judges it from that text.
      const NotificationService = require('../services/notification-service');
      const textedMeta = (await get(texted.id)).metadata;
      const nextSid = sid('SMT');
      await insert('sms_log', { direction: 'inbound', from_phone: '+15555557301', to_phone: BIZ, customer_id: null, message_body: 'Also the garage?',
        message_type: 'domain_lead', status: 'received', twilio_sid: nextSid, created_at: mins(t0, 60) });
      const refreshed = await NotificationService.notifyAdmin('new_lead', '2 texts from wavespestcontrol.com', '“Also the garage?” — unknown sender ***7301', {
        link: `/admin/communications?message=${nextSid}`,
        metadata: { triggerKey: 'new_lead', payload: { twilioSid: nextSid, textCount: 1 } },
        dedupeKey: textedMeta.dedupeKey, refreshOnDedupe: true, bumpOnRefresh: true,
      });
      expect(refreshed.id).toBe(texted.id);
      const rung = await get(texted.id);
      expect([rung.read_at, rung.done_at, rung.done_by, rung.resolution]).toEqual([null, null, null, null]);
      expect(rung.metadata.retired).toBeUndefined();
      await sweep();
      expect((await get(texted.id)).done_at).toBeNull();
      await staffText(null, '+15555557301', mins(t0, 70));
      await sweep();
      expect(await get(texted.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered by text' });
    });

    test('a new text after a close rings the sender\'s thread bell again', async () => {
      const NotificationService = require('../services/notification-service');
      const t0 = mins(new Date(), -240);
      const customer = await customerWith('+15555558011');
      const first = await text({ customer, phone: customer.phone, at: t0 });
      await staffText(customer, customer.phone, mins(t0, 10));
      await sweep();
      expect((await get(first.row.id)).done_by).toBe('relevance');
      // The emitter's own refresh for the sender's next text (sms-reply-alert-delivery.js ringSmsReplyBell).
      const next = await text({ customer, phone: customer.phone, at: mins(t0, 60), body: 'Also, can you spray the garage?' });
      await db('notifications').where({ id: next.row.id }).del();
      const refreshed = await NotificationService.notifyAdmin('inbound_sms', 'SMS from Contact', 'Also, can you spray the garage?', {
        link: `/admin/communications?thread=${customer.id}&message=${next.messageSid}`,
        metadata: { triggerKey: 'sms_reply', payload: { twilioSid: next.messageSid, threadId: customer.id } },
        dedupeKey: `sms-thread:${customer.id}`, refreshOnDedupe: true, bumpOnRefresh: true,
      });
      expect(refreshed.id).toBe(first.row.id);
      const rung = await get(first.row.id);
      expect([rung.read_at, rung.done_at, rung.done_by, rung.resolution]).toEqual([null, null, null, null]);
      expect(rung.metadata.retired).toBeUndefined();
      // Unanswered: the next sweep leaves it ringing. A staff reply closes it again.
      await sweep();
      expect((await get(first.row.id)).done_at).toBeNull();
      await staffText(customer, customer.phone, mins(t0, 70));
      await sweep();
      expect((await get(first.row.id)).done_by).toBe('relevance');
    });

    test('a voicemail callback request (a missed call is missed-call-bell.js\'s, not the sweep\'s): a person\'s call back, a person-answered call in, a person\'s text, a booked visit or a handed-off quote after the call closes it; earlier contact, an unanswered callback and an automated bell do not', async () => {
      const t0 = mins(new Date(), -300);
      const callRow = (phone, customer, over = {}) => insert('call_log', { direction: 'inbound', from_phone: phone, to_phone: BIZ, customer_id: customer?.id || null,
        status: 'no-answer', twilio_call_sid: sid('CAI'), created_at: t0, ...over });
      const missed = async (phone, customer, { category = 'voicemail_callback', triggerKey = 'customer_voicemail_callback' } = {}) => {
        const call = await callRow(phone, customer);
        const row = await bell({ category, created_at: mins(t0, 3),
          metadata: { triggerKey, payload: { callLogId: call.id, customerId: customer?.id || null, phone, name: 'Caller' } } });
        return { call, row };
      };
      const cases = {};
      const make = async (key, phone, withCustomer = true, opts) => {
        const customer = withCustomer ? await customerWith(phone) : null;
        cases[key] = { customer, phone, ...(await missed(phone, customer, opts)) };
        return cases[key];
      };
      await make('callBack', '+15555558020');
      await make('inbound', '+15555558021');
      await make('textBack', '+15555558022');
      await make('visit', '+15555558023');
      await make('quote', '+15555558024');
      await make('unknown', '+15555558025', false);
      await make('earlier', '+15555558026');
      await make('voicemail', '+15555558027', true, { category: 'voicemail_callback', triggerKey: 'customer_voicemail_callback' });
      await make('unspoken', '+15555558028');
      await make('automated', '+15555558029');

      await staffCall(cases.callBack.customer, cases.callBack.phone, mins(t0, 20));
      await insert('call_log', { direction: 'inbound', from_phone: cases.inbound.phone, to_phone: BIZ, customer_id: cases.inbound.customer.id, status: 'completed',
        answered_by: 'human', twilio_call_sid: sid('CAI'), created_at: mins(t0, 30), duration_seconds: 90 });
      await staffText(cases.textBack.customer, cases.textBack.phone, mins(t0, 15));
      await insert('scheduled_services', { customer_id: cases.visit.customer.id, scheduled_date: etDateString(new Date(Date.now() + 7 * DAY)),
        service_type: 'General Pest Control', status: 'confirmed', created_at: mins(t0, 40) });
      await insert('estimates', { status: 'sent', customer_id: cases.quote.customer.id, sent_at: mins(t0, 50),
        estimate_data: JSON.stringify({ deliveryState: { firstDeliveredAt: mins(t0, 50).toISOString(), lastDeliveredAt: mins(t0, 50).toISOString() } }) });
      await staffText(null, cases.unknown.phone, mins(t0, 12));
      // A text and a call back from BEFORE the call never answer it.
      await staffText(cases.earlier.customer, cases.earlier.phone, mins(t0, -60));
      await staffCall(cases.earlier.customer, cases.earlier.phone, mins(t0, -60));
      await staffText(cases.voicemail.customer, cases.voicemail.phone, mins(t0, 25));
      // A call back that rang out (no live conversation heard) and a bare dialer row prove no person spoke.
      await staffCall(cases.unspoken.customer, cases.unspoken.phone, mins(t0, 20), { v2_extraction_status: null, ai_extraction_enriched: null });
      await insert('call_log', { direction: 'outbound', from_phone: BIZ, to_phone: cases.unspoken.phone, customer_id: cases.unspoken.customer.id, status: 'completed',
        source: 'collections_voice', twilio_call_sid: sid('CAO'), created_at: mins(t0, 22), duration_seconds: 120, metadata: JSON.stringify({ bridged_at: mins(t0, 22).toISOString() }) });
      // An automated text is not a person's.
      await staffText(cases.automated.customer, cases.automated.phone, mins(t0, 20), { message_type: 'missed_call_followup', metadata: JSON.stringify({}) });
      // A promise-chaser bell closes on the same contact, judged from the bell's own time (owner 2026-12-27).
      const chaser = await bell({ category: 'missed_call', created_at: mins(t0, 3), metadata: { triggerKey: 'promise_chaser', dedupeKey: 'promise_chaser:x:y', payload: { phone: cases.callBack.phone } } });

      await sweep();
      const reason = async (key) => { const r = await get(cases[key].row.id); return r.done_at ? [r.done_by, r.resolution] : null; };
      expect(await reason('callBack')).toEqual(['relevance', 'A person called back']);
      expect(await reason('inbound')).toEqual(['relevance', 'A person answered their call']);
      expect(await reason('textBack')).toEqual(['relevance', 'Answered by text']);
      expect(await reason('visit')).toEqual(['relevance', 'A visit was booked']);
      expect(await reason('quote')).toEqual(['relevance', 'Estimate was sent']);
      expect(await reason('unknown')).toEqual(['relevance', 'Answered by text']);
      expect(await reason('voicemail')).toEqual(['relevance', 'Answered by text']);
      for (const open of ['earlier', 'unspoken', 'automated']) expect(await reason(open)).toBeNull();
      expect((await get(chaser.id)).resolution).toBe('A person called back');
    });

    // GATE_CALL_HOLD: the star-key hold sent the caller to voicemail (call-hold.js raiseVoicemailAlert). The held call was
    // answered by a person and ends after the bell (the caller leaves a message): it counts only up to its voicemail
    // time, so it never closes its own bell.
    test('a hold voicemail bell closes on a person reaching the caller after the bell, never on the held call itself', async () => {
      const t0 = mins(new Date(), -300);
      const held = async (phone) => {
        const customer = await customerWith(phone);
        const voicemailAt = mins(t0, 7);
        const call = await insert('call_log', { direction: 'inbound', from_phone: phone, to_phone: BIZ, customer_id: customer.id, status: 'completed',
          answered_by: 'human', twilio_call_sid: sid('CAH'), created_at: t0, duration_seconds: 600,
          metadata: JSON.stringify({ conference_path: { hold: { open: false, voicemail_at: voicemailAt.toISOString(), voicemail_reason: 'timeout' } } }) });
        const row = await bell({ category: 'voicemail_callback', created_at: new Date(voicemailAt.getTime() + 1000),
          metadata: { dedupeKey: `call-hold-voicemail:${call.twilio_call_sid}`, doneWhen: 'caller_reached', callLogId: call.id, reason: 'timeout',
            payload: { customerId: customer.id, phone } } });
        return { customer, phone, row };
      };
      const self = await held('+15555558090');
      const callBack = await held('+15555558091');
      const inbound = await held('+15555558092');
      await staffCall(callBack.customer, callBack.phone, mins(t0, 20));
      await insert('call_log', { direction: 'inbound', from_phone: inbound.phone, to_phone: BIZ, customer_id: inbound.customer.id, status: 'completed',
        answered_by: 'human', twilio_call_sid: sid('CAI'), created_at: mins(t0, 30), duration_seconds: 90 });

      await sweep();
      const reason = async (c) => { const r = await get(c.row.id); return r.done_at ? [r.done_by, r.resolution] : null; };
      expect(await reason(self)).toBeNull();
      expect(await reason(callBack)).toEqual(['relevance', 'A person called back']);
      expect(await reason(inbound)).toEqual(['relevance', 'A person answered their call']);
    });

    // The Communications Voicemail tab (owner 2026-12-21): Mark done on the voicemail's call, or the caller's later
    // call the AI answered, closes the bell too; Reopen in the tab re-arms it.
    test('a voicemail bell closes on Mark done in the Voicemail tab and on a later call the AI answered; an AI call before it does not; Reopen re-arms it, and contact before the reopen no longer counts', async () => {
      const t0 = mins(new Date(), -300);
      const voicemail = async (phone) => {
        const customer = await customerWith(phone);
        const call = await insert('call_log', { direction: 'inbound', from_phone: phone, to_phone: BIZ, customer_id: customer.id, status: 'no-answer', twilio_call_sid: sid('CAV'), created_at: t0 });
        const row = await bell({ category: 'voicemail_callback', created_at: mins(t0, 3),
          metadata: { triggerKey: 'customer_voicemail_callback', payload: { callLogId: call.id, customerId: customer.id, phone, name: 'Caller' } } });
        return { customer, phone, call, row };
      };
      const aiCall = (c, at) => insert('call_log', { direction: 'inbound', from_phone: c.phone, to_phone: BIZ, customer_id: c.customer.id, status: 'completed',
        answered_by: 'ai_agent', twilio_call_sid: sid('CAA'), created_at: at, duration_seconds: 90 });
      const marked = await voicemail('+15555558095');
      const aiAfter = await voicemail('+15555558096');
      const aiBefore = await voicemail('+15555558097');
      const untouched = await voicemail('+15555558098');
      // The AI could not finish and filed the office a callback for this very call (relay-conversation.js
      // _fileFailureCallback): the call ends answered_by ai_agent and must not answer its own bell.
      const failed = await voicemail('+15555558099');
      await db('call_log').where({ id: failed.call.id }).update({ status: 'completed', answered_by: 'ai_agent', duration_seconds: 60, voicemail_callback_alerted_at: mins(t0, 1) });
      await db('call_log').where({ id: marked.call.id }).update({ voicemail_done_at: mins(t0, 20) });
      // A hold voicemail (call-hold.js raiseVoicemailAlert) names its call in metadata.callLogId only; Mark done on
      // that call closes its bell too, with the bell's own time still the contact anchor.
      const holdCustomer = await customerWith('+15555558094');
      const holdCall = await insert('call_log', { direction: 'inbound', from_phone: holdCustomer.phone, to_phone: BIZ, customer_id: holdCustomer.id,
        status: 'completed', answered_by: 'human', call_outcome: 'voicemail', twilio_call_sid: sid('CAH'), created_at: t0, duration_seconds: 300,
        voicemail_done_at: mins(t0, 20) });
      const holdRow = await bell({ category: 'voicemail_callback', created_at: mins(t0, 6),
        metadata: { dedupeKey: `call-hold-voicemail:${holdCall.twilio_call_sid}`, doneWhen: 'caller_reached', callLogId: holdCall.id, reason: 'timeout',
          payload: { customerId: holdCustomer.id, phone: holdCustomer.phone } } });
      await aiCall(aiAfter, mins(t0, 30));
      await aiCall(aiBefore, mins(t0, -30));

      await sweep();
      const reason = async (c) => { const r = await get(c.row.id); return r.done_at ? [r.done_by, r.resolution] : null; };
      expect(await reason(marked)).toEqual(['relevance', 'Marked done in Voicemail']);
      expect(await reason({ row: holdRow })).toEqual(['relevance', 'Marked done in Voicemail']);
      expect(await reason(aiAfter)).toEqual(['relevance', 'The AI answered their call']);
      expect(await reason(aiBefore)).toBeNull();
      expect(await reason(untouched)).toBeNull();
      expect(await reason(failed)).toBeNull();

      // Reopen in the Voicemail tab clears the mark and, as in the tab, only contact after the reopen counts again:
      // the earlier AI call no longer closes its bell either. Both come back.
      await db('call_log').where({ id: marked.call.id }).update({ voicemail_done_at: null, voicemail_reopened_at: new Date() });
      await db('call_log').where({ id: aiAfter.call.id }).update({ voicemail_reopened_at: new Date() });
      await sweep();
      expect(await reason(marked)).toBeNull();
      expect(await reason(aiAfter)).toBeNull();
    });

    test('a call witness counts by when the call ENDED: a delayed insert of an earlier call, or a post-call row with no end stamp, never closes; a call that began before the event and ended after it does', async () => {
      const t0 = mins(new Date(), -300);
      const stamp = (extra) => JSON.stringify(extra);
      const missed = async (phone) => {
        const customer = await customerWith(phone);
        const call = await insert('call_log', { direction: 'inbound', from_phone: phone, to_phone: BIZ, customer_id: customer.id, status: 'no-answer', twilio_call_sid: sid('CAI'), created_at: t0 });
        const row = await bell({ category: 'voicemail_callback', created_at: mins(t0, 3),
          metadata: { triggerKey: 'customer_voicemail_callback', payload: { callLogId: call.id, customerId: customer.id, phone, name: 'Caller' } } });
        return { customer, phone, row };
      };
      const noEnd = await missed('+15555558061');
      const endedEarlier = await missed('+15555558062');
      const endedLater = await missed('+15555558063');
      const ringing = await missed('+15555558064');
      const inboundDelayed = await missed('+15555558065');
      // Inserted by the status callback AFTER the call was over (created_at is a post-call time), no end stamp: no trustworthy end.
      await staffCall(noEnd.customer, noEnd.phone, mins(t0, 30), { metadata: stamp({ source: 'status_callback', inserted_on_status: 'completed' }) });
      // The same delayed insert of a call that really ended BEFORE the event.
      await staffCall(endedEarlier.customer, endedEarlier.phone, mins(t0, 30), { metadata: stamp({ source: 'status_callback', ended_at: mins(t0, -10).toISOString() }) });
      // A delayed insert whose own end stamp (Twilio's event time) is after the event: it counts.
      await staffCall(endedLater.customer, endedLater.phone, mins(t0, 30), { metadata: stamp({ source: 'status_callback', ended_at: mins(t0, 12).toISOString() }) });
      // A status-callback row inserted on a non-terminal status was created near the call's start: insert time plus duration.
      await staffCall(ringing.customer, ringing.phone, mins(t0, 20), { metadata: stamp({ source: 'status_callback', inserted_on_status: 'ringing' }) });
      // A recovered row for an inbound call a human answered, no end stamp.
      await insert('call_log', { direction: 'inbound', from_phone: inboundDelayed.phone, to_phone: BIZ, customer_id: inboundDelayed.customer.id, status: 'completed',
        answered_by: 'human', twilio_call_sid: sid('CAI'), created_at: mins(t0, 30), duration_seconds: 60, metadata: stamp({ source: 'twilio_recording_status_recovered' }) });

      // An email received at t0 and a staff call that began 5 minutes before it and ended 10 minutes after.
      const mailer = await customerWith('+15555558066', { email: `overlap-${Date.now()}@example.invalid` });
      const inbound = await insert('emails', { gmail_id: sid('GM'), gmail_thread_id: sid('TH'), from_address: mailer.email, to_address: 'office@waves.example.invalid',
        cc_address: '', bcc_address: '', label_ids: JSON.stringify(['INBOX']), received_at: t0, customer_id: mailer.id });
      const mailRow = await bell({ category: 'inbound_email', created_at: mins(t0, 2), link: `/admin/email?id=${inbound.id}`,
        metadata: { triggerKey: 'customer_email_received', payload: { emailId: inbound.id, customerId: mailer.id } } });
      await staffCall(mailer, mailer.phone, mins(t0, -5), { duration_seconds: 900 });
      // And one that ended just before the email: not after it.
      const before = await customerWith('+15555558067', { email: `before-${Date.now()}@example.invalid` });
      const beforeMail = await insert('emails', { gmail_id: sid('GM'), gmail_thread_id: sid('TH'), from_address: before.email, to_address: 'office@waves.example.invalid',
        cc_address: '', bcc_address: '', label_ids: JSON.stringify(['INBOX']), received_at: t0, customer_id: before.id });
      const beforeRow = await bell({ category: 'inbound_email', created_at: mins(t0, 2), link: `/admin/email?id=${beforeMail.id}`,
        metadata: { triggerKey: 'customer_email_received', payload: { emailId: beforeMail.id, customerId: before.id } } });
      await staffCall(before, before.phone, mins(t0, -30), { duration_seconds: 600 });

      await sweep();
      const state = async (id) => { const r = await get(id); return r.done_at ? [r.done_by, r.resolution] : null; };
      expect(await state(noEnd.row.id)).toBeNull();
      expect(await state(endedEarlier.row.id)).toBeNull();
      expect(await state(inboundDelayed.row.id)).toBeNull();
      expect(await state(endedLater.row.id)).toEqual(['relevance', 'A person called back']);
      expect(await state(ringing.row.id)).toEqual(['relevance', 'A person called back']);
      expect(await state(mailRow.id)).toEqual(['relevance', 'A person called back']);
      expect(await state(beforeRow.id)).toBeNull();
    });

    test('a voicemail bell for a call row inserted after the call was over is anchored on the call\'s real start (callStartedAt); a text before the call still does not count; a missed-call bell is not the sweep\'s', async () => {
      const t0 = mins(new Date(), -300);
      const delayed = async (phone) => {
        const customer = await customerWith(phone);
        // The status callback inserted this row 10 minutes after the call began; the call lasted 10 minutes.
        const call = await insert('call_log', { direction: 'inbound', from_phone: phone, to_phone: BIZ, customer_id: customer.id, status: 'completed',
          twilio_call_sid: sid('CAI'), created_at: mins(t0, 10), duration_seconds: 600, metadata: JSON.stringify({ source: 'status_callback', inserted_on_status: 'completed' }) });
        const row = await bell({ category: 'voicemail_callback', created_at: mins(t0, 12),
          metadata: { triggerKey: 'customer_voicemail_callback', payload: { callLogId: call.id, customerId: customer.id, phone } } });
        return { customer, phone, row };
      };
      const between = await delayed('+15555558071');
      const early = await delayed('+15555558072');
      await staffText(between.customer, between.phone, mins(t0, 5));
      await staffText(early.customer, early.phone, mins(t0, -3));
      // A missed-call bell with a person's text after it: missed-call-bell.js owns it, the sweep leaves it.
      const missedCustomer = await customerWith('+15555558073');
      const missedBell = await bell({ category: 'missed_call', created_at: mins(t0, 3),
        metadata: { triggerKey: 'customer_missed_call', payload: { customerId: missedCustomer.id, phone: missedCustomer.phone } } });
      await staffText(missedCustomer, missedCustomer.phone, mins(t0, 20));
      await sweep();
      expect(await get(between.row.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered by text' });
      expect((await get(early.row.id)).done_at).toBeNull();
      expect((await get(missedBell.id)).done_at).toBeNull();
    });

    test('a shared phone never crosses two different customers: a text, call back or reply to B is not contact for A; a witness with no customer id, an unknown subject and the same customer by id still match', async () => {
      const t0 = mins(new Date(), -300);
      const shared = '+15555558081';
      const a = await customerWith(shared);
      const b = await customerWith(shared);
      const voicemailFor = async (customer, phone, { known = true } = {}) => {
        const call = await insert('call_log', { direction: 'inbound', from_phone: phone, to_phone: BIZ, customer_id: known ? customer.id : null, status: 'no-answer', twilio_call_sid: sid('CAI'), created_at: t0 });
        return bell({ category: 'voicemail_callback', created_at: mins(t0, 3),
          metadata: { triggerKey: 'customer_voicemail_callback', payload: { callLogId: call.id, customerId: known ? customer.id : null, phone } } });
      };
      const textRow = await voicemailFor(a, shared);
      const callRow = await voicemailFor(a, shared);
      const unknownRow = await voicemailFor(a, shared, { known: false });
      // B's text and B's call back do not close A's bells.
      await staffText(b, shared, mins(t0, 10));
      await staffCall(b, shared, mins(t0, 12));
      await sweep();
      expect((await get(textRow.id)).done_at).toBeNull();
      expect((await get(callRow.id)).done_at).toBeNull();
      // An unknown caller (no customer id on the bell) is named by the phone: B's text is the only thing known about the number.
      expect(await get(unknownRow.id)).toMatchObject({ done_by: 'relevance', resolution: 'A person called back' });
      // A text to the number that carries no customer id names the phone; and a text to A by id names A.
      await staffText(null, shared, mins(t0, 20));
      await sweep();
      expect(await get(textRow.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered by text' });
      expect((await get(callRow.id)).done_by).toBe('relevance');
      const own = await customerWith('+15555558082');
      const ownRow = await voicemailFor(own, own.phone);
      await staffText(own, own.phone, mins(t0, 10));
      await sweep();
      expect(await get(ownRow.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered by text' });
    });

    test('a text on a SHARED phone is judged only by this customer\'s own evidence: the Messages reader\'s phone-level verdict is not used (a reply to B, even one still "sent", leaves A open; a reply to A, sent or delivered, closes A)', async () => {
      const t0 = mins(new Date(), -240);
      // Two customers rows on one number.
      const shared = '+15555558083';
      const a = await customerWith(shared);
      const b = await customerWith(shared);
      const crossed = await text({ customer: a, phone: shared, at: t0 });
      await staffText(b, shared, mins(t0, 10), { status: 'sent' });
      await sweep();
      expect((await get(crossed.row.id)).done_at).toBeNull();
      await staffText(b, shared, mins(t0, 11));
      await staffCall(b, shared, mins(t0, 12));
      await sweep();
      expect((await get(crossed.row.id)).done_at).toBeNull();
      // A reply to A that is still "sent" answers A.
      await staffText(a, shared, mins(t0, 20), { status: 'sent' });
      await sweep();
      expect(await get(crossed.row.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered by text' });

      // A delivered reply, and a person's call with A, also answer A.
      const a2 = await customerWith('+15555558084');
      const b2 = await customerWith('+15555558084');
      const a3 = await customerWith('+15555558085');
      const b3 = await customerWith('+15555558085');
      const delivered = await text({ customer: a2, phone: a2.phone, at: t0 });
      const called = await text({ customer: a3, phone: a3.phone, at: t0 });
      const waiting = await text({ customer: b3, phone: b3.phone, at: t0 });
      await staffText(a2, a2.phone, mins(t0, 10));
      await staffCall(a3, a3.phone, mins(t0, 10));
      await sweep();
      expect(await get(delivered.row.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered by text' });
      expect(await get(called.row.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered by a call' });
      // The call was with A: B's thread on the same number is not answered by it.
      expect((await get(waiting.row.id)).done_at).toBeNull();
      expect(b2.id).not.toBe(a2.id);
    });

    test('a phone is shared by what is tied to it, not only by customers rows: a text or call row carrying another customer id ties them; an unshared phone keeps the reader\'s verdict (a courtesy text still closes)', async () => {
      const t0 = mins(new Date(), -240);
      const a = await customerWith('+15555558086');
      const other = await customerWith('+15555558087');
      // One earlier text on A's number filed under another customer ties the two.
      await staffText(other, a.phone, mins(t0, -600));
      const tiedBell = await text({ customer: a, phone: a.phone, at: t0 });
      // A reply with no customer id on a shared phone is not this customer's own evidence.
      await staffText(null, a.phone, mins(t0, 10));
      await sweep();
      expect((await get(tiedBell.row.id)).done_at).toBeNull();

      // An unshared phone, a courtesy text after a note that asked nothing: as before.
      const alone = await customerWith('+15555558088');
      await insert('sms_log', { direction: 'outbound', from_phone: BIZ, to_phone: alone.phone, customer_id: alone.id, message_body: 'Your visit is complete.',
        message_type: 'service_complete', status: 'delivered', twilio_sid: sid('SMO'), created_at: mins(t0, -60) });
      const courtesy = await text({ customer: alone, phone: alone.phone, at: t0, body: 'Thank you!' });
      await sweep();
      expect(await get(courtesy.row.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered, or no reply needed' });
    });

    test('an unknown sender on a shared phone is never judged either: no reply, with or without a customer id, closes it', async () => {
      const t0 = mins(new Date(), -240);
      const phone = '+15555558089';
      const c1 = await customerWith(phone);
      await customerWith(phone);
      const unknown = await text({ phone, at: t0, known: false });
      await staffText(c1, phone, mins(t0, 10));
      await staffText(null, phone, mins(t0, 20), { status: 'sent' });
      await sweep();
      expect((await get(unknown.row.id)).done_at).toBeNull();
    });

    test('an email from a customer: a person\'s reply in its thread closes it; a forward to someone else, a reply on another thread and an earlier reply do not', async () => {
      const t0 = mins(new Date(), -300);
      const mail = async (key, extra = {}) => {
        const customer = await customerWith(`+1555555803${key}`, { email: `contact${key}-${Date.now()}@example.invalid` });
        const thread = sid('TH');
        const inbound = await insert('emails', { gmail_id: sid('GM'), gmail_thread_id: thread, from_address: customer.email, to_address: 'office@waves.example.invalid',
          cc_address: '', bcc_address: '', label_ids: JSON.stringify(['INBOX']), received_at: t0, customer_id: customer.id, ...extra });
        const row = await bell({ category: 'inbound_email', created_at: mins(t0, 2), link: `/admin/email?id=${inbound.id}`,
          metadata: { triggerKey: 'customer_email_received', payload: { emailId: inbound.id, customerId: customer.id, fromName: 'Contact' } } });
        return { customer, thread, row };
      };
      const sent = (m, at, to = null) => insert('emails', { gmail_id: sid('GM'), gmail_thread_id: m.thread, from_address: 'office@waves.example.invalid',
        to_address: to || m.customer.email, cc_address: '', bcc_address: '', label_ids: JSON.stringify(['SENT']), received_at: at });
      const replied = await mail('1');
      const forwarded = await mail('2');
      const elsewhere = await mail('3');
      const earlier = await mail('4');
      const textOnly = await mail('5');
      await sent(replied, mins(t0, 30));
      await sent(forwarded, mins(t0, 30), 'someone-else@example.invalid');
      await sent({ ...elsewhere, thread: sid('TH') }, mins(t0, 30));
      await sent(earlier, mins(t0, -30));
      await staffText(textOnly.customer, textOnly.customer.phone, mins(t0, 20));
      await sweep();
      expect(await get(replied.row.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered by email' });
      expect(await get(textOnly.row.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered by text' });
      for (const open of [forwarded, elsewhere, earlier]) expect((await get(open.row.id)).done_at).toBeNull();
    });

    test('emailing someone back closes their text, voicemail and new lead (owner 2026-12-24); an earlier email, one to somebody else and one the lead agent sent by itself do not', async () => {
      const t0 = mins(new Date(), -300);
      let n = 0;
      const person = () => { n += 1; return customerWith(`+155555581${String(n).padStart(2, '0')}`, { email: `answer${n}-${Date.now()}@example.invalid` }); };
      const emailTo = (address, at, over = {}) => insert('emails', { gmail_id: sid('GM'), gmail_thread_id: sid('TH'), from_address: 'office@waves.example.invalid',
        to_address: address, cc_address: '', bcc_address: '', label_ids: JSON.stringify(['SENT']), received_at: at, ...over });
      const texted = async () => { const c = await person(); return { c, row: (await text({ customer: c, phone: c.phone, at: t0 })).row }; };
      const [emailed, earlier, elsewhere, byAgent, estimated, bookedOnly] = [await texted(), await texted(), await texted(), await texted(), await texted(), await texted()];
      const caller = await person();
      const call = await insert('call_log', { direction: 'inbound', from_phone: caller.phone, to_phone: BIZ, customer_id: caller.id, status: 'no-answer', twilio_call_sid: sid('CAI'), created_at: t0 });
      const voicemail = await bell({ category: 'voicemail_callback', created_at: mins(t0, 3),
        metadata: { triggerKey: 'customer_voicemail_callback', payload: { callLogId: call.id, customerId: caller.id, phone: caller.phone, name: 'Caller' } } });
      const leadEmail = `newlead-${Date.now()}@example.invalid`;
      const lead = await insert('leads', { first_name: 'Lead', phone: '+15555558190', email: leadEmail, status: 'new', customer_id: null });
      const leadBell = await bell({ category: 'new_lead', link: `/admin/leads?lead=${lead.id}`, created_at: t0, metadata: { triggerKey: 'new_lead', payload: { leadId: lead.id } } });
      // A lead with an email address and no phone.
      const emailOnly = await insert('leads', { first_name: 'Lead', phone: null, email: `only-${leadEmail}`, status: 'new', customer_id: null });
      const emailOnlyBell = await bell({ category: 'new_lead', link: `/admin/leads?lead=${emailOnly.id}`, created_at: t0, metadata: { triggerKey: 'new_lead', payload: { leadId: emailOnly.id } } });
      await emailTo(`only-${leadEmail}`, mins(t0, 20));

      await emailTo(emailed.c.email, mins(t0, 20));
      await emailTo(earlier.c.email, mins(t0, -20));
      await emailTo('someone-else@example.invalid', mins(t0, 20));
      const autoId = sid('GM');
      const thread = sid('TH');
      await emailTo('office@waves.example.invalid', mins(t0, 5), { gmail_thread_id: thread, from_address: byAgent.c.email, label_ids: JSON.stringify(['INBOX']), draft_gmail_id: `auto_sent:${autoId}` });
      await emailTo(byAgent.c.email, mins(t0, 20), { gmail_id: autoId, gmail_thread_id: thread });
      await insert('estimates', { status: 'sent', customer_id: estimated.c.id, sent_at: mins(t0, 50),
        estimate_data: JSON.stringify({ deliveryState: { firstDeliveredAt: mins(t0, 50).toISOString(), lastDeliveredAt: mins(t0, 50).toISOString() } }) });
      // A visit booked since the text answers nothing by itself, and must not hide the estimate that does.
      for (const { c } of [estimated, bookedOnly]) {
        await insert('scheduled_services', { customer_id: c.id, scheduled_date: etDateString(new Date(Date.now() + 7 * DAY)), service_type: 'General Pest Control', status: 'pending', created_at: mins(t0, 30) });
      }
      await emailTo(caller.email, mins(t0, 20));
      await emailTo(leadEmail, mins(t0, 20));

      await sweep();
      expect(await get(emailed.row.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered by email' });
      expect(await get(estimated.row.id)).toMatchObject({ done_by: 'relevance', resolution: 'Estimate was sent' });
      expect(await get(voicemail.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered by email' });
      expect(await get(leadBell.id)).toMatchObject({ done_by: 'relevance', resolution: 'Lead was contacted' });
      expect(await get(emailOnlyBell.id)).toMatchObject({ done_by: 'relevance', resolution: 'Lead was contacted' });
      for (const open of [earlier, elsewhere, byAgent, bookedOnly]) expect((await get(open.row.id)).done_at).toBeNull();
    });

    test('a new lead: a person\'s text or call back after the bell closes it as contacted; contact from before the bell and a ring-out do not', async () => {
      const bellAt = mins(new Date(), -240);
      const lead = async (phone, withCustomer = true) => {
        const customer = withCustomer ? await customerWith(phone) : null;
        const row = await insert('leads', { first_name: 'Lead', phone, status: 'new', customer_id: customer?.id || null });
        const note = await bell({ category: 'new_lead', link: `/admin/leads?lead=${row.id}`, created_at: bellAt,
          metadata: { triggerKey: 'new_lead', payload: { leadId: row.id } } });
        return { customer, phone, note };
      };
      const texted = await lead('+15555558041');
      const called = await lead('+15555558042');
      const phoneOnly = await lead('+15555558043', false);
      const earlier = await lead('+15555558044');
      const ringOut = await lead('+15555558045');
      await staffText(texted.customer, texted.phone, mins(bellAt, 20));
      await staffCall(called.customer, called.phone, mins(bellAt, 20));
      await staffText(null, phoneOnly.phone, mins(bellAt, 20));
      await staffText(earlier.customer, earlier.phone, mins(bellAt, -60));
      await staffCall(ringOut.customer, ringOut.phone, mins(bellAt, 20), { v2_extraction_status: null, ai_extraction_enriched: null });

      await sweep();
      for (const closed of [texted, called, phoneOnly]) {
        expect(await get(closed.note.id)).toMatchObject({ done_by: 'relevance', resolution: 'Lead was contacted' });
      }
      for (const open of [earlier, ringOut]) expect((await get(open.note.id)).done_at).toBeNull();
    });

    test('a voicemail callback request closes once the customer\'s own visit completed after the voicemail on the same ET day; the next ET day, before the voicemail, a visit that never ran, another customer\'s (even on the same phone) and an earlier-day voicemail do not', async () => {
      const WENT_AHEAD = "The customer's visit went ahead after the call";
      // 10:20 AM Eastern (EDT) on 2026-10-26; the call row is the voicemail's start.
      const vmAt = new Date('2026-10-26T14:20:00Z');
      let phoneN = 8101;
      const voicemailFor = async (customer, phone, at = vmAt) => {
        const call = await insert('call_log', { direction: 'inbound', from_phone: phone, to_phone: BIZ, customer_id: customer.id, status: 'no-answer', twilio_call_sid: sid('CAI'), created_at: at });
        return bell({ category: 'voicemail_callback', created_at: mins(at, 1),
          metadata: { triggerKey: 'customer_voicemail_callback', payload: { callLogId: call.id, customerId: customer.id, phone, name: 'Caller' } } });
      };
      const visitFor = (customer, completedAt, status = 'completed') => insert('scheduled_services', { customer_id: customer.id, scheduled_date: '2026-10-26',
        service_type: 'General Pest Control', status, completed_at: completedAt, created_at: mins(vmAt, -60 * 24 * 7) });
      const mk = async (completedAt, { status, at } = {}) => {
        const phone = `+1555555${phoneN += 1}`;
        const customer = await customerWith(phone);
        const row = await voicemailFor(customer, phone, at);
        if (completedAt) await visitFor(customer, completedAt, status);
        return { customer, phone, row };
      };
      const sameDay = await mk(mins(vmAt, 30));
      const nextDay = await mk(new Date('2026-10-27T14:50:00Z'));
      const beforeCall = await mk(mins(vmAt, -10));
      const cancelled = await mk(mins(vmAt, 30), { status: 'cancelled' });
      const noShow = await mk(mins(vmAt, 30), { status: 'no_show' });
      const noVisit = await mk(null);
      // 11:50 PM Eastern, the visit completed at 12:10 AM Eastern the next day: not the same ET day.
      const overMidnight = await mk(new Date('2026-10-27T04:10:00Z'), { at: new Date('2026-10-27T03:50:00Z') });
      // Another customer's completed visit, and one for a different customer on the very same phone: by customer id only.
      const other = await mk(null);
      await visitFor(await customerWith('+15555558190'), mins(vmAt, 30));
      const sharedPhone = await mk(null);
      await visitFor(await customerWith(sharedPhone.phone), mins(vmAt, 30));
      // En route pressed after the voicemail closes it too; pressed before it, or on a visit then cancelled, does not (owner 2026-12-27).
      const enRoute = async (at, status) => {
        const made = await mk(null);
        await visitFor(made.customer, null, status);
        await db('scheduled_services').where({ customer_id: made.customer.id }).update({ en_route_at: at });
        return made;
      };
      const onTheWay = await enRoute(mins(vmAt, 10), 'confirmed');
      const alreadyOnTheWay = await enRoute(mins(vmAt, -10), 'confirmed');
      const calledOff = await enRoute(mins(vmAt, 10), 'cancelled');
      const stays = [alreadyOnTheWay, calledOff, nextDay, beforeCall, cancelled, noShow, noVisit, overMidnight, other, sharedPhone];

      // Closes the one, with the wording.
      await sweep();
      for (const c of [sameDay, onTheWay]) expect(await get(c.row.id)).toMatchObject({ done_by: 'relevance', resolution: WENT_AHEAD });
      for (const c of stays) expect((await get(c.row.id)).done_at).toBeNull();
      // The visit stops holding (it is cancelled): the re-arm pass puts the bell back, unread.
      await db('scheduled_services').where({ customer_id: sameDay.customer.id }).update({ status: 'cancelled' });
      expect((await sweep()).rearmed).toBeGreaterThanOrEqual(1);
      const back = await get(sameDay.row.id);
      expect([back.read_at, back.done_at, back.done_by]).toEqual([null, null, null]);
      expect(back.metadata.retired).toBeUndefined();
    }, 30000);

    test('a voicemail callback request: a person\'s contact outranks the visit wording, and an email bell never closes on the visit', async () => {
      const vmAt = new Date('2026-10-26T14:20:00Z');
      const customer = await customerWith('+15555558191', { email: `visit-${Date.now()}@example.invalid` });
      const call = await insert('call_log', { direction: 'inbound', from_phone: customer.phone, to_phone: BIZ, customer_id: customer.id, status: 'no-answer', twilio_call_sid: sid('CAI'), created_at: vmAt });
      const row = await bell({ category: 'voicemail_callback', created_at: mins(vmAt, 1),
        metadata: { triggerKey: 'customer_voicemail_callback', payload: { callLogId: call.id, customerId: customer.id, phone: customer.phone } } });
      const inbound = await insert('emails', { gmail_id: sid('GM'), gmail_thread_id: sid('TH'), from_address: customer.email, to_address: 'office@waves.example.invalid',
        cc_address: '', bcc_address: '', label_ids: JSON.stringify(['INBOX']), received_at: vmAt, customer_id: customer.id });
      const mail = await bell({ category: 'inbound_email', created_at: mins(vmAt, 2), link: `/admin/email?id=${inbound.id}`,
        metadata: { triggerKey: 'customer_email_received', payload: { emailId: inbound.id, customerId: customer.id } } });
      await insert('scheduled_services', { customer_id: customer.id, scheduled_date: '2026-10-26', service_type: 'General Pest Control', status: 'completed', completed_at: mins(vmAt, 30),
        created_at: mins(vmAt, -60 * 24 * 7) });
      await sweep();
      expect(await get(row.id)).toMatchObject({ done_by: 'relevance', resolution: "The customer's visit went ahead after the call" });
      expect((await get(mail.id)).done_at).toBeNull();
      // A person's text to them after the call is named first.
      await db('notifications').where({ id: row.id }).update({ done_at: null, done_by: null, resolution: null, read_at: null, metadata: JSON.stringify({ triggerKey: 'customer_voicemail_callback', payload: { callLogId: call.id, customerId: customer.id, phone: customer.phone } }) });
      await staffText(customer, customer.phone, mins(vmAt, 20));
      await sweep();
      expect(await get(row.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered by text' });
    }, 30000);

    test('lead_contacted Leads bells: a person\'s text or call back, a live visit booked, or an estimate handed off AFTER the bell closes it; earlier facts, sent_at alone, a visit that did not run and a bid-invite Leads bell do not', async () => {
      const bellAt = mins(new Date(), -240);
      const after = mins(bellAt, 60);
      const delivered = (at) => JSON.stringify({ deliveryState: { firstDeliveredAt: at.toISOString(), lastDeliveredAt: at.toISOString() } });
      let phoneN = 8201;
      const leadBell = async ({ doneWhen = 'lead_contacted', dedupeKey } = {}) => {
        const phone = `+1555555${phoneN += 1}`;
        const customer = await customerWith(phone);
        const lead = await insert('leads', { first_name: 'Lead', phone, status: 'new', customer_id: customer.id });
        const row = await bell({ category: 'lead', link: `/admin/leads?lead=${lead.id}`, created_at: bellAt,
          metadata: { dedupeKey: dedupeKey ? dedupeKey(lead) : `sms-lead:${lead.id}`, doneWhen, leadId: lead.id, customerId: customer.id, source: 'sms_lead_extraction' } });
        return { customer, phone, lead, row };
      };
      const visit = (c, status, createdAt) => insert('scheduled_services', { customer_id: c.customer.id, scheduled_date: etDateString(new Date(Date.now() + 7 * DAY)),
        service_type: 'General Pest Control', status, created_at: createdAt });
      const texted = await leadBell();
      const called = await leadBell({ dedupeKey: (l) => `lead-call-text-followup:${l.id}` });
      const booked = await leadBell({ dedupeKey: (l) => `lead-unverified-hold:${l.id}` });
      const quoted = await leadBell({ dedupeKey: (l) => `lead-call-reply-missed:${l.id}` });
      const earlier = await leadBell();
      const suppressed = await leadBell();
      const noShow = await leadBell();
      const bid = await leadBell({ doneWhen: 'bid_decided', dedupeKey: (l) => `bid-invite:${l.id}` });
      await staffText(texted.customer, texted.phone, after);
      await staffCall(called.customer, called.phone, after);
      await visit(booked, 'confirmed', after);
      await insert('estimates', { status: 'accepted', customer_id: quoted.customer.id, estimate_data: delivered(after) });
      // Everything from BEFORE the bell.
      await staffText(earlier.customer, earlier.phone, mins(bellAt, -60));
      await visit(earlier, 'confirmed', mins(bellAt, -60));
      await insert('estimates', { status: 'sent', customer_id: earlier.customer.id, sent_at: mins(bellAt, -60), estimate_data: delivered(mins(bellAt, -60)) });
      // A suppressed send (sent_at stamped, nothing delivered), and a visit booked after the bell that never ran.
      await insert('estimates', { status: 'sent', customer_id: suppressed.customer.id, sent_at: after });
      await visit(noShow, 'no_show', after);
      // A bid-invite Leads bell for a lead a person texted: not this class.
      await staffText(bid.customer, bid.phone, after);
      const closes = [texted, called, booked, quoted];
      const stays = [earlier, suppressed, noShow, bid];

      // Closes the four, with their reasons.
      await sweep();
      const state = async (c) => { const r = await get(c.row.id); return r.done_at ? [r.done_by, r.resolution] : null; };
      expect(await state(texted)).toEqual(['relevance', 'Lead was contacted']);
      expect(await state(called)).toEqual(['relevance', 'Lead was contacted']);
      expect(await state(booked)).toEqual(['relevance', 'A visit was booked']);
      expect(await state(quoted)).toEqual(['relevance', 'Estimate was sent']);
      for (const c of stays) expect(await state(c)).toBeNull();
      // The facts stop holding: the re-arm pass puts back what was closed.
      await db('estimates').where({ customer_id: quoted.customer.id }).del();
      await db('scheduled_services').where({ customer_id: booked.customer.id }).del();
      await db('sms_log').where({ customer_id: texted.customer.id, direction: 'outbound' }).del();
      await db('call_log').where({ customer_id: called.customer.id, direction: 'outbound' }).del();
      expect((await sweep()).rearmed).toBeGreaterThanOrEqual(4);
      for (const c of closes) {
        const back = await get(c.row.id);
        expect([back.done_at, back.done_by]).toEqual([null, null]);
        expect(back.metadata.retired).toBeUndefined();
      }
    }, 30000);

    test('lead_contacted: a bell refreshed with new content (rungAt) is judged from that refresh — a reply, a booking or an estimate handoff between the first ring and the refresh never closes it; the same facts after the refresh do', async () => {
      const now = new Date();
      const bellAt = mins(now, -300); // first ring (created_at is kept by a refresh without bumpOnRefresh)
      const early = mins(now, -200); // T1: after the first ring, before the refresh
      const rungAt = mins(now, -120); // T2: the refresh with new content
      const late = mins(now, -60); // after T2
      const delivered = (at) => JSON.stringify({ deliveryState: { firstDeliveredAt: at.toISOString(), lastDeliveredAt: at.toISOString() } });
      let phoneN = 8301;
      const leadBell = async (withRefresh = true) => {
        const phone = `+1555555${phoneN += 1}`;
        const customer = await customerWith(phone);
        const lead = await insert('leads', { first_name: 'Lead', phone, status: 'new', customer_id: customer.id });
        const row = await bell({ category: 'lead', link: `/admin/leads?lead=${lead.id}`, created_at: bellAt,
          metadata: { dedupeKey: `sms-lead:${lead.id}`, doneWhen: 'lead_contacted', leadId: lead.id, customerId: customer.id, ...(withRefresh ? { rungAt: rungAt.toISOString() } : {}) } });
        return { customer, phone, lead, row };
      };
      const visit = (c, createdAt) => insert('scheduled_services', { customer_id: c.customer.id, scheduled_date: etDateString(new Date(Date.now() + 7 * DAY)),
        service_type: 'General Pest Control', status: 'confirmed', created_at: createdAt });
      const estimate = (c, at) => insert('estimates', { status: 'accepted', customer_id: c.customer.id, estimate_data: delivered(at) });
      const facts = { text: (c, at) => staffText(c.customer, c.phone, at), visit, estimate };
      const reasons = { text: 'Lead was contacted', visit: 'A visit was booked', estimate: 'Estimate was sent' };
      const cases = {};
      for (const kind of Object.keys(facts)) {
        cases[kind] = { earlyOnly: await leadBell(), afterRefresh: await leadBell() };
        await facts[kind](cases[kind].earlyOnly, early);
        await facts[kind](cases[kind].afterRefresh, early);
        await facts[kind](cases[kind].afterRefresh, late);
      }
      // Control: the same early reply on a bell that was never refreshed does close it.
      const never = await leadBell(false);
      await staffText(never.customer, never.phone, early);

      await sweep();
      const state = async (c) => { const r = await get(c.row.id); return r.done_at ? [r.done_by, r.resolution] : null; };
      for (const kind of Object.keys(facts)) {
        expect(await state(cases[kind].earlyOnly)).toBeNull();
        expect(await state(cases[kind].afterRefresh)).toEqual(['relevance', reasons[kind]]);
      }
      expect(await state(never)).toEqual(['relevance', 'Lead was contacted']);
    }, 30000);

    test('a blocked visit text closes once a person contacts that customer, not on an automatic text (owner 2026-12-24)', async () => {
      const bellAt = mins(new Date(), -300);
      const blocked = async (phone) => {
        const customer = await customerWith(phone);
        const row = await bell({ category: 'appointment', link: `/admin/customers?customerId=${customer.id}`, created_at: bellAt,
          metadata: { dedupeKey: `property-prefs-unreadable:${sid('V')}:en_route`, doneWhen: 'customer_contacted', customerId: customer.id } });
        return { customer, phone, row };
      };
      const [texted, automatic] = [await blocked('+15555558601'), await blocked('+15555558602')];
      await staffText(texted.customer, texted.phone, mins(bellAt, 20));
      await insert('sms_log', { direction: 'outbound', to_phone: automatic.phone, from_phone: '+19412975749', customer_id: automatic.customer.id, status: 'delivered', message_type: 'en_route', message_body: 'On the way', created_at: mins(bellAt, 20) });
      await sweep();
      expect(await get(texted.row.id)).toMatchObject({ done_by: 'relevance', resolution: 'Answered by text' });
      expect((await get(automatic.row.id)).done_at).toBeNull();
    }, 30000);

    test('portal chat hand-off bells: a person\'s text, call or Gmail send to that customer AFTER the bell (or its re-ring) closes it; contact before, a send to someone else, and the email-change bell do not', async () => {
      const now = new Date();
      const bellAt = mins(now, -300);
      const rungAt = mins(now, -120);
      let phoneN = 8501;
      const chat = async ({ over = {}, key = null } = {}) => {
        const phone = `+1555555${phoneN += 1}`;
        const customer = await customerWith(phone, { email: `chat${phoneN}-${Date.now()}@example.invalid` });
        const id = sid('ESC');
        const row = await bell({ category: 'alert', link: `/admin/customers?customerId=${customer.id}`, created_at: bellAt,
          metadata: { dedupeKey: key ? key(id, customer) : `portal-chat-escalation:${id}`, doneWhen: 'customer_answered', customerId: customer.id, escalationId: id, conversationId: id, ...over } });
        return { customer, phone, row };
      };
      const gmailSend = (c, at, to = null) => insert('emails', { gmail_id: sid('GM'), gmail_thread_id: sid('TH'), from_address: 'office@waves.example.invalid',
        to_address: to || c.customer.email, cc_address: '', bcc_address: '', label_ids: JSON.stringify(['SENT']), received_at: at });
      const texted = await chat();
      const called = await chat({ over: { topic: 'complaint' } });
      const addService = await chat({ over: { topic: 'add_service' } });
      const emailed = await chat();
      const emailedBefore = await chat();
      const emailedElsewhere = await chat();
      const textedBefore = await chat();
      const reRung = await chat({ over: { rungAt: rungAt.toISOString() } });
      const emailChange = await chat({ over: { doneWhen: 'email_changed' }, key: (id, c) => `portal-chat-email-change:${id}:${c.email}` });
      const untouched = await chat();
      await staffText(texted.customer, texted.phone, mins(bellAt, 20));
      await staffCall(called.customer, called.phone, mins(bellAt, 20));
      await staffCall(addService.customer, addService.phone, mins(bellAt, 20));
      await gmailSend(emailed, mins(bellAt, 20));
      await gmailSend(emailedBefore, mins(bellAt, -20));
      await gmailSend(emailedElsewhere, mins(bellAt, 20), 'someone-else@example.invalid');
      await staffText(textedBefore.customer, textedBefore.phone, mins(bellAt, -20));
      await staffText(reRung.customer, reRung.phone, mins(bellAt, 20)); // between the first ring and the re-ring
      await staffText(emailChange.customer, emailChange.phone, mins(bellAt, 20));
      const state = async (c) => { const r = await get(c.row.id); return r.done_at ? [r.done_by, r.resolution] : null; };

      await sweep();
      expect(await state(texted)).toEqual(['relevance', 'Answered by text']);
      expect(await state(called)).toEqual(['relevance', 'A person called back']);
      expect(await state(addService)).toEqual(['relevance', 'A person called back']);
      expect(await state(emailed)).toEqual(['relevance', 'Answered by email']);
      for (const open of [emailedBefore, emailedElsewhere, textedBefore, reRung, emailChange, untouched]) expect(await state(open)).toBeNull();
    }, 30000);

    test('current-customer quote-form bells (GATE_CURRENT_CUSTOMER_QUOTE_TEXT): a person\'s text or call back to that customer after the latest form closes it; contact before that form and no contact do not', async () => {
      const now = new Date();
      const formAt = mins(now, -300);
      const reFormAt = mins(now, -120);
      let phoneN = 8701;
      const quoteForm = async (over = {}) => {
        const phone = `+1555555${phoneN += 1}`;
        const customer = await customerWith(phone, { pipeline_stage: 'active_customer' });
        const row = await bell({ category: 'lead', link: `/admin/customers?customerId=${customer.id}`, created_at: formAt,
          metadata: { dedupeKey: `customer-quote-form:${customer.id}`, doneWhen: 'customer_answered', customerId: customer.id, source: 'customer_quote_form', ...over } });
        return { customer, phone, row };
      };
      const texted = await quoteForm();
      const called = await quoteForm();
      const textedBefore = await quoteForm();
      const reFormed = await quoteForm({ rungAt: reFormAt.toISOString() });
      const untouched = await quoteForm();
      await staffText(texted.customer, texted.phone, mins(formAt, 20));
      await staffCall(called.customer, called.phone, mins(formAt, 20));
      await staffText(textedBefore.customer, textedBefore.phone, mins(formAt, -20));
      await staffText(reFormed.customer, reFormed.phone, mins(formAt, 20)); // before the customer's latest form
      const state = async (c) => { const r = await get(c.row.id); return r.done_at ? [r.done_by, r.resolution] : null; };

      await sweep();
      expect(await state(texted)).toEqual(['relevance', 'Answered by text']);
      expect(await state(called)).toEqual(['relevance', 'A person called back']);
      for (const open of [textedBefore, reFormed, untouched]) expect(await state(open)).toBeNull();
    }, 30000);

    test('text-note bells (owner 2026-11-02): a person\'s text that reached the customer AND a visit of theirs completed after the bell close it, on any ET day; either alone, contact or a visit from before the bell, a visit that never ran, another customer\'s visit on the same phone and the older failure bell do not', async () => {
      const now = new Date();
      const bellAt = mins(now, -60 * 24 * 10);
      const WENT = 'Answered, and a visit after the text is done';
      let phoneN = 8701;
      const noteFor = async (over = {}) => {
        const phone = `+1555555${phoneN += 1}`;
        const customer = await customerWith(phone);
        const smsLog = await insert('sms_log', { direction: 'inbound', from_phone: phone, to_phone: BIZ, customer_id: customer.id, message_body: 'The gate code changed.',
          message_type: 'customer_reply', status: 'received', twilio_sid: sid('SMN'), created_at: mins(bellAt, -1) });
        const row = await bell({ category: 'alert', link: `/admin/customers?customerId=${customer.id}&tab=comms`, created_at: bellAt,
          metadata: { triggerKey: 'sms_operational_exception', dedupeKey: `sms-property-instructions:${smsLog.id}`, doneWhen: 'text_note_checked', customerId: customer.id, sms_log_id: smsLog.id, ...over } });
        return { customer, phone, row };
      };
      const visitFor = (c, completedAt, status = 'completed') => insert('scheduled_services', { customer_id: c.customer.id, scheduled_date: etDateString(completedAt),
        service_type: 'General Pest Control', status, completed_at: completedAt, created_at: mins(bellAt, -60 * 24 * 7) });
      const state = async (c) => { const r = await get(c.row.id); return r.done_at ? [r.done_by, r.resolution] : null; };

      const both = await noteFor();
      const bothLater = await noteFor();
      const textOnly = await noteFor();
      const visitOnly = await noteFor();
      const textBefore = await noteFor();
      const visitBefore = await noteFor();
      const cancelled = await noteFor();
      const automated = await noteFor();
      const sharedPhone = await noteFor();
      const failure = await noteFor({ doneWhen: undefined, triggerKey: 'sms_operational_failure' });
      failure.row = await bell({ category: 'alert', created_at: bellAt, metadata: { triggerKey: 'sms_operational_failure', dedupeKey: `sms-operations-failed:${failure.row.id}`, customerId: failure.customer.id } });

      await staffText(both.customer, both.phone, mins(bellAt, 20));
      await visitFor(both, mins(bellAt, 60 * 24 * 3));
      await staffText(bothLater.customer, bothLater.phone, mins(bellAt, 60 * 24 * 4));
      await visitFor(bothLater, mins(bellAt, 60 * 24 * 5));
      await staffText(textOnly.customer, textOnly.phone, mins(bellAt, 20));
      await visitFor(visitOnly, mins(bellAt, 60 * 24 * 3));
      await staffText(textBefore.customer, textBefore.phone, mins(bellAt, -20));
      await visitFor(textBefore, mins(bellAt, 60 * 24 * 3));
      await staffText(visitBefore.customer, visitBefore.phone, mins(bellAt, 20));
      await visitFor(visitBefore, mins(bellAt, -60 * 24));
      await staffText(cancelled.customer, cancelled.phone, mins(bellAt, 20));
      await visitFor(cancelled, mins(bellAt, 60 * 24 * 3), 'cancelled');
      // An automated text is not a person's answer.
      await staffText(automated.customer, automated.phone, mins(bellAt, 20), { message_type: 'appointment_reminder', metadata: JSON.stringify({}) });
      await visitFor(automated, mins(bellAt, 60 * 24 * 3));
      // Another customer on the same phone: their visit and the text to this customer's id are judged by customer id only.
      await staffText(sharedPhone.customer, sharedPhone.phone, mins(bellAt, 20));
      await visitFor({ customer: await customerWith(sharedPhone.phone) }, mins(bellAt, 60 * 24 * 3));
      await staffText(failure.customer, failure.phone, mins(bellAt, 20));
      await visitFor(failure, mins(bellAt, 60 * 24 * 3));

      // Closes the two with both facts, leaves every other open.
      await sweep();
      expect(await state(both)).toEqual(['relevance', WENT]);
      expect(await state(bothLater)).toEqual(['relevance', WENT]);
      for (const open of [textOnly, visitOnly, textBefore, visitBefore, cancelled, automated, sharedPhone, failure]) expect(await state(open)).toBeNull();
      // The visit completes later for the text-only customer: that closes it on the next sweep.
      await visitFor(textOnly, mins(now, -5));
      await sweep();
      expect(await state(textOnly)).toEqual(['relevance', WENT]);
    }, 60000);

    describe('a staff action answers a text', () => {
      let phoneN = 8301;
      let invoiceN = 0;
      const BOOKED = 'A visit was booked';
      const PAID = 'A payment was recorded';
      const MOVED = 'The visit was moved';
      const visitRow = (customer, over = {}) => insert('scheduled_services', { customer_id: customer.id, scheduled_date: etDateString(new Date()),
        service_type: 'Lawn Care Re-Service', status: 'pending', source_action: 'admin_manual', is_callback: true, ...over });
      const invoiceRow = (customer, over = {}) => insert('invoices', { token: `f1-${Date.now()}-${invoiceN}`, invoice_number: `F1-${Date.now()}-${invoiceN += 1}`, customer_id: customer.id,
        status: 'paid', total: 108, payment_method: 'zelle', ...over });
      // The office moved a visit that was already booked; `log` changes what the move's own record says.
      const moved = async (customer, t0, { at = 10, status = 'pending', ...log } = {}) => {
        const visit = await visitRow(customer, { created_at: mins(t0, -60 * 24 * 30), status });
        return insert('reschedule_log', { scheduled_service_id: visit.id, customer_id: customer.id, original_date: '2026-12-20', new_date: '2026-12-22',
          reason_code: 'admin', initiated_by: 'admin', created_at: mins(t0, at), ...log });
      };
      // One customer with a text 6 hours ago; `act(customer, t0)` adds the staff action under test.
      const scenario = async (act) => {
        const t0 = mins(new Date(), -360);
        const customer = await customerWith(`+1555555${phoneN += 1}`);
        const { row } = await text({ customer, phone: customer.phone, at: t0 });
        if (act) await act(customer, t0);
        return { customer, row, t0 };
      };
      const build = async () => ({
        booked: await scenario((c, t0) => visitRow(c, { created_at: mins(t0, 10) })),
        ibBooked: await scenario((c, t0) => visitRow(c, { created_at: mins(t0, 10), source_action: 'admin_ib' })),
        paid: await scenario((c, t0) => invoiceRow(c, { payment_recorded_by: 'Office Person', payment_recorded_at: mins(t0, 4) })),
        moved: await scenario((c, t0) => moved(c, t0)),
        seriesMoved: await scenario((c, t0) => moved(c, t0, { reason_code: 'admin_series' })),
        movedBefore: await scenario((c, t0) => moved(c, t0, { at: -5 })),
        movedLate: await scenario((c, t0) => moved(c, t0, { at: 25 * 60 })),
        movedThenCancelled: await scenario((c, t0) => moved(c, t0, { status: 'cancelled' })),
        retimed: await scenario((c, t0) => moved(c, t0, { new_date: '2026-12-20' })),
        rainedOut: await scenario((c, t0) => moved(c, t0, { reason_code: 'weather_rain' })),
        autoMoved: await scenario((c, t0) => moved(c, t0, { initiated_by: 'auto_dispatch', reason_code: 'auto_dispatch' })),
        child: await scenario(async (c, t0) => {
          const parent = await visitRow(c, { created_at: mins(t0, -60 * 24 * 30) });
          await visitRow(c, { created_at: mins(t0, 10), recurring_parent_id: parent.id });
        }),
        before: await scenario((c, t0) => visitRow(c, { created_at: mins(t0, -5) })),
        late: await scenario((c, t0) => visitRow(c, { created_at: mins(t0, 25 * 60) })),
        cancelled: await scenario((c, t0) => visitRow(c, { created_at: mins(t0, 10), status: 'cancelled' })),
        automatic: await scenario((c, t0) => visitRow(c, { created_at: mins(t0, 10), source_action: 'voice_agent' })),
        otherCustomer: await scenario(async (c, t0) => {
          // Another customer's visit and payment, even on the very same phone, are never this customer's.
          const other = await customerWith('+15555558399');
          await visitRow(other, { created_at: mins(t0, 10) });
          await invoiceRow(other, { payment_recorded_by: 'Office Person', payment_recorded_at: mins(t0, 4) });
        }),
        cardPaid: await scenario((c, t0) => invoiceRow(c, { payment_method: 'card', paid_at: mins(t0, 4) })),
        reconciler: await scenario((c, t0) => invoiceRow(c, { payment_recorded_by: 'zelle-notice-reconciler', payment_recorded_at: mins(t0, 4) })),
        paidBefore: await scenario((c, t0) => invoiceRow(c, { payment_recorded_by: 'Office Person', payment_recorded_at: mins(t0, -4) })),
        paidLate: await scenario((c, t0) => invoiceRow(c, { payment_recorded_by: 'Office Person', payment_recorded_at: mins(t0, 25 * 60) })),
        none: await scenario(null),
      });
      const stays = ['movedBefore', 'movedLate', 'movedThenCancelled', 'retimed', 'rainedOut', 'autoMoved', 'child', 'before', 'late', 'cancelled', 'automatic', 'otherCustomer', 'cardPaid', 'reconciler', 'paidBefore', 'paidLate', 'none'];
      const closes = { booked: BOOKED, ibBooked: BOOKED, paid: PAID, moved: MOVED, seriesMoved: MOVED };

      test('the zelle reconciler constant is the one the module excludes', () => {
        expect(require('../services/sms-staff-action-answers').SYSTEM_PAYMENT_RECORDERS).toContain(require('../services/zelle-notice-reconciler').RECORDED_BY);
      });

      test('alert witness: closes by the action named (a series child, an action before the text or after 24 h, a cancelled, automatic or another customer\'s visit or payment, a card or Auto Pay payment and the Zelle reconciler\'s own entry do not)', async () => {
        const cases = await build();
        await sweep();
        for (const [name, reason] of Object.entries(closes)) expect(await get(cases[name].row.id)).toMatchObject({ done_by: 'relevance', resolution: reason });
        for (const name of stays) expect((await get(cases[name].row.id)).done_at).toBeNull();
      }, 60000);

      test('the Messages reader drops a text a staff action answered; the others stay listed', async () => {
        const { loadPendingSmsConversations } = require('../services/sms-pending-conversations');
        const cases = await build();
        const pendingFor = async (name) => (await loadPendingSmsConversations({ includeLegacyOnly: true, customerId: cases[name].customer.id }))
          .map((r) => r.customer_id || r.peer);
        for (const name of Object.keys(closes)) expect(await pendingFor(name)).toHaveLength(0);
        for (const name of stays) expect(await pendingFor(name)).toHaveLength(1);
        // The Messages reader and the alert agree: with the reader dropping it, the sweep closes by the named action.
        await sweep();
        for (const [name, reason] of Object.entries(closes)) expect(await get(cases[name].row.id)).toMatchObject({ done_by: 'relevance', resolution: reason });
      }, 60000);

      test('a shared phone is judged by customer id: the action for this customer closes the text, one for the other customer on the number does not', async () => {
        const phone = `+1555555${phoneN += 1}`;
        const t0 = mins(new Date(), -360);
        const mine = await customerWith(phone);
        const theirs = await customerWith(phone);
        const a = await text({ customer: mine, phone, at: t0 });
        await visitRow(theirs, { created_at: mins(t0, 10) });
        await sweep();
        expect((await get(a.row.id)).done_at).toBeNull();
        await visitRow(mine, { created_at: mins(t0, 12) });
        await sweep();
        expect(await get(a.row.id)).toMatchObject({ done_by: 'relevance', resolution: BOOKED });
      }, 60000);
    });

    test('an unowned manual estimate handed off to the customer phone closes both new_lead and estimator call draft bells; another customer\'s owned estimate on that phone does not', async () => {
      const bellAt = mins(new Date(), -180);
      const callStart = mins(bellAt, -5);
      const after = mins(bellAt, 10);
      const delivered = (at) => JSON.stringify({ deliveryState: { firstDeliveredAt: at.toISOString(), lastDeliveredAt: at.toISOString() } });
      const phoneA = `+15555558611`;
      const phoneB = `+15555558612`;
      const custA = await customerWith(phoneA);
      const custB = await customerWith(phoneB);
      const other = await customerWith(phoneB);
      const callSidA = sid('CA');
      const callSidB = sid('CA');
      await insert('call_log', { direction: 'inbound', from_phone: phoneA, to_phone: BIZ, customer_id: custA.id, status: 'completed', twilio_call_sid: callSidA, created_at: callStart });
      await insert('call_log', { direction: 'inbound', from_phone: phoneB, to_phone: BIZ, customer_id: custB.id, status: 'completed', twilio_call_sid: callSidB, created_at: callStart });
      const leadA = await insert('leads', { first_name: 'Prospect', phone: phoneA, status: 'contacted', customer_id: custA.id });
      const leadB = await insert('leads', { first_name: 'Prospect', phone: phoneB, status: 'contacted', customer_id: custB.id });
      const leadBellA = await bell({ category: 'new_lead', link: `/admin/leads?lead=${leadA.id}`, created_at: bellAt,
        metadata: { triggerKey: 'new_lead', payload: { leadId: leadA.id } } });
      const draftBellA = await bell({ category: 'lead', link: '/admin/estimates', created_at: bellAt,
        metadata: { estimator_engine: true, callSid: callSidA, leadId: leadA.id } });
      const leadBellB = await bell({ category: 'new_lead', link: `/admin/leads?lead=${leadB.id}`, created_at: bellAt,
        metadata: { triggerKey: 'new_lead', payload: { leadId: leadB.id } } });
      const draftBellB = await bell({ category: 'lead', link: '/admin/estimates', created_at: bellAt,
        metadata: { estimator_engine: true, callSid: callSidB, leadId: leadB.id } });

      // Unowned manual estimate originally sent before bellAt, then re-delivered after bellAt -> closes both bells.
      await insert('estimates', { status: 'viewed', customer_id: null, customer_phone: phoneA, sent_at: mins(bellAt, -60), estimate_data: delivered(after) });
      // Estimate owned by another customer (even with phoneB) -> must NOT close custB/leadB's bells.
      await insert('estimates', { status: 'viewed', customer_id: other.id, customer_phone: phoneB, sent_at: after, estimate_data: delivered(after) });
      // Suppressed resend on an unowned estimate (old delivery before bellAt + post-bell sent_at with no new delivery) -> must NOT close a new_lead bell.
      const phoneC = '+15555558613';
      const leadC = await insert('leads', { first_name: 'Prospect', phone: phoneC, status: 'new', customer_id: null });
      const leadBellC = await bell({ category: 'new_lead', link: `/admin/leads?lead=${leadC.id}`, created_at: bellAt,
        metadata: { triggerKey: 'new_lead', payload: { leadId: leadC.id } } });
      await insert('estimates', { status: 'sent', customer_id: null, customer_phone: phoneC, sent_at: after, estimate_data: delivered(mins(bellAt, -60)) });

      // Two customers sharing phoneD + one unowned estimate on phoneD -> closes NEITHER; explicit ownership still closes its owner.
      const phoneD = '+15555558614';
      const custD1 = await customerWith(phoneD);
      const custD2 = await customerWith(phoneD);
      const callSidD1 = sid('CA');
      const callSidD2 = sid('CA');
      await insert('call_log', { direction: 'inbound', from_phone: phoneD, to_phone: BIZ, customer_id: custD1.id, status: 'completed', twilio_call_sid: callSidD1, created_at: callStart });
      await insert('call_log', { direction: 'inbound', from_phone: phoneD, to_phone: BIZ, customer_id: custD2.id, status: 'completed', twilio_call_sid: callSidD2, created_at: callStart });
      const draftBellD1 = await bell({ category: 'lead', link: '/admin/estimates', created_at: bellAt,
        metadata: { estimator_engine: true, callSid: callSidD1 } });
      const draftBellD2 = await bell({ category: 'lead', link: '/admin/estimates', created_at: bellAt,
        metadata: { estimator_engine: true, callSid: callSidD2 } });
      await insert('estimates', { status: 'viewed', customer_id: null, customer_phone: phoneD, sent_at: after, estimate_data: delivered(after) });

      // Two open unlinked leads sharing phoneE + one unowned estimate on phoneE -> closes NEITHER.
      const phoneE = '+15555558615';
      const leadE1 = await insert('leads', { first_name: 'Prospect', phone: phoneE, status: 'new', customer_id: null });
      const leadE2 = await insert('leads', { first_name: 'Prospect', phone: phoneE, status: 'new', customer_id: null });
      const leadBellE1 = await bell({ category: 'new_lead', link: `/admin/leads?lead=${leadE1.id}`, created_at: bellAt,
        metadata: { triggerKey: 'new_lead', payload: { leadId: leadE1.id } } });
      const leadBellE2 = await bell({ category: 'new_lead', link: `/admin/leads?lead=${leadE2.id}`, created_at: bellAt,
        metadata: { triggerKey: 'new_lead', payload: { leadId: leadE2.id } } });
      await insert('estimates', { status: 'viewed', customer_id: null, customer_phone: phoneE, sent_at: after, estimate_data: delivered(after) });

      await sweep();
      expect(await get(leadBellA.id)).toMatchObject({ done_by: 'relevance', resolution: 'Estimate was sent' });
      expect(await get(draftBellA.id)).toMatchObject({ done_by: 'relevance', resolution: 'Estimate was sent' });
      expect((await get(leadBellB.id)).done_at).toBeNull();
      expect((await get(draftBellB.id)).done_at).toBeNull();
      expect((await get(leadBellC.id)).done_at).toBeNull();
      expect((await get(draftBellD1.id)).done_at).toBeNull();
      expect((await get(draftBellD2.id)).done_at).toBeNull();
      expect((await get(leadBellE1.id)).done_at).toBeNull();
      expect((await get(leadBellE2.id)).done_at).toBeNull();

      // Explicit ownership on a shared phone still closes the owned customer's bell and leaves the other open.
      await insert('estimates', { status: 'viewed', customer_id: custD1.id, customer_phone: phoneD, sent_at: after, estimate_data: delivered(after) });
      await sweep();
      expect(await get(draftBellD1.id)).toMatchObject({ done_by: 'relevance', resolution: 'Estimate was sent' });
      expect((await get(draftBellD2.id)).done_at).toBeNull();

      // Inactive spam/cancelled/converted lead on phoneF does NOT block an unlinked manual estimate for the open lead,
      // while an estimate linked to that closed customerless lead must NOT close the newer open lead.
      const phoneF = '+15555558616';
      const oldClosedLeadF = await insert('leads', { first_name: 'Old', phone: phoneF, status: 'spam', customer_id: null });
      const newOpenLeadF = await insert('leads', { first_name: 'New', phone: phoneF, status: 'new', customer_id: null });
      const leadBellF = await bell({ category: 'new_lead', link: `/admin/leads?lead=${newOpenLeadF.id}`, created_at: bellAt,
        metadata: { triggerKey: 'new_lead', payload: { leadId: newOpenLeadF.id } } });
      // Estimate linked via estimate_data.lead_id to the old closed lead -> must NOT close newOpenLeadF.
      await insert('estimates', {
        status: 'viewed', customer_id: null, customer_phone: phoneF, sent_at: after,
        estimate_data: JSON.stringify({ lead_id: oldClosedLeadF.id, deliveryState: { firstDeliveredAt: after.toISOString(), lastDeliveredAt: after.toISOString() } }),
      });
      await sweep();
      expect((await get(leadBellF.id)).done_at).toBeNull();
      // Truly unlinked manual estimate to phoneF -> closes newOpenLeadF even though oldClosedLeadF shares phoneF.
      await insert('estimates', { status: 'viewed', customer_id: null, customer_phone: phoneF, sent_at: after, estimate_data: delivered(after) });
      await sweep();
      expect(await get(leadBellF.id)).toMatchObject({ done_by: 'relevance', resolution: 'Estimate was sent' });
    }, 30000);
  });
});
