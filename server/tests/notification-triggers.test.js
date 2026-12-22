jest.mock('../models/db', () => jest.fn());
jest.mock('../services/notification-service', () => ({
  notifyAdmin: jest.fn(async () => ({ id: 'notif-1' })),
}));
jest.mock('../services/push-notifications', () => ({
  sendToAdminUsers: jest.fn(async () => ({ subscriptions: 0, sent: 0, expired: 0, failed: 0, skipped: 0, results: [] })),
}));
jest.mock('../services/admin-unread', () => ({
  getUnreadCountForAdmin: jest.fn(async () => ({ count: 0, at: Date.now() })),
}));

const db = require('../models/db');
const NotificationService = require('../services/notification-service');
// The instance notification-triggers itself holds: an earlier test resets the module registry, so a later require is another copy.
const PushServiceHeld = require('../services/push-notifications');
const { TRIGGER_REGISTRY, __private, triggerNotification } = require('../services/notification-triggers');

function tableMock(rows) {
  const chain = {
    where: jest.fn(() => chain),
    select: jest.fn(() => Promise.resolve(rows)),
    then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
  };
  return chain;
}

describe('notification trigger push tags', () => {
  test('SMS replies get unique tags so iOS does not silently replace prior alerts', () => {
    const payload = { threadId: 'customer-123', fromPhone: '+19415551234' };

    const first = __private.pushTagFor('sms_reply', payload);
    const second = __private.pushTagFor('sms_reply', payload);

    expect(first).toMatch(/^waves-sms_reply-customer-123-/);
    expect(second).toMatch(/^waves-sms_reply-customer-123-/);
    expect(first).not.toBe(second);
    expect(first).not.toContain(payload.fromPhone);
    expect(second).not.toContain(payload.fromPhone);
  });

  test('tracking SMS leads have a per-message tag while ordinary leads retain their tag', () => {
    const first = __private.pushTagFor('new_lead', { twilioSid: 'SM-synthetic-first' });
    const second = __private.pushTagFor('new_lead', { twilioSid: 'SM-synthetic-second' });
    expect(first).toBe('waves-new_lead-SM-synthetic-first');
    expect(second).not.toBe(first);
    expect(__private.pushTagFor('new_lead', {})).toBe('waves-new_lead');
  });

  test('non-SMS triggers keep collapsing by trigger key', () => {
    expect(__private.pushTagFor('payment_failed', {})).toBe('waves-payment_failed');
    // per-attempt when the webhook passes the identity (codex P2 on #4392)
    expect(__private.pushTagFor('payment_failed', { paymentIntentId: 'pi_1', attemptId: 'ch_9' })).toBe('waves-payment_failed-ch_9');
    expect(__private.pushTagFor('payment_failed', { paymentIntentId: 'pi_1' })).toBe('waves-payment_failed-pi_1');
  });

  // Sweep #7303 B1: two urgent callers' pages must not replace each other on the phone.
  test('the voice agent pages get a per-call / per-ticket push tag', () => {
    expect(__private.pushTagFor('relay_hot_lead', { callSid: 'CA-a' })).toBe('waves-relay_hot_lead-CA-a');
    expect(__private.pushTagFor('relay_reservice_filed', { requestId: 'req-a' })).toBe('waves-relay_reservice_filed-req-a');
    expect(__private.pushTagFor('relay_hot_lead', {})).not.toBe(__private.pushTagFor('relay_hot_lead', {}));
  });

  // One banner per ask, so a repeat collapses and a second customer's ask does not replace the first.
  test('portal_ask gets a per-ask push tag', () => {
    expect(__private.pushTagFor('portal_ask', { itemKey: 'request:r-1' })).toBe('waves-portal_ask-request:r-1');
    expect(__private.pushTagFor('portal_ask', { itemKey: 'late:n-9' })).not.toBe(__private.pushTagFor('portal_ask', { itemKey: 'request:r-1' }));
    expect(__private.pushTagFor('portal_ask', {})).not.toBe(__private.pushTagFor('portal_ask', {}));
  });

  // One banner per ET day, so a late repeat replaces the same day's banner and tomorrow's does not.
  test('waiting_summary gets a per-ET-day push tag', () => {
    expect(__private.pushTagFor('waiting_summary', { day: '2026-11-03' })).toBe('waves-waiting_summary-2026-11-03');
    expect(__private.pushTagFor('waiting_summary', { day: '2026-11-04' })).not.toBe(__private.pushTagFor('waiting_summary', { day: '2026-11-03' }));
  });

  it('customer_landline_from_call gets a per-customer push tag so concurrent alerts do not collapse', () => {
    const a = __private.pushTagFor('customer_landline_from_call', { customerId: 'cust-a' });
    const b = __private.pushTagFor('customer_landline_from_call', { customerId: 'cust-b' });
    expect(a).toBe('waves-customer_landline_from_call-cust-a');
    expect(b).toBe('waves-customer_landline_from_call-cust-b');
    expect(a).not.toBe(b);
    expect(__private.pushTagFor('customer_landline_from_call', {})).toBe('waves-customer_landline_from_call-unknown-customer');
  });

  // The 8 AM summary banner (owner 2026-11-03, "ok add", choice C).
  test('waiting_summary says how many items wait, with the top three areas, and opens the alert list', () => {
    const areas = [{ area: 'Comms', count: 6 }, { area: 'Schedule', count: 3 }, { area: 'Billing', count: 2 }, { area: 'Leads', count: 1 }];
    const built = TRIGGER_REGISTRY.waiting_summary.build({ count: 12, areas });
    expect(built.title).toBe('12 items wait for you');
    expect(built.body).toBe('Comms 6 \u00b7 Schedule 3 \u00b7 Billing 2');
    expect(built.link).toBe('/admin/dashboard?bell=open');
    expect(TRIGGER_REGISTRY.waiting_summary.build({ count: 1, areas: [{ area: 'Billing', count: 1 }] }).title).toBe('1 item waits for you');
    expect(TRIGGER_REGISTRY.waiting_summary.build({ count: 2, areas: [{ area: 'Billing', count: 2 }] }).title).toBe('2 items wait for you');
    expect(TRIGGER_REGISTRY.waiting_summary.build({ count: 3, areas: [] }).body).toBeNull();
    // Owner 2026-11-04 "fix count": read items still open show as "N open in all" after the unread areas.
    expect(TRIGGER_REGISTRY.waiting_summary.build({ count: 39, total: 334, areas }).body).toBe('Comms 6 \u00b7 Schedule 3 \u00b7 Billing 2 \u00b7 334 open in all');
    expect(TRIGGER_REGISTRY.waiting_summary.build({ count: 12, total: 12, areas }).body).toBe('Comms 6 \u00b7 Schedule 3 \u00b7 Billing 2');
    expect(TRIGGER_REGISTRY.waiting_summary).toMatchObject({ label: 'Morning summary: items waiting for you', category: 'alert', priority: 'normal', group: 'Alerts' });
    expect(TRIGGER_REGISTRY.waiting_summary.techVisible).toBeUndefined();
  });

  // Owner 2026-11-04, "banner".
  test('open_visits_nudge carries the text\'s words, opens the tech close-out page and has no bell-row rule beyond fyi', () => {
    const built = TRIGGER_REGISTRY.open_visits_nudge.build({
      headline: '3 visits from today are still open',
      lines: ['9:00 AM - Ana R. - Pest Control (not started)', '+2 more'],
      day: '2026-11-04',
    });
    expect(built.title).toBe('3 visits from today are still open');
    expect(built.body).toBe('Tap to close out.\n9:00 AM - Ana R. - Pest Control (not started)\n+2 more');
    expect(built.link).toBe('/tech');
    expect(TRIGGER_REGISTRY.open_visits_nudge.build({}).body).toBe('Tap to close out.');
    expect(TRIGGER_REGISTRY.open_visits_nudge).toMatchObject({ category: 'alert', priority: 'normal', group: 'Alerts', rule: { severity: 'fyi' } });
    expect(TRIGGER_REGISTRY.open_visits_nudge.techVisible).toBeUndefined();
  });

  test('open_visits_nudge gets a per-ET-day push tag', () => {
    expect(__private.pushTagFor('open_visits_nudge', { day: '2026-11-04' })).toBe('waves-open_visits_nudge-2026-11-04');
    expect(__private.pushTagFor('open_visits_nudge', { day: '2026-11-05' })).not.toBe(__private.pushTagFor('open_visits_nudge', { day: '2026-11-04' }));
  });

  test('bill payment error trigger highlights ACH checkout failures', () => {
    const built = TRIGGER_REGISTRY.bill_payment_error.build({
      invoiceId: 'inv_123',
      invoiceNumber: 'WPC-2026-0100',
      customerName: 'Virginia Demo',
      methodLabel: 'Bank account',
      phaseLabel: 'Stripe confirmation',
      reason: 'Bank account could not be verified',
    });

    expect(built.title).toBe('Bank payment error');
    expect(built.body).toBe('Invoice WPC-2026-0100 - Virginia Demo - Bank account during Stripe confirmation: Bank account could not be verified');
    expect(built.link).toBe('/admin/invoices?invoice=inv_123');
  });

  test('a quiz lead\'s bell names the quiz and its answers in place of the service line', () => {
    const built = TRIGGER_REGISTRY.new_lead.build({
      name: 'Pat Sample', source: 'Pest Quiz', zip: '34202', service: 'Cockroach Control',
      quizAnswers: 'Roaches, condo, wants it today', quizNamesRequest: true, leadId: 'lead-9',
    });
    expect(built.title).toBe('New lead');
    expect(built.body).toBe('Pat Sample via Pest Quiz (34202) - Roaches, condo, wants it today');
    expect(built.link).toBe('/admin/leads?lead=lead-9');
    // A "Not sure" or partly answered quiz does not say what the visitor
    // wants, so the service line stays beside the answers.
    const partial = (quizAnswers) => TRIGGER_REGISTRY.new_lead.build({
      name: 'Pat Sample', source: 'Pest Quiz', zip: '34202', service: 'Pest Control', quizAnswers, quizNamesRequest: false, leadId: 'lead-9',
    }).body;
    expect(partial('Not sure, condo, wants it today')).toBe('Pat Sample via Pest Quiz (34202) - Wants Pest Control - Not sure, condo, wants it today');
    expect(partial('wants it today')).toBe('Pat Sample via Pest Quiz (34202) - Wants Pest Control - wants it today');
    // A named problem with no property or timing is partial too.
    expect(partial('Ants')).toBe('Pat Sample via Pest Quiz (34202) - Wants Pest Control - Ants');
    // A caller that sends answers with no flag keeps the service line too.
    expect(TRIGGER_REGISTRY.new_lead.build({ name: 'Pat Sample', source: 'Pest Quiz', service: 'Pest Control', quizAnswers: 'condo' }).body)
      .toBe('Pat Sample via Pest Quiz - Wants Pest Control - condo');
    // Every other lead keeps the service line.
    expect(TRIGGER_REGISTRY.new_lead.build({ name: 'Pat Sample', source: 'Main site', zip: '34202', service: 'Pest Control', leadId: 'lead-9' }).body)
      .toBe('Pat Sample via Main site (34202) - Wants Pest Control');
  });

  test('new lead trigger can carry tracking number context', () => {
    const built = TRIGGER_REGISTRY.new_lead.build({
      title: 'New lead from palmettoexterminator.com',
      name: 'Unknown prospect',
      source: 'palmettoexterminator.com',
      area: 'Palmetto',
      phone: '+18182079399',
      message: 'Cynthia Sparagna 1000 Riverside Drive',
      leadId: 'lead-123',
    });

    expect(built.title).toBe('New lead from palmettoexterminator.com');
    expect(built.body).toContain('Unknown prospect via palmettoexterminator.com (Palmetto)');
    expect(built.body).toContain('Phone: ***9399');
    expect(built.body).toContain('Message included on lead record');
    expect(built.body).not.toContain('+18182079399');
    expect(built.body).not.toContain('1000 Riverside Drive');
    expect(built.link).toBe('/admin/leads?lead=lead-123');
  });

  test('an unknown sender\'s text to a tracking line says what they wrote, masked, and opens the SMS inbox (owner 2026-11-04)', () => {
    // Tracking-line texts from unknown numbers mint no customer row
    // (twilio-webhook.js domain/van branch), so the bell must not send the
    // owner to a lead that does not exist. It used to say only "Message in
    // the SMS inbox"; it quotes the text the way every bell body is masked.
    const sid = `SM${'0123456789abcdef'.repeat(2)}`;
    const text = { name: null, twilioSid: sid, source: 'wavespestcontrol.com', phone: '+12025550101', link: `/admin/communications?message=${sid}` };
    const built = TRIGGER_REGISTRY.new_lead.build({ ...text, message: 'Please quote ants at 1000 Riverside Drive, call 941-555-0123', textCount: 1 });

    expect(built.title).toBe('New text from wavespestcontrol.com');
    expect(built.body).toBe('“Please quote ants at [address], call ***0123” — unknown sender ***0101');
    expect(built.body).not.toContain('Message in the SMS inbox');
    expect(built.detail).toBeUndefined();
    expect(built.link).toBe(`/admin/communications?message=${sid}`);
    // Call: the Communications thread's Call back for the sender, named by the text.
    expect(built.alert.buttons.items[0].args).toEqual({ smsSid: sid });

    // The sender's row counts its texts; a long text is cut inside the 110-character why and kept whole for
    // "Show full text"; a text with no words (the webhook rings only for words or a photo) is a photo.
    const long = 'Hi there, I have roaches all over my kitchen and garage and I need someone to come out this week, what do you charge?';
    const second = TRIGGER_REGISTRY.new_lead.build({ ...text, message: long, textCount: 2 });
    expect(second.title).toBe('2 texts from wavespestcontrol.com');
    expect(second.body.length).toBeLessThanOrEqual(110);
    expect(second.body).toMatch(/^“Hi there, I have roaches .*…” — unknown sender \*\*\*0101$/);
    expect(second.detail).toBe(long);
    const photo = TRIGGER_REGISTRY.new_lead.build({ ...text, message: '' });
    expect(photo.body).toBe('Photo message — unknown sender ***0101');
    expect(photo.detail).toBeUndefined();

    // A name on file for the number leads instead of the bare number (owner 2026-11-04), with the line they texted.
    const named = TRIGGER_REGISTRY.new_lead.build({ ...text, name: 'Jane Fixture', message: 'Do you treat roaches?', textCount: 2 });
    expect(named.title).toBe('2 texts from Jane Fixture');
    expect(named.body).toBe('“Do you treat roaches?” — via wavespestcontrol.com');
  });

  test('SMS reply trigger leads with a lead\'s CALL / TEXT choice and is unchanged without it', () => {
    const base = { fromName: 'Dana Example', message: 'Call', threadId: 'customer-123', twilioSid: 'SM1' };
    const call = TRIGGER_REGISTRY.sms_reply.build({ ...base, leadPreference: 'call', textCount: 1 });
    const text = TRIGGER_REGISTRY.sms_reply.build({ ...base, leadPreference: 'text', textCount: 2 });
    const plain = TRIGGER_REGISTRY.sms_reply.build({ ...base, textCount: 1 });
    const plainMany = TRIGGER_REGISTRY.sms_reply.build({ ...base, textCount: 3 });
    expect(call.title).toBe('Wants a call: Dana Example');
    expect(text.title).toBe('Prefers text: Dana Example (2 texts)');
    expect(plain.title).toBe('SMS from Dana Example');
    expect(plainMany.title).toBe('3 texts from Dana Example');
    // Body and link are identical with or without the preference.
    expect(call.body).toBe(plain.body);
    expect(call.link).toBe(plain.link);
  });

  test('SMS reply trigger masks fallback phone and redacts sensitive message text', () => {
    const built = TRIGGER_REGISTRY.sms_reply.build({
      fromPhone: '+19415551234',
      message: 'Call me at +19415551234 or test@example.com near 1000 Riverside Drive',
      threadId: 'customer-123',
    });

    expect(built.title).toBe('SMS from ***1234');
    expect(built.body).toContain('***1234');
    expect(built.body).toContain('t***@example.com');
    expect(built.body).toContain('[address]');
    expect(built.body).not.toContain('+19415551234');
    expect(built.body).not.toContain('test@example.com');
    expect(built.body).not.toContain('1000 Riverside Drive');
    expect(built.link).toBe('/admin/communications?thread=customer-123');
  });

  test('job complete bell opens that visit on its day (the dispatch page reads appointment + date, not service)', () => {
    const base = { techName: 'Adam', serviceName: 'Pest Control', customerName: 'Pat Demo' };
    expect(TRIGGER_REGISTRY.job_complete.build({ ...base, serviceId: 'svc-1', serviceDate: '2026-10-28' }).link)
      .toBe('/admin/dispatch?tab=schedule&date=2026-10-28&appointment=svc-1');
    // No date: the page cannot find the visit, so fall back to the plain schedule.
    expect(TRIGGER_REGISTRY.job_complete.build({ ...base, serviceId: 'svc-1' }).link).toBe('/admin/schedule');
    expect(TRIGGER_REGISTRY.job_complete.build(base).link).toBe('/admin/schedule');
  });

  test('SEO sync failure links to the Advisor view the SEO page reads', () => {
    const built = TRIGGER_REGISTRY.seo_sync_failed.build({ source: 'GSC', reason: 'quota' });
    expect(built.link).toBe('/admin/seo?workspace=command&view=advisor');
  });

  test('newsletter notices open History and no longer point at the removed composer', () => {
    // Owner 2026-10-30: the weekly issue is autonomous; there is no Compose tab.
    const draft = TRIGGER_REGISTRY.newsletter_autopilot_draft.build({ subject: 'Weekly', eventCount: 6 });
    expect(draft.link).toBe('/admin/newsletter?tab=history');
    expect(draft.body).toMatch(/It is in Newsletter → History\.$/);
    expect(draft.body).not.toMatch(/send when ready/i);
    expect(TRIGGER_REGISTRY.newsletter_proof_sent.build({ sendId: 'send-7', subject: 'x', recipient: 'r', recipientCount: 1 }).link).toBe('/admin/newsletter?tab=history');
    const blocked = TRIGGER_REGISTRY.newsletter_proof_blocked.build({ sendId: 'send-7', subject: 'x', errors: ['e'] });
    expect(blocked.link).toBe('/admin/newsletter?tab=history');
    expect(blocked.body).toMatch(/Nothing was sent\.$/);
    expect(blocked.body).not.toMatch(/composer/i);
    // A planned issue's outcome (its settle step) is told in its own words: some readers may have got
    // it, so never "did not pass the send gate" or "Nothing was sent".
    const outcome = TRIGGER_REGISTRY.newsletter_proof_blocked.build({ sendId: 'send-7', subject: 'x', errors: ['Did not go out: its send failed after 40 of 85 readers got it'], outcome: true });
    expect(outcome.body).toBe('"x": Did not go out: its send failed after 40 of 85 readers got it.');
    expect(TRIGGER_REGISTRY.newsletter_send_not_dispatched).toBeUndefined();
    expect(TRIGGER_REGISTRY.pest_insider_draft).toBeUndefined();
    for (const type of Object.keys(TRIGGER_REGISTRY).filter((t) => t.startsWith('newsletter_'))) {
      expect(TRIGGER_REGISTRY[type].build({ sendId: 'send-7' }).link).not.toMatch(/tab=compose/);
    }
  });

  test('KB audit trigger summarizes flagged entries for the admin bell', () => {
    const built = TRIGGER_REGISTRY.kb_audit_flagged.build({
      count: 2,
      entries: [
        { title: 'Rodent Service Phases', summary: 'Correct the RUP claim.' },
        { title: 'SEO Strategy', summary: 'Address the doorway-page risk.' },
      ],
    });

    expect(built.title).toBe('KB audit flagged 2 entries');
    expect(built.body).toContain('Rodent Service Phases: Correct the RUP claim.');
    expect(built.body).toContain('SEO Strategy: Address the doorway-page risk.');
    expect(built.link).toBe('/admin/knowledge?tab=health');
  });

  test('KB audit trigger names where a generated entry is fixed', () => {
    const built = TRIGGER_REGISTRY.kb_audit_flagged.build({
      count: 1,
      entries: [{ title: 'Sample SC', summary: 'Formulation missing.', fixLabel: 'Products catalog' }],
    });

    expect(built.body).toBe('Sample SC (fix in Products catalog): Formulation missing.');
  });

  test('legacy internal admin SMS redirects have a generic notification trigger', () => {
    const built = TRIGGER_REGISTRY.internal_admin_alert.build({
      title: 'Tax Deadline Alert',
      body: 'Two filings need review.',
      link: '/admin/tax',
    });

    expect(built).toEqual({
      title: 'Tax Deadline Alert',
      body: 'Two filings need review.',
      link: '/admin/tax',
    });
  });

  test('promise-chaser copy always states when the caller called — dispatched only by the durable sweep, after the call already ended', () => {
    const built = TRIGGER_REGISTRY.promise_chaser.build({
      name: 'Fixture Lead', what: 'callback', when: 'Sep 26, 2:00 PM', calledAtLabel: '4:15 PM',
    });
    expect(built.body).toBe('Fixture Lead called at 4:15 PM. We still owe them a callback promised Sep 26, 2:00 PM.');
    expect(built.body).not.toContain('calling in now');
  });

  test('promise-chaser headline and body lead with the caller name; with no name, the formatted number in both (owner 2026-10-21, 2026-11-04)', () => {
    const named = TRIGGER_REGISTRY.promise_chaser.build({
      name: 'Martin Fixtureson', phone: '+19415550199', what: 'quote', when: 'Sun, Oct 19 at 3:50 PM', calledAtLabel: '12:31 PM',
    });
    expect(named.title).toBe('Martin Fixtureson called back — we still owe a quote');
    const unnamed = TRIGGER_REGISTRY.promise_chaser.build({
      name: null, phone: '+19415550199', what: 'quote', when: 'Sun, Oct 19 at 3:50 PM', calledAtLabel: '12:31 PM',
    });
    expect(unnamed.title).toBe('(941) 555-0199 called back — we still owe a quote');
    // The body names the caller the way the headline does, never the raw +1 number.
    expect(unnamed.body).toBe('(941) 555-0199 called at 12:31 PM. We still owe them a quote promised Sun, Oct 19 at 3:50 PM.');
    expect(TRIGGER_REGISTRY.promise_chaser.build({ what: 'callback' }).title).toBe('A lead called back — we still owe a callback');
  });

  test('bundle quote trigger distinguishes inquiry from self-applied bundle', () => {
    const inquiry = TRIGGER_REGISTRY.bundle_quote_requested.build({
      customerName: 'Existing Appointment Demo',
      suggestedService: 'Lawn Care',
      previousTier: 'Bronze',
      estimateId: 'estimate-123',
    });

    expect(inquiry).toEqual({
      title: 'Bundle inquiry: Existing Appointment Demo',
      body: 'Interested in adding Lawn Care to Bronze plan',
      link: '/admin/estimates?estimateId=estimate-123',
    });

    const selfApplied = TRIGGER_REGISTRY.bundle_quote_requested.build({
      customerName: 'Existing Appointment Demo',
      suggestedService: 'Lawn Care',
      bundled: true,
      newTier: 'Silver',
      newMonthly: 112.5,
      estimateId: 'estimate-123',
    });

    expect(selfApplied).toEqual({
      title: 'Bundle self-applied: Existing Appointment Demo',
      body: 'Added Lawn Care \u2192 Silver @ $112.50/mo',
      link: '/admin/estimates?estimateId=estimate-123',
    });

    // When the customer is known, deep-link to the Customer 360 requests panel \u2014
    // that's the only surface where staff can mark the add-on request handled now
    // that /admin/requests is gone.
    const withCustomer = TRIGGER_REGISTRY.bundle_quote_requested.build({
      customerName: 'Existing Appointment Demo',
      suggestedService: 'Lawn Care',
      previousTier: 'Bronze',
      estimateId: 'estimate-123',
      customerId: 'cust-789',
    });
    expect(withCustomer.link).toBe('/admin/customers?customerId=cust-789');
  });

  test('the add-service bell carries its request id and customer on top of its metadata; with no request row, the build has none', () => {
    const payload = { customerName: 'Pat Fixture', suggestedService: 'Mosquito', previousTier: 'Bronze', customerId: 'cust-789', requestId: 'req-456' };
    expect(TRIGGER_REGISTRY.bundle_quote_requested.build(payload).alert).toEqual({ requestId: 'req-456', customerId: 'cust-789' });
    // a self-applied bundle has no request row; a request with no customer cannot be judged
    expect(TRIGGER_REGISTRY.bundle_quote_requested.build({ ...payload, requestId: undefined })).not.toHaveProperty('alert');
    expect(TRIGGER_REGISTRY.bundle_quote_requested.build({ ...payload, customerId: undefined })).not.toHaveProperty('alert');
  });

  test('notification body sanitizer redacts customer contact details across triggers', () => {
    const built = __private.sanitizeBuiltNotification({
      title: 'Admin alert for test@example.com',
      body: 'Text +19415551234 about 1000 Riverside Drive',
      link: '/admin/dashboard',
    });

    expect(built.title).toBe('Admin alert for t***@example.com');
    expect(built.body).toBe('Text ***1234 about [address]');
    expect(built.link).toBe('/admin/dashboard');
  });

  test('address redaction never starts at a clock time: the time stays, the street goes', () => {
    const at = (body) => __private.sanitizeBuiltNotification({ title: 't', body, link: '/admin' }).body;
    expect(at('Monday, Nov 2 at 8:00 AM at 421 Spring Ave')).toBe('Monday, Nov 2 at 8:00 AM at [address]');
    expect(at('Visit 8 AM at 421 Spring Ave')).toBe('Visit 8 AM at [address]');
    expect(at('Tue 10:30 am, 12 Oak Dr')).toBe('Tue 10:30 am, [address]');
    expect(at('Address:421 Spring Ave')).toBe('Address:[address]');
  });

  test('phone redaction leaves digit runs inside identifiers alone', () => {
    // payment_failed: any non-exempt trigger — twilio_failure is
    // allowContactDetails (owner ruling 2026-07-30) and skips redaction.
    const safe = __private.sanitizeNotificationPayload('payment_failed', {
      // Hashed dedupe keys and hex digests contain 10+ digit runs ~3% of the
      // time; masking them corrupted the stored key so dedupe never matched.
      dedupeKey: 'twilio:1a2345678901bcde',
      requestId: 'req-1234567890abcdef',
      message: 'twilio:1234567890abcdef retry +19415551234 later',
    });

    expect(safe.dedupeKey).toBe('twilio:1a2345678901bcde');
    expect(safe.requestId).toBe('req-1234567890abcdef');
    // Digit run glued to hex tail is preserved; the real phone still masks.
    expect(safe.message).toBe('twilio:1234567890abcdef retry ***1234 later');
  });

  test('id lists pass verbatim: a UUID with a phone-like digit tail is never masked', () => {
    const tailUuid = '14f3d827-0191-4701-8123-295768912345';
    const safe = __private.sanitizeNotificationPayload('payment_failed', {
      allocationInvoiceIds: [tailUuid, '22222222-2222-4222-8222-222222222222'],
      event_ids: [tailUuid],
      message: 'retry +19415551234 later',
    });
    expect(safe.allocationInvoiceIds).toEqual([tailUuid, '22222222-2222-4222-8222-222222222222']);
    expect(safe.event_ids).toEqual([tailUuid]);
    expect(safe.message).toBe('retry ***1234 later');
  });

  test('phone redaction masks extension-suffixed numbers by the PHONE last four', () => {
    const safe = __private.sanitizeNotificationPayload('payment_failed', {
      message: 'call +19415551234x123 or 19415552222 ext 99 today',
    });

    // The identifying suffix comes from the phone itself, never the
    // extension digits; the extension is consumed and dropped.
    expect(safe.message).toBe('call ***1234 or ***2222 today');
  });

  test('phone redaction still masks URL-encoded numbers', () => {
    const safe = __private.sanitizeNotificationPayload('payment_failed', {
      message: 'Lookup phone=%2B19415551212&Fields=caller_name failed',
    });

    expect(safe.message).toBe('Lookup phone=***1212&Fields=caller_name failed');
  });

  test('notification metadata payload sanitizer does not persist raw contact fields', () => {
    const safe = __private.sanitizeNotificationPayload('new_lead', {
      phone: '+18182079399',
      email: 'lead@example.com',
      address: '1000 Riverside Drive',
      message: 'Reach me at +18182079399 from 1000 Riverside Drive',
      nested: {
        body: 'Email lead@example.com',
      },
    });

    expect(safe).toEqual({
      phone: '***9399',
      email: 'l***@example.com',
      address: '[address]',
      message: 'Reach me at ***9399 from [address]',
      nested: {
        body: 'Email l***@example.com',
      },
    });
  });
});

