const {
  getAppointmentContacts,
  getBillingContact,
  getInvoiceEmailRecipients,
  getReceiptEmailRecipients,
  getServiceReportEmailRecipients,
  contactWithheldFromReports,
  enRouteTrackerVarsForContact,
  emailWithheldFromReports,
} = require('../services/customer-contact');

const customer = {
  id: 'cust-1',
  first_name: 'Lana',
  last_name: 'Owner',
  phone: '+15551110000',
  email: 'lana@example.com',
  service_contact_name: 'Terry Tenant',
  service_contact_phone: '+15552220000',
  service_contact_email: 'terry@example.com',
  // SMS fanout to service contacts requires the consent artifact (#2948).
  service_contacts_consent_at: '2026-07-22T00:00:00Z',
};

describe('customer contact recipient routing', () => {
  test('routes billing email to billing_email when configured', () => {
    const contact = getBillingContact(customer, {
      billing_contact_name: 'Accounts Payable',
      billing_email: 'ap@example.com',
    });

    expect(contact).toEqual(expect.objectContaining({
      name: 'Accounts Payable',
      email: 'ap@example.com',
      phone: '+15551110000',
      role: 'billing_contact',
    }));
    expect(getInvoiceEmailRecipients(customer, { billing_email: 'ap@example.com' }))
      .toEqual([expect.objectContaining({ email: 'ap@example.com' })]);
  });

  test('a receipt goes to the same billing recipient as an invoice', () => {
    // The routed receipt resolves its recipient through the shared billing
    // email authority, which picks getInvoiceEmailRecipients: the two must
    // stay one rule, or the authority would re-point receipts.
    for (const prefs of [{}, { billing_email: 'ap@example.com', billing_contact_name: 'Accounts Payable' }, null]) {
      expect(getReceiptEmailRecipients(customer, prefs || {})).toEqual(getInvoiceEmailRecipients(customer, prefs || {}));
    }
  });

  test('ignores stale billing contact name when billing email is cleared', () => {
    const contact = getBillingContact(customer, {
      billing_contact_name: 'Old Accounts Payable',
      billing_email: null,
    });

    expect(contact).toEqual(expect.objectContaining({
      email: 'lana@example.com',
      name: 'Lana',
      role: 'primary',
    }));
  });

  test('service reports include the account holder BY DEFAULT alongside the service contact', () => {
    // Opt-OUT semantics — see 20260725000003/4. Three real accounts were
    // receiving none of their own reports under the old opt-in default.
    expect(getServiceReportEmailRecipients(customer, {})).toEqual([
      expect.objectContaining({ email: 'terry@example.com', role: 'service_contact' }),
      expect.objectContaining({ email: 'lana@example.com', role: 'primary' }),
    ]);

    expect(getServiceReportEmailRecipients(customer, { service_report_notify_primary: true }))
      .toEqual([
        expect.objectContaining({ email: 'terry@example.com', role: 'service_contact' }),
        expect.objectContaining({ email: 'lana@example.com', role: 'primary' }),
      ]);

    // Only an EXPLICIT false opts the holder out.
    expect(getServiceReportEmailRecipients(customer, { service_report_notify_primary: false }))
      .toEqual([
        expect.objectContaining({ email: 'terry@example.com', role: 'service_contact' }),
      ]);
  });

  test('copies the billing recipient on service reports when enabled', () => {
    const prefs = {
      billing_contact_name: 'Christine Landlord',
      billing_email: 'christine@example.com',
      service_report_notify_billing: true,
    };

    // Account under the occupant, no service contacts: report goes to the
    // primary plus the billing recipient.
    const occupantOnly = {
      id: 'cust-3',
      first_name: 'Gideon',
      phone: '+15556660000',
      email: 'gideon@example.com',
    };
    expect(getServiceReportEmailRecipients(occupantOnly, prefs)).toEqual([
      expect.objectContaining({ email: 'gideon@example.com', role: 'primary' }),
      expect.objectContaining({
        email: 'christine@example.com',
        name: 'Christine Landlord',
        role: 'billing_contact',
      }),
    ]);

    // With a distinct service contact and owner copy explicitly OFF, the
    // billing recipient is still appended.
    expect(getServiceReportEmailRecipients(customer, { ...prefs, service_report_notify_primary: false })).toEqual([
      expect.objectContaining({ email: 'terry@example.com', role: 'service_contact' }),
      expect.objectContaining({ email: 'christine@example.com', role: 'billing_contact' }),
    ]);
  });

  test('billing report copy is a no-op without a billing email or when it duplicates a recipient', () => {
    // Toggle on but no billing_email set: the payer IS the primary, which the
    // notify-primary toggle already covers.
    expect(getServiceReportEmailRecipients(customer, {
      service_report_notify_billing: true,
      service_report_notify_primary: false,
    })).toEqual([
      expect.objectContaining({ email: 'terry@example.com', role: 'service_contact' }),
    ]);

    // Billing email matching an existing recipient is deduped.
    expect(getServiceReportEmailRecipients(customer, {
      billing_email: 'Terry@example.com',
      service_report_notify_billing: true,
      service_report_notify_primary: false,
    })).toEqual([
      expect.objectContaining({ email: 'terry@example.com', role: 'service_contact' }),
    ]);
  });

  test('appointment contacts include the account holder BY DEFAULT alongside the service contact', () => {
    // Opt-OUT semantics: no stored preference means the holder is included.
    // The old opt-in default silently dropped them the moment a contact was
    // named — see 20260725000001_notify_primary_default_on.
    expect(getAppointmentContacts(customer, {})).toEqual([
      expect.objectContaining({ phone: '+15552220000', role: 'service_contact' }),
      expect.objectContaining({ phone: '+15551110000', role: 'primary' }),
    ]);

    expect(getAppointmentContacts(customer, { appointment_notify_primary: true }))
      .toEqual([
        expect.objectContaining({ phone: '+15552220000', role: 'service_contact' }),
        expect.objectContaining({ phone: '+15551110000', role: 'primary' }),
      ]);

    // Only an EXPLICIT false opts the holder out.
    expect(getAppointmentContacts(customer, { appointment_notify_primary: false }))
      .toEqual([
        expect.objectContaining({ phone: '+15552220000', role: 'service_contact' }),
      ]);
  });

  const multiContactCustomer = {
    ...customer,
    service_contact2_name: 'Sam Spouse',
    service_contact2_phone: '+15553330000',
    service_contact2_email: 'sam@example.com',
    service_contact3_name: 'Pat Manager',
    service_contact3_phone: '+15554440000',
    service_contact3_email: 'pat@example.com',
  };

  test('appointment contacts fan out across all distinct service contact slots', () => {
    expect(getAppointmentContacts(multiContactCustomer, { appointment_notify_primary: false })).toEqual([
      expect.objectContaining({ phone: '+15552220000', role: 'service_contact' }),
      expect.objectContaining({ phone: '+15553330000', role: 'service_contact_2' }),
      expect.objectContaining({ phone: '+15554440000', role: 'service_contact_3' }),
    ]);

    expect(getAppointmentContacts(multiContactCustomer, { appointment_notify_primary: true }))
      .toEqual([
        expect.objectContaining({ phone: '+15552220000', role: 'service_contact' }),
        expect.objectContaining({ phone: '+15553330000', role: 'service_contact_2' }),
        expect.objectContaining({ phone: '+15554440000', role: 'service_contact_3' }),
        expect.objectContaining({ phone: '+15551110000', role: 'primary' }),
      ]);
  });

  test('appointment contacts skip slots that duplicate the primary or an earlier slot', () => {
    const withDupes = {
      ...customer,
      service_contact2_name: 'Dup Of Owner',
      service_contact2_phone: '+15551110000',
      service_contact3_name: 'Dup Of Tenant',
      service_contact3_phone: '+15552220000',
    };
    expect(getAppointmentContacts(withDupes, { appointment_notify_primary: false })).toEqual([
      expect.objectContaining({ phone: '+15552220000', role: 'service_contact' }),
    ]);
    // The 2026-07-24 incident shape: the holder's OWN number sitting in a
    // contact slot is de-duped away, so with the holder opted IN they appear
    // exactly once, as primary — never twice.
    expect(getAppointmentContacts(withDupes, {})).toEqual([
      expect.objectContaining({ phone: '+15552220000', role: 'service_contact' }),
      expect.objectContaining({ phone: '+15551110000', role: 'primary' }),
    ]);
  });

  test('service reports fan out across all distinct service contact emails', () => {
    expect(getServiceReportEmailRecipients(multiContactCustomer, { service_report_notify_primary: false })).toEqual([
      expect.objectContaining({ email: 'terry@example.com', role: 'service_contact' }),
      expect.objectContaining({ email: 'sam@example.com', role: 'service_contact_2' }),
      expect.objectContaining({ email: 'pat@example.com', role: 'service_contact_3' }),
    ]);

    expect(getServiceReportEmailRecipients(multiContactCustomer, { service_report_notify_primary: true }))
      .toEqual([
        expect.objectContaining({ email: 'terry@example.com', role: 'service_contact' }),
        expect.objectContaining({ email: 'sam@example.com', role: 'service_contact_2' }),
        expect.objectContaining({ email: 'pat@example.com', role: 'service_contact_3' }),
        expect.objectContaining({ email: 'lana@example.com', role: 'primary' }),
      ]);
  });

  test('a slot-2 contact still routes when slot 1 is empty', () => {
    const onlySlot2 = {
      id: 'cust-2',
      first_name: 'Lana',
      phone: '+15551110000',
      email: 'lana@example.com',
      service_contact2_name: 'Sam Spouse',
      service_contact2_phone: '+15553330000',
      service_contact2_email: 'sam@example.com',
      service_contacts_consent_at: '2026-07-22T00:00:00Z',
    };
    expect(getAppointmentContacts(onlySlot2, { appointment_notify_primary: false })).toEqual([
      expect.objectContaining({ phone: '+15553330000', role: 'service_contact_2' }),
    ]);
    expect(getServiceReportEmailRecipients(onlySlot2, { service_report_notify_primary: false })).toEqual([
      expect.objectContaining({ email: 'sam@example.com', role: 'service_contact_2' }),
    ]);
  });

  test('SMS fanout skips service contacts when the consent artifact is missing (#2948 gate)', () => {
    const unstamped = { ...customer, service_contacts_consent_at: null };
    // Service-contact texting targets drop; the primary still gets texts.
    expect(getAppointmentContacts(unstamped, {})).toEqual([
      expect.objectContaining({ phone: '+15551110000', role: 'primary' }),
    ]);
    // Email routing is NOT part of the SMS consent gate. Holder explicitly
    // opted out so this asserts the gate alone — and note that BEFORE
    // 20260725000003 this ungated path dropped the holder even with no consent
    // artifact, which is why it was the more exposed of the two.
    expect(getServiceReportEmailRecipients(unstamped, { service_report_notify_primary: false })).toEqual([
      expect.objectContaining({ email: 'terry@example.com', role: 'service_contact' }),
    ]);
  });

  test('getServiceContactSmsRecipient resolves a COHERENT identity per consent state (#2955 P1)', () => {
    const { getServiceContact, getServiceContactSmsRecipient } = require('../services/customer-contact');
    const unstamped = { ...customer, service_contacts_consent_at: null };
    // Unstamped → the primary as a whole person (phone AND name together —
    // never the primary's phone addressed with the contact's name).
    expect(getServiceContactSmsRecipient(unstamped)).toEqual(expect.objectContaining({
      phone: '+15551110000',
      name: 'Lana',
      role: 'primary',
    }));
    // Stamped → the service contact as themselves.
    expect(getServiceContactSmsRecipient(customer)).toEqual(expect.objectContaining({
      phone: '+15552220000',
      name: 'Terry Tenant',
      role: 'service_contact',
    }));
    // getServiceContact itself stays ungated (email/display callers).
    expect(getServiceContact(unstamped)).toEqual(expect.objectContaining({
      phone: '+15552220000',
      email: 'terry@example.com',
    }));
  });

  test('an EXPLICIT opt-out wins even when there is no other recipient (codex #2992 P1)', () => {
    // The old `!contacts.length ||` safety net overrode a stored false, so
    // unchecking the toggle did nothing for an account with no distinct
    // consented contact — the UI promised an opt-out the send path ignored.
    const noContacts = {
      id: 'cust-9', first_name: 'Solo', phone: '+15551110000', email: 'solo@example.com',
    };
    expect(getAppointmentContacts(noContacts, {})).toEqual([
      expect.objectContaining({ phone: '+15551110000', role: 'primary' }),
    ]);
    expect(getAppointmentContacts(noContacts, { appointment_notify_primary: false })).toEqual([]);
    expect(getServiceReportEmailRecipients(noContacts, { service_report_notify_primary: false })).toEqual([]);

    // Consent artifact missing => service contacts drop, but an explicit
    // opt-out must still not resurrect the holder.
    const unstamped = { ...customer, service_contacts_consent_at: null };
    expect(getAppointmentContacts(unstamped, { appointment_notify_primary: false })).toEqual([]);
  });

  test('a FAILED preference lookup fails closed, not default-on (codex #2992 P1)', () => {
    const { PREFS_UNAVAILABLE } = require('../services/customer-contact');
    // A transient DB error must not be read as "no preference stored" and
    // silently override a customer's opt-out.
    expect(getAppointmentContacts(customer, PREFS_UNAVAILABLE)).toEqual([
      expect.objectContaining({ phone: '+15552220000', role: 'service_contact' }),
    ]);
    // Audit r2-completion-live-money-tail-1 P1 follow-up: getServiceReportEmailRecipients
    // now enforces the account-wide email_enabled/service_completed switches
    // up front, so an unreadable prefs row must fail closed to NO recipients
    // at all — previously this only suppressed the primary, so the service
    // contact below still got the report + PDF during a transient DB
    // failure even though the account might be fully opted out.
    expect(getServiceReportEmailRecipients(customer, PREFS_UNAVAILABLE)).toEqual([]);
    // Every OTHER field still reads exactly like the `{}` callers passed before,
    // so nothing beyond the notify-primary decision changes.
    expect(PREFS_UNAVAILABLE.sms_enabled).toBeUndefined();
  });

  test('a tenant contact never gets the service report email', () => {
    const tenantSlot = { ...customer, service_contact_role: 'tenant' };
    expect(getServiceReportEmailRecipients(tenantSlot, {})).toEqual([
      expect.objectContaining({ email: 'lana@example.com', role: 'primary' }),
    ]);
    // Role match ignores case and padding.
    expect(getServiceReportEmailRecipients({ ...customer, service_contact_role: ' Tenant ' }, {}))
      .toEqual([expect.objectContaining({ role: 'primary' })]);
    // Appointment texts still reach the tenant: they open the door.
    expect(getAppointmentContacts(tenantSlot, { appointment_notify_primary: false })).toEqual([
      expect.objectContaining({ phone: '+15552220000', role: 'service_contact' }),
    ]);
  });

  test('on a property-manager account, only a manager or landlord contact gets the report', () => {
    const managed = {
      ...customer,
      contact_role: 'property_manager',
      service_contact2_name: 'Pat Coordinator',
      service_contact2_phone: '+15553330000',
      service_contact2_email: 'pat@example.com',
      service_contact2_role: 'property_manager',
      service_contact3_name: 'Lee Landlord',
      service_contact3_email: 'lee@example.com',
      service_contact3_role: 'landlord',
    };
    // Slot 1 has no role (added by hand): treated as the occupant.
    expect(getServiceReportEmailRecipients(managed, {}).map((r) => r.email)).toEqual([
      'pat@example.com', 'lee@example.com', 'lana@example.com',
    ]);
    // The billing copy still goes out: it is the manager side.
    expect(getServiceReportEmailRecipients(managed, {
      service_report_notify_primary: false,
      service_report_notify_billing: true,
      billing_email: 'ap@example.com',
    }).map((r) => r.email)).toEqual(['pat@example.com', 'lee@example.com', 'ap@example.com']);
    // An owner account keeps today's rule: an unlabeled contact gets the report.
    expect(getServiceReportEmailRecipients({ ...managed, contact_role: 'owner' }, {}).map((r) => r.email))
      .toEqual(['terry@example.com', 'pat@example.com', 'lee@example.com', 'lana@example.com']);
  });

  test('a profile\'s own account holder always gets their own report; the account role governs its contacts', () => {
    const property = { ...customer, account_id: 'acct-1', is_primary_profile: false };
    // Holder marked tenant, owner account: the holder and the unlabeled contact get it.
    expect(getServiceReportEmailRecipients({ ...property, contact_role: 'tenant', account_contact_role: '' }, {}).map((r) => r.email))
      .toEqual(['terry@example.com', 'lana@example.com']);
    // Manager account: the unlabeled contact is withheld, the holder is not.
    expect(getServiceReportEmailRecipients({ ...property, contact_role: 'owner', account_contact_role: 'property_manager' }, {})
      .map((r) => r.email)).toEqual(['lana@example.com']);
    // A primary profile's own role is the account's.
    expect(getServiceReportEmailRecipients({ ...customer, contact_role: 'tenant' }, {}).map((r) => r.email))
      .toEqual(['terry@example.com', 'lana@example.com']);
  });

  test('deny wins: an email recorded on a tenant slot is withheld even when another slot repeats it', () => {
    const dup = {
      ...customer,
      service_contact_role: 'tenant',
      service_contact2_name: 'Terry Again', service_contact2_email: 'TERRY@example.com', service_contact2_role: 'home_buyer',
    };
    expect(getServiceReportEmailRecipients(dup, {}).map((r) => r.email)).toEqual(['lana@example.com']);
  });

  test('real estate agent, realtor, listing agent, and home seller slots never get service report emails (owner 2026-12-15)', () => {
    for (const role of ['real_estate_agent', 'realtor', 'listing_agent', 'home_seller']) {
      const slot = { ...customer, service_contact_role: role };
      expect(getServiceReportEmailRecipients(slot, {}).map((r) => r.email)).toEqual(['lana@example.com']);
      // Deny wins even if another slot repeats the agent's email under an allowed role.
      const dup = { ...slot, service_contact2_name: 'Dup', service_contact2_email: 'TERRY@example.com', service_contact2_role: 'home_buyer' };
      expect(getServiceReportEmailRecipients(dup, {}).map((r) => r.email)).toEqual(['lana@example.com']);
      // Billing copy also respects withheld slot addresses while preserving the primary holder exception.
      expect(getServiceReportEmailRecipients(slot, { service_report_notify_billing: true, billing_email: 'terry@example.com' }).map((r) => r.email))
        .toEqual(['lana@example.com']);
      expect(getServiceReportEmailRecipients(slot, { service_report_notify_billing: true, billing_email: 'lana@example.com' }).map((r) => r.email))
        .toEqual(['lana@example.com']);
    }
    // Non-agent household contacts still receive reports.
    expect(getServiceReportEmailRecipients({ ...customer, service_contact_role: 'spouse_partner' }, {}).map((r) => r.email))
      .toEqual(['terry@example.com', 'lana@example.com']);
  });

  test('non-caller agents and sellers stay out of permanent appointment delivery, promoted caller agents stay eligible without holder tracker links (owner 2026-12-15)', () => {
    for (const role of ['home_seller', 'listing_agent', 'real_estate_agent', 'realtor']) {
      const slotCust = { ...customer, service_contact_role: role };
      expect(getAppointmentContacts(slotCust, { appointment_notify_primary: false })).toEqual([]);
      expect(getAppointmentContacts(slotCust, {}).map((c) => c.role)).toEqual(['primary']);
      // Deny wins even if the same phone sits in an unlabeled earlier slot AND an excluded later slot.
      const dupSlot = {
        ...customer,
        service_contact_role: null,
        service_contact2_name: 'Dup Seller',
        service_contact2_phone: customer.service_contact_phone,
        service_contact2_role: role,
      };
      expect(getAppointmentContacts(dupSlot, { appointment_notify_primary: false })).toEqual([]);
    }
    // Promoted calling buyer-agent (tagged in server-owned promoted_caller_slot_phone_keys) stays eligible for appointment texts,
    // while home_seller / listing_agent stay excluded even if somehow tagged.
    const promotedAgent = {
      ...customer,
      service_contact_role: 'real_estate_agent',
      service_preferences: { promoted_caller_slot_phone_keys: ['5552220000'] },
    };
    expect(getAppointmentContacts(promotedAgent, { appointment_notify_primary: false }).map((c) => c.role)).toEqual(['service_contact']);
    expect(getAppointmentContacts({ ...promotedAgent, service_contact_role: 'home_seller' }, { appointment_notify_primary: false })).toEqual([]);
    // Report-withheld slots (including promoted caller agents and tenants) never receive the holder /track/:token URL.
    for (const role of ['tenant', 'real_estate_agent', 'realtor', 'listing_agent', 'home_seller']) {
      const slotCust = { ...customer, service_contact_role: role };
      expect(contactWithheldFromReports(slotCust, { role: 'service_contact', phone: customer.service_contact_phone })).toBe(true);
      expect(enRouteTrackerVarsForContact(slotCust, { role: 'service_contact', phone: customer.service_contact_phone }, {
        trackClause: 'Track live: https://go.test/l/tok\n\n', trackUrl: 'https://go.test/l/tok',
      })).toEqual({ track_clause: '', track_url: '' });
      expect(emailWithheldFromReports(slotCust, customer.service_contact_email)).toBe(true);
    }
    // Primary holder and spouse slot still receive the holder tracker URL.
    const spouseCust = { ...customer, service_contact_role: 'spouse_partner' };
    expect(contactWithheldFromReports(spouseCust, { role: 'primary', phone: customer.phone })).toBe(false);
    expect(contactWithheldFromReports(spouseCust, { role: 'service_contact', phone: customer.service_contact_phone })).toBe(false);
    expect(enRouteTrackerVarsForContact(spouseCust, { role: 'primary', phone: customer.phone }, {
      trackClause: 'Track live: https://go.test/l/tok\n\n', trackUrl: 'https://go.test/l/tok',
    })).toEqual({ track_clause: 'Track live: https://go.test/l/tok\n\n', track_url: 'https://go.test/l/tok' });
  });

  test('a property profile whose account role is unknown withholds every unlabeled contact', () => {
    const unresolved = { ...customer, account_id: 'acct-1', is_primary_profile: false };
    expect(getServiceReportEmailRecipients(unresolved, {}).map((r) => r.email)).toEqual(['lana@example.com']);
    // Resolved to an owner account: today's rule.
    expect(getServiceReportEmailRecipients({ ...unresolved, account_contact_role: '' }, {}).map((r) => r.email))
      .toEqual(['terry@example.com', 'lana@example.com']);
  });

  test('DISABLE_CONTACT_CONSENT_GATE=1 restores ungated fanout (kill switch)', () => {
    const unstamped = { ...customer, service_contacts_consent_at: null };
    process.env.DISABLE_CONTACT_CONSENT_GATE = '1';
    try {
      // Holder explicitly opted out so this asserts the CONSENT gate alone —
      // with the default (opt-in) they would also appear as primary.
      expect(getAppointmentContacts(unstamped, { appointment_notify_primary: false })).toEqual([
        expect.objectContaining({ phone: '+15552220000', role: 'service_contact' }),
      ]);
    } finally {
      delete process.env.DISABLE_CONTACT_CONSENT_GATE;
    }
  });
});

