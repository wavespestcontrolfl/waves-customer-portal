const mockActivePartner = jest.fn(async () => null);
jest.mock('../services/call-referral-partner', () => ({ ...jest.requireActual('../services/call-referral-partner'), activePartner: (...a) => mockActivePartner(...a) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const mockAcquireOccupancyLock = jest.fn(async () => null);
const mockFindConflictingVisits = jest.fn(async () => []);
const mockAcquireSelfBookingDayCapLock = jest.fn(async () => null);
const mockLockCustomerComms = jest.fn(async () => null);
const mockLockSmsPhone = jest.fn(async () => null);
const mockEnsureCustomerAccount = jest.fn(async () => ({ accountId: 'acct-allow-1', created: true }));
const mockInsertPreClosedPlaceholderRowInTx = jest.fn(async () => ({ id: 'rem-pre-1' }));
const mockLoadBookableCallServices = jest.fn(async () => [
  { id: 'svc-waves', service_key: 'lawn_inspection', name: 'Waves Assessment' },
  { id: 'svc-rodent', service_key: 'rodent_trapping', name: 'Rodent Trapping Service' },
]);

jest.mock('../services/scheduling/occupancy', () => ({
  acquireOccupancyLock: mockAcquireOccupancyLock,
  findConflictingVisits: mockFindConflictingVisits,
}));
jest.mock('../services/availability', () => ({ acquireSelfBookingDayCapLock: mockAcquireSelfBookingDayCapLock }));
jest.mock('../utils/customer-comms-lock', () => ({ lockCustomerComms: mockLockCustomerComms, lockSmsPhone: mockLockSmsPhone }));
jest.mock('../routes/admin-customers', () => ({ ensureCustomerAccount: mockEnsureCustomerAccount }));
jest.mock('../services/appointment-reminders', () => ({ insertPreClosedPlaceholderRowInTx: mockInsertPreClosedPlaceholderRowInTx }));
jest.mock('../services/technician-eligibility', () => ({
  assertAssignableTechnician: jest.fn(async () => null),
  NOT_ASSIGNABLE: 'NOT_ASSIGNABLE',
}));
jest.mock('../services/scheduling/staff-save-route-check', () => ({
  placeBookingSavedVisit: jest.fn(async () => null),
}));
jest.mock('../services/call-booking-catalog', () => {
  const actual = jest.requireActual('../services/call-booking-catalog');
  return { ...actual, loadBookableCallServices: mockLoadBookableCallServices };
});

const relayBooking = require('../services/voice-agent/relay-booking');

function makeCommitDb({ capCount = 0, existingCustomer = null, existingVisit = null, priorForCall = null, liveServiceRow } = {}) {
  const customerInserts = [];
  const propertyPrefsInserts = [];
  const notificationPrefsInserts = [];
  const serviceInserts = [];
  const triageInserts = [];
  const phoneSqls = [];

  const trx = (table) => {
    if (table === 'services') {
      return {
        where: (cond) => ({
          first: async () => (liveServiceRow !== undefined
            ? liveServiceRow
            : { id: cond?.id || 'svc-rodent', service_key: 'rodent_trapping', name: 'Rodent Trapping Service', billing_type: 'one_time', pricing_type: 'variable', base_price: 350 }),
        }),
      };
    }
    if (table === 'scheduled_services') {
      return {
        where: (cond) => {
          if (cond && cond.source_action === relayBooking.VOICE_ALLOWLIST_BOOKING_SOURCE_ACTION) {
            const capChain = { whereRaw: () => capChain, count: () => ({ first: async () => ({ count: String(capCount) }) }) };
            return capChain;
          }
          if (cond && cond.source_call_log_id !== undefined) {
            const q = { whereNotIn: () => q, first: async () => priorForCall };
            return q;
          }
          const q = { where: () => q, whereIn: () => q, whereNotIn: () => q, whereBetween: () => q, orWhere: () => q, first: async () => existingVisit };
          return q;
        },
        insert: (row) => {
          serviceInserts.push(row);
          return { returning: async () => [{ id: 'ss-allow-1', ...row }] };
        },
      };
    }
    if (table === 'customers') {
      return {
        where: () => ({ first: async () => ({ is_primary_profile: true, account_id: 'acct-allow-1' }) }),
        whereNull: () => ({
          where: (fn) => {
            if (typeof fn === 'function') fn.call({ orWhereRaw: (sql) => phoneSqls.push(sql) });
            return { first: async () => existingCustomer };
          },
        }),
        insert: (row) => {
          customerInserts.push({ ...row, _phoneSqls: phoneSqls });
          return { returning: async () => [{ id: 'cust-allow-1' }] };
        },
      };
    }
    if (table === 'property_preferences') {
      return {
        insert: (row) => {
          propertyPrefsInserts.push(row);
          return { onConflict: () => ({ ignore: async () => 1 }) };
        },
      };
    }
    if (table === 'notification_prefs') {
      return {
        insert: (row) => {
          notificationPrefsInserts.push(row);
          return { onConflict: () => ({ ignore: async () => 1 }) };
        },
      };
    }
    if (table === 'triage_items') {
      return {
        insert: (row) => {
          triageInserts.push(row);
          return { onConflict: () => ({ ignore: () => ({ returning: async () => [{ id: 'ti-1' }] }) }) };
        },
      };
    }
    if (table === 'call_log') {
      return { where: () => ({ update: async () => 1 }) };
    }
    return {};
  };
  trx.raw = jest.fn(async () => ({ rows: [] }));

  return {
    db: { transaction: async (fn) => fn(trx) },
    customerInserts,
    propertyPrefsInserts,
    notificationPrefsInserts,
    serviceInserts,
    triageInserts,
  };
}

describe('realtime-v2 allowlist booking & atomic commit', () => {
  const savedCap = process.env.VOICE_AI_ALLOWLIST_DAILY_CAP;
  const savedAllowlist = process.env.GATE_VOICE_AI_ALLOWLIST_BOOKING;
  const savedBooking = process.env.GATE_VOICE_AI_BOOKING;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.VOICE_AI_ALLOWLIST_DAILY_CAP;
    process.env.GATE_VOICE_AI_ALLOWLIST_BOOKING = 'true';
    process.env.GATE_VOICE_AI_BOOKING = 'true';
  });

  afterAll(() => {
    process.env.VOICE_AI_ALLOWLIST_DAILY_CAP = savedCap;
    process.env.GATE_VOICE_AI_ALLOWLIST_BOOKING = savedAllowlist;
    process.env.GATE_VOICE_AI_BOOKING = savedBooking;
  });

  test('isAllowlistBookingService and allowlistDailyCap enforce exact keys and default cap 4', () => {
    for (const key of ['pest_general_quarterly', 'pest_general_bimonthly', 'pest_general_monthly', 'pest_general_semiannual', 'one_time_pest_control', 'rodent_trapping', 'lawn_inspection']) {
      expect(relayBooking.isAllowlistBookingService({ service_key: key })).toBe(true);
    }
    expect(relayBooking.isAllowlistBookingService({ service_key: 'termite_liquid' })).toBe(false);
    expect(relayBooking.isAllowlistBookingService(null)).toBe(false);

    expect(relayBooking.allowlistDailyCap()).toBe(4);
    process.env.VOICE_AI_ALLOWLIST_DAILY_CAP = '7';
    expect(relayBooking.allowlistDailyCap()).toBe(7);
    process.env.VOICE_AI_ALLOWLIST_DAILY_CAP = '0';
    expect(relayBooking.allowlistDailyCap()).toBe(4);
  });

  test('resolveBookableService honors fallbackToAssessment: false on unmatched ask', async () => {
    const withFallback = await relayBooking.resolveBookableService({}, 'Mysterious Bug', { fallbackToAssessment: true });
    expect(withFallback?.service_key).toBe('lawn_inspection');

    const strictNull = await relayBooking.resolveBookableService({}, 'Mysterious Bug', { fallbackToAssessment: false });
    expect(strictNull).toBeNull();
  });

  test('commitVoiceBooking allowlist enforces gates, ZIP, callLogId dedupe, daily cap, secondary_phone collision, and atomic customer insert', async () => {
    const basePayload = {
      customerId: null,
      dateStr: '2026-12-10',
      windowStart: '09:00',
      windowEnd: '10:00',
      insertData: {
        customer_id: null, technician_id: 'tech-1', scheduled_date: '2026-12-10',
        window_start: '09:00:00', window_end: '10:00:00', service_type: 'Rodent Trapping Service',
        estimated_duration_minutes: 60, status: 'confirmed', customer_confirmed: true, primary_line_price: 99,
        service_address_line1: '8309 Genoa Blvd', service_address_city: 'Lakewood Ranch', service_address_state: 'FL', service_address_zip: '34202',
      },
      callLogId: 'call-1',
      catalogRow: { id: 'svc-rodent', service_key: 'rodent_trapping', name: 'Rodent Trapping Service', billing_type: 'one_time', pricing_type: 'variable', base_price: 350 },
      slot: { start_label: '9:00 AM' },
      thirdParty: false,
      allowlistDirect: true,
      dailyAllowlistCap: 4,
      allowlistCustomerData: {
        first_name: 'R'.repeat(65), last_name: 'M'.repeat(65), phone: '+1 (941) 555-0199 ext 42',
        address_line1: '8309 Genoa Blvd', city: 'C'.repeat(65), state: 'FL', zip: '34202',
        latitude: null, longitude: '',
        status: 'active', id: 'forged-cust-id', password_hash: 'forged',
      },
    };

    process.env.GATE_VOICE_AI_ALLOWLIST_BOOKING = 'false';
    process.env.GATE_VOICE_AI_BOOKING = 'false';
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, allowlistDirect: false, db: makeCommitDb().db })).toEqual({ status: 'requires_office_review' });
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: makeCommitDb().db })).toEqual({ status: 'requires_office_review' });
    process.env.GATE_VOICE_AI_ALLOWLIST_BOOKING = 'true';
    process.env.GATE_VOICE_AI_BOOKING = 'true';

    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: makeCommitDb().db, insertData: { ...basePayload.insertData, service_address_line1: '' } })).toEqual({ status: 'requires_office_review' });

    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: makeCommitDb().db, insertData: { ...basePayload.insertData, status: 'pending', customer_confirmed: false } })).toEqual({ status: 'requires_office_review' });
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, thirdParty: undefined, db: makeCommitDb().db })).toEqual({ status: 'requires_office_review' });
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: makeCommitDb({ liveServiceRow: null }).db })).toEqual({ status: 'requires_office_review' });
    const nullIdCat = { id: null, service_key: 'rodent_trapping', name: 'Rodent' };
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: makeCommitDb({ liveServiceRow: nullIdCat }).db, catalogRow: nullIdCat })).toEqual({ status: 'requires_office_review' });
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: makeCommitDb().db, thirdParty: true })).toEqual({ status: 'requires_office_review' });
    const badCat = { id: 'svc-x', service_key: 'termite_liquid', name: 'Termite' };
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: makeCommitDb({ liveServiceRow: badCat }).db, catalogRow: badCat })).toEqual({ status: 'requires_office_review' });
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: makeCommitDb().db, callLogId: null })).toEqual({ status: 'requires_office_review' });
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: makeCommitDb().db, insertData: { ...basePayload.insertData, service_address_zip: '342021' } })).toEqual({ status: 'requires_office_review' });
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: makeCommitDb().db, insertData: { ...basePayload.insertData, service_address_city: 'Miami' } })).toEqual({ status: 'requires_office_review' });
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: makeCommitDb().db, insertData: { ...basePayload.insertData, service_address_state: 'NY' } })).toEqual({ status: 'requires_office_review' });
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: makeCommitDb().db, insertData: { ...basePayload.insertData, service_address_city: 'Punta Gorda', service_address_zip: '33982' } })).toEqual({ status: 'requires_office_review' });

    process.env.VOICE_AI_ALLOWLIST_DAILY_CAP = '1';
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: makeCommitDb({ capCount: 1 }).db, dailyAllowlistCap: 10 })).toEqual({ status: 'daily_cap_reached' });
    delete process.env.VOICE_AI_ALLOWLIST_DAILY_CAP;

    const capped = makeCommitDb({ capCount: 4 });
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: capped.db })).toEqual({ status: 'daily_cap_reached' });
    expect(capped.customerInserts).toHaveLength(0);

    const existingPhone = makeCommitDb({ capCount: 1, existingCustomer: { id: 'cust-existing' } });
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: existingPhone.db })).toEqual({ status: 'requires_office_review' });
    expect(existingPhone.serviceInserts).toHaveLength(0);

    // A referral partner booking for his client: the office books it, and he is not made the customer.
    mockActivePartner.mockResolvedValueOnce({ contact_name: 'Jordan' });
    const partnerLine = makeCommitDb({ capCount: 1 });
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: partnerLine.db })).toEqual({ status: 'requires_office_review' });
    expect([partnerLine.customerInserts, partnerLine.serviceInserts]).toEqual([[], []]);

    const nullRodent = { id: 'svc-rodent', service_key: 'rodent_trapping', name: 'Rodent Trapping Service', billing_type: 'one_time', pricing_type: 'variable', base_price: null };
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: makeCommitDb({ liveServiceRow: nullRodent }).db, catalogRow: nullRodent })).toEqual({ status: 'requires_office_review' });
    const rodent450 = { id: 'svc-rodent', service_key: 'rodent_trapping', name: 'Rodent Trapping Service', billing_type: 'one_time', pricing_type: 'variable', base_price: 450 };
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: makeCommitDb({ liveServiceRow: rodent450 }).db, catalogRow: rodent450 })).toEqual({ status: 'requires_office_review' });
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: makeCommitDb().db, insertData: { ...basePayload.insertData, service_address_line1: 'Genoa Blvd' } })).toEqual({ status: 'requires_office_review' });
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: makeCommitDb().db, allowlistCustomerData: { ...basePayload.allowlistCustomerData, phone: '+449415550199' } })).toEqual({ status: 'missing_customer' });

    const otpRow = { id: 'svc-otp', service_key: 'one_time_pest_control', name: 'One-Time Pest', billing_type: 'one_time', pricing_type: 'variable' };
    const oneTimeVariable = makeCommitDb({ capCount: 1, liveServiceRow: otpRow });
    expect(await relayBooking.commitVoiceBooking({
      ...basePayload, db: oneTimeVariable.db,
      insertData: { ...basePayload.insertData, estimated_price: 195, service_address_state: 'Florida' },
      allowlistCustomerData: { ...basePayload.allowlistCustomerData, state: 'Florida' },
      catalogRow: otpRow,
    })).toEqual({ status: 'ok', scheduledServiceId: 'ss-allow-1', customerId: 'cust-allow-1', callLogId: 'call-1' });
    expect(oneTimeVariable.serviceInserts[0].estimated_price).toBeNull();
    expect(oneTimeVariable.serviceInserts[0].primary_line_price).toBeNull();
    expect(oneTimeVariable.serviceInserts[0].create_invoice_on_complete).toBe(false);
    expect(oneTimeVariable.serviceInserts[0].service_address_state).toBe('FL');
    expect(oneTimeVariable.customerInserts[0].state).toBe('FL');
    expect(mockLockSmsPhone).toHaveBeenCalled();

    const sameCallRetry = makeCommitDb({ capCount: 1, existingVisit: null, priorForCall: { id: 'ss-earlier-date' } });
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: sameCallRetry.db, dateStr: '2026-12-12' })).toEqual({ status: 'duplicate' });
    expect(sameCallRetry.customerInserts).toHaveLength(0);
    expect(sameCallRetry.serviceInserts).toHaveLength(0);

    const okRun = makeCommitDb({ capCount: 2 });
    const res = await relayBooking.commitVoiceBooking({ ...basePayload, db: okRun.db });
    expect(res).toEqual({ status: 'ok', scheduledServiceId: 'ss-allow-1', customerId: 'cust-allow-1', callLogId: 'call-1' });
    expect(mockInsertPreClosedPlaceholderRowInTx).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      scheduledServiceId: 'ss-allow-1', customerId: 'cust-allow-1', apptTime: expect.any(Date), serviceLabel: 'Rodent Trapping Service', source: 'booking_new',
    }));
    mockInsertPreClosedPlaceholderRowInTx.mockRejectedValueOnce(new Error('reminder tx failure'));
    expect(await relayBooking.commitVoiceBooking({ ...basePayload, db: makeCommitDb({ capCount: 2 }).db })).toEqual({ status: 'error' });
    expect(okRun.customerInserts[0]).toEqual(expect.objectContaining({
      account_id: 'acct-allow-1', is_primary_profile: true, profile_label: 'Primary',
      active: true, phone: '+19415550199', first_name: 'R'.repeat(50), last_name: 'M'.repeat(50), city: 'C'.repeat(50),
    }));
    expect(okRun.customerInserts[0].latitude).toBeUndefined();
    expect(okRun.customerInserts[0].longitude).toBeUndefined();
    expect(okRun.customerInserts[0].id).toBeUndefined();
    expect(okRun.customerInserts[0].password_hash).toBeUndefined();
    expect(okRun.customerInserts[0]._phoneSqls.join(' ')).toContain('secondary_phone');
    expect(okRun.customerInserts[0]._phoneSqls.join(' ')).toContain('ext');
    expect(okRun.customerInserts[0].status).toBeUndefined();
    expect(okRun.propertyPrefsInserts).toEqual([{ customer_id: 'cust-allow-1' }]);
    expect(okRun.notificationPrefsInserts).toEqual([{
      customer_id: 'cust-allow-1', seasonal_tips: null, marketing_offers: null,
    }]);
    expect(okRun.serviceInserts[0].customer_id).toBe('cust-allow-1');
    expect(okRun.serviceInserts[0].service_id).toBe('svc-rodent');
    expect(okRun.serviceInserts[0].estimated_price).toBe(350);
    expect(okRun.serviceInserts[0].primary_line_price).toBe(350);
    expect(okRun.serviceInserts[0].create_invoice_on_complete).toBe(true);
    expect(okRun.serviceInserts[0].source_call_log_id).toBe('call-1');
    expect(okRun.serviceInserts[0].source_action).toBe(relayBooking.VOICE_ALLOWLIST_BOOKING_SOURCE_ACTION);
    expect(okRun.triageInserts).toHaveLength(0);
  });
});
