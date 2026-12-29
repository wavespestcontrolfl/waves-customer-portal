/**
 * Email→lead ingestion guards (handleLeadInquiry). Regression for the prod
 * incidents where a lead was auto-created from a reply to Waves' own
 * auto-acknowledgment ("Re: Thanks for reaching out to Waves, Santos") and
 * junk leads were minted with automated SENDER addresses stored as the
 * lead's contact email (voicemail@twimlets.com, do-not-reply@thumbtack.com,
 * a retired payment processor's messenger bot).
 *
 * Guards under test: existing-customer skip (silent), confidence floor
 * (needs-review), hard-skip sender list (silent), automated-sender contact
 * rules, vendor skip (needs-review), Waves auto-ack / reply-thread skip
 * (needs-review).
 */

jest.mock('googleapis', () => ({ google: {} }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/email/gmail-client', () => ({
  trashMessage: jest.fn(),
  archiveMessage: jest.fn(),
  modifyLabels: jest.fn(),
  getThread: jest.fn(async () => ({ messages: [{ labelIds: ['INBOX'] }] })),
  createDraft: jest.fn(async () => ({ id: 'draft-1' })),
  getSendAsSignature: jest.fn(async () => '<b>Waves Pest Control</b>'),
}));
jest.mock('../services/llm/call', () => ({
  dispatchWithFallback: jest.fn(async () => ({ ok: true, text: 'Hi there,\n\nThanks for reaching out. What is the service address?' })),
}));

const db = require('../models/db');
const {
  executeAutoAction,
  handleLeadInquiry,
  isHardSkippedLeadSender,
  isAutomatedSender,
  isWavesAutoAckReply,
  ringNewLeadEmailOpts,
} = require('../services/email/email-actions');

const CHAIN_METHODS = [
  'where', 'orWhere', 'whereRaw', 'orWhereRaw', 'whereNot', 'whereNotIn',
  'whereIn', 'whereNull', 'whereNotNull', 'whereILike', 'andWhereILike', 'orderBy',
  'forUpdate', 'whereNotExists',
];

/**
 * Chainable knex mock. `.first()` resolves per-table FIFO queues
 * (missing/exhausted queues resolve null); inserts and updates are recorded
 * for assertions.
 */
function setupDb(firstResults = {}, updateResults = {}) {
  const state = { inserts: [], updates: [], firstTables: [], raws: [] };
  const queues = Object.fromEntries(
    Object.entries(firstResults).map(([table, rows]) => [table, [...rows]])
  );
  const updateQueues = Object.fromEntries(
    Object.entries(updateResults).map(([table, rows]) => [table, [...rows]])
  );

  db.mockImplementation((table) => {
    const builder = {};
    for (const method of CHAIN_METHODS) {
      builder[method] = jest.fn((...args) => {
        if (typeof args[0] === 'function') args[0].call(builder, builder);
        if (method.toLowerCase().includes('raw')) {
          state.raws.push({ table, sql: args[0], bindings: args[1] });
        }
        return builder;
      });
    }
    // The draft claim's subquery chains after select(); nothing in these tests awaits a select.
    builder.select = jest.fn(() => builder);
    builder.limit = jest.fn(async () => []);
    builder.first = jest.fn(async () => {
      state.firstTables.push(table);
      const queue = queues[table];
      return queue && queue.length ? queue.shift() : null;
    });
    builder.update = jest.fn(async (patch) => {
      state.updates.push({ table, patch });
      const queue = updateQueues[table];
      return queue && queue.length ? queue.shift() : 1;
    });
    builder.insert = jest.fn((row) => {
      state.inserts.push({ table, row });
      const rows = (Array.isArray(row) ? row : [row])
        .map((r, idx) => ({ id: `${table}-${state.inserts.length}-${idx}`, ...r }));
      const promise = Promise.resolve(rows);
      return {
        returning: jest.fn(async () => rows),
        then: promise.then.bind(promise),
        catch: promise.catch.bind(promise),
      };
    });
    return builder;
  });
  db.transaction = jest.fn(async (callback) => callback(db));
  // notifyAdmin's dedupe transaction takes an advisory lock with trx.raw (always on since the ring-new gate went).
  db.raw = jest.fn(async (sql, bindings) => {
    state.raws.push({ table: null, sql, bindings });
    return { rows: [] };
  });

  return state;
}

function makeEmail(overrides = {}) {
  return {
    id: 'email-1',
    gmail_id: 'g-1',
    gmail_thread_id: 'thread-1',
    from_address: 'jane.prospect@example.com',
    from_name: 'Jane Prospect',
    subject: 'Need a pest control quote',
    received_at: new Date('2026-07-01T12:00:00Z'),
    classification: null,
    extracted_data: null,
    ...overrides,
  };
}

function makeClassification(overrides = {}) {
  return {
    category: 'lead_inquiry',
    confidence: 0.95,
    summary: 'Prospect wants a pest control quote',
    extracted: {
      person_name: 'Jane Prospect',
      email: 'jane.prospect@example.com',
      phone: '(941) 555-1234',
      service_interest: 'pest control',
      ...(overrides.extracted || {}),
    },
    ...Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== 'extracted')),
  };
}

function insertsFor(state, table) {
  return state.inserts.filter((i) => i.table === table);
}

