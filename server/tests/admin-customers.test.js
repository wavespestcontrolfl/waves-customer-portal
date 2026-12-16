const adminCustomersRoute = require('../routes/admin-customers');

const {
  adminMembershipDailyIdempotencyKey,
  adminMembershipStartIdempotencyKey,
  adminNotificationPrefsDbUpdates,
  cadenceFromEstimateLine,
  compactServiceContactSlots,
  customerSearchTerms,
  defaultAnnualPrepayTermStart,
  hasMembership,
  indexServicesForSchedule,
  isSchedulableOneTimeEstimateLine,
  isValidStage,
  stageLifecycleStamps,
  mapCustomerListRow,
  mapPipelineCustomer,
  membershipDetailsChanged,
  normalizeAdminAddressInput,
  scheduleLinesFromEstimate,
  serviceCatalogMatch,
} = adminCustomersRoute._private;

describe('stageLifecycleStamps', () => {
  const TODAY = '2026-06-19';

  test('stamps member_since when first entering a customer stage', () => {
    const s = stageLifecycleStamps('new_lead', 'won', { member_since: null }, { today: TODAY });
    expect(s.member_since).toBe(TODAY);
    expect(s.churned_at).toBeUndefined();
    expect(s.pipeline_stage_changed_at).toBeInstanceOf(Date);
  });

  test('keeps a former customer\'s real member_since (customer→customer move)', () => {
    const s = stageLifecycleStamps('won', 'active_customer', { member_since: '2025-01-01' }, { today: TODAY });
    expect(s.member_since).toBeUndefined();
  });

  test('overwrites a lead\'s intake member_since with the conversion date', () => {
    const s = stageLifecycleStamps('new_lead', 'won', { member_since: '2026-01-01' }, { today: TODAY });
    expect(s.member_since).toBe(TODAY);
  });

  test('reactivating a former customer (churned) keeps its member_since', () => {
    const s = stageLifecycleStamps('churned', 'active_customer', { member_since: '2025-01-01' }, { today: TODAY });
    expect(s.member_since).toBeUndefined();
  });

  test('reactivating a past customer keeps its member_since', () => {
    const s = stageLifecycleStamps('past_customer', 'active_customer', { member_since: '2025-01-01' }, { today: TODAY });
    expect(s.member_since).toBeUndefined();
  });

  test('reactivating a past customer with no recorded start stamps today (best effort)', () => {
    const s = stageLifecycleStamps('past_customer', 'won', { member_since: null }, { today: TODAY });
    expect(s.member_since).toBe(TODAY);
  });

  test('entering a live stage re-activates the row (active: true)', () => {
    const s = stageLifecycleStamps('past_customer', 'active_customer', { member_since: '2025-01-01' }, { today: TODAY });
    expect(s.active).toBe(true);
    const s2 = stageLifecycleStamps('churned', 'won', { member_since: '2025-01-01' }, { today: TODAY });
    expect(s2.active).toBe(true);
  });

  test('archival move to past_customer does NOT touch the active flag', () => {
    const s = stageLifecycleStamps('churned', 'past_customer', { member_since: '2025-01-01' }, { today: TODAY });
    expect(s).not.toHaveProperty('active');
  });

  test('archiving a churned customer as past_customer PRESERVES churn history', () => {
    const s = stageLifecycleStamps('churned', 'past_customer', { member_since: '2025-01-01', churned_at: '2026-03-01' }, { today: TODAY });
    expect(s).not.toHaveProperty('churned_at');
    expect(s).not.toHaveProperty('churn_reason');
    expect(s).not.toHaveProperty('member_since');
  });

  test('lateral archive moves preserve churn history (past_customer → dormant/lost)', () => {
    const toDormant = stageLifecycleStamps('past_customer', 'dormant', { churned_at: '2026-03-01' }, { today: TODAY });
    expect(toDormant).not.toHaveProperty('churned_at');
    expect(toDormant).not.toHaveProperty('churn_episode_id');
    expect(toDormant).not.toHaveProperty('churn_reason');
    const toLost = stageLifecycleStamps('past_customer', 'lost', { churned_at: '2026-03-01' }, { today: TODAY });
    expect(toLost).not.toHaveProperty('churned_at');
  });

  test('reactivating OUT of past_customer still clears a preserved churn stamp', () => {
    const s = stageLifecycleStamps('past_customer', 'active_customer', { member_since: '2025-01-01', churned_at: '2026-03-01' }, { today: TODAY });
    expect(s.churned_at).toBeNull();
    expect(s.churn_reason).toBeNull();
    expect(s).not.toHaveProperty('member_since');
  });

  test('always stamps churned_at (ET date) on churn; reason set to value or null', () => {
    const withReason = stageLifecycleStamps('active_customer', 'churned', { member_since: '2025-01-01' }, { today: TODAY, churnReason: 'moved' });
    expect(withReason.churned_at).toBe(TODAY);
    expect(withReason.churn_reason).toBe('moved');
    // No reason given → churn_reason cleared (don't carry a prior reason).
    const noReason = stageLifecycleStamps('active_customer', 'churned', { member_since: '2025-01-01' }, { today: TODAY });
    expect(noReason.churned_at).toBe(TODAY);
    expect(noReason.churn_reason).toBeNull();
  });

  test('clears the churn stamp on reactivation out of churned', () => {
    const s = stageLifecycleStamps('churned', 'active_customer', { member_since: '2025-01-01' }, { today: TODAY });
    expect(s.churned_at).toBeNull();
    expect(s.churn_reason).toBeNull();
    // The churn EPISODE (cancellation-processor mints it) ends here too.
    expect(s.churn_episode_id).toBeNull();
  });

  test('clears a stale churned_at even when the old stage was not churned', () => {
    const s = stageLifecycleStamps('at_risk', 'active_customer', { member_since: '2025-01-01', churned_at: '2025-06-01' }, { today: TODAY });
    expect(s.churned_at).toBeNull();
    expect(s.churn_reason).toBeNull();
  });

  test('a lead→lead move only touches pipeline_stage_changed_at', () => {
    const s = stageLifecycleStamps('new_lead', 'contacted', { member_since: null }, { today: TODAY });
    expect(Object.keys(s)).toEqual(['pipeline_stage_changed_at']);
  });

  test('a no-op same-stage save returns no stamps (preserves churned_at)', () => {
    expect(stageLifecycleStamps('churned', 'churned', { member_since: '2025-01-01' }, { today: TODAY })).toEqual({});
    expect(stageLifecycleStamps('active_customer', 'active_customer', { member_since: '2025-01-01' }, { today: TODAY })).toEqual({});
  });

  test('a churned→churned re-save still applies a new churn reason', () => {
    expect(stageLifecycleStamps('churned', 'churned', { member_since: '2025-01-01' }, { today: TODAY, churnReason: 'price' }))
      .toEqual({ churn_reason: 'price' });
  });
});

