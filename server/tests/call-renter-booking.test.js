// Owner ruling 2026-12-24: a renter who agreed a visit time with staff on the call IS booked, and
// the visit tells the technician to call the property manager from the site. Live miss: call
// 5ee5f03b (inbound, staff answered, time confirmed, agent_committed_booking null) was held on
// caller_not_authorized and lost a same-day job. Anonymized shapes only.
const fs = require('fs');
const {
  RENTER_VISIT_NOTE, staffOnCall, approvalWithheld, renterVisitNote, renterCardExtraction, addRenterNoteToVisit,
} = require('../services/call-renter-booking');
const { canAutoRoute } = require('../services/call-triage-flags');
const { V2_DECISION_VERSION, V2_DECISION_VERSIONS, buildRouteDecision } = require('../services/call-routing-gates');

const START = '2026-12-24T17:00:00-05:00';
const TALK = [
  'Agent: Waves Pest Control, this is Sam.',
  'Caller: I rent a villa and there is a dead animal smell. The property management company said they tried four companies, so they said I could call.',
  'Agent: Are they paying for this?',
  'Caller: They are going to reimburse me, or we can mail them the bill.',
  'Agent: We will see you around five.',
  'Caller: All right, thanks so much.',
].join('\n');

function renter({ caller = {}, scheduling = {}, property = {}, ...over } = {}) {
  return {
    meta: { schema_version: '1.30.0', is_voicemail: false, is_spam: false, call_summary: 'Renter with a dead animal smell.' },
    caller: { relationship_to_property: 'tenant', on_site_authorization: false, ...caller },
    property: { property_type: 'single_family', service_address: { street_line_1: '100 Example Loop', city: 'Bradenton', postal_code: '34211', county: 'Manatee' }, ...property },
    service_request: { primary_service_category: 'rodent', service_intent: 'active_infestation_treatment', pests_observed: ['rodents_rats'] },
    scheduling: { status: 'confirmed', confirmed_start_at: START, caller_accepted_slot: true, agent_committed_booking: null, ...scheduling },
    confidence: { overall: 0.9, service_address: 0.9 },
    consent: {},
    triage_flags: ['caller_not_authorized'],
    ...over,
  };
}
const route = (extraction, opts = {}) => canAutoRoute(extraction, {
  contactPhone: '+19415550100', addressValidation: { status: 'validated_accept', inServiceArea: true, county: 'Manatee County' },
  staffOnCall: true, transcript: TALK, callDirection: 'inbound', aiCallerRelay: false, ...opts,
});
const expectHeld = (r) => {
  expect(r.allowed).toBe(false);
  expect(r.appointmentBlockingFlags).toContain('caller_not_authorized');
  expect(r.renterBooking).toBeUndefined();
};

describe('the live miss books', () => {
  test('confirmed time + staff on the call: allowed, with an advisory card and the renter marker', () => {
    const r = route(renter());
    expect(r).toMatchObject({ allowed: true, renterBooking: true });
    expect(r.failedOpenFlags).toEqual(['caller_not_authorized']);
    expect(r.gateDemotedFlags).toEqual(['caller_not_authorized']);
    const decision = buildRouteDecision({ callLogId: 'c1', extraction: renter(), routingResult: r, action: 'auto_route' });
    expect(decision).toMatchObject({ validator_recommendation: 'auto_create_appointment', blocked_reasons: '[]', decision_version: V2_DECISION_VERSION });
  });
});

describe('what still holds', () => {
  test.each([
    ['only offered', { status: 'offered', confirmed_start_at: null }],
    ['only requested', { status: 'requested', confirmed_start_at: null }],
    ['confirmed with no start', { confirmed_start_at: null }],
    ['the renter did not accept the time', { caller_accepted_slot: null }],
  ])('%s', (_name, scheduling) => expectHeld(route(renter({ scheduling }))));

  test.each([
    ['voicemail', renter({ meta: { is_voicemail: true } }), {}],
    ['no staff on the call', renter(), { staffOnCall: false }],
    ['staff fact not passed', renter(), { staffOnCall: undefined }],
    ['an AI caller relay', renter(), { aiCallerRelay: true }],
    ['no transcript to check', renter(), { transcript: '' }],
    ['commercial property', renter({ property: { property_type: 'commercial' } }), {}],
    ['HOA common area', renter({ property: { hoa_common_area_service: true } }), {}],
  ])('%s', (_name, extraction, opts) => expectHeld(route(extraction, opts)));

  test.each(['property_manager', 'home_buyer', 'real_estate_agent', 'lender', 'employee', 'hoa_board_member', 'other'])(
    '%s is not a renter', (relationship) => expectHeld(route(renter({ caller: { relationship_to_property: relationship } }))),
  );

  test.each([
    'I need to ask my landlord first.',
    'Let me check with the property manager and call you back.',
    'I\u2019ll run it by the owner tonight.',
    'My landlord said no to that.',
    'The property manager hasn\u2019t approved it yet.',
    'I have to get approval.',
  ])('approval owed or refused: %s', (words) => {
    expect(approvalWithheld(`Agent: Hi.\nCaller: ${words}`)).toBe(true);
    expectHeld(route(renter(), { transcript: `${TALK}\nCaller: ${words}` }));
  });

  test.each([
    'The property management company says they tried four places.',
    'I texted the landlord and he never had a problem.',
    'I will email the landlord the bill.',
    'We read the lease and we are responsible for pest control.',
  ])('ordinary renter talk is not a refusal: %s', (words) => expect(approvalWithheld(`Caller: ${words}`)).toBe(false));

  test('staff wording is not the renter wording', () => {
    expect(approvalWithheld('Agent: Do you need to ask your landlord?\nCaller: No, they said I could call.')).toBe(false);
  });

  test('every other brake: bad address, off-hour start, do not contact', () => {
    expect(route(renter(), { addressValidation: { status: 'confirm_needed' } })).toMatchObject({ allowed: false, appointmentBlockingFlags: ['address_unverified'] });
    expect(route(renter({ scheduling: { confirmed_start_at: '2026-12-24T17:30:00-05:00' } }))).toMatchObject({ allowed: false, reason: 'off_hour_start' });
    expect(route(renter({ consent: { do_not_contact_request: true } })).allowed).toBe(false);
  });

  test('an authorized family booking carries no renter marker', () => {
    const r = route(renter({ caller: { relationship_to_property: 'family_member' } }));
    expect(r.allowed).toBe(true);
    expect(r.renterBooking).toBeUndefined();
  });
});

