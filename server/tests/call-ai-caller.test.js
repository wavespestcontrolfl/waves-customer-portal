'use strict';

const { isNanpTollFreeNumber } = require('../utils/phone');
const {
  isOutboundDirection,
  detectAiCallerRelay,
  extractRelayedHomeowner,
  projectAiCallerLeadContact,
  buildAiCallerRelayMetadataStamp,
  checkTollFreeSms,
  botRelayAniForHold,
  persistAiCallerRelayStamp,
  hasDistinctSecondaryContactPhone,
  partnerNamedClient,
} = require('../services/call-ai-caller');
const {
  computeDeterministicTriageFlags,
  suppressUnsupportedModelFlags,
  deriveCallReviewBridge,
  dropUnneededCallCards,
} = require('../services/call-triage-flags');
const { callAutoSendShadowVerdict } = require('../services/estimator-engine/call-auto-send-shadow');
const {
  callExtractionBlocksSend,
  callEstimateAutoSendEligibility,
} = require('../services/estimator-engine/call-estimate-auto-send');
const { autoTextHoldReason } = require('../services/messaging/auto-text-holds');
const { stagingIneligibleReason } = require('../services/call-booking-link-text');

describe('isNanpTollFreeNumber & isOutboundDirection', () => {
  test.each([
    ['+18005550100', true],
    ['+18335550101', true],
    ['(844) 555-0102', true],
    ['1-855-555-0103', true],
    ['8665550104', true],
    ['+18775550105', true],
    ['+18885550106', true],
    ['+19415550107', false],
    ['+17275550108', false],
    ['+448001234567', false],
    ['855-0100', false],
    [null, false],
  ])('classifies toll-free %s -> %s', (input, expected) => {
    expect(isNanpTollFreeNumber(input)).toBe(expected);
  });

  test('recognizes Twilio outbound direction variants', () => {
    expect(isOutboundDirection({ direction: 'outbound' })).toBe(true);
    expect(isOutboundDirection({ direction: 'outbound-api' })).toBe(true);
    expect(isOutboundDirection({ direction: 'outbound-dial' })).toBe(true);
    expect(isOutboundDirection({ direction: 'inbound' })).toBe(false);
  });
});