describe('admin customers route helpers', () => {
  test('dedupes matching inline/dedicated units and flags contradictions', () => {
    expect(normalizeAdminAddressInput({
      addressLine1: '123 Main St Apt 4', addressLine2: 'Unit 4', city: 'Sarasota', zip: '34236',
    })).toMatchObject({
      addressLine1: '123 Main St',
      addressLine2: 'Unit 4',
      unitConflict: false,
    });
    expect(normalizeAdminAddressInput({
      addressLine1: '123 Main St Apt 4', addressLine2: 'Unit 5', city: 'Sarasota', zip: '34236',
    }).unitConflict).toBe(true);
  });

  test('validates known customer pipeline stages', () => {
    expect(isValidStage('new_lead')).toBe(true);
    expect(isValidStage('active_customer')).toBe(true);
    expect(isValidStage('not_a_stage')).toBe(false);
  });

  test('anchors a new prepay term after a paid active term but inside an unpaid pending window', () => {
    const today = '2026-06-16';
    // No active term → starts today.
    expect(defaultAnnualPrepayTermStart(null, today)).toBe(today);
    // Paid/active term still covering → start the day after its term_end.
    expect(
      defaultAnnualPrepayTermStart({ status: 'active', term_end: '2026-12-31' }, today),
    ).toBe('2027-01-01');
    // payment_pending (sent-but-unpaid) STILL covering today → cover the same
    // window (term_start), NOT term_end + 1, so the overlap guard rejects a
    // stacked duplicate.
    expect(
      defaultAnnualPrepayTermStart(
        { status: 'payment_pending', term_start: '2026-07-01', term_end: '2027-06-30' },
        today,
      ),
    ).toBe('2026-07-01');
    // An EXPIRED payment_pending window (term_end before today) is moot → start
    // today so a fresh prepay isn't blocked by a stale unpaid row.
    expect(
      defaultAnnualPrepayTermStart(
        { status: 'payment_pending', term_start: '2024-01-01', term_end: '2024-12-31' },
        today,
      ),
    ).toBe(today);
    // A paid term whose window already lapsed → starts today (fresh prepay).
    expect(
      defaultAnnualPrepayTermStart({ status: 'active', term_end: '2026-01-01' }, today),
    ).toBe(today);
  });

  test('tokenizes visible customer-row search phrases', () => {
    expect(customerSearchTerms('14208 Sundial Pl, Lakewood Ranch FL')).toEqual([
      '14208',
      'Sundial',
      'Pl',
      'Lakewood',
      'Ranch',
      'FL',
    ]);
  });

  test('maps pipeline rows to the V2 customer-card contract', () => {
    const changedAt = new Date('2026-05-10T12:00:00Z');
    const mapped = mapPipelineCustomer({
      id: 'customer-1',
      first_name: 'Ada',
      last_name: 'Lovelace',
      account_id: 'account-1',
      profile_label: 'Primary',
      address_line1: '1 Algorithm Way',
      address_line2: 'Suite 2',
      city: 'Sarasota',
      state: 'FL',
      zip: '34236',
      phone: '+19415550100',
      waveguard_tier: 'Gold',
      monthly_rate: '129.50',
      lead_score: 82,
      lead_source: 'referral',
      pipeline_stage_changed_at: changedAt,
      next_follow_up_date: '2026-05-12',
    }, 'estimate_sent');

    expect(mapped).toMatchObject({
      id: 'customer-1',
      firstName: 'Ada',
      lastName: 'Lovelace',
      name: 'Ada Lovelace',
      accountId: 'account-1',
      profileLabel: 'Primary',
      address: '1 Algorithm Way, Suite 2, Sarasota, FL 34236',
      monthlyRate: 129.5,
      pipelineStage: 'estimate_sent',
      stageEnteredAt: changedAt,
    });
  });

  test('maps customer list rows with editable service-contact fields', () => {
    const mapped = mapCustomerListRow({
      id: 'customer-1',
      first_name: 'Ada',
      last_name: 'Lovelace',
      account_id: 'account-1',
      profile_label: 'Primary',
      is_primary_profile: true,
      email: 'ada@example.com',
      phone: '+19415550100',
      city: 'Sarasota',
      address_line1: '1 Algorithm Way',
      address_line2: 'Unit 4',
      state: 'FL',
      zip: '34236',
      waveguard_tier: 'Gold',
      monthly_rate: '129.50',
      service_contact_name: 'Grace Hopper',
      service_contact_phone: '+19415550199',
      service_contact_email: 'grace@example.com',
      services_count: '4',
      service_type_count: '2',
      cards_on_file: '1',
      property_count: '3',
      tags_str: 'gate,pets',
    });

    expect(mapped).toMatchObject({
      id: 'customer-1',
      firstName: 'Ada',
      lastName: 'Lovelace',
      serviceContactName: 'Grace Hopper',
      serviceContactPhone: '+19415550199',
      serviceContactEmail: 'grace@example.com',
      totalServices: 4,
      serviceCount: 2,
      cardsOnFile: 1,
      propertyCount: 3,
      tags: ['gate', 'pets'],
      address: '1 Algorithm Way, Unit 4, Sarasota, FL 34236',
    });
  });

  test('customer list rows carry the canonical membership verdict (hasActivePlan)', () => {
    const row = (extra) => mapCustomerListRow({ id: 'c', first_name: 'Ada', tags_str: '', ...extra });
    // A tiered member with a zero monthly rate IS a member.
    expect(row({ waveguard_tier: 'Gold', monthly_rate: '0' }).hasActivePlan).toBe(true);
    // A legacy member with a positive rate and no tier IS a member.
    expect(row({ waveguard_tier: null, monthly_rate: '129.50' }).hasActivePlan).toBe(true);
    // Sentinel tiers are not members, even with a rate.
    expect(row({ waveguard_tier: 'Commercial', monthly_rate: '129.50' }).hasActivePlan).toBe(false);
    expect(row({ waveguard_tier: 'none', monthly_rate: '129.50' }).hasActivePlan).toBe(false);
    expect(row({ waveguard_tier: null, monthly_rate: '0' }).hasActivePlan).toBe(false);
  });

  test('propertyCount reads 0, never 1, when the list query did not select property_count', () => {
    const mapped = mapCustomerListRow({ id: 'customer-2', first_name: 'Ada', tags_str: '' });
    expect(mapped.propertyCount).toBe(0);
  });

  test('maps slot 2/3 service contacts on customer list rows', () => {
    const mapped = mapCustomerListRow({
      id: 'customer-1',
      first_name: 'Ada',
      service_contact2_name: 'Sam Spouse',
      service_contact2_phone: '+19415550112',
      service_contact2_email: 'sam@example.com',
      service_contact3_name: 'Pat Manager',
      service_contact3_phone: '+19415550113',
      service_contact3_email: 'pat@example.com',
      tags_str: '',
    });

    expect(mapped).toMatchObject({
      serviceContact2Name: 'Sam Spouse',
      serviceContact2Phone: '+19415550112',
      serviceContact2Email: 'sam@example.com',
      serviceContact3Name: 'Pat Manager',
      serviceContact3Phone: '+19415550113',
      serviceContact3Email: 'pat@example.com',
    });
  });

  test('clearing slot 1 promotes slot 2 so no hidden contact keeps notifications', () => {
    const before = {
      service_contact_name: 'Grace Hopper',
      service_contact_phone: '+19415550199',
      service_contact_email: 'grace@example.com',
      service_contact_role: null,
      service_contact2_name: 'Sam Spouse',
      service_contact2_phone: '+19415550112',
      service_contact2_email: 'sam@example.com',
      service_contact2_role: 'spouse_partner',
      service_contact3_name: null,
      service_contact3_phone: null,
      service_contact3_email: null,
      service_contact3_role: null,
    };
    const updates = {
      service_contact_name: '',
      service_contact_phone: '',
      service_contact_email: '',
    };

    compactServiceContactSlots(updates, before);

    expect(updates).toEqual({
      service_contact_name: 'Sam Spouse',
      service_contact_phone: '+19415550112',
      service_contact_email: 'sam@example.com',
      // The person's role travels WITH them through the promotion.
      service_contact_role: 'spouse_partner',
      service_contact2_name: null,
      service_contact2_phone: null,
      service_contact2_email: null,
      service_contact2_role: null,
      service_contact3_name: null,
      service_contact3_phone: null,
      service_contact3_email: null,
      service_contact3_role: null,
      // Identity changed (Grace removed) → the consent artifact no longer
      // describes the stored list, so the save clears it (#2948).
      service_contacts_consent_at: null,
      service_contacts_consent_source: null,
      service_contacts_consent_text_version: null,
    });
  });

  test('a service-contact identity change clears the consent artifact (#2948)', () => {
    const before = {
      service_contact_name: 'Terry Tenant',
      service_contact_phone: '+19415550112',
      service_contact_email: 'terry@example.com',
      service_contacts_consent_at: '2026-07-22T00:00:00Z',
      service_contacts_consent_source: 'portal_account_holder',
      service_contacts_consent_text_version: 'portal-2026-07-22',
    };
    // Admin swaps Terry's phone for a different person's number.
    const updates = {
      service_contact_name: 'Terry Tenant',
      service_contact_phone: '+19415550999',
      service_contact_email: 'terry@example.com',
    };
    compactServiceContactSlots(updates, before);
    expect(updates.service_contacts_consent_at).toBeNull();
    expect(updates.service_contacts_consent_source).toBeNull();
    expect(updates.service_contacts_consent_text_version).toBeNull();
  });

  test('an identity-preserving echo save keeps the consent artifact (#2948)', () => {
    const before = {
      service_contact_name: 'Terry Tenant',
      service_contact_phone: '+19415550112',
      service_contact_email: 'terry@example.com',
      service_contacts_consent_at: '2026-07-22T00:00:00Z',
      service_contacts_consent_source: 'portal_account_holder',
      service_contacts_consent_text_version: 'portal-2026-07-22',
    };
    // Edit form echoes the same people back unchanged (whitespace only).
    const updates = {
      service_contact_name: ' Terry Tenant ',
      service_contact_phone: '+19415550112',
      service_contact_email: 'terry@example.com',
    };
    compactServiceContactSlots(updates, before);
    expect(updates).not.toHaveProperty('service_contacts_consent_at');
    expect(updates).not.toHaveProperty('service_contacts_consent_source');
  });

  test('an echoed shifted list carries the role with the person (codex round-5 P2)', () => {
    // Admin edit form echoes every field: the tenant moved from slot 2 into
    // slot 1, slot 2 cleared, no role fields in the payload. The person's
    // role must follow them; per-slot comparison would have dropped it.
    const before = {
      service_contact_name: 'Rhonda Realtor',
      service_contact_phone: '+19415550100',
      service_contact_email: '',
      service_contact_role: 'real_estate_agent',
      service_contact2_name: 'Terry Tenant',
      service_contact2_phone: '+19415550112',
      service_contact2_email: '',
      service_contact2_role: 'tenant',
    };
    const updates = {
      service_contact_name: 'Terry Tenant',
      service_contact_phone: '+19415550112',
      service_contact_email: '',
      service_contact2_name: '',
      service_contact2_phone: '',
      service_contact2_email: '',
      service_contact3_name: '',
      service_contact3_phone: '',
      service_contact3_email: '',
    };

    compactServiceContactSlots(updates, before);

    expect(updates.service_contact_name).toBe('Terry Tenant');
    expect(updates.service_contact_role).toBe('tenant');
    expect(updates.service_contact2_role).toBeNull();
  });

  test('slot compaction is a no-op when no service-contact column is updated', () => {
    const updates = { city: 'Sarasota' };
    compactServiceContactSlots(updates, {
      service_contact2_name: 'Sam Spouse',
    });
    expect(updates).toEqual({ city: 'Sarasota' });
  });

  test('clearing every slot nulls all service-contact columns', () => {
    const before = {
      service_contact_name: 'Grace Hopper',
      service_contact_phone: '+19415550199',
      service_contact_email: 'grace@example.com',
      service_contact2_name: 'Sam Spouse',
      service_contact2_phone: '+19415550112',
      service_contact2_email: 'sam@example.com',
    };
    const updates = {
      service_contact_name: '',
      service_contact_phone: '',
      service_contact_email: '',
      service_contact2_name: '',
      service_contact2_phone: '',
      service_contact2_email: '',
      service_contact3_name: '',
      service_contact3_phone: '',
      service_contact3_email: '',
    };

    compactServiceContactSlots(updates, before);

    expect(Object.values(updates).every((v) => v === null)).toBe(true);
  });

  test('parses explicit recurring cadence before generic month and annual tokens', () => {
    // Explicitly one-time spellings never fall to the recurring fallback
    // (codex r18 P1): a one-time palm line prefilled 'quarterly' and the
    // modal would create a quarterly series linked to the one-time row.
    expect(cadenceFromEstimateLine({ frequency: 'one_time' }, 'quarterly')).toBe('one_time');
    expect(cadenceFromEstimateLine({ frequency: 'One Time' }, 'quarterly')).toBe('one_time');
    // Every shared cadence-field spelling counts (codex r18 P1 follow-up):
    // { frequencyKey: 'one_time' } etc. must not fall to the quarterly
    // fallback while the catalog match stays one-time.
    expect(cadenceFromEstimateLine({ frequencyKey: 'one_time' }, 'quarterly')).toBe('one_time');
    expect(cadenceFromEstimateLine({ recurring_pattern: 'once' }, 'quarterly')).toBe('one_time');
    expect(cadenceFromEstimateLine({ freq: 'one-time' }, 'quarterly')).toBe('one_time');
    // RECURRING aliases read the same shared vocabulary (codex r18
    // pre-push P0): { frequencyKey: 'semiannual' } must not fall to the
    // quarterly default while catalog validation passes the line.
    expect(cadenceFromEstimateLine({ frequencyKey: 'semiannual' }, 'quarterly')).toBe('semiannual');
    expect(cadenceFromEstimateLine({ recurring_pattern: 'bi_monthly' }, 'quarterly')).toBe('bimonthly');
    expect(cadenceFromEstimateLine({ planFrequency: 'Semi-Annual' }, 'quarterly')).toBe('semiannual');
    expect(cadenceFromEstimateLine({ frequency: 'Bi-Monthly' }, 'quarterly')).toBe('bimonthly');
    expect(cadenceFromEstimateLine({ frequency: 'Triannual (every 4 months)' }, 'quarterly')).toBe('triannual');
    expect(cadenceFromEstimateLine({ frequency: 'Semi-Annual' }, 'quarterly')).toBe('semiannual');
    expect(cadenceFromEstimateLine({ frequency: 'Monthly' }, 'quarterly')).toBe('monthly');
  });

  test('seasonal mosquito (9 visits) maps to the seasonal cadence, not custom/42 (codex r5 P1)', () => {
    // The seasonal9 tier's rows carry frequency 'every_6_weeks'; the modal
    // pre-fill was booking a 42-day series (incl. winter visits) because the
    // booking route creates the series itself and never reaches the
    // converter's forced resolver.
    expect(cadenceFromEstimateLine({
      service: 'mosquito_seasonal',
      name: 'Seasonal Mosquito Control',
      frequency: 'every_6_weeks',
      visitsPerYear: 9,
    }, 'quarterly')).toBe('seasonal_feb_oct');
    // Scoped to mosquito: T&S 9x keeps the every-6-weeks → custom/42 mapping.
    expect(cadenceFromEstimateLine({
      service: 'tree_shrub',
      name: 'Enhanced Tree & Shrub Care Service',
      frequency: 'every_6_weeks',
      visitsPerYear: 9,
    }, 'quarterly')).toBe('every_6_weeks');
    // Monthly mosquito is unaffected.
    expect(cadenceFromEstimateLine({
      service: 'mosquito_monthly',
      name: 'Monthly Mosquito Control',
      frequency: 'monthly',
      visitsPerYear: 12,
    }, 'quarterly')).toBe('monthly');
  });

  test('does not treat one-time or none tiers as memberships', () => {
    expect(hasMembership({ tier: 'One-Time', monthlyRate: 0 })).toBe(false);
    expect(hasMembership({ waveguard_tier: 'one_time', monthly_rate: 0 })).toBe(false);
    expect(hasMembership({ waveguard_tier: 'none', monthly_rate: 129 })).toBe(false);
    expect(hasMembership({ tier: 'Gold', monthlyRate: 0 })).toBe(true);
    expect(hasMembership({ monthlyRate: 129 })).toBe(true);
  });

  test('normalizes membership details before deciding lifecycle sends', () => {
    expect(membershipDetailsChanged(
      { waveguard_tier: 'Gold', monthly_rate: '129.50' },
      { waveguard_tier: 'Gold', monthly_rate: 129.5 },
    )).toBe(false);
    expect(membershipDetailsChanged(
      { waveguard_tier: 'Gold', monthly_rate: '129.50' },
      { waveguard_tier: 'none', monthly_rate: 0 },
    )).toBe(true);
    expect(membershipDetailsChanged(
      { waveguard_tier: 'One-Time', monthly_rate: 0 },
      { waveguard_tier: null, monthly_rate: 0 },
    )).toBe(false);
  });

  test('builds admin membership idempotency keys on the ET business date', () => {
    const eventAt = new Date('2026-05-21T01:30:00.000Z');
    expect(adminMembershipDailyIdempotencyKey(
      'membership.canceled',
      'customer-1',
      'admin',
      eventAt,
    )).toBe('membership.canceled:customer-1:admin:2026-05-20');

    expect(adminMembershipStartIdempotencyKey(
      'customer-1',
      { waveguard_tier: 'none', monthly_rate: 0 },
      { waveguard_tier: 'Gold', monthly_rate: 129 },
      eventAt,
    )).toBe('membership.started:customer-1:admin:2026-05-20:2026-05-21T01:30:00.000Z:none:0:gold:12900');
  });

  test('scopes admin membership-start keys to each admin event', () => {
    const before = { waveguard_tier: 'none', monthly_rate: 0 };
    const after = { waveguard_tier: 'Gold', monthly_rate: 129 };

    expect(adminMembershipStartIdempotencyKey(
      'customer-1',
      before,
      after,
      new Date('2026-05-20T14:00:00.000Z'),
    )).not.toBe(adminMembershipStartIdempotencyKey(
      'customer-1',
      before,
      after,
      new Date('2026-05-20T14:05:00.000Z'),
    ));
  });

  test('excludes billing-only one-time estimate rows from scheduling', () => {
    expect(isSchedulableOneTimeEstimateLine({ service: 'waveguard_setup', price: 199 })).toBe(false);
    expect(isSchedulableOneTimeEstimateLine({ kind: 'discount', price: -50 })).toBe(false);
    expect(isSchedulableOneTimeEstimateLine({ service: 'bed_bug', quoteRequired: true })).toBe(false);
    expect(isSchedulableOneTimeEstimateLine({ label: 'Membership setup fee', amount: 99 })).toBe(false);
    // Rodent bait-station setup is invoiced, never visited — the recurring
    // rodent_bait row is the schedulable program (codex #3591 r8).
    expect(isSchedulableOneTimeEstimateLine({ service: 'rodent_bait_setup', name: 'Bait Station Setup', price: 99, detail: 'One-time $99 setup — waived for WaveGuard members' })).toBe(false);
    expect(isSchedulableOneTimeEstimateLine({ service: 'termite_bait', label: 'Termite bait installation', amount: 499 })).toBe(true);
  });

  test('rodent bait estimate lines route to the quarterly profile-backed service (Codex P2)', () => {
    const serviceIndex = indexServicesForSchedule([
      { id: 1, service_key: 'rodent_bait_quarterly', name: 'Quarterly Rodent Bait Station Service', short_name: 'Rodent Bait', billing_type: 'recurring', frequency: 'quarterly', visits_per_year: 4 },
      { id: 2, service_key: 'rodent_monitoring', name: 'Rodent Monitoring (Monthly)', short_name: 'Rodent Monitor', billing_type: 'recurring', frequency: 'monthly', visits_per_year: 12 },
      { id: 3, service_key: 'termite_bait', name: 'Termite Bait System', short_name: 'Termite Bait' },
    ]);

    // Keyed lines and label-only lines both land on the quarterly service so
    // completion resolves the typed rodent_bait_station profile.
    expect(serviceCatalogMatch({ service: 'rodent_bait' }, serviceIndex)?.service_key).toBe('rodent_bait_quarterly');
    expect(serviceCatalogMatch({ name: 'Rodent Bait Stations' }, serviceIndex)?.service_key).toBe('rodent_bait_quarterly');
    // Explicit monthly monitoring text keeps the monthly service.
    expect(serviceCatalogMatch({ name: 'Monthly rodent monitoring' }, serviceIndex)?.service_key).toBe('rodent_monitoring');
    // Bare "bait station" text no longer satisfies the termite pick — only
    // genuinely termite-worded lines do.
    expect(serviceCatalogMatch({ name: 'Termite bait stations' }, serviceIndex)?.service_key).toBe('termite_bait');
  });

  test('two-application palm lines route to the semiannual recurring row; 1x and cadence-less keep the one-time match (codex #3349 r3 P1)', () => {
    const serviceIndex = indexServicesForSchedule([
      { id: 1, service_key: 'palm_injection', name: 'Palm Injection Service', short_name: 'Palm Injection', billing_type: 'one_time' },
      { id: 2, service_key: 'palm_injection_semiannual', name: 'Semiannual Palm Injection Service', short_name: 'Semiannual Palm', billing_type: 'recurring', frequency: 'semiannual', visits_per_year: 2 },
    ]);

    // The estimator's two-application palm supplement (no frequency field)
    // must land the recurring row, not the exact-key one-time match.
    expect(serviceCatalogMatch({ service: 'palm_injection', name: 'Palm Injection', visitsPerYear: 2 }, serviceIndex)?.service_key).toBe('palm_injection_semiannual');
    // One-application and cadence-less palm lines keep the one-time lane.
    expect(serviceCatalogMatch({ service: 'palm_injection', name: 'Palm Injection', visitsPerYear: 1 }, serviceIndex)?.service_key).toBe('palm_injection');
    expect(serviceCatalogMatch({ service: 'palm_injection', name: 'Palm Injection' }, serviceIndex)?.service_key).toBe('palm_injection');
    // An EXPLICIT one-time palm key beside recurring evidence is a
    // contradiction and stays UNMATCHED (codex r18 pre-push P0) — the
    // prefilled semiannual cadence would submit a recurring series on the
    // one-time id.
    expect(serviceCatalogMatch({ serviceKey: 'palm_injection', service: 'palm_injection', visitsPerYear: 2 }, serviceIndex)).toBeFalsy();
    // An explicit one-time key on a genuinely one-time line keeps its
    // exact match.
    expect(serviceCatalogMatch({ serviceKey: 'palm_injection', service: 'palm_injection', visitsPerYear: 1 }, serviceIndex)?.service_key).toBe('palm_injection');
    expect(serviceCatalogMatch({ serviceKey: 'palm_injection', service: 'palm_injection' }, serviceIndex)?.service_key).toBe('palm_injection');
    // A ONE-TIME list item never keeps the recurring palm identity
    // (codex r27 P1): scheduleLinesFromEstimate routes it to the one-time
    // row via formatEstimateLine's kind check (covered indirectly by the
    // catalog match below staying available for recurring kinds).
    // The raw `service` field carries the semiannual key too (codex r23
    // P1): validation applies without an explicit key or name.
    expect(serviceCatalogMatch({ service: 'palm_injection_semiannual', frequency: 'monthly', visitsPerYear: 2 }, serviceIndex)).toBeFalsy();
    expect(serviceCatalogMatch({ service: 'palm_injection_semiannual', visitsPerYear: 2 }, serviceIndex)?.service_key).toBe('palm_injection_semiannual');
    // An UNRESOLVED explicit alias is inert and must not block the raw-key
    // validation (codex r24 P1).
    expect(serviceCatalogMatch({ serviceKey: 'legacy_palm', service: 'palm_injection_semiannual', frequency: 'monthly', visitsPerYear: 2 }, serviceIndex)).toBeFalsy();
    expect(serviceCatalogMatch({ serviceKey: 'legacy_palm', service: 'palm_injection_semiannual', visitsPerYear: 2 }, serviceIndex)?.service_key).toBe('palm_injection_semiannual');
    // Snake-case explicit keys hit the same guards (codex r22 pre-push
    // P0): service_key is the persisted spelling.
    expect(serviceCatalogMatch({ service_key: 'palm_injection', visitsPerYear: 2 }, serviceIndex)).toBeFalsy();
    expect(serviceCatalogMatch({ service_key: 'palm_injection', visitsPerYear: 1 }, serviceIndex)?.service_key).toBe('palm_injection');
    expect(serviceCatalogMatch({ service_key: 'palm_injection_semiannual', frequency: 'monthly', visitsPerYear: 2 }, serviceIndex)).toBeFalsy();
    expect(serviceCatalogMatch({ service_key: 'palm_injection_semiannual', visitsPerYear: 2 }, serviceIndex)?.service_key).toBe('palm_injection_semiannual');
    // The symmetric contradiction: an explicit SEMIANNUAL key whose line
    // data does not resolve a valid semiannual program stays unmatched
    // (codex r18 pre-push P0) — the modal would pair the semiannual id
    // with a mismatched cadence.
    expect(serviceCatalogMatch({ serviceKey: 'palm_injection_semiannual', frequency: 'monthly', visitsPerYear: 2 }, serviceIndex)).toBeFalsy();
    expect(serviceCatalogMatch({ serviceKey: 'palm_injection_semiannual', visitsPerYear: 0 }, serviceIndex)).toBeFalsy();
    // A bare explicit selection (no cadence data to contradict) and a
    // valid semiannual line both keep the operator's choice.
    expect(serviceCatalogMatch({ serviceKey: 'palm_injection_semiannual' }, serviceIndex)?.service_key).toBe('palm_injection_semiannual');
    expect(serviceCatalogMatch({ serviceKey: 'palm_injection_semiannual', visitsPerYear: 2 }, serviceIndex)?.service_key).toBe('palm_injection_semiannual');
    // The legacy `freq` alias is part of the shared vocabulary now
    // (codex r19 P1): { serviceKey: 'palm_injection', freq: 'monthly' }
    // is recurring evidence on an explicit one-time key — unmatched.
    expect(serviceCatalogMatch({ serviceKey: 'palm_injection', service: 'palm_injection', freq: 'monthly' }, serviceIndex)).toBeFalsy();
    // An explicitly one-time freq keeps the one-time match.
    expect(serviceCatalogMatch({ serviceKey: 'palm_injection', service: 'palm_injection', freq: 'one_time' }, serviceIndex)?.service_key).toBe('palm_injection');
    // An UNKNOWN explicit key is inert and must not bypass palm
    // validation (codex r18 pre-push P0): a legacy { serviceKey: 'palm' }
    // 2-visit line routes to the recurring row, and a contradictory one
    // stays unmatched.
    expect(serviceCatalogMatch({ serviceKey: 'palm', service: 'palm_injection', name: 'Palm Injection', visitsPerYear: 2 }, serviceIndex)?.service_key).toBe('palm_injection_semiannual');
    expect(serviceCatalogMatch({ serviceKey: 'palm', service: 'palm_injection', name: 'Palm Injection', frequency: 'monthly', visitsPerYear: 2 }, serviceIndex)).toBeFalsy();
    // INVALID-but-recurring palm data fails closed to NO match (codex r16
    // pre-push P0): contradictory cadence and conflicting counts are not
    // definitively one-time — the one-time profile would invoice work
    // billed as a recurring plan.
    expect(serviceCatalogMatch({ service: 'palm_injection', name: 'Palm Injection', frequency: 'monthly', visitsPerYear: 2 }, serviceIndex)).toBeFalsy();
    expect(serviceCatalogMatch({ service: 'palm_injection', name: 'Palm Injection', visitsPerYear: 2, visits: 4 }, serviceIndex)).toBeFalsy();
    // Populated-but-invalid counts are malformed recurring data, not
    // definitively one-time (codex r18 pre-push P1).
    expect(serviceCatalogMatch({ service: 'palm_injection', name: 'Palm Injection', visitsPerYear: 0 }, serviceIndex)).toBeFalsy();
    // EXPLICITLY one-time palm rows keep the one-time match (codex r17
    // P2): 'one_time' trips the unrecognized-cadence sentinel but is not
    // recurring evidence.
    expect(serviceCatalogMatch({ service: 'palm_injection', name: 'Palm Injection', frequency: 'one_time' }, serviceIndex)?.service_key).toBe('palm_injection');
    // …but a one-time spelling beside a >1 visit count still fails closed.
    expect(serviceCatalogMatch({ service: 'palm_injection', name: 'Palm Injection', frequency: 'one_time', visitsPerYear: 2 }, serviceIndex)).toBeFalsy();
    // The legacy NUTRITIONAL palm program is a distinct identity (codex
    // r20 pre-push P0): its quarterly lines keep matching palm_treatment,
    // never tripping the injection evidence gate.
    const nutritionalIndex = indexServicesForSchedule([
      { id: 1, service_key: 'palm_injection', name: 'Palm Injection Service', short_name: 'Palm Injection', billing_type: 'one_time' },
      { id: 4, service_key: 'palm_treatment', name: 'Palm Tree Nutritional Treatment', short_name: 'Palm Nutrition' },
    ]);
    expect(serviceCatalogMatch({ service: 'palm_treatment', name: 'Palm Tree Nutritional Treatment', frequency: 'quarterly', visitsPerYear: 4 }, nutritionalIndex)?.service_key).toBe('palm_treatment');
    // 'Palmetto…' labels reach this branch via the bare /palm/ substring
    // but are NOT palm — they keep their normal matching path.
    const palmettoIndex = indexServicesForSchedule([
      { id: 1, service_key: 'palm_injection', name: 'Palm Injection Service', short_name: 'Palm Injection', billing_type: 'one_time' },
      { id: 3, service_key: 'pest_general_quarterly', name: 'General Pest Control (Quarterly)', short_name: 'Pest Quarterly' },
    ]);
    expect(serviceCatalogMatch({ name: 'Pest Initial Palmetto Knockdown', frequency: 'quarterly', visitsPerYear: 4 }, palmettoIndex)?.service_key).toBe('pest_general_quarterly');
    // FAIL CLOSED when the semiannual row is missing (codex r15 pre-push
    // P0): a detected 2x palm line stays UNMATCHED — never the one-time
    // row, whose typed completion would invoice the already-billed
    // recurring plan.
    const legacyIndex = indexServicesForSchedule([
      { id: 1, service_key: 'palm_injection', name: 'Palm Injection Service', short_name: 'Palm Injection' },
    ]);
    expect(serviceCatalogMatch({ service: 'palm_injection', name: 'Palm Injection', visitsPerYear: 2 }, legacyIndex)).toBeFalsy();

    // Resolver UNCERTAINTY also fails closed for real palm lines (codex
    // r15 pre-push P0): an error must not fall through to the one-time
    // candidate.
    const EstimateConverter = require('../services/estimate-converter');
    const spy = jest.spyOn(EstimateConverter, 'converterFollowUpSeedingPattern')
      .mockImplementation(() => { throw new Error('resolver down'); });
    try {
      expect(serviceCatalogMatch({ service: 'palm_injection', name: 'Palm Injection', visitsPerYear: 2 }, serviceIndex)).toBeFalsy();
    } finally {
      spy.mockRestore();
    }
  });

  test('disambiguated Lawn and Mosquito aliases respect single-visit one-time lines, legacy one-time fallback, and structured recurring cadence', () => {
    const disambiguatedIndex = indexServicesForSchedule([
      { id: 9, service_key: 'lawn_care_6week', name: 'Every 6 Weeks Lawn Care Service', short_name: 'Lawn 6-Wk', billing_type: 'recurring', frequency: 'every_6_weeks' },
      { id: 10, service_key: 'lawn_care_monthly', name: 'Monthly Lawn Care Service', short_name: 'Lawn Monthly', billing_type: 'recurring', frequency: 'monthly' },
      { id: 11, service_key: 'lawn_care_one_time', name: 'One-Time Lawn Care Service', short_name: 'Lawn One-Time', billing_type: 'one_time' },
      { id: 12, service_key: 'mosquito_monthly', name: 'Monthly Mosquito Control Service', short_name: 'Mosquito Monthly', billing_type: 'recurring', frequency: 'monthly' },
      { id: 13, service_key: 'mosquito_one_time', name: 'One-Time Mosquito Control Service', short_name: 'Mosquito One-Time', billing_type: 'one_time' },
    ]);
    // Recurring lines named "Lawn One-Time" or "Mosquito One-Time" fail closed.
    expect(serviceCatalogMatch({ name: 'Lawn One-Time', frequency: 'monthly' }, disambiguatedIndex)).toBeNull();
    expect(serviceCatalogMatch({ name: 'Lawn One-Time' }, disambiguatedIndex, { isRecurring: true })).toBeNull();
    expect(serviceCatalogMatch({ name: 'Mosquito One-Time', frequency: 'monthly' }, disambiguatedIndex)).toBeNull();
    expect(serviceCatalogMatch({ name: 'Mosquito One-Time', visitsPerYear: 9 }, disambiguatedIndex)).toBeNull();

    // Single-visit one-time lines (visitsPerYear: 1) keep their valid one-time catalog identity,
    // including legacy "Lawn Care" lines after migration removes the shared short_name.
    expect(serviceCatalogMatch({ service: 'lawn_care_one_time', visitsPerYear: 1 }, disambiguatedIndex)?.service_key).toBe('lawn_care_one_time');
    expect(serviceCatalogMatch({ name: 'Lawn One-Time', visitsPerYear: 1 }, disambiguatedIndex)?.service_key).toBe('lawn_care_one_time');
    expect(serviceCatalogMatch({ name: 'Lawn Care', visitsPerYear: 1 }, disambiguatedIndex, { isRecurring: false })?.service_key).toBe('lawn_care_one_time');
    expect(serviceCatalogMatch({ service: 'mosquito_one_time', visitsPerYear: 1 }, disambiguatedIndex)?.service_key).toBe('mosquito_one_time');
    expect(serviceCatalogMatch({ name: 'Mosquito One-Time', visitsPerYear: 1 }, disambiguatedIndex)?.service_key).toBe('mosquito_one_time');
    // Independent recurring evidence beside visitsPerYear: 1 still fails closed.
    expect(serviceCatalogMatch({ service: 'lawn_care_one_time', visitsPerYear: 1, frequency: 'annual' }, disambiguatedIndex)).toBeNull();

    // Legacy one-time lines (and one-time estimate-total fallback: isRecurring=false) never acquire recurring service IDs.
    expect(serviceCatalogMatch({ name: 'Mosquito' }, disambiguatedIndex, { listKind: 'one_time' })?.service_key).toBe('mosquito_one_time');
    expect(serviceCatalogMatch({ name: 'Lawn Care' }, disambiguatedIndex, { listKind: 'one_time' })?.service_key).toBe('lawn_care_one_time');
    expect(serviceCatalogMatch({ name: 'Mosquito' }, disambiguatedIndex, { isRecurring: false })?.service_key).toBe('mosquito_one_time');
    expect(serviceCatalogMatch({ name: 'Lawn Care' }, disambiguatedIndex, { isRecurring: false })?.service_key).toBe('lawn_care_one_time');
    // When the one-time catalog row is absent, one-time lines stay unmatched (never recurring).
    const recurringOnlyIndex = indexServicesForSchedule([
      { id: 9, service_key: 'lawn_care_6week', name: 'Every 6 Weeks Lawn Care Service', short_name: 'Lawn 6-Wk', billing_type: 'recurring', frequency: 'every_6_weeks' },
      { id: 12, service_key: 'mosquito_monthly', name: 'Monthly Mosquito Control Service', short_name: 'Mosquito Monthly', billing_type: 'recurring', frequency: 'monthly' },
    ]);
    expect(serviceCatalogMatch({ name: 'Mosquito' }, recurringOnlyIndex, { isRecurring: false })).toBeNull();
    expect(serviceCatalogMatch({ name: 'Lawn Care' }, recurringOnlyIndex, { listKind: 'one_time' })).toBeNull();

    // New recurring lawn aliases honor conflicting structured cadence instead of overriding it.
    expect(serviceCatalogMatch({ name: 'Lawn Monthly', frequency: 'every_6_weeks' }, disambiguatedIndex)?.service_key).toBe('lawn_care_6week');
    expect(serviceCatalogMatch({ name: 'Lawn Monthly', frequency: 'monthly' }, disambiguatedIndex)?.service_key).toBe('lawn_care_monthly');
    expect(serviceCatalogMatch({ name: 'Lawn Monthly', frequency: 'annual' }, disambiguatedIndex)).toBeNull();

    // scheduleLinesFromEstimate regressions:
    // 1) 2-visit name-only Palm Injection recurring estimate still resolves palm_injection_semiannual (never palm_injection).
    const palmAndLawnIndex = indexServicesForSchedule([
      { id: 1, service_key: 'palm_injection', name: 'Palm Injection Service', short_name: 'Palm Injection', billing_type: 'one_time' },
      { id: 2, service_key: 'palm_injection_semiannual', name: 'Palm Injection (2x/yr)', short_name: 'Palm Semiannual', billing_type: 'recurring', frequency: 'semiannual', visits_per_year: 2 },
      { id: 10, service_key: 'lawn_care_monthly', name: 'Monthly Lawn Care Service', short_name: 'Lawn Monthly', billing_type: 'recurring', frequency: 'monthly' },
      { id: 11, service_key: 'lawn_care_one_time', name: 'One-Time Lawn Care Service', short_name: 'Lawn One-Time', billing_type: 'one_time' },
    ]);
    const palmLines = scheduleLinesFromEstimate({
      id: 'est-palm',
      monthly_total: 100,
      estimate_data: {
        result: {
          recurring: {
            services: [{ name: 'Palm Injection', visitsPerYear: 2, price: 150 }],
          },
        },
      },
    }, palmAndLawnIndex);
    expect(palmLines).toHaveLength(1);
    expect(palmLines[0].serviceKey).toBe('palm_injection_semiannual');

    // 2) Contradictory recurring line (including shortened name "One-Time Lawn Care" whose
    //    completion candidate "One-Time Lawn Care Service" matches lawn_care_one_time) is OMITTED,
    //    WITHOUT suppressing subsequent valid services on the same estimate.
    const mixedLines = scheduleLinesFromEstimate({
      id: 'est-conflict',
      monthly_total: 190,
      estimate_data: {
        result: {
          recurring: {
            services: [
              { serviceKey: 'lawn_care_monthly', frequency: 'annual', name: 'One-Time Lawn Care', price: 90 },
              { name: 'Palm Injection', visitsPerYear: 2, price: 150 },
            ],
          },
        },
      },
    }, palmAndLawnIndex);
    expect(mixedLines).toHaveLength(1);
    expect(mixedLines[0].serviceKey).toBe('palm_injection_semiannual');

    // 3) Recurring "Lawn Monthly" with visitsPerYear: 1 (annual cadence) does not keep monthly serviceId.
    expect(serviceCatalogMatch({ name: 'Lawn Monthly', visitsPerYear: 1 }, disambiguatedIndex, { isRecurring: true })).toBeNull();

    // 4) Totals fallback derives matched cadence (monthly, and custom/42-day for Lawn 6-Wk) and omits conflicts.
    const contradictoryFallback = scheduleLinesFromEstimate({
      id: 'est-fallback-conflict',
      monthly_total: 90,
      service_interest: 'One-Time Lawn Care',
      estimate_data: {},
    }, palmAndLawnIndex);
    expect(contradictoryFallback).toHaveLength(0);

    const monthlyFallback = scheduleLinesFromEstimate({
      id: 'est-fallback-monthly',
      monthly_total: 90,
      service_interest: 'Lawn Monthly',
      estimate_data: {},
    }, disambiguatedIndex);
    expect(monthlyFallback).toHaveLength(1);
    expect(monthlyFallback[0].serviceKey).toBe('lawn_care_monthly');
    expect(monthlyFallback[0].cadence).toBe('monthly');

    const sixWeekFallback = scheduleLinesFromEstimate({
      id: 'est-fallback-6wk',
      monthly_total: 90,
      service_interest: 'Lawn 6-Wk',
      estimate_data: {},
    }, disambiguatedIndex);
    expect(sixWeekFallback).toHaveLength(1);
    expect(sixWeekFallback[0].serviceKey).toBe('lawn_care_6week');
    expect(sixWeekFallback[0].cadence).toBe('custom');
    expect(sixWeekFallback[0].intervalDays).toBe(42);

    // 5) Omitting a conflicting line suppresses single-line totals fallback so an unpriced
    //    recurring line does NOT inherit the omitted one-time line's price.
    const unpricedAfterOmit = scheduleLinesFromEstimate({
      id: 'est-no-price-leak',
      monthly_total: 55,
      onetime_total: 230,
      estimate_data: {
        result: {
          recurring: {
            services: [
              { service: 'lawn_care', name: 'Lawn 6-Wk', frequency: 'every_6_weeks' },
            ],
          },
          oneTime: {
            items: [
              { name: 'Mosquito Monthly', price: 230 },
            ],
          },
        },
      },
    }, recurringOnlyIndex);
    expect(unpricedAfterOmit).toHaveLength(1);
    expect(unpricedAfterOmit[0].serviceKey).toBe('lawn_care_6week');
    expect(unpricedAfterOmit[0].price).toBeNull();

    // 6) Skipped migration (shared "Mosquito" short_name with mosquito_one_time indexed last)
    //    never omits an explicitly keyed mosquito_monthly estimate line.
    const skippedMosqIndex = indexServicesForSchedule([
      { id: 12, service_key: 'mosquito_monthly', name: 'Monthly Mosquito Control Service', short_name: 'Mosquito', billing_type: 'recurring', frequency: 'monthly' },
      { id: 13, service_key: 'mosquito_one_time', name: 'One-Time Mosquito Control Service', short_name: 'Mosquito', billing_type: 'one_time' },
    ]);
    const explicitMosqLines = scheduleLinesFromEstimate({
      id: 'est-skipped-mosq',
      monthly_total: 85,
      estimate_data: {
        result: {
          recurring: {
            services: [{ serviceKey: 'mosquito_monthly', name: 'Mosquito', frequency: 'monthly', price: 85 }],
          },
        },
      },
    }, skippedMosqIndex);
    expect(explicitMosqLines).toHaveLength(1);
    expect(explicitMosqLines[0].serviceKey).toBe('mosquito_monthly');

    // 7) Misting system installation estimates map to mosquito_misting_install (never mosquito_one_time).
    const mistingIndex = indexServicesForSchedule([
      { id: 12, service_key: 'mosquito_monthly', name: 'Monthly Mosquito Control Service', short_name: 'Mosquito Monthly', billing_type: 'recurring', frequency: 'monthly' },
      { id: 13, service_key: 'mosquito_one_time', name: 'One-Time Mosquito Control Service', short_name: 'Mosquito One-Time', billing_type: 'one_time' },
      { id: 50, service_key: 'mosquito_misting_install', name: 'Mosquito Misting System Installation', short_name: 'Misting Install', billing_type: 'one_time' },
    ]);
    expect(serviceCatalogMatch(
      { service: 'mosquito_misting_installation', name: 'Standard System Installation' },
      mistingIndex,
      { isRecurring: false },
    )?.service_key).toBe('mosquito_misting_install');
    expect(serviceCatalogMatch(
      { service: 'mosquito_misting_installation', name: 'Standard System Installation' },
      disambiguatedIndex,
      { isRecurring: false },
    )).toBeNull();
  });

  test('rodent bait falls back to monthly monitoring when the catalog lacks the quarterly row', () => {
    const legacyIndex = indexServicesForSchedule([
      { id: 2, service_key: 'rodent_monitoring', name: 'Rodent Monitoring (Monthly)', short_name: 'Rodent Monitor' },
    ]);
    expect(serviceCatalogMatch({ service: 'rodent_bait' }, legacyIndex)?.service_key).toBe('rodent_monitoring');
  });

  test('tick-only lines resolve to tick_control, not the flea-only rebranded service (Codex P2)', () => {
    const serviceIndex = indexServicesForSchedule([
      { id: 1, service_key: 'flea_tick', name: 'Flea Control Service', short_name: 'Flea' },
      { id: 2, service_key: 'tick_control', name: 'Tick Control Service', short_name: 'Tick' },
    ]);

    expect(serviceCatalogMatch({ name: 'Tick Treatment' }, serviceIndex)?.service_key).toBe('tick_control');
    expect(serviceCatalogMatch({ name: 'Flea Treatment' }, serviceIndex)?.service_key).toBe('flea_tick');
    // A combined flea-and-tick line keeps resolving to the flea service.
    expect(serviceCatalogMatch({ name: 'Flea and Tick Yard Treatment' }, serviceIndex)?.service_key).toBe('flea_tick');

    // Envs without a tick_control row keep the legacy flea_tick resolution
    // rather than dropping the line to no-match.
    const legacyIndex = indexServicesForSchedule([
      { id: 1, service_key: 'flea_tick', name: 'Flea Control Service', short_name: 'Flea' },
    ]);
    expect(serviceCatalogMatch({ name: 'Tick Treatment' }, legacyIndex)?.service_key).toBe('flea_tick');
  });

  test('seasonal mosquito lines keep the seasonal catalog identity, never monthly (codex r16 P2)', () => {
    const index = indexServicesForSchedule([
      { id: 10, service_key: 'mosquito_monthly', name: 'Monthly Mosquito Control', category: 'mosquito', billing_type: 'recurring', frequency: 'monthly', visits_per_year: 12 },
      { id: 11, service_key: 'mosquito_seasonal', name: 'Seasonal Mosquito Control', category: 'mosquito', billing_type: 'recurring', frequency: 'seasonal_feb_oct', visits_per_year: 9 },
    ]);
    const estimate = {
      id: 'estimate-mq-seasonal',
      monthly_total: 82.5,
      estimate_data: {
        result: {
          recurring: {
            services: [{ service: 'mosquito_seasonal', name: 'Seasonal Mosquito Control', frequency: 'every_6_weeks', visitsPerYear: 9, mo: 82.5 }],
          },
        },
      },
    };
    const [line] = scheduleLinesFromEstimate(estimate, index);
    expect(line.cadence).toBe('seasonal_feb_oct');
    expect(line.serviceKey).toBe('mosquito_seasonal');
    expect(line.serviceId).toBe(11);
    // Without the seasonal catalog row (env not yet migrated), fail to NO
    // identity rather than stamping the monthly row on a seasonal series.
    const monthlyOnlyIndex = indexServicesForSchedule([
      { id: 10, service_key: 'mosquito_monthly', name: 'Monthly Mosquito Control', category: 'mosquito', billing_type: 'recurring', frequency: 'monthly', visits_per_year: 12 },
    ]);
    const [fallbackLine] = scheduleLinesFromEstimate(estimate, monthlyOnlyIndex);
    expect(fallbackLine.cadence).toBe('seasonal_feb_oct');
    expect(fallbackLine.serviceId).toBe(null);
    expect(fallbackLine.serviceKey).not.toBe('mosquito_monthly');
    // Accepted seasonal selections are restamped as { service: 'mosquito',
    // serviceKey: 'mosquito_seasonal' } with a shortened name — the explicit
    // serviceKey must be its own FIRST match candidate or the fuzzy matcher
    // lands on mosquito_monthly (codex r17 P2).
    const restamped = {
      id: 'estimate-mq-restamped',
      monthly_total: 82.5,
      estimate_data: {
        result: {
          recurring: {
            services: [{ service: 'mosquito', serviceKey: 'mosquito_seasonal', name: 'Seasonal Mosquito Control', frequency: 'every_6_weeks', visitsPerYear: 9, mo: 82.5 }],
          },
        },
      },
    };
    const [restampedLine] = scheduleLinesFromEstimate(restamped, index);
    expect(restampedLine.serviceKey).toBe('mosquito_seasonal');
    expect(restampedLine.serviceId).toBe(11);
  });

  test('one-time palm item sheds the recurring identity; omitted when no one-time row exists', () => {
    const semiannualRow = { id: 21, service_key: 'palm_injection_semiannual', name: 'Semiannual Palm Injection Program', category: 'lawn', billing_type: 'recurring', frequency: 'semiannual', visits_per_year: 2 };
    const oneTimeRow = { id: 22, service_key: 'palm_injection', name: 'Palm Injection Treatment', category: 'lawn', billing_type: 'one_time', frequency: null, visits_per_year: null };
    const estimate = {
      id: 'estimate-palm-onetime',
      service_interest: 'Semiannual Palm Injection Program',
      onetime_total: 150,
      monthly_total: 0,
      estimate_data: {
        result: {
          oneTime: {
            total: 150,
            items: [{ service: 'palm_injection_semiannual', name: 'Semiannual Palm Injection Program', price: 150 }],
          },
        },
      },
    };
    // Both rows present: the one-time item routes to the ONE-TIME palm row
    // (codex r27 P1) — never the semiannual identity whose completion
    // profile carries recurring billing posture.
    const [line] = scheduleLinesFromEstimate(estimate, indexServicesForSchedule([semiannualRow, oneTimeRow]));
    expect(line.serviceId).toBe(22);
    expect(line.serviceKey).toBe('palm_injection');
    expect(line.cadence).toBe('one_time');
    // One-time row absent: a null identity is NOT safely unmatched — even
    // an id-less line keeps the semiannual NAME, and completion's
    // exact-name lookup resolves the recurring profile from it. The line
    // is omitted AND the zero-line fallback (fed by a service_interest
    // naming the semiannual row) is dropped entirely (codex #3400 r1 P1
    // + local P0): no prefill at all beats a prefill that bills recurring.
    const lines = scheduleLinesFromEstimate(estimate, indexServicesForSchedule([semiannualRow]));
    expect(lines).toEqual([]);
  });

  test('does not create fallback schedule lines from billing-only estimate rows', () => {
    const lines = scheduleLinesFromEstimate({
      id: 'estimate-1',
      service_interest: 'WaveGuard setup',
      onetime_total: 99,
      monthly_total: 0,
      estimate_data: {
        result: {
          oneTime: {
            total: 99,
            items: [{ service: 'waveguard_setup', name: 'WaveGuard setup', price: 99 }],
          },
        },
      },
    }, { byKey: new Map(), byName: new Map(), rows: [] });

    expect(lines).toEqual([]);
  });

  test('does not create fallback schedule lines from quote-required estimate rows', () => {
    const lines = scheduleLinesFromEstimate({
      id: 'estimate-quote-required',
      service_interest: 'Bed Bug',
      onetime_total: 0,
      monthly_total: 0,
      estimate_data: {
        result: {
          oneTime: {
            specItems: [{ service: 'bed_bug', name: 'Bed Bug - Quote Required', price: null, quoteRequired: true }],
          },
        },
      },
    }, { byKey: new Map(), byName: new Map(), rows: [] });

    expect(lines).toEqual([]);
  });

  test('preserves fallback schedule line for recurring estimate totals with filtered billing rows', () => {
    const lines = scheduleLinesFromEstimate({
      id: 'estimate-recurring',
      service_interest: 'Pest Control',
      onetime_total: 99,
      monthly_total: 50,
      annual_total: 600,
      estimate_data: {
        result: {
          oneTime: {
            total: 99,
            items: [{ service: 'waveguard_setup', name: 'WaveGuard setup', price: 99 }],
          },
        },
      },
    }, { byKey: new Map(), byName: new Map(), rows: [] });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      name: 'Pest Control',
      price: 50,
      cadence: 'quarterly',
      source: 'recurring',
      estimateId: 'estimate-recurring',
    });
  });

  test('uses annual recurring totals for fallback schedule metadata when monthly total is absent', () => {
    const lines = scheduleLinesFromEstimate({
      id: 'estimate-annual-recurring',
      service_interest: 'Pest Control',
      onetime_total: 99,
      monthly_total: 0,
      annual_total: 600,
      estimate_data: {
        result: {
          oneTime: {
            total: 99,
            items: [{ service: 'waveguard_setup', name: 'WaveGuard setup', price: 99 }],
          },
        },
      },
    }, { byKey: new Map(), byName: new Map(), rows: [] });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      billingType: 'recurring',
      price: 50,
      cadence: 'quarterly',
      source: 'recurring',
      estimateId: 'estimate-annual-recurring',
    });
  });

  test('ignores billing contact name when no billing email exists', () => {
    const { dbUpdates } = adminNotificationPrefsDbUpdates(
      { billingContactName: 'Accounts Payable' },
      {},
    );

    expect(dbUpdates).toEqual({});
  });

  test('updates billing contact name when an existing billing email is present', () => {
    const { dbUpdates } = adminNotificationPrefsDbUpdates(
      { billingContactName: 'Accounts Payable' },
      { billing_email: 'ap@example.com' },
    );

    expect(dbUpdates).toEqual({
      billing_contact_name: 'Accounts Payable',
    });
  });

  test('clears stale billing contact name when billing email changes without a replacement name', () => {
    const { dbUpdates } = adminNotificationPrefsDbUpdates(
      { billingEmail: 'new-ap@example.com' },
      {
        billing_email: 'old-ap@example.com',
        billing_contact_name: 'Old Accounts Payable',
      },
    );

    expect(dbUpdates).toEqual({
      billing_email: 'new-ap@example.com',
      billing_contact_name: null,
    });
  });

  test('rejects billing emails that exceed the database column length', () => {
    const localPart = 'a'.repeat(190);
    const { error } = adminNotificationPrefsDbUpdates({
      billingEmail: `${localPart}@example.com`,
    });

    expect(error).toBe('Billing recipient email must be 200 characters or fewer.');
  });

  test('rejects string values for admin notification preference booleans', () => {
    const { error } = adminNotificationPrefsDbUpdates({
      serviceReportNotifyPrimary: 'false',
    });

    expect(error).toBe('serviceReportNotifyPrimary must be true or false.');
  });

  test('preserves explicit false admin notification preference booleans', () => {
    const { dbUpdates } = adminNotificationPrefsDbUpdates({
      autoFlipEnRoute: false,
      paymentConfirmationSms: false,
      appointmentNotifyPrimary: false,
      serviceReportNotifyPrimary: false,
    });

    expect(dbUpdates).toEqual({
      appointment_notify_primary: false,
      auto_flip_en_route: false,
      payment_confirmation_sms: false,
      service_report_notify_primary: false,
    });
  });

  test('perApplicationPrice: canonical discount-aware provenance on engine rows (codex #3167 audit)', () => {
    const index = indexServicesForSchedule([]);
    // Engine pest row: perTreatment is the explicit per-application signal.
    const listOnly = {
      id: 'est-pa-1',
      monthly_total: 40.33,
      estimate_data: {
        result: { recurring: { services: [
          { service: 'pest_control', name: 'Pest Control', perTreatment: 121, visitsPerYear: 4, mo: 40.33, monthly: 40.33 },
        ] } },
      },
    };
    const [listLine] = scheduleLinesFromEstimate(listOnly, index);
    expect(listLine.perApplicationPrice).toBe(121);
    expect(listLine.price).toBe(121); // pre-fill semantics untouched
    // Per-application rows carry `mo` only as a normalized list figure —
    // never monthly provenance (codex r4).
    expect(listLine.monthlyPrice).toBeUndefined();

    // Discounted row: priceAfterDiscount (per-treatment-after-discount) wins
    // over the list perTreatment AND over the list annual.
    const discounted = {
      id: 'est-pa-2',
      monthly_total: 36.30,
      estimate_data: {
        result: { recurring: { services: [
          { service: 'pest_control', name: 'Pest Control', perTreatment: 121, priceAfterDiscount: 108.90, visitsPerYear: 4, annual: 484, mo: 40.33 },
        ] } },
      },
    };
    const [discLine] = scheduleLinesFromEstimate(discounted, index);
    expect(discLine.perApplicationPrice).toBe(108.90);

    // Genuinely monthly-billed keys never carry per-application provenance.
    const monthlyBilled = {
      id: 'est-pa-3',
      monthly_total: 39,
      estimate_data: {
        result: { recurring: { services: [
          { service: 'rodent_bait', name: 'Rodent Bait Stations', perTreatment: 117, visitsPerYear: 4, mo: 39 },
        ] } },
      },
    };
    const [rodentLine] = scheduleLinesFromEstimate(monthlyBilled, index);
    expect(rodentLine.perApplicationPrice).toBeUndefined();
    // ...but DOES carry explicit monthly provenance (its true billing unit).
    expect(rodentLine.monthlyPrice).toBe(39);
    // Parent-level WaveGuard/manual discount with LIST-only rows (Codex
    // #3173 r3): provenance is REFUSED — the accepted price is discounted
    // and the rows can't prove the net figure.
    const parentDiscounted = {
      id: 'est-pa-4',
      monthly_total: 174.08,
      estimate_data: {
        result: { recurring: {
          discount: 0.15,
          services: [
            { service: 'pest_control', name: 'Pest Control', perTreatment: 180, visitsPerYear: 4, mo: 60 },
            { service: 'lawn_care', name: 'Lawn Care', perTreatment: 89, visitsPerYear: 9, mo: 66.75 },
          ],
        } },
      },
    };
    const discountedLines = scheduleLinesFromEstimate(parentDiscounted, index);
    for (const l of discountedLines) expect(l.perApplicationPrice).toBeUndefined();
    // Aggregate manual discount at result.manualDiscount (the persisted
    // engine location, codex r4) with list-only rows: provenance refused.
    const manualDiscounted = {
      id: 'est-pa-5',
      monthly_total: 90,
      estimate_data: {
        result: {
          manualDiscount: { type: 'FIXED', amount: 780 },
          recurring: { services: [
            { service: 'pest_control', name: 'Pest Control', perTreatment: 180, visitsPerYear: 4, mo: 60 },
          ] },
        },
      },
    };
    const manualLines = scheduleLinesFromEstimate(manualDiscounted, index);
    for (const l of manualLines) expect(l.perApplicationPrice).toBeUndefined();
    // Commercial recurring is EXEMPT from the per-application unit rule
    // (bills monthly): perTreatment never stamps per-app provenance, and
    // the true monthly rides as monthlyPrice (codex #3173 r2-2).
    const commercial = {
      id: 'est-pa-6',
      monthly_total: 250,
      estimate_data: {
        result: { recurring: { services: [
          { service: 'commercial_pest', name: 'Commercial Pest Control', perTreatment: 750, visitsPerYear: 4, mo: 250 },
        ] } },
      },
    };
    const [commercialLine] = scheduleLinesFromEstimate(commercial, index);
    expect(commercialLine.perApplicationPrice).toBeUndefined();
    expect(commercialLine.monthlyPrice).toBe(250);
    // A manual discount whose RECURRING slice is zero (redirected entirely
    // to one-time work) leaves recurring provenance intact (codex r3).
    const oneTimeOnlyDiscount = {
      id: 'est-pa-7',
      monthly_total: 40.33,
      estimate_data: {
        result: {
          manualDiscount: { type: 'FIXED', amount: 780, recurringAmount: 0, oneTimeAmount: 780 },
          recurring: { services: [
            { service: 'pest_control', name: 'Pest Control', perTreatment: 121, visitsPerYear: 4, mo: 40.33 },
          ] },
        },
      },
    };
    const [otdLine] = scheduleLinesFromEstimate(oneTimeOnlyDiscount, index);
    expect(otdLine.perApplicationPrice).toBe(121);

    // Name-only legacy rows resolve their service key through the catalog
    // match — a station rental must hit the monthly-billed exemption, never
    // stamp $31/application (codex r3).
    const rentalIndex = indexServicesForSchedule([
      { id: 21, service_key: 'termite_station_rental', name: 'Termite Station Rental', category: 'termite', billing_type: 'recurring', frequency: 'quarterly', visits_per_year: 4 },
    ]);
    const nameOnlyRental = {
      id: 'est-pa-8',
      monthly_total: 10.33,
      estimate_data: {
        result: { recurring: { services: [
          { name: 'Termite Station Rental', perTreatment: 31, visitsPerYear: 4, mo: 10.33 },
        ] } },
      },
    };
    const [rentalLine] = scheduleLinesFromEstimate(nameOnlyRental, rentalIndex);
    expect(rentalLine.perApplicationPrice).toBeUndefined();
    expect(rentalLine.monthlyPrice).toBe(10.33);
    // manualFinalAnnual (POST-manual-discount) outranks the pre-manual
    // annualAfterDiscount: $400 accepted year / 4 visits = $100/application
    // (codex r4).
    const manualRecurring = {
      id: 'est-pa-9',
      monthly_total: 33.33,
      estimate_data: {
        result: {
          manualDiscount: { type: 'FIXED', amount: 84, recurringAmount: 84 },
          recurring: { services: [
            { service: 'pest_control', name: 'Pest Control', perTreatment: 121, priceAfterDiscount: 121, annualAfterDiscount: 484, manualFinalAnnual: 400, visitsPerYear: 4, mo: 40.33 },
          ] },
        },
      },
    };
    const [mfLine] = scheduleLinesFromEstimate(manualRecurring, index);
    expect(mfLine.perApplicationPrice).toBe(100);

    // One-time rows keep price GROSS but carry the accepted net separately.
    const manualOneTime = {
      id: 'est-pa-10',
      onetime_total: 220,
      estimate_data: {
        result: {
          oneTime: { items: [
            { service: 'bed_bug', name: 'Bed Bug Treatment', price: 300, manualFinalOneTime: 220 },
          ] },
        },
      },
    };
    const otLines = scheduleLinesFromEstimate(manualOneTime, index);
    const bb = otLines.find((l) => /bed bug/i.test(l.name));
    expect(bb.acceptedOneTimePrice).toBe(220);
    expect(bb.price).toBe(300);
    // Accepted ZERO recurring (fixed/100% manual discount consuming the
    // base) wins over the pre-manual annual — presence, not positivity
    // (codex r5).
    const fullyDiscounted = {
      id: 'est-pa-11',
      monthly_total: 0,
      estimate_data: {
        result: {
          manualDiscount: { type: 'FIXED', amount: 484, recurringAmount: 484 },
          recurring: { services: [
            { service: 'pest_control', name: 'Pest Control', perTreatment: 121, annualAfterDiscount: 484, manualFinalAnnual: 0, visitsPerYear: 4, mo: 40.33 },
          ] },
        },
      },
    };
    const [fdLine] = scheduleLinesFromEstimate(fullyDiscounted, index);
    expect(fdLine.perApplicationPrice).toBeUndefined(); // $0/visit is not a per-application CHARGE

    // Catalog aliases normalize to engine keys before the billing-unit
    // decision: a name-only rodent-bait row matches rodent_bait_quarterly
    // in the catalog but must still take the monthly-billed exemption
    // (codex r5).
    const rodentIndex = indexServicesForSchedule([
      { id: 31, service_key: 'rodent_bait_quarterly', name: 'Quarterly Rodent Bait Station Service', short_name: 'Rodent Bait', category: 'rodent', billing_type: 'recurring', frequency: 'quarterly', visits_per_year: 4 },
    ]);
    const nameOnlyRodent = {
      id: 'est-pa-12',
      monthly_total: 39,
      estimate_data: {
        result: { recurring: { services: [
          { name: 'Rodent Bait Stations', perTreatment: 117, visitsPerYear: 4, mo: 39 },
        ] } },
      },
    };
    const [rodentAliasLine] = scheduleLinesFromEstimate(nameOnlyRodent, rodentIndex);
    expect(rodentAliasLine.perApplicationPrice).toBeUndefined();
    expect(rodentAliasLine.monthlyPrice).toBe(39);
    // Specialty one-time rows (exclusion et al.) travel the specItems
    // branch — they carry the accepted net too (codex r6).
    const specialtyDiscounted = {
      id: 'est-pa-13',
      onetime_total: 400,
      estimate_data: {
        result: {
          oneTime: { specItems: [
            { service: 'exclusion', name: 'Exclusion Work', price: 500, manualFinalOneTime: 400 },
          ] },
        },
      },
    };
    const specLines = scheduleLinesFromEstimate(specialtyDiscounted, index);
    const exclusion = specLines.find((l) => /exclusion/i.test(l.name));
    expect(exclusion.acceptedOneTimePrice).toBe(400);
    expect(exclusion.price).toBe(500);







  });

});