function emailUpdates(state) {
  return state.updates.filter((u) => u.table === 'emails').map((u) => u.patch);
}

describe('handleLeadInquiry — lead-creation guards', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.mockReset();
  });

  afterEach(() => {
    delete process.env.EMAIL_LEAD_MIN_CONFIDENCE;
    delete process.env.GATE_EMAIL_AUTO_DRAFTS;
  });

  // Owner 2026-11-25 (*drafts*): a new lead's email gets a Gmail draft reply for the office to review and send.
  test('a new lead from a real sender gets a draft reply in its thread (lead rules, no customer facts); never sent', async () => {
    process.env.GATE_EMAIL_AUTO_DRAFTS = 'true';
    const gmailClient = require('../services/email/gmail-client');
    const { dispatchWithFallback } = require('../services/llm/call');
    setupDb();

    const result = await handleLeadInquiry(makeEmail(), makeClassification());

    expect(result.action).toBe('lead_created');
    expect(gmailClient.createDraft).toHaveBeenCalledTimes(1);
    expect(gmailClient.createDraft.mock.calls[0][0]).toBe('jane.prospect@example.com');
    expect(gmailClient.createDraft.mock.calls[0][3]).toBe('thread-1');
    const { system } = dispatchWithFallback.mock.calls[0][1];
    expect(system).toContain('NEW CUSTOMER INQUIRY');
    expect(system).toContain('Never quote a price, a visit date or a time.');
    expect(system).toContain('Greeting name: there.');
    expect(system).not.toContain('FACTS FROM WAVES RECORDS');
    expect(gmailClient.createDraft.mock.calls[0][2].split('class="gmail_signature"')).toHaveLength(2);
  });

  test('a relay sender (lead from a no-reply form) gets no draft: the reply would go to the relay', async () => {
    process.env.GATE_EMAIL_AUTO_DRAFTS = 'true';
    const gmailClient = require('../services/email/gmail-client');
    setupDb();

    const result = await handleLeadInquiry(
      makeEmail({ from_address: 'notifications@leadrelay.example.com', from_name: 'Lead Relay' }),
      makeClassification({ extracted: { person_name: 'Sam Homeowner', email: 'sam.homeowner@gmail.com', phone: '941-555-9876' } }),
    );

    expect(result.action).toBe('lead_created');
    expect(gmailClient.createDraft).not.toHaveBeenCalled();
  });

  test('a failed draft never undoes the lead', async () => {
    process.env.GATE_EMAIL_AUTO_DRAFTS = 'true';
    const gmailClient = require('../services/email/gmail-client');
    gmailClient.getThread.mockRejectedValueOnce(new Error('gmail down'));
    const state = setupDb();

    const result = await handleLeadInquiry(makeEmail(), makeClassification());

    expect(result.action).toBe('lead_created');
    expect(insertsFor(state, 'leads')).toHaveLength(1);
    expect(gmailClient.createDraft).not.toHaveBeenCalled();
  });

  test('gate off: a new lead gets no draft and no AI call', async () => {
    const gmailClient = require('../services/email/gmail-client');
    const { dispatchWithFallback } = require('../services/llm/call');
    setupDb();

    await handleLeadInquiry(makeEmail(), makeClassification());

    expect(dispatchWithFallback).not.toHaveBeenCalled();
    expect(gmailClient.createDraft).not.toHaveBeenCalled();
  });

  test('happy path: new prospect still creates a lead + new_lead notification', async () => {
    const state = setupDb();

    const result = await handleLeadInquiry(makeEmail(), makeClassification());

    expect(result).toEqual({ action: 'lead_created', leadId: expect.any(String) });
    const [leadInsert] = insertsFor(state, 'leads');
    expect(leadInsert.row).toMatchObject({
      first_name: 'Jane',
      last_name: 'Prospect',
      email: 'jane.prospect@example.com',
      phone: '+19415551234',
      lead_type: 'email_inquiry',
      status: 'new',
    });
    expect(insertsFor(state, 'lead_activities')).toHaveLength(1);
    const [notification] = insertsFor(state, 'notifications');
    expect(notification.row.category).toBe('new_lead');
    expect(emailUpdates(state)).toContainEqual(
      expect.objectContaining({ auto_action: 'lead_created' })
    );
  });

  test('existing live customer by email skips lead creation silently', async () => {
    const state = setupDb({ customers: [{ id: 'cust-1' }] });

    const result = await handleLeadInquiry(makeEmail(), makeClassification());

    expect(result).toEqual({ action: 'skipped_existing_customer', customerId: 'cust-1' });
    expect(insertsFor(state, 'leads')).toHaveLength(0);
    expect(insertsFor(state, 'notifications')).toHaveLength(0);
    expect(emailUpdates(state)).toContainEqual(
      expect.objectContaining({
        customer_id: 'cust-1',
        auto_action: 'lead_skipped_existing_customer',
      })
    );
  });

  test('existing live customer by phone (last-10 digits) also skips', async () => {
    // Email lookup misses, phone lookup hits.
    const state = setupDb({ customers: [null, { id: 'cust-2' }] });

    const result = await handleLeadInquiry(
      makeEmail(),
      makeClassification({ extracted: { phone: '+1 (941) 555-1234' } })
    );

    expect(result).toEqual({ action: 'skipped_existing_customer', customerId: 'cust-2' });
    expect(insertsFor(state, 'leads')).toHaveLength(0);
    const phoneRaw = state.raws.find((r) => r.table === 'customers' && String(r.sql).includes('RIGHT('));
    expect(phoneRaw).toBeDefined();
    expect(phoneRaw.bindings).toEqual(['9415551234']);
  });

  test('non-live customer match (churned/lost CRM row) goes to review, not silent skip', async () => {
    // Both live-tier lookups (email, phone) miss; the inactive-tier
    // (deleted_at IS NULL only) lookup hits a churned row — a re-engagement inquiry a human
    // must see, never a silent skip and never a duplicate junk lead.
    const state = setupDb({ customers: [null, null, { id: 'cust-9', pipeline_stage: 'churned' }] });

    const result = await handleLeadInquiry(makeEmail(), makeClassification());

    expect(result).toEqual({ action: 'lead_needs_review', reason: 'inactive_customer_match' });
    expect(insertsFor(state, 'leads')).toHaveLength(0);
    expect(emailUpdates(state)).toContainEqual(
      expect.objectContaining({ customer_id: 'cust-9' })
    );
    expect(emailUpdates(state)).toContainEqual(
      expect.objectContaining({ auto_action: 'lead_needs_review:inactive_customer_match' })
    );
    const [notification] = insertsFor(state, 'notifications');
    expect(notification.row.category).toBe('email_alert');
  });

  test('soft-delete filter is applied to the customer lookup', async () => {
    setupDb();
    const email = makeEmail();
    await handleLeadInquiry(email, makeClassification());

    // Every customers query in the guard must exclude soft-deleted rows.
    const customerBuilders = db.mock.calls
      .map((call, idx) => ({ table: call[0], result: db.mock.results[idx].value }))
      .filter((b) => b.table === 'customers');
    expect(customerBuilders.length).toBeGreaterThan(0);
    for (const { result } of customerBuilders) {
      expect(result.whereNull).toHaveBeenCalledWith('deleted_at');
    }
  });

  test('confidence below the floor blocks creation and raises a needs-review notification', async () => {
    const state = setupDb();

    const result = await handleLeadInquiry(makeEmail(), makeClassification({ confidence: 0.4 }));

    expect(result).toEqual({ action: 'lead_needs_review', reason: 'low_confidence' });
    expect(insertsFor(state, 'leads')).toHaveLength(0);
    const [notification] = insertsFor(state, 'notifications');
    expect(notification.row.category).toBe('email_alert');
    expect(notification.row.title).toContain('needs review');
    expect(JSON.parse(notification.row.metadata)).toMatchObject({
      emailId: 'email-1',
      reason: 'low_confidence',
    });
    expect(emailUpdates(state)).toContainEqual(
      expect.objectContaining({ auto_action: 'lead_needs_review:low_confidence' })
    );
  });

  test('missing confidence counts as below the floor', async () => {
    const state = setupDb();

    const result = await handleLeadInquiry(makeEmail(), makeClassification({ confidence: undefined }));

    expect(result).toEqual({ action: 'lead_needs_review', reason: 'low_confidence' });
    expect(insertsFor(state, 'leads')).toHaveLength(0);
  });

  test('EMAIL_LEAD_MIN_CONFIDENCE env var overrides the default floor', async () => {
    process.env.EMAIL_LEAD_MIN_CONFIDENCE = '0.3';
    const state = setupDb();

    const result = await handleLeadInquiry(makeEmail(), makeClassification({ confidence: 0.4 }));

    expect(result.action).toBe('lead_created');
    expect(insertsFor(state, 'leads')).toHaveLength(1);
  });

  test('hard-skip senders never create a lead and skip silently (no notification)', async () => {
    const state = setupDb();

    const result = await handleLeadInquiry(
      makeEmail({ from_address: 'voicemail@twimlets.com', from_name: null }),
      makeClassification({ extracted: { email: 'voicemail@twimlets.com', phone: null } })
    );

    expect(result).toEqual({ action: 'skipped_automated_sender' });
    expect(insertsFor(state, 'leads')).toHaveLength(0);
    expect(insertsFor(state, 'notifications')).toHaveLength(0);
    expect(emailUpdates(state)).toContainEqual(
      expect.objectContaining({ auto_action: 'lead_skipped_automated_sender' })
    );
    // Nothing else was queried — machine noise short-circuits before dedup.
    expect(state.firstTables).toHaveLength(0);
  });

  test('marketplace solicitor (Bark) never creates a lead even when its own contact details were extracted', async () => {
    const state = setupDb();

    // Real incident 2026-07-20: Bark's mail embeds Bark's OWN phone and a
    // second bark.com address, so the extraction looks like a "real contact"
    // (email differs from from_address, phone present) and the
    // automated-sender heuristic alone would mint the lead.
    const result = await handleLeadInquiry(
      makeEmail({ from_address: 'lucy.thompson@bark.com', from_name: 'Bark' }),
      makeClassification({
        extracted: {
          person_name: 'Boris',
          email: 'team@bark.com',
          phone: '(424) 227-5323',
          service_interest: 'Pest control for bugs or insects',
        },
      })
    );

    expect(result).toEqual({ action: 'skipped_automated_sender' });
    expect(insertsFor(state, 'leads')).toHaveLength(0);
    expect(insertsFor(state, 'notifications')).toHaveLength(0);
    expect(emailUpdates(state)).toContainEqual(
      expect.objectContaining({ auto_action: 'lead_skipped_automated_sender' })
    );
    expect(state.firstTables).toHaveLength(0);
  });

  test('thumbtack mail is hard-skipped even with an extracted contact (owner ruling 2026-07-30)', async () => {
    const state = setupDb();

    const result = await handleLeadInquiry(
      makeEmail({ from_address: 'do-not-reply@pro.thumbtack.com', from_name: 'Thumbtack' }),
      makeClassification({
        extracted: {
          person_name: 'Sam Homeowner',
          email: 'sam.homeowner@gmail.com',
          phone: '941-555-9876',
          service_interest: 'termite',
        },
      })
    );

    expect(result).toEqual({ action: 'skipped_automated_sender' });
    expect(insertsFor(state, 'leads')).toHaveLength(0);
    expect(insertsFor(state, 'notifications')).toHaveLength(0);
  });

  test('automated sender with a real extracted contact creates the lead WITHOUT storing the automated address', async () => {
    const state = setupDb();

    const result = await handleLeadInquiry(
      makeEmail({ from_address: 'notifications@leadrelay.example.com', from_name: 'Lead Relay' }),
      makeClassification({
        extracted: {
          person_name: 'Sam Homeowner',
          email: 'sam.homeowner@gmail.com',
          phone: '941-555-9876',
          service_interest: 'termite',
        },
      })
    );

    expect(result.action).toBe('lead_created');
    const [leadInsert] = insertsFor(state, 'leads');
    expect(leadInsert.row.email).toBe('sam.homeowner@gmail.com');
    expect(leadInsert.row.phone).toBe('+19415559876');
    // The from_address dedup fallback must be skipped for automated senders
    // (one leads lookup for the extracted contact, not two).
    expect(state.firstTables.filter((t) => t === 'leads')).toHaveLength(1);
  });

  test('automated sender whose extraction only echoes the sender address gets a lead with NO email (phone present)', async () => {
    const state = setupDb();

    const result = await handleLeadInquiry(
      makeEmail({ from_address: 'notifications@leadrelay.example.com' }),
      makeClassification({
        extracted: { email: 'notifications@leadrelay.example.com', phone: '941-555-2222' },
      })
    );

    expect(result.action).toBe('lead_created');
    const [leadInsert] = insertsFor(state, 'leads');
    expect(leadInsert.row.email).toBeNull();
    expect(leadInsert.row.phone).toBe('+19415552222');
  });

  test('Google Local Services receipt emails (localservices-noreply@google.com) skip silently with no lead, bell, or draft (owner ruling 2026-11-27)', async () => {
    process.env.GATE_EMAIL_AUTO_DRAFTS = 'true';
    const gmailClient = require('../services/email/gmail-client');
    const state = setupDb();

    const result = await handleLeadInquiry(
      makeEmail({
        from_address: 'localservices-noreply@google.com',
        from_name: 'Local Services by Google',
        reply_to: 'localservices-noreply@google.com',
        subject: 'New call from a potential customer',
      }),
      makeClassification({
        extracted: {
          person_name: '',
          email: 'localservices-noreply@google.com',
          phone: '',
        },
      }),
    );

    expect(result).toEqual({ action: 'skipped_automated_sender' });
    expect(insertsFor(state, 'leads')).toHaveLength(0);
    expect(insertsFor(state, 'notifications')).toHaveLength(0);
    expect(gmailClient.createDraft).not.toHaveBeenCalled();
    expect(emailUpdates(state)).toContainEqual(
      expect.objectContaining({ auto_action: 'lead_skipped_automated_sender' }),
    );
    expect(state.firstTables).toHaveLength(0);
  });

  test('executeAutoAction skips Google LSA call receipts before category dispatch even when misclassified as complaint', async () => {
    process.env.GATE_EMAIL_AUTO_DRAFTS = 'true';
    const gmailClient = require('../services/email/gmail-client');
    const state = setupDb();

    const result = await executeAutoAction(
      makeEmail({
        from_address: 'localservices-noreply@google.com',
        from_name: 'Local Services by Google',
        reply_to: 'localservices-noreply@google.com',
        subject: 'New call from a potential customer',
        received_at: new Date(),
      }),
      makeClassification({ category: 'complaint' }),
    );

    expect(result).toEqual({ ok: true, skipped: true });
    expect(insertsFor(state, 'leads')).toHaveLength(0);
    expect(insertsFor(state, 'notifications')).toHaveLength(0);
    expect(gmailClient.createDraft).not.toHaveBeenCalled();
    expect(gmailClient.modifyLabels).not.toHaveBeenCalled();
    expect(emailUpdates(state)).toContainEqual(
      expect.objectContaining({ auto_action: 'lead_skipped_automated_sender' }),
    );
  });

  test('executeAutoAction does not exempt unauthenticated spam spoofing Google LSA call receipts from quarantine', async () => {
    const inboxHygiene = require('../services/email/inbox-hygiene');
    const quarantineSpy = jest.spyOn(inboxHygiene, 'quarantineMessage').mockResolvedValueOnce(undefined);
    const knownSpy = jest.spyOn(inboxHygiene, 'isKnownSender').mockResolvedValueOnce({ known: false });
    try {
      const state = setupDb();
      const result = await executeAutoAction(
        makeEmail({
          from_address: 'localservices-noreply@google.com',
          from_name: 'Local Services by Google',
          subject: 'New call from a potential customer',
          authentication_results: 'mx.google.com; spf=fail; dkim=fail; dmarc=fail',
          received_at: new Date(),
        }),
        makeClassification({ category: 'spam' }),
      );
      expect(result).toEqual({ ok: true });
      expect(quarantineSpy).toHaveBeenCalledTimes(1);
      expect(emailUpdates(state)).not.toContainEqual(
        expect.objectContaining({ auto_action: 'lead_skipped_automated_sender' }),
      );
    } finally {
      quarantineSpy.mockRestore();
      knownSpy.mockRestore();
    }
  });

  test('Google Local Services non-call inquiry from localservices-noreply@google.com still reaches contact/review checks (never stores automated sender or drafts reply)', async () => {
    process.env.GATE_EMAIL_AUTO_DRAFTS = 'true';
    const gmailClient = require('../services/email/gmail-client');
    const state = setupDb();

    const result = await handleLeadInquiry(
      makeEmail({
        from_address: 'localservices-noreply@google.com',
        from_name: 'Local Services by Google',
        reply_to: 'localservices-noreply@google.com',
        subject: 'New message from a potential customer',
      }),
      makeClassification({
        extracted: {
          person_name: '',
          email: 'localservices-noreply@google.com',
          phone: '',
        },
      }),
    );

    expect(result).toEqual({ action: 'lead_needs_review', reason: 'automated_sender_no_contact' });
    expect(insertsFor(state, 'leads')).toHaveLength(0);
    expect(gmailClient.createDraft).not.toHaveBeenCalled();
  });

  test('prefixed no-reply sender with no real extracted contact never mints a lead or Gmail draft', async () => {
    process.env.GATE_EMAIL_AUTO_DRAFTS = 'true';
    const gmailClient = require('../services/email/gmail-client');
    const state = setupDb();

    const result = await handleLeadInquiry(
      makeEmail({ from_address: 'forms-noreply@example.com', from_name: 'Form Relay' }),
      makeClassification({ extracted: { person_name: '', email: 'forms-noreply@example.com', phone: '' } }),
    );

    expect(result).toEqual({ action: 'lead_needs_review', reason: 'automated_sender_no_contact' });
    expect(insertsFor(state, 'leads')).toHaveLength(0);
    expect(gmailClient.createDraft).not.toHaveBeenCalled();
  });

  test('automated sender with no real extracted contact routes to needs-review', async () => {
    const state = setupDb();

    const result = await handleLeadInquiry(
      makeEmail({ from_address: 'noreply@somelistings.example.com' }),
      makeClassification({
        extracted: { email: 'noreply@somelistings.example.com', phone: null },
      })
    );

    expect(result).toEqual({ action: 'lead_needs_review', reason: 'automated_sender_no_contact' });
    expect(insertsFor(state, 'leads')).toHaveLength(0);
    const [notification] = insertsFor(state, 'notifications');
    expect(notification.row.category).toBe('email_alert');
  });

  test('vendor-tagged at sync time (classification=vendor) never becomes a lead', async () => {
    const state = setupDb();

    const result = await handleLeadInquiry(
      makeEmail({ classification: 'vendor' }),
      makeClassification()
    );

    expect(result).toEqual({ action: 'lead_needs_review', reason: 'vendor_sender' });
    expect(insertsFor(state, 'leads')).toHaveLength(0);
    expect(insertsFor(state, 'notifications')).toHaveLength(1);
    expect(emailUpdates(state)).toContainEqual(
      expect.objectContaining({ auto_action: 'lead_needs_review:vendor_sender' })
    );
  });

  test('a live vendor_email_domains match also blocks lead creation', async () => {
    const state = setupDb({
      vendor_email_domains: [{ domain: 'supplierco.example.com', vendor_name: 'SupplierCo' }],
    });

    const result = await handleLeadInquiry(
      makeEmail({ from_address: 'rep@supplierco.example.com' }),
      makeClassification({ extracted: { email: 'rep@supplierco.example.com' } })
    );

    expect(result).toEqual({ action: 'lead_needs_review', reason: 'vendor_sender' });
    expect(insertsFor(state, 'leads')).toHaveLength(0);
  });

  test('reply to the Waves auto-acknowledgment routes to needs-review (Santos incident)', async () => {
    const state = setupDb();

    const result = await handleLeadInquiry(
      makeEmail({ subject: 'Re: Thanks for reaching out to Waves, Santos' }),
      makeClassification({ extracted: { person_name: 'Santos Lopez' } })
    );

    expect(result).toEqual({ action: 'lead_needs_review', reason: 'waves_auto_ack_reply' });
    expect(insertsFor(state, 'leads')).toHaveLength(0);
    expect(insertsFor(state, 'notifications')).toHaveLength(1);
  });

  test('reply on a thread already processed WITHOUT a lead routes to needs-review', async () => {
    const state = setupDb({
      emails: [
        { id: 'email-0', classification: 'other', lead_id: null }, // prior processed
        null, // no prior email in the thread carries a lead
      ],
    });

    const result = await handleLeadInquiry(
      makeEmail({ subject: 'Re: hello again' }),
      makeClassification()
    );

    expect(result).toEqual({ action: 'lead_needs_review', reason: 'reply_thread_no_prior_lead' });
    expect(insertsFor(state, 'leads')).toHaveLength(0);
    expect(insertsFor(state, 'notifications')).toHaveLength(1);
  });

  test('reply on a thread whose earlier message DID produce a lead falls through to normal handling', async () => {
    const state = setupDb({
      emails: [
        { id: 'email-0', classification: 'lead_inquiry', lead_id: 'lead-9' },
        { id: 'email-0', classification: 'lead_inquiry', lead_id: 'lead-9' },
      ],
    });

    const result = await handleLeadInquiry(
      makeEmail({ subject: 'Re: Need a pest control quote' }),
      makeClassification()
    );

    expect(result.action).toBe('lead_created');
  });

  test('an email that joins an existing lead writes no source evidence to it', async () => {
    const state = setupDb({ leads: [{ id: 'lead-77' }, { id: 'lead-77' }] });

    const result = await handleLeadInquiry(
      makeEmail({ to_address: 'contact+gads_home@wavespestcontrol.com' }),
      makeClassification()
    );

    expect(result.action).toBe('linked_to_existing_lead');
    expect(insertsFor(state, 'leads')).toHaveLength(0);
    expect(state.updates.filter((u) => u.table === 'leads')).toEqual([]);
  });

  test('how the sender found us is saved from their own email, never from a relay alert or a forwarder', async () => {
    const classification = () => makeClassification({
      extracted: { person_name: 'Sam Homeowner', email: 'sam.homeowner@gmail.com', phone: '941-555-9876', referral_source: 'Nextdoor' },
    });
    let state = setupDb();
    await handleLeadInquiry(makeEmail({ from_address: 'sam.homeowner@gmail.com' }), classification());
    expect(insertsFor(state, 'leads')[0].row.heard_about).toBe('nextdoor');
    for (const from_address of ['notifications@leadrelay.example.com', 'pat.forwarder@gmail.com', 'hello@nextdoor.com']) {
      state = setupDb();
      const { extracted } = classification();
      if (from_address.endsWith('nextdoor.com')) extracted.email = null;
      await handleLeadInquiry(makeEmail({ from_address }), makeClassification({ extracted }));
      expect(insertsFor(state, 'leads')[0].row.heard_about).toBeNull();
    }
    state = setupDb();
    await handleLeadInquiry(makeEmail({ from_address: 'sam.homeowner@gmail.com', subject: 'Fwd: ants in the kitchen' }), classification());
    expect(insertsFor(state, 'leads')[0].row.heard_about).toBeNull();
  });

  test('existing open lead still links instead of creating (unchanged behavior)', async () => {
    const state = setupDb({ leads: [{ id: 'lead-77' }, { id: 'lead-77' }] });

    const result = await handleLeadInquiry(makeEmail(), makeClassification());

    expect(result).toEqual({ action: 'linked_to_existing_lead', leadId: 'lead-77' });
    expect(insertsFor(state, 'leads')).toHaveLength(0);
    expect(emailUpdates(state)).toContainEqual(
      expect.objectContaining({ lead_id: 'lead-77', auto_action: 'linked_to_existing_lead' })
    );
    expect(insertsFor(state, 'lead_activities')).toEqual([
      expect.objectContaining({
        row: expect.objectContaining({
          lead_id: 'lead-77',
          activity_type: 'email_received',
          description: 'Inbound email linked to existing lead',
          metadata: JSON.stringify({ emailId: 'email-1' }),
          created_at: new Date('2026-07-01T12:00:00Z'),
        }),
      }),
    ]);
    expect(state.updates.filter((u) => u.table === 'leads')).toHaveLength(0);
  });

  test.each([
    ['a person', 'jane.prospect@example.com', 1],
    ['a relay', 'forms-noreply@example.com', 0],
  ])('an open lead who emails again gets a Gmail draft when the sender is %s', async (_label, from_address, drafts) => {
    process.env.GATE_EMAIL_AUTO_DRAFTS = 'true';
    const gmailClient = require('../services/email/gmail-client');
    const { dispatchWithFallback } = require('../services/llm/call');
    gmailClient.createDraft.mockClear();
    setupDb({ leads: [{ id: 'lead-77' }, { id: 'lead-77' }] });

    const result = await handleLeadInquiry(
      makeEmail({ from_address, subject: 'Re: Your estimate', body_text: 'What does the first service include?' }),
      makeClassification(),
    );

    expect(result).toEqual({ action: 'linked_to_existing_lead', leadId: 'lead-77' });
    expect(gmailClient.createDraft).toHaveBeenCalledTimes(drafts);
    if (drafts) expect(dispatchWithFallback.mock.calls.at(-1)[1].system).toContain('WRITING BACK');
  });

  test('retrying an existing-lead email reuses its evidence activity', async () => {
    const lead = { id: 'lead-77' };
    const state = setupDb({
      leads: [lead, lead, lead, lead],
      lead_activities: [null, { id: 'activity-1' }],
    });

    await handleLeadInquiry(makeEmail(), makeClassification());
    await handleLeadInquiry(makeEmail(), makeClassification());

    expect(insertsFor(state, 'lead_activities')).toHaveLength(1);
    expect(emailUpdates(state).filter((patch) => patch.auto_action === 'linked_to_existing_lead')).toHaveLength(2);
  });

  test('a lead deleted after matching receives neither linkage nor activity', async () => {
    const state = setupDb({ leads: [{ id: 'lead-77' }, null] });

    await expect(handleLeadInquiry(makeEmail(), makeClassification()))
      .rejects.toThrow('Matched lead is no longer available');

    expect(emailUpdates(state)).toHaveLength(0);
    expect(insertsFor(state, 'lead_activities')).toHaveLength(0);
  });

  test('a lead identity edit after matching aborts before linkage or activity', async () => {
    const matched = { id: 'lead-77', customer_id: 'cust-1', phone: '9415551234', email: 'jane@example.com' };
    const locked = { ...matched, phone: '9415559999' };
    const state = setupDb({ leads: [matched, locked] });

    await expect(handleLeadInquiry(makeEmail(), makeClassification()))
      .rejects.toThrow('Matched lead identity changed before commit');

    expect(emailUpdates(state)).toHaveLength(0);
    expect(insertsFor(state, 'lead_activities')).toHaveLength(0);
  });

  test('a concurrently changed email linkage aborts before activity insertion', async () => {
    const lead = { id: 'lead-77' };
    const state = setupDb({ leads: [lead, lead] }, { emails: [0] });

    await expect(handleLeadInquiry(makeEmail(), makeClassification()))
      .rejects.toThrow('Email lead linkage changed before commit');

    expect(insertsFor(state, 'lead_activities')).toHaveLength(0);
  });
});