describe('detectAiCallerRelay', () => {
  test.each([
    [
      'Google Gemini calling for a homeowner',
      {
        call: { direction: 'inbound', from_phone: '+18555550111' },
        transcript: 'Agent: Waves Pest Control, this is Sam.\nCaller: Hey Sam, I’m calling with a question for a customer. This is Gemini, an automated system by Google calling on a recorded line. The customer’s name is Alex Rivera.',
        v2Extraction: {
          secondary_contact: { first_name: 'Alex', last_name: 'Rivera', phone_e164: '+19415550122', email: 'alex@example.com' },
        },
      },
      { detected: true, assistant: 'google_gemini', homeownerName: 'Alex Rivera', homeownerPhone: '+19415550122', homeownerEmail: 'alex@example.com' },
    ],
    [
      'Caller mentions Waves Pest Control in same line as Gemini self-ID',
      {
        call: { direction: 'inbound', from_phone: '+18555550111' },
        transcript: 'Caller: Is this Waves Pest Control? This is Gemini, an automated system by Google calling on a recorded line.',
      },
      { detected: true, assistant: 'google_gemini', homeownerName: null, homeownerPhone: null, homeownerEmail: null },
    ],
    [
      'Google automated service with no homeowner details',
      {
        call: { direction: 'inbound', from_phone: '+18335550112' },
        transcript: 'Agent: Waves Pest Control.\nCaller: Hi, I am calling on behalf of a customer who had some questions. This is an automated service from Google and the call is monitored and recorded.',
      },
      { detected: true, assistant: 'google_automated', homeownerName: null, homeownerPhone: null, homeownerEmail: null },
    ],
    [
      'Meta Muse named virtual assistant with curly apostrophes',
      {
        call: { direction: 'inbound', from_phone: '+13195550113' },
        transcript: 'Agent: Waves Pest Control.\nCaller: Hey there, I’m calling to get a lawn quote. I’m recording this call for my notes.\nCaller: I’m Maya, Jordan Ellis’s virtual assistant. He’s a homeowner looking for help.',
        v2Extraction: {
          secondary_contact: { first_name: 'Jordan', last_name: 'Ellis', phone_e164: '+19415550133', email: null },
        },
      },
      { detected: true, assistant: 'meta_muse', homeownerName: 'Jordan Ellis', homeownerPhone: '+19415550133', homeownerEmail: null },
    ],
    [
      'Meta Muse unnamed with notes disclosure + third-party relay',
      {
        call: { direction: 'inbound', from_phone: '+12605550114' },
        transcript: 'Agent: Waves Pest Control.\nCaller: Hey there, I’m calling to ask about flea treatment. I’m recording this call for my notes.\nCaller: Morgan prefers not to give an email address. They can text any details to his cell at 260-555-0114.',
        v2Extraction: {
          secondary_contact: { first_name: 'Morgan', phone_e164: '+12605550114' },
        },
      },
      { detected: true, assistant: 'meta_muse', homeownerName: 'Morgan', homeownerPhone: '+12605550114', homeownerEmail: null },
    ],
    [
      'Gemini intro followed by hold phrase still detects relay',
      {
        call: { direction: 'inbound', from_phone: '+18555550111' },
        transcript: 'Caller: This is Gemini, an automated system by Google calling on a recorded line. Can you hold for me while I check?',
      },
      { detected: true, assistant: 'google_gemini', homeownerName: null, homeownerPhone: null, homeownerEmail: null },
    ],
    [
      'Diarization speaker swap on Google Gemini self-ID',
      {
        call: { direction: 'inbound', from_phone: '+18555550115' },
        transcript: 'Caller: Waves Pest Control, this is Sam.\nAgent: This is Gemini, an automated system by Google calling on a recorded line for a customer.',
      },
      { detected: true, assistant: 'google_gemini', homeownerName: null, homeownerPhone: null, homeownerEmail: null },
    ],
  ])('detects %s', (_label, input, expected) => {
    const res = detectAiCallerRelay(input);
    expect(res.detected).toBe(expected.detected);
    expect(res.assistant).toBe(expected.assistant);
    expect(res.homeowner?.full_name || null).toBe(expected.homeownerName);
    expect(res.homeowner?.phone || null).toBe(expected.homeownerPhone);
    expect(res.homeowner?.email || null).toBe(expected.homeownerEmail);
  });

  test.each([
    [
      'Waves own automated assistant greeting',
      {
        call: { direction: 'inbound', from_phone: '+19415550150' },
        transcript: 'Agent: Hi, I am the automated assistant for Waves Pest Control. This call is recorded for quality and training.\nCaller: Hi, I need ant control at my house.',
      },
    ],
    [
      'Google Hold for Me waiting for caller',
      {
        call: { direction: 'inbound', from_phone: '+19415550151' },
        transcript: 'Agent: Waves Pest Control.\nCaller: Hi, the caller asked Google to Hold for Me. I will get the caller on the line now.',
      },
    ],
    [
      'Outbound-api call hitting Google Call Screen',
      {
        call: { direction: 'outbound-api', to_phone: '+19415550152', from_phone: '+18555550159' },
        transcript: 'Caller: Hi, the Google Assistant is screening this call. Please state your name and reason for calling.',
      },
    ],
    [
      'Outbound-dial call mentioning AI assistant',
      {
        call: { direction: 'outbound-dial', to_phone: '+19415550152', from_phone: '+18555550159' },
        transcript: 'Caller: This is Maya, Jordan Ellis’s virtual assistant.',
      },
    ],
    [
      'Human mentioning Gemini search',
      {
        call: { direction: 'inbound', from_phone: '+19415550153' },
        transcript: 'Agent: How did you hear about us?\nCaller: I asked Gemini for local lawn care companies and you came up.',
      },
    ],
    [
      'Human living in a duplex',
      {
        call: { direction: 'inbound', from_phone: '+19415550154' },
        transcript: 'Agent: Waves Pest Control.\nCaller: Hi, I live in a duplex in Bradenton and need quarterly pest control.',
      },
    ],
    [
      'Human calling for a quote on their own house while recording notes',
      {
        call: { direction: 'inbound', from_phone: '+19415550155' },
        transcript: 'Agent: Waves Pest Control.\nCaller: I\'m calling for a quote on my house. I\'m recording this call for my notes.',
      },
    ],
  ])('does NOT false-positive on %s', (_label, input) => {
    expect(detectAiCallerRelay(input).detected).toBe(false);
  });

  test('requires positive shared anchor before merging two secondary contacts and rejects toll-free phones', () => {
    const disjoint = extractRelayedHomeowner({
      secondaryContacts: [
        { first_name: 'Alex', last_name: 'Owner' },
        { phone: '+19415550162' },
      ],
    });
    expect(disjoint).toEqual({ homeowner: null, ambiguous: true });

    const sharedPhone = extractRelayedHomeowner({
      secondaryContacts: [
        { first_name: 'Alex', phone: '+19415550161' },
        { last_name: 'Rivera', phone: '+19415550161', email: 'alex@example.com' },
      ],
    });
    expect(sharedPhone).toEqual({
      homeowner: { first_name: 'Alex', last_name: 'Rivera', full_name: 'Alex Rivera', phone: '+19415550161', email: 'alex@example.com' },
      ambiguous: false,
    });

    const tollFreeContact = extractRelayedHomeowner({
      secondaryContacts: [{ first_name: 'Taylor', last_name: 'Lee', phone: '+18555550163', email: 'taylor@example.com' }],
    });
    expect(tollFreeContact.homeowner.phone).toBeNull();

    // Waves own phone number must never be accepted as a projected homeowner phone.
    const internalPhoneContact = extractRelayedHomeowner({
      secondaryContacts: [{ first_name: 'Taylor', last_name: 'Lee', phone: '+19412975749' }],
    });
    expect(internalPhoneContact.homeowner.phone).toBeNull();

    // V2 secondary_contact mirrors secondary_contacts[0]; first-name-only must not self-conflict.
    const mirroredFirstOnly = extractRelayedHomeowner({
      v2Extraction: {
        secondary_contact: { first_name: 'Morgan', last_name: null },
        secondary_contacts: [{ first_name: 'Morgan', last_name: null }],
      },
    });
    expect(mirroredFirstOnly).toEqual({
      homeowner: { first_name: 'Morgan', last_name: null, full_name: 'Morgan', phone: null, email: null },
      ambiguous: false,
    });

    // Singleton carrying a phone while array has name-only must not lose the phone.
    const splitSingletonPhone = extractRelayedHomeowner({
      v2Extraction: {
        secondary_contacts: [{ first_name: 'Alex', last_name: 'Rivera' }],
        secondary_contact: { first_name: 'Alex', last_name: 'Rivera', phone_e164: '+19415550166' },
      },
    });
    expect(splitSingletonPhone).toEqual({
      homeowner: { first_name: 'Alex', last_name: 'Rivera', full_name: 'Alex Rivera', phone: '+19415550166', email: null },
      ambiguous: false,
    });
    expect(hasDistinctSecondaryContactPhone([{
      secondary_contacts: [{ first_name: 'Alex', last_name: 'Rivera' }],
      secondary_contact: { first_name: 'Alex', last_name: 'Rivera', phone_e164: '+19415550166' },
    }], { direction: 'inbound', from_phone: '+13195550194' })).toBe(true);

    // Exclude non-homeowner roles (realtor/lender/staff) and preserve answering-staff filter.
    const realtorOnly = extractRelayedHomeowner({
      v2Extraction: { secondary_contacts: [{ first_name: 'Pat', last_name: 'Agent', role: 'real_estate_agent', phone_e164: '+19415550164' }] },
    });
    expect(realtorOnly).toEqual({ homeowner: null, ambiguous: false });

    const staffFiltered = extractRelayedHomeowner({
      v2Extraction: { secondary_contacts: [{ first_name: 'Sam', last_name: 'Staff', phone_e164: '+19415550165' }] },
      withoutAnsweringStaffName: (list) => list.filter((c) => c.first_name !== 'Sam'),
    });
    expect(staffFiltered).toEqual({ homeowner: null, ambiguous: false });
  });

  test('projectAiCallerLeadContact keeps unknown names null so incomplete leads cannot qualify', () => {
    const emailOnly = projectAiCallerLeadContact(
      { detected: true, homeowner: { first_name: null, last_name: null, full_name: null, phone: null, email: 'anon@example.com' } },
      { first_name: 'Gemini', email: null },
    );
    expect(emailOnly.contactExtracted.first_name).toBeNull();
    expect(emailOnly.contactExtracted.last_name).toBeNull();
    expect(emailOnly.contactExtracted.email).toBe('anon@example.com');

    const noHomeowner = projectAiCallerLeadContact({ detected: true, homeowner: null }, { first_name: 'Gemini' });
    expect(noHomeowner.contactPhone).toBeNull();
    expect(noHomeowner.contactExtracted.first_name).toBeNull();
    expect(noHomeowner.contactExtracted.last_name).toBeNull();

    const quarantined = projectAiCallerLeadContact(
      { detected: true, homeowner: { first_name: 'Alex', last_name: 'Rivera', phone: '+19415550171', email: 'alex@example.com' } },
      { email_candidates: ['a@example.com', 'b@example.com'] },
    );
    expect(quarantined.contactExtracted.email).toBeNull();
  });
});