describe('contactSlotMayLogIn — GATE_CONTACT_LOGIN_HOLDER_ONLY', () => {
  const { contactSlotMayLogIn, loginAttestedPrefs } = require('../services/customer-contact');
  const KEY = '5552220000';
  const withPrefs = (prefs, source = 'portal_account_holder') => ({
    ...customer, service_contacts_consent_source: source, service_preferences: prefs,
  });
  const listed = (keys) => JSON.stringify({ login_attested_phone_keys: keys });

  afterEach(() => { delete process.env.GATE_CONTACT_LOGIN_HOLDER_ONLY; });

  test('gate off: the stamp alone authorizes login whatever wrote it (unchanged)', () => {
    for (const source of ['call_pipeline_request', 'portal_account_holder', null]) {
      expect(contactSlotMayLogIn(withPrefs(null, source), KEY)).toBe(true);
    }
  });

  test('gate on: only a phone the holder\'s portal save listed authorizes login, whatever the stamp source', () => {
    process.env.GATE_CONTACT_LOGIN_HOLDER_ONLY = 'true';
    expect(contactSlotMayLogIn(withPrefs(listed([KEY])), KEY)).toBe(true);
    expect(contactSlotMayLogIn(withPrefs({ login_attested_phone_keys: [KEY] }, 'call_pipeline_request'), KEY)).toBe(true);
    for (const source of ['call_pipeline_request', 'legacy_grandfathered_backfill', 'recipient_optin_confirmed', 'portal_account_holder', null]) {
      expect(contactSlotMayLogIn(withPrefs(null, source), KEY)).toBe(false);
      expect(contactSlotMayLogIn(withPrefs(listed(['5559990000']), source), KEY)).toBe(false);
    }
  });

  test('gate on: an unstamped account or an unconsented slot phone is still refused', () => {
    process.env.GATE_CONTACT_LOGIN_HOLDER_ONLY = 'true';
    expect(contactSlotMayLogIn({ ...withPrefs(listed([KEY])), service_contacts_consent_at: null }, KEY)).toBe(false);
    expect(contactSlotMayLogIn(withPrefs(JSON.stringify({ login_attested_phone_keys: [KEY], unconsented_slot_phone_keys: [KEY] })), KEY)).toBe(false);
  });

  test('a call-stamped contact still receives texts with the gate on (only login changes)', () => {
    process.env.GATE_CONTACT_LOGIN_HOLDER_ONLY = 'true';
    expect(getAppointmentContacts(withPrefs(null, 'call_pipeline_request'), { appointment_notify_primary: false })).toEqual([
      expect.objectContaining({ phone: '+15552220000', role: 'service_contact' }),
    ]);
  });

  test('loginAttestedPrefs: an attested save lists the stored phones and keeps other prefs; any other save drops the list', () => {
    const row = { service_preferences: JSON.stringify({ unconsented_slot_phone_keys: ['5551110001'], login_attested_phone_keys: ['5550000000'] }) };
    expect(loginAttestedPrefs(row, ['+1 (555) 222-0000', '', null, '5552220000'], true)).toEqual({
      unconsented_slot_phone_keys: ['5551110001'], login_attested_phone_keys: ['5552220000'],
    });
    expect(loginAttestedPrefs(row, ['5552220000'], false)).toEqual({ unconsented_slot_phone_keys: ['5551110001'] });
    expect(loginAttestedPrefs({ service_preferences: null }, ['5552220000'], false)).toBeUndefined();
    expect(loginAttestedPrefs({ service_preferences: null }, ['5552220000'], true)).toEqual({ login_attested_phone_keys: ['5552220000'] });
    expect(loginAttestedPrefs({ service_preferences: { a: 1 } }, [], true)).toEqual({ a: 1, login_attested_phone_keys: [] });
  });
});

