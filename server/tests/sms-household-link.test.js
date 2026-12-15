'use strict';

const {
  resolveSavedHouseholdSmsContact,
  resolveSavedHouseholdSmsContactsBatch,
  listUniqueHouseholdPhonesForCustomer,
  matchHouseholdAccountFromSmsText,
  autoLinkSmsHouseholdContact,
  resolveOrAutoLinkHouseholdForInbound,
  hasAutoLinkedSmsContact,
  _private,
} = require('../services/sms-household-link');

const CUST_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CUST_ID = '22222222-2222-4222-8222-222222222222';
const HOLDER_PHONE = '+19415550101';
const HOUSEHOLD_PHONE = '+19415550142';
const SECOND_HH_PHONE = '+19415550163';
const ALT_PHONE = '+19415550188';

function makeCustomer(overrides = {}) {
  return {
    id: CUST_ID,
    first_name: 'Alex',
    last_name: 'Rivera',
    phone: HOLDER_PHONE,
    secondary_phone: null,
    secondary_contact_name: null,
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
    address_line1: '742 Pine Harbor Loop',
    address_line2: null,
    city: 'Sarasota',
    zip: '34202',
    active: true,
    pipeline_stage: 'active_customer',
    deleted_at: null,
    ...overrides,
  };
}

function makeFakeDb({ customers = [], leads = [], smsLog = [], tenantKeys = [] } = {}) {
  const state = {
    customers: customers.map((c) => ({ ...c })),
    leads: leads.map((l) => ({ ...l })),
    sms_log: smsLog.map((s) => ({ ...s })),
    tenantKeys: [...tenantKeys],
    activity_log: [],
    advisoryLocks: [],
    queryCount: 0,
  };
  const digits = (v) => String(v || '').replace(/\D/g, '');
  const buildQuery = (table) => {
    let rows = [...(state[table] || [])];
    const q = {
      select() { return q; },
      forUpdate() { return q; },
      orderBy() { return q; },
      where(arg1, arg2, arg3) {
        if (typeof arg1 === 'function') {
          let orPredicates = null;
          const sub = {
            whereNull(col) {
              const key = col.split('.').pop();
              orPredicates = [(r) => r[key] == null];
              return sub;
            },
            orWhere(col, op, val) {
              const key = col.split('.').pop();
              if (String(op).toLowerCase() === 'not like') {
                const prefix = String(val || '').replace(/\\_/g, '_').replace(/%$/, '');
                orPredicates.push((r) => !String(r[key] || '').startsWith(prefix));
              }
              return sub;
            },
            orWhereNot(col, val) {
              const key = col.split('.').pop();
              orPredicates.push((r) => r[key] !== val);
              return sub;
            },
          };
          arg1.call(sub, sub);
          if (orPredicates) rows = rows.filter((r) => orPredicates.some((p) => p(r)));
          return q;
        }
        if (arg1 && typeof arg1 === 'object') {
          rows = rows.filter((r) => Object.entries(arg1).every(([k, v]) => r[k] === v));
          return q;
        }
        if (arg3 !== undefined) {
          rows = rows.filter((r) => (arg2 === '>=' ? r[arg1] >= arg3 : r[arg1] === arg3));
          return q;
        }
        rows = rows.filter((r) => r[arg1] === arg2);
        return q;
      },
      whereIn(col, vals) { rows = rows.filter((r) => vals.includes(r[col])); return q; },
      whereNull(col) { rows = rows.filter((r) => r[col] == null); return q; },
      whereRaw(sql, bindings = []) {
        state.queryCount += 1;
        if (/~ \?/.test(sql)) {
          const regexes = bindings.map((p) => new RegExp(String(p), 'i'));
          rows = rows.filter((r) => regexes.some((re) => re.test(String(r.address_line1 || ''))));
          return q;
        }
        if (/LIKE \?/i.test(sql)) {
          const prefixes = bindings.map((p) => String(p).replace(/%$/, '').toLowerCase());
          rows = rows.filter((r) => {
            const addr = String(r.address_line1 || '').trim().toLowerCase();
            return prefixes.some((p) => addr.startsWith(p));
          });
          return q;
        }
        if (/auto_linked_sms_slot_phones/i.test(sql) && /IN \(/i.test(sql)) {
          const wanted = new Set(bindings.flat().map((b) => String(b)));
          const key10 = String(bindings[bindings.length - 1] || '');
          rows = rows.filter((r) => {
            const direct = [r.phone, r.secondary_phone].some((p) => wanted.has(digits(p)));
            if (direct) return true;
            const slotHit = [r.service_contact_phone, r.service_contact2_phone, r.service_contact3_phone]
              .some((p) => wanted.has(digits(p)));
            if (!slotHit) return false;
            const prefs = typeof r.service_preferences === 'string'
              ? JSON.parse(r.service_preferences || '{}') : (r.service_preferences || {});
            const auto = Array.isArray(prefs.auto_linked_sms_slot_phones)
              && prefs.auto_linked_sms_slot_phones.some((e) => e && e.phone_key === key10);
            const conf = Array.isArray(prefs.office_confirmed_slot_phones)
              && prefs.office_confirmed_slot_phones.some((e) => e && e.phone_key === key10 && e.by && e.at);
            return !(auto && !conf);
          });
          return q;
        }
        if (/spam_verdict/i.test(sql)) {
          rows = rows.filter((r) => String(r.metadata?.spam_verdict?.enforced || 'false') !== 'true');
          return q;
        }
        if (/regexp_replace/i.test(sql)) {
          const wanted = new Set(bindings.flat().map((b) => String(b)));
          const includesAutoJson = /auto_linked_sms_contacts/i.test(sql);
          rows = rows.filter((r) => {
            if (table === 'customers') {
              const prefs = typeof r.service_preferences === 'string'
                ? JSON.parse(r.service_preferences || '{}') : (r.service_preferences || {});
              const autoPhones = includesAutoJson
                ? (Array.isArray(prefs.auto_linked_sms_contacts) ? prefs.auto_linked_sms_contacts : []).map((e) => e && (e.phone_key || e.phone))
                : [];
              const cols = [
                r.phone, r.secondary_phone, r.service_contact_phone,
                r.service_contact2_phone, r.service_contact3_phone, ...autoPhones,
              ];
              return cols.some((p) => wanted.has(digits(p)));
            }
            const cols = /to_phone/i.test(sql) ? [r.to_phone] : [r.phone, r.from_phone];
            return cols.some((p) => wanted.has(digits(p)));
          });
        }
        return q;
      },
      limit(n) { rows = rows.slice(0, n); return q; },
      first() { return Promise.resolve(rows[0] || undefined); },
      insert(rec) { state[table].push({ ...rec }); return Promise.resolve([1]); },
      update(patch) {
        for (const r of rows) {
          Object.assign(r, patch);
          if (typeof r.service_preferences === 'string') r.service_preferences = JSON.parse(r.service_preferences);
        }
        return Promise.resolve(rows.length);
      },
      then(resolve, reject) { return Promise.resolve(rows).then(resolve, reject); },
      catch(reject) { return Promise.resolve(rows).catch(reject); },
    };
    return q;
  };
  const fn = (table) => buildQuery(table);
  fn.fn = { now: () => '2026-12-14T22:00:00Z' };
  fn.raw = (sql, bindings) => {
    if (/pg_advisory_xact_lock/i.test(sql)) state.advisoryLocks.push({ sql, bindings });
    if (/customer_reminder_contacts|visit_text_recipients/i.test(sql)) {
      return Promise.resolve({ rows: state.tenantKeys.map((phone_key) => ({ phone_key })) });
    }
    return Promise.resolve({ rows: [] });
  };
  fn.transaction = async (cb) => cb(fn);
  fn._state = state;
  return fn;
}

describe('sms-household-link Part 1: saved household attribution (display-only)', () => {
  test('resolves single-owner service_contact spouse/partner and secondary_phone without inaccurate visitTextsEnabled', async () => {
    const db = makeFakeDb({
      customers: [makeCustomer({
        service_contact_name: 'Jordan Rivera',
        service_contact_phone: HOUSEHOLD_PHONE,
        service_contact_role: 'spouse_partner',
      })],
    });
    const res = await resolveSavedHouseholdSmsContact(db, HOUSEHOLD_PHONE);
    expect(res).toMatchObject({
      customerId: CUST_ID,
      customerName: 'Alex Rivera',
      contactName: 'Jordan Rivera',
      slotKind: 'service_contact',
      slotRole: 'spouse_partner',
      autoLinked: false,
      displayLabel: 'Jordan Rivera (Alex Rivera)',
    });
    expect(res.visitTextsEnabled).toBeUndefined();

    const dbSec = makeFakeDb({
      customers: [makeCustomer({ secondary_phone: HOUSEHOLD_PHONE, secondary_contact_name: 'Sam Rivera' })],
    });
    expect(await resolveSavedHouseholdSmsContact(dbSec, HOUSEHOLD_PHONE)).toMatchObject({
      customerId: CUST_ID,
      slotKind: 'secondary_phone',
      displayLabel: 'Sam Rivera (Alex Rivera)',
    });
  });

  test('GUARD: international senders never collide with US 10-digit household numbers', async () => {
    const db = makeFakeDb({
      customers: [makeCustomer({
        service_contact_name: 'Jordan Rivera',
        service_contact_phone: '+19415550142',
        service_contact_role: 'spouse_partner',
      })],
    });
    // UK number sharing the last 10 digits must NOT attribute to the US household.
    expect(await resolveSavedHouseholdSmsContact(db, '+449415550142')).toBeNull();
  });

  test('GUARD: secondary_phone also listed in an agent-role slot is excluded consistently from attribution AND history', async () => {
    const db = makeFakeDb({
      customers: [makeCustomer({
        secondary_phone: HOUSEHOLD_PHONE,
        secondary_contact_name: 'Morgan Lee',
        service_contact_name: 'Morgan Lee',
        service_contact_phone: HOUSEHOLD_PHONE,
        service_contact_role: 'real_estate_agent',
      })],
    });
    expect(await resolveSavedHouseholdSmsContact(db, HOUSEHOLD_PHONE)).toBeNull();
    expect(await listUniqueHouseholdPhonesForCustomer(db, CUST_ID)).toEqual([]);
  });

  test('skips primary phone owners and shared multi-customer phones, and batches inbox lookups into 1 SQL query', async () => {
    const db = makeFakeDb({
      customers: [
        makeCustomer({
          id: CUST_ID,
          service_contact_name: 'Jordan Rivera',
          service_contact_phone: HOUSEHOLD_PHONE,
          service_contact_role: 'spouse_partner',
          service_contact2_name: 'Casey Rivera',
          service_contact2_phone: SECOND_HH_PHONE,
          service_contact2_role: 'family_member',
          service_contact3_phone: '+19415550122',
          service_contact3_role: 'family_member',
        }),
        makeCustomer({ id: OTHER_CUST_ID, phone: ALT_PHONE, service_contact_phone: '+19415550122' }),
      ],
    });
    const batch = await resolveSavedHouseholdSmsContactsBatch(db, [HOUSEHOLD_PHONE, SECOND_HH_PHONE, '+19415550122', HOLDER_PHONE]);
    expect(db._state.queryCount).toBe(1);
    expect(batch.get('9415550142')?.displayLabel).toBe('Jordan Rivera (Alex Rivera)');
    expect(batch.get('9415550163')?.displayLabel).toBe('Casey Rivera (Alex Rivera)');
    expect(batch.has('9415550122')).toBe(false);
    expect(batch.has('9415550101')).toBe(false);

    // Mixed batch with an invalid/short phone key must skip keys that have no phoneMatchDigits variants.
    const dbMixed = makeFakeDb({
      customers: [
        makeCustomer({ id: CUST_ID, service_contact_phone: HOUSEHOLD_PHONE, service_contact2_phone: '12345' }),
        makeCustomer({ id: OTHER_CUST_ID, phone: ALT_PHONE, service_contact_phone: '12345' }),
      ],
    });
    const mixedBatch = await resolveSavedHouseholdSmsContactsBatch(dbMixed, [HOUSEHOLD_PHONE, '12345']);
    expect(mixedBatch.has('9415550142')).toBe(true);
    expect(mixedBatch.has('12345')).toBe(false);

    expect(await listUniqueHouseholdPhonesForCustomer(db, CUST_ID)).toEqual([HOUSEHOLD_PHONE, SECOND_HH_PHONE]);
  });

  test('formatHouseholdDisplayLabel handles missing and matching names', () => {
    expect(_private.formatHouseholdDisplayLabel('Jordan Rivera', 'Alex Rivera')).toBe('Jordan Rivera (Alex Rivera)');
    expect(_private.formatHouseholdDisplayLabel('Alex Rivera', 'Alex Rivera')).toBe('Alex Rivera (Household)');
    expect(_private.formatHouseholdDisplayLabel('', 'Alex Rivera')).toBe('Alex Rivera (Household)');
  });
});

describe('sms-household-link Part 2: deterministic street + holder-name auto-link', () => {
  test('returns strongMatch=true when exact street AND independent holder name agree, and strongMatch=false on address-only', async () => {
    const db = makeFakeDb({ customers: [makeCustomer({ pipeline_stage: 'won' })] });

    const strong = await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'Hi! This is Jordan Rivera (for Alex Rivera) at 742 Pine Harbor Loop, we have 3 dogs in the yard.',
    });
    expect(strong).toMatchObject({
      customerId: CUST_ID,
      strongMatch: true,
      matchBasis: 'full_name_and_address',
      extractedContactName: 'Jordan Rivera',
      hasFreeSlot: true,
    });

    const addrOnly = await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'Can you come by 742 Pine Harbor Loop this Friday?',
    });
    expect(addrOnly).toMatchObject({ customerId: CUST_ID, strongMatch: false, matchBasis: 'address_only' });
  });

  test('GUARD: rejects truncated street prefixes (123 Rose Garden Blvd vs 123 Rose St) and street-name matching holder name', async () => {
    const db = makeFakeDb({
      customers: [makeCustomer({
        first_name: 'Rose',
        last_name: 'Bennett',
        address_line1: '123 Rose St',
      })],
    });
    expect(await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'Hi, checking on Rose Bennett at 123 Rose Garden Boulevard',
    })).toBeNull();

    expect(await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'Hi, checking on Rose Bennett at 123 Rose Ave',
    })).toBeNull();

    const addrOnlyRose = await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'Can you spray 123  Rose Street tomorrow?',
    });
    expect(addrOnlyRose).toMatchObject({ strongMatch: false, matchBasis: 'address_only' });

    // Ordinary English word "Will" must NOT satisfy first_name "Will"
    const dbWill = makeFakeDb({ customers: [makeCustomer({ first_name: 'Will', last_name: 'Rivera' })] });
    const willMsg = await matchHouseholdAccountFromSmsText(dbWill, {
      phone: HOUSEHOLD_PHONE,
      body: 'Will you come by 742 Pine Harbor Loop tomorrow?',
    });
    expect(willMsg).toMatchObject({ strongMatch: false, matchBasis: 'address_only' });
  });

  test('GUARD: rejects non-3xxxx ZIPs, unrelated current messages, conflicting history addresses, and mid-lock customer edits', async () => {
    const db = makeFakeDb({ customers: [makeCustomer()] });
    expect(_private.zipConflictBetween('Alex Rivera 742 Pine Harbor Loop 90210', db._state.customers[0], '742')).toBe(true);
    expect(await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'Alex Rivera at 742 Pine Harbor Loop 90210',
    })).toBeNull();

    // Unrelated current message with prior history must NOT auto-link
    const historyOnly = await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'Thanks, what time do you open?',
      recentBodies: ['Hi, this is Jordan for Alex Rivera at 742 Pine Harbor Loop'],
    });
    expect(historyOnly).toMatchObject({ strongMatch: false });

    // Conflicting address in current message vs history must reject completely
    expect(await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'Can I get a quote for 999 Oak Crest Dr?',
      recentBodies: ['Alex Rivera at 742 Pine Harbor Loop'],
    })).toBeNull();

    // Revalidation under lock catches an intervening customer edit before writing
    const dbMutated = makeFakeDb({ customers: [makeCustomer({ address_line1: '500 Changed Way' })] });
    const reval = await autoLinkSmsHouseholdContact(dbMutated, {
      phone: HOUSEHOLD_PHONE, customerId: CUST_ID, contactName: 'Jordan Rivera',
      matchBasis: 'full_name_and_address', smsSid: 'SM-mut', mode: 'true',
      body: 'Hi this is Jordan for Alex Rivera at 742 Pine Harbor Loop',
    });
    expect(reval).toEqual({ outcome: 'revalidation_failed' });
    expect(dbMutated._state.customers[0].service_contact_phone).toBeNull();
  });

  test('GUARD: rejects conflicting units (including Apt. 8 / mixed units), mixed ZIPs, existing leads, and truncated sets', async () => {
    const dbUnit = makeFakeDb({ customers: [makeCustomer({ address_line2: 'Apt 8' })] });
    expect(_private.unitConflictBetween('742 Pine Harbor Loop Apt. 8', dbUnit._state.customers[0])).toBe(false);
    expect(_private.unitConflictBetween('742 Pine Harbor Loop Apt. 8 and Apt. 9', dbUnit._state.customers[0])).toBe(true);
    expect(_private.zipConflictBetween('742 Pine Harbor Loop 34202 or 34211', dbUnit._state.customers[0], '742')).toBe(true);

    const dbLead = makeFakeDb({
      customers: [makeCustomer()],
      leads: [{ id: 'lead-1', phone: HOUSEHOLD_PHONE, deleted_at: null }],
    });
    expect(await matchHouseholdAccountFromSmsText(dbLead, {
      phone: HOUSEHOLD_PHONE,
      body: 'Alex Rivera at 742 Pine Harbor Loop',
    })).toBeNull();

    const many = Array.from({ length: 101 }, (_, idx) => makeCustomer({
      id: `cust-${idx}`, phone: `+1941555${String(1000 + idx).slice(-4)}`, address_line1: `742 Oak Lane ${idx}`,
    }));
    many[0].address_line1 = '742 Pine Harbor Loop';
    const dbTrunc = makeFakeDb({ customers: many });
    expect(await matchHouseholdAccountFromSmsText(dbTrunc, {
      phone: HOUSEHOLD_PHONE,
      body: 'Alex Rivera at 742 Pine Harbor Loop',
    })).toBeNull();
  });

  test('shadow mode omits sender-name PII; live mode acquires lockSmsPhone and writes ONLY server-owned auto_linked_sms_contacts (never service_contact*_phone)', async () => {
    const dbShadow = makeFakeDb({ customers: [makeCustomer()] });
    const shadowRes = await autoLinkSmsHouseholdContact(dbShadow, {
      phone: HOUSEHOLD_PHONE, customerId: CUST_ID, contactName: 'Jordan Rivera',
      matchBasis: 'full_name_and_address', smsSid: 'SM-s1', mode: 'shadow',
    });
    expect(shadowRes).toMatchObject({ outcome: 'shadow_logged', customerId: CUST_ID, hasFreeSlot: true });
    expect(dbShadow._state.customers[0].service_contact_phone).toBeNull();
    const shadowMeta = JSON.parse(dbShadow._state.activity_log[0].metadata);
    expect(shadowMeta.extracted_contact_name).toBeUndefined();
    expect(shadowMeta.has_extracted_name).toBe(true);

    const dbLive = makeFakeDb({ customers: [makeCustomer()] });
    const liveRes = await autoLinkSmsHouseholdContact(dbLive, {
      phone: HOUSEHOLD_PHONE, customerId: CUST_ID, contactName: 'Jordan Rivera',
      matchBasis: 'full_name_and_address', smsSid: 'SM-l1', mode: 'true',
    });
    expect(liveRes).toEqual({ outcome: 'auto_linked', customerId: CUST_ID });
    expect(dbLive._state.advisoryLocks.length).toBeGreaterThanOrEqual(1);
    const updated = dbLive._state.customers[0];
    // Never touches trusted service_contact*_phone slots or consent/login fields:
    expect(updated.service_contact_phone).toBeNull();
    expect(updated.service_contact_name).toBeNull();
    expect(updated.service_contact_role).toBeNull();
    expect(updated.service_contacts_consent_at).toBeNull();
    expect(updated.service_preferences.auto_linked_sms_contacts).toEqual([
      expect.objectContaining({ phone: HOUSEHOLD_PHONE, phone_key: '9415550142', name: 'Jordan Rivera', source: 'sms_auto_link', sms_sid: 'SM-l1' }),
    ]);
    expect(updated.service_preferences.office_confirmed_slot_phones).toBeUndefined();
    expect(updated.service_preferences.login_attested_phone_keys).toBeUndefined();
    // Inbox/bell attribution and cold-text suppression resolve auto_linked_sms_contacts ONLY while gate is 'true':
    const prevGate = process.env.GATE_SMS_HOUSEHOLD_AUTO_LINK;
    try {
      process.env.GATE_SMS_HOUSEHOLD_AUTO_LINK = 'true';
      expect(await resolveSavedHouseholdSmsContact(dbLive, HOUSEHOLD_PHONE)).toMatchObject({
        customerId: CUST_ID, slotKind: 'auto_linked_sms', autoLinked: true, displayLabel: 'Jordan Rivera (Alex Rivera)',
      });
      expect(await listUniqueHouseholdPhonesForCustomer(dbLive, CUST_ID)).toEqual([HOUSEHOLD_PHONE]);
      expect(await hasAutoLinkedSmsContact(dbLive, HOUSEHOLD_PHONE)).toBe(true);
      delete process.env.GATE_SMS_HOUSEHOLD_AUTO_LINK;
      expect(await resolveSavedHouseholdSmsContact(dbLive, HOUSEHOLD_PHONE)).toBeNull();
      expect(await listUniqueHouseholdPhonesForCustomer(dbLive, CUST_ID)).toEqual([]);
      expect(await hasAutoLinkedSmsContact(dbLive, HOUSEHOLD_PHONE)).toBe(false);
      process.env.GATE_SMS_HOUSEHOLD_AUTO_LINK = 'shadow';
      expect(await resolveSavedHouseholdSmsContact(dbLive, HOUSEHOLD_PHONE)).toBeNull();
      expect(await hasAutoLinkedSmsContact(dbLive, HOUSEHOLD_PHONE)).toBe(false);
    } finally {
      if (prevGate === undefined) delete process.env.GATE_SMS_HOUSEHOLD_AUTO_LINK;
      else process.env.GATE_SMS_HOUSEHOLD_AUTO_LINK = prevGate;
    }
  });

  test('GUARD: rejects same-clause conflicts, dwelling vs building unit conflicts, compound/directional street mismatches, pest-for-name false cues, third-party/tenant roles, and history DB failures', async () => {
    const db = makeFakeDb({ customers: [makeCustomer()] });
    expect(await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'Alex Rivera at 742 Pine Harbor Loop and 999 Oak Crest Dr',
    })).toBeNull();
    expect(await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'Alex Rivera at 742 Pine Harbor Loop and 999 Oak Crest',
    })).toBeNull();

    // Compact, punctuated, unresolved, and dwelling-vs-building unit conflicts:
    const dbUnit = makeFakeDb({ customers: [makeCustomer({ address_line2: 'Apt 8' })] });
    expect(_private.unitConflictBetween('Alex Rivera at 742 Pine Harbor Loop unit: 9', dbUnit._state.customers[0])).toBe(true);
    expect(_private.unitConflictBetween('Alex Rivera at 742 Pine Harbor Loop Apt9', dbUnit._state.customers[0])).toBe(true);
    expect(_private.unitConflictBetween('Alex Rivera at 742 Pine Harbor Loop Unit9', dbUnit._state.customers[0])).toBe(true);
    expect(_private.unitConflictBetween('Alex Rivera at 742 Pine Harbor Loop unit:', dbUnit._state.customers[0])).toBe(true);
    expect(_private.unitConflictBetween('Alex Rivera at 742 Pine Harbor Loop unit: 8', dbUnit._state.customers[0])).toBe(false);
    expect(_private.unitConflictBetween('Alex Rivera at 742 Pine Harbor Loop Apt8', dbUnit._state.customers[0])).toBe(false);
    const dbBldg = makeFakeDb({ customers: [makeCustomer({ address_line2: 'Bldg 9 Apt 204' })] });
    expect(_private.unitConflictBetween('Alex Rivera at 742 Pine Harbor Loop Apt 9', dbBldg._state.customers[0])).toBe(true);
    expect(_private.unitConflictBetween('Alex Rivera at 742 Pine Harbor Loop Bldg 3', dbBldg._state.customers[0])).toBe(true);
    expect(_private.unitConflictBetween('Alex Rivera at 742 Pine Harbor Loop Floor 9', dbBldg._state.customers[0])).toBe(true);
    expect(_private.unitConflictBetween('Alex Rivera at 742 Pine Harbor Loop Bldg 9 unit:', dbBldg._state.customers[0])).toBe(true);
    expect(_private.unitConflictBetween('Alex Rivera at 742 Pine Harbor Loop Apt 204', dbBldg._state.customers[0])).toBe(false);
    const dbUnitA = makeFakeDb({ customers: [makeCustomer({ address_line2: 'Unit A1' })] });
    expect(_private.unitConflictBetween('Alex Rivera at 742 Pine Harbor Loop UnitB2', dbUnitA._state.customers[0])).toBe(true);
    expect(_private.unitConflictBetween('Alex Rivera at 742 Pine Harbor Loop UnitA1', dbUnitA._state.customers[0])).toBe(false);

    // Competing unit-first customer rows (with or without directional) break uniqueness:
    const dbUnitFirst = makeFakeDb({
      customers: [
        makeCustomer({ id: CUST_ID, address_line1: '123 Main St' }),
        makeCustomer({ id: OTHER_CUST_ID, phone: ALT_PHONE, address_line1: 'Apt 4, 123 Main St' }),
      ],
    });
    expect(await matchHouseholdAccountFromSmsText(dbUnitFirst, { phone: HOUSEHOLD_PHONE, body: 'Alex Rivera at 123 Main St' })).toBeNull();
    const dbUnitFirstDir = makeFakeDb({
      customers: [
        makeCustomer({ id: CUST_ID, address_line1: '123 Main St W' }),
        makeCustomer({ id: OTHER_CUST_ID, phone: ALT_PHONE, address_line1: 'Apt 4, 123 Main St W' }),
      ],
    });
    expect(await matchHouseholdAccountFromSmsText(dbUnitFirstDir, { phone: HOUSEHOLD_PHONE, body: 'Alex Rivera at 123 Main St W' })).toBeNull();

    // Full address without comma before city/state/ZIP still matches customer city while preserving compound-street guard:
    expect(await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'Hi this is Jordan Rivera at 742 Pine Harbor Loop Sarasota FL 34202',
    })).toMatchObject({ strongMatch: true, customerId: CUST_ID });
    expect(await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'Hi this is Jordan Rivera at 742 Pine Harbor Loop Sarasota',
    })).toMatchObject({ strongMatch: true, customerId: CUST_ID });

    // Compound streets, spelled-out/comma directions, hyphenated house numbers, and suffixless+conflicting history:
    const dbBayView = makeFakeDb({ customers: [makeCustomer({ address_line1: '123 Bay View' })] });
    expect(await matchHouseholdAccountFromSmsText(dbBayView, { phone: HOUSEHOLD_PHONE, body: 'Alex Rivera at 123 Bay View Drive' })).toBeNull();
    expect(await matchHouseholdAccountFromSmsText(dbBayView, { phone: HOUSEHOLD_PHONE, body: 'Alex Rivera at 123 Bay View Court' })).toBeNull();
    expect(await matchHouseholdAccountFromSmsText(dbBayView, { phone: HOUSEHOLD_PHONE, body: 'Alex Rivera at 123 Bay View Estates' })).toBeNull();
    expect(await matchHouseholdAccountFromSmsText(dbBayView, { phone: HOUSEHOLD_PHONE, body: 'Alex Rivera at 123 Bay View Estates Drive' })).toBeNull();
    const dbMainSt = makeFakeDb({ customers: [makeCustomer({ address_line1: '123 Main St' })] });
    expect(await matchHouseholdAccountFromSmsText(dbMainSt, { phone: HOUSEHOLD_PHONE, body: 'Alex Rivera at 123 Main St. West' })).toBeNull();
    expect(await matchHouseholdAccountFromSmsText(dbMainSt, { phone: HOUSEHOLD_PHONE, body: 'Alex Rivera at 123 Main St, West' })).toBeNull();
    expect(await matchHouseholdAccountFromSmsText(dbMainSt, { phone: HOUSEHOLD_PHONE, body: 'Alex Rivera at 123 Main St northeast' })).toBeNull();
    expect(await matchHouseholdAccountFromSmsText(dbMainSt, { phone: HOUSEHOLD_PHONE, body: 'Alex Rivera at 12-123 Main St' })).toBeNull();
    expect(await matchHouseholdAccountFromSmsText(dbMainSt, {
      phone: HOUSEHOLD_PHONE, body: 'Alex Rivera at 123 Main', recentBodies: ['123 Main Ave'],
    })).toBeNull();
    const dbMainStW = makeFakeDb({ customers: [makeCustomer({ address_line1: '123 Main St W' })] });
    expect(await matchHouseholdAccountFromSmsText(dbMainStW, { phone: HOUSEHOLD_PHONE, body: 'Alex Rivera at 123 Main St. West' })).toMatchObject({ strongMatch: true, customerId: CUST_ID });

    // Pest/location phrases ('treat for carpenter ants', 'treat under deck') must NOT satisfy surname; explicit account/personal cues work:
    const dbCarpenter = makeFakeDb({ customers: [makeCustomer({ first_name: 'Alex', last_name: 'Carpenter' })] });
    expect(await matchHouseholdAccountFromSmsText(dbCarpenter, {
      phone: HOUSEHOLD_PHONE,
      body: 'Can you treat for carpenter ants at 742 Pine Harbor Loop?',
    })).toMatchObject({ strongMatch: false, matchBasis: 'address_only' });
    expect(await matchHouseholdAccountFromSmsText(dbCarpenter, {
      phone: HOUSEHOLD_PHONE,
      body: 'Checking on the account under Carpenter at 742 Pine Harbor Loop',
    })).toMatchObject({ strongMatch: true, matchBasis: 'last_name_and_address' });
    const dbDeck = makeFakeDb({ customers: [makeCustomer({ first_name: 'Alex', last_name: 'Deck' })] });
    expect(await matchHouseholdAccountFromSmsText(dbDeck, {
      phone: HOUSEHOLD_PHONE,
      body: 'Need to treat under deck at 742 Pine Harbor Loop',
    })).toMatchObject({ strongMatch: false, matchBasis: 'address_only' });

    const dbPool = makeFakeDb({ customers: [makeCustomer({ first_name: 'Alex', last_name: 'Pool' })] });
    expect(await matchHouseholdAccountFromSmsText(dbPool, {
      phone: HOUSEHOLD_PHONE,
      body: 'Can you spray 742 Pine Harbor Loop around the pool?',
    })).toMatchObject({ strongMatch: false, matchBasis: 'address_only' });

    // Shared sender surname works; third-party/tenant/realtor/rent/manage-property roles reject:
    expect(await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'Hi, this is Jordan Rivera at 742 Pine Harbor Loop',
    })).toMatchObject({ strongMatch: true, matchBasis: 'last_name_and_address', extractedContactName: 'Jordan Rivera' });
    expect(await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'Hi, I am the realtor for Alex Rivera at 742 Pine Harbor Loop',
    })).toBeNull();
    expect(await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'I rent from Alex Rivera at 742 Pine Harbor Loop',
    })).toBeNull();
    expect(await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'I manage the property for Alex Rivera at 742 Pine Harbor Loop',
    })).toBeNull();
    expect(await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'I manage 742 Pine Harbor Loop for Alex Rivera',
    })).toBeNull();
    expect(await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'I am not Alex Rivera at 742 Pine Harbor Loop',
    })).toBeNull();
    expect(await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: "This isn't Alex Rivera at 742 Pine Harbor Loop",
    })).toBeNull();
    expect(await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'This is not Alex Rivera at 742 Pine Harbor Loop',
    })).toBeNull();
    expect(await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: 'I\u2019m not Alex Rivera at 742 Pine Harbor Loop',
    })).toBeNull();
    // Compound surnames (apostrophe, hyphen, multiword) match consistently on both sides:
    for (const [lastName, sample] of [
      ["O'Connor", "Hi this is Alex O'Connor at 742 Pine Harbor Loop"],
      ["O'Connor", 'Hi this is Alex O\u2019Connor at 742 Pine Harbor Loop'],
      ['Smith-Jones', 'Hi this is Alex Smith-Jones at 742 Pine Harbor Loop'],
      ['De Luca', 'Hi this is Alex De Luca at 742 Pine Harbor Loop'],
    ]) {
      const dbComp = makeFakeDb({ customers: [makeCustomer({ last_name: lastName })] });
      expect(await matchHouseholdAccountFromSmsText(dbComp, { phone: HOUSEHOLD_PHONE, body: sample }))
        .toMatchObject({ strongMatch: true, matchBasis: 'full_name_and_address' });
    }
    // Quoted SMS reactions must never supply holder-name evidence:
    expect(await matchHouseholdAccountFromSmsText(db, {
      phone: HOUSEHOLD_PHONE,
      body: '742 Pine Harbor Loop',
      recentBodies: ['Liked “Hi Alex Rivera”'],
    })).toMatchObject({ strongMatch: false, matchBasis: 'address_only' });
    expect(await matchHouseholdAccountFromSmsText(dbPool, {
      phone: HOUSEHOLD_PHONE,
      body: 'Please call the tenant at 742 Pine Harbor Loop about the pool',
    })).toBeNull();

    // Durable tenantPhoneKeys under lock refuses auto-link:
    const dbTenant = makeFakeDb({ customers: [makeCustomer()], tenantKeys: ['9415550142'] });
    expect(await autoLinkSmsHouseholdContact(dbTenant, {
      phone: HOUSEHOLD_PHONE, customerId: CUST_ID, contactName: 'Jordan Rivera',
      matchBasis: 'full_name_and_address', smsSid: 'SM-ten', mode: 'true',
    })).toEqual({ outcome: 'tenant_phone' });
    expect(dbTenant._state.customers[0].service_preferences.auto_linked_sms_contacts).toBeUndefined();
  });

  test('GUARD: resolveOrAutoLinkHouseholdForInbound stays dark when GATE_SMS_HOUSEHOLD_AUTO_LINK is unset, aborts on history DB failure, and auto-links only when true', async () => {
    const prev = process.env.GATE_SMS_HOUSEHOLD_AUTO_LINK;
    try {
      delete process.env.GATE_SMS_HOUSEHOLD_AUTO_LINK;
      const dbOff = makeFakeDb({ customers: [makeCustomer()] });
      expect(await resolveOrAutoLinkHouseholdForInbound(dbOff, {
        phone: HOUSEHOLD_PHONE,
        body: 'Hi, this is Jordan Rivera for Alex Rivera at 742 Pine Harbor Loop',
        smsSid: 'SM-off',
      })).toBeNull();
      expect(dbOff._state.customers[0].service_preferences.auto_linked_sms_contacts).toBeUndefined();
      expect(dbOff._state.activity_log).toHaveLength(0);

      process.env.GATE_SMS_HOUSEHOLD_AUTO_LINK = 'true';
      const dbOn = makeFakeDb({ customers: [makeCustomer()] });
      const linked = await resolveOrAutoLinkHouseholdForInbound(dbOn, {
        phone: HOUSEHOLD_PHONE,
        body: 'Hi, this is Jordan Rivera for Alex Rivera at 742 Pine Harbor Loop',
        smsSid: 'SM-on',
      });
      expect(linked).toMatchObject({
        customerId: CUST_ID,
        slotKind: 'auto_linked_sms',
        autoLinked: true,
        displayLabel: 'Jordan Rivera (Alex Rivera)',
      });
      expect(dbOn._state.customers[0].service_contact_phone).toBeNull();
      expect(dbOn._state.customers[0].service_preferences.auto_linked_sms_contacts).toHaveLength(1);

      // History DB lookup failure aborts auto-linking (fail-closed) without writing:
      const dbFail = makeFakeDb({ customers: [makeCustomer()] });
      const brokenConn = (table) => {
        if (table === 'sms_log') {
          const rejectQ = new Proxy({}, {
            get(_, prop) {
              if (prop === 'then') return (_res, rej) => Promise.reject(new Error('db_down')).then(_res, rej);
              return () => rejectQ;
            },
          });
          return rejectQ;
        }
        return dbFail(table);
      };
      brokenConn.fn = dbFail.fn;
      brokenConn.raw = dbFail.raw;
      brokenConn.transaction = dbFail.transaction;
      await expect(resolveOrAutoLinkHouseholdForInbound(brokenConn, {
        phone: HOUSEHOLD_PHONE, toPhone: '+19415550199',
        body: 'Hi, this is Jordan Rivera for Alex Rivera at 742 Pine Harbor Loop',
        smsSid: 'SM-fail',
      })).rejects.toThrow('db_down');
      expect(dbFail._state.customers[0].service_preferences.auto_linked_sms_contacts).toBeUndefined();

      // Recruiting (job_applicant_reply) and enforced-spam rows in sms_log must NEVER supply name evidence:
      const now = new Date();
      const dbBlockedHist = makeFakeDb({
        customers: [makeCustomer()],
        smsLog: [
          {
            direction: 'inbound', from_phone: HOUSEHOLD_PHONE, to_phone: '+19415550199', created_at: now,
            message_type: 'job_applicant_reply', message_body: 'Hi, this is Alex Rivera applying for the job',
          },
          {
            direction: 'inbound', from_phone: HOUSEHOLD_PHONE, to_phone: '+19415550199', created_at: now,
            message_type: null, metadata: { spam_verdict: { enforced: true } }, message_body: 'Alex Rivera special offer',
          },
        ],
      });
      expect(await resolveOrAutoLinkHouseholdForInbound(dbBlockedHist, {
        phone: HOUSEHOLD_PHONE, toPhone: '+19415550199',
        body: 'Can you spray 742 Pine Harbor Loop tomorrow?',
        smsSid: 'SM-recruiting-blocked',
      })).toBeNull();
      expect(dbBlockedHist._state.customers[0].service_preferences.auto_linked_sms_contacts).toBeUndefined();
      // Current SMS excluded by twilio_sid so the 5th prior tenant message is never pushed out of the 5-row history window:
      const dbCurrentExcluded = makeFakeDb({
        customers: [makeCustomer()],
        smsLog: [
          { direction: 'inbound', twilio_sid: 'SM-cur', from_phone: HOUSEHOLD_PHONE, to_phone: '+19415550199', created_at: now, message_body: 'Alex Rivera at 742 Pine Harbor Loop' },
          { direction: 'inbound', twilio_sid: 'SM-p1', from_phone: HOUSEHOLD_PHONE, to_phone: '+19415550199', created_at: now, message_body: 'msg 1' },
          { direction: 'inbound', twilio_sid: 'SM-p2', from_phone: HOUSEHOLD_PHONE, to_phone: '+19415550199', created_at: now, message_body: 'msg 2' },
          { direction: 'inbound', twilio_sid: 'SM-p3', from_phone: HOUSEHOLD_PHONE, to_phone: '+19415550199', created_at: now, message_body: 'msg 3' },
          { direction: 'inbound', twilio_sid: 'SM-p4', from_phone: HOUSEHOLD_PHONE, to_phone: '+19415550199', created_at: now, message_body: 'msg 4' },
          { direction: 'inbound', twilio_sid: 'SM-p5', from_phone: HOUSEHOLD_PHONE, to_phone: '+19415550199', created_at: now, message_body: 'I am the tenant here' },
        ],
      });
      expect(await resolveOrAutoLinkHouseholdForInbound(dbCurrentExcluded, {
        phone: HOUSEHOLD_PHONE, toPhone: '+19415550199',
        body: 'Alex Rivera at 742 Pine Harbor Loop',
        smsSid: 'SM-cur',
      })).toBeNull();
      expect(dbCurrentExcluded._state.customers[0].service_preferences.auto_linked_sms_contacts).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.GATE_SMS_HOUSEHOLD_AUTO_LINK;
      else process.env.GATE_SMS_HOUSEHOLD_AUTO_LINK = prev;
    }
  });
});
