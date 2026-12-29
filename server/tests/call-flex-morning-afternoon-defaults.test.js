'use strict';

// Owner 2026-12-29: "the morning" on a blank day books 9 AM, "the afternoon" noon,
// and a day with stops keeps the best route slot. Staff's own booking words count,
// and a second home we already quoted at the saved address does not hold the call.
jest.mock('../models/db', () => jest.fn());

const { canAutoRoute, statesNewAddress } = require('../services/call-triage-flags');
const { noteOpenEstimateOnFile } = require('../services/call-onfile-locality');
const {
  hasAgentCommitmentToBook, isFlexTimeCallEligible, selectAutoDispatchSlotForFlexCall,
} = require('../services/call-flex-time-booking');
const { _test: CRP } = require('../services/call-recording-processor');

const DAY = '2027-01-02';
const slot = (start, stops, extra = {}) => ({
  date: DAY, technician: { id: 't1', name: 'Tech' }, start_time: start,
  end_time: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`, stops_that_day: stops, ...extra,
});

async function pick(preferredTimeOfDay, slots, extra = {}) {
  const { slot: picked } = await selectAutoDispatchSlotForFlexCall({
    lat: 27.5, lng: -82.5, dateFrom: DAY, dateTo: DAY, preferredTimeOfDay, serviceType: 'Lawn Care',
    now: new Date('2026-12-29T17:00:00Z'),
    findAvailableSlotsFn: async () => ({ slots }),
    loadCapabilityMapFn: async () => ({}), makeCapabilityFnImpl: () => () => 'active',
    capabilityCategoryFn: async () => 'lawn', lineTechnicianFn: async () => ({ mapped: false }),
    ...extra,
  });
  return picked && `${picked.technicianId} ${picked.windowStart}`;
}

describe('default hour on a blank day', () => {
  test('morning books 9 AM and afternoon books noon', async () => {
    expect(await pick('morning', [slot('08:00', 0), slot('10:00', 0), slot('09:00', 0)])).toBe('t1 09:00');
    expect(await pick('afternoon', [slot('14:00', 0), slot('13:00', 0), slot('12:00', 0)])).toBe('t1 12:00');
  });

  test('a day with stops keeps the best route slot', async () => {
    expect(await pick('morning', [slot('11:00', 3), slot('09:00', 3)])).toBe('t1 11:00');
  });

  test('a better-ranked day with stops still beats another technician\'s blank day', async () => {
    const t2 = { technician: { id: 't2', name: 'Other' } };
    expect(await pick('morning', [slot('10:00', 2), slot('08:00', 0, t2), slot('09:00', 0, t2)])).toBe('t1 10:00');
  });

  test('"any time" keeps the ranking', async () => {
    expect(await pick('any', [slot('15:00', 0), slot('09:00', 0), slot('12:00', 0)])).toBe('t1 15:00');
  });

  test('a default hour that is taken or already past falls back to the ranking', async () => {
    expect(await pick('morning', [slot('08:00', 0), slot('09:00', 0)], {
      respectCommitOccupancy: true,
      findConflictingVisitsFn: async ({ windowStart }) => (windowStart === '09:00' ? [{ id: 'x' }] : []),
    })).toBe('t1 08:00');
    expect(await pick('morning', [slot('11:00', 0), slot('09:00', 0)], { now: new Date('2027-01-02T14:30:00Z') })).toBe('t1 11:00');
    expect(await pick('morning', [])).toBeNull();
  });
});

const said = (...lines) => hasAgentCommitmentToBook({ scheduling: {}, meta: {} }, lines.join('\n'));

describe('staff\'s own booking words', () => {
  test.each([
    "Agent: Okay, I'll punch you in for the second.",
    "Agent: And then I'll put you in for the morning of the second.",
    'Agent: I’ll pop you in for a reservice on Wednesday.',
    "Agent: I'll put you on the calendar for Monday.",
    "Agent: I'm gonna pop you in for Monday.",
    'Agent: We will go ahead and put you in for Monday.',
    "Agent: Let's pop you in for Monday.",
    "Agent: I'll pop you in for a reservice the week after next.",
  ])('books: %s', (line) => {
    expect(said(line, 'Caller: Okay. Sounds good.')).toBe(true);
  });

  test.each([
    "Agent: Yeah, I'll punch you in probably for this weekend if you guys are around.",
    'Agent: Maybe I can put you in for Monday.',
    'Agent: Want me to put you in for Monday?',
    "Agent: I'll pop you over an estimate for Monday.",
    "Agent: I'll put you in for a quote on Monday.",
    "Agent: I'll put you in the queue and they'll reach out.",
    "Agent: I can't put you in for Monday.",
    "Agent: I haven't put you in for Monday yet.",
    "Agent: I didn't put you in for Monday.",
    'Agent: Nobody put you in for Monday.',
    'Agent: He was supposed to put you in for Monday.',
    'Agent: I forgot to put you in for Monday.',
    'Agent: Did they put you in for Monday.',
    'Agent: I thought we put you in for Monday.',
    "Agent: Once he confirms, I'll put you in for Monday.",
    "Agent: I'll put you in for Monday as soon as the office calls back.",
    "Agent: I'll put you in for Monday tentatively.",
    "Agent: I'll put you in for Monday after he calls.",
  ])('does not book: %s', (line) => {
    expect(said(line, 'Caller: Okay.')).toBe(false);
  });

  test.each([
    "Agent: I'll punch you in for four.",
    "Agent: I'll pop you in for 8 o'clock tomorrow morning.",
    "Agent: I'll put you in for Monday. Say around 10?",
    "Agent: I'll put you in for Monday morning, 10 a.m.",
    "Agent: I'll put you in for Monday morning, 10.",
    "Agent: I'll put you in for Monday, ten in the morning.",
    "Agent: I'll put you in for Monday. We'll be there 10:30.",
    "Agent: I'll put you in for Monday, between 8 and 10.",
    "Agent: I'll put you in for Monday, tenish.",
    "Agent: I'll put you in for Monday, nine thirty.",
  ])('an exact time is left for the office, never moved to a default hour: %s', (line) => {
    expect(said(line, 'Caller: Okay.')).toBe(false);
  });

  test('an exact time agreed earlier in the call also holds it', () => {
    const later = ["Agent: I'll put you in for Monday.", 'Caller: Okay.'];
    expect(said('Agent: Does 10 a.m. Monday work?', 'Caller: Yes.', ...later)).toBe(false);
    expect(said('Caller: Can you come at 10 on Monday?', 'Agent: Yep.', ...later)).toBe(false);
  });

  test('a date or a length of time is not a clock time', () => {
    expect(said("Agent: I'll put you in for the morning of January 2.", 'Caller: Okay.')).toBe(true);
    expect(said('Agent: It dries in 20 minutes.', "Agent: I'll put you in for Monday.", 'Caller: Okay.')).toBe(true);
  });

  test('needs the caller to answer yes, and nobody to take it back', () => {
    const offer = "Agent: I'll put you in for Monday.";
    expect(said(offer)).toBe(false);
    expect(said(offer, 'Caller: What does it cost?')).toBe(false);
    expect(said("Caller: I'll put you in for Monday.", 'Agent: Okay.')).toBe(false);
    expect(said(offer, 'Caller: Okay.', 'Caller: Actually, let me call you back.')).toBe(false);
    expect(said(offer, 'Caller: Okay.', "Agent: Oh, I can't put you in Monday.")).toBe(false);
  });
});

describe('a refusal is never a yes', () => {
  const offer = "Agent: I'll put you in for Monday.";
  test.each([
    'Caller: No, Monday is no good for me.',
    "Caller: That's not good for me.",
    "Caller: Okay, but Monday doesn't work.",
    'Caller: Thanks, but no.',
    "Caller: Good, except I can't be there.",
    "Caller: Sure, or could we do Tuesday instead?",
  ])('in the answer: %s', (answer) => {
    expect(said(offer, answer)).toBe(false);
  });

  test.each([
    "Caller: Actually, Monday doesn't work for me.",
    "Caller: Oh, I can't do Monday.",
    "Caller: I won't be home Monday.",
    'Caller: Monday is no good after all.',
    'Caller: Tuesday would be better.',
    'Caller: Can we pick a different day?',
    'Agent: Sorry, Monday is full, so we need another day.',
  ])('after an okay: %s', (later) => {
    expect(said(offer, 'Caller: Okay.', 'Agent: Great.', later)).toBe(false);
  });

  test.each([
    'Caller: Okay, if my husband agrees.',
    'Caller: Okay, I need to check with my husband first.',
    'Caller: Yeah, pending what my wife says.',
    'Caller: Sure, assuming the rain stops.',
    'Caller: Okay. How much is it?',
    'Caller: Good question.',
    'Caller: Thanks, No.',
  ])('a yes with anything attached is left for the office: %s', (answer) => {
    expect(said(offer, answer)).toBe(false);
  });

  test.each([
    'Caller: I just have to ask my husband.',
    "Caller: That's only if the gate is fixed.",
    'Caller: It depends on the weather.',
  ])('a condition added after an okay: %s', (later) => {
    expect(said(offer, 'Caller: Okay.', 'Agent: Great.', later)).toBe(false);
  });

  test.each([
    'Caller: Okay. All right. Thanks so much.', 'Caller: Yes, that works for me.', 'Caller: Perfect, see you Monday.', 'Caller: Awesome. Thanks, Sam.',
    "Caller: Um, yeah, that'd be great. Thank you.",
  ])('a plain yes agrees: %s', (answer) => {
    expect(said(offer, answer)).toBe(true);
  });

  test.each(['Caller: No problem, thank you.', 'Caller: Yeah, no worries. Sounds good.'])('a friendly "no" still agrees: %s', (answer) => {
    expect(said(offer, answer)).toBe(true);
  });
});

const CUSTOMER = {
  id: 'cust-1', pipeline_stage: 'new_lead', address_line1: '100 Palm Test Blvd', city: 'Bradenton', state: 'FL', zip: '34205',
};
const QUOTED = '100 Palm Test Blvd, Bradenton, FL 34205';

function estimatesConn(rows) {
  const q = { where: () => q, whereIn: () => q, whereNull: () => q, select: async () => { if (rows instanceof Error) throw rows; return rows; } };
  return () => q;
}
async function knownLead(rows, { customer = CUSTOMER, propertyCount = 1, sharedPhoneAmbiguous = false } = {}) {
  const summary = { ...CRP.summarizeKnownCaller(customer), propertyCount, sharedPhoneAmbiguous };
  return noteOpenEstimateOnFile(estimatesConn(rows), summary, customer);
}

function secondHomeCall(property = {}) {
  return {
    confidence: { overall: 0.92 }, consent: { do_not_contact_request: false }, triage_flags: [],
    caller: { relationship_to_property: 'owner' },
    property: { service_address: {}, service_address_occupancy: 'seasonal', service_address_is_primary_residence: false, ...property },
    service_request: { specific_service_name: 'Lawn Care', primary_service_category: 'lawn' },
    meta: { call_summary: 'Caller accepted the lawn estimate.' },
    scheduling: { status: 'requested', confirmed_start_at: null, preferred_time_of_day: 'morning', preferred_date: DAY, scheduling_notes_raw: '' },
  };
}

function flexVerdict(known, extraction = secondHomeCall()) {
  const trusted = statesNewAddress(extraction, known) ? known : { ...known, addressTrusted: true, addressOnly: true };
  const opts = {
    extraction, contactPhone: '+19415550101', failOpen: true, addressValidation: null, canonicalRecord: {},
    knownCustomer: CRP.failOpenKnownCustomer(trusted),
  };
  return isFlexTimeCallEligible({
    ...opts, callDateET: '2026-12-29', routingResult: canAutoRoute(extraction, { ...opts, callerAni: opts.contactPhone }),
    transcription: "Agent: I'll put you in for the morning of the second.\nCaller: Okay.",
  });
}

describe('a second home we already quoted', () => {
  test('the call books at the saved address', async () => {
    expect(flexVerdict(await knownLead([{ address: QUOTED }]))).toMatchObject({
      eligible: true, dateFrom: DAY, bounds: { label: 'morning' }, usesOnFileAddress: true,
    });
  });

  test.each([
    ['no open estimate', []],
    ['an open estimate for another address', [{ address: QUOTED }, { address: '55 Other Road, Bradenton, FL 34203' }]],
    ['an estimate with no address', [{ address: null }]],
    ['a failed read', new Error('db down')],
  ])('still holds with %s', async (_name, rows) => {
    expect(flexVerdict(await knownLead(rows)).eligible).toBe(false);
  });

  test.each([
    ['two properties', { propertyCount: 2 }],
    ['an unknown property count', { propertyCount: null }],
    ['a shared phone', { sharedPhoneAmbiguous: true }],
  ])('still holds with %s', async (_name, opts) => {
    expect(flexVerdict(await knownLead([{ address: QUOTED }], opts)).eligible).toBe(false);
  });

  test.each([
    ['a rental', { service_address_occupancy: 'rental_investment' }],
    ['a vacant home', { service_address_occupancy: 'vacant' }],
    ['a commercial place', { service_address_occupancy: 'commercial' }],
    ['a second property on the call', { additional_properties: [{ address_line1: '55 Other Road' }] }],
    ['a different stated address', { service_address: { street_line_1: '55 Other Road', city: 'Bradenton', postal_code: '34203' } }],
  ])('still holds for %s', async (_name, property) => {
    expect(flexVerdict(await knownLead([{ address: QUOTED }]), secondHomeCall(property)).eligible).toBe(false);
  });

  test('the audit replays the same evidence', async () => {
    const fields = CRP.knownCallerAuditFields(await knownLead([{ address: QUOTED }]));
    expect(fields.known_caller_open_estimate_on_file).toBe(true);
    const call = { ai_validation: { ...fields, on_file_address_validation: { status: 'validated_accept', inServiceArea: true } } };
    const { knownCaller } = CRP.buildFailOpenRoutingContext({ call, customer: CUSTOMER, contactPhone: '+19415550101', failOpenEnabled: true, extraction: secondHomeCall() });
    expect(knownCaller.openEstimateOnFile).toBe(true);
    expect(statesNewAddress(secondHomeCall(), knownCaller)).toBe(false);
  });
});
