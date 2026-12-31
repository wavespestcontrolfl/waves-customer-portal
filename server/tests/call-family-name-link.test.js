/**
 * Owner ruling 2026-10-08 (suggest-only): a family member who calls for a parent or relative by
 * full name gets ONE advisory `family_account_candidates` card listing the live accounts with
 * that exact name (address-match marked). Nothing is linked, saved, texted or enrolled.
 *
 * Audited case (synthetic here): a daughter called for her mother by full name; the call linked
 * to no account and the accepted visit was never booked.
 *
 * Matching and the card are tested against real Postgres when DATABASE_URL is set (CI), inside a
 * rolled-back transaction; the processor wiring is pinned structurally (processRecording cannot
 * run end to end in a test). Synthetic names, numbers and addresses only.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const fs = require('fs');
const { testPhone } = require('./helpers/test-phone');
const knex = require('knex');
const { randomUUID } = require('crypto');
const {
  pickNamedAccountHolder, normName, fullNameKey, statedAddressCorroborates,
  findLiveCustomersByFullName, suggestFamilyAccounts, fileFamilyAccountCard, CARD_REASON, RETIRE_RULE,
  matchCallerOwnAccounts, OWN_ACCOUNT_REASONS, MAX_OWN_CANDIDATES, RECENT_DAYS,
  matchContactPhoneAccounts, contactPhones,
} = require('../services/call-family-name-link');
const { buildTriageItem } = require('../services/call-routing-gates');

const source = fs.readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
const moduleSource = fs.readFileSync(require.resolve('../services/call-family-name-link'), 'utf8');

describe('pickNamedAccountHolder', () => {
  const mother = { first_name: 'Angelina', last_name: 'Testerson', role: 'family_member' };
  const caller = { first_name: 'Dana', last_name: 'Lee' };

  test('a family caller who names one relative by full name yields that person', () => {
    expect(pickNamedAccountHolder({ callerRelationship: 'family_member', caller, secondaryContacts: [mother] }))
      .toMatchObject({ first_name: 'Angelina', last_name: 'Testerson' });
  });
  test('only a family_member caller qualifies', () => {
    for (const rel of ['owner', 'tenant', 'other', 'real_estate_agent', 'spouse_partner', null, undefined]) {
      expect(pickNamedAccountHolder({ callerRelationship: rel, caller, secondaryContacts: [mother] })).toBeNull();
    }
  });
  test('a first name alone, or a last name alone, is not a full name', () => {
    expect(pickNamedAccountHolder({ callerRelationship: 'family_member', caller, secondaryContacts: [{ first_name: 'Angelina', role: 'family_member' }] })).toBeNull();
    expect(pickNamedAccountHolder({ callerRelationship: 'family_member', caller, secondaryContacts: [{ last_name: 'Testerson', role: 'family_member' }] })).toBeNull();
  });
  test('a named party with an arranger or transaction role is never the account holder', () => {
    for (const role of ['real_estate_agent', 'lender', 'tenant', 'home_buyer', 'landlord', 'property_manager']) {
      expect(pickNamedAccountHolder({ callerRelationship: 'family_member', caller, secondaryContacts: [{ ...mother, role }] })).toBeNull();
    }
  });
  test('two different named relatives are ambiguous: no holder', () => {
    const aunt = { first_name: 'Rosa', last_name: 'Testerson', role: 'family_member' };
    expect(pickNamedAccountHolder({ callerRelationship: 'family_member', caller, secondaryContacts: [mother, aunt] })).toBeNull();
  });
  test('the same person listed twice is one holder, whatever the case or spacing', () => {
    const again = { first_name: ' angelina ', last_name: 'TESTERSON', role: 'unknown' };
    expect(pickNamedAccountHolder({ callerRelationship: 'family_member', caller, secondaryContacts: [mother, again] })).not.toBeNull();
  });
  test('the caller copied into the second-person slot is not the holder', () => {
    expect(pickNamedAccountHolder({ callerRelationship: 'family_member', caller, secondaryContacts: [{ ...caller, role: 'family_member' }] })).toBeNull();
  });
  test('normName and fullNameKey ignore case and repeated whitespace only', () => {
    expect(normName('  Mary   ANN ')).toBe('mary ann');
    expect(fullNameKey({ first_name: 'Mary Ann', last_name: 'Testerson' })).toBe('mary ann|testerson');
    expect(fullNameKey({ first_name: 'Angelina', last_name: 'Testerson' })).not.toBe(fullNameKey({ first_name: 'Angelina', last_name: 'Testersen' }));
  });
});

describe('statedAddressCorroborates (marks "address matches" on a candidate)', () => {
  const onFile = { address_line1: '100 Example Loop', city: 'Sarasota', zip: '34240' };
  test('same house number and street, with or without the suffix, case-insensitive', () => {
    expect(statedAddressCorroborates({ street_line_1: '100 example loop', city: 'Sarasota', postal_code: '34240' }, onFile)).toBe(true);
    expect(statedAddressCorroborates({ street_line_1: '100 Example' }, onFile)).toBe(true);
  });
  test('no stated street, or a different house number or street, does not', () => {
    expect(statedAddressCorroborates(null, onFile)).toBe(false);
    expect(statedAddressCorroborates({ city: 'Sarasota' }, onFile)).toBe(false);
    expect(statedAddressCorroborates({ street_line_1: '102 Example Loop' }, onFile)).toBe(false);
    expect(statedAddressCorroborates({ street_line_1: '100 Other Street' }, onFile)).toBe(false);
    expect(statedAddressCorroborates({ street_line_1: '100 Example Loop' }, { address_line1: null })).toBe(false);
  });
  test('a stated ZIP or city that disagrees with the account does not', () => {
    expect(statedAddressCorroborates({ street_line_1: '100 Example Loop', postal_code: '34202' }, onFile)).toBe(false);
    expect(statedAddressCorroborates({ street_line_1: '100 Example Loop', city: 'Bradenton' }, onFile)).toBe(false);
  });
  test('a stated unit must equal the stored unit, in any position; a unit against a unit-less record fails', () => {
    const condo = { address_line1: '100 Example Loop', address_line2: 'Apt 4B', city: 'Sarasota', zip: '34240' };
    expect(statedAddressCorroborates({ street_line_1: '100 Example Loop', street_line_2: 'Unit 5C' }, condo)).toBe(false);
    expect(statedAddressCorroborates({ street_line_1: '100 Example Loop Apt 5C' }, condo)).toBe(false);
    expect(statedAddressCorroborates({ street_line_1: '100 Example Loop', street_line_2: '#4b' }, condo)).toBe(true);
    expect(statedAddressCorroborates({ street_line_1: '100 Example Loop' }, condo)).toBe(true);
    const legacy = { address_line1: 'Apt 4B, 100 Example Loop', address_line2: null, city: 'Sarasota', zip: '34240' };
    expect(statedAddressCorroborates({ street_line_1: '100 Example Loop', street_line_2: 'Apt 4B' }, legacy)).toBe(true);
    expect(statedAddressCorroborates({ street_line_1: '100 Example Loop', street_line_2: 'Apt 9' }, legacy)).toBe(false);
    expect(statedAddressCorroborates({ street_line_1: '100 Example Loop', street_line_2: 'Apt 9' }, onFile)).toBe(false);
  });
});

describe('the card is advisory in the customer-field lane', () => {
  test('family_account_candidates', () => {
    const item = buildTriageItem({
      callLogId: randomUUID(), flag: 'family_account_candidates', severity: 'advisory', extraPayload: { account_holder_name: 'Angelina Testerson' },
    });
    expect(item).toMatchObject({ reason_code: 'family_account_candidates', severity: 'advisory', category: 'customer_field_conflict' });
    expect(JSON.parse(item.payload).account_holder_name).toBe('Angelina Testerson');
  });
});

describe('suggest-only: nothing is written but the card', () => {
  test('the module writes only triage cards: no link, contact, opt-in, text or enrollment, and no gate', () => {
    const code = moduleSource.split('\n').filter((line) => !line.trim().startsWith('*') && !line.trim().startsWith('//') && !line.trim().startsWith('/*')).join('\n');
    expect(code).not.toMatch(/persistCallSecondaryContact|recipient_optin|sendCustomerMessage|forShare|GATE_CALL_FAMILY_NAME_LINK|jsonb_set/);
    // every write targets triage_items (plus the call-review aggregate helper); never customers or call_log
    expect(code).not.toMatch(/trx\('customers'\)\.(update|insert)|conn\('customers'\)\.(update|insert)|trx\('call_log'\)\.update|conn\('call_log'\)\.update/);
    expect(code).toContain("'triage_items'");
  });
  test('the processor makes one short call before the customer is created, and has no family-link state', () => {
    const call = source.indexOf("require('./call-family-name-link').fileFamilyAccountCard({");
    expect(call).toBeGreaterThan(0);
    expect(call).toBeLessThan(source.indexOf('const sharedPhoneAmbiguity = {};'));
    expect(call).toBeLessThan(source.indexOf('if (!customerId && phone && !explicitUnlink) {'));
    expect(source).toContain('if (!customerLinkOverride) {');
    expect(source).toContain('statedAddress: v2StatedServiceAddressRaw');
    for (const gone of ['familyNameLink', 'adoptFamilyNameLink', 'tryFamilyNameLink', 'suppressCallerIdentity', 'scrubCallerIdentity', 'family_name_link', 'callFamilyNameLinkLive']) {
      expect(source).not.toContain(gone);
    }
    expect(fs.readFileSync(require.resolve('../config/feature-gates'), 'utf8')).not.toContain('FAMILY_NAME_LINK');
  });
});

describe('the suggestion has its own resolution (a verdict must not close it or the call\'s other cards)', () => {
  const triage = fs.readFileSync(require.resolve('../routes/admin-triage'), 'utf8');
  test('/verdict refuses family_account_candidates with a 400', () => {
    expect(triage).toMatch(/family_account_candidates: 'This card suggests accounts for a family caller, not a call verdict/);
    const at = triage.indexOf('if (NOT_A_VERDICT_MESSAGES[item.reason_code]) {');
    expect(at).toBeGreaterThan(0);
    expect(triage.slice(at, at + 200)).toContain('res.status(400)');
  });
  test('the call-wide verdict sweep leaves it alone', () => {
    const at = triage.indexOf(".whereNotIn('reason_code', [\n          'email_bounce_reverify'");
    expect(at).toBeGreaterThan(0);
    expect(triage.slice(at, at + 700)).toContain("'family_account_candidates'");
  });
  test('techs: the card is hidden from the list and counts and refused on every transition (admin-only reasons)', () => {
    expect(triage).toContain("const ADMIN_ONLY_REASONS = ['property_role_confirm', 'family_account_candidates', 'name_spelling_differs', 'call_prepay_choice', 'call_phone_yes', 'unresolved_billing_party', 'new_number_booking'];");
    expect(triage).toContain("q.whereNotIn('triage_items.reason_code', ADMIN_ONLY_REASONS)");
    expect(triage).toContain("q.whereNotIn('reason_code', ADMIN_ONLY_REASONS)");
    expect(triage).toContain('if (guarded && ADMIN_ONLY_REASONS.includes(guarded.reason_code)) {');
    const client = fs.readFileSync(require.resolve('../../client/src/pages/admin/TriageInboxTabV2.jsx'), 'utf8');
    expect(client).toContain('const ADMIN_RESOLVE_REASONS = new Set(["missing_first_name", "family_account_candidates", "name_spelling_differs", "call_prepay_choice", "call_phone_yes", "unresolved_billing_party", "new_number_booking"]);');
    const branch = client.slice(client.indexOf(') : isAdminResolveCard ? ('));
    expect(branch.slice(0, 600)).toContain('isAdmin ? (');
  });
  test('Resolve / Dismiss bind to the version the operator saw (expected_updated_at), via the version-bound reason set', () => {
    expect(triage).toMatch(/const VERSION_BOUND_REASONS = \[[\s\S]*?'family_account_candidates',(?:\s*'name_spelling_differs',)?(?:\s*'call_prepay_choice',)?(?:\s*'call_phone_yes',)?(?:\s*'new_number_booking',)?\s*\];/);
    expect(triage).toContain('if (VERSION_BOUND_REASONS.includes(item.reason_code)');
    expect(triage).toContain('|| emailReviewCard');
    expect(triage).toContain("return { outcome: 'stale_version' };");
  });
  test('a merged candidate opens its survivor: the list resolves customer_ids for this card too', () => {
    expect(triage).toContain("const OWED_CUSTOMER_LIST_REASONS = ['missing_first_name', 'family_account_candidates', 'name_spelling_differs', 'new_number_booking'];");
    expect(triage).toContain('items.filter((i) => OWED_CUSTOMER_LIST_REASONS.includes(i.reason_code))');
  });
  test('the inbox: no verdict badge or Accept / Deny, own evidence component, looked up by reason', () => {
    const client = fs.readFileSync(require.resolve('../../client/src/pages/admin/TriageInboxTabV2.jsx'), 'utf8');
    expect(client).toMatch(/const NO_VERDICT_REASONS = new Set\([\s\S]*?"family_account_candidates"[\s\S]*?\]\);/);
    expect(client).toContain('!isNoVerdictCard && !isVisitProposal && !isStreetLevelHoldCard');
    expect(client).toContain('const EVIDENCE_BY_REASON = { family_account_candidates: FamilyEvidence, name_spelling_differs: NameSpellingEvidence, last_name_heard_differently: HeardLastNameEvidence, secondary_contact_captured: SecondContactEvidence, call_prepay_choice: CallPrepayEvidence, call_phone_yes: PhoneYesEvidence, new_number_booking: NewNumberEvidence, booking_long_drive: LongDriveEvidence };');
    expect(client).toContain('EVIDENCE_BY_REASON[item.reason_code] || ConfirmEvidence');
  });
});

// 2026-10-12 call audit: a caller on an unknown number gave the homeowner's number, which was
// the phone on an existing account; the call became a new lead.
describe('contactPhones (numbers the caller gave for other people)', () => {
  const call = { from_phone: '+19415550101' };
  const person = (phone, over = {}) => ({ first_name: 'Angelina', last_name: 'Testerson', role: 'unknown', phone_e164: phone, ...over });
  test('one entry per distinct number, with both stored forms of a NANP number', () => {
    expect(contactPhones({
      call,
      v2CanonicalExtraction: { secondary_contact: person('+19415550177'), secondary_contacts: [person('+19415550177')] },
    })).toEqual([{ phone: '+19415550177', forms: ['19415550177', '9415550177'] }]);
  });
  test('the line the call arrived on is never a contact phone; a copied callback number still is', () => {
    expect(contactPhones({ call, v2CanonicalExtraction: { secondary_contact: person('+19415550101') } })).toEqual([]);
    // The model slip that copies the other person's number into the caller's callback slot
    // must not hide it: extracted.phone is not consulted.
    expect(contactPhones({ call, extracted: { phone: '+19415550177' }, v2CanonicalExtraction: { secondary_contact: person('+19415550177') } })).toHaveLength(1);
  });
  test('an international number keeps its full digits and never a ten-digit form', () => {
    expect(contactPhones({ call, v2CanonicalExtraction: { secondary_contact: person('+442079460958') } }))
      .toEqual([{ phone: '+442079460958', forms: ['442079460958'] }]);
  });
  test('a mirror entry that conflicts with the canonical contact is dropped; later entries are kept', () => {
    const out = contactPhones({
      call,
      v2CanonicalExtraction: {
        secondary_contact: person('+19415550177'),
        secondary_contacts: [
          { first_name: 'Someone', last_name: 'Else', role: 'unknown', phone_e164: '+19415550155' },
          { first_name: 'Third', last_name: 'Person', role: 'tenant', phone_e164: '+19415550166' },
        ],
      },
    });
    expect(out.map((p) => p.phone)).toEqual(['+19415550177', '+19415550166']);
  });
  test('no second person, or one without a number: nothing', () => {
    expect(contactPhones({ call, v2CanonicalExtraction: null })).toEqual([]);
    expect(contactPhones({ call, v2CanonicalExtraction: { secondary_contact: person(null) } })).toEqual([]);
  });
});

const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('family account suggestions on PostgreSQL', () => {
  jest.setTimeout(30000);
  let database; let trx;
  beforeAll(() => { database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 1 } }); });
  beforeEach(async () => { trx = await database.transaction(); });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await database.destroy(); });

  async function customer(over = {}) {
    const id = randomUUID();
    await trx('customers').insert({
      id,
      first_name: 'Angelina',
      last_name: 'Testerson',
      phone: testPhone(),
      city: 'Sarasota',
      address_line1: '100 Example Loop',
      zip: '34240',
      pipeline_stage: 'active_customer',
      active: true,
      ...over,
    });
    return id;
  }
  async function call(over = {}) {
    const id = randomUUID();
    await trx('call_log').insert({ id, customer_id: null, metadata: {}, ...over });
    return id;
  }
  const input = (callLogId, over = {}) => ({
    call: { id: callLogId, from_phone: '+19415550101', customer_id: null },
    extracted: { first_name: 'Dana', last_name: 'Lee', is_voicemail: false },
    v2CanonicalExtraction: {
      caller: { relationship_to_property: 'family_member' },
      secondary_contact: { first_name: 'Angelina', last_name: 'Testerson', role: 'family_member' },
      meta: { call_summary: 'x' },
    },
    statedAddress: { street_line_1: '100 Example Loop', city: 'Sarasota', postal_code: '34240' },
    phone: '+19415550102',
    phones: ['+19415550102', '+19415550101'],
    isOutbound: false,
    conn: trx,
    ...over,
  });

  test('one live match: ONE advisory card with the caller, the named holder, the customer id and the address mark; the rest untouched', async () => {
    const mom = await customer();
    const before = await trx('customers').where({ id: mom }).first();
    const callLogId = await call();
    const out = await fileFamilyAccountCard(input(callLogId));
    expect(out.candidates).toEqual([{ id: String(mom), name: 'Angelina Testerson', city: 'Sarasota', address_matches: true }]);
    const cards = await trx('triage_items').where({ call_log_id: callLogId });
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ reason_code: 'family_account_candidates', severity: 'advisory', status: 'open' });
    expect(cards[0].payload).toMatchObject({
      account_holder_name: 'Angelina Testerson',
      caller_name: 'Dana Lee',
      caller_phone: '+19415550101',
      caller_callback_phone: '+19415550102',
      customer_ids: [String(mom)],
      reason: CARD_REASON,
    });
    expect(cards[0].payload.holder_candidates).toEqual([{ id: String(mom), name: 'Angelina Testerson', city: 'Sarasota', address_matches: true }]);
    expect(await trx('customers').where({ id: mom }).first()).toEqual(before);
    const row = await trx('call_log').where({ id: callLogId }).first();
    expect(row.customer_id).toBeNull();
    expect(row.metadata).toEqual({});
    expect(row.review_status).toBe('open'); // counted as review-open while the card is open
    expect(await trx('recipient_optin').where({ customer_id: mom })).toHaveLength(0);
  });

  test('the card says a customer record and visit may exist under the caller, and to move the visit', async () => {
    await customer();
    const callLogId = await call();
    await fileFamilyAccountCard(input(callLogId));
    const [card] = await trx('triage_items').where({ call_log_id: callLogId });
    expect(card.payload.reason).toContain('A customer record and visit may exist under the caller: move the visit to the account holder when you link.');
  });

  test('more than five same-name accounts: five listed and the card says more exist; five or fewer does not', async () => {
    for (let i = 0; i < 6; i += 1) await customer({ city: `City${i}` });
    const many = await suggestFamilyAccounts(input(await call()));
    expect(many.candidates).toHaveLength(5);
    expect(many.more_accounts).toBe(true);
    const callLogId = await call();
    await fileFamilyAccountCard(input(callLogId));
    const [card] = await trx('triage_items').where({ call_log_id: callLogId });
    expect(card.payload.more_accounts).toBe(true);
    expect(card.payload.customer_ids).toHaveLength(5);
    await trx('customers').where({ city: 'City5' }).update({ deleted_at: new Date() });
    expect((await suggestFamilyAccounts(input(await call()))).more_accounts).toBe(false);
  });

  // 2026-10-10 call audit (owner 2026-10-12): three callers on a number no account carried.
  describe('the caller\'s OWN account (suggest only)', () => {
    const CALL_AT = '2026-10-09T19:54:00Z';
    const day = (offset) => new Date(Date.parse(CALL_AT) + offset * 86400000).toISOString().slice(0, 10);
    const own = (callLogId, over = {}) => input(callLogId, {
      call: { id: callLogId, from_phone: '+19415550101', customer_id: null, created_at: CALL_AT },
      extracted: { first_name: 'Robin', last_name: 'Example', is_voicemail: false },
      v2CanonicalExtraction: { caller: { relationship_to_property: 'property_manager' }, call_nature: 'existing_customer_scheduling', meta: { call_summary: 'x' } },
      statedAddress: {},
      ...over,
    });
    const visit = (customerId, over = {}) => trx('scheduled_services').insert({ customer_id: customerId, scheduled_date: day(2), service_type: 'pest', status: 'pending', ...over });

    test('basis 1: the caller\'s exact full name on a live account under another number files the card', async () => {
      const account = await customer({ first_name: 'Robin', last_name: 'Example', city: 'Sampleton' });
      const callLogId = await call();
      const out = await fileFamilyAccountCard(own(callLogId));
      expect(out).toMatchObject({ basis: 'caller_full_name', candidates: [{ id: String(account), name: 'Robin Example', city: 'Sampleton' }] });
      const [card] = await trx('triage_items').where({ call_log_id: callLogId });
      expect(card).toMatchObject({ reason_code: 'family_account_candidates', severity: 'advisory', status: 'open' });
      expect(card.payload).toMatchObject({
        account_holder_name: null, match_basis: 'caller_full_name', caller_name: 'Robin Example',
        customer_ids: [String(account)], reason: OWN_ACCOUNT_REASONS.caller_full_name,
      });
      const row = await trx('call_log').where({ id: callLogId }).first();
      expect(row.customer_id).toBeNull(); // nothing is linked
    });

    test('basis 1 needs a live customer and never matches a number an account already knows or a linked call', async () => {
      await customer({ first_name: 'Robin', last_name: 'Example', pipeline_stage: 'new_lead' });
      expect(await fileFamilyAccountCard(own(await call()))).toBeNull();
      const account = await customer({ first_name: 'Robin', last_name: 'Example', phone: '+19415550101' });
      expect(await fileFamilyAccountCard(own(await call()))).toBeNull();
      await trx('customers').where({ id: account }).update({ phone: '+19415559999' });
      const elsewhere = await customer({ first_name: 'Pat', last_name: 'Other' });
      const linked = await call({ customer_id: elsewhere });
      expect(await fileFamilyAccountCard(own(linked, { call: { id: linked, from_phone: '+19415550101', customer_id: elsewhere, created_at: CALL_AT } }))).toBeNull();
    });

    test('basis 2: an existing-customer call, the caller\'s first name, and a visit within the window, under another last name', async () => {
      const account = await customer({ first_name: 'Robin', last_name: 'Otherwise' });
      await visit(account);
      const out = await matchCallerOwnAccounts(own(await call()));
      expect(out).toMatchObject({ basis: 'caller_first_name_recent_visit', candidates: [{ id: String(account), name: 'Robin Otherwise' }] });
    });

    // Codex r1: the window is counted in Eastern calendar days from the call's ET day.
    test('basis 2 counts the window in Eastern days: a 9 PM ET call is still that ET day', async () => {
      const lateEt = '2026-10-10T01:00:00Z'; // Oct 9, 9 PM ET
      const account = await customer({ first_name: 'Robin', last_name: 'Otherwise' });
      const at = (callLogId) => own(callLogId, { call: { id: callLogId, from_phone: '+19415550101', customer_id: null, created_at: lateEt } });
      await visit(account, { scheduled_date: '2026-10-24' }); // 15 ET days after Oct 9
      expect(await matchCallerOwnAccounts(at(await call()))).toBeNull();
      await visit(account, { scheduled_date: '2026-09-25' }); // exactly 14 ET days before
      expect((await matchCallerOwnAccounts(at(await call()))).basis).toBe('caller_first_name_recent_visit');
    });

    test('basis 2 does not fire: a new-lead call, a visit outside the window, a cancelled visit, or too many first-name matches', async () => {
      const account = await customer({ first_name: 'Robin', last_name: 'Otherwise' });
      await visit(account, { scheduled_date: day(RECENT_DAYS + 3) });
      await visit(account, { scheduled_date: day(1), status: 'cancelled' });
      expect(await matchCallerOwnAccounts(own(await call()))).toBeNull();
      await visit(account, { scheduled_date: day(-3), status: 'completed' });
      const newLead = { caller: {}, call_nature: 'new_lead', meta: {} };
      expect(await matchCallerOwnAccounts(own(await call(), { v2CanonicalExtraction: newLead }))).toBeNull();
      expect((await matchCallerOwnAccounts(own(await call()))).basis).toBe('caller_first_name_recent_visit');
      for (let i = 0; i < MAX_OWN_CANDIDATES; i += 1) await visit(await customer({ first_name: 'Robin', last_name: `Many${i}` }));
      expect(await matchCallerOwnAccounts(own(await call()))).toBeNull();
    });

    test('basis 3: a first name only, the stated city, and a record created in the last two weeks', async () => {
      const recent = new Date(Date.parse(CALL_AT) - 86400000);
      const account = await customer({ first_name: 'Robin', last_name: 'E', city: 'Sampleton', created_at: recent });
      const firstOnly = ({ city = ' sampleton ' } = {}) => ({ extracted: { first_name: 'Robin', city: 'Sampleton', is_voicemail: false }, statedAddress: { city }, v2CanonicalExtraction: { caller: {}, call_nature: 'new_lead', meta: {} } });
      const out = await matchCallerOwnAccounts(own(await call(), firstOnly()));
      expect(out).toMatchObject({ basis: 'caller_first_name_city_recent', candidates: [{ id: String(account), name: 'Robin E', city: 'Sampleton' }] });
      // Another city, no city, an older record, a record created after the call, or a record with no last name: nothing.
      expect(await matchCallerOwnAccounts(own(await call(), firstOnly({ city: 'Elsewhere' })))).toBeNull();
      // No city was SAID: the merged record's city (address validation may have filled it) is not used.
      expect(await matchCallerOwnAccounts(own(await call(), firstOnly({ city: null })))).toBeNull();
      await trx('customers').where({ id: account }).update({ created_at: new Date(Date.parse(CALL_AT) - (RECENT_DAYS + 2) * 86400000) });
      expect(await matchCallerOwnAccounts(own(await call(), firstOnly()))).toBeNull();
      await trx('customers').where({ id: account }).update({ created_at: new Date(Date.parse(CALL_AT) + 3600000) });
      expect(await matchCallerOwnAccounts(own(await call(), firstOnly()))).toBeNull();
      await trx('customers').where({ id: account }).update({ created_at: recent, last_name: null });
      expect(await matchCallerOwnAccounts(own(await call(), firstOnly()))).toBeNull();
    });

    test('the customer this call created for the caller is never its own match; a voicemail, an outbound call or no first name suggests nothing', async () => {
      const mine = await customer({ first_name: 'Robin', last_name: 'Example', phone: '+19415550101' });
      const callLogId = await call({ customer_id: mine, metadata: { created_customer_id: mine } });
      const reprocess = own(callLogId, { call: { id: callLogId, from_phone: '+19415550101', customer_id: mine, created_at: CALL_AT, metadata: { created_customer_id: mine } } });
      expect(await matchCallerOwnAccounts(reprocess)).toBeNull();
      await customer({ first_name: 'Robin', last_name: 'Example' });
      expect((await matchCallerOwnAccounts(reprocess)).basis).toBe('caller_full_name');
      expect(await matchCallerOwnAccounts(own(await call(), { isOutbound: true }))).toBeNull();
      expect(await matchCallerOwnAccounts(own(await call(), { extracted: { first_name: 'Robin', last_name: 'Example', is_voicemail: true } }))).toBeNull();
      expect(await matchCallerOwnAccounts(own(await call(), { extracted: { last_name: 'Example', is_voicemail: false } }))).toBeNull();
    });

    test('the family rule still wins when both could suggest', async () => {
      await customer({ first_name: 'Dana', last_name: 'Lee', phone: '+19415558888' });
      const mom = await customer();
      const out = await fileFamilyAccountCard(input(await call()));
      expect(out.holder).toMatchObject({ first_name: 'Angelina' });
      expect(out.candidates.map((c) => c.id)).toEqual([String(mom)]);
    });
  });

  describe('a number the caller gave for another person (suggest only)', () => {
    const HOLDER_PHONE = '+19415550177';
    const byPhone = (callLogId, over = {}) => input(callLogId, {
      extracted: { first_name: null, last_name: null, phone: '+19415550101', is_voicemail: false },
      v2CanonicalExtraction: {
        caller: { relationship_to_property: 'other' },
        secondary_contact: { first_name: 'Angela', last_name: 'Testersen', role: 'unknown', phone_e164: HOLDER_PHONE },
        meta: { call_summary: 'x' },
      },
      phone: '+19415550101',
      phones: ['+19415550101'],
      ...over,
    });

    test('the number is an account\'s own phone: ONE advisory card on that basis; nothing is linked', async () => {
      const account = await customer({ phone: HOLDER_PHONE });
      const callLogId = await call();
      const out = await fileFamilyAccountCard(byPhone(callLogId));
      expect(out).toMatchObject({ basis: 'contact_phone_on_account', contact_phones: [HOLDER_PHONE], candidates: [{ id: String(account), name: 'Angelina Testerson', address_matches: true, matched_phone: HOLDER_PHONE }] });
      const [card] = await trx('triage_items').where({ call_log_id: callLogId });
      expect(card).toMatchObject({ reason_code: 'family_account_candidates', severity: 'advisory', status: 'open' });
      expect(card.payload).toMatchObject({ match_basis: 'contact_phone_on_account', matched_contact_phones: [HOLDER_PHONE], customer_ids: [String(account)], reason: OWN_ACCOUNT_REASONS.contact_phone_on_account });
      expect((await trx('call_log').where({ id: callLogId }).first()).customer_id).toBeNull();
    });

    test('the number copied into the caller\'s callback slot still files the card; a known calling line does not', async () => {
      const account = await customer({ phone: HOLDER_PHONE });
      const copied = await fileFamilyAccountCard(byPhone(await call(), { phone: HOLDER_PHONE }));
      expect(copied).toMatchObject({ basis: 'contact_phone_on_account', candidates: [{ id: String(account) }] });
      // The line the call arrived on already belongs to an account: no card.
      await customer({ first_name: 'Pat', last_name: 'Other', phone: '+19415550101' });
      expect(await fileFamilyAccountCard(byPhone(await call()))).toBeNull();
    });

    test('the secondary phone counts; a service-contact slot, an inactive or a deleted account does not', async () => {
      const account = await customer({ secondary_phone: '(941) 555-0177' });
      expect((await matchContactPhoneAccounts(byPhone(await call()))).candidates.map((c) => c.id)).toEqual([String(account)]);
      await trx('customers').where({ id: account }).update({ secondary_phone: null, service_contact_phone: HOLDER_PHONE });
      expect(await matchContactPhoneAccounts(byPhone(await call()))).toBeNull();
      await trx('customers').where({ id: account }).update({ phone: HOLDER_PHONE, active: false });
      expect(await matchContactPhoneAccounts(byPhone(await call()))).toBeNull();
      await trx('customers').where({ id: account }).update({ active: true, deleted_at: new Date() });
      expect(await matchContactPhoneAccounts(byPhone(await call()))).toBeNull();
    });

    test('more accounts than the cap, a voicemail or an outbound call suggests nothing', async () => {
      for (let i = 0; i <= MAX_OWN_CANDIDATES; i += 1) await customer({ phone: HOLDER_PHONE, city: `City${i}` });
      expect(await matchContactPhoneAccounts(byPhone(await call()))).toBeNull();
      await trx('customers').where({ city: 'City0' }).update({ deleted_at: new Date() });
      expect((await matchContactPhoneAccounts(byPhone(await call()))).candidates).toHaveLength(MAX_OWN_CANDIDATES);
      expect(await matchContactPhoneAccounts(byPhone(await call(), { isOutbound: true }))).toBeNull();
      expect(await matchContactPhoneAccounts(byPhone(await call(), { extracted: { is_voicemail: true } }))).toBeNull();
    });

    test('the family rule still wins; the number wins over the caller\'s own name', async () => {
      const byNumber = await customer({ first_name: 'Pat', last_name: 'Other', phone: HOLDER_PHONE });
      const mom = await customer();
      const family = await fileFamilyAccountCard(input(await call(), {
        v2CanonicalExtraction: {
          caller: { relationship_to_property: 'family_member' },
          secondary_contact: { first_name: 'Angelina', last_name: 'Testerson', role: 'family_member', phone_e164: HOLDER_PHONE },
          meta: { call_summary: 'x' },
        },
      }));
      expect(family.holder).toMatchObject({ first_name: 'Angelina' });
      expect(family.candidates.map((c) => c.id)).toEqual([String(mom)]);
      await customer({ first_name: 'Robin', last_name: 'Example', phone: '+19415558888' });
      const out = await fileFamilyAccountCard(byPhone(await call(), { extracted: { first_name: 'Robin', last_name: 'Example', phone: '+19415550101', is_voicemail: false } }));
      expect(out).toMatchObject({ basis: 'contact_phone_on_account', candidates: [{ id: String(byNumber) }] });
    });
  });

  describe('reprocess: refresh the open card, retire it when the suggestion is gone', () => {
    const TOKEN = 'proc-token-a';
    const withToken = (callLogId, over = {}) => ({ ...input(callLogId), procToken: TOKEN, ...over });
    const callWithToken = (over = {}) => call({ processing_token: TOKEN, ...over });

    test('a still-true suggestion updates the open card payload in place (one card)', async () => {
      const mom = await customer();
      const callLogId = await callWithToken();
      await fileFamilyAccountCard(withToken(callLogId));
      const [first] = await trx('triage_items').where({ call_log_id: callLogId });
      await trx('customers').where({ id: mom }).update({ city: 'Venice' });
      await fileFamilyAccountCard(withToken(callLogId));
      const cards = await trx('triage_items').where({ call_log_id: callLogId });
      expect(cards).toHaveLength(1);
      expect(cards[0].id).toBe(first.id);
      expect(cards[0].payload.holder_candidates[0].city).toBe('Venice');
    });

    test('the refresh also works after this pass created a customer for the caller (call linked, number now known)', async () => {
      const mom = await customer();
      const callLogId = await callWithToken();
      await fileFamilyAccountCard(withToken(callLogId));
      const daughter = await customer({ first_name: 'Dana', last_name: 'Lee', phone: '+19415550101', address_line1: '9 Elsewhere Ct' });
      await trx('call_log').where({ id: callLogId }).update({ customer_id: daughter });
      await trx('customers').where({ id: mom }).update({ city: 'Venice' });
      await fileFamilyAccountCard(withToken(callLogId, { call: { id: callLogId, from_phone: '+19415550101', customer_id: daughter } }));
      const cards = await trx('triage_items').where({ call_log_id: callLogId });
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ status: 'open' });
      expect(cards[0].payload.holder_candidates[0].city).toBe('Venice');
    });

    test('the suggestion disappearing (no longer a family call, or no match) retires the open card as an auto-dismiss', async () => {
      const mom = await customer();
      for (const gone of [
        // No stated address either: the address basis does not depend on the relationship, so it would keep the card.
        { statedAddress: null, v2CanonicalExtraction: { caller: { relationship_to_property: 'other' }, meta: {} } },
        { extracted: { first_name: 'Dana', last_name: 'Lee', is_voicemail: true } },
      ]) {
        const callLogId = await callWithToken();
        await fileFamilyAccountCard(withToken(callLogId));
        await fileFamilyAccountCard(withToken(callLogId, gone));
        const [card] = await trx('triage_items').where({ call_log_id: callLogId });
        expect(card).toMatchObject({ status: 'dismissed', resolution_source: 'auto', resolution_rule: RETIRE_RULE });
        expect((await trx('call_log').where({ id: callLogId }).first()).review_status).toBe('dismissed');
      }
      const noMatchCall = await callWithToken();
      await fileFamilyAccountCard(withToken(noMatchCall));
      await trx('customers').where({ id: mom }).update({ deleted_at: new Date() });
      await fileFamilyAccountCard(withToken(noMatchCall));
      expect((await trx('triage_items').where({ call_log_id: noMatchCall }))[0]).toMatchObject({ status: 'dismissed', resolution_rule: RETIRE_RULE });
    });

    test('an in_progress card is never touched, refreshed or retired', async () => {
      await customer();
      const callLogId = await callWithToken();
      await fileFamilyAccountCard(withToken(callLogId));
      await trx('triage_items').where({ call_log_id: callLogId }).update({ status: 'in_progress' });
      const [before] = await trx('triage_items').where({ call_log_id: callLogId });
      await fileFamilyAccountCard(withToken(callLogId, { extracted: { first_name: 'Dana', last_name: 'Lee', is_voicemail: true } }));
      await fileFamilyAccountCard(withToken(callLogId, { statedAddress: { street_line_1: '9 Nowhere Ct' } }));
      const cards = await trx('triage_items').where({ call_log_id: callLogId });
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ status: 'in_progress' });
      expect(cards[0].payload).toEqual(before.payload);
    });

    test('a card an operator closed is not reopened; a card the sweep retired is re-filed when the suggestion returns', async () => {
      await customer();
      const handled = await callWithToken();
      await fileFamilyAccountCard(withToken(handled));
      await trx('triage_items').where({ call_log_id: handled }).update({ status: 'dismissed', resolution_source: 'human' });
      await fileFamilyAccountCard(withToken(handled));
      expect(await trx('triage_items').where({ call_log_id: handled, status: 'open' })).toHaveLength(0);
      const swept = await callWithToken();
      await fileFamilyAccountCard(withToken(swept));
      await fileFamilyAccountCard(withToken(swept, { statedAddress: null, v2CanonicalExtraction: { caller: { relationship_to_property: 'other' }, meta: {} } }));
      expect(await trx('triage_items').where({ call_log_id: swept, status: 'open' })).toHaveLength(0);
      await fileFamilyAccountCard(withToken(swept));
      expect(await trx('triage_items').where({ call_log_id: swept, status: 'open' })).toHaveLength(1);
    });

    test('a card closed by a recording swap (no resolution source) is re-filed; one an operator closed (human) is not', async () => {
      await customer();
      const swapped = await callWithToken();
      await fileFamilyAccountCard(withToken(swapped));
      await trx('triage_items').where({ call_log_id: swapped }).update({ status: 'resolved', resolution_source: null });
      await fileFamilyAccountCard(withToken(swapped));
      expect(await trx('triage_items').where({ call_log_id: swapped, status: 'open' })).toHaveLength(1);
    });

    test('the customer THIS call created for the caller does not hide the suggestion on a reprocess of the same call', async () => {
      await customer();
      const daughter = await customer({ first_name: 'Dana', last_name: 'Lee', phone: '+19415550101', address_line1: '9 Elsewhere Ct' });
      const created = await callWithToken({ customer_id: daughter, metadata: { created_customer_id: String(daughter) } });
      const out = await fileFamilyAccountCard(withToken(created, {
        call: { id: created, from_phone: '+19415550101', customer_id: daughter, metadata: { created_customer_id: String(daughter) } },
      }));
      expect(out).not.toBeNull();
      expect(await trx('triage_items').where({ call_log_id: created, status: 'open' })).toHaveLength(1);
      // a customer someone ELSE linked (no created marker) still hides it
      const linked = await callWithToken({ customer_id: daughter });
      expect(await fileFamilyAccountCard(withToken(linked, { call: { id: linked, from_phone: '+19415550101', customer_id: daughter, metadata: {} } }))).toBeNull();
      // and an unrelated known number still hides it even for a call that created a customer
      const other = await customer({ first_name: 'Other', last_name: 'Person', phone: '+19415550150' });
      const created2 = await callWithToken({ customer_id: daughter, metadata: { created_customer_id: String(daughter) } });
      expect(await fileFamilyAccountCard(withToken(created2, {
        phone: '+19415550150',
        call: { id: created2, from_phone: '+19415550101', customer_id: daughter, metadata: { created_customer_id: String(daughter) } },
      }))).toBeNull();
      expect(other).toBeTruthy();
    });

    test('a pass that lost the processing claim writes nothing', async () => {
      await customer();
      const callLogId = await call({ processing_token: 'someone-else' });
      await fileFamilyAccountCard(withToken(callLogId));
      expect(await trx('triage_items').where({ call_log_id: callLogId })).toHaveLength(0);
    });
  });

  test('a second filing for the same call adds no second card', async () => {
    await customer();
    const callLogId = await call();
    await fileFamilyAccountCard(input(callLogId));
    await fileFamilyAccountCard(input(callLogId));
    expect(await trx('triage_items').where({ call_log_id: callLogId })).toHaveLength(1);
  });

  test('two live matches are both listed, only the one at the stated address is marked; a different stated address marks none', async () => {
    const a = await customer({ city: 'Sarasota' });
    const b = await customer({ city: 'Bradenton', address_line1: '4313 Other Dr', zip: '34205' });
    const out = await suggestFamilyAccounts(input(await call()));
    expect(out.candidates.map((c) => [c.id, c.address_matches]).sort()).toEqual([[String(a), true], [String(b), false]].sort());
    const none = await suggestFamilyAccounts(input(await call(), { statedAddress: { street_line_1: '9 Nowhere Ct' } }));
    expect(none.candidates).toHaveLength(2);
    expect(none.candidates.every((c) => c.address_matches === false)).toBe(true);
    const noAddress = await suggestFamilyAccounts(input(await call(), { statedAddress: null }));
    expect(noAddress.candidates.every((c) => c.address_matches === false)).toBe(true);
  });

  test('no live match: no card (soft-deleted, inactive, lead-stage and near-name rows never match)', async () => {
    await customer({ deleted_at: new Date() });
    await customer({ active: false });
    await customer({ pipeline_stage: 'new_lead' });
    await customer({ first_name: 'Angela' });
    const callLogId = await call();
    // The stated address is left out: the live near-name row sits at it, which is the address basis's match.
    expect(await fileFamilyAccountCard(input(callLogId, { statedAddress: null }))).toBeNull();
    expect(await trx('triage_items').where({ call_log_id: callLogId })).toHaveLength(0);
  });

  test('case and whitespace differences match; no fuzzy match', async () => {
    const mom = await customer({ first_name: '  angelina ', last_name: 'TESTERSON  ' });
    const rows = await findLiveCustomersByFullName(trx, { first_name: 'Angelina', last_name: 'Testerson' });
    expect(rows.map((r) => String(r.id))).toEqual([String(mom)]);
    expect(await findLiveCustomersByFullName(trx, { first_name: 'Angelin', last_name: 'Testerson' })).toEqual([]);
  });

  test('a number some live account already knows (primary, slot or secondary_phone) gives no card; the inbound ID counts too', async () => {
    await customer();
    await customer({ first_name: 'Slot', last_name: 'Holder', service_contact2_phone: '+19415550177' });
    await customer({ first_name: 'Sec', last_name: 'Holder', secondary_phone: '+19415550166' });
    await customer({ first_name: 'Gone', last_name: 'Customer', phone: '+19415550188', deleted_at: new Date() });
    for (const phone of ['(941) 555-0177', '+19415550166']) {
      expect(await suggestFamilyAccounts(input(await call(), { phones: [phone, '+19415550102'] }))).toBeNull();
      expect(await suggestFamilyAccounts(input(await call(), { phones: ['+19415550102', phone] }))).toBeNull();
    }
    // a retired account does not hold a number
    expect(await suggestFamilyAccounts(input(await call(), { phones: ['+19415550188'] }))).not.toBeNull();
  });

  test('voicemail, outbound, an already-linked call and a non-family caller give no card', async () => {
    await customer();
    const base = input(await call());
    expect(await suggestFamilyAccounts({ ...base, extracted: { ...base.extracted, is_voicemail: true } })).toBeNull();
    expect(await suggestFamilyAccounts({ ...base, isOutbound: true })).toBeNull();
    expect(await suggestFamilyAccounts({ ...base, call: { ...base.call, customer_id: randomUUID() } })).toBeNull();
    // (No stated address: the address basis does not depend on the relationship.)
    expect(await suggestFamilyAccounts({
      ...base, statedAddress: null, v2CanonicalExtraction: { ...base.v2CanonicalExtraction, caller: { relationship_to_property: 'other' } },
    })).toBeNull();
    expect(await suggestFamilyAccounts({ ...base, statedAddress: null, v2CanonicalExtraction: null })).toBeNull();
    expect(await suggestFamilyAccounts(base)).not.toBeNull();
  });

  test('a database error files nothing and never throws (the call proceeds exactly as on main)', async () => {
    const broken = { raw: () => { throw new Error('boom'); }, ...(() => 0) };
    const brokenConn = () => { throw new Error('boom'); };
    brokenConn.raw = broken.raw;
    await expect(fileFamilyAccountCard(input(await call(), { conn: brokenConn }))).resolves.toBeNull();
  });
});