describe('lead-guard helpers', () => {
  test('isHardSkippedLeadSender matches the machine-noise list', () => {
    expect(isHardSkippedLeadSender('voicemail@twimlets.com')).toBe(true);
    expect(isHardSkippedLeadSender('anything@twimlets.com')).toBe(true);
    expect(isHardSkippedLeadSender('localservices-noreply@google.com', 'New call from a potential customer')).toBe(true);
    expect(isHardSkippedLeadSender('LocalServices-NoReply@google.com', 'Missed call from a potential customer')).toBe(true);
    expect(isHardSkippedLeadSender('localservices-noreply@google.com', 'New message from a potential customer')).toBe(false);
    expect(isHardSkippedLeadSender('localservices-noreply@google.com')).toBe(false);
    // Marketplace-solicitor domains match by registrable domain, any local
    // part, subdomains included.
    expect(isHardSkippedLeadSender('team@bark.com')).toBe(true);
    expect(isHardSkippedLeadSender('lucy.thompson@bark.com')).toBe(true);
    expect(isHardSkippedLeadSender('notifications@mail.bark.com')).toBe(true);
    // The lists cover live infrastructure + marketplace solicitors; one-off
    // junk senders (retired processor bots etc.) go in the
    // blocked_email_senders denylist, which email-sync enforces before
    // classification.
    expect(isHardSkippedLeadSender('jane.prospect@example.com')).toBe(false);
    expect(isHardSkippedLeadSender(null)).toBe(false);
  });

  test('isAutomatedSender matches exact and prefixed/suffixed no-reply local parts', () => {
    expect(isAutomatedSender('do-not-reply@thumbtack.com')).toBe(true);
    expect(isAutomatedSender('noreply@anything.example.com')).toBe(true);
    expect(isAutomatedSender('no-reply@anything.example.com')).toBe(true);
    expect(isAutomatedSender('donotreply@anything.example.com')).toBe(true);
    expect(isAutomatedSender('notifications@anything.example.com')).toBe(true);
    expect(isAutomatedSender('notifications+leads@anything.example.com')).toBe(true);
    expect(isAutomatedSender('localservices-noreply@google.com')).toBe(true);
    expect(isAutomatedSender('localservices-noreply+tag@google.com')).toBe(true);
    expect(isAutomatedSender('billing.no-reply@example.com')).toBe(true);
    expect(isAutomatedSender('alerts_do_not_reply@example.com')).toBe(true);
    expect(isAutomatedSender('noreply-forms@example.com')).toBe(true);
    expect(isAutomatedSender('donotreply+123@example.com')).toBe(true);
    // Human mailboxes with a +noreply subaddress tag stay eligible for drafts/matching.
    expect(isAutomatedSender('alex+noreply@example.com')).toBe(false);
    expect(isAutomatedSender('monoreply@example.com')).toBe(false);
    expect(isAutomatedSender('noah.reply@example.com')).toBe(false);
    expect(isAutomatedSender('jane.prospect@example.com')).toBe(false);
    expect(isAutomatedSender('')).toBe(false);
  });

  test('thumbtack is a hard-skipped marketplace solicitor on every subdomain (owner ruling 2026-07-30)', () => {
    expect(isHardSkippedLeadSender('do-not-reply@pro.thumbtack.com')).toBe(true);
    expect(isHardSkippedLeadSender('leads@mail.thumbtack.com')).toBe(true);
  });

  test('isWavesAutoAckReply requires a reply prefix + the auto-ack subject', () => {
    expect(isWavesAutoAckReply('Re: Thanks for reaching out to Waves, Santos')).toBe(true);
    expect(isWavesAutoAckReply('RE: FW: Thanks for reaching out to Waves, Ana')).toBe(true);
    expect(isWavesAutoAckReply('re:thanks for reaching out to waves')).toBe(true);
    // Outbound auto-ack itself (no reply prefix) is not a reply.
    expect(isWavesAutoAckReply('Thanks for reaching out to Waves, Santos')).toBe(false);
    expect(isWavesAutoAckReply('Re: Quote for my house')).toBe(false);
    expect(isWavesAutoAckReply(null)).toBe(false);
  });
});

