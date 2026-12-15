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
  dispatchWithFallback: jest.fn(async () => ({ ok: true, text: 'Hi there,\n\nThanks for reaching out.' })),
}));

const db = require('../models/db');
const {
  parseExtractedPhones,
  extractedPhoneLast10s,
  parseExtractedPersonName,
  parseExtractedAddressFields,
  pickSecondaryContact,
  buildLeadBackfillPatch,
  backfillCustomerBlankFields,
} = require('../services/email/email-contact-intake');
const {
  handleLeadInquiry,
  handleCustomerRequest,
  parseExtractedAddress,
} = require('../services/email/email-actions');

const CHAIN_METHODS = [
  'where', 'orWhere', 'whereRaw', 'orWhereRaw', 'whereNot', 'whereNotIn',
  'whereIn', 'whereNull', 'whereNotNull', 'whereILike', 'andWhereILike', 'orderBy',
  'forUpdate', 'whereNotExists',
];

function setupDb({ firstResults = {}, limitResults = {}, updateResults = {} } = {}) {
  const state = { inserts: [], updates: [], firstTables: [], raws: [] };
  const queues = Object.fromEntries(
    Object.entries(firstResults).map(([table, rows]) => [table, [...rows]])
  );
  const limitQueues = Object.fromEntries(
    Object.entries(limitResults).map(([table, rows]) => [table, [...rows]])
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
    builder.select = jest.fn(() => builder);
    builder.limit = jest.fn(async () => {
      const queue = limitQueues[table];
      return queue && queue.length ? queue.shift() : [];
    });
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
  db.raw = jest.fn(async (sql, bindings) => {
    state.raws.push({ table: null, sql, bindings });
    return { rows: [] };
  });

  return state;
}

const VALID_EXAMPLE_NET_AUTH = 'mx.google.com; dkim=pass header.i=@example.net header.s=s2048; spf=pass smtp.mailfrom=alex.rivera@example.net; dmarc=pass header.from=example.net';
const VALID_EXAMPLE_COM_AUTH = 'mx.google.com; dkim=pass header.i=@example.com; spf=pass smtp.mailfrom=jane@example.com; dmarc=pass header.from=example.com';

describe('email-contact-intake parsers', () => {
  test('parseExtractedPhones splits multi-phone strings with labels and normalizes to E.164', () => {
    expect(parseExtractedPhones('810-555-0101 (Alex); 941-555-0102 (Jordan)')).toEqual([
      { phone: '+18105550101', label: 'Alex' },
      { phone: '+19415550102', label: 'Jordan' },
    ]);
    expect(parseExtractedPhones('256-555-0111 (Sam); 205-555-0112 (Robin)')).toEqual([
      { phone: '+12565550111', label: 'Sam' },
      { phone: '+12055550112', label: 'Robin' },
    ]);
    expect(parseExtractedPhones('(941) 555-0121; (941) 555-0122')).toEqual([
      { phone: '+19415550121', label: null },
      { phone: '+19415550122', label: null },
    ]);
    expect(parseExtractedPhones('Alex: 810-555-0101, Jordan: 941-555-0102')).toEqual([
      { phone: '+18105550101', label: 'Alex' },
      { phone: '+19415550102', label: 'Jordan' },
    ]);
    expect(extractedPhoneLast10s('810-555-0101 (Alex); 941-555-0102 (Jordan)')).toEqual([
      '8105550101',
      '9415550102',
    ]);
  });

  test('parseExtractedPhones ignores generic labels, extensions, order IDs, impossible NANP, and Waves own lines', () => {
    expect(parseExtractedPhones('941-555-0131 (cell); 941-555-0132 ext 104')).toEqual([
      { phone: '+19415550131', label: null },
      { phone: '+19415550132', label: null },
    ]);
    expect(parseExtractedPhones('810-555-0101, or 941-555-0102')).toEqual([
      { phone: '+18105550101', label: null },
      { phone: '+19415550102', label: null },
    ]);
    expect(parseExtractedPhones('19415550133')).toEqual([{ phone: '+19415550133', label: null }]);
    expect(parseExtractedPhones('Order 941555013399')).toEqual([]);
    expect(parseExtractedPhones('(941) 297-5749; 941-555-0134')).toEqual([
      { phone: '+19415550134', label: null },
    ]);
    expect(parseExtractedPhones('120-555-0135; +44 20 7946 0958')).toEqual([
      { phone: '+442079460958', label: null },
    ]);
    expect(parseExtractedPhones('(941) 555-0136; +1 941-555-0136')).toEqual([
      { phone: '+19415550136', label: null },
    ]);
  });

  test('parseExtractedPersonName keeps role notes and secondary contacts out of last_name', () => {
    expect(parseExtractedPersonName('Casey Morgan (assistant to homeowner Pat Quinn)')).toEqual({
      firstName: 'Casey',
      lastName: 'Morgan',
      note: 'assistant to homeowner Pat Quinn',
    });
    expect(parseExtractedPersonName('Alex (Alexander) Rivera')).toEqual({
      firstName: 'Alex',
      lastName: 'Rivera',
      note: null,
    });
    expect(parseExtractedPersonName('Sam Ellis (PE); primary contact Robin Park (Property Manager)')).toEqual({
      firstName: 'Sam',
      lastName: 'Ellis',
      note: 'PE; primary contact Robin Park (Property Manager)',
    });
    expect(parseExtractedPersonName('(homeowner)', 'Jane Doe')).toEqual({
      firstName: 'Jane',
      lastName: 'Doe',
      note: 'homeowner',
    });
  });

  test('parseExtractedAddressFields structures street/city/state/zip without polluting street with city-only or bare zip', () => {
    expect(parseExtractedAddressFields('9110 Maple Ln, Parrish 34219', parseExtractedAddress)).toEqual({
      address: '9110 Maple Ln',
      city: 'Parrish',
      state: null,
      zip: '34219',
    });
    expect(
      parseExtractedAddressFields('15250 Palmwood Ave, Lakewood Ranch, FL 34211 (Example Village)', parseExtractedAddress)
    ).toEqual({
      address: '15250 Palmwood Ave',
      city: 'Lakewood Ranch',
      state: 'FL',
      zip: '34211',
    });
    expect(parseExtractedAddressFields('Parrish, FL', parseExtractedAddress)).toEqual({
      address: null,
      city: 'Parrish',
      state: 'FL',
      zip: null,
    });
    expect(parseExtractedAddressFields('Parrish, FL, USA', parseExtractedAddress)).toEqual({
      address: null,
      city: 'Parrish',
      state: 'FL',
      zip: null,
    });
    expect(parseExtractedAddressFields('34219', parseExtractedAddress)).toEqual({
      address: null,
      city: null,
      state: null,
      zip: '34219',
    });
    expect(parseExtractedAddressFields('1015 39th St W Bradenton FL 34205', parseExtractedAddress)).toEqual({
      address: '1015 39th St W',
      city: 'Bradenton',
      state: 'FL',
      zip: '34205',
    });
    expect(parseExtractedAddressFields('1015 39th St W', parseExtractedAddress)).toEqual({
      address: '1015 39th St W',
      city: null,
      state: null,
      zip: null,
    });
    expect(parseExtractedAddressFields('11918 Bayview Dr', parseExtractedAddress)).toEqual({
      address: '11918 Bayview Dr',
      city: null,
      state: null,
      zip: null,
    });
    expect(parseExtractedAddressFields('Unit 7, 123 Main St, Bradenton, FL 34209', parseExtractedAddress)).toEqual({
      address: '123 Main St, Unit 7',
      city: 'Bradenton',
      state: 'FL',
      zip: '34209',
    });
  });

  test('pickSecondaryContact requires a primary phone and skips numbers already stored on the account', () => {
    const phones = parseExtractedPhones('810-555-0101 (Alex); 941-555-0102 (Jordan)');
    expect(pickSecondaryContact(phones, null, null)).toBeNull();
    expect(pickSecondaryContact(phones, '+18105550101', null)).toEqual({
      phone: '+19415550102',
      name: 'Jordan',
    });
    expect(pickSecondaryContact(phones, '+18105550101', null, ['(941) 555-0102'])).toBeNull();
    expect(pickSecondaryContact(phones, '+18105550101', '+19415550199')).toBeNull();
  });

  test('buildLeadBackfillPatch fills only blank fields and requires matching normalized street identity', () => {
    const phones = parseExtractedPhones('810-555-0101 (Alex); 941-555-0102 (Jordan)');
    const addr = parseExtractedAddressFields('9110 Maple Ln, Parrish 34219', parseExtractedAddress);
    const patch = buildLeadBackfillPatch(
      { phone: null, address: null, city: null, zip: null, extracted_data: null },
      { phones, address: addr },
    );
    expect(patch).toEqual({
      phone: '+18105550101',
      address: '9110 Maple Ln',
      city: 'Parrish',
      zip: '34219',
      extracted_data: JSON.stringify({ secondary_contact: { phone: '+19415550102', name: 'Jordan' } }),
    });

    // Different city refuses to splice street/zip onto existing city.
    const conflictPatch = buildLeadBackfillPatch(
      { phone: '+18105550101', address: null, city: 'Sarasota', zip: null, extracted_data: null },
      { phones: [phones[0]], address: addr },
    );
    expect(conflictPatch).toEqual({});

    // Same house number on a DIFFERENT street never copies locality fields.
    const differentStreetAddr = parseExtractedAddressFields('123 Oak Ave, Sarasota, FL 34236', parseExtractedAddress);
    const differentStreetPatch = buildLeadBackfillPatch(
      { phone: '+18105550101', address: '123 Main St', city: null, zip: null, extracted_data: null },
      { phones: [phones[0]], address: differentStreetAddr },
    );
    expect(differentStreetPatch).toEqual({});

    // Same street with long/short suffix variation matches and backfills blank locality fields.
    const sameStreetLongSuffix = parseExtractedAddressFields('123 Main Street, Sarasota, FL 34236', parseExtractedAddress);
    const sameStreetPatch = buildLeadBackfillPatch(
      { phone: '+18105550101', address: '123 Main St', city: null, zip: null, extracted_data: null },
      { phones: [phones[0]], address: sameStreetLongSuffix },
    );
    expect(sameStreetPatch).toEqual({ city: 'Sarasota', zip: '34236' });

    // Different apartment unit on the same street never backfills locality fields.
    const differentUnitAddr = parseExtractedAddressFields('123 Main St, Apt 9, Sarasota, FL 34236', parseExtractedAddress);
    const differentUnitPatch = buildLeadBackfillPatch(
      { phone: '+18105550101', address: '123 Main St, Apt 4', city: null, zip: null, extracted_data: null },
      { phones: [phones[0]], address: differentUnitAddr },
    );
    expect(differentUnitPatch).toEqual({});

    // Legacy lead with full address embedded in leads.address refuses conflicting city/ZIP...
    const sarasotaSameStreet = parseExtractedAddressFields('123 Main St, Sarasota, FL 34236', parseExtractedAddress);
    const legacyConflictPatch = buildLeadBackfillPatch(
      { phone: '+18105550101', address: '123 Main St, Tampa, FL 33602', city: null, zip: null, extracted_data: null },
      { phones: [phones[0]], address: sarasotaSameStreet },
    );
    expect(legacyConflictPatch).toEqual({});

    // ...and accepts matching locality to populate blank city/ZIP columns.
    const tampaSameStreet = parseExtractedAddressFields('123 Main St, Tampa, FL 33602', parseExtractedAddress);
    const legacyCompatiblePatch = buildLeadBackfillPatch(
      { phone: '+18105550101', address: '123 Main St, Tampa, FL 33602', city: null, zip: null, extracted_data: null },
      { phones: [phones[0]], address: tampaSameStreet },
    );
    expect(legacyCompatiblePatch).toEqual({ city: 'Tampa', zip: '33602' });
  });
});

describe('handleLeadInquiry & handleCustomerRequest contact intake integration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.mockReset();
    delete process.env.GATE_EMAIL_AUTO_DRAFTS;
    delete process.env.GATE_EMAIL_QUOTE_DRAFTS;
  });

  test('lead_created stores E.164 phone, structured city/zip, clean last_name, and secondary_contact/name_note', async () => {
    const state = setupDb();
    const result = await handleLeadInquiry(
      {
        id: 'email-10',
        gmail_id: 'g-10',
        gmail_thread_id: 't-10',
        from_address: 'casey.morgan@example.com',
        from_name: 'Casey Morgan',
        subject: 'Pest quote for home',
        received_at: new Date('2026-12-01T18:00:00Z'),
      },
      {
        category: 'lead_inquiry',
        confidence: 0.96,
        summary: 'Assistant requesting quote',
        extracted: {
          person_name: 'Casey Morgan (assistant to homeowner Pat Quinn)',
          email: 'casey.morgan@example.com',
          phone: '810-555-0101 (Casey); 941-555-0102 (Pat)',
          address: '15250 Palmwood Ave, Lakewood Ranch, FL 34211 (Example Village)',
          service_interest: 'general pest control',
        },
      },
    );

    expect(result.action).toBe('lead_created');
    const [leadInsert] = state.inserts.filter((i) => i.table === 'leads');
    expect(leadInsert.row).toMatchObject({
      first_name: 'Casey',
      last_name: 'Morgan',
      email: 'casey.morgan@example.com',
      phone: '+18105550101',
      address: '15250 Palmwood Ave',
      city: 'Lakewood Ranch',
      zip: '34211',
    });
    expect(JSON.parse(leadInsert.row.extracted_data)).toEqual({
      secondary_contact: { phone: '+19415550102', name: 'Pat' },
      name_note: 'assistant to homeowner Pat Quinn',
    });
  });

  test('automated sender whose only extracted phone is a Waves tracking line is blocked for review', async () => {
    const state = setupDb();
    const result = await handleLeadInquiry(
      {
        id: 'email-11',
        from_address: 'noreply@formrelay.example.com',
        from_name: 'Form Relay',
        subject: 'New web form',
        received_at: new Date('2026-12-01T18:00:00Z'),
      },
      {
        category: 'lead_inquiry',
        confidence: 0.95,
        extracted: {
          email: 'noreply@formrelay.example.com',
          phone: '(941) 297-5749',
        },
      },
    );

    expect(result).toEqual({ action: 'lead_needs_review', reason: 'automated_sender_no_contact' });
    expect(state.inserts.filter((i) => i.table === 'leads')).toHaveLength(0);
  });

  test('multi-phone inquiry matches existing customer across all extracted phones (primary and secondary_phone)', async () => {
    const state = setupDb({
      firstResults: {
        customers: [null, { id: 'cust-alex' }],
      },
    });
    const result = await handleLeadInquiry(
      {
        id: 'email-12',
        from_address: 'newaddr@example.com',
        from_name: 'Alex',
        subject: 'Termite inspection',
        received_at: new Date('2026-12-01T18:00:00Z'),
      },
      {
        category: 'lead_inquiry',
        confidence: 0.95,
        extracted: {
          phone: '810-555-0101 (Alex); 941-555-0102 (Jordan)',
          address: '9110 Maple Ln, Parrish 34219',
        },
      },
    );

    expect(result).toEqual({ action: 'skipped_existing_customer', customerId: 'cust-alex' });
    const phoneRaw = state.raws.find(
      (r) => r.table === 'customers' && String(r.sql).includes('RIGHT(')
    );
    expect(phoneRaw).toBeDefined();
    expect(phoneRaw.sql).toContain('^1{0,1}[0-9]{10}$');
    expect(phoneRaw.bindings).toEqual(['8105550101', '9415550102']);
    const secondaryPhoneRaw = state.raws.find(
      (r) => r.table === 'customers' && String(r.sql).includes('secondary_phone')
    );
    expect(secondaryPhoneRaw).toBeDefined();
    expect(secondaryPhoneRaw.sql).not.toContain('RIGHT(');
    expect(secondaryPhoneRaw.bindings).toEqual(['18105550101', '8105550101', '19415550102', '9415550102']);
  });

  test('automated relay repeat with multi-phone string preserves deduplication against legacy multi-phone leads', async () => {
    const legacyLead = {
      id: 'lead-legacy',
      email: null,
      phone: '810-555-0101 (Alex); 941-555-0102 (Jordan)',
      customer_id: null,
    };
    const state = setupDb({
      firstResults: {
        leads: [legacyLead, legacyLead],
        lead_activities: [null],
      },
    });
    const result = await handleLeadInquiry(
      {
        id: 'email-legacy-repeat',
        from_address: 'notifications@leadrelay.example.com',
        from_name: 'Lead Relay',
        received_at: new Date('2026-12-01T18:00:00Z'),
      },
      {
        category: 'lead_inquiry',
        confidence: 0.95,
        extracted: {
          email: 'notifications@leadrelay.example.com',
          phone: '810-555-0101 (Alex); 941-555-0102 (Jordan)',
        },
      },
    );

    expect(result).toEqual({ action: 'linked_to_existing_lead', leadId: 'lead-legacy' });
    expect(state.inserts.filter((i) => i.table === 'leads')).toHaveLength(0);
    const splitRaw = state.raws.find(
      (r) => r.table === 'leads' && String(r.sql).includes('regexp_split_to_table')
    );
    expect(splitRaw).toBeDefined();
    expect(splitRaw.bindings).toEqual(['18105550101', '8105550101', '19415550102', '9415550102']);
  });

  test('follow-up linked to open lead preserves ALL extracted phones for the quote-draft customer guard', async () => {
    process.env.GATE_EMAIL_QUOTE_DRAFTS = 'true';
    const existingLead = {
      id: 'lead-60',
      email: 'prospect@example.com',
      phone: null,
      address: null,
      city: null,
      zip: null,
      customer_id: null,
    };
    const state = setupDb({
      firstResults: {
        leads: [existingLead, existingLead],
        lead_activities: [null],
        // Follow-up customer guard: email lookup misses, multi-phone lookup hits live customer on the 2nd phone.
        customers: [null, { id: 'cust-live-second-phone' }],
      },
    });

    const result = await handleLeadInquiry(
      {
        id: 'email-60',
        from_address: 'prospect@example.com',
        from_name: 'Prospect',
        received_at: new Date('2026-12-01T18:00:00Z'),
      },
      {
        category: 'lead_inquiry',
        confidence: 0.95,
        extracted: {
          email: 'prospect@example.com',
          phone: '810-555-0101 (Prospect); 941-555-0102 (Spouse)',
          address: '9110 Maple Ln, Parrish, FL 34219',
          service_interest: 'general pest control',
        },
      },
    );

    expect(result).toEqual({ action: 'linked_to_existing_lead', leadId: 'lead-60' });
    expect(result.estimateId).toBeUndefined();
    const customerPhoneRaw = state.raws.find(
      (r) => r.table === 'customers' && String(r.sql).includes('RIGHT(')
    );
    expect(customerPhoneRaw).toBeDefined();
    expect(customerPhoneRaw.bindings).toEqual(['8105550101', '9415550102']);
  });

  test('linked_to_existing_lead backfills blank lead + linked customer fields only with strict aligned auth and matching email ownership', async () => {
    const existingLead = {
      id: 'lead-50',
      email: 'jane@example.com',
      phone: null,
      address: null,
      city: null,
      zip: null,
      customer_id: 'cust-50',
      extracted_data: null,
    };
    const state = setupDb({
      firstResults: {
        leads: [existingLead, existingLead],
        lead_activities: [null],
        customers: [
          {
            id: 'cust-50',
            email: 'jane@example.com',
            phone: '+18105550101',
            secondary_phone: null,
            secondary_contact_name: null,
            address_line1: '9110 Maple Ln',
            city: null,
            state: null,
            zip: null,
          },
          null, // phoneBelongsToOtherCustomer -> no conflict
        ],
      },
    });

    const result = await handleLeadInquiry(
      {
        id: 'email-50',
        from_address: 'jane@example.com',
        from_name: 'Jane',
        authentication_results: VALID_EXAMPLE_COM_AUTH,
        received_at: new Date('2026-12-01T18:00:00Z'),
      },
      {
        category: 'lead_inquiry',
        confidence: 0.94,
        extracted: {
          email: 'jane@example.com',
          phone: '810-555-0101 (Jane); 941-555-0102 (Jordan)',
          address: '9110 Maple Lane, Parrish, FL 34219',
        },
      },
    );

    expect(result).toEqual({ action: 'linked_to_existing_lead', leadId: 'lead-50' });
    const leadUpdate = state.updates.find((u) => u.table === 'leads');
    expect(leadUpdate.patch).toMatchObject({
      phone: '+18105550101',
      address: '9110 Maple Lane',
      city: 'Parrish',
      zip: '34219',
    });
    const custUpdate = state.updates.find((u) => u.table === 'customers');
    expect(custUpdate.patch).toMatchObject({
      city: 'Parrish',
      state: 'FL',
      zip: '34219',
      secondary_phone: '+19415550102',
      secondary_contact_name: 'Jordan',
    });
    expect(custUpdate.patch.phone).toBeUndefined();
    expect(custUpdate.patch.address_line1).toBeUndefined();
    expect(custUpdate.patch.service_contact_phone).toBeUndefined();
  });

  test('linked_to_existing_lead refuses to backfill when authenticated sender does not own liveLead.email', async () => {
    const victimLead = {
      id: 'lead-51',
      email: 'victim@example.org',
      phone: '+19415550144',
      address: null,
      city: null,
      zip: null,
      customer_id: null,
    };
    const state = setupDb({
      firstResults: {
        leads: [victimLead, victimLead],
        lead_activities: [null],
      },
    });

    await handleLeadInquiry(
      {
        id: 'email-51',
        from_address: 'attacker@example.com',
        authentication_results: VALID_EXAMPLE_COM_AUTH,
        received_at: new Date('2026-12-01T18:00:00Z'),
      },
      {
        category: 'lead_inquiry',
        confidence: 0.95,
        extracted: {
          phone: '941-555-0144; 941-555-0199 (Attacker)',
          address: '999 Fake Rd, Sarasota, FL 34236',
        },
      },
    );

    expect(state.updates.filter((u) => u.table === 'leads')).toHaveLength(0);
  });

  test('handleCustomerRequest backfills secondary contact with strict aligned auth and never overwrites existing fields', async () => {
    const alexRow = {
      id: 'cust-alex',
      email: 'alex.rivera@example.net',
      phone: '+18105550101',
      secondary_phone: null,
      secondary_contact_name: null,
      address_line1: '9110 Maple Ln',
      city: 'Parrish',
      state: 'FL',
      zip: '34219',
    };
    const state = setupDb({
      limitResults: { customers: [[alexRow]] },
      firstResults: {
        customers: [alexRow, null], // forUpdate row, then conflict check -> null
      },
    });

    await handleCustomerRequest(
      {
        id: 'email-alex',
        gmail_id: 'g-alex',
        gmail_thread_id: 't-alex',
        from_address: 'alex.rivera@example.net',
        from_name: 'Alexander Rivera',
        authentication_results: VALID_EXAMPLE_NET_AUTH,
        subject: 'Termites',
        received_at: new Date('2026-12-01T23:49:00Z'),
      },
      {
        category: 'customer_request',
        confidence: 0.95,
        extracted: {
          person_name: 'Alex (Alexander) Rivera',
          email: 'alex.rivera@example.net',
          phone: '810-555-0101 (Alex); 941-555-0102 (Jordan)',
          address: '9110 Maple Ln, Parrish 34219',
        },
      },
    );

    const custUpdates = state.updates.filter((u) => u.table === 'customers');
    expect(custUpdates).toHaveLength(1);
    expect(custUpdates[0].patch).toMatchObject({
      secondary_phone: '+19415550102',
      secondary_contact_name: 'Jordan',
    });
    expect(custUpdates[0].patch.phone).toBeUndefined();
    expect(custUpdates[0].patch.address_line1).toBeUndefined();
    expect(custUpdates[0].patch.service_contact_phone).toBeUndefined();
  });

  test('backfillCustomerBlankFields enforces conflict checks, strict auth, email ownership, and street identity', async () => {
    const phones = parseExtractedPhones('810-555-0101 (Alex); 941-555-0102 (Jordan)');
    const addr = parseExtractedAddressFields('9110 Maple Ln, Parrish 34219', parseExtractedAddress);

    // 1. Phone belongs to another customer -> skip secondary_phone write.
    const stateConflict = setupDb({
      firstResults: {
        customers: [
          {
            id: 'cust-1',
            email: 'alex.rivera@example.net',
            phone: '+18105550101',
            secondary_phone: null,
            secondary_contact_name: null,
            address_line1: '9110 Maple Ln',
            city: 'Parrish',
            state: 'FL',
            zip: '34219',
          },
          { id: 'cust-other' }, // conflict found
        ],
      },
    });
    const conflictRes = await backfillCustomerBlankFields(
      'cust-1',
      { from_address: 'alex.rivera@example.net', authentication_results: VALID_EXAMPLE_NET_AUTH },
      { phones, address: addr, extractedEmail: 'alex.rivera@example.net' },
      { automatedSender: false, confidence: 0.95, minConfidence: 0.7 },
    );
    expect(conflictRes).toEqual({ updated: false, fields: [] });
    expect(stateConflict.updates.filter((u) => u.table === 'customers')).toHaveLength(0);

    // 2. Spoofed / missing auth -> never touches DB.
    const stateUnauth = setupDb();
    const unauthRes = await backfillCustomerBlankFields(
      'cust-1',
      { from_address: 'alex.rivera@example.net', authentication_results: 'mx.google.com; spf=fail; dkim=fail' },
      { phones, address: addr, extractedEmail: 'alex.rivera@example.net' },
      { automatedSender: false, confidence: 0.95, minConfidence: 0.7 },
    );
    expect(unauthRes).toEqual({ updated: false, fields: [] });
    expect(stateUnauth.firstTables).toHaveLength(0);

    // 3. Property manager / referral writing about a different email -> never pollutes sender's customer row.
    const stateThirdParty = setupDb();
    const thirdPartyRes = await backfillCustomerBlankFields(
      'cust-1',
      { from_address: 'alex.rivera@example.net', authentication_results: VALID_EXAMPLE_NET_AUTH },
      { phones, address: addr, extractedEmail: 'tenant@example.org' },
      { automatedSender: false, confidence: 0.95, minConfidence: 0.7 },
    );
    expect(thirdPartyRes).toEqual({ updated: false, fields: [] });
    expect(stateThirdParty.firstTables).toHaveLength(0);

    // 4. Same house number on a DIFFERENT street never copies locality onto existing customer address_line1.
    const diffStreetAddr = parseExtractedAddressFields('123 Oak Ave, Sarasota, FL 34236', parseExtractedAddress);
    const stateDiffStreet = setupDb({
      firstResults: {
        customers: [
          {
            id: 'cust-2',
            email: 'alex.rivera@example.net',
            phone: '+18105550101',
            secondary_phone: '+19415550102',
            secondary_contact_name: 'Jordan',
            address_line1: '123 Main St',
            city: null,
            state: null,
            zip: null,
          },
        ],
      },
    });
    const diffStreetRes = await backfillCustomerBlankFields(
      'cust-2',
      { from_address: 'alex.rivera@example.net', authentication_results: VALID_EXAMPLE_NET_AUTH },
      { phones: [phones[0]], address: diffStreetAddr, extractedEmail: 'alex.rivera@example.net' },
      { automatedSender: false, confidence: 0.95, minConfidence: 0.7 },
    );
    expect(diffStreetRes).toEqual({ updated: false, fields: [] });
    expect(stateDiffStreet.updates.filter((u) => u.table === 'customers')).toHaveLength(0);
  });

  test('backfillCustomerBlankFields synchronizes primary customer_properties when backfilling address fields and guards against sparse-mirror conflicts', async () => {
    const phones = parseExtractedPhones('810-555-0101 (Alex)');
    const addr = parseExtractedAddressFields('9110 Maple Ln, Parrish, FL 34219', parseExtractedAddress);
    const primaryRow = {
      id: 'prop-1',
      customer_id: 'cust-sync',
      is_primary: true,
      active: true,
      address_line1: '9110 Maple Ln',
      address_line2: null,
      city: null,
      state: 'FL',
      zip: null,
    };
    const stateSync = setupDb({
      firstResults: {
        customers: [
          {
            id: 'cust-sync',
            email: 'alex.rivera@example.net',
            phone: '+18105550101',
            secondary_phone: null,
            secondary_contact_name: null,
            address_line1: '9110 Maple Ln',
            address_line2: null,
            city: null,
            state: null,
            zip: null,
          },
        ],
        // 1st: resolveCustomerAddressPatch lookup; 2nd: syncPrimaryAddress lookup.
        customer_properties: [primaryRow, primaryRow],
      },
    });

    const syncRes = await backfillCustomerBlankFields(
      'cust-sync',
      { from_address: 'alex.rivera@example.net', authentication_results: VALID_EXAMPLE_NET_AUTH },
      { phones, address: addr, extractedEmail: 'alex.rivera@example.net' },
      { automatedSender: false, confidence: 0.95, minConfidence: 0.7 },
    );

    expect(syncRes).toEqual({ updated: true, fields: ['city', 'state', 'zip'] });
    const propUpdate = stateSync.updates.find((u) => u.table === 'customer_properties');
    expect(propUpdate).toBeDefined();
    expect(propUpdate.patch).toMatchObject({
      address_line1: '9110 Maple Ln',
      city: 'Parrish',
      state: 'FL',
      zip: '34219',
    });
    expect(propUpdate.patch.address_key).toEqual(expect.any(String));

    // Sparse mirror: customers.address_line1 is blank while primary property holds a DIFFERENT address.
    const stateSparseConflict = setupDb({
      firstResults: {
        customers: [
          {
            id: 'cust-sparse',
            email: 'alex.rivera@example.net',
            phone: '+18105550101',
            secondary_phone: null,
            secondary_contact_name: null,
            address_line1: null,
            city: null,
            state: null,
            zip: null,
          },
        ],
        customer_properties: [
          {
            id: 'prop-other',
            customer_id: 'cust-sparse',
            is_primary: true,
            active: true,
            address_line1: '500 Oak St',
            city: 'Venice',
            state: 'FL',
            zip: '34285',
          },
        ],
      },
    });
    const sparseRes = await backfillCustomerBlankFields(
      'cust-sparse',
      { from_address: 'alex.rivera@example.net', authentication_results: VALID_EXAMPLE_NET_AUTH },
      { phones, address: addr, extractedEmail: 'alex.rivera@example.net' },
      { automatedSender: false, confidence: 0.95, minConfidence: 0.7 },
    );
    expect(sparseRes).toEqual({ updated: false, fields: [] });
    expect(stateSparseConflict.updates.filter((u) => u.table === 'customers')).toHaveLength(0);
    expect(stateSparseConflict.updates.filter((u) => u.table === 'customer_properties')).toHaveLength(0);
  });
});