describe('triggerNotification bell outcome', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.mockImplementation((table) => (
      table === 'technicians' ? tableMock([{ id: 'admin-1' }]) : tableMock([])
    ));
  });

  test('pushOnly re-sends the push without writing a second bell row (missed-call push retry)', async () => {
    const PushService = require('../services/push-notifications');
    PushService.sendToAdminUsers.mockClear();
    const stats = await triggerNotification('customer_missed_call', { customerId: null, name: 'Test Caller', phone: '+19415550100', callLogId: 'call-1' },
      { pushOnly: true });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect(stats.bellWritten).toBe(false);
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(1);
    expect(PushService.sendToAdminUsers.mock.calls[0][1]('admin-1').tag).toBe('waves-customer_missed_call-call-1');
    // Without the option the same call writes its bell as before.
    await triggerNotification('customer_missed_call', { customerId: null, name: 'Test Caller', phone: '+19415550100', callLogId: 'call-1' });
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
  });

  // A quiet missed call's bell row is titled likely robocall; its push goes only when no bell row
  // was written (missed-call-bell.js pushGuard) and keeps the ordinary caller title (pre-push audit r23).
  test('a missed-call push carries its push-only title while the bell row keeps its own', async () => {
    const PushService = require('../services/push-notifications');
    PushService.sendToAdminUsers.mockClear();
    await triggerNotification('customer_missed_call', { customerId: null, name: 'likely robocall (GBP — Parrish)', pushName: 'unknown caller (GBP — Parrish)', phone: '+19415550100', callLogId: 'call-2' });
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(NotificationService.notifyAdmin.mock.calls[0][1]).toBe('Missed call — likely robocall (GBP — Parrish)');
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(1);
    expect(PushService.sendToAdminUsers.mock.calls[0][1]('admin-1').title).toBe('Missed call — unknown caller (GBP — Parrish)');
    // With no push name the push carries the bell's title, as before.
    PushService.sendToAdminUsers.mockClear();
    await triggerNotification('customer_missed_call', { customerId: null, name: 'unknown caller (GBP — Parrish)', phone: '+19415550100', callLogId: 'call-3' });
    expect(PushService.sendToAdminUsers.mock.calls[0][1]('admin-1').title).toBe('Missed call — unknown caller (GBP — Parrish)');
  });

  test('passes feed option through to bell metadata so quieted robocall rows stay Activity-only', async () => {
    NotificationService.notifyAdmin.mockClear();
    await triggerNotification(
      'customer_missed_call',
      { customerId: null, name: 'likely robocall (GBP — Parrish)', pushName: 'unknown caller (GBP — Parrish)', phone: '+19415550100', callLogId: 'call-robo' },
      { feed: 'activity' },
    );
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(NotificationService.notifyAdmin.mock.calls[0][3].metadata.feed).toBe('activity');
  });

  // A banner for a bell row its writer rang under bell: true keeps that authorization, so a type the
  // policy would otherwise silence (one with no customer declaration) still gets its banner.
  test.each(['dashboard_alert'])(
    'policy on: a %s banner pushes only as bellAuthorized pushOnly', async (key) => {
      const PushService = require('../services/push-notifications');
      const bellPolicy = require('../services/notification-bell-policy');
      bellPolicy.clearOverrideCache();
      const gateSpy = jest.spyOn(bellPolicy, 'isBellPolicyEnabled').mockReturnValue(true);
      db.mockImplementation((table) => (
        table === 'technicians' ? tableMock([{ id: 'admin-1', role: 'admin' }]) : tableMock([])
      ));
      const payload = { alertRowId: 'n-1', alertTitle: 'Comms — follow up', alertBody: 'Body.', alertLink: '/admin', customerId: 'cust-1' };
      try {
        PushService.sendToAdminUsers.mockClear();
        const plain = await triggerNotification(key, payload, { pushOnly: true, adminOnly: true });
        expect(plain.policySilenced).toBe(true);
        expect(PushService.sendToAdminUsers).not.toHaveBeenCalled();
        const notPushOnly = await triggerNotification(key, payload, { bellAuthorized: true });
        expect(notPushOnly.policySilenced).toBe(true);
        expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
        const banner = await triggerNotification(key, payload, { pushOnly: true, adminOnly: true, bellAuthorized: true });
        expect(Boolean(banner.policySilenced)).toBe(false);
        expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(1);
        expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
      } finally {
        gateSpy.mockRestore();
        bellPolicy.clearOverrideCache();
      }
    },
  );

  test('an iPhone alert sound rides on the admin push only when the Sound switch is on and the trigger has one', async () => {
    const PushService = require('../services/push-notifications');
    const soundPref = (soundEnabled) => (table) => (
      table === 'technicians' ? tableMock([{ id: 'admin-1' }])
        : table === 'notification_preferences'
          ? tableMock([{ admin_user_id: 'admin-1', trigger_key: 'customer_missed_call', bell_enabled: true, push_enabled: true, sound_enabled: soundEnabled }])
          : tableMock([]));
    const missed = { customerId: null, name: 'Test Caller', phone: '+19415550100', callLogId: 'call-1' };
    const pushFor = async (trigger, payload) => {
      PushService.sendToAdminUsers.mockClear();
      await triggerNotification(trigger, payload, { pushOnly: true });
      return PushService.sendToAdminUsers.mock.calls[0][1]('admin-1');
    };
    db.mockImplementation(soundPref(true));
    expect(await pushFor('customer_missed_call', missed)).toMatchObject({ sound: 'waves-missed-call.caf', silent: false });
    expect(await pushFor('portal_ask', { itemKey: 'request:r-9', title: 't', body: 'b' })).toMatchObject({ sound: 'waves-text.caf' });
    // An alert type with no file sends no sound, so APNs plays the default.
    expect(await pushFor('twilio_failure', {})).not.toHaveProperty('sound');
    // Sound switch off: the push stays silent and names no file.
    db.mockImplementation(soundPref(false));
    const quiet = await pushFor('customer_missed_call', missed);
    expect(quiet).toMatchObject({ silent: true, vibrate: [0] });
    expect(quiet).not.toHaveProperty('sound');
  });

  test('beforeHandoff reaches the push service\'s per-device check, and a fan-out it stopped part way keeps its count', async () => {
    const PushService = require('../services/push-notifications');
    db.mockImplementation((table) => (
      table === 'technicians' ? tableMock([{ id: 'admin-1', role: 'admin' }])
        : table === 'notification_preferences'
          ? tableMock([{ admin_user_id: 'admin-1', trigger_key: 'lead_call_reminder', bell_enabled: true, push_enabled: true, sound_enabled: true }])
          : tableMock([])));
    // Two devices, as the push service runs them (push-notifications-before-handoff.test.js): the check before each
    // handoff; a false answer stops that device and every later one.
    PushService.sendToAdminUsers.mockClear();
    PushService.sendToAdminUsers.mockImplementationOnce(async (_ids, _payload, opts) => {
      const results = [];
      for (let device = 0; device < 2; device += 1) {
        if ((await opts.beforeHandoff()) === false) {
          return { subscriptions: 2, sent: results.length, expired: 0, failed: 0, skipped: 2 - results.length, results, superseded: true };
        }
        results.push({ sent: true });
      }
      return { subscriptions: 2, sent: 2, expired: 0, failed: 0, skipped: 0, results };
    });
    const answers = [true, false];
    const beforeHandoff = jest.fn(async () => answers.shift());
    const expiresAt = '2026-11-09T23:00:00.000Z';
    const stats = await triggerNotification('lead_call_reminder', { alertRowId: 'n-1', alertTitle: 'Leads — call Pat Sample back', alertBody: 'b', expiresAt },
      { pushOnly: true, adminOnly: true, bellAuthorized: true, beforePush: async () => true, beforeHandoff });
    // The reminder's expiry reaches every device's payload (web push TTL, apns-expiration, FCM ttl).
    expect(PushService.sendToAdminUsers.mock.calls[0][1]('admin-1')).toMatchObject({ expiresAt });
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(1);
    expect(PushService.sendToAdminUsers.mock.calls[0][2].beforeHandoff).toBe(beforeHandoff);
    expect(beforeHandoff).toHaveBeenCalledTimes(2);
    // One device has the push: the count stays, it is not read as "stopped before the push".
    expect(stats.push).toMatchObject({ sent: 1, superseded: true });
  });

  test('pushExpiryFor: the lead reminders\' push carries its own expiry; no other trigger reads one from its payload', () => {
    expect(__private.pushExpiryFor('lead_call_reminder', { expiresAt: '2026-11-09T23:00:00.000Z' })).toEqual({ expiresAt: '2026-11-09T23:00:00.000Z' });
    expect(__private.pushExpiryFor('lead_call_reminder', {})).toEqual({});
    expect(__private.pushExpiryFor('lead_call_reminder', { expiresAt: 'not a time' })).toEqual({});
    expect(__private.pushExpiryFor('new_lead', { expiresAt: '2026-11-09T23:00:00.000Z' })).toEqual({});
  });

  test('portal_ask is a pushOnly page: it writes no bell row and pushes one banner tagged by the ask', async () => {
    const PushService = require('../services/push-notifications');
    PushService.sendToAdminUsers.mockClear();
    const trigger = TRIGGER_REGISTRY.portal_ask;
    expect(trigger).toEqual(expect.objectContaining({ label: 'Customer asked in the app', priority: 'high', group: 'Communication', adminRoleOnly: true }));
    expect(trigger.rule).toEqual({ area: 'Comms', severity: 'needs-you', who: 'person', expiryDays: 30, contact: true });
    const payload = { itemKey: 'request:r-1', title: 'Answer a portal request', body: 'Pat S. sent a pest control request', link: '/admin/customers?customerId=c-1' };
    await triggerNotification('portal_ask', payload, { pushOnly: true });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(1);
    const sent = PushService.sendToAdminUsers.mock.calls[0][1]('admin-1');
    expect(sent.tag).toBe('waves-portal_ask-request:r-1');
    expect(sent.title).toBe('Answer a portal request');
    expect(sent.body).toBe('Pat S. sent a pest control request');
    // A fallback link when the payload carries none.
    expect(trigger.build({ title: 't' }).link).toBe('/admin/communications');
  });

  test('portal_ask re-alerts on a repeat ask in the same chat: same banner tag, renotify on', async () => {
    const PushService = require('../services/push-notifications');
    PushService.sendToAdminUsers.mockClear();
    const payload = { itemKey: 'portal-chat-escalation:esc-7', title: 'Reply to a portal chat', body: 'Pat S. asked about scheduling' };
    await triggerNotification('portal_ask', payload, { pushOnly: true });
    await triggerNotification('portal_ask', { ...payload, body: 'Pat S. asked about pricing' }, { pushOnly: true });
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(2);
    for (const [, build] of PushService.sendToAdminUsers.mock.calls) {
      expect(build('admin-1')).toMatchObject({ tag: 'waves-portal_ask-portal-chat-escalation:esc-7', renotify: true });
    }
  });

  test('portal_ask redacts a phone number or email that slipped into the text', async () => {
    const PushService = require('../services/push-notifications');
    PushService.sendToAdminUsers.mockClear();
    await triggerNotification('portal_ask', { itemKey: 'request:r-2', title: 'Answer a portal request', body: 'Pat S. wrote pat@example.com or 941-555-0100' }, { pushOnly: true });
    const sent = PushService.sendToAdminUsers.mock.calls[0][1]('admin-1');
    expect(sent.body).not.toMatch(/pat@example\.com|941-555-0100/);
  });

  test('a keyed SMS replay reuses its committed bell and does not push again', async () => {
    NotificationService.notifyAdmin.mockResolvedValueOnce({ id: 'committed-bell', deduped: true });
    expect(await triggerNotification('sms_reply', { twilioSid: 'SM-synthetic-replay' },
      { dedupeKey: 'sms-reply:SM-synthetic-replay' })).toMatchObject({ bellWritten: true, deduped: true, push: null });
    expect(require('../services/push-notifications').sendToAdminUsers).not.toHaveBeenCalled();
  });

  // A planned Waves Pest Insider issue's outcome alert is keyed per issue: a hit is the settle
  // step's retry of an alert that landed before its row was marked told.
  test('a keyed send-stop alert retry reuses its bell and does not push again', async () => {
    NotificationService.notifyAdmin.mockResolvedValueOnce({ id: 'outcome-bell', deduped: true });
    expect(await triggerNotification('newsletter_proof_blocked', { sendId: 'send-7', subject: 'x', errors: ['e'] },
      { dedupeKey: 'pest-insider-outcome:issue-1' })).toMatchObject({ bellWritten: true, deduped: true, push: null });
    expect(require('../services/push-notifications').sendToAdminUsers).not.toHaveBeenCalled();
  });

  // Sweep #7303 B1: Sandy's hot-lead page is keyed per call, so a dedupe hit is a
  // reconnect's or the hourly sweep's retry of a page that already landed.
  test('a keyed hot-lead page retry reuses its bell and does not push again', async () => {
    NotificationService.notifyAdmin.mockResolvedValueOnce({ id: 'hot-bell', deduped: true });
    expect(await triggerNotification('relay_hot_lead', { title: 'Leads — call back Pat Rivera now', callSid: 'CA-synthetic' },
      { dedupeKey: 'relay-hot-lead:CA-synthetic' })).toMatchObject({ bellWritten: true, deduped: true, push: null });
    expect(require('../services/push-notifications').sendToAdminUsers).not.toHaveBeenCalled();
  });

  test('the hot-lead page writes its composed parts and full text onto the bell row', async () => {
    const alert = { area: 'Leads', severity: 'needs-you', who: 'person', contact: true, subject: { type: 'lead', id: 'l-9' }, doneWhen: 'urgent_caller_called_back' };
    await triggerNotification('relay_hot_lead', {
      title: 'Leads — call back Pat Rivera now', body: 'Sandy flagged the call urgent.', detail: 'Pat Rivera\nCall them back.',
      link: '/admin/leads?leadId=l-9', alert, callSid: 'CA-synthetic',
    }, { dedupeKey: 'relay-hot-lead:CA-synthetic' });
    const [category, title, body, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect([category, title, body]).toEqual(['new_lead', 'Leads — call back Pat Rivera now', 'Sandy flagged the call urgent.']);
    expect(opts).toMatchObject({
      link: '/admin/leads?leadId=l-9', detail: 'Pat Rivera\nCall them back.', dedupeKey: 'relay-hot-lead:CA-synthetic',
      metadata: { ...alert, triggerKey: 'relay_hot_lead' },
    });
  });

  // One bell row per conversation (owner 2026-10-01): a known sender's next text
  // rewrites the standing thread row. That is a NEW message, so its push goes.
  test('a thread row refreshed by a new text still pushes, and asks notifyAdmin to refresh and bump it', async () => {
    NotificationService.notifyAdmin.mockResolvedValueOnce({ id: 'thread-row', deduped: true, refreshed: true, rung: true });
    const PushService = require('../services/push-notifications');
    PushService.sendToAdminUsers.mockClear();
    const stats = await triggerNotification('sms_reply', { threadId: 'cust-1', twilioSid: 'SM-2', message: 'Second text', textCount: 2 },
      { dedupeKey: 'sms-thread:cust-1', refreshOnDedupe: true, bumpOnRefresh: true });
    expect(stats.bellWritten).toBe(true);
    expect(stats.deduped).toBeUndefined();
    const [, title, body, opts] = NotificationService.notifyAdmin.mock.calls.at(-1);
    expect(title).toBe('2 texts from unknown');
    expect(body).toBe('Second text');
    expect(opts).toMatchObject({ dedupeKey: 'sms-thread:cust-1', refreshOnDedupe: true, bumpOnRefresh: true, link: '/admin/communications?thread=cust-1&message=SM-2' });
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(1);
  });

  test('refreshPayload becomes a lock-time standingRefresh: an older message keeps the row content, a newer one rebuilds it with the new count', async () => {
    const payload = { threadId: 'cust-1', fromName: 'Dana Example', twilioSid: 'SM-new', message: 'Newer text', textCount: 1 };
    NotificationService.notifyAdmin.mockResolvedValueOnce({ id: 'thread-row', deduped: true, refreshed: true });
    await triggerNotification('sms_reply', payload, {
      dedupeKey: 'sms-thread:cust-1', refreshOnDedupe: true, bumpOnRefresh: true,
      refreshPayload: (_row, base) => ({ payload: { textCount: base.textCount + 1 }, keepContent: base.twilioSid === 'SM-held' }),
    });
    const { standingRefresh } = NotificationService.notifyAdmin.mock.calls.at(-1)[3];
    const row = { body: 'Held text', link: '/admin/communications?thread=cust-1&message=SM-held', detail: null };
    const kept = await standingRefresh(row, { payload: { threadId: 'cust-1', fromName: 'Dana Example', twilioSid: 'SM-held', textCount: 2 } });
    expect(kept).toMatchObject({ title: '3 texts from Dana Example', body: 'Held text', link: row.link, quiet: true });
    expect(kept.metadata.payload).toMatchObject({ twilioSid: 'SM-held', textCount: 3 });
    const took = await standingRefresh(row, { payload: { twilioSid: 'SM-older', textCount: 2 } });
    expect(took).toMatchObject({ title: '3 texts from Dana Example', body: 'Newer text', link: '/admin/communications?thread=cust-1&message=SM-new' });
    expect(took.quiet).toBeUndefined();
    expect(took.metadata.payload).toMatchObject({ twilioSid: 'SM-new', textCount: 3 });
  });

  // The bell title always matches the text the row displays: a label belongs to ONE text,
  // the next newer text replaces it, an older late text cannot move it.
  describe('lead CALL / TEXT label on a standing thread row', () => {
    const ring = async (payload, keepOlder) => {
      NotificationService.notifyAdmin.mockResolvedValueOnce({ id: 'thread-row', deduped: true, refreshed: true });
      await triggerNotification('sms_reply', { threadId: 'cust-1', fromName: 'Dana Example', message: 'x', textCount: 1, ...payload }, {
        dedupeKey: 'sms-thread:cust-1', refreshOnDedupe: true, bumpOnRefresh: true,
        refreshPayload: (_row, base) => ({ payload: { textCount: base.textCount + 1 }, keepContent: keepOlder }),
      });
      return NotificationService.notifyAdmin.mock.calls.at(-1)[3].standingRefresh;
    };
    const row = { body: 'Held text', link: '/admin/communications?thread=cust-1&message=SM-held', detail: null };

    test('a newer plain text replaces the label', async () => {
      const refresh = await ring({ twilioSid: 'SM-new', message: 'ants again' }, false);
      const took = await refresh(row, { payload: { twilioSid: 'SM-held', leadPreference: 'call', textCount: 1 } });
      expect(took.title).toBe('2 texts from Dana Example');
      expect(took.metadata.payload.leadPreference).toBeUndefined();
    });

    test('a newer CALL text labels the row', async () => {
      const refresh = await ring({ twilioSid: 'SM-new', message: 'Call', leadPreference: 'call' }, false);
      const took = await refresh(row, { payload: { twilioSid: 'SM-held', textCount: 1 } });
      expect(took.title).toBe('Wants a call: Dana Example (2 texts)');
      expect(took.metadata.payload.leadPreference).toBe('call');
    });

    // Customer text alerts carry Call + Handled (owner 2026-12-04 "fast path"):
    // prefer valid Twilio smsSid so Call dials the exact number that texted (including unknown senders),
    // falling back to customerId, and to Handled-only when neither valid id is present. An older late text
    // keeps the newer text's buttons so it never overwrites the standing row's Call target.
    test('Call + Handled rides on every customer text (smsSid preferred, fallback customerId); older late texts keep the newer row buttons', async () => {
      const LEAD = '00000000-0000-4000-8000-0000000000e1';
      const SID_HELD = 'SM11111111111111111111111111111111';
      const SID_NEW = 'SM22222222222222222222222222222222';
      const SID_OLD = 'SM33333333333333333333333333333333';
      const HANDLED = { id: 'handled', label: 'Handled' };
      const HANDLED_ONLY = { kind: 'close_note', items: [HANDLED] };
      const callFor = (args) => ({ kind: 'call_back', items: [expect.objectContaining({ id: 'call', label: 'Call', args }), HANDLED] });
      const { mergeRefreshMetadata } = jest.requireActual('../services/notification-service')._private;
      const written = async (emission, keepOlder, existingMeta) => {
        const refresh = await ring(emission, keepOlder);
        const { metadata } = NotificationService.notifyAdmin.mock.calls.at(-1)[3];
        const adjusted = await refresh(row, existingMeta);
        return mergeRefreshMetadata(existingMeta, { ...metadata, ...adjusted.metadata }, false);
      };

      // Unknown sender with valid smsSid still gets Call (dials exact texter via sms_log) + Handled.
      expect(TRIGGER_REGISTRY.sms_reply.build({ fromPhone: '+19415550199', twilioSid: SID_NEW, message: 'hi' }).alert.buttons)
        .toEqual(callFor({ smsSid: SID_NEW }));
      // Non-Twilio sid falls back to customerId; neither falls back to Handled-only.
      expect(TRIGGER_REGISTRY.sms_reply.build({ threadId: LEAD, twilioSid: 'SM-short', message: 'hi' }).alert.buttons)
        .toEqual(callFor({ customerId: LEAD }));
      expect(TRIGGER_REGISTRY.sms_reply.build({ fromName: 'Unknown', message: 'hi' }).alert.buttons)
        .toEqual(HANDLED_ONLY);

      const held = { fromName: 'Dana Example', threadId: LEAD, twilioSid: SID_HELD, textCount: 1 };
      // A newer text updates Call to the newer text's smsSid.
      expect((await written({ threadId: LEAD, twilioSid: SID_NEW, message: 'ants again' }, false, { payload: held, buttons: callFor({ smsSid: SID_HELD }) })).buttons)
        .toEqual(callFor({ smsSid: SID_NEW }));
      // An older late text keeps the newer text's smsSid in buttons.
      expect((await written({ threadId: LEAD, twilioSid: SID_OLD, message: 'earlier' }, true, { payload: held, buttons: callFor({ smsSid: SID_HELD }) })).buttons)
        .toEqual(callFor({ smsSid: SID_HELD }));
    });

    test('an OLDER late text cannot change the title: not add a label, not remove one', async () => {
      const olderCall = await ring({ twilioSid: 'SM-old', message: 'Call', leadPreference: 'call' }, true);
      const plainRow = await olderCall(row, { payload: { fromName: 'Dana Example', threadId: 'cust-1', twilioSid: 'SM-held', textCount: 1 } });
      expect(plainRow.title).toBe('2 texts from Dana Example');
      expect(plainRow.metadata.payload.leadPreference).toBeUndefined();
      const olderPlain = await ring({ twilioSid: 'SM-old', message: 'hello' }, true);
      const labelled = await olderPlain(row, { payload: { fromName: 'Dana Example', threadId: 'cust-1', twilioSid: 'SM-held', leadPreference: 'text', textCount: 1 } });
      expect(labelled.title).toBe('Prefers text: Dana Example (2 texts)');
      expect(labelled.metadata.payload.leadPreference).toBe('text');
    });
  });

  test('a thread row hit with identical content (a replayed text) is not a refresh and does not push again', async () => {
    NotificationService.notifyAdmin.mockResolvedValueOnce({ id: 'thread-row', deduped: true });
    const PushService = require('../services/push-notifications');
    PushService.sendToAdminUsers.mockClear();
    const stats = await triggerNotification('sms_reply', { threadId: 'cust-1', twilioSid: 'SM-2', message: 'Second text', textCount: 2 },
      { dedupeKey: 'sms-thread:cust-1', refreshOnDedupe: true, bumpOnRefresh: true });
    expect(stats).toMatchObject({ bellWritten: true, deduped: true, push: null });
    expect(PushService.sendToAdminUsers).not.toHaveBeenCalled();

    // The same for an unknown sender's thread row on a website line (new_lead, refreshed in place); a keyed
    // new_lead that is not a thread row still pushes on a hit.
    const sid = `SM${'0123456789abcdef'.repeat(2)}`;
    const text = { name: 'Jane Fixture', twilioSid: sid, phone: '+12025550101', message: 'Second text', source: 'wavespestcontrol.com', textCount: 1 };
    NotificationService.notifyAdmin.mockResolvedValueOnce({ id: 'tracking-row', deduped: true });
    expect(await triggerNotification('new_lead', text, { dedupeKey: 'sms-tracking-thread:abc', refreshOnDedupe: true, bumpOnRefresh: true }))
      .toMatchObject({ bellWritten: true, deduped: true, push: null });
    expect(PushService.sendToAdminUsers).not.toHaveBeenCalled();
    // At rest the row's payload masks the sender's number (new_lead carries no contact details); the name on file stays.
    expect(NotificationService.notifyAdmin.mock.calls.at(-1)[3].metadata.payload).toMatchObject({ phone: '***0101', name: 'Jane Fixture' });
    // The sender's next text rewrites the row (a refresh, even after a close): that one pushes.
    NotificationService.notifyAdmin.mockResolvedValueOnce({ id: 'tracking-row', deduped: true, refreshed: true, rung: true });
    await triggerNotification('new_lead', { ...text, twilioSid: `SM${'fedcba9876543210'.repeat(2)}`, message: 'Third text' },
      { dedupeKey: 'sms-tracking-thread:abc', refreshOnDedupe: true, bumpOnRefresh: true });
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(1);
    // A plain dedupe hit on any keyed trigger skips pushing again by default
    // (including relay_unbooked_call and keyed new_lead), unless pushOnDedupe: true
    // is explicitly passed by a retry caller that fences push delivery itself.
    NotificationService.notifyAdmin.mockResolvedValueOnce({ id: 'keyed-lead-row', deduped: true });
    expect(await triggerNotification('new_lead', text, { dedupeKey: 'some-other-lead-key:abc' }))
      .toMatchObject({ bellWritten: true, deduped: true, push: null });
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(1);

    NotificationService.notifyAdmin.mockResolvedValueOnce({ id: 'unbooked-bell', deduped: true });
    expect(await triggerNotification('relay_unbooked_call', { callSid: 'CA-unbooked-1' }, { dedupeKey: 'relay-unbooked:CA-unbooked-1' }))
      .toMatchObject({ bellWritten: true, deduped: true, push: null });
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(1);

    NotificationService.notifyAdmin.mockResolvedValueOnce({ id: 'retry-bell', deduped: true });
    await triggerNotification('new_lead', text, { dedupeKey: 'some-other-lead-key:abc', pushOnDedupe: true });
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(2);
  });

  // A second same-day callback on the SAME open promise dedupes to the
  // committed bell — the promise-chaser bell's own dedupeKey — and must not
  // re-buzz the phone either, even though it is a genuinely new call.
  // Like sms_reply, a promise-chaser dedupe HIT skips the push. The sweep is
  // stateless and never retries a push, so a dedupe hit can only be a
  // concurrent dispatch of the same (promise, ET day) that already pushed.
  test('a promise-chaser dedupe hit does not push again (a concurrent dispatch already did)', async () => {
    NotificationService.notifyAdmin.mockResolvedValueOnce({ id: 'committed-bell', deduped: true });
    const stats = await triggerNotification('promise_chaser', { commitmentId: 'fixture-commitment-1', phone: '+19415550199' },
      { dedupeKey: 'waves-promise_chaser-fixture-commitment-1-2026-09-26' });
    expect(stats.deduped).toBe(true);
    expect(require('../services/push-notifications').sendToAdminUsers).not.toHaveBeenCalled();
  });

  test('push-only SMS recovery retains its message tag and avoids renotification', async () => {
    db.mockImplementation(table => tableMock(table === 'technicians' ? [{ id: 'admin-1' }]
      : [{ admin_user_id: 'admin-1', bell_enabled: false, push_enabled: true }]));
    const PushService = require('../services/push-notifications');
    const payload = { twilioSid: 'SM-synthetic-push-only' };
    await triggerNotification('sms_reply', payload, { dedupeKey: 'sms-reply:SM-synthetic-push-only' });
    await triggerNotification('sms_reply', payload, { dedupeKey: 'sms-reply:SM-synthetic-push-only' });
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(2);
    for (const [, build] of PushService.sendToAdminUsers.mock.calls) {
      expect(build('admin-1')).toMatchObject({ tag: 'waves-sms_reply-SM-synthetic-push-only', renotify: false });
    }
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  // With every admin bell-disabled, notifyAdmin's own dedupe lock (inside
  // the bell-enabled branch) never runs — the push tag has to carry the
  // dedupe identity on its own, same fix as the SMS case above.
  test('push-only promise-chaser callbacks tag by the bell dedupeKey and avoid renotification', async () => {
    db.mockImplementation(table => tableMock(table === 'technicians' ? [{ id: 'admin-1' }]
      : [{ admin_user_id: 'admin-1', bell_enabled: false, push_enabled: true }]));
    const PushService = require('../services/push-notifications');
    const payload = { commitmentId: 'fixture-commitment-2', phone: '+19415550199' };
    const dedupeKey = 'waves-promise_chaser-fixture-commitment-2-2026-09-26';
    await triggerNotification('promise_chaser', payload, { dedupeKey });
    await triggerNotification('promise_chaser', payload, { dedupeKey });
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(2);
    for (const [, build] of PushService.sendToAdminUsers.mock.calls) {
      expect(build('admin-1')).toMatchObject({ tag: dedupeKey, renotify: false });
    }
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('reports bellWritten false when the notification insert fails', async () => {
    // NotificationService.create catches insert errors and returns null —
    // callers deciding whether an alert was delivered must see the truth.
    NotificationService.notifyAdmin.mockResolvedValueOnce(null);

    const result = await triggerNotification('twilio_failure', { channel: 'sms' });

    expect(NotificationService.notifyAdmin).toHaveBeenCalled();
    expect(result.bellWritten).toBe(false);
  });

  test.each([
    ['sandy_provider_failure', 'AI call callback'],
    [undefined, 'Voicemail'],
  ])('callback title reflects the actual call source: %s', async (reason, label) => {
    NotificationService.notifyAdmin.mockResolvedValueOnce({ id: 'bell-fixture' });
    await triggerNotification('customer_voicemail_callback', { callLogId: 'call-fixture', reason });
    expect(NotificationService.notifyAdmin).toHaveBeenCalledWith('voicemail_callback', `${label} — Unknown caller`, expect.any(String), expect.any(Object));
  });

  test('relay callback ownership is checked by the bell transaction and a refused bell never pushes', async () => {
    const relayFailureCall = { callSid: 'CA-fixture', owner: 'owner-fixture' };
    NotificationService.notifyAdmin.mockResolvedValueOnce({ suppressed: true });
    const result = await triggerNotification('customer_voicemail_callback', { callLogId: 'call-fixture', phone: '+19415551234' }, { relayFailureCall });
    expect(NotificationService.notifyAdmin).toHaveBeenCalledWith('voicemail_callback', expect.any(String), expect.any(String), expect.objectContaining({ relayFailureCall, dedupeKey: 'relay-failure:CA-fixture' }));
    expect(result.bellWritten).toBe(false);
    expect(require('../services/push-notifications').sendToAdminUsers).not.toHaveBeenCalled();
  });

  test('reports the committed bell before slow push delivery completes', async () => {
    let completePush;
    const push = new Promise((resolve) => { completePush = resolve; });
    require('../services/push-notifications').sendToAdminUsers.mockReturnValueOnce(push);
    let committed;
    const bell = new Promise((resolve) => { committed = resolve; });
    let finished = false;
    const delivery = triggerNotification('customer_voicemail_callback', { callLogId: 'call-fixture' }, {
      relayFailureCall: { callSid: 'CA-fixture', owner: 'owner-fixture' }, onBell: committed,
    }).then((result) => { finished = true; return result; });
    expect(await bell).toBe(true);
    expect(finished).toBe(false);
    completePush({ sent: 1 });
    expect((await delivery).bellWritten).toBe(true);
  });

  test('reports bellWritten true when the insert succeeds', async () => {
    const result = await triggerNotification('twilio_failure', { channel: 'sms' });

    expect(result.bellWritten).toBe(true);
  });

  test('resumable events use the canonical bell identity and retain the push handoff check', async () => {
    const beforePush = jest.fn(async () => false);
    const result = await triggerNotification('twilio_failure', { channel: 'sms' }, {
      dedupeKey: 'fixture_completion_record', beforePush,
    });
    expect(NotificationService.notifyAdmin).toHaveBeenCalledWith(expect.any(String), expect.any(String), expect.any(String),
      expect.objectContaining({ dedupeKey: 'fixture_completion_record' }));
    expect(result).toMatchObject({ bellWritten: true, retryable: false });
    expect(beforePush).toHaveBeenCalled();
    expect(require('../services/push-notifications').sendToAdminUsers).not.toHaveBeenCalled();
  });

  test('a failed durable bell stays retryable for a resumed event', async () => {
    NotificationService.notifyAdmin.mockResolvedValueOnce(null);
    expect(await triggerNotification('twilio_failure', {}, { dedupeKey: 'fixture_completion_record' }))
      .toMatchObject({ bellWritten: false, retryable: true });
  });

  // job_complete is quietByDefault: these push-handoff tests need an explicit
  // opted-in preference row, or the event never reaches the push path.
  const jobCompleteOptIn = (table) => tableMock(
    table === 'technicians' ? [{ id: 'admin-1', role: 'admin' }]
      : table === 'notification_preferences' ? [{ admin_user_id: 'admin-1', trigger_key: 'job_complete', bell_enabled: true, push_enabled: true, sound_enabled: true }]
        : []);

  // Owner 2026-12-21: a customer text rings a technician only for a visit today or tomorrow. The office always hears it.
  test('a customer text rings a technician with a visit soon, on the tag the visit relay uses', async () => {
    const scope = require('../services/technician-visit-scope');
    const route = jest.spyOn(scope, 'technicianServicesCustomer').mockResolvedValue(true);
    const soon = jest.spyOn(scope, 'technicianHasVisitSoon');
    const privacy = jest.spyOn(require('../config/feature-gates'), 'techLoginPrivacyLive').mockReturnValue(true);
    try {
      db.mockImplementation((table) => tableMock(table === 'technicians'
        ? [{ id: 'admin-1', role: 'admin' }, { id: 'tech-1', role: 'technician' }] : []));
      const PushService = require('../services/push-notifications');
      const ring = async (visitSoon, opts = {}) => {
        soon.mockReset().mockImplementation(visitSoon);
        NotificationService.notifyAdmin.mockClear().mockResolvedValueOnce({ id: 'thread-row' });
        PushService.sendToAdminUsers.mockClear();
        await triggerNotification('sms_reply', { threadId: 'cust-1', twilioSid: 'SM-3', message: 'Gate is open' }, { dedupeKey: 'sms-thread:cust-1', ...opts });
        return PushService.sendToAdminUsers.mock.calls[0];
      };
      const [ids, build] = await ring(async () => true);
      expect(soon).toHaveBeenLastCalledWith('tech-1', 'cust-1');
      expect(ids).toEqual(['admin-1', 'tech-1']);
      expect([build('admin-1').tag, build('tech-1').tag]).toEqual(['waves-sms_reply-SM-3', 'waves-sms_reply-SM-3']);
      expect((await ring(async () => false))[0]).toEqual(['admin-1']);
      // A failed lookup drops the technician only; the office still hears it.
      expect((await ring(async () => { throw new Error('lookup down'); }))[0]).toEqual(['admin-1']);
      // A text to a technician's own line: tech-line.js sends the holder's banner, so only that phone is left out. Another
      // technician with the visit still rings, also when nobody holds the line. The list row always lands.
      const holder = jest.spyOn(require('../services/tech-line'), 'technicianForLine').mockResolvedValue({ id: 'tech-1' });
      const techLine = '+19415550188';
      expect((await ring(async () => true, { techLine }))[0]).toEqual(['admin-1']);
      expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
      expect(holder).toHaveBeenLastCalledWith(techLine);
      holder.mockResolvedValue({ id: 'tech-2' });
      expect((await ring(async () => true, { techLine }))[0]).toEqual(['admin-1', 'tech-1']);
      holder.mockResolvedValue(null);
      expect((await ring(async () => true, { techLine }))[0]).toEqual(['admin-1', 'tech-1']);
      holder.mockRestore();
    } finally {
      route.mockRestore();
      soon.mockRestore();
      privacy.mockRestore();
    }
  });

  // The Call on the Waves Admin push (alert-call-button.js pushCallAction): the row this emission wrote names
  // itself on admin-role pushes only; a technician's push of the same tech-visible alert carries no Call.
  test('the push carries the written row\'s Call for admins only', async () => {
    const ROW = '00000000-0000-4000-8000-0000000000a9';
    const callButton = require('../services/alert-call-button');
    const spy = jest.spyOn(callButton, 'pushCallAction').mockResolvedValue({ callAction: `${ROW}.${'c'.repeat(32)}`, apnsCategory: 'WAVES_CALL' });
    try {
      db.mockImplementation((table) => tableMock(table === 'technicians'
        ? [{ id: 'admin-1', role: 'admin' }, { id: 'tech-1', role: 'technician' }] : []));
      NotificationService.notifyAdmin.mockResolvedValueOnce({ id: ROW });
      const PushService = require('../services/push-notifications');
      PushService.sendToAdminUsers.mockClear();
      await triggerNotification('customer_voicemail_callback', { name: 'Test Caller', phone: '+19415550100', callLogId: '00000000-0000-4000-8000-0000000000d1' });
      expect(spy).toHaveBeenCalledWith(ROW);
      const toUser = PushService.sendToAdminUsers.mock.calls[0][1];
      expect(toUser('admin-1')).toMatchObject({ callAction: `${ROW}.${'c'.repeat(32)}`, apnsCategory: 'WAVES_CALL' });
      expect(toUser('tech-1')).not.toHaveProperty('callAction');
      expect(toUser('tech-1')).not.toHaveProperty('apnsCategory');
      // No row written (push-only retry): no Call is looked up.
      spy.mockClear();
      await triggerNotification('customer_missed_call', { name: 'Test Caller', callLogId: 'call-1' }, { pushOnly: true });
      expect(spy).not.toHaveBeenCalled();

      // Standing refresh preserved an earlier message's content/buttons on the bell row -> omit push Call action
      // so tapping Call on an incoming reaction push cannot dial a different number on the same account.
      spy.mockClear();
      NotificationService.notifyAdmin.mockImplementationOnce(async (_cat, _t, _b, opts) => {
        await opts.standingRefresh(
          { id: ROW, body: 'Earlier question', link: '/admin/communications?thread=cust-1&message=SM-older' },
          { payload: { twilioSid: 'SM-older', fromName: 'Pat Example', textCount: 1 } },
        );
        return { id: ROW, refreshed: true, rung: false };
      });
      PushService.sendToAdminUsers.mockClear();
      await triggerNotification('sms_reply', {
        twilioSid: 'SM-react', fromName: 'Pat Example', threadId: 'cust-1', message: 'Questioned "Earlier question"',
      }, {
        dedupeKey: 'sms-thread:cust-1',
        refreshOnDedupe: true,
        refreshPayload: () => ({ payload: { textCount: 2, latestInboundSid: 'SM-react' }, keepContent: true }),
      });
      expect(spy).not.toHaveBeenCalled();
      const reactToUser = PushService.sendToAdminUsers.mock.calls[0][1];
      expect(reactToUser('admin-1')).not.toHaveProperty('callAction');
    } finally {
      spy.mockRestore();
    }
  });

  // Owner 2026-11-04 (technician visibility D1 A): what a voicemail caller asked about is call content. A technician's
  // push leaves it out; the admin's push and the shared bell row keep it.
  test('a voicemail callback push leaves out what the caller asked about for a technician only', async () => {
    db.mockImplementation((table) => tableMock(table === 'technicians'
      ? [{ id: 'admin-1', role: 'admin' }, { id: 'tech-1', role: 'technician' }] : []));
    NotificationService.notifyAdmin.mockClear();
    const PushService = require('../services/push-notifications');
    PushService.sendToAdminUsers.mockClear();
    await triggerNotification('customer_voicemail_callback', { name: 'Test Caller', service: 'WDO Inspection', phone: '+19415550100' });
    const toUser = PushService.sendToAdminUsers.mock.calls[0][1];
    expect(toUser('admin-1')).toMatchObject({ title: 'Voicemail — Test Caller', body: 'Test Caller - Asked about WDO Inspection - Callback: (941) 555-0100' });
    expect(toUser('tech-1')).toMatchObject({ title: 'Voicemail — Test Caller', body: 'Test Caller - Callback: (941) 555-0100' });
    PushService.sendToAdminUsers.mockClear();
    await triggerNotification('customer_voicemail_callback', { name: 'Test Caller', phone: '+19415550100', callLogId: 'c-1', customerId: 'cust-1' });
    const known = PushService.sendToAdminUsers.mock.calls[0][1];
    expect(known('admin-1').url).toBe('/admin/communications#tab=calls&call=c-1');
    expect(known('tech-1').url).toBe('/admin/customers?customerId=cust-1');
    expect(NotificationService.notifyAdmin.mock.calls[0][2]).toBe('Test Caller - Asked about WDO Inspection - Callback: (941) 555-0100');
  });

  test('technicianRowCopy: a stored voicemail row without the service; no stored payload = no body; other rows as stored', () => {
    const { technicianRowCopy } = require('../services/notification-triggers');
    const payload = { name: 'Test Caller', service: 'WDO Inspection', phone: '+19415550100' };
    const row = { id: 'n-1', title: 'Voicemail — Test Caller', body: 'Test Caller - Asked about WDO Inspection - Callback: (941) 555-0100', metadata: { triggerKey: 'customer_voicemail_callback', payload } };
    expect(technicianRowCopy(row)).toMatchObject({ body: 'Test Caller - Callback: (941) 555-0100', metadata: { payload: { name: 'Test Caller', phone: '+19415550100' } } });
    expect(technicianRowCopy(row).metadata.payload).not.toHaveProperty('service');
    // A technician's Messages page has no Calls tab: a known caller's alert opens the customer page (owner 2026-12-21).
    const known = { ...row, link: '/admin/communications#tab=calls&call=c-1', metadata: { ...row.metadata, payload: { ...payload, callLogId: 'c-1', customerId: 'cust 1' } } };
    expect(technicianRowCopy(known).link).toBe('/admin/customers?customerId=cust%201');
    expect(technicianRowCopy({ ...known, metadata: { ...known.metadata, payload: { ...payload, callLogId: 'c-1' } } }).link).toBe('/admin/communications#tab=calls&call=c-1');
    expect(technicianRowCopy({ ...row, metadata: { triggerKey: 'customer_voicemail_callback' } })).toMatchObject({ title: row.title, body: null });
    const other = { id: 'n-2', title: 'Text from Pat Example', body: 'Running late', metadata: '{"triggerKey":"sms_reply"}' };
    expect(technicianRowCopy(other)).toBe(other);
    expect(technicianRowCopy({ id: 'n-3', metadata: '{not json' })).toMatchObject({ id: 'n-3' });
  });

  test('a new-lead alert carries Call for its lead, else the customer, else the sender\'s text', () => {
    const LEAD = '00000000-0000-4000-8000-0000000000e2';
    const CUSTOMER = '00000000-0000-4000-8000-0000000000c2';
    const SID = `SM${'0123456789abcdef'.repeat(2)}`;
    const callArgs = (p) => TRIGGER_REGISTRY.new_lead.build(p).alert?.buttons?.items[0].args;
    expect(callArgs({ name: 'Pat Sample', leadId: LEAD, customerId: CUSTOMER })).toEqual({ leadId: LEAD });
    // A web form whose lead row failed sends the customer id as leadId.
    expect(callArgs({ name: 'Pat Sample', leadId: CUSTOMER, customerId: CUSTOMER })).toEqual({ customerId: CUSTOMER });
    expect(callArgs({ title: 'New text from example.com', twilioSid: SID, phone: '+19415550100' })).toEqual({ smsSid: SID });
    expect(TRIGGER_REGISTRY.new_lead.build({ title: 'New lead from van wrap number', phone: '+19415550100' }).alert).toBeUndefined();
  });

  test('a quietByDefault trigger with no preference row writes no bell and sends no push', async () => {
    db.mockImplementation((table) => tableMock(table === 'technicians' ? [{ id: 'admin-1', role: 'admin' }] : []));
    const result = await triggerNotification('job_complete', { techName: 'Adam' });
    expect(result.bellWritten).toBe(false);
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect(require('../services/push-notifications').sendToAdminUsers).not.toHaveBeenCalled();
    // An explicit opt-in row turns the same event back on.
    db.mockImplementation(jobCompleteOptIn);
    const optedIn = await triggerNotification('job_complete', { techName: 'Adam' });
    expect(optedIn.bellWritten).toBe(true);
  });

  test('the durable push check runs after badge work and immediately before sending', async () => {
    const order = [];
    db.mockImplementation(jobCompleteOptIn);
    require('../services/admin-unread').getUnreadCountForAdmin.mockImplementationOnce(async () => {
      order.push('badge');
      return { count: 0, at: Date.now() };
    });
    require('../services/push-notifications').sendToAdminUsers.mockImplementationOnce(async (_ids, _build, { beforeDispatch }) => {
      order.push('lookup');
      await beforeDispatch();
      order.push('send');
      return { sent: 1 };
    });
    await triggerNotification('job_complete', {}, { beforePush: async ({ dispatching }) => {
      order.push(dispatching ? 'claim' : 'eligibility');
      return true;
    } });
    expect(order).toEqual(['eligibility', 'badge', 'lookup', 'claim', 'send']);
  });

  test('a push claim refused after the subscription lookup reads as superseded', async () => {
    db.mockImplementation(jobCompleteOptIn);
    require('../services/push-notifications').sendToAdminUsers.mockImplementationOnce(async (_ids, _build, { beforeDispatch }) => (
      (await beforeDispatch()) === false ? { subscriptions: 1, sent: 0, superseded: true } : { sent: 1 }));
    const result = await triggerNotification('job_complete', {}, {
      dedupeKey: 'fixture_completion_record', beforePush: async ({ dispatching }) => !dispatching,
    });
    expect(result.push).toEqual({ sent: 0, skipped: 'superseded_before_push' });
    expect(result.retryable).toBe(false);
  });

  test('a push lookup failure keeps a resumed event retryable without taking the claim', async () => {
    db.mockImplementation(jobCompleteOptIn);
    require('../services/push-notifications').sendToAdminUsers.mockRejectedValueOnce(new Error('Synthetic subscription lookup outage'));
    const claim = jest.fn(async () => true);
    const result = await triggerNotification('job_complete', {}, {
      dedupeKey: 'fixture_completion_record', beforePush: ({ dispatching }) => (dispatching ? claim() : true),
    });
    expect(claim).not.toHaveBeenCalled();
    expect(result).toMatchObject({ push: null, retryable: true, error: 'Synthetic subscription lookup outage' });
  });

  test('an intentionally suppressed durable bell is not a retryable failure', async () => {
    NotificationService.notifyAdmin.mockResolvedValueOnce({ suppressed: true });
    expect(await triggerNotification('twilio_failure', {}, { dedupeKey: 'fixture_completion_record' }))
      .toMatchObject({ bellWritten: false, retryable: false });
  });

  test('a resumed event retries an unavailable recipient lookup without dispatching', async () => {
    db.mockImplementation((table) => {
      if (table === 'technicians') throw new Error('Synthetic recipient lookup outage');
      return tableMock([]);
    });
    expect(await triggerNotification('twilio_failure', {}, { dedupeKey: 'fixture_completion_record' }))
      .toMatchObject({ bellWritten: false, retryable: true });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect(require('../services/push-notifications').sendToAdminUsers).not.toHaveBeenCalled();
  });
});

describe('triggerNotification preference lookup failure', () => {
  const { sendToAdminUsers } = require('../services/push-notifications');

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('fails CLOSED — a thrown prefs query delivers to nobody instead of treating everyone as opted in', async () => {
    db.mockImplementation((table) => {
      if (table === 'notification_preferences') {
        return { where: jest.fn(() => Promise.reject(new Error('relation does not exist'))) };
      }
      return table === 'technicians' ? tableMock([{ id: 'admin-1' }]) : tableMock([]);
    });

    const result = await triggerNotification('twilio_failure', { channel: 'sms' });

    expect(result).toEqual({ bellWritten: false, push: null, prefsUnavailable: true });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect(sendToAdminUsers).not.toHaveBeenCalled();
  });
});

describe('push follows the bell policy (owner ruling 2026-08-28)', () => {
  const db = require('../models/db');
  beforeEach(() => {
    db.mockImplementation((table) => (
      table === 'technicians' ? tableMock([{ id: 'admin-1' }]) : tableMock([])
    ));
  });
  test('an event the bell policy silences neither bells nor pushes — even for a push-only admin', async () => {
    const NotificationService = require('../services/notification-service');
    const PushService = require('../services/push-notifications');
    const bellPolicy = require('../services/notification-bell-policy');
    const gateSpy = jest.spyOn(bellPolicy, 'isBellPolicyEnabled').mockReturnValue(true);
    const allowSpy = jest.spyOn(bellPolicy, 'bellAllowed').mockResolvedValue(false);
    // bell off / push on for the only admin: the pre-fix bypass case.
    db.mockImplementation((table) => (
      table === 'technicians' ? tableMock([{ id: 'admin-1' }])
        : table === 'notification_preferences' ? tableMock([{ admin_user_id: 'admin-1', bell_enabled: false, push_enabled: true }])
          : tableMock([])
    ));
    NotificationService.notifyAdmin.mockClear();
    PushService.sendToAdminUsers.mockClear();
    const stats = await triggerNotification('dashboard_alert', { title: 'x', body: 'y' });
    expect(stats.policySilenced).toBe(true);
    expect(stats.push).toEqual({ sent: 0, skipped: 'bell_policy' });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect(PushService.sendToAdminUsers).not.toHaveBeenCalled();
    gateSpy.mockRestore(); allowSpy.mockRestore();
  });

  // With the bell policy on, the banner pushes (pushOnly, no bell row).
  test('the pushOnly waiting_summary banner sends one push, never a bell row', async () => {
    const PushService = require('../services/push-notifications');
    const bellPolicy = require('../services/notification-bell-policy');
    const gateSpy = jest.spyOn(bellPolicy, 'isBellPolicyEnabled').mockReturnValue(true);
    db.mockImplementation((table) => (
      table === 'technicians' ? tableMock([{ id: 'admin-1', role: 'admin' }]) : tableMock([])
    ));
    NotificationService.notifyAdmin.mockClear();
    PushService.sendToAdminUsers.mockClear();
    try {
      await triggerNotification('waiting_summary', { count: 5, areas: [{ area: 'Comms', count: 5 }], day: '2026-11-03' }, { pushOnly: true });
      expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
      expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(1);
      const [adminIds, payloadFor] = PushService.sendToAdminUsers.mock.calls[0];
      expect(adminIds).toEqual(['admin-1']);
      expect(payloadFor('admin-1')).toMatchObject({
        title: '5 items wait for you', body: 'Comms 5', url: '/admin/dashboard?bell=open',
        tag: 'waves-waiting_summary-2026-11-03', sound: 'waves-reminder.caf', priority: 'normal',
      });
    } finally {
      gateSpy.mockRestore();
    }
  });

  // pushOnly + onlyUserIds reaches only the named admin, never a bell row.
  test('the pushOnly open_visits_nudge banner sends one push to the owner alone, never a bell row', async () => {
    const PushService = require('../services/push-notifications');
    const bellPolicy = require('../services/notification-bell-policy');
    const gateSpy = jest.spyOn(bellPolicy, 'isBellPolicyEnabled').mockReturnValue(true);
    db.mockImplementation((table) => (
      table === 'technicians' ? tableMock([{ id: 'owner-1', role: 'admin' }, { id: 'admin-2', role: 'admin' }]) : tableMock([])
    ));
    NotificationService.notifyAdmin.mockClear();
    PushService.sendToAdminUsers.mockClear();
    try {
      const stats = await triggerNotification(
        'open_visits_nudge',
        { headline: '2 visits from today are still open', lines: ['9:00 AM - Ana R. - Pest Control'], day: '2026-11-04' },
        { pushOnly: true, adminOnly: true, onlyUserIds: ['owner-1'] },
      );
      expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
      expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(1);
      expect(stats.policySilenced).toBeFalsy();
      const [adminIds, payloadFor] = PushService.sendToAdminUsers.mock.calls[0];
      expect(adminIds).toEqual(['owner-1']);
      expect(payloadFor('owner-1')).toMatchObject({
        title: '2 visits from today are still open', body: 'Tap to close out.\n9:00 AM - Ana R. - Pest Control', url: '/tech',
        tag: 'waves-open_visits_nudge-2026-11-04', sound: 'waves-reminder.caf', priority: 'normal',
      });
    } finally {
      gateSpy.mockRestore();
    }
  });

  test('onlyUserIds naming nobody who is active sends no push (the nudge then falls back to the text)', async () => {
    const PushService = require('../services/push-notifications');
    const bellPolicy = require('../services/notification-bell-policy');
    const gateSpy = jest.spyOn(bellPolicy, 'isBellPolicyEnabled').mockReturnValue(false);
    db.mockImplementation((table) => (
      table === 'technicians' ? tableMock([{ id: 'admin-2', role: 'admin' }]) : tableMock([])
    ));
    PushService.sendToAdminUsers.mockClear();
    try {
      const stats = await triggerNotification('open_visits_nudge', { headline: 'x', lines: [], day: '2026-11-04' }, { pushOnly: true, onlyUserIds: ['owner-1'] });
      expect(PushService.sendToAdminUsers).not.toHaveBeenCalled();
      expect(stats.push?.sent ?? 0).toBe(0);
    } finally {
      gateSpy.mockRestore();
    }
  });

  // GATE_ALERT_CATALOG=watch (bell rebuild step D1): this silence returns before NotificationService.create, so it
  // leaves the muted record itself; otherwise every muted registry event (payments, dashboard alerts) went uncounted.
  test.each([['watch', 1], [undefined, 0]])('GATE_ALERT_CATALOG=%p: a registry event the bell policy silences leaves %p muted record(s)', async (mode, rows) => {
    const bellPolicy = require('../services/notification-bell-policy');
    const gateSpy = jest.spyOn(bellPolicy, 'isBellPolicyEnabled').mockReturnValue(true);
    const allowSpy = jest.spyOn(bellPolicy, 'bellAllowed').mockResolvedValue(false);
    const auditInsert = jest.fn(async () => []);
    db.mockImplementation((table) => (
      table === 'audit_log' ? { insert: auditInsert }
        : table === 'technicians' ? tableMock([{ id: 'admin-1' }]) : tableMock([])
    ));
    if (mode) process.env.GATE_ALERT_CATALOG = mode;
    try {
      const stats = await triggerNotification('dashboard_alert', { title: `Catalog check ${mode}`, body: 'y' });
      expect(stats.policySilenced).toBe(true);
      expect(auditInsert).toHaveBeenCalledTimes(rows);
      if (rows) {
        expect(JSON.parse(auditInsert.mock.calls[0][0].metadata))
          .toMatchObject({ category: TRIGGER_REGISTRY.dashboard_alert.category, triggerKey: 'dashboard_alert' });
      }
    } finally {
      delete process.env.GATE_ALERT_CATALOG;
      gateSpy.mockRestore(); allowSpy.mockRestore();
    }
  });

  // Dropped Claude faults (owner 2026-11-02): a registry fault marked "Claude fixes this" that the bell policy drops
  // is written to Claude's queue instead: one row, stamped, keyed like the bell write, no push, no muted record.
  describe('a dropped Claude fault goes to Claude\'s queue', () => {
    const run = async ({ key = 'property_lookup_canary_failed', payload = { failures: ['golden_addr:Example (no parcel)'] }, opts = {} } = {}) => {
      const NotificationService = require('../services/notification-service');
      const PushService = require('../services/push-notifications');
      const bellPolicy = require('../services/notification-bell-policy');
      const gateSpy = jest.spyOn(bellPolicy, 'isBellPolicyEnabled').mockReturnValue(true);
      const allowSpy = jest.spyOn(bellPolicy, 'bellAllowed').mockResolvedValue(false);
      const auditInsert = jest.fn(async () => []);
      db.mockImplementation((table) => (
        table === 'audit_log' ? { insert: auditInsert }
          : table === 'technicians' ? tableMock([{ id: 'admin-1', role: 'admin' }]) : tableMock([])
      ));
      NotificationService.notifyAdmin.mockClear();
      PushService.sendToAdminUsers.mockClear();
      process.env.GATE_ALERT_CATALOG = 'watch';
      try {
        const stats = await triggerNotification(key, payload, opts);
        return { stats, notifyAdmin: NotificationService.notifyAdmin, push: PushService.sendToAdminUsers, auditInsert };
      } finally {
        delete process.env.GATE_ALERT_CATALOG;
        gateSpy.mockRestore(); allowSpy.mockRestore();
      }
    };

    test('one stamped row, keyed like the bell write, no push and no muted record', async () => {
      const onBell = jest.fn();
      const { stats, notifyAdmin, push, auditInsert } = await run({ opts: { dedupeKey: 'property-lookup-canary:2026-11-02', onBell } });
      expect(notifyAdmin).toHaveBeenCalledTimes(1);
      const [category, title, , options] = notifyAdmin.mock.calls[0];
      expect(category).toBe(TRIGGER_REGISTRY.property_lookup_canary_failed.category);
      expect(title).toBe('Estimator data canary: county parser regression');
      expect(options.dedupeKey).toBe('property-lookup-canary:2026-11-02');
      expect(options.metadata).toMatchObject({ triggerKey: 'property_lookup_canary_failed', feed: 'activity', who: 'claude', severity: 'broken', claudeQueue: 'property_lookup_canary_failed' });
      expect(push).not.toHaveBeenCalled();
      expect(auditInsert).not.toHaveBeenCalled();
      expect(onBell).toHaveBeenCalledWith(true);
      expect(stats).toEqual({ bellWritten: true, push: { sent: 0, skipped: 'claude_queue' }, policySilenced: true, claudeQueue: true });
    });

    test('an unmarked trigger, a left-out trigger and a push-only retry are dropped as before', async () => {
      for (const args of [
        { key: 'dashboard_alert', payload: { title: 'x', body: 'y' } },
        { key: 'service_report_pdf_failed', payload: { scopeCustomerId: 'c-1', customerName: 'Pat Example', serviceLabel: 'Pest', errorMessage: 'render timeout' } },
        { opts: { pushOnly: true } },
      ]) {
        const { stats, notifyAdmin } = await run(args);
        expect(notifyAdmin).not.toHaveBeenCalled();
        expect(stats.push).toEqual({ sent: 0, skipped: 'bell_policy' });
      }
    });

    test('a failed write reports bellWritten false (the canary then holds its counters and retries)', async () => {
      const NotificationService = require('../services/notification-service');
      NotificationService.notifyAdmin.mockImplementationOnce(async () => null);
      const { stats } = await run();
      expect(stats).toMatchObject({ bellWritten: false, claudeQueue: true });
    });
  });

  // codex review, PR #4341 r1 P1: customer_landline_from_call's category
  // ('alert') default-denies under the gated policy — it must instead ring
  // via its own DEFAULT_ON_CATEGORIES membership (notification-bell-policy.js),
  // same treatment as estimate_change_request. Real bellAllowed/
  // loadCategoryOverrides run (not mocked) so this proves the actual
  // allowlist wiring, not just an assertion about the registry's category.
  test('customer_landline_from_call rings under the gated bell policy with no owner override (DEFAULT_ON category)', async () => {
    const NotificationService = require('../services/notification-service');
    const bellPolicy = require('../services/notification-bell-policy');
    bellPolicy.clearOverrideCache();
    const gateSpy = jest.spyOn(bellPolicy, 'isBellPolicyEnabled').mockReturnValue(true);
    // notification_preferences serves two different shapes here: the plain
    // per-trigger prefs lookup (`.where(...)`, awaited directly) and
    // loadCategoryOverrides' join/select — empty rows either way, i.e. no
    // admin has ever saved an override for this trigger or category.
    const prefsChain = {
      where: jest.fn(() => prefsChain),
      join: jest.fn(() => prefsChain),
      select: jest.fn(() => Promise.resolve([])),
      then: (resolve, reject) => Promise.resolve([]).then(resolve, reject),
    };
    db.mockImplementation((table) => (
      table === 'technicians' ? tableMock([{ id: 'admin-1', role: 'admin' }])
        : table === 'notification_preferences' ? prefsChain
          : tableMock([])
    ));
    NotificationService.notifyAdmin.mockClear();

    const stats = await triggerNotification('customer_landline_from_call', {
      customerId: 'cust-1', name: 'Pat Landline', phone: '+19415550202',
    });

    expect(stats.policySilenced).toBeUndefined();
    expect(stats.bellWritten).toBe(true);
    expect(NotificationService.notifyAdmin).toHaveBeenCalledWith(
      'customer_landline_from_call',
      expect.stringContaining('Pat Landline'),
      expect.any(String),
      expect.any(Object)
    );
    gateSpy.mockRestore();
    bellPolicy.clearOverrideCache();
  });

  // Owner 2026-10-29, "small" E1: a bundle quote request is declared a customer contact.
  // Its 'estimate' category is muted by the bell policy; the declaration lets it pass, and its bell write carries
  // bell: true so NotificationService.create's own check (category + trigger key only) agrees.
  test('a bundle quote request rings', async () => {
    const NotificationService = require('../services/notification-service');
    const bellPolicy = require('../services/notification-bell-policy');
    bellPolicy.clearOverrideCache();
    const gateSpy = jest.spyOn(bellPolicy, 'isBellPolicyEnabled').mockReturnValue(true);
    const prefsChain = {
      where: jest.fn(() => prefsChain),
      join: jest.fn(() => prefsChain),
      select: jest.fn(() => Promise.resolve([])),
      then: (resolve, reject) => Promise.resolve([]).then(resolve, reject),
    };
    db.mockImplementation((table) => (
      table === 'technicians' ? tableMock([{ id: 'admin-1', role: 'admin' }])
        : table === 'notification_preferences' ? prefsChain
          : tableMock([])
    ));
    NotificationService.notifyAdmin.mockClear();
    try {
      const stats = await triggerNotification('bundle_quote_requested', { customerName: 'Pat Bundle', customerId: 'cust-9' });
      expect(Boolean(stats.policySilenced)).toBe(false);
      expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
      expect(NotificationService.notifyAdmin.mock.calls[0][0]).toBe('estimate');
      expect(NotificationService.notifyAdmin.mock.calls[0][3]).toMatchObject({ bell: true });
    } finally {
      gateSpy.mockRestore();
      bellPolicy.clearOverrideCache();
    }
  });

  test('an undeclared type keeps today\'s answer and its bell write gets no bell tag', async () => {
    const NotificationService = require('../services/notification-service');
    const bellPolicy = require('../services/notification-bell-policy');
    const gateSpy = jest.spyOn(bellPolicy, 'isBellPolicyEnabled').mockReturnValue(true);
    const allowSpy = jest.spyOn(bellPolicy, 'bellAllowed').mockResolvedValue(true);
    NotificationService.notifyAdmin.mockClear();
    try {
      await triggerNotification('dashboard_alert', { title: 'x', body: 'y' });
      expect(allowSpy).toHaveBeenCalledWith(expect.objectContaining({ triggerKey: 'dashboard_alert', declared: TRIGGER_REGISTRY.dashboard_alert.rule }));
      expect(NotificationService.notifyAdmin.mock.calls[0][3]).not.toHaveProperty('bell');
    } finally {
      gateSpy.mockRestore(); allowSpy.mockRestore();
    }
  });
});

describe('payment failure settlement recheck', () => {
  const PushService = require('../services/push-notifications');
  beforeEach(() => {
    jest.clearAllMocks();
    db.mockImplementation((table) => table === 'technicians'
      ? tableMock([{ id: 'admin-1', role: 'admin' }]) : tableMock([]));
    NotificationService.notifyAdmin.mockImplementation(async (_category, _title, _body, opts) => (
      await opts.shouldContinue() ? { id: 'synthetic-bell' } : { suppressed: true }
    ));
  });

  test('a settlement discovered at the persistence boundary suppresses both channels', async () => {
    const shouldContinue = jest.fn(async () => false);
    const result = await triggerNotification('payment_failed', { paymentIntentId: 'pi_synthetic' }, {
      dedupeKey: 'payment-failed:pi_synthetic:ch_synthetic', shouldContinue, beforePush: shouldContinue,
    });
    expect(shouldContinue).toHaveBeenCalled();
    expect(result.bellWritten).toBe(false);
    expect(result.suppressed).toBe(true);
    expect(PushService.sendToAdminUsers).not.toHaveBeenCalled();
  });

  test('partial phone failure stays retryable even after the bell is written', async () => {
    PushService.sendToAdminUsers.mockResolvedValueOnce({ sent: 1, failed: 1, deliveredSubscriptionIds: ['sub-accepted'] });
    const shouldContinue = jest.fn(async () => true);
    const result = await triggerNotification('payment_failed', { paymentIntentId: 'pi_synthetic' }, {
      dedupeKey: 'payment-failed:pi_synthetic:ch_synthetic', shouldContinue,
      beforePush: shouldContinue, deliveredSubscriptionIds: ['sub-prior'],
    });
    expect(result).toMatchObject({ bellWritten: true, retryable: true,
      push: { deliveredSubscriptionIds: ['sub-accepted'] } });
    expect(PushService.sendToAdminUsers).toHaveBeenCalledWith(expect.any(Array), expect.any(Function),
      expect.objectContaining({ deliveredSubscriptionIds: ['sub-prior'] }));
  });

  test('settlement after bell persistence prevents provider fan-out', async () => {
    const shouldContinue = jest.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    const result = await triggerNotification('payment_failed', { paymentIntentId: 'pi_synthetic' }, {
      dedupeKey: 'payment-failed:pi_synthetic:ch_synthetic', shouldContinue, beforePush: shouldContinue,
    });
    expect(result.bellWritten).toBe(true);
    expect(result.push.skipped).toBe('superseded_before_push');
    expect(PushService.sendToAdminUsers).not.toHaveBeenCalled();
  });
});

describe('sms_reply thread row title', () => {
  test('one text reads "SMS from Name"; a running count leads the title from the second text', () => {
    const { build } = TRIGGER_REGISTRY.sms_reply;
    expect(build({ fromName: 'Dana Example', message: 'Hi', threadId: 'c1', twilioSid: 'SM1' }).title).toBe('SMS from Dana Example');
    expect(build({ fromName: 'Dana Example', message: 'Hi', threadId: 'c1', twilioSid: 'SM1', textCount: 1 }).title).toBe('SMS from Dana Example');
    const third = build({ fromName: 'Dana Example', message: 'Third', threadId: 'c1', twilioSid: 'SM3', textCount: 3 });
    expect(third.title).toBe('3 texts from Dana Example');
    expect(third.body).toBe('Third');
    // The link keeps the thread prefix the read-state matchers split on.
    expect(third.link).toBe('/admin/communications?thread=c1&message=SM3');
  });
});

describe('sms_reply keeps the whole text for the bell', () => {
  test('a text over 140 characters carries the full message as detail; a short one carries none', () => {
    const long = `Could you come back out this week? ${'The ants are back by the patio door. '.repeat(5)}Thanks.`;
    const built = TRIGGER_REGISTRY.sms_reply.build({ fromName: 'Dana Example', message: long, threadId: 'customer-123' });
    expect(built.body).toHaveLength(140);
    expect(built.detail).toBe(long);
    const short = TRIGGER_REGISTRY.sms_reply.build({ fromName: 'Dana Example', message: 'See you at 4.', threadId: 'customer-123' });
    expect(short.detail).toBeUndefined();
  });
});

// Bell banners (bell-banners.js): three bell-only alerts also send a phone banner, built from the written row's words.
describe('bell banner triggers', () => {
  const PushService = require('../services/push-notifications');
  const recipients = [];
  const withRecipients = (rows) => {
    recipients.length = 0;
    db.mockImplementation((table) => {
      if (table !== 'technicians') return tableMock([]);
      const chain = tableMock(rows);
      const where = chain.where;
      chain.where = jest.fn((cond) => { recipients.push(cond); return where(cond); });
      return chain;
    });
  };
  const bannerPayload = { alertRowId: 'n-42', alertTitle: 'Reply to Pat S. on Facebook', alertBody: 'Facebook: can you call me?', alertLink: '/admin/communications#tab=messenger&thread=t-1' };

  beforeEach(() => {
    jest.clearAllMocks();
    withRecipients([{ id: 'admin-1', role: 'admin' }]);
  });

  test('builds prefer the written row\'s words and keep today\'s shapes without them', () => {
    const { sms_operational_followup: sms, call_commitment_overdue: calls, messenger_reply: fb } = TRIGGER_REGISTRY;
    expect(sms.build({ customerId: 'c-1', ...bannerPayload })).toEqual({ title: bannerPayload.alertTitle, body: bannerPayload.alertBody, link: bannerPayload.alertLink });
    expect(calls.build({ count: 3, summary: 'old', ...bannerPayload })).toEqual({ title: bannerPayload.alertTitle, body: bannerPayload.alertBody, link: bannerPayload.alertLink });
    expect(fb.build(bannerPayload)).toEqual({ title: bannerPayload.alertTitle, body: bannerPayload.alertBody, link: bannerPayload.alertLink });
    // No alert fields: the shapes the registry always had.
    expect(sms.build({ customerId: 'c 1' })).toEqual({
      title: 'An SMS request needs follow-up',
      body: 'Open the customer profile to verify completion or take the next step.',
      link: '/admin/customers?customerId=c%201&tab=comms',
    });
    expect(calls.build({ count: 3 }).title).toBe('3 promises to callers are overdue');
    expect(calls.build({}).title).toBe('A promise to a caller is overdue');
    expect(calls.build({ summary: 'Call Pat S. back.' }).body).toBe('Call Pat S. back.');
    expect(calls.build({}).link).toBe('/admin/communications#tab=owed');
    expect(fb.build({}).link).toBe('/admin/communications#tab=messenger');
  });

  test('messenger_reply is a needs-you customer contact for a person, closed by the Messenger inbox, and admin-only like its bell', () => {
    const fb = TRIGGER_REGISTRY.messenger_reply;
    expect(fb).toEqual(expect.objectContaining({ label: 'Facebook message', category: 'alert', priority: 'high', group: 'Communication' }));
    expect(fb.techVisible).toBeUndefined();
    expect(fb.rule).toEqual({ area: 'Comms', severity: 'needs-you', who: 'person', doneWhen: 'customer_answered', closedBy: 'server/services/messenger-inbox.js', contact: true });
    // It sits right after sms_reply.
    const keys = Object.keys(TRIGGER_REGISTRY);
    expect(keys.indexOf('messenger_reply')).toBe(keys.indexOf('sms_reply') + 1);
  });

  test('new_lead_email builds from the written row, is admin-only, and pushes with the New lead sound', async () => {
    const lead = TRIGGER_REGISTRY.new_lead_email;
    expect(lead).toEqual(expect.objectContaining({ category: 'new_lead', priority: 'high', group: 'Leads & Sales', adminRoleOnly: true }));
    expect(lead.rule).toEqual({ area: 'Leads', severity: 'needs-you', who: 'person', expiryDays: 30 });
    expect(lead.build(bannerPayload)).toEqual({ title: bannerPayload.alertTitle, body: bannerPayload.alertBody, link: bannerPayload.alertLink });
    expect(lead.build({}).link).toBe('/admin/email');
    await triggerNotification('new_lead_email', bannerPayload, { pushOnly: true, adminOnly: true });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    const sent = PushService.sendToAdminUsers.mock.calls.at(-1)[1]('admin-1');
    expect(sent).toMatchObject({ title: bannerPayload.alertTitle, tag: 'waves-new_lead_email-n-42', sound: 'waves-lead.caf' });
  });

  test('new_lead_quote builds from the written row, is admin-only, and pushes with the New lead sound', async () => {
    const quote = TRIGGER_REGISTRY.new_lead_quote;
    expect(quote).toEqual(expect.objectContaining({ label: 'New website quote banner', category: 'new_lead', priority: 'high', group: 'Leads & Sales', adminRoleOnly: true }));
    expect(quote.rule).toEqual({ area: 'Leads', severity: 'needs-you', who: 'person', expiryDays: 30 });
    expect(quote.build(bannerPayload)).toEqual({ title: bannerPayload.alertTitle, body: bannerPayload.alertBody, link: bannerPayload.alertLink });
    expect(quote.build({})).toEqual({ title: 'New website quote', body: 'Open the lead to see the quote and call.', link: '/admin/leads' });
    await triggerNotification('new_lead_quote', bannerPayload, { pushOnly: true, adminOnly: true });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    const sent = PushService.sendToAdminUsers.mock.calls.at(-1)[1]('admin-1');
    expect(sent).toMatchObject({ title: bannerPayload.alertTitle, tag: 'waves-new_lead_quote-n-42', sound: 'waves-lead.caf' });
  });

  test('the banner is tagged by its row, so a refresh ring replaces it, and a second row never does', () => {
    expect(__private.pushTagFor('messenger_reply', { alertRowId: 'n-42' })).toBe('waves-messenger_reply-n-42');
    expect(__private.pushTagFor('call_commitment_overdue', { alertRowId: 'n-43' })).toBe('waves-call_commitment_overdue-n-43');
    expect(__private.pushTagFor('messenger_reply', { alertRowId: 'n-42' })).not.toBe(__private.pushTagFor('messenger_reply', { alertRowId: 'n-44' }));
    // Without a row id the old behavior stands.
    expect(__private.pushTagFor('messenger_reply', {})).toBe('waves-messenger_reply');
  });

  test('pushOnly sends the row\'s words with its sound, re-alerts on a repeat, and writes no bell', async () => {
    await triggerNotification('messenger_reply', bannerPayload, { pushOnly: true, adminOnly: true });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(1);
    const sent = PushService.sendToAdminUsers.mock.calls[0][1]('admin-1');
    expect(sent).toMatchObject({ title: bannerPayload.alertTitle, body: bannerPayload.alertBody, url: bannerPayload.alertLink, tag: 'waves-messenger_reply-n-42', renotify: true, sound: 'waves-text.caf' });
  });

  test('the two reminders keep their reminder sound', async () => {
    for (const key of ['sms_operational_followup', 'call_commitment_overdue']) {
      PushService.sendToAdminUsers.mockClear();
      await triggerNotification(key, { ...bannerPayload, customerId: null }, { pushOnly: true, adminOnly: true });
      expect(PushService.sendToAdminUsers.mock.calls[0][1]('admin-1')).toMatchObject({ sound: 'waves-reminder.caf', tag: `waves-${key}-n-42` });
    }
  });

  test('adminOnly keeps a banner off technician phones even for a tech-visible type; without it the type reaches them', async () => {
    await triggerNotification('call_commitment_overdue', bannerPayload, { pushOnly: true, adminOnly: true });
    expect(recipients).toContainEqual({ role: 'admin' });
    withRecipients([{ id: 'admin-1', role: 'admin' }]);
    await triggerNotification('call_commitment_overdue', bannerPayload, { pushOnly: true });
    expect(recipients).not.toContainEqual({ role: 'admin' });
  });

  test('a test account\'s customer gets no banner', async () => {
    jest.resetModules();
    jest.doMock('../services/internal-test-customers', () => ({ isInternalTestCustomerId: (id) => id === 'cust-test' }));
    jest.doMock('../models/db', () => jest.fn(() => tableMock([])));
    jest.doMock('../services/push-notifications', () => ({ sendToAdminUsers: jest.fn(async () => ({})) }));
    jest.doMock('../services/notification-service', () => ({ notifyAdmin: jest.fn() }));
    const fresh = require('../services/notification-triggers');
    const Push = require('../services/push-notifications');
    const out = await fresh.triggerNotification('sms_operational_followup', { ...bannerPayload, customerId: 'cust-test' }, { pushOnly: true, adminOnly: true });
    expect(out.suppressed).toBe(true);
    expect(Push.sendToAdminUsers).not.toHaveBeenCalled();
    jest.dontMock('../services/internal-test-customers');
  });
});

// Registry labels (owner 2026-11-05, admin-alert plan S1): the bell row a registry event writes also stores the
// labels its rule declares.
describe('registry labels on the bell row', () => {
  const ringMetadata = async (key, payload, { opts = {} } = {}) => {
    db.mockImplementation((table) => (
      table === 'technicians' ? tableMock([{ id: 'admin-1', role: 'admin' }]) : tableMock([])
    ));
    NotificationService.notifyAdmin.mockClear();
    NotificationService.notifyAdmin.mockResolvedValue({ id: 'notif-1' });
    await triggerNotification(key, payload, opts);
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    return NotificationService.notifyAdmin.mock.calls[0][3].metadata;
  };
  const missedCall = { customerId: null, name: 'Pat Sample', phone: '+19415550100', callLogId: 'call-1' };

  // Spies are undone one by one: restoreAllMocks would also reset the module mocks above (notifyAdmin's return value).
  const spies = [];
  const spy = (obj, name) => { const s = jest.spyOn(obj, name); spies.push(s); return s; };
  afterEach(() => { while (spies.length) spies.pop().mockRestore(); });

  test('a customer contact row stores area, severity, who, doneWhen and contact true, and no subject', async () => {
    const on = await ringMetadata('customer_missed_call', missedCall);
    expect(on).toMatchObject({ area: 'Comms', severity: 'needs-you', who: 'person', doneWhen: 'caller_reached', contact: true });
    expect(on).not.toHaveProperty('promise');
    expect(on).not.toHaveProperty('subject');
    expect(on).toMatchObject({ triggerKey: 'customer_missed_call', priority: expect.any(String), payload: expect.any(Object) });
  });

  test('a promise type stores promise true and never contact; an expiry type stores no doneWhen', async () => {
    const promise = await ringMetadata('promise_chaser', { customerName: 'Pat Sample', phone: '+19415550100', callLogId: 'call-2' });
    expect(promise).toMatchObject({ area: 'Comms', severity: 'needs-you', who: 'person', doneWhen: 'promise_fulfilled', promise: true });
    expect(promise).not.toHaveProperty('contact');
    const expiring = await ringMetadata('twilio_failure', { error: 'test', to: '+19415550100' });
    expect(expiring).toMatchObject({ area: 'Comms', severity: 'needs-you', who: 'person' });
    expect(expiring).not.toHaveProperty('doneWhen');
    expect(expiring).not.toHaveProperty('contact');
    expect(expiring).not.toHaveProperty('promise');
  });

  test('an engineering type stores who claude and severity broken', async () => {
    const meta = await ringMetadata('seo_sync_failed', { error: 'sync failed' });
    expect(meta).toMatchObject({ area: 'Content', severity: 'broken', who: 'claude' });
  });

  test("the built alert's own fields win over the rule's", async () => {
    const original = TRIGGER_REGISTRY.customer_missed_call.build;
    spy(TRIGGER_REGISTRY.customer_missed_call, 'build').mockImplementation((p) => ({
      ...original(p), alert: { area: 'Schedule', doneWhen: 'own_done_when', who: 'either', extra: 'kept' },
    }));
    const meta = await ringMetadata('customer_missed_call', missedCall);
    expect(meta).toMatchObject({ area: 'Schedule', doneWhen: 'own_done_when', who: 'either', extra: 'kept', severity: 'needs-you', contact: true });
  });

  test('registryLabels drops every value the composer would refuse, and never invents a subject', () => {
    const { registryLabels } = __private;
    expect(registryLabels({ rule: { area: 'Nowhere', severity: 'urgent', who: 'robot', doneWhen: 'Not Valid', contact: 'yes', promise: 1 } })).toEqual({});
    expect(registryLabels({ rule: { area: 'Billing', severity: 'urgent', who: 'person', doneWhen: 'invoice_paid', contact: false } }))
      .toEqual({ area: 'Billing', who: 'person', doneWhen: 'invoice_paid' });
    // Both declarations together are refused as a pair, like the composer; one alone is kept only as true.
    expect(registryLabels({ rule: { area: 'Comms', contact: true, promise: true } })).toEqual({ area: 'Comms' });
    expect(registryLabels({ rule: { area: 'Comms', promise: true } })).toEqual({ area: 'Comms', promise: true });
    expect(registryLabels({ rule: { area: 'Comms', subject: { type: 'customer', id: 'c-1' }, buttons: { kind: 'x' } } })).toEqual({ area: 'Comms' });
    expect(registryLabels({})).toEqual({});
    expect(registryLabels(undefined)).toEqual({});
    expect(registryLabels({ rule: null })).toEqual({});
  });

  test('every registry type stores exactly the labels its rule declares, no more', () => {
    for (const [key, trigger] of Object.entries(TRIGGER_REGISTRY)) {
      const { area, severity, who, doneWhen, contact, promise } = trigger.rule;
      const expected = { area, severity, who, ...(doneWhen ? { doneWhen } : {}), ...(contact ? { contact: true } : {}), ...(promise ? { promise: true } : {}) };
      expect({ key, labels: __private.registryLabels(trigger) }).toEqual({ key, labels: expected });
    }
  });

  test('a Claude fault the bell policy drops is rescued with its labels, still Activity-only with no push', async () => {
    const PushService = PushServiceHeld;
    const bellPolicy = require('../services/notification-bell-policy');
    spy(bellPolicy, 'isBellPolicyEnabled').mockReturnValue(true);
    spy(bellPolicy, 'bellAllowed').mockResolvedValue(false);
    PushService.sendToAdminUsers.mockClear();
    const meta = await ringMetadata('property_lookup_canary_failed', { failures: ['golden_addr:Example (no parcel)'] }, { opts: { dedupeKey: 'property-lookup-canary:2026-11-05' } });
    expect(meta).toMatchObject({ triggerKey: 'property_lookup_canary_failed', area: 'System', severity: 'broken', who: 'claude', feed: 'activity', claudeQueue: 'property_lookup_canary_failed' });
    expect(PushService.sendToAdminUsers).not.toHaveBeenCalled();
  });

  test('a customer contact row with registry labels still passes the policy, keeps bell: true and still pushes', async () => {
    const PushService = PushServiceHeld;
    const bellPolicy = require('../services/notification-bell-policy');
    bellPolicy.clearOverrideCache();
    spy(bellPolicy, 'isBellPolicyEnabled').mockReturnValue(true);
    PushService.sendToAdminUsers.mockClear();
    db.mockImplementation((table) => (
      table === 'technicians' ? tableMock([{ id: 'admin-1', role: 'admin' }]) : tableMock([])
    ));
    NotificationService.notifyAdmin.mockClear();
    NotificationService.notifyAdmin.mockResolvedValue({ id: 'notif-1' });
    PushService.sendToAdminUsers.mockClear();
    const stats = await triggerNotification('bundle_quote_requested', { customerName: 'Pat Bundle', customerId: 'cust-9' });
    const options = NotificationService.notifyAdmin.mock.calls[0]?.[3];
    expect(options.bell).toBe(true);
    expect(options.metadata).toMatchObject({ contact: true, severity: 'needs-you', who: 'person' });
    expect(stats.policySilenced).toBeUndefined();
    expect(PushService.sendToAdminUsers.mock.calls.length).toBe(1);
  });

  // Helper: in-memory sms_send_claims stand-in supporting owner-scoped push
  // leases and per-device partial-delivery markers.
  function makePushLeaseStore() {
    const store = new Map(); // key -> { id, outcome, stale }
    db.raw = jest.fn(async (sql, params) => {
      if (/INSERT INTO sms_send_claims/i.test(sql)) {
        const key = params[0];
        const outcome = params.length > 1 ? params[1] : 'delivered';
        if (store.has(key)) return { rows: [] };
        const id = store.size + 1;
        store.set(key, { id, outcome, stale: false });
        return { rows: [{ id }] };
      }
      if (/UPDATE sms_send_claims/i.test(sql)) {
        const [ownerToken, key] = params;
        const row = store.get(key);
        if (row && (row.outcome === 'pending' || String(row.outcome).startsWith('pending:')) && row.stale) {
          row.outcome = ownerToken;
          row.stale = false;
          return { rows: [{ id: row.id }] };
        }
        return { rows: [] };
      }
      return { rows: [] };
    });
    const claimsTable = () => ({
      where: (cond) => ({
        first: async () => {
          const row = store.get(cond.claim_key);
          if (!row) return null;
          if (cond.outcome !== undefined && row.outcome !== cond.outcome) return null;
          return row;
        },
        update: async (patch) => {
          const row = store.get(cond.claim_key);
          if (!row || (cond.outcome !== undefined && row.outcome !== cond.outcome)) return 0;
          if (patch.outcome) row.outcome = patch.outcome;
          row.stale = false;
          return 1;
        },
        del: async () => {
          const row = store.get(cond.claim_key);
          if (!row || (cond.outcome !== undefined && row.outcome !== cond.outcome)) return 0;
          store.delete(cond.claim_key);
          return 1;
        },
      }),
      whereIn: (_col, keys) => ({
        select: async () => keys.filter((k) => store.has(k)).map((claim_key) => ({ claim_key })),
      }),
    });
    return { store, claimsTable };
  }

  test('keyed push deduplicates across bell preference changes and returns confirmed delivery evidence on replay', async () => {
    const PushService = PushServiceHeld;
    const bellPolicy = require('../services/notification-bell-policy');
    bellPolicy.clearOverrideCache();
    spy(bellPolicy, 'isBellPolicyEnabled').mockReturnValue(false);
    const { store, claimsTable } = makePushLeaseStore();
    let bellEnabled = false;
    db.mockImplementation((table) => {
      if (table === 'technicians') return tableMock([{ id: 'admin-1', role: 'admin' }]);
      if (table === 'notification_preferences') {
        return tableMock([{ admin_user_id: 'admin-1', trigger_key: 'relay_unbooked_call', bell_enabled: bellEnabled, push_enabled: true, sound_enabled: true }]);
      }
      if (table === 'sms_send_claims') return claimsTable();
      return tableMock([]);
    });
    NotificationService.notifyAdmin.mockClear();
    NotificationService.notifyAdmin.mockResolvedValue({ id: 'n-bell-later', deduped: false });
    PushService.sendToAdminUsers.mockClear();
    PushService.sendToAdminUsers.mockResolvedValue({ sent: 1, failed: 0, subscriptions: 1 });

    // Attempt 1: bells disabled -> pushes once and marks claim outcome='delivered'.
    const first = await triggerNotification(
      'relay_unbooked_call',
      { from: '+19415550199', callSid: 'CA-pushonly-1' },
      { dedupeKey: 'relay-unbooked:CA-pushonly-1' },
    );
    expect(first.bellWritten).toBe(false);
    expect(first.deduped).toBeUndefined();
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(1);
    expect(store.get('notif_push_dedupe:relay_unbooked_call:relay-unbooked:CA-pushonly-1')?.outcome).toBe('delivered');

    // Attempt 2: replay with bells still disabled -> deduped WITH push.sent > 0 so retry callers settle.
    const replay = await triggerNotification(
      'relay_unbooked_call',
      { from: '+19415550199', callSid: 'CA-pushonly-1' },
      { dedupeKey: 'relay-unbooked:CA-pushonly-1' },
    );
    expect(replay.deduped).toBe(true);
    expect(replay.push).toEqual({ sent: 1, deduped: true });
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(1);

    // Attempt 3: admin turns bells ON -> writes bell row, but push stays deduped via shared delivery claim.
    bellEnabled = true;
    const afterBellOn = await triggerNotification(
      'relay_unbooked_call',
      { from: '+19415550199', callSid: 'CA-pushonly-1' },
      { dedupeKey: 'relay-unbooked:CA-pushonly-1' },
    );
    expect(afterBellOn.bellWritten).toBe(true);
    expect(afterBellOn.deduped).toBe(true);
    expect(afterBellOn.push).toEqual({ sent: 1, deduped: true });
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(1);
  });

  test('push-only prefs: distinct SMS thread messages push separately by twilioSid while replay of the second is deduped', async () => {
    const PushService = PushServiceHeld;
    const bellPolicy = require('../services/notification-bell-policy');
    bellPolicy.clearOverrideCache();
    spy(bellPolicy, 'isBellPolicyEnabled').mockReturnValue(false);
    const { claimsTable } = makePushLeaseStore();
    db.mockImplementation((table) => {
      if (table === 'technicians') return tableMock([{ id: 'admin-1', role: 'admin' }]);
      if (table === 'notification_preferences') {
        return tableMock([{ admin_user_id: 'admin-1', trigger_key: 'sms_reply', bell_enabled: false, push_enabled: true, sound_enabled: true }]);
      }
      if (table === 'sms_send_claims') return claimsTable();
      return tableMock([]);
    });
    PushService.sendToAdminUsers.mockClear();
    PushService.sendToAdminUsers.mockResolvedValue({ sent: 1, failed: 0, subscriptions: 1 });

    await triggerNotification(
      'sms_reply',
      { customerName: 'Alex', customerId: 'cust-1', message: 'First text', twilioSid: 'SM-thread-1' },
      { dedupeKey: 'inbound-sms:cust-1', refreshOnDedupe: true },
    );
    await triggerNotification(
      'sms_reply',
      { customerName: 'Alex', customerId: 'cust-1', message: 'Second text', twilioSid: 'SM-thread-2' },
      { dedupeKey: 'inbound-sms:cust-1', refreshOnDedupe: true },
    );
    const replaySecond = await triggerNotification(
      'sms_reply',
      { customerName: 'Alex', customerId: 'cust-1', message: 'Second text', twilioSid: 'SM-thread-2' },
      { dedupeKey: 'inbound-sms:cust-1', refreshOnDedupe: true },
    );

    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(2);
    expect(replaySecond.deduped).toBe(true);
    expect(replaySecond.push).toEqual({ sent: 1, deduped: true });
  });

  test('push lease releases on zero delivery (failed, skipped/unconfigured, empty), reclaims abandoned leases, and tracks partial delivery', async () => {
    const PushService = PushServiceHeld;
    const bellPolicy = require('../services/notification-bell-policy');
    bellPolicy.clearOverrideCache();
    spy(bellPolicy, 'isBellPolicyEnabled').mockReturnValue(false);
    const { store, claimsTable } = makePushLeaseStore();
    db.mockImplementation((table) => {
      if (table === 'technicians') return tableMock([{ id: 'admin-1', role: 'admin' }]);
      if (table === 'notification_preferences') {
        return tableMock([{ admin_user_id: 'admin-1', trigger_key: 'relay_unbooked_call', bell_enabled: false, push_enabled: true, sound_enabled: true }]);
      }
      if (table === 'push_subscriptions') {
        const subs = [{ id: 'sub-1' }, { id: 'sub-2' }];
        return { whereIn: () => ({ where: () => ({ select: async () => subs }) }) };
      }
      if (table === 'sms_send_claims') return claimsTable();
      return tableMock([]);
    });

    PushService.sendToAdminUsers.mockClear();
    PushService.sendToAdminUsers
      .mockResolvedValueOnce({ sent: 0, failed: 1, subscriptions: 1 })
      .mockResolvedValueOnce({ sent: 0, failed: 0, skipped: 1, subscriptions: 1 })
      .mockImplementationOnce(async (_ids, _payloadFor, opts) => {
        opts?.onDelivered?.({ id: 'sub-1' });
        return { sent: 1, failed: 1, subscriptions: 2 };
      })
      .mockResolvedValueOnce({ sent: 1, failed: 0, subscriptions: 2 })
      .mockResolvedValueOnce({ sent: 1, failed: 0, subscriptions: 1 });

    // 1. All devices failed -> lease released so retry runs.
    const failedAll = await triggerNotification(
      'relay_unbooked_call',
      { from: '+19415550199', callSid: 'CA-retry-1' },
      { dedupeKey: 'relay-unbooked:CA-retry-1' },
    );
    expect(failedAll.retryable).toBe(true);
    expect(store.size).toBe(0);

    // 2. Skipped / unconfigured transport (sent=0, failed=0, skipped=1) -> lease released so retry runs after recovery.
    await triggerNotification(
      'relay_unbooked_call',
      { from: '+19415550199', callSid: 'CA-retry-1' },
      { dedupeKey: 'relay-unbooked:CA-retry-1' },
    );
    expect(store.size).toBe(0);

    // 3. Partial delivery (sub-1 ok, sub-2 failed) -> persists sub-1, releases
    // pending lease (NOT marked delivered yet), and stays retryable.
    const partial = await triggerNotification(
      'relay_unbooked_call',
      { from: '+19415550199', callSid: 'CA-retry-1' },
      { dedupeKey: 'relay-unbooked:CA-retry-1' },
    );
    expect(partial.retryable).toBe(true);
    expect(partial.deliveredSubscriptionIds).toEqual(['sub-1']);
    expect(store.get('notif_push_dedupe:relay_unbooked_call:relay-unbooked:CA-retry-1')).toBeUndefined();

    // 4. Retry WITHOUT caller-supplied deliveredSubscriptionIds loads persisted
    // sub-1 automatically, delivers remaining sub-2, and ONLY THEN marks delivered.
    const finished = await triggerNotification(
      'relay_unbooked_call',
      { from: '+19415550199', callSid: 'CA-retry-1' },
      { dedupeKey: 'relay-unbooked:CA-retry-1' },
    );
    expect(finished.deduped).toBeUndefined();
    expect(PushService.sendToAdminUsers.mock.calls[3][2]).toMatchObject({
      deliveredSubscriptionIds: ['sub-1'],
    });
    expect(store.get('notif_push_dedupe:relay_unbooked_call:relay-unbooked:CA-retry-1')?.outcome).toBe('delivered');

    // 5. Abandoned pending lease (crashed worker >5 min ago) is reclaimed and delivers cleanly.
    store.set('notif_push_dedupe:relay_unbooked_call:relay-unbooked:CA-abandoned', { id: 99, outcome: 'pending:oldowner00000001', stale: true });
    const recovered = await triggerNotification(
      'relay_unbooked_call',
      { from: '+19415550199', callSid: 'CA-abandoned' },
      { dedupeKey: 'relay-unbooked:CA-abandoned' },
    );
    expect(recovered.deduped).toBeUndefined();
    expect(store.get('notif_push_dedupe:relay_unbooked_call:relay-unbooked:CA-abandoned')?.outcome).toBe('delivered');
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(5);
  });

  test('saved bell does not block push recovery after failed pushes, in-flight stays retryable, and lost lease halts fan-out', async () => {
    const PushService = PushServiceHeld;
    const bellPolicy = require('../services/notification-bell-policy');
    bellPolicy.clearOverrideCache();
    spy(bellPolicy, 'isBellPolicyEnabled').mockReturnValue(false);
    const { store, claimsTable } = makePushLeaseStore();
    db.mockImplementation((table) => {
      if (table === 'technicians') return tableMock([{ id: 'admin-1', role: 'admin' }]);
      if (table === 'notification_preferences') {
        return tableMock([{ admin_user_id: 'admin-1', trigger_key: 'relay_unbooked_call', bell_enabled: true, push_enabled: true, sound_enabled: true }]);
      }
      if (table === 'sms_send_claims') return claimsTable();
      return tableMock([]);
    });

    // Bell writes on attempt 1, dedupes on attempt 2 and 3.
    NotificationService.notifyAdmin.mockReset();
    NotificationService.notifyAdmin
      .mockResolvedValueOnce({ id: 'n-bell-1', deduped: false })
      .mockResolvedValue({ id: 'n-bell-1', deduped: true, refreshed: false });
    PushService.sendToAdminUsers.mockReset();
    PushService.sendToAdminUsers
      .mockResolvedValueOnce({ sent: 0, failed: 1, subscriptions: 1 })
      .mockResolvedValueOnce({ sent: 1, failed: 0, subscriptions: 1 });

    // Attempt 1: bell written, all pushes fail -> lease released.
    const first = await triggerNotification(
      'relay_unbooked_call',
      { from: '+19415550199', callSid: 'CA-bell-retry' },
      { dedupeKey: 'relay-unbooked:CA-bell-retry' },
    );
    expect(first.bellWritten).toBe(true);
    expect(first.retryable).toBe(true);
    expect(store.size).toBe(0);

    // Attempt 2: bell dedupes, but push lease recovers and delivers the push!
    const retry = await triggerNotification(
      'relay_unbooked_call',
      { from: '+19415550199', callSid: 'CA-bell-retry' },
      { dedupeKey: 'relay-unbooked:CA-bell-retry' },
    );
    expect(retry.bellWritten).toBe(true);
    expect(retry.deduped).toBeUndefined();
    expect(retry.push).toMatchObject({ sent: 1, failed: 0 });
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(2);

    // Attempt 3: both bell and delivered push lease dedupe cleanly.
    const settled = await triggerNotification(
      'relay_unbooked_call',
      { from: '+19415550199', callSid: 'CA-bell-retry' },
      { dedupeKey: 'relay-unbooked:CA-bell-retry' },
    );
    expect(settled.deduped).toBe(true);
    expect(settled.push).toEqual({ sent: 1, deduped: true });
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(2);

    // In-flight lease held by another worker returns inFlight+retryable, NEVER deduped.
    store.set('notif_push_dedupe:relay_unbooked_call:relay-unbooked:CA-inflight', { id: 50, outcome: 'pending:activeworker1234', stale: false });
    const inFlight = await triggerNotification(
      'relay_unbooked_call',
      { from: '+19415550199', callSid: 'CA-inflight' },
      { dedupeKey: 'relay-unbooked:CA-inflight' },
    );
    expect(inFlight.inFlight).toBe(true);
    expect(inFlight.retryable).toBe(true);
    expect(inFlight.deduped).toBeUndefined();
    expect(inFlight.push).toBeNull();

    // Expired lease reclaimed mid-fan-out: beforeHandoff returns false and stale owner leaves replacement lease intact.
    const claimKey = 'notif_push_dedupe:relay_unbooked_call:relay-unbooked:CA-stolen';
    PushService.sendToAdminUsers.mockImplementationOnce(async (_ids, _payloadFor, opts) => {
      // Simulate replacement worker reclaiming the lease before device handoff.
      store.set(claimKey, { id: 60, outcome: 'pending:replacement00001', stale: false });
      const canContinue = await opts.beforeHandoff();
      expect(canContinue).toBe(false);
      return { sent: 0, failed: 0, superseded: true, subscriptions: 1 };
    });
    const staleOutcome = await triggerNotification(
      'relay_unbooked_call',
      { from: '+19415550199', callSid: 'CA-stolen' },
      { dedupeKey: 'relay-unbooked:CA-stolen' },
    );
    expect(staleOutcome.inFlight).toBe(true);
    expect(staleOutcome.retryable).toBe(true);
    expect(store.get(claimKey)?.outcome).toBe('pending:replacement00001');

    // Mixed sent + unconfigured-transport skipped stays retryable and preserves accepted device ID.
    PushService.sendToAdminUsers.mockImplementationOnce(async (_ids, _payloadFor, opts) => {
      opts?.onDelivered?.({ id: 'sub-ios-1' });
      return { sent: 1, failed: 0, skipped: 1, subscriptions: 2 };
    });
    const skippedPartial = await triggerNotification(
      'relay_unbooked_call',
      { from: '+19415550199', callSid: 'CA-partial-skip' },
      { dedupeKey: 'relay-unbooked:CA-partial-skip' },
    );
    expect(skippedPartial.retryable).toBe(true);
    expect(skippedPartial.deliveredSubscriptionIds).toEqual(['sub-ios-1']);
    expect(store.get('notif_push_dedupe:relay_unbooked_call:relay-unbooked:CA-partial-skip')).toBeUndefined();

    // Failed lease renewal during beforeHandoff returns retryable pushFailed instead of superseded_before_push.
    const dbErrKey = 'notif_push_dedupe:relay_unbooked_call:relay-unbooked:CA-lease-err';
    const baseClaimsTable = claimsTable;
    let failOwnerRenew = false;
    let failSubList = false;
    db.mockImplementation((table) => {
      if (table === 'technicians') return tableMock([{ id: 'admin-1', role: 'admin' }]);
      if (table === 'notification_preferences') {
        return tableMock([{ admin_user_id: 'admin-1', trigger_key: 'relay_unbooked_call', bell_enabled: false, push_enabled: true, sound_enabled: true }]);
      }
      if (table === 'push_subscriptions') {
        const subs = [{ id: 'sub-1' }, { id: 'sub-2' }];
        return { whereIn: () => ({ where: () => ({ select: async () => subs }) }) };
      }
      if (table === 'sms_send_claims') {
        const base = baseClaimsTable();
        return {
          ...base,
          where: (cond) => {
            const w = base.where(cond);
            return {
              ...w,
              first: async () => {
                if (failSubList && String(cond.claim_key || '').startsWith('notif_push_partial:')) {
                  throw Object.assign(new Error('sub list lost'), { code: '57P01' });
                }
                return w.first();
              },
              update: async (patch) => {
                if (failOwnerRenew && cond.outcome && !patch.outcome) {
                  throw Object.assign(new Error('owner renew lost'), { code: '57P01' });
                }
                return w.update(patch);
              },
            };
          },
        };
      }
      return tableMock([]);
    });

    failOwnerRenew = true;
    PushService.sendToAdminUsers.mockImplementationOnce(async (_ids, _payloadFor, opts) => {
      const ok = await opts.beforeHandoff();
      expect(ok).toBe(false);
      return { sent: 0, failed: 0, superseded: true, subscriptions: 1 };
    });
    const ownerErrRes = await triggerNotification(
      'relay_unbooked_call',
      { from: '+19415550199', callSid: 'CA-lease-err' },
      { dedupeKey: 'relay-unbooked:CA-lease-err' },
    );
    expect(ownerErrRes.retryable).toBe(true);
    expect(ownerErrRes.pushFailed).toBe('before_handoff');
    expect(ownerErrRes.push?.skipped).not.toBe('superseded_before_push');
    expect(store.get(dbErrKey)).toBeUndefined();
    failOwnerRenew = false;

    // Failed persisted delivery-history lookup aborts before send, releases lease, and returns retryable.
    failSubList = true;
    const callsBeforeSubErr = PushService.sendToAdminUsers.mock.calls.length;
    const subErrRes = await triggerNotification(
      'relay_unbooked_call',
      { from: '+19415550199', callSid: 'CA-sub-err' },
      { dedupeKey: 'relay-unbooked:CA-sub-err' },
    );
    expect(PushService.sendToAdminUsers.mock.calls.length).toBe(callsBeforeSubErr);
    expect(subErrRes.retryable).toBe(true);
    expect(subErrRes.pushFailed).toBe('before_handoff');
    expect(store.get('notif_push_dedupe:relay_unbooked_call:relay-unbooked:CA-sub-err')).toBeUndefined();
    failSubList = false;

    // If a delivered device's marker write fails during partial delivery (and retry confirm also fails),
    // retain the pending lease rather than releasing it and letting an immediate retry double-push.
    const markerFailKey = 'notif_push_dedupe:relay_unbooked_call:relay-unbooked:CA-marker-fail';
    const rawImpl = db.raw.getMockImplementation();
    db.raw.mockImplementation(async (sql, params) => {
      if (String(params?.[0] || '').startsWith('notif_push_sub:')) {
        throw Object.assign(new Error('marker write down'), { code: '57P01' });
      }
      return rawImpl(sql, params);
    });
    PushService.sendToAdminUsers.mockImplementationOnce(async (_ids, _payloadFor, opts) => {
      opts?.onDelivered?.({ id: 'sub-1' });
      return { sent: 1, failed: 1, subscriptions: 2 };
    });
    const markerFailRes = await triggerNotification(
      'relay_unbooked_call',
      { from: '+19415550199', callSid: 'CA-marker-fail' },
      { dedupeKey: 'relay-unbooked:CA-marker-fail' },
    );
    expect(markerFailRes.retryable).toBe(true);
    expect(store.get(markerFailKey)?.outcome).toMatch(/^pending:/);
    db.raw.mockImplementation(rawImpl);
  });

  test('sandy_transfer_no_context pushOnly banner sends committed row words with waves-missed-call.caf sound', async () => {
    const PushService = PushServiceHeld;
    const bellPolicy = require('../services/notification-bell-policy');
    spy(bellPolicy, 'isBellPolicyEnabled').mockReturnValue(true);
    db.mockImplementation((table) => (
      table === 'technicians' ? tableMock([{ id: 'admin-1', role: 'admin' }]) : tableMock([])
    ));
    PushService.sendToAdminUsers.mockClear();

    await triggerNotification('sandy_transfer_no_context', {
      alertRowId: 'n-tx-1',
      alertTitle: 'Jennifer transfer without context',
      alertBody: 'A caller from ***-0199 was transferred — ask the caller to recap.',
      alertLink: '/admin/communications#tab=calls&call=99',
    }, { pushOnly: true, adminOnly: true, bellAuthorized: true });

    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(1);
    const [, payloadFor] = PushService.sendToAdminUsers.mock.calls[0];
    expect(payloadFor('admin-1')).toMatchObject({
      title: 'Jennifer transfer without context',
      body: 'A caller from ***-0199 was transferred — ask the caller to recap.',
      url: '/admin/communications#tab=calls&call=99',
      sound: 'waves-missed-call.caf',
    });
  });
});
