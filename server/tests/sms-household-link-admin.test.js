'use strict';

jest.mock('../services/contact-notification-prefs', () => ({
  pruneContactNotificationPrefs: jest.fn(async () => 0),
}));
jest.mock('../middleware/auth', () => ({
  revokeRemovedContactRefreshSessions: jest.fn(async () => 0),
}));

const {
  operatorLinkHouseholdContact,
  operatorUnlinkHouseholdContact,
  attachThreadHouseholdSuggestion,
  handleHouseholdLinkRoute,
} = require('../services/sms-household-link-admin');
const { contactSlotMayLogIn, getAppointmentContacts } = require('../services/customer-contact');
const { pruneContactNotificationPrefs } = require('../services/contact-notification-prefs');
const { revokeRemovedContactRefreshSessions } = require('../middleware/auth');

const CUST_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CUST_ID = '22222222-2222-4222-8222-222222222222';
const HOLDER_PHONE = '+19415550101';
const HH_PHONE = '+19415550142';
const OTHER_SLOT_PHONE = '+19415550163';

function makeCustomer(overrides = {}) {
  return {
    id: CUST_ID, first_name: 'Alex', last_name: 'Rivera', phone: HOLDER_PHONE,
    secondary_phone: null, secondary_contact_name: null,
    service_contact_name: null, service_contact_phone: null, service_contact_email: null, service_contact_role: null,
    service_contact2_name: null, service_contact2_phone: null, service_contact2_email: null, service_contact2_role: null,
    service_contact3_name: null, service_contact3_phone: null, service_contact3_email: null, service_contact3_role: null,
    service_contacts_consent_at: null, service_preferences: {},
    address_line1: '742 Pine Harbor Loop', address_line2: null, city: 'Sarasota', zip: '34202',
    active: true, pipeline_stage: 'active_customer', deleted_at: null,
    ...overrides,
  };
}

