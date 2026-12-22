'use strict';

/**
 * Guard suite for GATE_CALL_CRM_ADDRESS_LINK (call-crm-address-link.js).
 * Uses 100% synthetic names, 555 phone numbers, and fictional street addresses.
 */

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../utils/customer-comms-lock', () => ({ lockSmsPhone: jest.fn(async () => {}) }));

const db = require('../models/db');
const featureGates = require('../config/feature-gates');
const crmAddrLink = require('../services/call-crm-address-link');
const { matchStatedAddressAccounts } = require('../services/call-family-name-link');
const {
  getAppointmentContacts,
  getServiceContactSmsRecipient,
  contactSlotMayLogIn,
  publicServiceContactNamesOf,
} = require('../services/customer-contact');
const { KNOWN_CALLER_PHONE_COLS, voiceKnownCallerPhoneClause } = require('../utils/known-caller-phone');
const { SERVER_OWNED_PREF_KEYS, withServerOwnedPrefs } = require('../utils/service-preferences-server-keys');
const { phoneIdentityKey } = require('../utils/phone');
const { _test: procTest } = require('../services/call-recording-processor');
const relayContext = require('../services/voice-agent/relay-context');
const { callExtractionBlocksSend } = require('../services/estimator-engine/call-estimate-auto-send');
const { operatorLinkHouseholdContact } = require('../services/sms-household-link-admin');
const {
  resolveSavedHouseholdSmsContact,
  listUniqueHouseholdPhonesForCustomer,
  hasAutoLinkedSmsContact,
} = require('../services/sms-household-link');

const CUST_PROSPECT = '10000000-0000-4000-8000-000000000001';
const CUST_PM = '10000000-0000-4000-8000-000000000002';
const CUST_OTHER = '10000000-0000-4000-8000-000000000003';
const CALL_ID = '20000000-0000-4000-8000-000000000001';

const DEFAULT_V2_OWNER = { call_nature: 'existing_customer_service', caller: { relationship_to_property: 'owner' } };
const HOLDER_PHONE = '+19415550101';
const CALLER_NEW_PHONE = '+19415550188';
const OTHER_PHONE = '+19415550199';

function makeCustomer(overrides = {}) {
  return {
    id: CUST_PROSPECT,
    first_name: 'Morgan',
    last_name: 'Brooks',
    phone: HOLDER_PHONE,
    secondary_phone: null,
    email: 'morgan.brooks@example.test',
    pipeline_stage: 'new_lead',
    waveguard_tier: null,
    monthly_rate: null,
    active: true,
    deleted_at: null,
    autopay_enabled: false,
    address_line1: '2401 Cedar Creek Ln',
    address_line2: null,
    city: 'Sarasota',
    zip: '34231',
    service_contact_name: null,
    service_contact_phone: null,
    service_contact_email: null,
    service_contact_role: null,
    service_contact2_name: null,
    service_contact2_phone: null,
    service_contact2_email: null,
    service_contact2_role: null,
    service_contact3_name: null,
    service_contact3_phone: null,
    service_contact3_email: null,
    service_contact3_role: null,
    service_contacts_consent_at: null,
    service_preferences: {},
    created_at: '2026-07-01T12:00:00Z',
    ...overrides,
  };
}

function makeFakeConn({
  customers = [],
  customer_properties = [],
  payment_methods = [],
  scheduled_services = [],
  service_records = [],
  annual_prepay_terms = [],
  invoices = [],
  call_log = [],
  triage_items = [],
} = {}) {
  const state = {
    customers: customers.map((c) => ({ ...c, service_preferences: c.service_preferences ? JSON.parse(JSON.stringify(c.service_preferences)) : {} })),
    customer_properties: customer_properties.map((p) => ({ ...p })),
    payment_methods: payment_methods.map((r) => ({ ...r })),
    scheduled_services: scheduled_services.map((r) => ({ ...r })),
    service_records: service_records.map((r) => ({ ...r })),
    annual_prepay_terms: annual_prepay_terms.map((r) => ({ ...r })),
    invoices: invoices.map((r) => ({ ...r })),
    call_log: call_log.map((r) => ({ ...r })),
    triage_items: triage_items.map((r) => ({ ...r })),
    audit_log: [],
    writes: [],
  };

  const digits = (v) => String(v || '').replace(/\D/g, '');
  const colVal = (row, col) => row[String(col).replace(/^[a-z_]+\./i, '')];
  const parsePrefs = (raw) => (typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {}));

  function buildTable(tableSpec) {
    const baseTable = String(tableSpec).split(/\s+as\s+/i)[0];
    let rows = baseTable === 'customer_properties'
      ? state.customer_properties.map((p) => ({ ...p, _prop: true }))
      : (state[baseTable] || []).map((r) => ({ ...r }));

    const q = {
      _where: {},
      join(joinSpec) {
        const joinBase = String(joinSpec).split(/\s+as\s+/i)[0];
        if (baseTable === 'customer_properties' && joinBase === 'customers') {
          const custById = new Map(state.customers.map((c) => [String(c.id), c]));
          rows = rows.flatMap((p) => {
            const c = custById.get(String(p.customer_id));
            if (!c) return [];
            return [{ ...c, _prop_active: p.active, _cust_active: c.active, address_line1: p.address_line1, address_line2: p.address_line2 || null, city: p.city || null, zip: p.zip || null }];
          });
        }
        return q;
      },
      where(a, b) {
        if (typeof a === 'function') {
          const clauses = [];
          const sub = {
            where(col, val) { clauses.push((r) => colVal(r, col) === val); return sub; },
            orWhereNull(col) { clauses.push((r) => colVal(r, col) == null); return sub; },
          };
          a(sub);
          if (clauses.length) rows = rows.filter((r) => clauses.some((fn) => fn(r)));
        } else if (typeof a === 'object' && a !== null) {
          Object.assign(q._where, a);
          rows = rows.filter((r) => Object.entries(a).every(([k, v]) => String(colVal(r, k) ?? '') === String(v ?? '')));
        } else if (typeof a === 'string') {
          if (a === 'cp.active') rows = rows.filter((r) => Boolean(r._prop_active) === Boolean(b));
          else if (a === 'cu.active') rows = rows.filter((r) => Boolean(r._cust_active) === Boolean(b));
          else rows = rows.filter((r) => colVal(r, a) === b);
        }
        return q;
      },
      whereNot(col, val) { rows = rows.filter((r) => colVal(r, col) !== val); return q; },
      whereNull(col) { rows = rows.filter((r) => colVal(r, col) == null); return q; },
      whereIn(col, vals) { const s = new Set((vals || []).map(String)); rows = rows.filter((r) => s.has(String(colVal(r, col)))); return q; },
      whereNotIn(col, vals) { const s = new Set((vals || []).map(String)); rows = rows.filter((r) => !s.has(String(colVal(r, col)))); return q; },
      whereRaw(sql, bindings = []) {
        if (/address_line1\s*~/i.test(sql)) {
          const re = new RegExp(bindings[0]);
          rows = rows.filter((r) => re.test(String(r.address_line1 || '')));
        } else if (/regexp_replace\(COALESCE/i.test(sql)) {
          const wanted = new Set(bindings.flat().map(String));
          rows = rows.filter((r) => {
            const directHit = KNOWN_CALLER_PHONE_COLS.some((c) => wanted.has(digits(r[c])));
            const prefs = parsePrefs(r.service_preferences);
            const autoHit = Array.isArray(prefs.auto_linked_sms_contacts)
              && prefs.auto_linked_sms_contacts.some((e) => wanted.has(digits(e?.phone_key || e?.phone)));
            return directHit || autoHit;
          });
        }
        return q;
      },
      orderBy() { return q; },
      modify(fn) { if (typeof fn === 'function') fn(q); return q; },
      forUpdate() { return q; },
      limit(n) { rows = rows.slice(0, n); return q; },
      select() { return q; },
      distinct(col) {
        const seen = new Set();
        rows = rows.filter((r) => { const v = String(colVal(r, col)); if (seen.has(v)) return false; seen.add(v); return true; });
        return q;
      },
      first() { return Promise.resolve(rows[0] || null); },
      insert(row) {
        state.writes.push({ table: baseTable, op: 'insert', row });
        if (baseTable === 'audit_log') state.audit_log.push({ ...row });
        return Promise.resolve([row]);
      },
      update(patch) {
        state.writes.push({ table: baseTable, op: 'update', where: { ...q._where }, patch });
        let count = 0;
        if (baseTable === 'customers') {
          for (const rec of state.customers) {
            if (rows.some((r) => String(r.id) === String(rec.id))) {
              if (patch.service_preferences !== undefined) {
                rec.service_preferences = typeof patch.service_preferences === 'string'
                  ? JSON.parse(patch.service_preferences)
                  : patch.service_preferences;
              }
              count += 1;
            }
          }
        } else if (baseTable === 'call_log') {
          for (const rec of state.call_log) {
            if (rows.some((r) => String(r.id) === String(rec.id))) {
              if (patch.customer_id !== undefined) rec.customer_id = patch.customer_id;
              if (patch.metadata && patch.metadata.__raw && patch.metadata.bindings?.[0]) {
                const prev = typeof rec.metadata === 'object' && rec.metadata ? { ...rec.metadata } : {};
                prev.crm_address_link = JSON.parse(patch.metadata.bindings[0]);
                rec.metadata = prev;
              }
              count += 1;
            }
          }
        }
        return Promise.resolve(count);
      },
      then(resolve, reject) { return Promise.resolve(rows).then(resolve, reject); },
    };
    return q;
  }

  const conn = (tableSpec) => buildTable(tableSpec);
  conn.raw = (sql, bindings = []) => ({ __raw: sql, bindings });
  conn.fn = { now: () => new Date() };
  conn.transaction = async (fn) => fn(conn);
  conn._state = state;
  return conn;
}