// Owner 2026-11-04, "ring new": a new-lead email also puts one banner on the owner's phone.
// The bell row is keyed on the email id (a retry or re-sync finds it and sends no second banner) and the banner kind
// rides on notifyAdmin's bannerKind option. The banner itself is proven in bell-banners-notify-admin.test.js.
describe('handleLeadInquiry — new-lead banner', () => {
  const NotificationService = require('../services/notification-service');
  let notifySpy;
  beforeEach(() => {
    jest.clearAllMocks();
    db.mockReset();
    notifySpy = jest.spyOn(NotificationService, 'notifyAdmin').mockResolvedValue({ id: 'n-1' });
  });
  afterEach(() => {
    notifySpy.mockRestore();
  });

  test('the lead bell is keyed on the email id and names the banner kind, in one write', async () => {
    setupDb();
    await handleLeadInquiry(makeEmail(), makeClassification());
    expect(notifySpy).toHaveBeenCalledTimes(1);
    const [category, title, , opts] = notifySpy.mock.calls[0];
    expect(category).toBe('new_lead');
    expect(title).toBe('New lead from email: Jane Prospect');
    expect(opts).toMatchObject({ dedupeKey: 'email-lead:lead:email-1', bannerKind: 'new_lead_email', link: '/admin/email' });
    // The kind is never part of the row's own metadata.
    expect(opts.metadata.triggerKey).toBeUndefined();
  });

  test('the two lead alerts of one email key separate rows; no email id adds nothing', () => {
    expect(ringNewLeadEmailOpts('e-1', 'draft')).toEqual({ dedupeKey: 'email-lead:draft:e-1', bannerKind: 'new_lead_email' });
    expect(ringNewLeadEmailOpts('e-1', 'lead').dedupeKey).not.toBe(ringNewLeadEmailOpts('e-1', 'draft').dedupeKey);
    expect(ringNewLeadEmailOpts(null, 'lead')).toEqual({});
  });
});

