'use strict';

const featureGates = require('../config/feature-gates');
const {
  MAX_TOUCHES_24H,
  callerTimezoneForPhone,
  checkCallerAndEtQuietHours,
  safeSmsFirstName,
  assertWavesSmsCopy,
  buildWideNetSmsCopy,
  isPositivelyServedTerritory,
  isAuthorizedAccountCaller,
  isEligibleCustomerFacingSmsLine,
  propertiesMatchForBooking,
  checkSmsVetoes,
  countRecentOutboundTouches24h,
  hasCompetingOpenQuestion,
  acquireMissedCallAtomicClaim,
  settleMissedCallAtomicClaim,
  hasMissedCallLaneClaim,
  callAlreadyHasBookedVisit,
} = require('../services/call-wide-net-sms-guards');
const {
  anyWideNetGateLive,
  normalizePersistedRouting,
  hasAcceptedInAreaValidation,
  evaluateCallWideNetCandidate,
  prepareOfferPayload,
  pickDistinctTwoSlots,
  findTwoNearbyRouteSlots,
  resolveCatalogServiceForOffer,
  resolveOfferBillingForCatalog,
  loadVerifiedPublishedEstimate,
  reserveAndSendWideNetOffer,
  runCallWideNetSmsSweep,
} = require('../services/call-wide-net-sms');
const {
  parseSlotChoiceReply,
  hasNewerCompetingConversation,
  handleWideNetSlotReply,
} = require('../services/call-wide-net-slot-reply');

