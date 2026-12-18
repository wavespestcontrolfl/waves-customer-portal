// customers.service_preferences.login_attested_phone_keys is written only by the
// account holder's portal save. Every other writer of the slot phone columns must
// drop a removed phone from it, and re-adding the number must not bring it back
// (GATE_CONTACT_LOGIN_HOLDER_ONLY). Runs against the owned synthetic CI/QA database.
const { randomUUID } = require('node:crypto');

const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('login attestation list follows the stored slot phones (trigger)', () => {
  const customerId = randomUUID();
  const holder = '+19415550101';
  let db;

  const keys = async () => {
    const row = await db('customers').where({ id: customerId }).first('service_preferences');
    const prefs = typeof row.service_preferences === 'string' ? JSON.parse(row.service_preferences) : (row.service_preferences || {});
    return prefs.login_attested_phone_keys;
  };
  const setRow = (fields) => db('customers').where({ id: customerId }).update(fields);

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const qa = process.env.WAVES_LOCAL_DEV === '1' && process.env.WAVES_WORKTREE_ID
      && url.pathname === `/waves_qa_${process.env.WAVES_WORKTREE_ID.replaceAll('-', '')}`;
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
    if (!qa && !ci) throw new Error('Use only the owned synthetic QA or isolated CI database.');
    db = require('../models/db');
    await db('customers').insert({
      id: customerId, first_name: 'QA', last_name: 'Attest', phone: holder,
      email: `qa-attest-${customerId}@example.invalid`, active: true, pipeline_stage: 'active_customer',
    });
  });

  beforeEach(() => setRow({
    service_contact_phone: '+19415550202', service_contact2_phone: '(941) 555-0303', service_contact3_phone: null,
    service_preferences: JSON.stringify({ unconsented_slot_phone_keys: ['9415550999'], login_attested_phone_keys: ['9415550202', '9415550303'] }),
  }));

  afterAll(async () => {
    if (!db) return;
    await db('customers').where({ id: customerId }).del();
    await db.destroy();
  });

  test('an admin-style removal drops the removed phone and keeps the rest and the other preferences', async () => {
    await setRow({ service_contact_phone: null, service_contacts_consent_at: null });
    expect(await keys()).toEqual(['9415550303']);
    const row = await db('customers').where({ id: customerId }).first('service_preferences');
    const prefs = typeof row.service_preferences === 'string' ? JSON.parse(row.service_preferences) : row.service_preferences;
    expect(prefs.unconsented_slot_phone_keys).toEqual(['9415550999']);
  });

  test('remove, then the call pipeline re-adds the same number with its consent stamp: the attestation does not come back', async () => {
    await setRow({ service_contact_phone: null });
    expect(await keys()).toEqual(['9415550303']);
    await setRow({
      service_contact_phone: '+1 (941) 555-0202', service_contacts_consent_at: new Date(),
      service_contacts_consent_source: 'call_pipeline_request', service_contacts_consent_text_version: 'call-2026-07-23',
    });
    expect(await keys()).toEqual(['9415550303']);
  });

  test('a replaced phone is dropped even when the same save fills another slot', async () => {
    await setRow({ service_contact_phone: '+19415550404' });
    expect(await keys()).toEqual(['9415550303']);
  });

  test('a holder save, which writes the slots and the list in one update, keeps exactly what it lists', async () => {
    await setRow({
      service_contact_phone: '+19415550404', service_contact2_phone: null, service_contact3_phone: '+19415550202',
      service_preferences: JSON.stringify({ login_attested_phone_keys: ['9415550404', '9415550202'] }),
    });
    expect((await keys()).sort()).toEqual(['9415550202', '9415550404']);
  });

  test('a phone that only moves to another slot stays attested; an unrelated update is untouched', async () => {
    await setRow({ service_contact_phone: null, service_contact3_phone: '+19415550202' });
    expect((await keys()).sort()).toEqual(['9415550202', '9415550303']);
    await setRow({ first_name: 'QA2' });
    expect((await keys()).sort()).toEqual(['9415550202', '9415550303']);
  });

  test('rows with no list are left alone', async () => {
    // service_preferences is NOT NULL with a default object (20260423000007), so "no list" is an
    // object without login_attested_phone_keys: a slot change leaves it exactly as stored.
    const defaults = { interior_spray: true, exterior_sweep: true };
    await setRow({ service_preferences: JSON.stringify(defaults), service_contact_phone: null });
    const row = await db('customers').where({ id: customerId }).first('service_preferences');
    const prefs = typeof row.service_preferences === 'string' ? JSON.parse(row.service_preferences) : row.service_preferences;
    expect(prefs).toEqual(defaults);
    await setRow({ service_preferences: JSON.stringify({ unconsented_slot_phone_keys: ['9415550999'] }), service_contact2_phone: null });
    expect(await keys()).toBeUndefined();
  });

  test('contact_access_grants prunes removed or replaced slot phones and preserves surviving slots', async () => {
    const nowIso = new Date().toISOString();
    await setRow({
      service_contact_phone: '+19415550202',
      service_contact2_phone: '(941) 555-0303',
      service_contact3_phone: null,
      service_preferences: JSON.stringify({
        login_attested_phone_keys: ['9415550202', '9415550303'],
        admin_verified_login_phone_keys: ['9415550202', '9415550303'],
        contact_access_grants: {
          9415550202: { level: 'full_access', granted_by: 'holder', granted_at: nowIso, last_used_at: nowIso },
          9415550303: { level: 'full_access', granted_by: 'admin', granted_at: nowIso, last_used_at: nowIso },
        },
      }),
    });
    // Removing slot 1 prunes 9415550202 from login_attested, admin_verified_login, and contact_access_grants.
    await setRow({ service_contact_phone: null });
    const row = await db('customers').where({ id: customerId }).first('service_preferences');
    const prefs = typeof row.service_preferences === 'string' ? JSON.parse(row.service_preferences) : row.service_preferences;
    expect(prefs.login_attested_phone_keys).toEqual(['9415550303']);
    expect(prefs.admin_verified_login_phone_keys).toEqual(['9415550303']);
    expect(Object.keys(prefs.contact_access_grants)).toEqual(['9415550303']);

    // Re-adding 9415550202 later must NOT restore its grant or admin login key.
    await setRow({ service_contact_phone: '+1 (941) 555-0202' });
    const rowAfter = await db('customers').where({ id: customerId }).first('service_preferences');
    const prefsAfter = typeof rowAfter.service_preferences === 'string' ? JSON.parse(rowAfter.service_preferences) : rowAfter.service_preferences;
    expect(prefsAfter.admin_verified_login_phone_keys).toEqual(['9415550303']);
    expect(Object.keys(prefsAfter.contact_access_grants)).toEqual(['9415550303']);
  });
});