function makeFakeDb({ customers = [], smsLog = [], leads = [], tenantKeys = [] } = {}) {
  const state = {
    customers: customers.map((c) => ({ ...c })),
    sms_log: smsLog.map((s) => ({ ...s })),
    leads: leads.map((l) => ({ ...l })),
    activity_log: [],
    advisoryLocks: [],
    tenantKeys: [...tenantKeys],
  };
  const digits = (v) => String(v || '').replace(/\D/g, '');
  const buildQuery = (table) => {
    let rows = [...(state[table] || [])];
    const q = {
      select() { return q; },
      forUpdate() { return q; },
      orderBy(col, dir) {
        if (col === 'created_at') {
          rows.sort((a, b) => (Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0)) * (String(dir).toLowerCase() === 'asc' ? -1 : 1));
        }
        return q;
      },
      where(arg1, arg2, arg3) {
        if (typeof arg1 === 'function') {
          let preds = null;
          const sub = {
            where(c, v) { preds = [(r) => r[c] === v]; return sub; },
            whereNull(c) { const k = c.split('.').pop(); preds = [(r) => r[k] == null]; return sub; },
            orWhere(c, op, v) {
              const k = c.split('.').pop();
              if (v === undefined) preds.push((r) => r[k] === op);
              else if (String(op).toLowerCase() === 'not like') {
                const pref = String(v || '').replace(/\\_/g, '_').replace(/%$/, '');
                preds.push((r) => !String(r[k] || '').startsWith(pref));
              }
              return sub;
            },
            orWhereRaw(sql, bindings = []) {
              const wanted = new Set(bindings.flat().map((b) => String(b)));
              preds.push((r) => wanted.has(digits(r.phone)));
              return sub;
            },
          };
          arg1.call(sub, sub);
          if (preds) rows = rows.filter((r) => preds.some((p) => p(r)));
          return q;
        }
        if (arg1 && typeof arg1 === 'object') {
          rows = rows.filter((r) => Object.entries(arg1).every(([k, v]) => r[k] === v));
          return q;
        }
        if (arg3 !== undefined) {
          if (arg2 === '>=') rows = rows.filter((r) => Date.parse(r[arg1] || 0) >= Date.parse(arg3));
          return q;
        }
        rows = rows.filter((r) => r[arg1] === arg2);
        return q;
      },
      whereIn(col, vals) { rows = rows.filter((r) => vals.includes(String(r[col]))); return q; },
      whereNot(obj) { rows = rows.filter((r) => !Object.entries(obj).every(([k, v]) => r[k] === v)); return q; },
      whereNull(col) { rows = rows.filter((r) => r[col] == null); return q; },
      whereRaw(sql, bindings = []) {
        if (/spam_verdict/i.test(sql)) {
          rows = rows.filter((r) => String(r.metadata?.spam_verdict?.enforced || 'false') !== 'true');
          return q;
        }
        if (/~ \?/.test(sql)) {
          const regexes = bindings.map((p) => new RegExp(String(p), 'i'));
          rows = rows.filter((r) => regexes.some((re) => re.test(String(r.address_line1 || ''))));
          return q;
        }
        if (/regexp_replace/i.test(sql)) {
          const wanted = new Set(bindings.flat().map((b) => String(b)));
          const checkAuto = /auto_linked_sms_contacts/i.test(sql);
          rows = rows.filter((r) => {
            const cols = table === 'customers'
              ? [r.phone, r.secondary_phone, r.service_contact_phone, r.service_contact2_phone, r.service_contact3_phone]
              : [r.from_phone, r.phone];
            if (cols.some((p) => wanted.has(digits(p)))) return true;
            if (table === 'customers' && checkAuto && Array.isArray(r.service_preferences?.auto_linked_sms_contacts)) {
              return r.service_preferences.auto_linked_sms_contacts.some((e) => wanted.has(digits(e?.phone)) || wanted.has(digits(e?.phone_key)));
            }
            return false;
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
      then(res, rej) { return Promise.resolve(rows).then(res, rej); },
      catch(rej) { return Promise.resolve(rows).catch(rej); },
    };
    return q;
  };
  const fn = (table) => buildQuery(table);
  fn.fn = { now: () => '2026-12-15T02:00:00Z' };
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

describe('sms-household-link-admin Part 3A: operator link, confirm/promote, and unlink ($0/mo)', () => {
  test('GUARD: link keeps contact unconsented + no-login, never mutates service_contacts_consent_at, and refuses cross-customer phones', async () => {
    const prevLogin = process.env.GATE_CONTACT_LOGIN;
    const prevHolderOnly = process.env.GATE_CONTACT_LOGIN_HOLDER_ONLY;
    try {
      process.env.GATE_CONTACT_LOGIN = 'true';
      delete process.env.GATE_CONTACT_LOGIN_HOLDER_ONLY;

      const db = makeFakeDb({
        customers: [makeCustomer({
          service_contacts_consent_at: '2026-07-23T00:00:00Z',
          service_contact_name: 'Existing Spouse',
          service_contact_phone: OTHER_SLOT_PHONE,
          service_contact_role: 'spouse_partner',
        })],
        smsLog: [{ id: 's1', direction: 'inbound', from_phone: HH_PHONE, message_body: 'Please spray 742 Pine Harbor Loop', created_at: '2026-12-14T16:00:00Z' }],
      });
      const linked = await operatorLinkHouseholdContact(db, {
        action: 'link', phone: HH_PHONE, customerId: CUST_ID, contactName: 'Jordan Rivera', role: 'family_member', actorId: 'admin-1',
      });
      expect(linked).toEqual({ ok: true, status: 200, slot: 2, role: 'family_member' });
      const cust = db._state.customers[0];
      expect(cust.service_contact2_phone).toBe(HH_PHONE);
      expect(cust.service_contacts_consent_at).toBe('2026-07-23T00:00:00Z');
      expect(cust.service_preferences.unconsented_slot_phone_keys).toEqual(['9415550142']);
      expect(cust.service_preferences.no_login_slot_phone_keys).toEqual(['9415550142']);
      expect(cust.service_preferences.login_attested_phone_keys).toBeUndefined();
      expect(cust.service_preferences.office_confirmed_slot_phones).toEqual([
        expect.objectContaining({ phone_key: '9415550142', by: 'admin-1' }),
      ]);
      // Newly linked household contact stays excluded from automated appointment SMS and portal login:
      expect(getAppointmentContacts(cust, { appointment_notify_primary: false }).map((c) => c.phone)).toEqual([OTHER_SLOT_PHONE]);
      expect(contactSlotMayLogIn(cust, HH_PHONE)).toBe(false);

      const dbOtherOwner = makeFakeDb({
        customers: [makeCustomer(), makeCustomer({ id: OTHER_CUST_ID, phone: HH_PHONE })],
      });
      expect(await operatorLinkHouseholdContact(dbOtherOwner, {
        action: 'link', phone: HH_PHONE, customerId: CUST_ID, actorId: 'admin-1',
      })).toMatchObject({ ok: false, status: 409 });

      // Competing auto_linked_sms_contacts on another customer MUST also block linking:
      const dbOtherAuto = makeFakeDb({
        customers: [
          makeCustomer(),
          makeCustomer({
            id: OTHER_CUST_ID,
            phone: '+19415550190',
            service_preferences: {
              auto_linked_sms_contacts: [{ phone: HH_PHONE, phone_key: '9415550142', name: 'Jordan', source: 'sms_auto_link' }],
            },
          }),
        ],
      });
      expect(await operatorLinkHouseholdContact(dbOtherAuto, {
        action: 'link', phone: HH_PHONE, customerId: CUST_ID, actorId: 'admin-1',
      })).toMatchObject({ ok: false, status: 409 });

      // Under-lock revalidation rejects link with 409 if a newer inbound message contradicts the match:
      const dbChangedThread = makeFakeDb({
        customers: [makeCustomer()],
        smsLog: [
          { id: 's1', direction: 'inbound', from_phone: HH_PHONE, message_body: 'Please spray 742 Pine Harbor Loop', created_at: '2026-12-14T16:00:00Z' },
          { id: 's2', direction: 'inbound', from_phone: HH_PHONE, message_body: 'Sorry wrong number, I do not live there', created_at: '2026-12-14T16:05:00Z' },
        ],
      });
      expect(await operatorLinkHouseholdContact(dbChangedThread, {
        action: 'link', phone: HH_PHONE, customerId: CUST_ID, actorId: 'admin-1',
      })).toMatchObject({ ok: false, status: 409 });
      expect(dbChangedThread._state.customers[0].service_contact_phone).toBeNull();
    } finally {
      if (prevLogin === undefined) delete process.env.GATE_CONTACT_LOGIN;
      else process.env.GATE_CONTACT_LOGIN = prevLogin;
      if (prevHolderOnly === undefined) delete process.env.GATE_CONTACT_LOGIN_HOLDER_ONLY;
      else process.env.GATE_CONTACT_LOGIN_HOLDER_ONLY = prevHolderOnly;
    }
  });

  test('GUARD: stale confirm returns 409 if contact was already unlinked; confirming an existing consented slot preserves its consent and locked role', async () => {
    const dbStale = makeFakeDb({ customers: [makeCustomer()] });
    expect(await operatorLinkHouseholdContact(dbStale, {
      action: 'confirm', phone: HH_PHONE, customerId: CUST_ID, actorId: 'admin-1',
    })).toMatchObject({ ok: false, status: 409 });
    expect(dbStale._state.customers[0].service_contact_phone).toBeNull();

    const dbExisting = makeFakeDb({
      customers: [makeCustomer({
        service_contacts_consent_at: '2026-07-23T00:00:00Z',
        service_contact_name: 'Jordan Rivera',
        service_contact_phone: HH_PHONE,
        service_contact_role: 'home_buyer',
      })],
    });
    const res = await operatorLinkHouseholdContact(dbExisting, {
      action: 'confirm', phone: HH_PHONE, customerId: CUST_ID, role: 'family_member', actorId: 'admin-1',
    });
    expect(res).toEqual({ ok: true, status: 200, slot: 1, role: 'home_buyer' });
    expect(dbExisting._state.customers[0].service_contact_role).toBe('home_buyer');
    expect(dbExisting._state.customers[0].service_preferences.unconsented_slot_phone_keys).toBeUndefined();

    // Existing slot without stored role MUST still validate requestedRole against ALLOWED_NEW_LINK_ROLES:
    const dbUnroled = makeFakeDb({
      customers: [makeCustomer({
        service_contact_name: 'Jordan Rivera',
        service_contact_phone: HH_PHONE,
        service_contact_role: null,
      })],
    });
    expect(await operatorLinkHouseholdContact(dbUnroled, {
      action: 'confirm', phone: HH_PHONE, customerId: CUST_ID, role: 'property_manager', actorId: 'admin-1',
    })).toMatchObject({ ok: false, status: 400 });
    expect(dbUnroled._state.customers[0].service_contact_role).toBeNull();
  });

  test('GUARD: unlinking a slot refuses 10-digit collision with surviving international slot (409), and preserves saved email on unlinked slot', async () => {
    const intlPhone = '+449415550142';
    const dbCollide = makeFakeDb({
      customers: [makeCustomer({
        service_contacts_consent_at: '2026-07-23T00:00:00Z',
        service_contact_name: 'US Household', service_contact_phone: HH_PHONE, service_contact_role: 'family_member',
        service_contact2_name: 'Intl Contact', service_contact2_phone: intlPhone, service_contact2_role: 'family_member',
        service_preferences: {
          unconsented_slot_phone_keys: ['9415550142'],
          no_login_slot_phone_keys: ['9415550142'],
        },
      })],
    });
    expect(await operatorUnlinkHouseholdContact(dbCollide, { phone: HH_PHONE, customerId: CUST_ID, actorId: 'admin-1' }))
      .toMatchObject({ ok: false, status: 409 });
    expect(dbCollide._state.customers[0].service_contact_phone).toBe(HH_PHONE);

    // Unlinking an auto_linked_sms_contacts entry while a colliding slot exists preserves the slot's 10-digit restrictions:
    const dbAutoCollide = makeFakeDb({
      customers: [makeCustomer({
        service_contacts_consent_at: '2026-07-23T00:00:00Z',
        service_contact_name: 'Intl Contact', service_contact_phone: intlPhone, service_contact_role: 'family_member',
        service_preferences: {
          unconsented_slot_phone_keys: ['9415550142'],
          no_login_slot_phone_keys: ['9415550142'],
          auto_linked_sms_contacts: [{ phone: HH_PHONE, phone_key: '9415550142', name: 'Jordan', source: 'sms_auto_link' }],
        },
      })],
    });
    expect(await operatorUnlinkHouseholdContact(dbAutoCollide, { phone: HH_PHONE, customerId: CUST_ID, actorId: 'admin-1' }))
      .toEqual({ ok: true, status: 200, removed: true });
    expect(dbAutoCollide._state.customers[0].service_preferences.auto_linked_sms_contacts).toBeUndefined();
    expect(dbAutoCollide._state.customers[0].service_preferences.unconsented_slot_phone_keys).toEqual(['9415550142']);
    expect(dbAutoCollide._state.customers[0].service_preferences.no_login_slot_phone_keys).toEqual(['9415550142']);

    // Unlinking a slot that also has a saved email clears ONLY the phone, preserving email/name/role and revoking phone sessions:
    const dbEmail = makeFakeDb({
      customers: [makeCustomer({
        service_contact_name: 'Jordan Rivera', service_contact_phone: HH_PHONE,
        service_contact_email: 'jordan@example.invalid', service_contact_role: 'spouse_partner',
      })],
    });
    pruneContactNotificationPrefs.mockClear();
    revokeRemovedContactRefreshSessions.mockClear();
    expect(await operatorUnlinkHouseholdContact(dbEmail, { phone: HH_PHONE, customerId: CUST_ID, actorId: 'admin-1' }))
      .toEqual({ ok: true, status: 200, removed: true });
    const afterEmail = dbEmail._state.customers[0];
    expect(afterEmail.service_contact_phone).toBeNull();
    expect(afterEmail.service_contact_email).toBe('jordan@example.invalid');
    expect(afterEmail.service_contact_name).toBe('Jordan Rivera');
    expect(afterEmail.service_contact_role).toBe('spouse_partner');
    expect(pruneContactNotificationPrefs).toHaveBeenCalledWith(expect.anything(), CUST_ID, [{ phone: null, email: 'jordan@example.invalid' }]);
    expect(revokeRemovedContactRefreshSessions).toHaveBeenCalledWith(expect.anything(), CUST_ID, []);

    // Saved international household contact (e.g. UK +44...) can be unlinked cleanly:
    const ukPhone = '+442079460958';
    const dbIntl = makeFakeDb({
      customers: [makeCustomer({
        service_contact_name: 'UK Relative', service_contact_phone: ukPhone, service_contact_role: 'family_member',
        service_preferences: { unconsented_slot_phone_keys: ['2079460958'], no_login_slot_phone_keys: ['2079460958'] },
      })],
    });
    expect(await operatorUnlinkHouseholdContact(dbIntl, { phone: ukPhone, customerId: CUST_ID, actorId: 'admin-1' }))
      .toEqual({ ok: true, status: 200, removed: true });
    expect(dbIntl._state.customers[0].service_contact_phone).toBeNull();
    expect(dbIntl._state.customers[0].service_preferences.unconsented_slot_phone_keys).toBeUndefined();
    expect(dbIntl._state.customers[0].service_preferences.no_login_slot_phone_keys).toBeUndefined();
  });

  test('confirm promotes auto_linked_sms_contacts honoring durable tenantPhoneKeys; unlink removes ALL duplicate slots + revokes sessions/prefs + removes unconfirmed entries', async () => {
    const dbAuto = makeFakeDb({
      customers: [makeCustomer({
        service_preferences: {
          auto_linked_sms_contacts: [{ phone: HH_PHONE, phone_key: '9415550142', name: 'Jordan Rivera', source: 'sms_auto_link' }],
        },
      })],
      tenantKeys: ['9415550142'],
    });
    const promoted = await operatorLinkHouseholdContact(dbAuto, {
      action: 'confirm', phone: HH_PHONE, customerId: CUST_ID, role: 'family_member', actorId: 'admin-1',
    });
    expect(promoted).toEqual({ ok: true, status: 200, slot: 1, role: 'tenant' });
    const cust = dbAuto._state.customers[0];
    expect(cust.service_contact_phone).toBe(HH_PHONE);
    expect(cust.service_contact_name).toBe('Jordan Rivera');
    expect(cust.service_contact_role).toBe('tenant');
    expect(cust.service_preferences.auto_linked_sms_contacts).toBeUndefined();
    expect(cust.service_preferences.unconsented_slot_phone_keys).toEqual(['9415550142']);
    expect(cust.service_preferences.no_login_slot_phone_keys).toEqual(['9415550142']);

    // Duplicate slots with the same phone MUST all be removed on unlink so pruning restrictions cannot expose a surviving copy:
    const dbDup = makeFakeDb({
      customers: [makeCustomer({
        service_contact_name: 'Jordan One', service_contact_phone: HH_PHONE, service_contact_role: 'family_member',
        service_contact2_name: 'Other Contact', service_contact2_phone: OTHER_SLOT_PHONE, service_contact2_role: 'spouse_partner',
        service_contact3_name: 'Jordan Dup', service_contact3_phone: '(941) 555-0142', service_contact3_role: 'family_member',
        service_preferences: {
          unconsented_slot_phone_keys: ['9415550142', '9415550163'],
          no_login_slot_phone_keys: ['9415550142'],
          office_confirmed_slot_phones: [{ phone_key: '9415550142', by: 'admin-1', at: '2026-12-15T00:00:00Z' }],
        },
      })],
    });
    pruneContactNotificationPrefs.mockClear();
    revokeRemovedContactRefreshSessions.mockClear();
    const unlinked = await operatorUnlinkHouseholdContact(dbDup, { phone: HH_PHONE, customerId: CUST_ID, actorId: 'admin-1' });
    expect(unlinked).toEqual({ ok: true, status: 200, removed: true });
    const afterDup = dbDup._state.customers[0];
    expect(afterDup.service_contact_phone).toBe(OTHER_SLOT_PHONE);
    expect(afterDup.service_contact2_phone).toBeNull();
    expect(afterDup.service_contact3_phone).toBeNull();
    expect(afterDup.service_preferences.unconsented_slot_phone_keys).toEqual(['9415550163']);
    expect(afterDup.service_preferences.no_login_slot_phone_keys).toBeUndefined();
    expect(afterDup.service_preferences.office_confirmed_slot_phones).toBeUndefined();
    expect(pruneContactNotificationPrefs).toHaveBeenCalledWith(expect.anything(), CUST_ID, [{ phone: OTHER_SLOT_PHONE, email: null }]);
    expect(revokeRemovedContactRefreshSessions).toHaveBeenCalledWith(expect.anything(), CUST_ID, [OTHER_SLOT_PHONE]);

    // Unlink also removes an unconfirmed auto_linked_sms_contacts entry directly without needing a slot:
    const dbUnconfirmed = makeFakeDb({
      customers: [makeCustomer({
        service_preferences: {
          auto_linked_sms_contacts: [{ phone: HH_PHONE, phone_key: '9415550142', name: 'Jordan Rivera', source: 'sms_auto_link' }],
        },
      })],
    });
    expect(await operatorUnlinkHouseholdContact(dbUnconfirmed, { phone: HH_PHONE, customerId: CUST_ID, actorId: 'admin-1' }))
      .toEqual({ ok: true, status: 200, removed: true });
    expect(dbUnconfirmed._state.customers[0].service_preferences.auto_linked_sms_contacts).toBeUndefined();
  });

  test('attachThreadHouseholdSuggestion runs admin-only for unlinked inbound threads; route handler validates UUID and action', async () => {
    const db = makeFakeDb({ customers: [makeCustomer()] });
    const basePayload = { messages: [{ direction: 'inbound', body: 'Can you spray 742 Pine Harbor Loop?' }] };
    expect(await attachThreadHouseholdSuggestion(db, basePayload, {
      req: { techRole: 'technician' }, contactFilter: HH_PHONE, anchorSid: null, messages: basePayload.messages,
    })).toEqual(basePayload);
    const adminPayload = await attachThreadHouseholdSuggestion(db, basePayload, {
      req: { techRole: 'admin' }, contactFilter: HH_PHONE, anchorSid: null, messages: basePayload.messages,
    });
    expect(adminPayload.householdSuggestion).toMatchObject({
      customerId: CUST_ID, customerName: 'Alex Rivera', matchBasis: 'address_only', hasFreeSlot: true,
    });

    const mockRes = () => {
      const r = { code: null, body: null };
      r.status = (c) => { r.code = c; return r; };
      r.json = (b) => { r.body = b; return r; };
      return r;
    };
    const rBadUuid = mockRes();
    await handleHouseholdLinkRoute(db, { body: { action: 'link', customerId: 'not-a-uuid', phone: HH_PHONE } }, rBadUuid);
    expect(rBadUuid.code).toBe(400);
    const rBadAction = mockRes();
    await handleHouseholdLinkRoute(db, { body: { action: 'delete', customerId: CUST_ID, phone: HH_PHONE } }, rBadAction);
    expect(rBadAction.code).toBe(400);
    const rStaleConfirm = mockRes();
    await handleHouseholdLinkRoute(db, { body: { action: 'confirm', customerId: CUST_ID, phone: HH_PHONE } }, rStaleConfirm);
    expect(rStaleConfirm.code).toBe(409);
  });
});