// Pipeline audit 2026-10-30, item 2: an authored commercial proposal is the agreement and prices its own visits. Its
// programs, building lines and corrective work become the schedule lines; the engine rows and the totals fallback
// never stand in for them (a $300 quarterly application was prefilled at the $100 monthly average).
describe('scheduleLinesFromEstimate: an authored commercial proposal', () => {
  const index = indexServicesForSchedule([
    { id: 'svc-pest-q', service_key: 'pest_control_quarterly', name: 'Pest Control', category: 'pest', billing_type: 'recurring', frequency: 'quarterly', visits_per_year: 4 },
  ]);
  const proposalEstimate = (proposal, extra = {}) => ({
    id: 'est-commercial', status: 'accepted', service_interest: 'Commercial Pest Control',
    monthly_total: 100, annual_total: 1200, onetime_total: 0,
    estimate_data: { proposal: { enabled: true, taxRate: 0, buildings: [{ name: 'Main', lineItems: [] }], ...proposal }, ...extra },
  });

  test('a programs-only proposal books each program at its price per application and its cadence', () => {
    const estimate = proposalEstimate({
      programs: [{ service: 'pest', label: 'Quarterly commercial pest', frequencyPerYear: 4, pricePerApplication: 300, taxable: true }],
    });
    const lines = scheduleLinesFromEstimate(estimate, index);
    expect(lines).toEqual([{
      serviceId: null, serviceKey: null, name: 'Quarterly commercial pest', estimateLabel: 'Quarterly commercial pest',
      category: null, billingType: 'recurring', frequency: null, visitsPerYear: 4, duration: null, price: 300,
      cadence: 'quarterly', intervalDays: null, source: 'recurring', estimateId: 'est-commercial', perApplicationPrice: 300,
    }]);
    // The completion price references and Customer 360 read the same lines.
    expect(scheduleLinesFromEstimate(estimate, index, { includeSourceLines: true })).toEqual(lines);
  });

  test('several programs keep their own cadences; a count with no named cadence books an even interval', () => {
    const lines = scheduleLinesFromEstimate(proposalEstimate({
      programs: [
        { service: 'pest', label: 'Interior pest', frequencyPerYear: 12, pricePerApplication: 81.67, visitMinutes: 45, taxable: true },
        { service: 'rodent', label: 'Rodent stations', frequencyPerYear: 4, pricePerApplication: 60, taxable: true },
        { service: 'other', label: 'Drain treatment', frequencyPerYear: 8, pricePerApplication: 40, taxable: true },
      ],
    }), index);
    expect(lines.map(({ name, price, cadence, intervalDays, duration }) => ({ name, price, cadence, intervalDays, duration }))).toEqual([
      { name: 'Interior pest', price: 81.67, cadence: 'monthly', intervalDays: null, duration: 45 },
      { name: 'Rodent stations', price: 60, cadence: 'quarterly', intervalDays: null, duration: null },
      { name: 'Drain treatment', price: 40, cadence: 'custom', intervalDays: 46, duration: null },
    ]);
  });

  test('building lines bill once per period, one-time lines and corrective work ride as one-time, and names carry the building', () => {
    const lines = scheduleLinesFromEstimate(proposalEstimate({
      buildings: [
        { name: 'Tower A', lineItems: [
          { description: 'Monthly pest', quantity: 1, unitPrice: 260, frequency: 'monthly', taxable: true },
          { description: 'Initial knockdown', quantity: 1, unitPrice: 450, frequency: 'one_time', taxable: true },
        ] },
        { name: 'Lake Houses', lineItems: [
          { description: 'Quarterly lawn', quantity: 50, unitPrice: 30, frequency: 'quarterly', taxable: false },
          { description: 'Bait check', quantity: 1, unitPrice: 25, frequency: 'per_application', visitsPerYear: 6, taxable: true },
        ] },
      ],
      correctiveWork: [{ label: 'Door sweeps', amount: 180, taxable: true }],
    }), index);
    expect(lines.map(({ name, price, cadence, source, visitsPerYear, perApplicationPrice, monthlyPrice }) => ({
      name, price, cadence, source, visitsPerYear, perApplicationPrice, monthlyPrice,
    }))).toEqual([
      { name: 'Tower A — Monthly pest', price: 260, cadence: 'monthly', source: 'recurring', visitsPerYear: 12, perApplicationPrice: undefined, monthlyPrice: 260 },
      { name: 'Tower A — Initial knockdown', price: 450, cadence: 'one_time', source: 'one_time', visitsPerYear: null, perApplicationPrice: undefined, monthlyPrice: undefined },
      { name: 'Lake Houses — Quarterly lawn', price: 1500, cadence: 'quarterly', source: 'recurring', visitsPerYear: 4, perApplicationPrice: undefined, monthlyPrice: undefined },
      { name: 'Lake Houses — Bait check', price: 25, cadence: 'bimonthly', source: 'recurring', visitsPerYear: 6, perApplicationPrice: 25, monthlyPrice: undefined },
      { name: 'Door sweeps', price: 180, cadence: 'one_time', source: 'one_time', visitsPerYear: null, perApplicationPrice: undefined, monthlyPrice: undefined },
    ]);
  });

  test('the authored proposal wins over older engine rows still stored beside it', () => {
    const lines = scheduleLinesFromEstimate(proposalEstimate(
      { programs: [{ service: 'pest', label: 'Quarterly commercial pest', frequencyPerYear: 4, pricePerApplication: 300, taxable: true }] },
      { result: { recurring: { services: [{ service: 'commercial_pest', name: 'Commercial Pest Control', perTreatment: 250, visitsPerYear: 4, mo: 83.33 }] } } },
    ), index);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ name: 'Quarterly commercial pest', price: 300, perApplicationPrice: 300 });
  });

  test('an estimate with no authored proposal keeps the engine-row path (the totals fallback included)', () => {
    const [line] = scheduleLinesFromEstimate({
      id: 'est-plain', service_interest: 'Commercial Pest Control', monthly_total: 100, annual_total: 1200, onetime_total: 0,
      estimate_data: { proposal: { enabled: false } },
    }, index);
    expect(line).toMatchObject({ price: 100, derived: 'estimate_totals_fallback' });
  });
});