describe('a tenant gets the service reports only when the customer said yes (owner 2026-12-28)', () => {
  const contact = require('../services/customer-contact');
  const { resolveProjectEmailRecipient } = require('../services/project-email');
  const ok = (person_key) => ({ person_key, by: 'admin-1', at: '2026-12-28T15:00:00.000Z' });
  const row = (overrides = {}) => ({
    id: 'cust-1', first_name: 'Pat', phone: '+19415550101', email: 'pat@example.com', is_primary_profile: true, contact_role: null,
    service_contact_name: 'Terry Tenant', service_contact_phone: '+19415550303', service_contact_email: 'terry@example.com', service_contact_role: 'tenant',
    ...overrides,
  });
  const emails = (customer) => contact.getServiceReportEmailRecipients(customer, {}).map((r) => r.email).sort();

  test.each([
    ['nothing recorded', {}, false],
    ['a yes for this tenant', { service_preferences: { tenant_report_oks: [ok('9415550303')] } }, true],
    ['the same yes read as text', { service_preferences: JSON.stringify({ tenant_report_oks: [ok('9415550303')] }) }, true],
    ['a yes for the tenant before them', { service_preferences: { tenant_report_oks: [ok('9415550999')] } }, false],
    ['a yes with no record of who took it', { service_preferences: { tenant_report_oks: [{ person_key: '9415550303' }] } }, false],
    ['a yes on a property manager account', { contact_role: 'property_manager', service_preferences: { tenant_report_oks: [ok('9415550303')] } }, true],
    ['an email-only tenant with a yes', { service_contact_phone: null, service_preferences: { tenant_report_oks: [ok('terry@example.com')] } }, true],
    ['a yes never opens an agent', { service_contact_role: 'real_estate_agent', service_preferences: { tenant_report_oks: [ok('9415550303')] } }, false],
    ['nor an occupant with no role on a manager account', { contact_role: 'property_manager', service_contact_role: null, service_preferences: { tenant_report_oks: [ok('9415550303')] } }, false],
  ])('%s', (_name, overrides, gets) => {
    expect(emails(row(overrides))).toEqual(gets ? ['pat@example.com', 'terry@example.com'] : ['pat@example.com']);
  });

  test('taking the yes back closes the reports again and leaves the other settings alone', () => {
    const [slot] = contact.getServiceContactSlots(row());
    const yes = row({ service_preferences: { interior: true } });
    yes.service_preferences = contact.withTenantReportOk(yes, slot, { ok: true, by: 'admin-1' });
    expect(emails(yes)).toContain('terry@example.com');
    expect(yes.service_preferences.interior).toBe(true);
    yes.service_preferences = contact.withTenantReportOk(yes, slot, { ok: false, by: 'admin-1' });
    expect(emails(yes)).toEqual(['pat@example.com']);
  });

  test('the yes opens service reports only: the project report still goes to the customer, and the tenant still gets no tracker link and no full access', () => {
    const yes = row({ service_preferences: { tenant_report_oks: [ok('9415550303')] } });
    expect(resolveProjectEmailRecipient(yes, { applyReportRule: true }).email).toBe('pat@example.com');
    const [slot] = contact.getServiceContactSlots(yes);
    expect(contact.enRouteTrackerVarsForContact(yes, slot, { trackClause: 'Track it: x', trackUrl: 'https://x' })).toEqual({ track_clause: '', track_url: '' });
    expect(require('../services/contact-access-grants').slotEligibleForFullAccess(yes, '9415550303')).toBe(false);
  });
});
