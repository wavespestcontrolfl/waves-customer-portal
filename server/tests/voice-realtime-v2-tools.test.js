const mockLoggerWarn = jest.fn();
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: mockLoggerWarn, error: jest.fn() }));

const mockReschedule = jest.fn(async () => ({ rescheduled: true }));
const mockHandleReschedule = jest.fn(async () => null);
const mockRegisterAppointment = jest.fn(async () => null);
const mockAlertHotLead = jest.fn(async () => true);
const mockTodayEtaText = jest.fn(async () => 'Today 9 AM to 11 AM (tech not en route yet)');
const mockInside24h = jest.fn(() => false);
const mockViolatesNotice = jest.fn(() => false);
const mockRelayExecute = jest.fn(async (tool) => (tool === 'get_availability' ? 'Open times: S1 Friday at 9 AM' : 'Lead saved successfully.'));
const mockTransferText = jest.fn(async () => 'Transferring now.');
const mockPricingText = jest.fn(async (input) => `Quoted ${input.service}: $112.50 per application.`);
const mockOpenEstimatesText = jest.fn(async () => 'Open estimates on this account: General Pest at $112.50 per application; Mosquito at $65.00 per treatment.');
const mockAccountOverviewText = jest.fn(async () => 'Active recurring services: Quarterly Pest Control. Next appointment: December 10 for Quarterly Pest Control between 9:00 AM and 11:00 AM. Last completed visit: October 12. Open balance: $85.00 across 1 open invoice.');
const mockVisitHoldLive = jest.fn(() => false);
const mockRowIsHeld = jest.fn(() => false);
const mockIsUnheldMoveNoticeBlocked = jest.fn((svc) => !mockRowIsHeld(svc) && mockInside24h(svc));
const mockAssertLockedHoldState = jest.fn(async () => null);
const mockFindConcurrentHoldReplay = jest.fn(async () => null);
const mockCadenceChangedSince = jest.fn(() => false);
const mockWithCatalogCadence = jest.fn(async (locked) => locked);
const mockClaimOwnedElsewhere = jest.fn(async () => false);
const mockFindUniqueByAni = jest.fn(async () => null);
const mockVerifyRelaySession = jest.fn(async () => ({ verified: false, attested: false }));
const mockLoadOfficeHours = jest.fn(async () => ({ mon: { open: '08:00', close: '17:00' } }));
const mockIsOfficeOpenAt = jest.fn(() => true);
const mockIsContextEnabled = jest.fn(() => String(process.env.VOICE_RELAY_CONTEXT_ENABLED || '').toLowerCase() === 'true');
const mockGeocodeWithStatus = jest.fn(async () => ({ location: { lat: 27.4, lng: -82.4 }, permanent: false, reason: null }));
const mockIsInServiceAreaBox = jest.fn(() => true);
const mockLoadById = jest.fn(async (id) => ({
  id, customer_id: 'cust-1', service_type: 'Quarterly Pest', scheduled_date: '2026-12-10',
  window_start: '09:00:00', estimated_duration_minutes: 60, customer_active: true, customer_deleted_at: null,
}));
const mockPageEligibility = jest.fn(async () => ({ ok: true }));
const mockBookingRange = jest.fn(() => ({ rangeFrom: '2026-12-05', rangeTo: '2027-01-15' }));
const mockShouldReanchor = jest.fn(() => false);
const mockBuildAvailForSvc = jest.fn(async () => ({
  slots: [],
  days: [{ date: '2026-12-11', slots: [{ date: '2026-12-11', start_time: '10:00:00', end_time: '11:00:00', technician_id: 'tech-2' }] }],
}));
const mockLoadMoveLimit = jest.fn(async () => ({ firstVisitBlocked: false, lastDate: null }));
const mockDayCapReached = jest.fn(async () => false);
const mockLateLimitApplies = jest.fn(() => false);