// #3140 resolution: the inferred-monthly vector — admin creates/edits that
// leave (NULL lane + real tier + positive rate) — is closed by stamping the
// inference explicitly. These are source pins on the route wiring; the stamp
// decision itself is unit-tested in billing-lane.test.js
// (impliedMonthlyStampForWrite).
describe('admin customer writes stamp the implied monthly lane (source pins)', () => {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '../routes/admin-customers.js'), 'utf8');

  test('the create path inserts an explicit-or-stamped billing_mode', () => {
    expect(src).toContain('billing_mode: billingModeForCreate');
    expect(src).toMatch(/const billingModeForCreate = explicitBillingMode \|\| impliedLaneStamp;/);
  });

  test('the update path stamps only lane-less saves, decided UNDER the row lock', () => {
    // Never restamp over an operator's own lane decision in the same save…
    expect(src).toContain('const laneStampEligible = req.body.billingMode === undefined && updates.billing_mode === undefined;');
    // …and the decision reads the LOCKED row (pre-push codex P0): a
    // concurrent explicit-lane save that commits before our lock must not
    // be overwritten by the stamp.
    expect(src).toContain('impliedLaneStamp = impliedMonthlyStampForWrite(lockedBefore, { ...lockedBefore, ...updates });');
    expect(src).toContain('if (impliedLaneStamp) updates.billing_mode = impliedLaneStamp;');
    // The stamp lands after changed was snapshotted — it is rebuilt from the
    // locked transition so the sensitive audit records the lane write.
    expect(src).toContain('changed.splice(0, changed.length, ...Object.keys(updates)');
  });

  test('both stamp sites surface an owner review notification', () => {
    const sites = src.match(/'billing_lane_review(?:ed)?'/g) || [];
    expect(sites.length).toBe(2);
  });
});