describe('Phase 2a: gated wide-net call SMS guards & exact 1/2 booking reply', () => {
  test('all 4 call-time gates default strictly OFF and dark-exit with zero DB queries', async () => {
    const emptyEnv = {};
    expect(featureGates.callMissedInstantSmsLive(emptyEnv)).toBe(false);
    expect(featureGates.callPriceLinkSmsLive(emptyEnv)).toBe(false);
    expect(featureGates.callRouteSlotOfferLive(emptyEnv)).toBe(false);
    expect(featureGates.callAddressClarifySmsLive(emptyEnv)).toBe(false);
    expect(anyWideNetGateLive(emptyEnv)).toBe(false);
    expect(featureGates.callRouteSlotOfferLive({ GATE_CALL_ROUTE_SLOT_OFFER: '1' })).toBe(false);
    expect(featureGates.callRouteSlotOfferLive({ GATE_CALL_ROUTE_SLOT_OFFER: 'true' })).toBe(true);

    const dbSpy = jest.fn(() => { throw new Error('DB must not be queried when gates are OFF'); });
    const sweepRes = await runCallWideNetSmsSweep({ db: dbSpy, env: emptyEnv });
    expect(sweepRes).toEqual({ skipped: true, reason: 'gates_off', sent: 0 });
    const replyRes = await handleWideNetSlotReply({ fromPhone: '+19415550101', body: '1', db: dbSpy, env: emptyEnv });
    expect(replyRes).toEqual({ matched: false });
    expect(dbSpy).not.toHaveBeenCalled();
  });

  test('enforces caller-local-time 8 AM-8 PM quiet hours for snowbirds AND ET 8 AM-8 PM window', () => {
    // 2026-12-18 13:30 UTC = 8:30 AM EST (in ET window) = 5:30 AM PST (blocked for Los Angeles 310 snowbird!)
    const morningEt = new Date('2026-12-18T13:30:00Z');
    expect(callerTimezoneForPhone('+13105550101')).toBe('America/Los_Angeles');
    expect(callerTimezoneForPhone('+19415550101')).toBe('America/New_York');
    expect(checkCallerAndEtQuietHours('+19415550101', morningEt).allowed).toBe(true);
    expect(checkCallerAndEtQuietHours('+13105550101', morningEt)).toMatchObject({ allowed: false, reason: 'caller_quiet_hours' });

    // 2026-12-18 16:30 UTC = 11:30 AM EST = 8:30 AM PST -> allowed for both
    const lateMorningEt = new Date('2026-12-18T16:30:00Z');
    expect(checkCallerAndEtQuietHours('+13105550101', lateMorningEt).allowed).toBe(true);

    // 2026-12-19 01:30 UTC = 8:30 PM EST = 7:30 PM CST -> blocked by ET window even for Chicago 312
    const eveningEt = new Date('2026-12-19T01:30:00Z');
    expect(checkCallerAndEtQuietHours('+13125550101', eveningEt)).toMatchObject({ allowed: false, reason: 'et_quiet_hours' });
  });

  test('filters ASR-garbled names and strictly enforces unsigned "Waves" brand copy', () => {
    expect(safeSmsFirstName('Sarah')).toBe('Sarah');
    expect(safeSmsFirstName('Mary-Anne')).toBe('Mary-anne');
    expect(safeSmsFirstName('Qxzz')).toBeNull();
    expect(safeSmsFirstName('Aaaaron')).toBeNull();
    expect(safeSmsFirstName('Unknown')).toBeNull();
    expect(safeSmsFirstName('Wireless')).toBeNull();
    expect(safeSmsFirstName('1234')).toBeNull();
    expect(safeSmsFirstName('J')).toBeNull();

    const missed = buildWideNetSmsCopy('missed_instant', { firstName: 'Qxzz' });
    expect(missed).toMatch(/^Hi, this is Waves\./);
    expect(missed).not.toMatch(/Waves Pest Control|Adam|Benetti|Qxzz/i);

    // Caller whose name matches brand-filter token falls back cleanly to generic greeting (never throws)
    expect(safeSmsFirstName('Adam')).toBeNull();
    expect(safeSmsFirstName('Benetti')).toBeNull();
    expect(buildWideNetSmsCopy('missed_instant', { firstName: 'Adam' })).toMatch(/^Hi, this is Waves\./);

    const price = buildWideNetSmsCopy('price_link', { firstName: 'Sarah', estimateUrl: 'https://portal.wavespestcontrol.com/estimate/tok-1' });
    expect(price).toContain('Hi Sarah, this is Waves.');
    expect(price).toContain('portal.wavespestcontrol.com/estimate/tok-1');
    expect(price).not.toMatch(/https:\/\/|Waves Pest Control|Adam/i);

    const slots = buildWideNetSmsCopy('route_slot_offer', {
      firstName: 'Sam',
      serviceLabel: 'Quarterly Pest Control',
      slots: [{ label: 'Sun Dec 20 (9-11 AM)' }, { label: 'Mon Dec 21 (1-3 PM)' }],
    });
    expect(slots).toContain('reply 1 for Sun Dec 20 (9-11 AM) or 2 for Mon Dec 21 (1-3 PM)');

    expect(() => assertWavesSmsCopy('Hi, this is Waves Pest Control.')).toThrow();
    expect(() => assertWavesSmsCopy('Hi, this is Waves. - Adam')).toThrow();
  });

  test('strictly parses exact trimmed 1/2 replies while letting punctuation, variants, and full sentences fall through to Messages inbox', () => {
    expect(parseSlotChoiceReply('1')).toBe(1);
    expect(parseSlotChoiceReply(' 2 ')).toBe(2);
    expect(parseSlotChoiceReply('2!')).toBeNull();
    expect(parseSlotChoiceReply('option 1')).toBeNull();
    expect(parseSlotChoiceReply('#2.')).toBeNull();
    expect(parseSlotChoiceReply('1?')).toBeNull();
    expect(parseSlotChoiceReply('Can we do 1 PM instead?')).toBeNull();
    expect(parseSlotChoiceReply('3')).toBeNull();
    expect(parseSlotChoiceReply('Tuesday afternoon')).toBeNull();
  });

  test('positively requires served SWFL territory and excludes South Hillsborough, Punta Gorda, DeSoto, Miami, and unknown places', () => {
    expect(isPositivelyServedTerritory('Bradenton', '34210')).toBe(true);
    expect(isPositivelyServedTerritory('Sarasota', '34232')).toBe(true);
    expect(isPositivelyServedTerritory('Ruskin', '33570')).toBe(false);
    expect(isPositivelyServedTerritory('Punta Gorda', '33950')).toBe(false);
    expect(isPositivelyServedTerritory('Arcadia', '34266')).toBe(false);
    expect(isPositivelyServedTerritory('Miami', '33101')).toBe(false);
    expect(isPositivelyServedTerritory('', '33982')).toBe(false);
    expect(isPositivelyServedTerritory('', '')).toBe(false);
  });

  test('blocks SMS on STOP suppression, past call decline/DNC, unrecorded sms_declined, 24h touch cap, competing autofill campaign, missed-call claim, and existing booking', async () => {
    const queriedCols = [];
    const makeMockDb = (responses = {}) => {
      const d = (table) => {
        const key = String(table).split(/\s+/)[0];
        const q = {
          join() { return q; },
          where(arg) { if (typeof arg === 'function') arg(q); return q; },
          orWhere(arg) { if (typeof arg === 'function') arg(q); return q; },
          whereIn() { return q; },
          whereNotIn() { return q; },
          orWhereNotIn() { return q; },
          whereNull() { return q; },
          whereNotNull() { return q; },
          whereRaw() { return q; },
          orWhereRaw() { return q; },
          modify(fn) { fn(q); return q; },
          select(...cols) { queriedCols.push({ table: key, cols }); return q; },
          count() { return q; },
          first(...cols) { queriedCols.push({ table: key, cols }); return Promise.resolve(responses[key] ?? null); },
        };
        return q;
      };
      d.raw = (s) => s;
      return d;
    };

    expect(await checkSmsVetoes(makeMockDb(), '+19415550101', { extraction: { consent: {} } })).toBe('sms_refusal_unrecorded');
    expect(await checkSmsVetoes(makeMockDb(), '+19415550101', { extraction: { consent: { sms_declined: true } } })).toBe('sms_declined_on_call');

    // Active STOP in messaging_suppression (selects phone & reason, never nonexistent id)
    expect(await checkSmsVetoes(makeMockDb({ messaging_suppression: { phone: '+19415550101', reason: 'opt_out' } }), '+19415550101', { extraction: { consent: { sms_declined: false } } }))
      .toBe('suppressed:opt_out');
    const supSelect = queriedCols.find((q) => q.table === 'messaging_suppression');
    expect(supSelect.cols).not.toContain('id');

    // Past call decline & DNC via callVetoesForNumber
    expect(await checkSmsVetoes(makeMockDb({ call_log: { do_not_contact: false, sms_declined: true } }), '+19415550101', { extraction: { consent: { sms_declined: false } } }))
      .toBe('said_no_texts_past_call');
    expect(await checkSmsVetoes(makeMockDb({ call_log: { do_not_contact: true, sms_declined: false } }), '+19415550101', { extraction: { consent: { sms_declined: false } } }))
      .toBe('asked_not_to_be_contacted');

    // 24h touch cap >= 2
    expect(await countRecentOutboundTouches24h(makeMockDb({ sms_log: { cnt: 1 }, call_wide_net_sms_offers: { cnt: 1 } }), '9415550101')).toBe(MAX_TOUCHES_24H);

    // Competing open question via joined cancel_autofill_offers + cancel_autofill_campaigns
    expect(await hasCompetingOpenQuestion(makeMockDb({ cancel_autofill_offers: { id: 'ca-1' } }), '9415550101')).toBe(true);
    expect(await hasCompetingOpenQuestion(makeMockDb({}), '9415550101')).toBe(false);

    // Missed-call dedupe against missed_call_text_claims & voicemail_sms_claims
    expect(await hasMissedCallLaneClaim(makeMockDb({ missed_call_text_claims: { phone: '+19415550101' } }), '9415550101', {})).toBe(true);
    expect(await hasMissedCallLaneClaim(makeMockDb({ voicemail_sms_claims: { phone: '+19415550101' } }), '9415550101', {})).toBe(true);
    expect(await hasMissedCallLaneClaim(makeMockDb({}), '9415550101', { metadata: { missed_call_text_outcome: 'sent' } })).toBe(true);
    expect(await hasMissedCallLaneClaim(makeMockDb({}), '9415550101', {})).toBe(false);

    // Single booked visit per call ID
    expect(await callAlreadyHasBookedVisit(makeMockDb({ scheduled_services: { id: 'ss-1' } }), 'call-1')).toBe(true);
    expect(await callAlreadyHasBookedVisit(makeMockDb({}), 'call-1')).toBe(false);
  });

  test('verifies published estimate ownership, enforces callEndedAt timing, preserves nested technician.id & atomic 23505 dedupe', async () => {
    const now = new Date('2026-12-18T16:30:00Z');
    // Call ended at 16:15 UTC; updated_at at 16:29 UTC (nightly job) must NOT fool age window
    const call = { id: 'call-req', direction: 'inbound', from_phone: '+19415550101', created_at: '2026-12-18T16:13:00Z', duration_seconds: 120, updated_at: '2026-12-18T16:29:00Z' };
    const extraction = {
      call_nature: 'new_lead',
      consent: { sms_declined: false, do_not_contact_request: false },
      caller: { first_name: 'Sam' },
      service_request: { service_intent: 'recurring_membership_inquiry', primary_service_category: 'pest_general' },
      scheduling: { status: 'requested' },
      property: { service_address: { city: 'Bradenton', postal_code: '34210' } },
    };

    expect(evaluateCallWideNetCandidate({ call, extraction }, { now, env: {} })).toMatchObject({ eligible: false, offerKind: 'route_slot_offer', reason: 'gate_off' });
    expect(evaluateCallWideNetCandidate({ call, extraction }, { now, env: { GATE_CALL_ROUTE_SLOT_OFFER: 'true' } })).toMatchObject({ eligible: true, offerKind: 'route_slot_offer' });

    // Refuses estimate belonging to another call, commercial property, or different recipient phone (even for service contact)
    const selectedEstCols = [];
    const estDb = () => {
      const q = {
        whereNull: () => q, whereIn: () => q, whereNotNull: () => q, where: () => q, orderBy: () => q, limit: () => q,
        select: (...cols) => {
          selectedEstCols.push(...cols);
          return Promise.resolve([
            { id: 'e-comm', token: 'tok-c', customer_id: 'c-1', customer_phone: '+19415550101', estimate_data: { propertyType: 'commercial' } },
            { id: 'e-intl', token: 'tok-i', customer_id: 'c-1', customer_phone: '+449415550101', estimate_data: { estimatorEngine: { callLogId: 'call-req' } } },
            { id: 'e-other-recip', token: 'tok-r', customer_id: 'c-1', customer_phone: '+19415558888', estimate_data: { estimatorEngine: { callLogId: 'call-req' } } },
            { id: 'e-other', token: 'tok-o', customer_id: 'c-1', customer_phone: '+19415550101', estimate_data: { estimatorEngine: { callLogId: 'other-call' } } },
            { id: 'e-good', token: 'tok-ok', customer_id: 'c-1', customer_phone: '+19415550101', estimate_data: { estimatorEngine: { callLogId: 'call-req' } } },
          ]);
        },
      };
      return q;
    };
    const matchedEst = await loadVerifiedPublishedEstimate(estDb, {
      call, phoneNorm: { last10: '9415550101' }, customer: { id: 'c-1', active: true, phone: '+19415550101' }, now,
    });
    expect(matchedEst.id).toBe('e-good');
    expect(selectedEstCols).not.toContain('property_type');

    // Service contact cannot pull a quote addressed to a different household phone or unaddressed customer quote
    const serviceContactAttempt = await loadVerifiedPublishedEstimate(
      () => {
        const q = {
          whereNull: () => q, whereIn: () => q, whereNotNull: () => q, where: () => q, orderBy: () => q, limit: () => q,
          select: () => Promise.resolve([
            { id: 'e-owner', token: 'tok-own', customer_id: 'c-1', customer_phone: null, estimate_data: { estimatorEngine: { callLogId: 'call-req' } } },
          ]),
        };
        return q;
      },
      { call: { ...call, customer_id: 'c-1' }, phoneNorm: { last10: '9415550202' }, customer: { id: 'c-1', active: true, phone: '+19415550101', service_contact_phone: '+19415550202' }, now },
    );
    expect(serviceContactAttempt).toBeNull();

    // Address clarify converts UTC confirmed_start_at to Eastern wall clock (14:00Z = 9:00 AM EST -> 9-11 AM)
    const clarifyPayload = await prepareOfferPayload(estDb, {
      call,
      extraction: { caller: { first_name: 'Sam' }, scheduling: { confirmed_start_at: '2026-12-20T14:00:00Z' } },
      offerKind: 'address_clarify',
      phoneNorm: { e164: '+19415550101', last10: '9415550101' },
      customer: null,
      now,
      deps: {},
    });
    expect(clarifyPayload.body).toContain('Sun, Dec 20 (9:00 AM - 11:00 AM)');

    // Routing adapter reads ai_validation.routing & call_log.ai_address_validation,
    // and excludes wrapper reason 'triage_flags' so address-only holds classify as hold_and_clarify
    const persisted = normalizePersistedRouting({
      ai_validation: { routing: { allowed: false, reason: 'triage_flags', flags: ['missing_service_address'], appointment_blocking_flags: ['missing_service_address'] } },
      ai_address_validation: { status: 'incomplete', inServiceArea: true },
    });
    expect(persisted.routingResult).toMatchObject({ allowed: false, appointmentBlockingFlags: ['missing_service_address'], blockedReasons: [] });
    expect(persisted.addressValidation).toMatchObject({ status: 'incomplete', inServiceArea: true });
    const clarifyEval = evaluateCallWideNetCandidate({
      call: { ...call, created_at: '2026-12-18T16:20:00Z', duration_seconds: 60 },
      extraction: {
        ...extraction,
        scheduling: { status: 'confirmed', confirmed_start_at: '2026-12-20T14:00:00Z' },
        property: { service_address: { city: 'Bradenton', postal_code: '34210' } },
      },
      routingResult: persisted.routingResult,
      addressValidation: persisted.addressValidation,
    }, { now, env: { GATE_CALL_ADDRESS_CLARIFY_SMS: 'true' } });
    expect(clarifyEval).toMatchObject({ eligible: true, offerKind: 'address_clarify' });

    // Eligible Waves line rejects toll-free AI line and accepts Bradenton office line
    expect(isEligibleCustomerFacingSmsLine('+19412975749')).toBe('+19412975749');
    expect(isEligibleCustomerFacingSmsLine('+18005550199')).toBeNull();

    // Property match reads canonical V2 street_line_1 / street_line_2 with exact canonical equality (rejects directionals & inline units)
    expect(propertiesMatchForBooking({ street_line_1: '200 Pine Ave', city: 'Bradenton', postal_code: '34210' }, { address_line1: '100 Oak St', city: 'Bradenton', zip: '34210' })).toBe(false);
    expect(propertiesMatchForBooking({ street_line_1: '100 Oak St N', city: 'Bradenton', postal_code: '34210' }, { address_line1: '100 Oak St S', city: 'Bradenton', zip: '34210' })).toBe(false);
    expect(propertiesMatchForBooking({ street_line_1: '100 Oak St', street_line_2: 'Unit C', city: 'Bradenton', postal_code: '34210' }, { address_line1: '100 Oak St', address_line2: 'Unit B', city: 'Bradenton', zip: '34210' })).toBe(false);
    expect(propertiesMatchForBooking({ street_line_1: '100 Oak St', street_line_2: 'Apt 4', city: 'Bradenton', postal_code: '34210' }, { address_line1: '100 Oak St', address_line2: '', city: 'Bradenton', zip: '34210' })).toBe(false);
    expect(propertiesMatchForBooking({ street_line_1: '100 Oak Street', street_line_2: 'Unit B', city: 'Bradenton', postal_code: '34210' }, { address_line1: '100 Oak St', address_line2: 'Unit B', city: 'Bradenton', zip: '34210' })).toBe(true);

    // Service-contact authorization requires row consent artifact & rejects excluded appointment roles
    expect(isAuthorizedAccountCaller({
      id: 'c-1', active: true, phone: '+19415550999', service_contact_phone: '+19415550101', service_contacts_consent_at: null,
    }, '9415550101')).toBe(false);
    expect(isAuthorizedAccountCaller({
      id: 'c-1', active: true, phone: '+19415550999', service_contact_phone: '+19415550101',
      service_contacts_consent_at: '2026-07-23T00:00:00Z', service_contact_role: 'home_seller',
    }, '9415550101')).toBe(false);
    expect(isAuthorizedAccountCaller({
      id: 'c-1', active: true, phone: '+19415550999', service_contact_phone: '+19415550101',
      service_contacts_consent_at: '2026-07-23T00:00:00Z', service_contact_role: 'spouse_partner',
    }, '9415550101')).toBe(true);

    // Fail-closed address validation for route_slot_offer (rejects missing, api_unavailable, confirm_needed, missing_unit_number)
    expect(hasAcceptedInAreaValidation(null, null, null)).toBe(false);
    expect(hasAcceptedInAreaValidation({ status: 'api_unavailable', inServiceArea: true }, null, null)).toBe(false);
    expect(hasAcceptedInAreaValidation({ status: 'confirm_needed', inServiceArea: true }, null, null)).toBe(false);
    expect(hasAcceptedInAreaValidation({ status: 'validated_accept', inServiceArea: true }, { flags: ['missing_unit_number'] }, null)).toBe(false);
    expect(hasAcceptedInAreaValidation({ status: 'validated_accept', inServiceArea: true }, { flags: [] }, null)).toBe(true);
    expect(hasAcceptedInAreaValidation({ status: 'corrected', inServiceArea: true }, { flags: [] }, null)).toBe(true);

    // Uncertain ('unknown') provider delivery retains missed-call claim as 'uncertain'; only 'not_sent' deletes it
    const claimOps = [];
    const settleClaimDb = () => ({
      where: (w) => ({
        update: (patch) => { claimOps.push({ op: 'update', w, patch }); return Promise.resolve(1); },
        del: () => { claimOps.push({ op: 'del', w }); return Promise.resolve(1); },
      }),
    });
    await settleMissedCallAtomicClaim(settleClaimDb, { phoneE164: '+19415550101', certainty: 'unknown' });
    await settleMissedCallAtomicClaim(settleClaimDb, { phoneE164: '+19415550101', certainty: 'not_sent' });
    expect(claimOps).toEqual([
      { op: 'update', w: { phone: '+19415550101', outcome: 'dispatching' }, patch: { outcome: 'uncertain' } },
      { op: 'del', w: { phone: '+19415550101', outcome: 'dispatching' } },
    ]);
    expect(isAuthorizedAccountCaller({ id: 'c-1', active: false, phone: '+19415550101' }, '9415550101')).toBe(false);
    expect(isAuthorizedAccountCaller({
      id: 'c-1', active: true, phone: '+19415550999', service_contact_phone: '+19415550101',
      service_preferences: { auto_linked_sms_slot_phones: [{ phone_key: '9415550101' }], office_confirmed_slot_phones: [] },
    }, '9415550101')).toBe(false);

    // Atomic missed-call claim releases on voicemail collision
    const deletedClaims = [];
    const claimDb = (tbl) => ({
      insert: () => ({ onConflict: () => ({ ignore: () => ({ returning: () => Promise.resolve([{ phone: '+19415550101' }]) }) }) }),
      whereRaw: () => ({ first: () => Promise.resolve(tbl === 'voicemail_sms_claims' ? { phone: '+19415550101' } : null) }),
      where: (w) => ({ del: () => { deletedClaims.push(w); return Promise.resolve(1); } }),
    });
    expect(await acquireMissedCallAtomicClaim(claimDb, { phoneE164: '+19415550101', last10: '9415550101', callLogId: 'call-1' }))
      .toEqual({ claimed: false, reason: 'voicemail_lane_claimed' });
    expect(deletedClaims).toHaveLength(1);

    // Extracts nested technician.id from findAvailableSlots and requires on-the-hour starts
    const twoSlots = pickDistinctTwoSlots([
      { date: '2026-12-20', window_start: '09:30', window_end: '11:30', technician: { id: 't-1' } }, // off-hour skipped
      { date: '2026-12-20', window_start: '09:00', window_end: '11:00', technician: { id: 't-1' } },
      { date: '2026-12-20', window_start: '09:00', window_end: '11:00', technician: { id: 't-2' } }, // duplicate slot skipped
      { date: '2026-12-21', window_start: '13:00', window_end: '15:00', technician: { id: 't-2' } },
    ], { serviceType: 'Quarterly Pest Control', serviceId: 'svc-1', durationMinutes: 60 });
    expect(twoSlots).toHaveLength(2);
    expect(twoSlots.map((s) => s.technicianId)).toEqual(['t-1', 't-2']);

    // Hour-grid search passes slotStepMinutes: 60 & everyStepStart: true and filters deactivated techs
    const slotCalls = [];
    const filteredSlots = await findTwoNearbyRouteSlots({
      lat: 27.49, lng: -82.57, serviceKey: 'quarterly_pest_control', serviceType: 'Quarterly Pest Control', serviceId: 'svc-q',
      estimatedPrice: null, createInvoiceOnComplete: false, durationMinutes: 60, now,
      findSlotsFn: async (opts) => {
        slotCalls.push(opts);
        return {
          slots: [
            { date: '2026-12-20', window_start: '09:00', window_end: '11:00', technician: { id: 't-off' } },
            { date: '2026-12-20', window_start: '11:00', window_end: '13:00', technician: { id: 't-ok' } },
            { date: '2026-12-21', window_start: '09:00', window_end: '11:00', technician: { id: 't-ok' } },
          ],
        };
      },
      inactiveCapabilitiesFn: async () => [{ technician_id: 't-off', service_category: 'pest', active: false }],
    });
    expect(slotCalls[0]).toMatchObject({ slotStepMinutes: 60, everyStepStart: true, customerFacing: true, includeWeekends: true });
    expect(filteredSlots.map((s) => s.technicianId)).toEqual(['t-ok', 't-ok']);

    // New-lead V2 extraction preserves is_lead so recurring-intent default converts singular pick to quarterly program,
    // while covered follow_up_existing_service calls stay off wide-net slot offers (handled by re-service lane)
    const mockServices = [
      { id: 'svc-wasp', service_key: 'bee_wasp_nest_removal', name: 'Bee / Wasp Nest Removal', billing_type: 'one_time', default_duration_minutes: 45 },
      { id: 'svc-qpc', service_key: 'quarterly_pest_control', name: 'Quarterly Pest Control', billing_type: 'recurring', default_duration_minutes: 60 },
    ];
    const recurResolved = await resolveCatalogServiceForOffer(
      null,
      { transcription: 'Caller: I have wasps and want to get on a quarterly pest control plan.' },
      { call_nature: 'new_lead', service_request: { service_intent: 'recurring_membership_inquiry', primary_service_category: 'pest_general', specific_service_name: 'Bee / Wasp Nest Removal' } },
      { loadServicesFn: async () => mockServices },
    );
    expect(recurResolved.service_key).toBe('quarterly_pest_control');
    const reServiceSkipped = await resolveCatalogServiceForOffer(
      null,
      { transcription: 'Caller: We have a lawn plan and need a free callback for chinch bugs.' },
      { call_nature: 'existing_customer_service', service_request: { service_intent: 'follow_up_existing_service', primary_service_category: 'lawn', specific_service_name: 'One-Time Lawn Care' } },
      { loadServicesFn: async () => mockServices },
    );
    expect(reServiceSkipped).toBeNull();
    expect(resolveOfferBillingForCatalog({ id: 'svc-rs', service_key: 'lawn_re_service', billing_type: 'one_time', base_price: 120 }, call, {})).toBeNull();

    // Unique violation (23505) on atomic reservation skips send completely
    const sendSpy = jest.fn();
    const dupDb = () => ({
      insert: () => ({ returning: () => Promise.reject(Object.assign(new Error('dup'), { code: '23505' })) }),
    });
    const dupRes = await reserveAndSendWideNetOffer({
      db: dupDb, call, offerKind: 'route_slot_offer',
      phoneNorm: { e164: '+19415550101', last10: '9415550101' },
      fromPhoneE164: '+19412975749',
      body: 'Hi Sam, this is Waves. Test.',
      now,
      deps: { sendCustomerMessage: sendSpy, skipPhoneLock: true },
    });
    expect(dupRes).toEqual({ status: 'deduped', offerId: null });
    expect(sendSpy).not.toHaveBeenCalled();
  });

  test('handleWideNetSlotReply locks occupancy & customer in order, passes cols/sourceAction, verifies line match, and handles slot_taken', async () => {
    const now = new Date('2026-12-18T17:00:00Z');
    const offerRow = {
      id: 'off-1',
      call_log_id: 'call-99',
      customer_id: 'cust-99',
      offer_kind: 'route_slot_offer',
      phone_last10: '9415550101',
      from_phone_e164: '+19412975749',
      status: 'sent',
      sent_at: new Date('2026-12-18T16:40:00Z'),
      expires_at: new Date('2026-12-19T04:00:00Z'),
      slot_options: [
        { choice: 1, dateET: '2026-12-20', windowStart: '09:00', windowEnd: '11:00', technicianId: 't-1', label: 'Sun Dec 20 (9-11 AM)', serviceType: 'One-Time Pest Control', serviceId: 'svc-1', billingType: 'one_time', estimatedPrice: 175, createInvoiceOnComplete: true, durationMinutes: 60, address: { address_line1: '100 Oak St', address_line2: 'Unit B', city: 'Bradenton', zip: '34210', lat: 27.49, lng: -82.57 } },
        { choice: 2, dateET: '2026-12-21', windowStart: '13:00', windowEnd: '15:00', technicianId: 't-2', label: 'Mon Dec 21 (1-3 PM)', serviceType: 'One-Time Pest Control', serviceId: 'svc-1', billingType: 'one_time', estimatedPrice: 175, createInvoiceOnComplete: true, durationMinutes: 60, address: { address_line1: '100 Oak St', address_line2: 'Unit B', city: 'Bradenton', zip: '34210', lat: 27.49, lng: -82.57 } },
      ],
    };
    const customerRow = { id: 'cust-99', first_name: 'Sam', active: true, phone: '+19415550101', address_line1: '100 Oak St', address_line2: 'Unit B', city: 'Bradenton', zip: '34210', lat: 27.49, lng: -82.57 };
    const conflictArgs = [];
    const updates = [];
    const lockOrder = [];
    const makeTrxDb = (custOverride = customerRow) => {
      const trx = (table) => {
        const q = {
          where() { return q; },
          whereNotIn() { return q; },
          whereNotNull() { return q; },
          whereNull() { return q; },
          orderBy() { return q; },
          forUpdate() { lockOrder.push('forUpdate:offer'); return q; },
          columnInfo() { return Promise.resolve({ id: {}, customer_id: {}, idempotency_key: {}, booking_source: {}, source_action: {} }); },
          first(col) {
            if (table === 'call_wide_net_sms_offers' && col === 'id') return Promise.resolve(null);
            if (table === 'call_wide_net_sms_offers') return Promise.resolve(offerRow);
            if (table === 'customers') return Promise.resolve(custOverride);
            return Promise.resolve(null);
          },
          join() { return q; },
          whereRaw() { return q; },
          limit() { return q; },
          select() { return Promise.resolve([]); },
          update(patch) { updates.push({ table, patch }); return Promise.resolve(1); },
        };
        return q;
      };
      trx.transaction = async (fn) => fn(trx);
      return trx;
    };

    const sentNotices = [];
    const createdCalls = [];
    const pkgFollowUpCalls = [];
    const replySlotCalls = [];
    const env = { GATE_CALL_ROUTE_SLOT_OFFER: 'true' };
    const baseDeps = {
      acquireOccupancyLock: async (_trx, date) => { lockOrder.push(`occ:${date}`); },
      lockCustomerComms: async (_trx, cid) => { lockOrder.push(`cust:${cid}`); },
      assertCapabilitiesActive: async () => {},
      findConflictingVisits: async (args) => { conflictArgs.push(args); return []; },
      ensurePackageFollowUpVisit: async (args) => { pkgFollowUpCalls.push(args); return null; },
      skipCompetingConversationCheck: true,
      skipRescheduleConflictCheck: true,
      skipReplyGuardDb: true,
    };

    // 1. Different Waves line OR missing toPhone does NOT match
    expect(await handleWideNetSlotReply({ fromPhone: '+19415550101', toPhone: '+19415559999', body: '1', repliedAt: now, db: makeTrxDb(), env, deps: baseDeps })).toEqual({ matched: false });
    expect(await handleWideNetSlotReply({ fromPhone: '+19415550101', toPhone: '', body: '1', repliedAt: now, db: makeTrxDb(), env, deps: baseDeps })).toEqual({ matched: false });

    // 1b. Unauthorized caller (different customer phone) OR moved property fails closed under lock
    expect(await handleWideNetSlotReply({
      fromPhone: '+19415550101', toPhone: '+19412975749', body: '1', repliedAt: now,
      db: makeTrxDb({ ...customerRow, phone: '+19415557777' }), env, deps: baseDeps,
    })).toEqual({ matched: false });
    expect(await handleWideNetSlotReply({
      fromPhone: '+19415550101', toPhone: '+19412975749', body: '1', repliedAt: now,
      db: makeTrxDb({ ...customerRow, address_line1: '999 Different Rd' }), env, deps: baseDeps,
    })).toEqual({ matched: false });
    expect(await handleWideNetSlotReply({
      fromPhone: '+19415550101', toPhone: '+19412975749', body: '1', repliedAt: now,
      db: makeTrxDb({ ...customerRow, address_line2: 'Unit C' }), env, deps: baseDeps,
    })).toEqual({ matched: false });
    lockOrder.length = 0;

    // 2. Exact "1" on matching line -> acquires Rung 1 -> Rung 6 -> FOR UPDATE, checks windowStart/windowEnd, books via createScheduledService
    const bookedRes = await handleWideNetSlotReply({
      fromPhone: '+19415550101',
      toPhone: '+19412975749',
      body: '1',
      repliedAt: now,
      db: makeTrxDb(),
      env,
      deps: {
        ...baseDeps,
        findAvailableSlots: async (opts) => {
          replySlotCalls.push(opts);
          return { slots: [{ date: '2026-12-20', window_start: '09:00', window_end: '11:00', technician: { id: 't-1' } }] };
        },
        createScheduledService: async (args) => { createdCalls.push(args); return { id: 'svc-booked-1' }; },
        sendCustomerMessage: async (msg) => { sentNotices.push(msg); return { deliveryOutcome: 'accepted', providerMessageId: 'SM123' }; },
      },
    });
    expect(bookedRes).toEqual({ matched: true, booked: true, noticeSent: true, serviceId: 'svc-booked-1' });
    expect(replySlotCalls[0]).toMatchObject({ slotStepMinutes: 60, everyStepStart: true, customerFacing: true });
    expect(pkgFollowUpCalls).toHaveLength(1);
    expect(pkgFollowUpCalls[0].primary).toEqual({ id: 'svc-booked-1' });
    expect(lockOrder).toEqual(['occ:2026-12-20', 'cust:cust-99', 'forUpdate:offer']);
    expect(conflictArgs[0]).toMatchObject({ date: '2026-12-20', windowStart: '09:00', windowEnd: '11:00', technicianId: 't-1' });
    expect(createdCalls[0].source).toEqual({ sourceAction: 'call_wide_net_slot_reply', bookingSource: 'sms_slot_offer' });
    expect(createdCalls[0].cols).toBeTruthy();
    expect(createdCalls[0].insertData.service_address_line2).toBe('Unit B');
    expect(createdCalls[0].insertData.estimated_price).toBe(175);
    expect(createdCalls[0].insertData.create_invoice_on_complete).toBe(true);
    expect(sentNotices[0].body).toContain('Hi Sam, this is Waves. You are booked for Sun Dec 20 (9-11 AM).');
    expect(sentNotices[0].appointmentId).toBe('svc-booked-1');
    expect(Number.isFinite(sentNotices[0].renderedSlotMs)).toBe(true);
    expect(sentNotices[0].metadata.scheduled_service_id).toBe('svc-booked-1');
    expect(updates[0].patch.status).toBe('replied_booked');

    // 3. Conflict / slot filled -> refuses booking and sends slot_taken notice
    const takenRes = await handleWideNetSlotReply({
      fromPhone: '+19415550101',
      toPhone: '+19412975749',
      body: '2',
      repliedAt: now,
      db: makeTrxDb(),
      env,
      deps: {
        ...baseDeps,
        findConflictingVisits: async () => [{ id: 'clash-unassigned', technician_id: null }],
        findAvailableSlots: async () => ({ slots: [{ date: '2026-12-21', window_start: '13:00', window_end: '15:00', technician: { id: 't-2' } }] }),
        createScheduledService: jest.fn(() => { throw new Error('must not book conflicting slot'); }),
        sendCustomerMessage: async (msg) => { sentNotices.push(msg); return { deliveryOutcome: 'accepted', providerMessageId: 'SM124' }; },
      },
    });
    expect(takenRes).toEqual({ matched: true, booked: false, noticeSent: true, serviceId: null });
    expect(sentNotices[1].body).toContain('That opening was just filled');
    expect(updates[1].patch.status).toBe('slot_taken');

    // 4. Deactivated technician capability -> refuses booking and reports noticeSent:false when sendCustomerMessage returns not_sent
    const capBlocked = await handleWideNetSlotReply({
      fromPhone: '+19415550101',
      toPhone: '+19412975749',
      body: '1',
      repliedAt: now,
      db: makeTrxDb(),
      env,
      deps: {
        ...baseDeps,
        assertCapabilitiesActive: async (_trx, _tid, _rows, refuse) => { throw refuse(null, 'deactivated for lawn'); },
        createScheduledService: jest.fn(() => { throw new Error('must not book incapable tech'); }),
        sendCustomerMessage: async () => ({ sent: false, deliveryOutcome: 'not_sent', code: 'SUPPRESSED' }),
      },
    });
    expect(capBlocked).toEqual({ matched: true, booked: false, noticeSent: false, serviceId: null });

    // 4b. 9:40 PM ET (owner 2026-12-30): the customer just texted us, so the answer goes out now, marked as an answer.
    const night = { fromPhone: '+19415550101', toPhone: '+19412975749', body: '1', repliedAt: new Date('2026-12-19T02:40:00Z'), env };
    const openSlot = async () => ({ slots: [{ date: '2026-12-20', window_start: '09:00', window_end: '11:00', technician: { id: 't-1' } }] });
    const bells = [];
    const nightDeps = {
      ...baseDeps,
      findAvailableSlots: openSlot,
      createScheduledService: async () => ({ id: 'svc-night' }),
      raiseAdminAlert: async (...args) => { bells.push(args); },
    };
    const nightTexts = [];
    expect(await handleWideNetSlotReply({
      ...night,
      db: makeTrxDb(),
      deps: { ...nightDeps, sendCustomerMessage: async (msg) => { nightTexts.push(msg); return { deliveryOutcome: 'accepted', providerMessageId: 'SM125' }; } },
    })).toEqual({ matched: true, booked: true, noticeSent: true, serviceId: 'svc-night' });
    expect(nightTexts).toHaveLength(1);
    expect(nightTexts[0]).toMatchObject({ conversationalContext: true, to: '+19415550101' });
    expect(bells).toEqual([]);

    // 4c. Booked, but no confirmation went out (blocked, or the send threw): the office is told, once, and the visit stands.
    const { composeAdminAlert } = require('../services/admin-alert-compose');
    for (const sendCustomerMessage of [
      async () => ({ sent: false, deliveryOutcome: 'not_sent', code: 'SUPPRESSED' }),
      async () => { throw new Error('provider down'); },
    ]) {
      bells.length = 0;
      expect(await handleWideNetSlotReply({
        ...night, db: makeTrxDb({ ...customerRow, last_name: 'Rivera' }), deps: { ...nightDeps, sendCustomerMessage },
      })).toEqual({ matched: true, booked: true, noticeSent: false, serviceId: 'svc-night' });
      expect(bells).toHaveLength(1);
      const [category, spec, opts] = bells[0];
      expect(category).toBe('appointment');
      expect(composeAdminAlert(spec)).toMatchObject({
        headline: 'Schedule — tell Sam Rivera their visit is booked',
        why: 'They picked Sun Dec 20 (9-11 AM) by text, and our confirmation text did not go through.',
      });
      expect(spec.subject).toEqual({ type: 'visit', id: 'svc-night' });
      expect(opts).toMatchObject({ bell: true, dedupeKey: 'slot-reply-unconfirmed:svc-night' });
    }
    // A bell that fails never undoes the booking or throws into the webhook.
    await expect(handleWideNetSlotReply({
      ...night, db: makeTrxDb(), deps: { ...nightDeps, sendCustomerMessage: async () => ({ deliveryOutcome: 'not_sent' }), raiseAdminAlert: async () => { throw new Error('bell down'); } },
    })).resolves.toMatchObject({ booked: true, noticeSent: false });

    // 5. Covered re-service/callback options are refused on wide-net reply & post-repliedAt messages supersede choices
    const cbOffer = {
      ...offerRow,
      slot_options: [{
        ...offerRow.slot_options[0],
        serviceKey: 'lawn_re_service',
        serviceType: 'Lawn Re-Service',
        isCallback: true,
      }],
    };
    const makeCbTrxDb = () => {
      const trx = (table) => {
        const q = {
          where() { return q; }, whereNotIn() { return q; }, whereNotNull() { return q; }, whereNull() { return q; },
          orderBy() { return q; }, forUpdate() { return q; }, join() { return q; }, whereRaw() { return q; },
          limit() { return q; }, select() { return Promise.resolve([]); },
          first(col) {
            if (table === 'call_wide_net_sms_offers' && col === 'id') return Promise.resolve(null);
            if (table === 'call_wide_net_sms_offers') return Promise.resolve(cbOffer);
            if (table === 'customers') return Promise.resolve(customerRow);
            return Promise.resolve(null);
          },
        };
        return q;
      };
      trx.transaction = async (fn) => fn(trx);
      return trx;
    };
    const dupCb = await handleWideNetSlotReply({
      fromPhone: '+19415550101',
      toPhone: '+19412975749',
      body: '1',
      repliedAt: now,
      db: makeCbTrxDb(),
      env,
      deps: {
        ...baseDeps,
        createScheduledService: jest.fn(() => { throw new Error('must not book re-service callback'); }),
      },
    });
    expect(dupCb).toEqual({ matched: false });

    // Competing conversation check must NOT cap at <= repliedAt (messages arriving after reply while waiting on lock supersede it)
    const whereOps = [];
    const compDb = () => {
      const q = {
        where(col, op) { whereOps.push({ col, op }); return q; },
        whereNot() { return q; }, whereRaw() { return q; }, whereNotIn() { return q; },
        orWhereNotIn() { return q; }, whereNull() { return q; },
        first: () => Promise.resolve({ id: 'later-withdrawal' }),
      };
      return q;
    };
    expect(await hasNewerCompetingConversation(compDb, {
      phoneKey: '9415550101', wavesLineLast10: '9412975749', sentAt: offerRow.sent_at, smsLogId: 'reply-1', providerMessageId: 'SM-offer',
    })).toBe(true);
    expect(whereOps.some((w) => w.col === 'created_at' && w.op === '<=')).toBe(false);
  });
});