jest.mock('../services/rebooker', () => ({ reschedule: mockReschedule }));
jest.mock('../services/appointment-reminders', () => ({ handleReschedule: mockHandleReschedule, registerAppointment: mockRegisterAppointment }));
jest.mock('../services/voice-agent/relay-alert', () => ({ alertOwnerHotLead: mockAlertHotLead }));
jest.mock('../services/voice-agent/relay-visit', () => ({ todayEtaText: mockTodayEtaText }));
jest.mock('../services/scheduling/self-serve-notice', () => ({
  visitInsideMoveNoticeWindow: mockInside24h,
  violatesSelfServeNotice: mockViolatesNotice,
}));
jest.mock('../services/scheduling/customer-move-limits', () => ({
  loadMoveLimit: mockLoadMoveLimit,
  dayCapReached: mockDayCapReached,
  lateLimitApplies: mockLateLimitApplies,
}));
jest.mock('../services/geocoder', () => ({ geocodeAddressWithStatus: mockGeocodeWithStatus }));
jest.mock('../services/service-area', () => {
  const actual = jest.requireActual('../services/service-area');
  return { ...actual, isInServiceAreaBox: mockIsInServiceAreaBox };
});
jest.mock('../services/voice-agent/relay-money', () => ({ openEstimatesText: mockOpenEstimatesText }));
jest.mock('../services/visit-hold', () => ({
  visitHoldLive: mockVisitHoldLive,
  rowIsHeld: mockRowIsHeld,
  heldColumn: () => [],
}));
jest.mock('../services/voice-agent/relay-context', () => ({
  isContextEnabled: mockIsContextEnabled,
  systemBlockSafe: (v, max = 160) => {
    const s = String(v || '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);
    return /\$\d/.test(s) ? '' : s;
  },
  pricingText: mockPricingText,
  accountOverviewText: mockAccountOverviewText,
  claimOwnedElsewhere: mockClaimOwnedElsewhere,
  findUniqueCustomerByAni: mockFindUniqueByAni,
  verifyRelaySession: mockVerifyRelaySession,
  loadOfficeHours: mockLoadOfficeHours,
  isOfficeOpenAt: mockIsOfficeOpenAt,
}));
jest.mock('../services/voice-agent/relay-transfer', () => {
  const actual = jest.requireActual('../services/voice-agent/relay-transfer');
  return { ...actual, transferToOfficeText: mockTransferText };
});
jest.mock('../services/voice-agent/relay-tools', () => ({ executeTool: mockRelayExecute }));
jest.mock('../routes/booking', () => ({
  _internals: {
    loadBookingConfig: jest.fn(async () => ({})),
    addressMatchesCustomer: (customer, address, zip) => {
      const { splitStreetLineUnit } = jest.requireActual('../utils/address-normalizer');
      const sub = splitStreetLineUnit(address);
      const onFile = splitStreetLineUnit(customer?.address_line1 || '');
      if (sub.street.toLowerCase() !== onFile.street.toLowerCase()) return false;
      const acctUnit = String(customer?.address_line2 || onFile.unit || '').toLowerCase();
      if (sub.unit && acctUnit && sub.unit.toLowerCase() !== acctUnit) return false;
      return !zip || !customer?.zip || String(zip).slice(0, 5) === String(customer.zip).slice(0, 5);
    },
  },
}));
jest.mock('../routes/reschedule-public', () => ({
  _internals: {
    loadById: mockLoadById, pageEligibility: mockPageEligibility, bookingRange: mockBookingRange,
    buildAvailabilityForService: mockBuildAvailForSvc, shouldReanchor: mockShouldReanchor,
    dayPromiseMoveIntent: jest.fn(async () => ({})), isUnheldMoveNoticeBlocked: mockIsUnheldMoveNoticeBlocked,
    assertLockedHoldState: mockAssertLockedHoldState, findConcurrentHoldReplay: mockFindConcurrentHoldReplay,
    cadenceChangedSince: mockCadenceChangedSince, withCatalogCadence: mockWithCatalogCadence, bookingPlacesInRoute: () => true,
  },
}));
const mockLoadBookableCallServices = jest.fn(async () => [
  { id: '1', service_key: 'pest_general_quarterly', name: 'Quarterly Pest Control Service' },
  { id: '2', service_key: 'pest_general_bimonthly', name: 'Bi-Monthly Pest Control Service' },
  { id: '3', service_key: 'pest_general_monthly', name: 'Monthly Pest Control Service' },
  { id: '4', service_key: 'pest_general_semiannual', name: 'Semiannual Pest Control Service' },
  { id: '5', service_key: 'one_time_pest_control', name: 'One-Time Pest Control Service' },
]);
jest.mock('../services/call-booking-catalog', () => ({
  loadBookableCallServices: (...args) => mockLoadBookableCallServices(...args),
  resolveCallBookingPrice: jest.fn(() => ({ price: 350, source: 'catalog' })),
  callBookingInvoiceOnComplete: jest.fn(() => true),
}));

const relayBooking = require('../services/voice-agent/relay-booking');
const { REALTIME_V2_TOOL_DEFS, activeRealtimeV2Tools, preloadCallerContext, executeRealtimeV2Tool } = require('../services/voice-agent/realtime-v2-tools');

describe('realtime-v2-tools P0 auth and P1 contract guards', () => {
  const savedTransfer = process.env.GATE_VOICE_RELAY_TRANSFER;
  const savedAllowlist = process.env.GATE_VOICE_AI_ALLOWLIST_BOOKING;
  const savedBooking = process.env.GATE_VOICE_AI_BOOKING;
  const savedContext = process.env.VOICE_RELAY_CONTEXT_ENABLED;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_VOICE_RELAY_TRANSFER = 'true';
    process.env.GATE_VOICE_AI_ALLOWLIST_BOOKING = 'true';
    process.env.GATE_VOICE_AI_BOOKING = 'true';
    process.env.VOICE_RELAY_CONTEXT_ENABLED = 'true';
    mockGeocodeWithStatus.mockResolvedValue({ location: { lat: 27.4, lng: -82.4 }, permanent: false, reason: null });
    mockIsInServiceAreaBox.mockReturnValue(true);
    mockPageEligibility.mockResolvedValue({ ok: true });
    mockLoadMoveLimit.mockResolvedValue({ firstVisitBlocked: false, lastDate: null });
    mockDayCapReached.mockResolvedValue(false);
    mockViolatesNotice.mockReturnValue(false);
    mockInside24h.mockReturnValue(false);
    mockVisitHoldLive.mockReturnValue(false);
    mockRowIsHeld.mockReturnValue(false);
    mockShouldReanchor.mockReturnValue(false);
    mockClaimOwnedElsewhere.mockResolvedValue(false);
  });

  afterAll(() => {
    process.env.GATE_VOICE_RELAY_TRANSFER = savedTransfer;
    process.env.GATE_VOICE_AI_ALLOWLIST_BOOKING = savedAllowlist;
    process.env.GATE_VOICE_AI_BOOKING = savedBooking;
    process.env.VOICE_RELAY_CONTEXT_ENABLED = savedContext;
  });

  test('P0: preloadCallerContext honors privacy gate, practiceLine, verification tiers, exported accountOverviewText, and full cents in estimates', async () => {
    const practice = await preloadCallerContext('+19415550101', { practiceLine: true });
    expect(practice.customerTier).toBe('practice');
    expect(mockFindUniqueByAni).not.toHaveBeenCalled();

    process.env.VOICE_RELAY_CONTEXT_ENABLED = 'false';
    const disabled = await preloadCallerContext('+19415550101', { verified: true });
    expect(disabled.customerTier).toBe('none');
    expect(mockFindUniqueByAni).not.toHaveBeenCalled();

    process.env.VOICE_RELAY_CONTEXT_ENABLED = 'true';
    mockVerifyRelaySession.mockResolvedValueOnce({ verified: false, attested: false });
    mockFindUniqueByAni.mockResolvedValue({ id: 'cust-1', first_name: 'Alice', tier: 'full' });
    const unverified = await preloadCallerContext('+19415550101', { callSid: 'CA-1' });
    expect(unverified.callerVerified).toBe(false);
    expect(unverified.customerTier).toBe('unverified');

    mockFindUniqueByAni.mockRejectedValueOnce(new Error('db timeout for 9415550101'));
    expect((await preloadCallerContext('+19415550101', { verified: true })).customerTier).toBe('lookup_failed');

    mockFindUniqueByAni.mockResolvedValueOnce(null);
    expect((await preloadCallerContext('+19415550199', { verified: true })).customerTier).toBe('new_caller');

    mockFindUniqueByAni.mockResolvedValueOnce({ id: 'cust-1', first_name: 'Alice', tier: 'redacted' });
    expect((await preloadCallerContext('+19415550102', { verified: true })).customerTier).toBe('redacted');

    const deniedTool = await executeRealtimeV2Tool('get_caller_context', {}, { callerVerified: true, customerTier: 'redacted', from: '+19415550102' });
    expect(deniedTool).toMatch(/No verified full-tier account/i);

    mockFindUniqueByAni.mockResolvedValueOnce({ id: 'cust-1', first_name: 'Alice', tier: 'full' });
    const full = await executeRealtimeV2Tool('get_caller_context', {}, { from: '+19415550101', callerVerified: true, attested: true, customerTier: 'full' });
    expect(full).toContain('Open balance: $85.00 across 1 open invoice.');
    expect(full).toContain('between 9:00 AM and 11:00 AM.');
    expect(full).toContain('$112.50 per application; Mosquito at $65.00');
    expect(mockAccountOverviewText).toHaveBeenCalledWith('cust-1', { tier: 'full', attested: true });
  });

  test('enforces practiceLine tool restriction, log_callback DNC consent on reservice, and delegates find_slots to relay-tools', async () => {
    expect(REALTIME_V2_TOOL_DEFS).toHaveLength(7);
    expect(activeRealtimeV2Tools({ officeOpen: true, practiceLine: true }).map((t) => t.name)).toEqual(['get_pricing', 'find_slots', 'log_callback']);
    expect(await executeRealtimeV2Tool('transfer_to_office', {}, { practiceLine: true })).toMatch(/practice line/i);

    await executeRealtimeV2Tool('find_slots', { when: 'soonest' }, { practiceLine: true });
    expect(mockRelayExecute).toHaveBeenCalledWith('get_availability', { when: 'soonest' }, { practiceLine: true });
    await executeRealtimeV2Tool('find_slots', { when: 'Friday afternoon', zip: '34202' }, {});
    expect(mockRelayExecute).toHaveBeenCalledWith('find_slots', { when: 'Friday afternoon', zip: '34202' }, {});

    expect(await executeRealtimeV2Tool('get_pricing', { service: 'rodent_trapping', property_type: 'commercial' }, {})).toMatch(/Quoted rodent_trapping/i);
    expect(mockPricingText).toHaveBeenCalledWith(expect.objectContaining({ service: 'rodent_trapping', property_type: 'commercial' }), { practiceLine: false });

    const markCaptured = jest.fn();
    mockRelayExecute.mockImplementationOnce(async (_t, _a, c) => { c.markCaptured({ id: 'lead-1' }, { holdOpen: false }); return 'Reservice ticket saved.'; });
    mockRelayExecute.mockResolvedValueOnce('Consent could not be saved right now.');
    const optOutOutcome = await executeRealtimeV2Tool('log_callback', {
      is_reservice: true, call_summary: 'Ants returned', requested_service: 'pest control',
      do_not_contact_request: true, preferred_contact_method: 'phone', contact_preference: 'call only',
    }, { customerId: 'cust-1', callerVerified: true, customerTier: 'full', markCaptured });
    expect(mockRelayExecute).toHaveBeenCalledWith('request_reservice', { lane: 'pest', issue: 'Ants returned', urgent: false }, expect.any(Object));
    expect(mockRelayExecute).toHaveBeenCalledWith('capture_lead', expect.objectContaining({
      do_not_contact_request: true, preferred_contact_method: 'phone', contact_preference: 'call only',
    }), expect.any(Object));
    expect(markCaptured).toHaveBeenCalledWith({ id: 'lead-1' }, { holdOpen: true });
    expect(optOutOutcome).toContain('Reservice ticket saved.');
    expect(optOutOutcome).toContain('Consent could not be saved right now.');
  });

  test('P0/P1 book_visit enforces verification, shared-ZIP city check, strict geocode, duplicate vs ok, and atomic new_caller insert', async () => {
    const offer = { date: '2026-12-10', startMinutes: 540, duration: 60 };
    const resolveBookableSpy = jest.spyOn(relayBooking, 'resolveBookableService');
    const revalidateSpy = jest.spyOn(relayBooking, 'revalidateSlot').mockResolvedValue({
      status: 'ok', slot: { start_time: '09:00:00', end_time: '10:00:00', start_label: '9:00 AM', technician_id: 'tech-1' },
    });
    const commitSpy = jest.spyOn(relayBooking, 'commitVoiceBooking');
    const reqBookingSpy = jest.spyOn(relayBooking, 'requestBookingText').mockResolvedValue('Pending review fallback');

    // Shared ZIP 33982 without explicit city cannot default to Babcock Ranch.
    resolveBookableSpy.mockResolvedValueOnce({ id: 'svc-rodent', service_key: 'rodent_trapping', name: 'Rodent Trapping Service' });
    const sharedMissingCity = await executeRealtimeV2Tool('book_visit', {
      slot_ref: 'S1', service: 'Rodent Trapping', first_name: 'Randy', last_name: 'M', zip: '33982', address_line1: '100 Main St', address_confirmed: true,
    }, { from: '+19415550199', callerVerified: true, customerTier: 'new_caller', resolveSlotRef: () => offer, bookingRequested: () => false });
    expect(sharedMissingCity).toMatch(/city confirmation|outside direct phone/i);
    expect(commitSpy).not.toHaveBeenCalled();

    // Unverified caller refuses direct confirmation.
    resolveBookableSpy.mockResolvedValueOnce({ id: 'svc-rodent', service_key: 'rodent_trapping', name: 'Rodent Trapping Service' });
    const unverifiedOut = await executeRealtimeV2Tool('book_visit', {
      slot_ref: 'S1', service: 'Rodent Trapping', first_name: 'Randy', last_name: 'M', zip: '34202', address_line1: '8309 Genoa Blvd', address_confirmed: true,
    }, { from: '+19415550199', callerVerified: false, resolveSlotRef: () => offer, bookingRequested: () => false });
    expect(unverifiedOut).toMatch(/not verified/i);

    // Spoken PAN in name field is rejected cleanly before geocoding or persistence.
    resolveBookableSpy.mockResolvedValueOnce({ id: 'svc-rodent', service_key: 'rodent_trapping', name: 'Rodent Trapping Service' });
    const panOut = await executeRealtimeV2Tool('book_visit', {
      slot_ref: 'S1', service: 'Rodent Trapping', first_name: '4111 1111 1111 1111', last_name: 'M', zip: '34202', address_line1: '8309 Genoa Blvd', address_confirmed: true,
    }, { from: '+19415550199', callerVerified: true, customerTier: 'new_caller', resolveSlotRef: () => offer, bookingRequested: () => false });
    expect(panOut).toMatch(/without reading card/i);
    expect(mockGeocodeWithStatus).not.toHaveBeenCalled();

    // Partial geocode refuses direct confirmation.
    resolveBookableSpy.mockResolvedValueOnce({ id: 'svc-rodent', service_key: 'rodent_trapping', name: 'Rodent Trapping Service' });
    mockGeocodeWithStatus.mockResolvedValueOnce({ location: null, permanent: true, reason: 'partial_match' });
    const badGeocodeOut = await executeRealtimeV2Tool('book_visit', {
      slot_ref: 'S1', service: 'Rodent Trapping', first_name: 'Randy', last_name: 'M', zip: '34202', address_line1: '999 Bad Street', address_confirmed: true,
    }, { from: '+19415550199', callerVerified: true, customerTier: 'new_caller', resolveSlotRef: () => offer, bookingRequested: () => false });
    expect(badGeocodeOut).toMatch(/exact building/i);

    // Scheduling conflict (`duplicate`) distinguishes slot clash vs same-call duplicate.
    let priorCallRow = null;
    const prodDb = jest.fn((table) => (table === 'call_log'
      ? { where: () => ({ first: async () => ({ id: 'call-1', source: 'inbound' }) }) }
      : { where: () => ({ whereNotIn: () => ({ first: async () => priorCallRow }) }) }));
    const markBookingRequested = jest.fn();
    resolveBookableSpy.mockResolvedValueOnce({ id: 'svc-rodent', service_key: 'rodent_trapping', name: 'Rodent Trapping Service' });
    commitSpy.mockResolvedValueOnce({ status: 'duplicate' });
    const dupOut = await executeRealtimeV2Tool('book_visit', {
      slot_ref: 'S1', service: 'Rodent Trapping', first_name: 'Randy', last_name: 'M', zip: '34202', address_line1: '8309 Genoa Blvd', address_confirmed: true,
    }, { db: prodDb, callSid: 'CA-prod-1', from: '+19415550199', callerVerified: true, customerTier: 'new_caller', sandbox: false, resolveSlotRef: () => offer, bookingRequested: () => false, markBookingRequested });
    expect(dupOut).toMatch(/already an active booking/i);
    expect(markBookingRequested).not.toHaveBeenCalled();

    priorCallRow = { scheduled_date: '2026-12-09', service_type: 'Quarterly Pest' };
    resolveBookableSpy.mockResolvedValueOnce({ id: 'svc-rodent', service_key: 'rodent_trapping', name: 'Rodent Trapping Service' });
    commitSpy.mockResolvedValueOnce({ status: 'duplicate' });
    const sameCallDup = await executeRealtimeV2Tool('book_visit', {
      slot_ref: 'S1', service: 'Rodent Trapping', first_name: 'Randy', last_name: 'M', zip: '34202', address_line1: '8309 Genoa Blvd', address_confirmed: true,
    }, { db: prodDb, callSid: 'CA-prod-1', from: '+19415550199', callerVerified: true, customerTier: 'new_caller', sandbox: false, resolveSlotRef: () => offer, bookingRequested: () => false, markBookingRequested });
    expect(sameCallDup).toMatch(/already booked on this call.*2026-12-09/i);
    priorCallRow = null;

    // Unattested full-tier caller on book_visit is routed to office review instead of direct confirm.
    commitSpy.mockClear();
    resolveBookableSpy.mockResolvedValueOnce({ id: 'svc-rodent', service_key: 'rodent_trapping', name: 'Rodent Trapping Service' });
    const unattestedBookOut = await executeRealtimeV2Tool('book_visit', {
      slot_ref: 'S1', service: 'Rodent Trapping', address_confirmed: true,
    }, {
      from: '+19415550101', callerVerified: true, attested: false, customerTier: 'full',
      customer: { id: 'cust-1' }, resolveSlotRef: () => ({ ...offer, accountCustomerId: 'cust-1' }), bookingRequested: () => false,
    });
    expect(unattestedBookOut).toMatch(/Pending review fallback/i);
    expect(commitSpy).not.toHaveBeenCalled();

    // Other-property, city conflict, multi-property refusal, Babcock 33982 shared ZIP, and inline unit vs line2 match.
    const resolveLocSpy = jest.spyOn(relayBooking, 'resolveAccountBookingLocation').mockResolvedValue({ status: 'multi_property' });
    resolveBookableSpy.mockResolvedValueOnce({ id: 'svc-rodent', service_key: 'rodent_trapping', name: 'Rodent Trapping Service' });
    const multiPropOut = await executeRealtimeV2Tool('book_visit', {
      slot_ref: 'S1', service: 'Rodent Trapping', address_confirmed: true,
    }, {
      from: '+19415550101', callerVerified: true, attested: true, customerTier: 'full',
      customer: { id: 'cust-1', address_line1: '100 Main St', address_line2: null, city: 'Bradenton', zip: '34205', latitude: 27.49, longitude: -82.57 },
      resolveSlotRef: () => offer, bookingRequested: () => false,
    });
    expect(multiPropOut).toMatch(/multiple or unresolved service properties/i);

    resolveLocSpy.mockResolvedValueOnce({
      status: 'ok', coords: { lat: 27.45, lng: -82.45 },
      propertyLinkage: { propertyId: 'prop-7', address: { line1: '200 Linked Oak Rd', line2: 'Unit B', city: 'Lakewood Ranch', state: 'FL', zip: '34202' } },
    });
    commitSpy.mockClear();
    resolveBookableSpy.mockResolvedValueOnce({ id: 'svc-rodent', service_key: 'rodent_trapping', name: 'Rodent Trapping Service' });
    const badCityOut = await executeRealtimeV2Tool('book_visit', {
      slot_ref: 'S1', service: 'Rodent Trapping', city: 'Sarasota', address_confirmed: true,
    }, {
      from: '+19415550101', callerVerified: true, attested: true, customerTier: 'full',
      customer: { id: 'cust-1', address_line1: '100 Main St', address_line2: null, city: 'Bradenton', zip: '34205', latitude: null, longitude: null },
      resolveSlotRef: () => ({ ...offer, accountCustomerId: 'cust-1' }), bookingRequested: () => false,
    });
    expect(badCityOut).toMatch(/does not match your primary account property/i);
    expect(commitSpy).not.toHaveBeenCalled();

    // Verified shared-ZIP property (33982 Babcock Ranch) + caller stating inline unit matching line2 persists linked property.
    resolveLocSpy.mockResolvedValueOnce({
      status: 'ok', coords: { lat: 26.94, lng: -81.77 },
      propertyLinkage: { propertyId: 'prop-7', address: { line1: '200 Linked Oak Rd', line2: 'Unit B', city: 'Babcock Ranch', state: 'FL', zip: '33982' } },
    });
    commitSpy.mockClear();
    resolveBookableSpy.mockResolvedValueOnce({ id: 'svc-rodent', service_key: 'rodent_trapping', name: 'Rodent Trapping Service' });
    commitSpy.mockResolvedValueOnce({ status: 'ok', scheduledServiceId: 'ss-prop', customerId: 'cust-1', callLogId: 'call-1' });
    await executeRealtimeV2Tool('book_visit', {
      slot_ref: 'S1', service: 'Rodent Trapping', address_line1: '200 Linked Oak Rd Unit B', zip: '33982', address_confirmed: true,
    }, {
      db: prodDb, callSid: 'CA-prod-1', from: '+19415550101', callerVerified: true, attested: true, customerTier: 'full', sandbox: false,
      customer: { id: 'cust-1', address_line1: '100 Main St', address_line2: null, city: 'Bradenton', zip: '34205', latitude: 27.49, longitude: -82.57 },
      resolveSlotRef: () => ({ ...offer, accountCustomerId: 'cust-1' }), bookingRequested: () => false, markBookingRequested,
    });
    expect(commitSpy).toHaveBeenCalledWith(expect.objectContaining({
      insertData: expect.objectContaining({ property_id: 'prop-7', service_address_line1: '200 Linked Oak Rd', service_address_line2: 'Unit B', service_address_city: 'Babcock Ranch', service_address_zip: '33982' }),
    }));
    resolveLocSpy.mockRestore();

    // International caller ID matched by last10 to US callback_phone cannot confirm new account.
    commitSpy.mockClear();
    resolveBookableSpy.mockResolvedValueOnce({ id: 'svc-rodent', service_key: 'rodent_trapping', name: 'Rodent Trapping Service' });
    const intlOut = await executeRealtimeV2Tool('book_visit', {
      slot_ref: 'S1', service: 'Rodent Trapping', first_name: 'Randy', last_name: 'M', zip: '34202', address_line1: '8309 Genoa Blvd', callback_phone: '+19415550199', address_confirmed: true,
    }, { from: '+449415550199', callerVerified: true, customerTier: 'new_caller', resolveSlotRef: () => offer, bookingRequested: () => false });
    expect(intlOut).toMatch(/US\/Canada callback line/i);
    expect(commitSpy).not.toHaveBeenCalled();

    // Production new-caller ok commits cleanly using verified inbound NANP phone (not callback substitute).
    commitSpy.mockClear();
    resolveBookableSpy.mockResolvedValueOnce({ id: 'svc-rodent', service_key: 'rodent_trapping', name: 'Rodent Trapping Service' });
    commitSpy.mockResolvedValueOnce({ status: 'ok', scheduledServiceId: 'ss-99', customerId: 'cust-new', callLogId: 'call-1' });
    const okOut = await executeRealtimeV2Tool('book_visit', {
      slot_ref: 'S1', service: 'Rodent Trapping', first_name: 'Randy', last_name: 'M', zip: '34202', address_line1: '8309 Genoa Blvd', address_confirmed: true,
    }, { db: prodDb, callSid: 'CA-prod-1', from: '+19415550199', callerVerified: true, customerTier: 'new_caller', sandbox: false, resolveSlotRef: () => offer, bookingRequested: () => false, markBookingRequested });
    expect(okOut).toMatch(/Confirmed booking saved/i);
    expect(commitSpy).toHaveBeenCalledWith(expect.objectContaining({ allowlistCustomerData: expect.objectContaining({ phone: '+19415550199' }) }));
    expect(markBookingRequested).toHaveBeenCalledWith('call-1', { booked: true, confirmed: true });

    resolveBookableSpy.mockRestore();
    revalidateSpy.mockRestore();
    commitSpy.mockRestore();
    reqBookingSpy.mockRestore();
  });

  test('P0/P1 reschedule_visit enforces attestation, statuses/ETA, visitRefs, call_log guard, replay, hold-release, make_room, and customer_self_serve', async () => {
    const svc1 = { id: 'v1', customer_id: 'cust-1', status: 'rescheduled', service_type: 'Quarterly Pest', scheduled_date: '2026-12-10', window_start: '09:00:00', estimated_duration_minutes: 60 };
    const svc2 = { ...svc1, id: 'v2', scheduled_date: '2026-12-15' };
    const seenWhereIn = [];
    const makeVisitDb = (rows, callSource = 'inbound') => jest.fn((table) => {
      if (table === 'call_log') return { where: () => ({ first: async () => (callSource ? { id: 'call-1', source: callSource } : null) }) };
      const q = {
        where: () => q,
        whereIn: (col, vals) => { seenWhereIn.push({ col, vals }); return q; },
        whereNotIn: () => q, orderBy: () => q, limit: () => q, select: async () => rows,
      };
      return q;
    });

    // Multi-visit caller without custom rememberVisit/resolveVisitRef resolves V2 via built-in call-scoped map.
    const multiCtx = {
      db: makeVisitDb([svc1, svc2]), customerId: 'cust-1', callSid: 'CA-1', callerVerified: true, attested: true, customerTier: 'full',
      resolveSlotRef: () => ({ date: '2026-12-11', startMinutes: 600, duration: 60 }),
    };
    const multiList = await executeRealtimeV2Tool('reschedule_visit', { slot_ref: 'S2' }, multiCtx);
    expect(multiList).toMatch(/V1:.*V2:/);
    mockShouldReanchor.mockReturnValueOnce(true);
    const pickedV2 = await executeRealtimeV2Tool('reschedule_visit', { slot_ref: 'S2', visit_ref: 'V2' }, multiCtx);
    expect(pickedV2).toMatch(/shifts later recurring visits/i);

    // Unattested full-tier caller cannot move an existing visit.
    const unattestedMove = await executeRealtimeV2Tool('reschedule_visit', { slot_ref: 'S2', visit_ref: 'V1' }, {
      db: makeVisitDb([svc1]), customerId: 'cust-1', callSid: 'CA-1', callerVerified: true, attested: false, customerTier: 'full',
      resolveVisitRef: () => svc1, resolveSlotRef: () => ({ date: '2026-12-11', startMinutes: 600, duration: 60 }),
    });
    expect(unattestedMove).toMatch(/attested primary account phone/i);
    expect(mockReschedule).not.toHaveBeenCalled();

    // en_route visit is included in query and routed to live ETA / inside-24h handler (alerts only on live call_log).
    mockLoadById.mockResolvedValueOnce({ ...svc1, status: 'en_route', scheduled_date: require('../utils/datetime-et').etDateString(), customer_active: true, customer_deleted_at: null });
    const enRouteOut = await executeRealtimeV2Tool('reschedule_visit', { slot_ref: 'S2', visit_ref: 'V1' }, {
      db: makeVisitDb([svc1]), customerId: 'cust-1', callSid: 'CA-1', callerVerified: true, attested: true, customerTier: 'full',
      resolveVisitRef: () => svc1, resolveSlotRef: () => ({ date: '2026-12-11', startMinutes: 600, duration: 60 }),
    });
    expect(seenWhereIn.some((x) => x.vals.join(',') === 'pending,confirmed,rescheduled,en_route,on_site')).toBe(true);
    // No arrival time here: this bridge's speech check refuses one (relay-arrival.js).
    mockTodayEtaText.mock.calls.forEach(([, options]) => expect(options.arrivalTime).toBe(false));
    expect(mockTodayEtaText).toHaveBeenCalled();
    expect(enRouteOut).toMatch(/Inside 24-hour route lock/i);
    expect(mockAlertHotLead).toHaveBeenCalled();

    // Missing or sandbox call_log source cannot commit a real reschedule even if ctx.sandbox flag is omitted.
    mockLoadById.mockResolvedValueOnce({ ...svc1, customer_active: true, customer_deleted_at: null });
    const noLiveCallOut = await executeRealtimeV2Tool('reschedule_visit', { slot_ref: 'S2', visit_ref: 'V1' }, {
      db: makeVisitDb([svc1], 'voice_relay_sandbox'), customerId: 'cust-1', callSid: 'CA-sbx', callerVerified: true, attested: true, customerTier: 'full',
      resolveVisitRef: () => svc1, resolveSlotRef: () => ({ date: '2026-12-11', startMinutes: 600, duration: 60 }),
    });
    expect(noLiveCallOut).toMatch(/without a live call record/i);
    expect(mockReschedule).not.toHaveBeenCalled();

    // Same-slot replay returns confirmation without calling rebooker.
    mockLoadById.mockResolvedValueOnce({ ...svc1, customer_active: true, customer_deleted_at: null });
    const replayOut = await executeRealtimeV2Tool('reschedule_visit', { slot_ref: 'S1', visit_ref: 'V1' }, {
      db: makeVisitDb([svc1]), customerId: 'cust-1', callSid: 'CA-1', callerVerified: true, attested: true, customerTier: 'full',
      resolveVisitRef: () => svc1, resolveSlotRef: () => ({ date: '2026-12-10', startMinutes: 540, duration: 60 }),
    });
    expect(replayOut).toMatch(/already scheduled for 2026-12-10/i);
    expect(mockReschedule).not.toHaveBeenCalled();

    mockShouldReanchor.mockReturnValueOnce(true);
    const seriesBlocked = await executeRealtimeV2Tool('reschedule_visit', { slot_ref: 'S2', visit_ref: 'V1' }, {
      db: makeVisitDb([svc1]), customerId: 'cust-1', callSid: 'CA-1', callerVerified: true, attested: true, customerTier: 'full',
      resolveVisitRef: () => svc1, resolveSlotRef: () => ({ date: '2026-12-28', startMinutes: 600, duration: 60 }),
    });
    expect(seriesBlocked).toMatch(/shifts later recurring visits/i);
    expect(mockReschedule).not.toHaveBeenCalled();

    // Execute held-visit + make_room move AND invoke moveGuard to verify releaseHold + allowMakeRoom + assertLockedHoldState + ownership + session check.
    mockVisitHoldLive.mockReturnValue(true);
    mockRowIsHeld.mockReturnValue(true);
    mockBuildAvailForSvc.mockResolvedValueOnce({
      days: [{ date: '2026-12-11', slots: [{ date: '2026-12-11', start_time: '10:00:00', end_time: '11:00:00', technician_id: 'tech-2', make_room: true }] }],
    });
    const markRescheduled = jest.fn();
    mockReschedule.mockImplementationOnce(async (_id, _d, _w, _r, _i, opts) => {
      const guardTrx = jest.fn(() => ({
        where: () => ({
          forUpdate: () => ({
            first: async () => ({ customer_id: 'cust-1', technician_id: undefined, scheduled_date: '2026-12-10', window_start: '09:00:00' }),
          }),
        }),
      }));
      await opts.moveGuard({ trx: guardTrx });
      return { rescheduled: true };
    });
    const moved = await executeRealtimeV2Tool('reschedule_visit', { slot_ref: 'S2', visit_ref: 'V1' }, {
      db: makeVisitDb([svc1]), customerId: 'cust-1', callSid: 'CA-1', sessionKey: 'sk-1', callerVerified: true, attested: true, customerTier: 'full',
      resolveVisitRef: () => svc1, resolveSlotRef: () => ({ date: '2026-12-11', startMinutes: 600, duration: 60 }), markRescheduled,
    });
    expect(moved).toMatch(/Visit rescheduled to 2026-12-11/i);
    expect(mockAssertLockedHoldState).toHaveBeenCalled();
    expect(mockWithCatalogCadence).toHaveBeenCalled();
    expect(mockCadenceChangedSince).toHaveBeenCalled();
    expect(mockClaimOwnedElsewhere).toHaveBeenCalled();
    expect(mockReschedule).toHaveBeenCalledWith('v1', '2026-12-11', { start: '10:00', end: '11:00' }, 'customer_request', 'customer_self_serve', expect.objectContaining({
      releaseHold: true, allowMakeRoom: true, placeInRoute: true, expect: expect.objectContaining({ customer_id: 'cust-1' }),
    }));
    expect(mockHandleReschedule).toHaveBeenCalledWith('v1', '2026-12-11T10:00', {
      sendNotification: false, expectSchedule: { date: '2026-12-11', windowStart: '10:00' },
    });
    expect(markRescheduled).toHaveBeenCalledWith('v1', { confirmed: true });
  });

  test('practice-line find_slots derives city only for single-city served ZIPs, and book_visit normalizes Waves Assessment aliases + clarifies ambiguous General Pest only when direct booking is on', async () => {
    // Single-city served ZIP 34285 derives Venice cleanly.
    await executeRealtimeV2Tool('find_slots', { zip: '34285', when: 'soonest' }, { practiceLine: true });
    expect(mockRelayExecute).toHaveBeenLastCalledWith('get_availability', { zip: '34285', when: 'soonest', city: 'Venice' }, { practiceLine: true });

    // Multi-zone ZIP 34202 (Bradenton / Lakewood Ranch) and shared ZIP 33982 MUST NOT guess a city.
    for (const multiZip of ['34202', '33982']) {
      await executeRealtimeV2Tool('find_slots', { zip: multiZip, when: 'soonest' }, { practiceLine: true });
      expect(mockRelayExecute).toHaveBeenLastCalledWith('get_availability', { zip: multiZip, when: 'soonest' }, { practiceLine: true });
    }

    const offer = { date: '2026-12-17', startMinutes: 540, duration: 60 };
    const resolveBookableSpy = jest.spyOn(relayBooking, 'resolveBookableService');
    const revalidateSpy = jest.spyOn(relayBooking, 'revalidateSlot').mockResolvedValue({
      status: 'ok', slot: { start_time: '09:00:00', end_time: '10:00:00', start_label: '9:00 AM', technician_id: 'tech-1' },
    });
    const reqBookingSpy = jest.spyOn(relayBooking, 'requestBookingText').mockResolvedValue('Pending office review');

    // Canonical waves_assessment / Free Waves Assessment. aliases normalize to "Waves Assessment".
    for (const alias of ['waves_assessment', 'Free Waves Assessment.', 'free_waves_assessment']) {
      resolveBookableSpy.mockResolvedValueOnce({ id: 'svc-assess', service_key: 'lawn_inspection', name: 'Waves Assessment', billing_type: 'one_time', pricing_type: 'variable', base_price: null });
      const out = await executeRealtimeV2Tool('book_visit', {
        slot_ref: 'S1', service: alias, first_name: 'Pat', last_name: 'Lee',
        address_line1: '100 Main St', city: 'Lakewood Ranch', zip: '34202', address_confirmed: true,
      }, { from: '+19415550199', callerVerified: true, customerTier: 'new_caller', sandbox: true, resolveSlotRef: () => offer, bookingRequested: () => false });
      expect(resolveBookableSpy).toHaveBeenLastCalledWith(expect.anything(), 'Waves Assessment', { fallbackToAssessment: false });
      expect(out).toMatch(/allowlist booking verified for Waves Assessment/i);
    }

    // Ambiguous "General Pest" / "pest_control" offers active catalog pest cadences when direct booking is ON.
    for (const ambiguous of ['General Pest', 'pest_control']) {
      resolveBookableSpy.mockResolvedValueOnce(null);
      const clarify = await executeRealtimeV2Tool('book_visit', {
        slot_ref: 'S1', service: ambiguous, first_name: 'Pat', last_name: 'Lee',
        address_line1: '100 Main St', city: 'Lakewood Ranch', zip: '34202', address_confirmed: true,
      }, { from: '+19415550199', callerVerified: true, customerTier: 'new_caller', sandbox: true, resolveSlotRef: () => offer, bookingRequested: () => false });
      expect(clarify).toMatch(/Quarterly Pest Control Service.*Semiannual Pest Control Service.*One-Time Pest Control Service/i);
    }

    // If catalog has no active pest cadences, fall back to office review instead of dead-ending.
    mockLoadBookableCallServices.mockResolvedValueOnce([]);
    resolveBookableSpy.mockResolvedValueOnce(null);
    const emptyCatalogFallback = await executeRealtimeV2Tool('book_visit', {
      slot_ref: 'S1', service: 'General Pest',
    }, { customer: { id: 'cust-1' }, customerTier: 'full', resolveSlotRef: () => offer, bookingRequested: () => false });
    expect(emptyCatalogFallback).toBe('Pending office review');

    // Every offered cadence name resolves non-null against real catalog rows.
    const { resolveCallBookingCatalogService } = jest.requireActual('../services/call-booking-catalog');
    const catalogRows = [
      { id: '1', service_key: 'pest_general_quarterly', name: 'Quarterly Pest Control Service' },
      { id: '2', service_key: 'pest_general_bimonthly', name: 'Bi-Monthly Pest Control Service' },
      { id: '3', service_key: 'pest_general_monthly', name: 'Monthly Pest Control Service' },
      { id: '4', service_key: 'pest_general_semiannual', name: 'Semiannual Pest Control Service' },
      { id: '5', service_key: 'one_time_pest_control', name: 'One-Time Pest Control Service' },
      { id: '6', service_key: 'rodent_trapping', name: 'Rodent Trapping Service' },
      { id: '7', service_key: 'lawn_inspection', name: 'Waves Assessment' },
    ];
    for (const row of catalogRows) {
      expect(resolveCallBookingCatalogService({ extracted: { requested_service: row.name, call_summary: row.name }, transcription: '', services: catalogRows })?.service_key).toBe(row.service_key);
    }

    // When direct booking is OFF, matched caller requesting "General Pest" still routes straight to office review.
    process.env.GATE_VOICE_AI_ALLOWLIST_BOOKING = 'false';
    resolveBookableSpy.mockResolvedValueOnce(null);
    const officeReview = await executeRealtimeV2Tool('book_visit', {
      slot_ref: 'S1', service: 'General Pest',
    }, { customer: { id: 'cust-1' }, customerTier: 'full', resolveSlotRef: () => offer, bookingRequested: () => false });
    expect(officeReview).toBe('Pending office review');
    expect(reqBookingSpy).toHaveBeenCalledTimes(2);

    resolveBookableSpy.mockRestore();
    revalidateSpy.mockRestore();
    reqBookingSpy.mockRestore();
  });
});