describe('handleLeadInquiry — real Knex PG SQL binding compilation', () => {
  const knex = require('knex');
  const pgKnex = knex({ client: 'pg' });

  beforeEach(() => {
    jest.clearAllMocks();
    db.mockReset();
  });

  afterAll(async () => {
    await pgKnex.destroy();
  });

  test('every whereRaw/orWhereRaw emitted for 1 US phone compiles cleanly in Knex PG without binding mismatch', async () => {
    const state = setupDb();
    await handleLeadInquiry(
      makeEmail(),
      makeClassification({ extracted: { phone: '(941) 555-1234' } }),
    );
    const phoneRaws = state.raws.filter((r) => r.table === 'customers' && /regexp_replace/.test(String(r.sql)));
    expect(phoneRaws.length).toBeGreaterThan(0);
    for (const r of state.raws) {
      if (r.bindings !== undefined) {
        expect(() => pgKnex.raw(r.sql, r.bindings).toSQL().toNative()).not.toThrow();
      }
    }
    const compiled = phoneRaws.map((r) => pgKnex.raw(r.sql, r.bindings).toSQL().toNative());
    expect(compiled.some((c) => c.sql.includes('^1{0,1}[0-9]{10}$') && c.bindings.includes('9415551234'))).toBe(true);
  });

  test('every whereRaw/orWhereRaw emitted for 2 US phones compiles cleanly in Knex PG without binding mismatch', async () => {
    const state = setupDb();
    await handleLeadInquiry(
      makeEmail({ body_text: 'Call me at 941-555-1234 or 941-555-6789' }),
      makeClassification({ extracted: { phone: '(941) 555-1234, (941) 555-6789' } }),
    );
    const phoneRaws = state.raws.filter((r) => r.table === 'customers' && /regexp_replace/.test(String(r.sql)));
    expect(phoneRaws.length).toBeGreaterThan(0);
    for (const r of state.raws) {
      if (r.bindings !== undefined) {
        expect(() => pgKnex.raw(r.sql, r.bindings).toSQL().toNative()).not.toThrow();
      }
    }
    const compiled = phoneRaws.map((r) => pgKnex.raw(r.sql, r.bindings).toSQL().toNative());
    expect(compiled.some((c) => c.sql.includes('^1{0,1}[0-9]{10}$') && c.bindings.length === 2)).toBe(true);
  });
});