describe('GATE_CALL_CRM_ADDRESS_LINK — all safety, isolation, and Codex P0/P1 guards', () => {
  const prevGate = process.env.GATE_CALL_CRM_ADDRESS_LINK;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_CALL_CRM_ADDRESS_LINK = 'true';
  });

  afterAll(() => {
    if (prevGate === undefined) delete process.env.GATE_CALL_CRM_ADDRESS_LINK;
    else process.env.GATE_CALL_CRM_ADDRESS_LINK = prevGate;
  });

  test('GUARD 1: prospect + PM across two stated addresses links prospect (never PM) under owner and mislabeled PM role with ownership statement; true PM is blocked', async () => {
    const prospect = makeCustomer({ id: CUST_PROSPECT, first_name: 'Morgan', last_name: 'Brooks', address_line1: '2401 Cedar Creek Ln' });
    const pm = makeCustomer({
      id: CUST_PM, first_name: 'Harbor', last_name: 'Rentals', phone: '+19415550102',
      email: 'ops@harborrentals.example.test', pipeline_stage: 'active_customer', autopay_enabled: true, address_line1: '900 Harbor Plaza',
    });
    const props = [
      { customer_id: CUST_PM, address_line1: '2401 Cedar Creek Ln', city: 'Sarasota', zip: '34231', active: true },
      { customer_id: CUST_PM, address_line1: '2403 Cedar Creek Ln', city: 'Sarasota', zip: '34231', active: true },
    ];
    const baseCall = { id: CALL_ID, from_phone: CALLER_NEW_PHONE, processing_token: 'tok-1', metadata: {} };
    const stated = { street_line_1: '2401 Cedar Creek' };
    const extraProps = [{ address_line1: '2403 Cedar Creek' }];

    // 1a: owner role
    const conn1 = makeFakeConn({ customers: [prospect, pm], customer_properties: props, call_log: [baseCall] });
    const res1 = await crmAddrLink.runCallCrmAddressLink({
      conn: conn1, call: baseCall, procToken: 'tok-1',
      extracted: { first_name: 'Morgan', last_name: null, address_line1: '2401 Cedar Creek' },
      v2CanonicalExtraction: { call_nature: 'existing_customer_service', caller: { relationship_to_property: 'owner' } },
      statedAddress: stated, additionalProps: extraProps,
      transcription: 'Hi this is Morgan calling about 2401 and 2403 Cedar Creek.',
      callerAni: CALLER_NEW_PHONE,
    });
    expect(res1).toMatchObject({ linked: true, customerId: CUST_PROSPECT, tier: 'low_stakes_prospect', slotStatus: 'written' });
    expect(conn1._state.customers[0].service_preferences.auto_linked_sms_contacts).toHaveLength(1);
    expect(conn1._state.customers[0].service_contact_phone).toBeNull();
    expect(conn1._state.customers[1].service_preferences.auto_linked_sms_contacts).toBeUndefined();

    // 1b: V2 mislabels property_manager, but caller says "it is my property" -> links Morgan, NEVER Harbor Rentals
    const conn2 = makeFakeConn({ customers: [prospect, pm], customer_properties: props, call_log: [baseCall] });
    const res2 = await crmAddrLink.runCallCrmAddressLink({
      conn: conn2, call: baseCall, procToken: 'tok-1',
      extracted: { first_name: 'Morgan', last_name: null, address_line1: '2401 Cedar Creek' },
      v2CanonicalExtraction: { call_nature: 'existing_customer_service', caller: { relationship_to_property: 'property_manager' } },
      statedAddress: stated, additionalProps: extraProps,
      transcription: 'Caller: Hi this is Morgan, I work for Harbor Rentals, but it is my property at 2401 and 2403 Cedar Creek.',
      callerAni: CALLER_NEW_PHONE,
    });
    expect(res2).toMatchObject({ linked: true, customerId: CUST_PROSPECT });

    // 1c: genuine PM without ownership statement -> blocked, zero writes
    const conn3 = makeFakeConn({ customers: [prospect, pm], customer_properties: props, call_log: [baseCall] });
    const res3 = await crmAddrLink.runCallCrmAddressLink({
      conn: conn3, call: baseCall, procToken: 'tok-1',
      extracted: { first_name: 'Morgan', last_name: null, address_line1: '2401 Cedar Creek' },
      v2CanonicalExtraction: { call_nature: 'existing_customer_service', caller: { relationship_to_property: 'property_manager' } },
      statedAddress: stated, additionalProps: extraProps,
      transcription: 'Hi this is Morgan from Harbor Rentals calling about 2401 and 2403 Cedar Creek.',
      callerAni: CALLER_NEW_PHONE,
    });
    expect(res3).toMatchObject({ linked: false, reason: 'agent_role_blocked' });
    expect(conn3._state.writes).toEqual([]);
  });

  test('GUARD 2: first-name-only match is BLOCKED when target has WaveGuard membership, monthly rate, autopay, payment method, visit history, active prepay, or invoice history', async () => {
    const baseArgs = (conn) => ({
      conn,
      call: { id: CALL_ID, from_phone: CALLER_NEW_PHONE, metadata: {} },
      extracted: { first_name: 'Morgan', last_name: null, address_line1: '2401 Cedar Creek Ln' },
      v2CanonicalExtraction: { call_nature: 'existing_customer_service', caller: { relationship_to_property: 'owner' } },
      statedAddress: { street_line_1: '2401 Cedar Creek Ln' },
      transcription: 'Hi this is Morgan at 2401 Cedar Creek.',
      callerAni: CALLER_NEW_PHONE,
    });

    const cases = [
      { label: 'waveguard_tier', setup: { customers: [makeCustomer({ waveguard_tier: 'Bronze' })] } },
      { label: 'monthly_rate', setup: { customers: [makeCustomer({ monthly_rate: 45 })] } },
      { label: 'autopay', setup: { customers: [makeCustomer({ autopay_enabled: true })] } },
      { label: 'payment_method', setup: { customers: [makeCustomer()], payment_methods: [{ customer_id: CUST_PROSPECT }] } },
      { label: 'completed_visit', setup: { customers: [makeCustomer()], scheduled_services: [{ customer_id: CUST_PROSPECT, status: 'completed' }] } },
      { label: 'legacy_service_record', setup: { customers: [makeCustomer()], service_records: [{ customer_id: CUST_PROSPECT, status: null }] } },
      { label: 'completed_service_record', setup: { customers: [makeCustomer()], service_records: [{ customer_id: CUST_PROSPECT, status: 'completed' }] } },
      { label: 'pending_visit', setup: { customers: [makeCustomer()], scheduled_services: [{ customer_id: CUST_PROSPECT, status: 'pending' }] } },
      { label: 'active_prepay', setup: { customers: [makeCustomer()], annual_prepay_terms: [{ customer_id: CUST_PROSPECT, status: 'active' }] } },
      { label: 'invoice_history', setup: { customers: [makeCustomer()], invoices: [{ customer_id: CUST_PROSPECT, status: 'paid', total: 105 }] } },
    ];

    for (const c of cases) {
      const conn = makeFakeConn(c.setup);
      const res = await crmAddrLink.runCallCrmAddressLink(baseArgs(conn));
      expect({ label: c.label, linked: res.linked, reason: res.reason }).toEqual({
        label: c.label, linked: false, reason: 'first_name_only_high_stakes_target',
      });
      expect(conn._state.writes).toEqual([]);
    }
  });

  test('GUARD 3: buyer/move-in language AND disclaimed caller ID veto linking even with matching full name', () => {
    const candidate = { ...makeCustomer(), isLowStakesProspect: true, isLiveCustomer: true };
    const phrases = [
      'Hi I am Morgan Brooks, we just bought 2401 Cedar Creek Ln.',
      'This is Morgan Brooks, I am the new owner at 2401 Cedar Creek Ln.',
      'Morgan Brooks here, we just moved in and the previous owner used you.',
      'Hi Morgan Brooks, we are closing on 2401 Cedar Creek next Tuesday.',
    ];
    for (const transcript of phrases) {
      expect(crmAddrLink.decideCrmAddressLink({
        candidates: [candidate], caller: { first_name: 'Morgan', last_name: 'Brooks' },
        v2Extraction: { call_nature: 'new_lead', caller: { relationship_to_property: 'owner' } },
        transcript, callerPhone: CALLER_NEW_PHONE,
      })).toEqual({ action: 'skip', reason: 'buyer_or_move_in_language' });
    }
    expect(crmAddrLink.decideCrmAddressLink({
      candidates: [candidate], caller: { first_name: 'Morgan', last_name: 'Brooks' },
      v2Extraction: { call_nature: 'new_lead', caller: { relationship_to_property: 'home_buyer' } },
      transcript: 'Morgan Brooks calling about 2401 Cedar Creek Ln.', callerPhone: CALLER_NEW_PHONE,
    })).toEqual({ action: 'skip', reason: 'buyer_or_move_in_language' });
    expect(crmAddrLink.decideCrmAddressLink({
      candidates: [candidate], caller: { first_name: 'Morgan', last_name: 'Brooks' },
      v2Extraction: { call_nature: 'existing_customer_service', caller: { relationship_to_property: 'owner', caller_id_disclaimed: true } },
      transcript: 'Hi this is Morgan Brooks calling from my office line.', callerPhone: CALLER_NEW_PHONE,
    })).toEqual({ action: 'skip', reason: 'caller_id_disclaimed' });
  });

  test('the owner of a duplex with a tenant moving in links by full name, from the unit they stated', () => {
    const { statedAddressCorroborates } = require('../services/call-family-name-link');
    const owner = { ...makeCustomer({ address_line1: '2401 Cedar Creek Ln, Unit A And B', address_line2: null }), isLowStakesProspect: false, isLiveCustomer: true };
    const stated = { street_line_1: '2401 Cedar Creek Ln', street_line_2: 'Unit B', city: owner.city, postal_code: owner.zip };
    expect(statedAddressCorroborates(stated, owner)).toBe(true);
    expect(statedAddressCorroborates({ ...stated, street_line_2: 'Unit C' }, owner)).toBe(false);
    const decide = (transcript) => crmAddrLink.decideCrmAddressLink({
      candidates: [owner], statedAddresses: [stated], caller: { first_name: 'Morgan', last_name: 'Brooks' },
      v2Extraction: DEFAULT_V2_OWNER, transcript, callSummary: 'Owner wants a treatment before the tenant moving in arrives.', callerPhone: CALLER_NEW_PHONE,
    });
    expect(decide('Agent: Hello.\nCaller: This is Morgan Brooks. I have a tenant moving in and need Unit B treated.')).toMatchObject({ action: 'link', tier: 'strong_full_name', customerId: owner.id });
    expect(decide('Agent: Hello.\nCaller: This is Morgan Brooks. I am moving in and need Unit B treated.')).toEqual({ action: 'skip', reason: 'buyer_or_move_in_language' });
  });

  test('GUARD 4: different last name never links', () => {
    const candidate = { ...makeCustomer(), isLowStakesProspect: true, isLiveCustomer: true };
    expect(crmAddrLink.decideCrmAddressLink({
      candidates: [candidate], caller: { first_name: 'Morgan', last_name: 'Turner' },
      v2Extraction: { call_nature: 'existing_customer_service', caller: { relationship_to_property: 'owner' } },
      transcript: 'Hi this is Morgan Turner at 2401 Cedar Creek Ln.', callerPhone: CALLER_NEW_PHONE,
    })).toEqual({ action: 'skip', reason: 'different_last_name' });
  });

  test('GUARD 5: household corroboration blocks street-name/generic-"for"/agent-speech traps and allows explicit holder corroboration', () => {
    const liveHolder = {
      ...makeCustomer({ first_name: 'Morgan', last_name: 'Brooks', pipeline_stage: 'active_customer', address_line1: '10 Morgan St' }),
      isLowStakesProspect: false, isLiveCustomer: true,
    };

    // Street name + generic "for" + agent speech + AI summary must NOT corroborate holder
    expect(crmAddrLink.decideCrmAddressLink({
      candidates: [liveHolder],
      statedAddresses: [{ street_line_1: '10 Morgan St', city: 'Sarasota', postal_code: '34231' }],
      caller: { first_name: 'Casey', last_name: 'Patel' },
      v2Extraction: { call_nature: 'existing_customer_service', caller: { relationship_to_property: 'tenant' } },
      transcript: 'Caller: Hi I am Casey Patel, calling for service at 10 Morgan St.\nAgent: Is that for Morgan Brooks?',
      callSummary: 'Tenant Casey Patel called about 10 Morgan St for Morgan Brooks.',
      callerPhone: CALLER_NEW_PHONE,
    })).toEqual({ action: 'skip', reason: 'household_holder_uncorroborated' });

    // Agent speech or summary alone must NOT trigger explicit ownership override
    expect(crmAddrLink.decideCrmAddressLink({
      candidates: [{ ...makeCustomer(), isLowStakesProspect: true, isLiveCustomer: true }],
      caller: { first_name: 'Morgan', last_name: null },
      v2Extraction: { call_nature: 'existing_customer_service', caller: { relationship_to_property: 'property_manager' } },
      transcript: 'Caller: Hi this is Morgan from Harbor Rentals.\nAgent: So it is my property on file?',
      callSummary: 'Morgan said it is my property.',
      callerPhone: CALLER_NEW_PHONE,
    })).toEqual({ action: 'skip', reason: 'agent_role_blocked' });

    // Unlabeled transcripts and numbered speakers (Speaker 0 / Speaker 1) must fail closed for positive signals
    expect(crmAddrLink.decideCrmAddressLink({
      candidates: [{ ...makeCustomer(), isLowStakesProspect: true, isLiveCustomer: true }],
      caller: { first_name: 'Morgan', last_name: null },
      v2Extraction: { call_nature: 'existing_customer_service', caller: { relationship_to_property: 'property_manager' } },
      transcript: 'Speaker 0: Hi this is Morgan, it is my property at 2401 Cedar Creek.',
      callerPhone: CALLER_NEW_PHONE,
    })).toEqual({ action: 'skip', reason: 'agent_role_blocked' });

    // Caller explicitly names holder directly after relationship cue -> allowed
    expect(crmAddrLink.decideCrmAddressLink({
      candidates: [liveHolder],
      statedAddresses: [{ street_line_1: '10 Morgan St', city: 'Sarasota', postal_code: '34231' }],
      caller: { first_name: 'Casey', last_name: 'Patel' },
      v2Extraction: { call_nature: 'existing_customer_service', caller: { relationship_to_property: 'spouse_partner' } },
      transcript: 'Caller: Hi I am Casey calling for my husband Morgan at 10 Morgan St.',
      callerPhone: CALLER_NEW_PHONE,
    })).toMatchObject({ action: 'link', customerId: CUST_PROSPECT, tier: 'household_contact', slotRole: 'spouse_partner' });

    // Exact shared last name requires positively labeled caller speech (unlabeled/agent-only fails closed)
    expect(crmAddrLink.decideCrmAddressLink({
      candidates: [liveHolder],
      caller: { first_name: 'Casey', last_name: 'Brooks' },
      v2Extraction: { call_nature: 'existing_customer_service', caller: { relationship_to_property: 'family_member' }, secondary_contacts: [{ first_name: 'Morgan', last_name: 'Brooks' }] },
      transcript: 'Agent: Hi Casey Brooks, is this for Morgan Brooks at 10 Morgan St?',
      callerPhone: CALLER_NEW_PHONE,
    })).toEqual({ action: 'skip', reason: 'household_holder_uncorroborated' });

    expect(crmAddrLink.decideCrmAddressLink({
      candidates: [liveHolder],
      caller: { first_name: 'Casey', last_name: 'Brooks' },
      v2Extraction: { call_nature: 'existing_customer_service', caller: { relationship_to_property: 'family_member' } },
      transcript: 'Caller: Hi this is Casey Brooks calling about 10 Morgan St.',
      callerPhone: CALLER_NEW_PHONE,
    })).toMatchObject({ action: 'link', customerId: CUST_PROSPECT, tier: 'household_contact', slotRole: 'family_member' });
  });

  test('GUARD 6: pending call link stays strictly out of service_contact*_phone (zero portal/SMS/OTP/public/rescheduler/visit-tech-relay exposure) AND voice-relay blocks unconfirmed auto-linked slots', async () => {
    const target = makeCustomer({ service_contacts_consent_at: '2026-07-23T00:00:00Z' });
    const conn = makeFakeConn({ customers: [target], call_log: [{ id: CALL_ID, processing_token: 'tok-1', metadata: {} }] });
    const res = await crmAddrLink.runCallCrmAddressLink({
      conn, call: { id: CALL_ID, from_phone: CALLER_NEW_PHONE, metadata: {} }, procToken: 'tok-1',
      extracted: { first_name: 'Morgan', last_name: 'Brooks', address_line1: '2401 Cedar Creek Ln' },
      v2CanonicalExtraction: { call_nature: 'existing_customer_service', caller: { relationship_to_property: 'owner' } },
      statedAddress: { street_line_1: '2401 Cedar Creek Ln' },
      callerAni: CALLER_NEW_PHONE,
    });
    expect(res.linked).toBe(true);
    const stored = conn._state.customers[0];

    // Stored ONLY in server-owned auto_linked_sms_contacts (never service_contact*_phone/name/email or secondary_phone)
    expect(stored.service_contact_phone).toBeNull();
    expect(stored.service_contact_name).toBeNull();
    expect(stored.service_contact_email).toBeNull();
    expect(stored.secondary_phone).toBeNull();
    expect(stored.service_preferences.auto_linked_sms_contacts).toHaveLength(1);
    expect(stored.service_preferences.auto_linked_sms_contacts[0]).toMatchObject({
      phone: CALLER_NEW_PHONE, source: crmAddrLink.AUTO_LINK_SOURCE,
    });
    expect(SERVER_OWNED_PREF_KEYS).toContain('auto_linked_sms_contacts');
    expect(withServerOwnedPrefs(stored.service_preferences, { gate_code: '1234' }).auto_linked_sms_contacts).toHaveLength(1);

    // Outbound SMS, OTP login, public names, and KNOWN_CALLER_PHONE_COLS (rescheduler + visit-tech-relay) exclude it
    expect(getAppointmentContacts(stored, { appointment_notify_primary: true }).map((c) => c.phone)).toEqual([HOLDER_PHONE]);
    expect(getServiceContactSmsRecipient(stored).phone).toBe(HOLDER_PHONE);
    expect(contactSlotMayLogIn(stored, CALLER_NEW_PHONE)).toBe(false);
    expect(publicServiceContactNamesOf(stored)).toEqual([]);
    expect(KNOWN_CALLER_PHONE_COLS.some((c) => stored[c] === CALLER_NEW_PHONE)).toBe(false);

    // Defense-in-depth: voice-relay findUniqueCustomerByAni AND linkedCustomerAcceptsBackfill exclude unconfirmed auto_linked_sms_slot_phones
    const heldKey = phoneIdentityKey(CALLER_NEW_PHONE);
    const legacyAutoSlotCust = makeCustomer({
      service_contact_phone: CALLER_NEW_PHONE,
      service_preferences: {
        unconsented_slot_phone_keys: [heldKey],
        no_login_slot_phone_keys: [heldKey],
        auto_linked_sms_slot_phones: [{ phone_key: heldKey, at: '2026-12-15T04:00:00Z', source: 'sms_auto_link' }],
      },
    });
    expect(procTest.slotOnlyLinkAllowed(legacyAutoSlotCust, CALLER_NEW_PHONE, {})).toBe(false);
    expect(procTest.linkedCustomerAcceptsBackfill(legacyAutoSlotCust, CALLER_NEW_PHONE, { first_name: 'Morgan', last_name: 'Brooks' })).toBe(false);
    expect(voiceKnownCallerPhoneClause(CALLER_NEW_PHONE, ['phone']).sql).toContain('auto_linked_sms_slot_phones');

    const makeRelayBuilder = (rows) => {
      const b = {};
      for (const m of ['whereNull', 'where', 'orWhereRaw', 'select', 'limit']) b[m] = jest.fn(() => b);
      b.then = (resolve, reject) => Promise.resolve(rows).then(resolve, reject);
      return b;
    };
    db.mockImplementation(() => makeRelayBuilder([legacyAutoSlotCust]));
    expect(await relayContext.findUniqueCustomerByAni(CALLER_NEW_PHONE)).toBeNull();

    const confirmedCust = {
      ...legacyAutoSlotCust,
      service_preferences: {
        ...legacyAutoSlotCust.service_preferences,
        office_confirmed_slot_phones: [{ phone_key: heldKey, by: 'staff-1', at: '2026-12-15T14:00:00Z', source: 'sms_household_confirm' }],
      },
    };
    db.mockImplementation(() => makeRelayBuilder([confirmedCust]));
    expect(await relayContext.findUniqueCustomerByAni(CALLER_NEW_PHONE)).toMatchObject({
      id: CUST_PROSPECT, tier: 'redacted', matchedColumn: 'service_contact_phone',
    });
  });

  test('GUARD 7: caller phone already held by another customer in ANY column or pending auto_linked_sms_contacts is never linked or written', async () => {
    const cases = [
      ...KNOWN_CALLER_PHONE_COLS.map((col) => ({ label: col, patch: { [col]: CALLER_NEW_PHONE } })),
      { label: 'auto_linked_sms_contacts', patch: { service_preferences: { auto_linked_sms_contacts: [{ phone: CALLER_NEW_PHONE, phone_key: phoneIdentityKey(CALLER_NEW_PHONE), source: crmAddrLink.AUTO_LINK_SOURCE }] } } },
    ];
    for (const c of cases) {
      const target = makeCustomer({ id: CUST_PROSPECT });
      const other = makeCustomer({ id: CUST_OTHER, first_name: 'Taylor', last_name: 'Reed', phone: OTHER_PHONE, address_line1: '8800 Oak Way', ...c.patch });
      const conn = makeFakeConn({ customers: [target, other], call_log: [{ id: CALL_ID, metadata: {} }] });
      const res = await crmAddrLink.runCallCrmAddressLink({
        conn, call: { id: CALL_ID, from_phone: CALLER_NEW_PHONE, metadata: {} },
        extracted: { first_name: 'Morgan', last_name: 'Brooks', address_line1: '2401 Cedar Creek Ln' },
        v2CanonicalExtraction: DEFAULT_V2_OWNER,
        statedAddress: { street_line_1: '2401 Cedar Creek Ln' },
        callerAni: CALLER_NEW_PHONE,
      });
      expect({ label: c.label, linked: res.linked, reason: res.reason }).toEqual({
        label: c.label, linked: false, reason: 'phone_owned_elsewhere',
      });
      expect(conn._state.writes).toEqual([]);
    }
  });

  test('GUARD 8: non-blank phone, email, and secondary_phone are never overwritten; capacity cap (5) refuses link cleanly without stamping', async () => {
    const target = makeCustomer({ phone: HOLDER_PHONE, secondary_phone: '+19415550155', email: 'morgan.brooks@example.test' });
    const conn = makeFakeConn({ customers: [target], call_log: [{ id: CALL_ID, metadata: {} }] });
    const res = await crmAddrLink.runCallCrmAddressLink({
      conn, call: { id: CALL_ID, from_phone: CALLER_NEW_PHONE, metadata: {} },
      extracted: { first_name: 'Morgan', last_name: 'Brooks', email: 'spoofed@example.test', address_line1: '2401 Cedar Creek Ln' },
      v2CanonicalExtraction: DEFAULT_V2_OWNER,
      statedAddress: { street_line_1: '2401 Cedar Creek Ln' },
      callerAni: CALLER_NEW_PHONE,
    });
    expect(res.linked).toBe(true);
    expect(conn._state.customers[0].phone).toBe(HOLDER_PHONE);
    expect(conn._state.customers[0].secondary_phone).toBe('+19415550155');
    expect(conn._state.customers[0].email).toBe('morgan.brooks@example.test');

    // When 5 pending contacts already exist -> refuses link (does NOT stamp call_log or write audit)
    const fullTarget = makeCustomer({
      service_preferences: {
        auto_linked_sms_contacts: [1, 2, 3, 4, 5].map((n) => ({ phone: `+1941555010${n}`, phone_key: `941555010${n}`, source: crmAddrLink.AUTO_LINK_SOURCE })),
      },
    });
    const fullConn = makeFakeConn({ customers: [fullTarget], call_log: [{ id: CALL_ID, metadata: {} }] });
    const fullRes = await crmAddrLink.runCallCrmAddressLink({
      conn: fullConn, call: { id: CALL_ID, from_phone: CALLER_NEW_PHONE, metadata: {} },
      extracted: { first_name: 'Morgan', last_name: 'Brooks', address_line1: '2401 Cedar Creek Ln' },
      v2CanonicalExtraction: DEFAULT_V2_OWNER,
      statedAddress: { street_line_1: '2401 Cedar Creek Ln' },
      callerAni: CALLER_NEW_PHONE,
    });
    expect(fullRes).toEqual({ linked: false, mode: 'true', reason: 'slots_full' });
    expect(fullConn._state.writes).toEqual([]);
  });

  test('GUARD 9: existing primary and secondary_phone precedence stays untouched', async () => {
    for (const col of ['phone', 'secondary_phone']) {
      const target = makeCustomer({ [col]: CALLER_NEW_PHONE });
      const conn = makeFakeConn({ customers: [target], call_log: [{ id: CALL_ID, metadata: {} }] });
      const res = await crmAddrLink.runCallCrmAddressLink({
        conn, call: { id: CALL_ID, from_phone: CALLER_NEW_PHONE, metadata: {} },
        extracted: { first_name: 'Morgan', last_name: 'Brooks', address_line1: '2401 Cedar Creek Ln' },
        v2CanonicalExtraction: DEFAULT_V2_OWNER,
        statedAddress: { street_line_1: '2401 Cedar Creek Ln' },
        callerAni: CALLER_NEW_PHONE,
      });
      expect(res).toMatchObject({ linked: false, reason: 'phone_owned_elsewhere' });
      expect(conn._state.writes).toEqual([]);
    }
  });

  test('GUARD 10: bare street resolved from CRM never mutates extracted and leaves addressesExactlyMatch unchanged', async () => {
    const target = makeCustomer({ address_line1: '2401 Cedar Creek Ln', city: 'Sarasota', zip: '34231' });
    const conn = makeFakeConn({ customers: [target], call_log: [{ id: CALL_ID, metadata: {} }] });
    const extracted = { first_name: 'Morgan', last_name: 'Brooks', address_line1: '2401 Cedar Creek', city: null, zip: null };
    const beforeSnapshot = JSON.stringify(extracted);

    const res = await crmAddrLink.runCallCrmAddressLink({
      conn, call: { id: CALL_ID, from_phone: CALLER_NEW_PHONE, metadata: {} },
      extracted, v2CanonicalExtraction: DEFAULT_V2_OWNER, statedAddress: { street_line_1: '2401 Cedar Creek' }, callerAni: CALLER_NEW_PHONE,
    });
    expect(res.linked).toBe(true);
    expect(JSON.stringify(extracted)).toBe(beforeSnapshot);
    expect(procTest.addressesExactlyMatch(target, { street_line_1: extracted.address_line1, city: extracted.city, postal_code: extracted.zip })).toBe(false);
  });

  test('GUARD 11: multi-city, same-city different-ZIP, and truncated bare-street queries fail closed', async () => {
    // 11a: two cities
    const sarasota = makeCustomer({ id: CUST_PROSPECT, address_line1: '2401 Cedar Creek Ln', city: 'Sarasota', zip: '34231' });
    const bradenton = makeCustomer({ id: CUST_OTHER, first_name: 'Alex', last_name: 'Vance', phone: OTHER_PHONE, address_line1: '2401 Cedar Creek Ln', city: 'Bradenton', zip: '34208' });
    const connCity = makeFakeConn({ customers: [sarasota, bradenton], call_log: [{ id: CALL_ID, metadata: {} }] });
    expect(await crmAddrLink.runCallCrmAddressLink({
      conn: connCity, call: { id: CALL_ID, from_phone: CALLER_NEW_PHONE, metadata: {} },
      extracted: { first_name: 'Morgan', last_name: 'Brooks', address_line1: '2401 Cedar Creek' },
      v2CanonicalExtraction: DEFAULT_V2_OWNER,
      statedAddress: { street_line_1: '2401 Cedar Creek' }, callerAni: CALLER_NEW_PHONE,
    })).toEqual({ linked: false, mode: 'true', reason: 'ambiguous_crm_city' });

    // 11b: SAME city, DIFFERENT ZIPs -> fails closed!
    const sarasota2 = makeCustomer({ id: CUST_OTHER, first_name: 'Alex', last_name: 'Vance', phone: OTHER_PHONE, address_line1: '2401 Cedar Creek Ln', city: 'Sarasota', zip: '34240' });
    const connZip = makeFakeConn({ customers: [sarasota, sarasota2], call_log: [{ id: CALL_ID, metadata: {} }] });
    expect(await crmAddrLink.runCallCrmAddressLink({
      conn: connZip, call: { id: CALL_ID, from_phone: CALLER_NEW_PHONE, metadata: {} },
      extracted: { first_name: 'Morgan', last_name: 'Brooks', address_line1: '2401 Cedar Creek' },
      v2CanonicalExtraction: DEFAULT_V2_OWNER,
      statedAddress: { street_line_1: '2401 Cedar Creek' }, callerAni: CALLER_NEW_PHONE,
    })).toEqual({ linked: false, mode: 'true', reason: 'ambiguous_crm_city' });

    // 11c: query truncation AND multi-address partial ambiguity fail closed
    expect(crmAddrLink._test.isBareStreetAmbiguousInCrm({ street_line_1: '2401 Cedar Creek' }, [sarasota], true)).toBe(true);
    expect(crmAddrLink.decideCrmAddressLink({
      candidates: [{ ...sarasota, isLowStakesProspect: true, isLiveCustomer: true }],
      ambiguousBareStreetCities: [{ index: 1, truncated: false }],
      caller: { first_name: 'Morgan', last_name: 'Brooks' },
      v2Extraction: DEFAULT_V2_OWNER,
      callerPhone: CALLER_NEW_PHONE,
    })).toEqual({ action: 'skip', reason: 'ambiguous_crm_city' });
    // 11d: stored CRM address with a unit requires matching stated unit (missing spoken unit fails closed)
    const unitCust = makeCustomer({ id: CUST_PROSPECT, address_line1: '2401 Cedar Creek Ln', address_line2: 'Apt 4B', city: 'Sarasota', zip: '34231' });
    const connNoUnit = makeFakeConn({ customers: [unitCust], call_log: [{ id: CALL_ID, metadata: {} }] });
    expect(await crmAddrLink.runCallCrmAddressLink({
      conn: connNoUnit, call: { id: CALL_ID, from_phone: CALLER_NEW_PHONE, metadata: {} },
      extracted: { first_name: 'Morgan', last_name: 'Brooks', address_line1: '2401 Cedar Creek Ln' },
      v2CanonicalExtraction: DEFAULT_V2_OWNER,
      statedAddress: { street_line_1: '2401 Cedar Creek Ln', city: 'Sarasota', postal_code: '34231' },
      callerAni: CALLER_NEW_PHONE,
    })).toEqual({ linked: false, mode: 'true', reason: 'no_crm_address_match' });

    // With matching spoken unit -> succeeds
    const connWithUnit = makeFakeConn({ customers: [unitCust], call_log: [{ id: CALL_ID, metadata: {} }] });
    expect(await crmAddrLink.runCallCrmAddressLink({
      conn: connWithUnit, call: { id: CALL_ID, from_phone: CALLER_NEW_PHONE, metadata: {} },
      extracted: { first_name: 'Morgan', last_name: 'Brooks', address_line1: '2401 Cedar Creek Ln' },
      v2CanonicalExtraction: DEFAULT_V2_OWNER,
      statedAddress: { street_line_1: '2401 Cedar Creek Ln', street_line_2: '#4B', city: 'Sarasota', postal_code: '34231' },
      callerAni: CALLER_NEW_PHONE,
    })).toMatchObject({ linked: true, customerId: CUST_PROSPECT });
  });

  test('GUARD 12: gate off (default) and shadow modes perform ZERO DB writes', async () => {
    const target = makeCustomer();
    const baseCall = { id: CALL_ID, from_phone: CALLER_NEW_PHONE, metadata: {} };
    const input = (conn) => ({
      conn, call: baseCall,
      extracted: { first_name: 'Morgan', last_name: 'Brooks', address_line1: '2401 Cedar Creek Ln' },
      v2CanonicalExtraction: DEFAULT_V2_OWNER,
      statedAddress: { street_line_1: '2401 Cedar Creek Ln' },
      callerAni: CALLER_NEW_PHONE,
    });

    delete process.env.GATE_CALL_CRM_ADDRESS_LINK;
    expect(featureGates.callCrmAddressLinkMode()).toBe('off');
    const connOff = makeFakeConn({ customers: [target], call_log: [baseCall] });
    expect(await crmAddrLink.runCallCrmAddressLink(input(connOff))).toEqual({ linked: false, mode: 'off', reason: 'gate_off' });
    expect(connOff._state.writes).toEqual([]);

    process.env.GATE_CALL_CRM_ADDRESS_LINK = 'shadow';
    expect(featureGates.callCrmAddressLinkMode()).toBe('shadow');
    const connShadow = makeFakeConn({ customers: [target], call_log: [baseCall] });
    expect(await crmAddrLink.runCallCrmAddressLink(input(connShadow))).toMatchObject({
      linked: false, mode: 'shadow', wouldLink: true, customerId: CUST_PROSPECT, tier: 'strong_full_name',
    });
    expect(connShadow._state.writes).toEqual([]);
    expect(connShadow._state.audit_log).toEqual([]);
  });

  test('GUARD 13: reprocessing is idempotent (single contact, single audit row) and lost claim/staff override inside transaction leaves ZERO customer writes', async () => {
    const target = makeCustomer();
    const call = { id: CALL_ID, from_phone: CALLER_NEW_PHONE, processing_token: 'tok-1', metadata: {} };
    const conn = makeFakeConn({ customers: [target], call_log: [call] });
    const args = {
      conn, call, procToken: 'tok-1',
      extracted: { first_name: 'Morgan', last_name: 'Brooks', address_line1: '2401 Cedar Creek Ln' },
      v2CanonicalExtraction: DEFAULT_V2_OWNER,
      statedAddress: { street_line_1: '2401 Cedar Creek Ln' }, callerAni: CALLER_NEW_PHONE,
    };

    const first = await crmAddrLink.runCallCrmAddressLink(args);
    expect(first).toMatchObject({ linked: true, customerId: CUST_PROSPECT, slotStatus: 'written' });
    expect(conn._state.call_log[0].customer_id).toBe(CUST_PROSPECT);
    expect(conn._state.audit_log).toHaveLength(1);
    expect(conn._state.customers[0].service_preferences.auto_linked_sms_contacts).toHaveLength(1);

    // Second pass with stale in-memory call -> single contact, single audit row
    const second = await crmAddrLink.runCallCrmAddressLink(args);
    expect(second).toMatchObject({ linked: true, customerId: CUST_PROSPECT, slotStatus: 'already_held_on_target' });
    expect(conn._state.audit_log).toHaveLength(1);
    expect(conn._state.customers[0].service_preferences.auto_linked_sms_contacts).toHaveLength(1);

    // Lost processing claim or staff override -> returns claimLost:true with ZERO customer/audit writes
    const overrideConn = makeFakeConn({
      customers: [makeCustomer()],
      call_log: [{ id: CALL_ID, processing_token: 'tok-other', metadata: {} }],
    });
    const lostRes = await crmAddrLink.runCallCrmAddressLink({
      conn: overrideConn, call, procToken: 'tok-1',
      extracted: { first_name: 'Morgan', last_name: 'Brooks', address_line1: '2401 Cedar Creek Ln' },
      v2CanonicalExtraction: DEFAULT_V2_OWNER,
      statedAddress: { street_line_1: '2401 Cedar Creek Ln' }, callerAni: CALLER_NEW_PHONE,
    });
    expect(lostRes).toEqual({ linked: false, mode: 'true', claimLost: true, reason: 'claim_lost' });
    expect(overrideConn._state.writes).toEqual([]);

    // Operator closed family-account card ("New customer") -> never auto-links
    const humanClosedConn = makeFakeConn({
      customers: [makeCustomer()],
      call_log: [call],
      triage_items: [{ id: 't-1', call_log_id: CALL_ID, reason_code: 'family_account_candidates', status: 'resolved', resolution_source: 'human' }],
    });
    expect(await crmAddrLink.runCallCrmAddressLink({
      conn: humanClosedConn, call, procToken: 'tok-1',
      extracted: { first_name: 'Morgan', last_name: 'Brooks', address_line1: '2401 Cedar Creek Ln' },
      v2CanonicalExtraction: DEFAULT_V2_OWNER,
      statedAddress: { street_line_1: '2401 Cedar Creek Ln' }, callerAni: CALLER_NEW_PHONE,
    })).toEqual({ linked: false, mode: 'true', reason: 'operator_closed_card' });
    expect(humanClosedConn._state.writes).toEqual([]);

    // Concurrent membership change before commit -> in-transaction revalidation aborts with ZERO writes
    const raceConn = makeFakeConn({ customers: [makeCustomer()], call_log: [call] });
    const origTrx = raceConn.transaction;
    raceConn.transaction = async (fn) => {
      raceConn._state.customers[0].waveguard_tier = 'Gold';
      return origTrx(fn);
    };
    expect(await crmAddrLink.runCallCrmAddressLink({
      conn: raceConn, call, procToken: 'tok-1',
      extracted: { first_name: 'Morgan', last_name: null, address_line1: '2401 Cedar Creek Ln' },
      v2CanonicalExtraction: DEFAULT_V2_OWNER,
      statedAddress: { street_line_1: '2401 Cedar Creek Ln' }, callerAni: CALLER_NEW_PHONE,
    })).toEqual({ linked: false, mode: 'true', reason: 'first_name_only_high_stakes_target' });
    expect(raceConn._state.writes).toEqual([]);
  });

  test('GUARD 14: multi-property fallback is gated behind callCrmAddressLinkLive and persisted metadata stays recognized on retries', async () => {
    const liveCust = makeCustomer({
      id: CUST_PM, first_name: 'Jordan', last_name: 'Vale', pipeline_stage: 'active_customer',
      address_line1: '900 Primary Blvd', city: 'Sarasota', zip: '34231',
    });
    const makePropsConn = () => makeFakeConn({
      customers: [liveCust],
      customer_properties: [{ customer_id: CUST_PM, address_line1: '2405 Cedar Creek Ln', city: 'Sarasota', zip: '34231', active: true }],
    });
    const lookupArgs = (conn) => ({
      call: { id: CALL_ID, from_phone: CALLER_NEW_PHONE, customer_id: null, metadata: {} },
      extracted: { first_name: 'Sam', last_name: 'Vale', is_voicemail: false },
      v2CanonicalExtraction: { call_nature: 'existing_customer_service', caller: { relationship_to_property: 'spouse_partner' } },
      statedAddress: { street_line_1: '2405 Cedar Creek Ln', city: 'Sarasota', postal_code: '34231' },
      phone: CALLER_NEW_PHONE, conn,
    });
    // Gate off/shadow -> property-only lookup does not change existing behavior
    delete process.env.GATE_CALL_CRM_ADDRESS_LINK;
    expect(await matchStatedAddressAccounts(lookupArgs(makePropsConn()))).toBeNull();
    process.env.GATE_CALL_CRM_ADDRESS_LINK = 'shadow';
    expect(await matchStatedAddressAccounts(lookupArgs(makePropsConn()))).toBeNull();
    // Gate live -> property-only lookup resolves multi-property account
    process.env.GATE_CALL_CRM_ADDRESS_LINK = 'true';
    const match = await matchStatedAddressAccounts(lookupArgs(makePropsConn()));
    expect(match).toBeTruthy();
    expect(match.candidates[0].id).toBe(CUST_PM);

    // Persisted provenance stays active on retries AND after customer merges (repointed customer_id) until customer_link_override
    const persistedCall = { metadata: { crm_address_link: { linked: true, customer_id: CUST_PM } } };
    expect(crmAddrLink.isCallLinkedByCrmAddress(persistedCall, CUST_PM, false)).toBe(true);
    expect(crmAddrLink.isCallLinkedByCrmAddress(persistedCall, CUST_OTHER, false)).toBe(true);
    expect(crmAddrLink.isCallLinkedByCrmAddress({ metadata: { ...persistedCall.metadata, customer_link_override: { customer_id: CUST_OTHER } } }, CUST_OTHER, false)).toBe(false);
    expect(crmAddrLink.isCallLinkedByCrmAddress({ metadata: {} }, CUST_PM, true)).toBe(true);
    expect(featureGates.callCrmAddressLinkShadow({ GATE_CALL_CRM_ADDRESS_LINK: 'shadow' })).toBe(true);
    expect(featureGates.callCrmAddressLinkLive({ GATE_CALL_CRM_ADDRESS_LINK: 'true' })).toBe(true);
  });

  test('GUARD 15: pending CRM address links block automatic estimate emails AND staff Confirm preserves pending tenant role', async () => {
    // 15a: callExtractionBlocksSend holds pending CRM address-linked calls in manual review
    const blockReason = callExtractionBlocksSend({
      id: CALL_ID,
      customer_id: CUST_PROSPECT,
      metadata: { crm_address_link: { linked: true, customer_id: CUST_PROSPECT } },
    });
    expect(blockReason).toBe('pending_crm_address_link');

    // Once staff override/confirm the call link, the pending hold clears
    expect(callExtractionBlocksSend({
      id: CALL_ID,
      customer_id: CUST_PROSPECT,
      metadata: {
        crm_address_link: { linked: true, customer_id: CUST_PROSPECT },
        customer_link_override: { customer_id: CUST_PROSPECT },
      },
    })).toBeNull();

    // 15b: Confirming a pending tenant contact (with no explicit role param) preserves role='tenant'
    const tenantCust = makeCustomer({
      id: CUST_PROSPECT,
      service_preferences: {
        auto_linked_sms_contacts: [{
          phone: CALLER_NEW_PHONE, phone_key: phoneIdentityKey(CALLER_NEW_PHONE),
          name: 'Casey Patel', role: 'tenant', source: crmAddrLink.AUTO_LINK_SOURCE,
        }],
      },
    });
    const confirmConn = makeFakeConn({ customers: [tenantCust] });
    const confirmed = await operatorLinkHouseholdContact(confirmConn, {
      action: 'confirm', phone: CALLER_NEW_PHONE, customerId: CUST_PROSPECT, contactName: 'Casey Patel', actorId: 'staff-1',
    });
    expect(confirmed).toMatchObject({ ok: true, status: 200, role: 'tenant' });
  });

  test('GUARD 16: call-origin pending contacts are visible to household SMS readers and cold-text suppression under GATE_CALL_CRM_ADDRESS_LINK alone while SMS-origin entries stay gated', async () => {
    const prevSmsGate = process.env.GATE_SMS_HOUSEHOLD_AUTO_LINK;
    const smsPhone = '+19415550177';
    const cust = makeCustomer({
      id: CUST_PROSPECT,
      service_preferences: {
        auto_linked_sms_contacts: [
          { phone: CALLER_NEW_PHONE, phone_key: phoneIdentityKey(CALLER_NEW_PHONE), name: 'Morgan Brooks', role: 'other', source: crmAddrLink.AUTO_LINK_SOURCE },
          { phone: smsPhone, phone_key: phoneIdentityKey(smsPhone), name: 'Jordan Brooks', role: 'family_member', source: 'sms_auto_link' },
        ],
      },
    });
    const conn = makeFakeConn({ customers: [cust] });
    try {
      // Only GATE_CALL_CRM_ADDRESS_LINK=true -> call-origin visible, sms-origin hidden
      process.env.GATE_CALL_CRM_ADDRESS_LINK = 'true';
      delete process.env.GATE_SMS_HOUSEHOLD_AUTO_LINK;
      expect(await resolveSavedHouseholdSmsContact(conn, CALLER_NEW_PHONE)).toMatchObject({
        customerId: CUST_PROSPECT, slotKind: 'auto_linked_sms', slotRole: 'other', autoLinked: true,
      });
      expect(await resolveSavedHouseholdSmsContact(conn, smsPhone)).toBeNull();
      expect(await listUniqueHouseholdPhonesForCustomer(conn, CUST_PROSPECT)).toEqual([CALLER_NEW_PHONE]);
      expect(await hasAutoLinkedSmsContact(conn, CALLER_NEW_PHONE)).toBe(true);
      expect(await hasAutoLinkedSmsContact(conn, smsPhone)).toBe(false);

      // Only GATE_SMS_HOUSEHOLD_AUTO_LINK=true -> sms-origin visible, call-origin hidden
      delete process.env.GATE_CALL_CRM_ADDRESS_LINK;
      process.env.GATE_SMS_HOUSEHOLD_AUTO_LINK = 'true';
      expect(await resolveSavedHouseholdSmsContact(conn, smsPhone)).toMatchObject({
        customerId: CUST_PROSPECT, slotKind: 'auto_linked_sms', slotRole: 'family_member', autoLinked: true,
      });
      expect(await resolveSavedHouseholdSmsContact(conn, CALLER_NEW_PHONE)).toBeNull();
      expect(await listUniqueHouseholdPhonesForCustomer(conn, CUST_PROSPECT)).toEqual([smsPhone]);
      expect(await hasAutoLinkedSmsContact(conn, smsPhone)).toBe(true);
      expect(await hasAutoLinkedSmsContact(conn, CALLER_NEW_PHONE)).toBe(false);

      // Both gates off or shadow -> both hidden
      process.env.GATE_CALL_CRM_ADDRESS_LINK = 'shadow';
      process.env.GATE_SMS_HOUSEHOLD_AUTO_LINK = 'shadow';
      expect(await resolveSavedHouseholdSmsContact(conn, CALLER_NEW_PHONE)).toBeNull();
      expect(await resolveSavedHouseholdSmsContact(conn, smsPhone)).toBeNull();
      expect(await listUniqueHouseholdPhonesForCustomer(conn, CUST_PROSPECT)).toEqual([]);
      expect(await hasAutoLinkedSmsContact(conn, CALLER_NEW_PHONE)).toBe(false);
      expect(await hasAutoLinkedSmsContact(conn, smsPhone)).toBe(false);
    } finally {
      if (prevSmsGate === undefined) delete process.env.GATE_SMS_HOUSEHOLD_AUTO_LINK;
      else process.env.GATE_SMS_HOUSEHOLD_AUTO_LINK = prevSmsGate;
    }
  });

  test('GUARD 17: fileSkippedBookingCard files auto_booking_skipped_after_approval for pending_crm_address_link independently of V2 routing mode', async () => {
    const insertedCards = [];
    const trx = (table) => {
      if (table === 'call_log') {
        return { where: () => ({ forUpdate: () => ({ first: async () => ({ id: CALL_ID }) }) }) };
      }
      if (table === 'triage_items') {
        return {
          insert: (row) => {
            insertedCards.push(row);
            return { onConflict: () => ({ merge: async () => 1 }) };
          },
        };
      }
      return { where: () => ({ first: async () => null }) };
    };
    trx.raw = (sql) => sql;
    db.transaction = async (fn) => fn(trx);
    db.raw = (sql) => sql;

    const bridgeNeedsConfirmation = [];
    await procTest.fileSkippedBookingCard({
      call: { id: CALL_ID },
      procToken: 'tok-1',
      customerId: CUST_PROSPECT,
      extraction: undefined,
      skippedReason: 'pending_crm_address_link',
      preferredDateTime: '2026-12-16T10:00:00',
      serviceType: 'One-Time Pest Control Service',
      bridgeNeedsConfirmation,
      callSid: 'CA-test-17',
    });
    expect(insertedCards).toHaveLength(1);
    expect(insertedCards[0]).toMatchObject({
      call_log_id: CALL_ID,
      reason_code: 'auto_booking_skipped_after_approval',
    });
    const payload = typeof insertedCards[0].payload === 'string'
      ? JSON.parse(insertedCards[0].payload)
      : insertedCards[0].payload;
    expect(payload).toMatchObject({
      skipped_reason: 'pending_crm_address_link',
      preferred_date_time: '2026-12-16T10:00:00',
      service: 'One-Time Pest Control Service',
      dispute_customer_id: CUST_PROSPECT,
    });
    expect(bridgeNeedsConfirmation).toContain('auto_booking_skipped_after_approval');
  });

  test('GUARD 18: typed building/unit separation, V2-required fail-closed, spam_solicitation/robocall veto, tenant role preservation + upgrade, and pending-link enrichment/booking-card isolation', async () => {
    // 18a: Typed building/unit separation — Bldg 1 Apt 23 !== Bldg 12 Apt 3 !== Apt 123
    const bldgCust = makeCustomer({ address_line1: '2401 Cedar Creek Ln', address_line2: 'Bldg 1 Apt 23' });
    for (const badUnit of ['Bldg 12 Apt 3', 'Apt 123']) {
      const conn = makeFakeConn({ customers: [bldgCust], call_log: [{ id: CALL_ID, metadata: {} }] });
      expect(await crmAddrLink.runCallCrmAddressLink({
        conn, call: { id: CALL_ID, from_phone: CALLER_NEW_PHONE, metadata: {} },
        extracted: { first_name: 'Morgan', last_name: 'Brooks', address_line1: '2401 Cedar Creek Ln' },
        v2CanonicalExtraction: DEFAULT_V2_OWNER,
        statedAddress: { street_line_1: '2401 Cedar Creek Ln', street_line_2: badUnit, city: 'Sarasota', postal_code: '34231' },
        callerAni: CALLER_NEW_PHONE,
      })).toEqual({ linked: false, mode: 'true', reason: 'no_crm_address_match' });
    }

    // 18b: Missing V2 extraction fails closed; spam_solicitation & robocall are rejected
    const candidate = { ...makeCustomer(), isLowStakesProspect: true, isLiveCustomer: true };
    expect(crmAddrLink.decideCrmAddressLink({
      candidates: [candidate], caller: { first_name: 'Morgan', last_name: 'Brooks' },
      v2Extraction: null, callerPhone: CALLER_NEW_PHONE,
    })).toEqual({ action: 'skip', reason: 'missing_v2_extraction' });
    for (const nature of ['spam_solicitation', 'robocall', 'silent_or_noise']) {
      expect(crmAddrLink.decideCrmAddressLink({
        candidates: [candidate], caller: { first_name: 'Morgan', last_name: 'Brooks' },
        v2Extraction: { call_nature: nature, caller: { relationship_to_property: 'owner' } },
        callerPhone: CALLER_NEW_PHONE,
      })).toEqual({ action: 'skip', reason: 'non_customer_nature' });
    }

    // 18c: Explicit tenant role preserved on name-matched tier AND upgraded when reusing an existing pending contact
    expect(crmAddrLink.decideCrmAddressLink({
      candidates: [candidate], caller: { first_name: 'Morgan', last_name: 'Brooks' },
      v2Extraction: { call_nature: 'existing_customer_service', caller: { relationship_to_property: 'tenant' } },
      callerPhone: CALLER_NEW_PHONE,
    })).toMatchObject({ action: 'link', tier: 'strong_full_name', slotRole: 'tenant' });
    const upgraded = crmAddrLink._test.buildPendingCallContactPrefs(
      { auto_linked_sms_contacts: [{ phone: CALLER_NEW_PHONE, phone_key: phoneIdentityKey(CALLER_NEW_PHONE), name: 'Morgan Brooks', role: 'other', source: crmAddrLink.AUTO_LINK_SOURCE }] },
      { e164: CALLER_NEW_PHONE, key: phoneIdentityKey(CALLER_NEW_PHONE), extracted: { first_name: 'Morgan', last_name: 'Brooks' }, decision: { slotRole: 'tenant', tier: 'strong_full_name' }, callId: CALL_ID },
    );
    expect(upgraded.status).toBe('upgraded_tenant_role');
    expect(upgraded.prefs.auto_linked_sms_contacts[0].role).toBe('tenant');

    // 18d: resolvePendingCrmLinkState withholds verifiedCustomerId (blocking enrichment/reschedule/backfill) and files skipped booking card even when v2RoutingBlocked is true
    const pendingState = crmAddrLink.resolvePendingCrmLinkState({
      call: { metadata: { crm_address_link: { linked: true, customer_id: CUST_PROSPECT } } },
      customerId: CUST_PROSPECT,
      linkedThisPass: false,
      callerPhoneUnverified: false,
      callSecondaryContacts: [{ name: 'Alt', phone: '+19415550177' }],
    });
    expect(pendingState.pending).toBe(true);
    expect(pendingState.verifiedCustomerId).toBeNull();
    expect(pendingState.callerPhoneUnverified).toBe(true);
    expect(pendingState.callSecondaryContacts).toEqual([]);
    expect(pendingState.verifiedProcToken('tok-1')).toBeNull();
    expect(pendingState.shouldFileSkippedBookingCard()).toBe(true);
  });
});