describe('staffOnCall', () => {
  test.each([
    [{ direction: 'inbound', answered_by: 'human' }, true],
    [{ direction: 'inbound', answered_by: null }, false],
    [{ direction: 'inbound', answered_by: 'ai_agent' }, false],
    [{ direction: 'inbound', answered_by: 'voicemail' }, false],
    [{ direction: 'outbound', answered_by: null }, true],
    [{ direction: 'outbound', answered_by: 'voicemail' }, false],
    [{ direction: 'outbound', answered_by: null, call_outcome: 'voicemail' }, false],
    [null, false],
  ])('%j -> %s', (call, expected) => expect(staffOnCall(call)).toBe(expected));
});

describe('the job-card note', () => {
  const trxFor = (sent) => () => ({ where: () => ({ update: (patch) => { sent.push(patch); return { returning: async () => [{ id: 'v1', ...patch }] }; } }) });

  test('only a renter booking gets it', () => {
    expect(renterVisitNote(true)).toBe('Call the property manager from the site before starting: confirm approval, the price and who gets the bill.');
    expect(renterVisitNote(false)).toBeNull();
  });

  test('an existing visit gets it once, ahead of its own notes', async () => {
    const sent = [];
    const row = await addRenterNoteToVisit(trxFor(sent), { id: 'v1', notes: 'Gate on the left.' }, { renterBooking: true });
    expect(row.notes).toBe(`${RENTER_VISIT_NOTE} Gate on the left.`);
    expect(await addRenterNoteToVisit(trxFor(sent), row, { renterBooking: true })).toBe(row);
    expect(sent).toHaveLength(1);
  });

  test('no write for another caller or a skipped visit', async () => {
    const sent = [];
    const row = { id: 'v1', notes: 'x' };
    expect(await addRenterNoteToVisit(trxFor(sent), row, { renterBooking: false })).toBe(row);
    expect(await addRenterNoteToVisit(trxFor(sent), row, { renterBooking: true, skip: true })).toBe(row);
    expect(sent).toHaveLength(0);
  });

  test('the office card says the call is not held', () => {
    const ex = renter();
    expect(renterCardExtraction('caller_not_authorized', { renterBooking: true }, ex).meta.call_summary).toMatch(/not held.*property manager.*Renter with a dead animal smell\./);
    expect(renterCardExtraction('caller_not_authorized', {}, ex)).toBe(ex);
    expect(renterCardExtraction('commercial_requires_quote', { renterBooking: true }, ex)).toBe(ex);
  });
});

// processRecording is one large closure, so its wiring is pinned from the source, as the
// family-member and WDO-arranger suites do.
describe('processor wiring', () => {
  const source = fs.readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
  const count = (text) => source.split(text).length - 1;
  test('both live verdicts read the staff fact; the approved one marks the booking', () => {
    expect(count('staffOnCall: staffOnCall(call),')).toBe(2);
    expect(count('v2RenterBooking = routingResult.renterBooking === true;')).toBe(1);
  });
  test('a new visit leads its notes with it; reused, attached and idempotent visits get it too', () => {
    expect(source).toMatch(/notes: \[[^\]]*?renterVisitNote\(v2RenterBooking\),\s+'Booked via phone call\.'/);
    expect(count('await addRenterNoteToVisit(trx, primaryRow, {')).toBe(1);
    expect(count('await addRenterNoteToVisit(trx, stamped, {')).toBe(1);
    expect(count('return addRenterNoteToVisit(trx, notedByKey, {')).toBe(1);
  });
  test('the contract is versioned', () => {
    expect(V2_DECISION_VERSIONS.indexOf('v2-1.55.0')).toBe(V2_DECISION_VERSIONS.indexOf('v2-1.54.0') + 1);
  });
});