describe('customerScheduledHistoryQuery (customer-detail `scheduled`)', () => {
  const { customerScheduledHistoryQuery, SCHEDULED_HISTORY_LIMIT } = adminCustomersRoute._private;

  test('returns the rows NEAREST ET-today (ties newest first) under a cap wide enough for long-tenured customers', () => {
    const calls = [];
    const builder = {
      where: (...a) => { calls.push(['where', ...a]); return builder; },
      orderByRaw: (...a) => { calls.push(['orderByRaw', ...a]); return builder; },
      orderBy: (...a) => { calls.push(['orderBy', ...a]); return builder; },
      limit: (...a) => { calls.push(['limit', ...a]); return builder; },
    };
    const fakeDb = jest.fn((table) => { calls.push(['from', table]); return builder; });
    customerScheduledHistoryQuery(fakeDb, 'cust-1', '2026-08-23');
    expect(calls).toEqual([
      ['from', 'scheduled_services'],
      ['where', { customer_id: 'cust-1' }],
      // Proximity to the ET date (bound, never interpolated) comes FIRST so
      // the cap keeps the current visit + recent past, not a 24-visit
      // fixed series' farthest-future rows or a long tenure's oldest rows.
      ['orderByRaw', 'abs(scheduled_date - ?::date) asc', ['2026-08-23']],
      ['orderBy', 'scheduled_date', 'desc'],
      ['orderBy', 'window_start', 'desc'],
      ['limit', SCHEDULED_HISTORY_LIMIT],
    ]);
    // No date floor: past AND future rows, all statuses, so history views work.
    expect(calls.some(([op, col, cmp]) => op === 'where' && col === 'scheduled_date' && cmp)).toBe(false);
    expect(SCHEDULED_HISTORY_LIMIT).toBeGreaterThanOrEqual(50);
  });

  test('focusServiceId beyond the proximity cap is fetched (same customer) and appended; inside the cap nothing extra runs', async () => {
    const { customerScheduledHistory } = adminCustomersRoute._private;
    const windowRows = [{ id: 'near-1', scheduled_date: '2026-08-24' }, { id: 'near-2', scheduled_date: '2026-08-22' }];
    const lookups = [];
    const fakeDb = (table) => {
      const b = {
        _where: null,
        where(w) { b._where = w; return b; },
        orderByRaw: () => b, orderBy: () => b, limit: () => b,
        then: (res) => Promise.resolve(windowRows).then(res),
        async first() {
          lookups.push([table, b._where]);
          return b._where.id === 'far-99' && b._where.customer_id === 'cust-1'
            ? { id: 'far-99', scheduled_date: '2027-06-01' } : undefined;
        },
      };
      return b;
    };
    const rows = await customerScheduledHistory(fakeDb, 'cust-1', { today: '2026-08-23', focusServiceId: 'far-99' });
    expect(rows.map((r) => r.id)).toEqual(['near-1', 'near-2', 'far-99']);
    expect(lookups).toEqual([['scheduled_services', { id: 'far-99', customer_id: 'cust-1' }]]);

    // Already in the window — no second lookup, no duplicate.
    lookups.length = 0;
    const inWindow = await customerScheduledHistory(fakeDb, 'cust-1', { today: '2026-08-23', focusServiceId: 'near-2' });
    expect(inWindow.map((r) => r.id)).toEqual(['near-1', 'near-2']);
    expect(lookups).toEqual([]);

    // Another customer's visit id never leaks into this payload.
    const foreign = await customerScheduledHistory(fakeDb, 'cust-2', { today: '2026-08-23', focusServiceId: 'far-99' });
    expect(foreign.map((r) => r.id)).toEqual(['near-1', 'near-2']);
  });

  test('defaults `today` to the ET calendar date', () => {
    const calls = [];
    const builder = {
      where: () => builder,
      orderByRaw: (...a) => { calls.push(a); return builder; },
      orderBy: () => builder,
      limit: () => builder,
    };
    customerScheduledHistoryQuery(() => builder, 'cust-1');
    expect(calls[0][1]).toEqual([expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)]);
  });
});

