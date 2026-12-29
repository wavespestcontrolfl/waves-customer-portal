const { assembleEmailReplyContext, LIMITS } = require('../services/email/email-reply-context');

const MAILBOX = 'contact@wavespestcontrol.com';
const CUSTOMER = {
  id: 'customer-1', first_name: 'Casey', last_name: 'Example', email: 'customer@example.test',
  active: true, deleted_at: null, updated_at: '2026-09-01T12:00:00Z',
};
const EMAIL = {
  id: 'email-current', gmail_thread_id: 'thread-1', from_address: CUSTOMER.email,
  to_address: `Waves <${MAILBOX}>`, cc_address: '', bcc_address: '', reply_to_invalid: false,
  subject: 'Service question', body_text: 'Can you confirm my visit?',
  label_ids: ['INBOX'], received_at: '2026-09-10T16:00:00Z', customer_id: CUSTOMER.id,
  authentication_results: 'mx.google.com; dkim=pass header.d=example.test',
};

function queryFor(rows) {
  let result = rows.slice();
  let columns = null;
  const query = {
    where(arg, operator, value) {
      if (typeof arg === 'object') {
        result = result.filter((row) => Object.entries(arg).every(([key, expected]) => row[key] === expected));
      } else if (operator === '<=') {
        result = result.filter((row) => new Date(row[arg]) <= new Date(value));
      }
      return query;
    },
    whereNull(column) { result = result.filter((row) => row[column] == null); return query; },
    whereRaw(sql, bindings = []) {
      if (/LOWER\(TRIM\(email\)\)/.test(sql)) {
        result = result.filter((row) => String(row.email || '').trim().toLowerCase() === bindings[0]);
      }
      if (/COALESCE\(label_ids/.test(sql)) {
        result = result.filter((row) => !(row.label_ids || []).includes('DRAFT'));
      }
      if (/customer_id IS NULL/.test(sql)) {
        result = result.filter((row) => row.customer_id == null || String(row.customer_id) === String(bindings[0]));
      }
      if (/LOWER\(TRIM\(from_address\)\)/.test(sql)) {
        const [sender, mailboxPattern, mailbox, senderPattern] = bindings;
        const includes = (value, pattern) => String(value || '').toLowerCase().includes(String(pattern).replaceAll('%', ''));
        result = result.filter((row) => (
          String(row.from_address || '').toLowerCase() === sender && includes(row.to_address, mailboxPattern)
        ) || (
          String(row.from_address || '').toLowerCase() === mailbox && includes(row.to_address, senderPattern)
        ));
      }
      return query;
    },
    orderBy(column, direction = 'asc') {
      result.sort((a, b) => {
        const order = new Date(a[column]) - new Date(b[column]);
        return direction === 'desc' ? -order : order;
      });
      return query;
    },
    whereIn(column, values) { result = result.filter((row) => values.includes(row[column])); return query; },
    limit(limit) { result = result.slice(0, limit); return query; },
    select(...selected) { columns = selected.length === 1 && selected[0] === '*' ? null : selected; return query; },
    then(resolve, reject) {
      const shaped = columns ? result.map((row) => Object.fromEntries(columns.map((key) => [key, row[key]]))) : result;
      return Promise.resolve(shaped).then(resolve, reject);
    },
  };
  return query;
}

function fakeDatabase({ customers = [CUSTOMER], properties = [{ id: 'property-1', customer_id: CUSTOMER.id, active: true }], emails = [EMAIL], visits = [], failEmails = false } = {}) {
  return jest.fn((table) => {
    if (table === 'scheduled_services') return queryFor(visits);
    if (table === 'customers') return queryFor(customers);
    if (table === 'customer_properties') return queryFor(properties);
    if (table === 'emails') {
      if (failEmails) throw new Error('thread unavailable');
      return queryFor(emails);
    }
    throw new Error(`unexpected table ${table}`);
  });
}

function aggregatorContext(overrides = {}) {
  return {
    known: true,
    customer: {
      billingLane: {
        resolvedMode: 'monthly_membership', mode: 'monthly_membership', explicit: true, monthlyBilled: true,
        label: 'Monthly membership authority', monthlyDues: { base: 98, surcharge: 2.84, total: 100.84, surcharged: true, basis: 'credit_card_surcharge' },
      },
    },
    billing: {
      unavailable: false, outstandingBalance: 75,
      openInvoice: { title: 'Quarterly service', status: 'sent', amountDue: 75, dueDate: '2026-09-15' },
      payerBilledInvoice: true,
      recentPayments: [{ amount: 50, status: 'paid', payment_date: '2026-09-01T14:00:00Z', processor_secret: 'omit-me' }],
      cardOnFile: { last4: '1234' },
    },
    upcomingServices: [{ type: 'Pest control', date: '2026-09-15', window: '9–11 AM', status: 'confirmed', tech: 'Technician' }],
    lastService: { type: 'Pest control', date: '2026-08-15', notes: 'Gate code 4545. WHAT WE DID.' },
    pendingEstimate: { status: 'sent', tier: 'Silver', monthlyTotal: 999, sentAt: '2026-09-02T14:00:00Z' },
    smsHistory: [], recentCalls: [], sourceHealth: { recentCalls: 'ok' },
    ...overrides,
  };
}

describe('assembleEmailReplyContext', () => {
  test.each([
    ['shared address', [CUSTOMER, { ...CUSTOMER, id: 'customer-2' }], null, 'identity_ambiguous'],
    ['deleted customer', [{ ...CUSTOMER, deleted_at: '2026-09-01T00:00:00Z' }], null, 'identity_unavailable'],
    ['inactive customer', [{ ...CUSTOMER, active: false }], null, 'identity_unavailable'],
    ['conflicting linked id', [CUSTOMER], { ...EMAIL, customer_id: 'customer-2' }, 'identity_conflict'],
  ])('fails closed for %s before aggregation', async (name, customers, emailOverride, reason) => {
    const aggregator = { getContextForCustomer: jest.fn() };
    const result = await assembleEmailReplyContext(emailOverride || EMAIL, {
      database: fakeDatabase({ customers }), aggregator, mailboxAddress: MAILBOX,
    });
    expect(result).toMatchObject({ ok: false, reason });
    expect(aggregator.getContextForCustomer).not.toHaveBeenCalled();
  });

  test('rejects non-mailbox inbound and historical replay before customer reads', async () => {
    const database = fakeDatabase();
    const aggregator = { getContextForCustomer: jest.fn() };
    await expect(assembleEmailReplyContext({ ...EMAIL, to_address: 'elsewhere@example.test' }, {
      database, aggregator, mailboxAddress: MAILBOX,
    })).resolves.toMatchObject({ ok: false, reason: 'not_inbound' });
    await expect(assembleEmailReplyContext(EMAIL, {
      database, aggregator, mailboxAddress: MAILBOX, mode: 'replay',
    })).resolves.toMatchObject({ ok: false, reason: 'historical_context_unavailable' });
    expect(aggregator.getContextForCustomer).not.toHaveBeenCalled();
  });

  test.each([
    null,
    'mx.google.com; dkim=fail header.d=example.test',
    'mx.google.com; dkim=pass header.d=attacker.test',
  ])('rejects unverified sender auth before reads: %p', async (authenticationResults) => {
    const database = fakeDatabase();
    const aggregator = { getContextForCustomer: jest.fn() };
    const result = await assembleEmailReplyContext({ ...EMAIL, authentication_results: authenticationResults }, {
      database, aggregator, mailboxAddress: MAILBOX,
    });
    expect(result).toMatchObject({ ok: false, reason: 'sender_auth_unverified' });
    expect(database).not.toHaveBeenCalled();
    expect(aggregator.getContextForCustomer).not.toHaveBeenCalled();
  });

  test('ignores archived duplicates when exactly one live customer matches', async () => {
    const aggregator = { getContextForCustomer: jest.fn(async () => aggregatorContext()) };
    const result = await assembleEmailReplyContext(EMAIL, {
      database: fakeDatabase({ customers: [CUSTOMER, { ...CUSTOMER, id: 'archived', active: false, deleted_at: '2026-09-01T00:00:00Z' }] }),
      aggregator, mailboxAddress: MAILBOX,
    });
    expect(result).toMatchObject({ ok: true, identity: { customerId: CUSTOMER.id } });
    expect(aggregator.getContextForCustomer).toHaveBeenCalledTimes(1);
  });

  test('refuses a missing or oversized triggering body before any lookup', async () => {
    const database = fakeDatabase();
    const aggregator = { getContextForCustomer: jest.fn() };
    const options = { database, aggregator, mailboxAddress: MAILBOX };
    await expect(assembleEmailReplyContext({ ...EMAIL, body_text: null, body_html: null, snippet: 'partial' }, options))
      .resolves.toMatchObject({ ok: false, reason: 'inbound_body_unavailable' });
    await expect(assembleEmailReplyContext({ ...EMAIL, body_text: 'x'.repeat(2401) }, options))
      .resolves.toMatchObject({ ok: false, reason: 'inbound_too_large' });
    await expect(assembleEmailReplyContext({ ...EMAIL, body_text: 'On Tue, someone wrote:\n> old question' }, options))
      .resolves.toMatchObject({ ok: false, reason: 'inbound_body_unavailable' });
    expect(database).not.toHaveBeenCalled();
    expect(aggregator.getContextForCustomer).not.toHaveBeenCalled();
  });

  test('an account with two homes names the home of each coming visit, and says when one is not recorded', async () => {
    const visit = { type: 'Pest control', date: '2026-09-15', window: '9–11 AM', status: 'confirmed' };
    const aggregator = { getContextForCustomer: jest.fn(async () => aggregatorContext({
      upcomingServices: [{ ...visit, scheduledServiceId: 'v1' }, { ...visit, scheduledServiceId: 'v2' }],
    })) };
    const result = await assembleEmailReplyContext(EMAIL, {
      database: fakeDatabase({
        properties: [
          { id: 'property-1', customer_id: CUSTOMER.id, active: true, address_line1: '1 Palm St', city: 'Venice' },
          { id: 'property-2', customer_id: CUSTOMER.id, active: true, address_line1: '2 Oak Ave', city: 'Osprey' },
        ],
        visits: [{ id: 'v1', property_id: 'property-2' }, { id: 'v2', property_id: null }],
      }),
      aggregator,
      mailboxAddress: MAILBOX,
    });
    expect(result.ok).toBe(true);
    expect(result.facts.find((item) => item.key === 'homes_on_account').value.homes).toEqual(['1 Palm St, Venice', '2 Oak Ave, Osprey']);
    expect(result.facts.filter((item) => item.key === 'upcoming_visit').map((item) => item.value.home))
      .toEqual(['2 Oak Ave, Osprey', expect.stringContaining('not recorded')]);
  });

  test('asks for the same records the texting agent reads', async () => {
    const aggregator = { getContextForCustomer: jest.fn(async () => aggregatorContext()) };
    await assembleEmailReplyContext(EMAIL, { database: fakeDatabase(), aggregator, mailboxAddress: MAILBOX });
    expect(aggregator.getContextForCustomer).toHaveBeenCalledWith(CUSTOMER, {
      includeVisitLoops: true, includeSmsStaffFacts: { estimate: true, prepaid: true, reports: true, findings: true },
    });
  });

  test('uses HTML-only bodies without flattening quoted history', async () => {
    const htmlEmail = { ...EMAIL, body_text: null, body_html: '<p>Can you confirm the date?</p><blockquote>Old quoted text</blockquote>' };
    const result = await assembleEmailReplyContext(htmlEmail, {
      database: fakeDatabase({ emails: [htmlEmail] }),
      aggregator: { getContextForCustomer: jest.fn(async () => aggregatorContext()) },
      mailboxAddress: MAILBOX,
    });
    expect(result.factsBlock).toContain('Can you confirm the date?');
    expect(result.factsBlock).not.toContain('Old quoted text');
    expect(result.untrusted.emailThread.messages[0].bodyStatus).toBe('present');
  });

  test('projects redacted allowlisted facts and bounded untrusted history', async () => {
    const emails = [
      ...Array.from({ length: 10 }, (_, index) => ({
        ...EMAIL, id: `email-${index}`, body_text: `Message ${index}; door code BLUE`,
        received_at: `2026-09-${String(index + 1).padStart(2, '0')}T16:00:00Z`,
      })),
      { ...EMAIL, id: 'draft', label_ids: ['DRAFT'], body_text: 'draft leak' },
      { ...EMAIL, id: 'later', received_at: '2026-09-11T16:00:00Z', body_text: 'later leak' },
      { ...EMAIL, id: 'other-sender', from_address: 'other@example.test', body_text: 'cross customer leak' },
      { ...EMAIL, id: 'other-customer', customer_id: 'customer-2', body_text: 'linked customer leak' },
      { ...EMAIL, id: 'other-thread', gmail_thread_id: 'thread-2', body_text: 'other thread leak' },
      EMAIL,
    ];
    const smsHistory = Array.from({ length: 12 }, (_, index) => ({
      direction: index % 2 ? 'outbound' : 'inbound', body: `SMS ${index} gate code 9876`, date: `2026-08-${String(index + 1).padStart(2, '0')}T12:00:00Z`,
    }));
    const recentCalls = Array.from({ length: 5 }, (_, index) => ({
      direction: 'inbound', summary: `Call ${index} lockbox 2468`, transcript: 'raw transcript leak',
      outcome: 'follow_up', date: `2026-07-${String(index + 1).padStart(2, '0')}T12:00:00Z`,
    }));
    const aggregator = { getContextForCustomer: jest.fn(async () => aggregatorContext({ smsHistory, recentCalls })) };
    const result = await assembleEmailReplyContext(EMAIL, {
      customer: CUSTOMER, database: fakeDatabase({ emails }), aggregator, mailboxAddress: MAILBOX,
      now: '2026-09-10T17:00:00Z',
    });

    expect(result.ok).toBe(true);
    expect(aggregator.getContextForCustomer).toHaveBeenCalledTimes(1);
    expect(result.untrusted.emailThread.messages).toHaveLength(LIMITS.email);
    expect(result.untrusted.emailThread).toMatchObject({ omitted: 1, omittedIsLowerBound: true });
    expect(result.untrusted.sms.messages).toHaveLength(LIMITS.sms);
    expect(result.untrusted.callSummaries.items).toHaveLength(LIMITS.calls);
    expect(result.timeline.length).toBeLessThanOrEqual(LIMITS.timeline);
    expect(result.factsBlock.length).toBeLessThanOrEqual(LIMITS.totalPromptChars);
    expect(result.factsBlock).toContain('USER-CHANNEL DATA ONLY');
    expect(result.factsBlock).toContain('[redacted]');
    expect(result.factsBlock).not.toMatch(/4545|9876|2468|raw transcript leak|cross customer leak|linked customer leak|other thread leak|later leak|draft leak|processor_secret|monthlyTotal|cardOnFile/);
    expect(result.facts.find((item) => item.key === 'open_invoice')).toMatchObject({ status: 'present', value: { amountDue: 75 } });
    expect(result.facts.find((item) => item.key === 'payer_billed_invoice')).toMatchObject({ status: 'present', value: true });
    expect(result.facts.find((item) => item.key === 'billing_lane').value.monthlyDues.basis).toBe('credit_card_surcharge');
    expect(result.limits.truncated).toBe(true);
  });

  test('anchors database calendar dates at ET midnight and timelines only genuine event times', async () => {
    const receivedAt = '2026-01-21T04:30:00.000Z'; // Jan 20 at 11:30 PM ET.
    const email = { ...EMAIL, received_at: receivedAt };
    const context = aggregatorContext({
      billing: {
        unavailable: false, outstandingBalance: 75,
        openInvoice: { title: 'Quarterly service', status: 'sent', amountDue: 75, dueDate: new Date(2026, 0, 22) },
        payerBilledInvoice: false,
        recentPayments: [{ amount: 50, status: 'paid', payment_date: new Date(2026, 0, 20) }],
      },
      upcomingServices: [{ type: 'Pest control', date: new Date(2026, 0, 21), status: 'confirmed' }],
      lastService: { type: 'Pest control', date: new Date(2026, 0, 19), notes: null },
      pendingEstimate: { status: 'draft', tier: 'Silver', sentAt: null },
    });
    const result = await assembleEmailReplyContext(email, {
      database: fakeDatabase({ emails: [email] }),
      aggregator: { getContextForCustomer: jest.fn(async () => context) },
      mailboxAddress: MAILBOX,
      now: '2026-01-21T12:00:00.000Z',
    });

    const factByKey = (key) => result.facts.find((item) => item.key === key);
    expect(factByKey('recent_payment')).toMatchObject({
      value: { paymentDate: '2026-01-20' },
      source: { observedAt: '2026-01-21T12:00:00.000Z', eventAt: '2026-01-20T05:00:00.000Z' },
    });
    expect(factByKey('upcoming_visit')).toMatchObject({
      value: { date: '2026-01-21' }, source: { eventAt: '2026-01-21T05:00:00.000Z' },
    });
    expect(factByKey('open_invoice')).toMatchObject({ value: { dueDate: '2026-01-22' } });
    expect(factByKey('open_invoice').source).not.toHaveProperty('eventAt');
    expect(factByKey('pending_estimate').source).not.toHaveProperty('eventAt');
    expect(result.timeline.map((item) => item.type)).not.toEqual(expect.arrayContaining(['open_invoice', 'pending_estimate']));
    expect(result.timeline.findIndex((item) => item.type === 'email'))
      .toBeLessThan(result.timeline.findIndex((item) => item.type === 'upcoming_visit'));
  });

  test('distinguishes unavailable lookups from absent facts and retains current inbound on thread failure', async () => {
    const aggregator = { getContextForCustomer: jest.fn(async () => aggregatorContext({
      billing: undefined, upcomingServices: [], lastService: null, pendingEstimate: null,
      sourceHealth: {}, recentCalls: [],
    })) };
    const result = await assembleEmailReplyContext(EMAIL, {
      database: fakeDatabase({ failEmails: true }), aggregator, mailboxAddress: MAILBOX,
    });
    expect(result.untrusted.emailThread).toMatchObject({ status: 'unavailable', messages: [{ currentInbound: true }] });
    expect(result.untrusted.callSummaries.status).toBe('unavailable');
    expect(result.facts.find((item) => item.key === 'billing').status).toBe('unavailable');
    expect(result.facts.find((item) => item.key === 'upcoming_visits').status).toBe('absent');
    expect(result.facts.find((item) => item.key === 'last_completed_visit').status).toBe('absent');
    expect(result.facts.find((item) => item.key === 'pending_estimate').status).toBe('absent');
    expect(result.factsBlock).toContain('Can you confirm my visit?');
  });

  test('bounds the rendered block while preserving the complete triggering question', async () => {
    const currentQuestion = `${'x'.repeat(2390)} question?`;
    const current = { ...EMAIL, body_text: currentQuestion };
    const emails = [current, ...Array.from({ length: 7 }, (_, index) => ({
      ...EMAIL, id: `past-${index}`, body_text: `past-${index} ${'e'.repeat(900)}`,
      received_at: `2026-09-0${index + 1}T16:00:00Z`,
    }))];
    const context = aggregatorContext({
      smsHistory: Array.from({ length: 10 }, (_, index) => ({ direction: 'inbound', body: `sms-${index} ${'s'.repeat(500)}`, date: `2026-08-${index + 10}T12:00:00Z` })),
      recentCalls: Array.from({ length: 3 }, (_, index) => ({ direction: 'inbound', summary: `call-${index} ${'c'.repeat(500)}`, date: `2026-07-${index + 10}T12:00:00Z` })),
    });
    const result = await assembleEmailReplyContext(current, {
      database: fakeDatabase({ emails }), aggregator: { getContextForCustomer: jest.fn(async () => context) }, mailboxAddress: MAILBOX,
    });
    expect(result.factsBlock.length).toBeLessThanOrEqual(LIMITS.totalPromptChars);
    expect(result.untrusted.emailThread.messages.find((item) => item.currentInbound).text).toBe(currentQuestion);
    expect(result.limits).toMatchObject({ truncated: true });
    expect(result.limits.omitted).toBeGreaterThan(0);
  });

  test('uses arrivalStartForService shared arrival window for combined-booking upcoming visits', async () => {
    const visit = {
      type: 'Lawn fertilization',
      date: '2026-09-15',
      window: '10:00 AM–12:00 PM',
      status: 'confirmed',
      tech: 'Technician',
    };
    Object.defineProperty(visit, 'scheduledServiceId', { value: 'svc-combined-2', enumerable: false });
    const baseDb = fakeDatabase();
    const database = jest.fn((table) => {
      if (table === 'scheduled_services') {
        const q = {
          whereIn: () => q,
          select: async () => [{
            id: 'svc-combined-2',
            window_start: '10:00:00',
            reservation_service_mix: { allocatedServiceIds: ['svc-combined-1', 'svc-combined-2'] },
          }],
        };
        return q;
      }
      return baseDb(table);
    });
    database.raw = jest.fn(async (sql, bindings) => {
      expect(sql).toContain('reservation_arrival_start');
      expect(bindings).toEqual(['svc-combined-2']);
      return { rows: [{ window_start: '09:00:00' }] };
    });

    const result = await assembleEmailReplyContext(EMAIL, {
      database,
      aggregator: { getContextForCustomer: jest.fn(async () => aggregatorContext({ upcomingServices: [visit] })) },
      mailboxAddress: MAILBOX,
    });
    expect(result.ok).toBe(true);
    const visitFact = result.facts.find((f) => f.key === 'upcoming_visit');
    expect(visitFact.value.window).toBe('between 9:00 AM and 11:00 AM');
  });

  test('withholds arrival window when combined-booking shared lookup fails and preserves billing uncertainty on $0 balance', async () => {
    const visit = {
      type: 'Lawn fertilization',
      date: '2026-09-15',
      window: '10:00 AM–12:00 PM',
      status: 'confirmed',
      tech: 'Technician',
    };
    Object.defineProperty(visit, 'scheduledServiceId', { value: 'svc-combined-2', enumerable: false });
    const baseDb = fakeDatabase();
    const database = jest.fn((table) => {
      if (table === 'scheduled_services') {
        const q = {
          whereIn: () => q,
          select: async () => [{
            id: 'svc-combined-2',
            window_start: '10:00:00',
            reservation_service_mix: { allocatedServiceIds: ['svc-combined-1', 'svc-combined-2'] },
          }],
        };
        return q;
      }
      return baseDb(table);
    });
    database.raw = jest.fn(async () => { throw new Error('function unavailable'); });

    const result = await assembleEmailReplyContext(EMAIL, {
      database,
      aggregator: {
        getContextForCustomer: jest.fn(async () => aggregatorContext({
          upcomingServices: [visit],
          billing: {
            unavailable: false,
            outstandingBalance: 0,
            hasProcessingPayment: true,
            hasUncountedPartialDue: true,
            openInvoice: null,
            payerBilledInvoice: false,
            recentPayments: [],
          },
        })),
      },
      mailboxAddress: MAILBOX,
    });
    expect(result.ok).toBe(true);
    const visitFact = result.facts.find((f) => f.key === 'upcoming_visit');
    expect(visitFact.value.window).toBeNull();
    const balanceFact = result.facts.find((f) => f.key === 'outstanding_balance');
    expect(balanceFact.status).toBe('unavailable');
    expect(balanceFact.value).toBeNull();
    const uncertaintyFact = result.facts.find((f) => f.key === 'billing_uncertainty');
    expect(uncertaintyFact.value).toMatchObject({ hasProcessingPayment: true, hasUncountedPartialDue: true });
  });

  test('excludes multi-recipient/unauthenticated thread emails and strips tokenized SMS URLs before model dispatch', async () => {
    const groupEmail = {
      ...EMAIL,
      id: 'email-group-old',
      cc_address: 'thirdparty@other.example',
      body_text: 'Private group-thread note should never leak',
      received_at: '2026-09-09T12:00:00Z',
    };
    const unauthedEmail = {
      ...EMAIL,
      id: 'email-unauthed-old',
      authentication_results: 'mx.google.com; dkim=fail header.d=example.test',
      body_text: 'Spoofed prior inbound should never enter thread',
      received_at: '2026-09-08T12:00:00Z',
    };
    const uncapturedRecipientsEmail = {
      ...EMAIL,
      id: 'email-uncaptured-old',
      cc_address: null,
      bcc_address: null,
      body_text: 'Legacy uncaptured-cc message should never leak',
      received_at: '2026-09-07T12:00:00Z',
    };
    const result = await assembleEmailReplyContext(EMAIL, {
      database: fakeDatabase({ emails: [EMAIL, groupEmail, unauthedEmail, uncapturedRecipientsEmail] }),
      aggregator: {
        getContextForCustomer: jest.fn(async () => aggregatorContext({
          smsHistory: [{
            direction: 'outbound',
            body: 'Manage your visit at https://wavespestcontrol.com/reschedule/secret-bearer-token-999 or wavespestcontrol.com/r/bare-secret-token-777 anytime.',
            date: '2026-09-09T15:00:00Z',
          }],
        })),
      },
      mailboxAddress: MAILBOX,
    });
    expect(result.ok).toBe(true);
    expect(result.factsBlock).not.toContain('Private group-thread note');
    expect(result.factsBlock).not.toContain('Spoofed prior inbound');
    expect(result.factsBlock).not.toContain('Legacy uncaptured-cc message');
    expect(result.factsBlock).not.toContain('secret-bearer-token-999');
    expect(result.factsBlock).not.toContain('bare-secret-token-777');
    expect(result.factsBlock).toContain('(link omitted)');

    const uncapturedTrigger = await assembleEmailReplyContext({ ...EMAIL, cc_address: null }, {
      database: fakeDatabase({ emails: [EMAIL] }),
      aggregator: { getContextForCustomer: jest.fn() },
      mailboxAddress: MAILBOX,
    });
    expect(uncapturedTrigger).toMatchObject({ ok: false, reason: 'recipients_unverified' });
  });

  test('rejects differing, multi-address, or unparseable Reply-To and forged non-Google auth headers before reading customer data', async () => {
    const savedStrict = process.env.GATE_EMAIL_AUTH_STRICT;
    delete process.env.GATE_EMAIL_AUTH_STRICT;
    try {
      for (const badReplyTo of [
        'attacker@evil.test',
        '"support"@example.test',
        `${CUSTOMER.email}, attacker@evil.test`,
        `é${CUSTOMER.email}`,
        'not-a-valid-address',
      ]) {
        const db = fakeDatabase();
        const agg = { getContextForCustomer: jest.fn() };
        const res = await assembleEmailReplyContext({ ...EMAIL, reply_to: badReplyTo }, {
          database: db,
          aggregator: agg,
          mailboxAddress: MAILBOX,
        });
        expect(res).toMatchObject({ ok: false, reason: 'reply_to_mismatch' });
        expect(db).not.toHaveBeenCalled();
        expect(agg.getContextForCustomer).not.toHaveBeenCalled();
      }

      const forgedAuth = 'attacker.example; spf=pass smtp.mailfrom=customer@example.test; dkim=pass header.d=example.test';
      const dbAuth = fakeDatabase();
      const aggAuth = { getContextForCustomer: jest.fn() };
      const resAuth = await assembleEmailReplyContext({ ...EMAIL, authentication_results: forgedAuth }, {
        database: dbAuth,
        aggregator: aggAuth,
        mailboxAddress: MAILBOX,
      });
      expect(resAuth).toMatchObject({ ok: false, reason: 'sender_auth_unverified' });
      expect(dbAuth).not.toHaveBeenCalled();
      expect(aggAuth.getContextForCustomer).not.toHaveBeenCalled();

      const matchingReplyTo = await assembleEmailReplyContext(
        { ...EMAIL, reply_to: `Casey Example <${CUSTOMER.email}>` },
        {
          database: fakeDatabase(),
          aggregator: { getContextForCustomer: jest.fn(async () => aggregatorContext()) },
          mailboxAddress: MAILBOX,
        },
      );
      expect(matchingReplyTo.ok).toBe(true);

      // End-to-end with Gmail parser output: multi-address, malformed, and duplicate Reply-To
      // headers collapse reply_to to null, so reply_to_invalid must still fail closed.
      const { parseMessage } = require('../services/email/gmail-client');
      const gmailRaw = (replyToHeaders) => ({
        id: 'g-bad-rt',
        threadId: EMAIL.gmail_thread_id,
        internalDate: String(new Date(EMAIL.received_at).getTime()),
        labelIds: ['INBOX'],
        payload: {
          headers: [
            { name: 'From', value: CUSTOMER.email },
            { name: 'To', value: MAILBOX },
            { name: 'Subject', value: EMAIL.subject },
            { name: 'Authentication-Results', value: EMAIL.authentication_results },
            ...replyToHeaders.map((value) => ({ name: 'Reply-To', value })),
          ],
          mimeType: 'text/plain',
          body: { data: Buffer.from(EMAIL.body_text).toString('base64url') },
        },
      });
      for (const replyHeaders of [
        [`${CUSTOMER.email}, attacker@evil.test`],
        ['not-a-valid-address'],
        [CUSTOMER.email, 'attacker@evil.test'],
      ]) {
        const parsed = parseMessage(gmailRaw(replyHeaders));
        expect(parsed.reply_to).toBeNull();
        expect(parsed.reply_to_invalid).toBe(true);
        const dbParsed = fakeDatabase();
        const aggParsed = { getContextForCustomer: jest.fn() };
        const resParsed = await assembleEmailReplyContext(
          { ...EMAIL, reply_to: parsed.reply_to, reply_to_invalid: parsed.reply_to_invalid },
          { database: dbParsed, aggregator: aggParsed, mailboxAddress: MAILBOX },
        );
        expect(resParsed).toMatchObject({ ok: false, reason: 'reply_to_mismatch' });
        expect(dbParsed).not.toHaveBeenCalled();
        expect(aggParsed.getContextForCustomer).not.toHaveBeenCalled();
      }

      // Legacy pre-migration row (reply_to_invalid: null) must also fail closed until resync verifies Reply-To.
      const dbLegacy = fakeDatabase();
      const aggLegacy = { getContextForCustomer: jest.fn() };
      const resLegacy = await assembleEmailReplyContext(
        { ...EMAIL, reply_to: null, reply_to_invalid: null },
        { database: dbLegacy, aggregator: aggLegacy, mailboxAddress: MAILBOX },
      );
      expect(resLegacy).toMatchObject({ ok: false, reason: 'reply_to_mismatch' });
      expect(dbLegacy).not.toHaveBeenCalled();
      expect(aggLegacy.getContextForCustomer).not.toHaveBeenCalled();

      // Thread history also uses whole-mailbox comparison: distinct Unicode local part is excluded.
      const unicodeThreadRow = {
        ...EMAIL,
        id: 'email-unicode-reply-to',
        received_at: '2026-09-09T12:00:00Z',
        reply_to: `é${CUSTOMER.email}`,
        body_text: 'UNICODE REPLY-TO SECRET',
      };
      const withUnicodeThread = await assembleEmailReplyContext(EMAIL, {
        database: fakeDatabase({ emails: [EMAIL, unicodeThreadRow] }),
        aggregator: { getContextForCustomer: jest.fn(async () => aggregatorContext()) },
        mailboxAddress: MAILBOX,
      });
      expect(withUnicodeThread.ok).toBe(true);
      expect(withUnicodeThread.factsBlock).not.toContain('UNICODE REPLY-TO SECRET');
    } finally {
      if (savedStrict !== undefined) process.env.GATE_EMAIL_AUTH_STRICT = savedStrict;
    }
  });
});