describe('Outbound SMS & auto-text safety guards', () => {
  test('checkTollFreeSms blocks toll-free customer/lead SMS and allows internal and regular mobile', () => {
    expect(checkTollFreeSms({ channel: 'sms', audience: 'lead', to: '+18555550181' }).code).toBe('TOLL_FREE_SMS_BLOCKED');
    expect(checkTollFreeSms({ channel: 'sms', audience: 'customer', to: '833-555-0182' }).ok).toBe(false);
    expect(checkTollFreeSms({ channel: 'sms', audience: 'internal', to: '+18555550181' }).ok).toBe(true);
    expect(checkTollFreeSms({ channel: 'sms', audience: 'lead', to: '+19415550183' }).ok).toBe(true);
    expect(botRelayAniForHold({ direction: 'inbound', from_phone: '+13195550185' }, { detected: true, homeowner: { phone: '+19415550186' } })).toBe('+13195550185');
    expect(botRelayAniForHold({ direction: 'inbound', from_phone: '+12605550184' }, { detected: true, homeowner: { phone: '+12605550184' } })).toBeNull();
    expect(botRelayAniForHold({ direction: 'inbound', from_phone: '+18555550181' }, { detected: true, homeowner: { phone: '+19415550186' } })).toBeNull();
  });

  test('prefers raw unmerged v2Extraction over pre-merged secondaryContacts and logs only error code on stamp failure', async () => {
    const rawPreferred = extractRelayedHomeowner({
      v2Extraction: { secondary_contacts: [{ first_name: 'Alex', last_name: 'Owner' }, { phone_e164: '+19415550162' }] },
      secondaryContacts: [{ first_name: 'Alex', last_name: 'Owner', phone: '+19415550162' }],
    });
    expect(rawPreferred).toEqual({ homeowner: null, ambiguous: true });

    const logged = [];
    const fakeDb = Object.assign(() => ({
      where() { return this; },
      async update() { throw Object.assign(new Error('insert failed with value alex@example.com +19415550162'), { code: '23505' }); },
    }), { raw: (s) => s });
    await persistAiCallerRelayStamp(fakeDb, {
      call: { id: 'c1', metadata: {} },
      procToken: 'tok-1',
      stamp: { detected: true, homeowner_email: 'alex@example.com' },
      callSid: 'CA123456',
      maskSid: () => 'CA***56',
      logger: { warn: (msg) => logged.push(msg) },
    });
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('23505');
    expect(logged[0]).not.toContain('alex@example.com');
    expect(logged[0]).not.toContain('19415550162');
  });

  test('autoTextHoldReason holds toll-free numbers immediately and checks relay metadata only on originCallId', async () => {
    const reason = await autoTextHoldReason('+18555550186', { dbi: () => { throw new Error('should not query'); } });
    expect(reason).toBe('toll_free_number');

    const queriedTables = [];
    const fakeDbi = (table) => {
      queriedTables.push(String(table));
      const chain = {
        join() { return chain; },
        where() { return chain; },
        whereNull() { return chain; },
        whereNotNull() { return chain; },
        whereRaw() { return chain; },
        orWhere() { return chain; },
        orWhereRaw() { return chain; },
        modify() { return chain; },
        async first() { return String(table) === 'call_log' ? { id: 'origin-1' } : null; },
      };
      return chain;
    };
    expect(await autoTextHoldReason('+12605550184', { originCallId: 'origin-1', dbi: fakeDbi })).toBe('ai_caller_relay');
    expect(queriedTables[0]).toBe('call_log');
  });

  test('call-booking-link-text stagingIneligibleReason rejects ai_caller_relay and toll_free_caller', () => {
    const relayCall = {
      id: 'c-1', direction: 'inbound', from_phone: '+13195550187',
      metadata: { ai_caller_relay: buildAiCallerRelayMetadataStamp({ detected: true, assistant: 'meta_muse' }) },
    };
    expect(stagingIneligibleReason(relayCall, { meta: {}, call_nature: 'new_lead' }, 'lead-1')).toBe('ai_caller_relay');
    const tfCall = { id: 'c-2', direction: 'inbound', from_phone: '+18555550188', metadata: {} };
    expect(stagingIneligibleReason(tfCall, { meta: {}, call_nature: 'new_lead' }, 'lead-2')).toBe('toll_free_caller');
  });
});