describe('360 payload: technician stripping covers address neighbours', () => {
  const { techSafe360Payload, TECH_360_STRIPPED_KEYS } = adminCustomersRoute._private;
  it('addressNeighbors names other customers, so a technician token never receives it', () => {
    expect(TECH_360_STRIPPED_KEYS).toContain('addressNeighbors');
    const out = techSafe360Payload({
      customer: { id: 'c1' },
      accountProperties: [{ id: 'p' }],
      addressNeighbors: [{ id: 'spouse', firstName: 'John' }],
    });
    expect(out.addressNeighbors).toBeUndefined();
    expect(out.accountProperties).toBeUndefined();
  });
});


describe('Customer 360 historical price references', () => {
  test('uses stored net amounts without a current catalog, preserving an explicitly free application', () => {
    const lines = scheduleLinesFromEstimate({ id: 'estimate-reference-fixture', estimate_data: {
      result: { recurring: { services: [
        { service: 'pest_control', name: 'Pest Control', perTreatment: 121, priceAfterDiscount: 108.90, visitsPerYear: 4, annual: 484 },
        { service: 'lawn', name: 'Lawn Care', perTreatment: 125, manualFinalAnnual: 0, visitsPerYear: 6, annual: 750 },
        { service: 'rodent_bait', name: 'Rodent Bait', perTreatment: 117, visitsPerYear: 4, mo: 39 },
      ] } },
    } }, indexServicesForSchedule([]), { includeSourceLines: true });
    expect(lines.find((line) => line.estimateLabel === 'Pest Control').perApplicationPrice).toBe(108.90);
    expect(lines.find((line) => line.estimateLabel === 'Lawn Care').perApplicationPrice).toBe(0);
    const monthly = lines.find((line) => line.estimateLabel === 'Rodent Bait');
    expect(monthly.monthlyPrice).toBe(39);
    expect(monthly.perApplicationPrice).toBeUndefined();
  });
});


test('keeps definitive billing summary admin-only', () => {
  const { techSafe360Payload, TECH_360_STRIPPED_KEYS } = adminCustomersRoute._private;
  expect(TECH_360_STRIPPED_KEYS).toContain('billingSummary');
  const result = techSafe360Payload({ customer: { id: 'test' }, billingSummary: { openBalance: 100, overdueBalance: 20 } });
  expect(result).not.toHaveProperty('billingSummary');
});


test('maps invoice exceptions and strips them from technician directory rows', () => {
  const { techSafeListRow } = adminCustomersRoute._private;
  const row = mapCustomerListRow({ id: 'test', overdue_invoice_count: '2' });
  expect(row.overdueInvoiceCount).toBe(2);
  expect(techSafeListRow(row)).not.toHaveProperty('overdueInvoiceCount');
});