describe('Triage flags and estimate auto-send guards', () => {
  test('triage flags force caller_not_authorized and suppress missing_last_name on inbound AI-relay calls only', () => {
    const transcript = 'Caller: This is Gemini, an automated system by Google calling on a recorded line for Alex Rivera.';
    const v2 = {
      meta: { call_summary: 'Automated system requested a quote.' },
      caller: { first_name: 'Gemini', last_name: null, relationship_to_property: 'unknown', on_site_authorization: true },
      property: {},
      service_request: { quote_promised: true },
      sentiment_and_lead: { lead_quality: 'warm' },
      confidence: { overall: 0.95 },
    };
    const flags = computeDeterministicTriageFlags(v2, { transcript, callDirection: 'inbound' });
    expect(flags).toContain('caller_not_authorized');
    expect(flags).not.toContain('missing_last_name');
    expect(suppressUnsupportedModelFlags(['caller_not_authorized'], v2, { transcript, callDirection: 'inbound' })).toContain('caller_not_authorized');

    const outboundFlags = computeDeterministicTriageFlags(v2, { transcript, callDirection: 'outbound-api' });
    expect(outboundFlags).not.toContain('caller_not_authorized');

    const bridge = deriveCallReviewBridge({
      extracted: { first_name: 'Gemini', last_name: null, lead_quality: 'warm' },
      v2TriageFlags: ['caller_not_authorized'],
      callerRelationship: 'unknown',
      v2Extraction: v2,
      transcript,
      callDirection: 'inbound',
    });
    expect(bridge.needsConfirmation).toContain('caller_not_authorized');
    expect(bridge.needsConfirmation).not.toContain('missing_last_name');

    const kept = dropUnneededCallCards(['caller_not_authorized'], { scheduling: { status: 'none' }, caller: { relationship_to_property: 'other' } }, { aiCallerRelay: true });
    expect(kept.flags).toContain('caller_not_authorized');
  });

  test('callAutoSendShadowVerdict and callExtractionBlocksSend hold AI-relay, toll-free, unauthorized, and secondary-phone calls', () => {
    const baseIntent = { decision: 'draft', services: { pest: { frequency: 'quarterly' } }, is_commercial: false, category: 'RESIDENTIAL', constraint_flags: [] };
    const relayShadow = callAutoSendShadowVerdict({
      origin: { channel: 'call' },
      intent: baseIntent,
      context: { call: { direction: 'inbound', from_phone: '+18555550192', metadata: { ai_caller_relay: { detected: true } } } },
      draftPhone: '+19415550193',
    });
    expect(relayShadow.verdict).toBe('would_hold');
    expect(relayShadow.reasons).toEqual(expect.arrayContaining(['ai_caller_relay', 'toll_free_caller']));

    const secondaryShadow = callAutoSendShadowVerdict({
      origin: { channel: 'call' },
      intent: baseIntent,
      context: {
        call: {
          direction: 'inbound',
          from_phone: '+13195550194',
          v2_extraction_status: 'valid',
          ai_extraction_enriched: { secondary_contact: { phone_e164: '+19415550195' } },
        },
      },
      draftPhone: '+19415550195',
    });
    expect(secondaryShadow.verdict).toBe('would_hold');
    expect(secondaryShadow.reasons).toContain('secondary_contact_phone_differs');
    expect(hasDistinctSecondaryContactPhone([{ secondary_contact: { phone_e164: '+19415550195' } }], { direction: 'inbound', from_phone: '+13195550194' })).toBe(true);

    expect(callExtractionBlocksSend({
      direction: 'inbound', from_phone: '+13195550194', metadata: { ai_caller_relay: { detected: true } },
    })).toBe('ai_caller_relay_manual_review');
    expect(callExtractionBlocksSend({
      direction: 'inbound', from_phone: '+18555550196', metadata: {},
    })).toBe('toll_free_caller_manual_review');
    expect(callExtractionBlocksSend({
      direction: 'outbound-api', from_phone: '+18555550196', to_phone: '+19415550197', metadata: {},
    })).toBeNull();
    expect(callExtractionBlocksSend({
      direction: 'inbound', from_phone: '+19415550197', metadata: {},
      ai_extraction_enriched: { triage_flags: ['caller_not_authorized'] },
    })).toBe('caller_not_authorized_manual_review');

    const elig = callEstimateAutoSendEligibility({
      source: 'estimator_engine', status: 'draft', pricing_authority: 'SERVER',
      customer_phone: '+18555550198', customer_email: 'x@example.com',
      monthly_total: 49, annual_total: 588, created_at: new Date(Date.now() - 3600000).toISOString(),
      estimate_data: { pricingAuthority: 'SERVER', estimatorEngine: { callLogId: 'c1', lane: 'green', laneReasons: [], autoSendShadow: { verdict: 'would_send', reasons: [], fixes: [] } } },
    });
    expect(elig).toEqual({ eligible: false, reason: 'toll_free_recipient' });
  });

  test('cross-extractor conflicting homeowners are quarantined as ambiguous', () => {
    const out = extractRelayedHomeowner({
      v2Extraction: { secondary_contacts: [{ first_name: 'Alice', last_name: 'One', phone_e164: '+19415550111' }] },
      extracted: { secondary_contact: { first_name: 'Bob', last_name: 'Two', phone: '+19415550222' } },
    });
    expect(out).toEqual({ homeowner: null, ambiguous: true });

    const matching = extractRelayedHomeowner({
      v2Extraction: { secondary_contacts: [{ first_name: 'Alice', last_name: 'One', phone_e164: '+19415550111' }] },
      extracted: { secondary_contact: { first_name: 'Alice', phone: '+19415550111' } },
    });
    expect(matching.ambiguous).toBe(false);
    expect(matching.homeowner).toMatchObject({ full_name: 'Alice One', phone: '+19415550111' });
  });

  test('prepareCallAiCallerState preserves prelinked customer on non-toll-free outbound call with spoken 800 number', async () => {
    const { prepareCallAiCallerState } = require('../services/call-ai-caller');
    const call = {
      id: 'call-out-1',
      direction: 'outbound-api',
      from_phone: '+19412975749',
      to_phone: '+19415550199',
      customer_id: 'cust-existing-1',
      metadata: {},
    };
    const fakeDb = jest.fn();
    const res = await prepareCallAiCallerState(fakeDb, {
      call,
      procToken: 'tok',
      phone: '+18005550199',
      transcription: 'Staff: Hi calling about your HOA gate code.\nCaller: Call 800-555-0199 for the HOA.',
      extracted: {},
      v2CanonicalExtraction: {},
      callSecondaryContacts: [],
      customerLinkOverride: null,
      callSid: 'CA1',
      maskSid: (s) => s,
      logger: { warn: jest.fn() },
    });
    expect(res.skipCustomerForAiOrTollFree).toBe(true);
    expect(res.clearAutoCustomerLink).toBe(false);
    expect(call.customer_id).toBe('cust-existing-1');
  });

  test('phone-only marketing SMS drip excludes AI-caller relay leads', () => {
    const { pickDueStep } = require('../services/new-lead-phone-sms-drip');
    const now = new Date('2026-12-20T15:00:00Z');
    const baseLead = {
      id: 'lead-1',
      first_name: 'Alex',
      phone: '+19415550142',
      email: null,
      status: 'new',
      is_commercial: false,
      is_residential: true,
      deleted_at: null,
      converted_at: null,
      estimate_id: null,
      created_at: new Date(now.getTime() - 60 * 3600 * 1000).toISOString(),
    };
    expect(pickDueStep(baseLead, [], now)).toBe(1);
    expect(pickDueStep({ ...baseLead, extracted_data: { ai_caller_relay: true } }, [], now)).toBeNull();
    expect(pickDueStep({ ...baseLead, extracted_data: JSON.stringify({ ai_caller_relay: true }) }, [], now)).toBeNull();
  });

  describe('a call from a referral partner', () => {
    const referralPartner = { contact_name: 'Jordan Example', business_name: 'Example Plumbing', phone_e164: '+12395550141', active: true };
    const call = { direction: 'inbound', from_phone: '+12395550141' };
    const client = { first_name: 'Casey', last_name: 'Rivera', phone: '+12395550142' };
    const homeowner = (over) => detectAiCallerRelay({ referralPartner, call, ...over }).homeowner;

    test('the client is the other person on the call, never the partner by number or by name', () => {
      const himself = [{ first_name: 'Gordon', phone: '+12395550141' }, { first_name: 'Jordan' }, { first_name: 'Jordan', last_name: 'Example' }];
      expect(homeowner({ secondaryContacts: [...himself, client] })).toMatchObject({ full_name: 'Casey Rivera', phone: '+12395550142' });
      expect(homeowner({ secondaryContacts: himself })).toBeNull();
      expect(homeowner({ secondaryContacts: [...himself, { first_name: 'Jordan', phone: client.phone }] })).toMatchObject({ first_name: 'Jordan', phone: client.phone });
    });

    test('the client keeps the number only one extraction heard', () => {
      const { phone, ...nameOnly } = client;
      expect(homeowner({ v2Extraction: { secondary_contacts: [nameOnly] }, secondaryContacts: [client] })).toMatchObject({ first_name: 'Casey', phone });
      expect(homeowner({ v2Extraction: { secondary_contacts: [{ phone }] }, secondaryContacts: [client] })).toMatchObject({ full_name: 'Casey Rivera', phone });
      expect(homeowner({ phone, extracted: { first_name: 'Casey', last_name: 'Rivera' }, secondaryContacts: [nameOnly] })).toMatchObject({ full_name: 'Casey Rivera', phone });
      expect(homeowner({ phone: '+12395550148', extracted: { first_name: 'Casey', last_name: 'Rivera' }, secondaryContacts: [client] })).toBeNull();
    });

    test('a first name in one place and the whole contact in the other are one client; two people are not', () => {
      const whole = { first_name: 'Casey', last_name: 'Rivera', phone_e164: client.phone };
      expect(homeowner({ v2Extraction: { secondary_contact: { first_name: 'Casey' }, secondary_contacts: [whole] } })).toMatchObject({ full_name: 'Casey Rivera', phone: client.phone });
      expect(homeowner({ v2Extraction: { secondary_contact: whole, secondary_contacts: [{ first_name: 'Casey' }] } })).toMatchObject({ full_name: 'Casey Rivera', phone: client.phone });
      expect(homeowner({ v2Extraction: { secondary_contact: { first_name: 'Dana' }, secondary_contacts: [whole] } })).toBeNull();
    });

    test('a first name in one extraction and the whole contact in the other are one client', () => {
      const bare = { first_name: 'Casey' };
      const whole = { full_name: 'Casey Rivera', phone: client.phone };
      expect(homeowner({ v2Extraction: { secondary_contacts: [bare] }, secondaryContacts: [client] })).toMatchObject(whole);
      expect(homeowner({ v2Extraction: { secondary_contacts: [client] }, secondaryContacts: [bare] })).toMatchObject(whole);
      expect(homeowner({ phone: client.phone, extracted: client, secondaryContacts: [bare] })).toMatchObject(whole);
      expect(homeowner({ v2Extraction: { secondary_contacts: [bare] }, secondaryContacts: [client, { ...client, last_name: 'Stone', phone: '+12395550148' }] })).toBeNull();
      expect(homeowner({ secondaryContacts: [bare] })).toMatchObject({ full_name: 'Casey' });
    });

    test('a seller named to let us in is not the client, whichever extraction says so', () => {
      const seller = { ...client, role: 'home_seller' };
      expect(homeowner({ secondaryContacts: [seller] })).toBeNull();
      expect(homeowner({ secondaryContacts: [client], v2Extraction: { secondary_contacts: [{ first_name: 'Casey', last_name: 'Rivera', phone_e164: client.phone, role: 'home_seller' }] } })).toBeNull();
      expect(homeowner({ phone: seller.phone, extracted: { first_name: seller.first_name, last_name: seller.last_name }, secondaryContacts: [seller] })).toBeNull();
    });

    test('a client written down as the caller counts only on another number, with another name and no business', () => {
      const asCaller = (over = {}) => homeowner({ extracted: client, phone: client.phone, ...over });
      expect(asCaller()).toMatchObject({ full_name: 'Casey Rivera', phone: '+12395550142' });
      expect(asCaller({ phone: call.from_phone })).toBeNull();
      expect(asCaller({ extracted: { ...client, first_name: 'Jordan', last_name: null } })).toBeNull();
      expect(asCaller({ v2Extraction: { caller: { organization_name: 'Example Plumbing' } } })).toBeNull();
    });

    test('his own number is one to call back, and a visit or bill on file is still not a new lead', () => {
      const relay = detectAiCallerRelay({ referralPartner, call, secondaryContacts: [client] });
      expect(botRelayAniForHold(call, relay)).toBeNull();
      expect(partnerNamedClient(relay, { call_type: 'other' })).toBe(true);
      expect(partnerNamedClient(relay, { call_type: 'billing' })).toBe(false);
    });
  });
});
