// Owner ruling 2026-12-24: a renter who agreed a visit time with staff on the call IS booked, and
// the visit tells the technician to call the property manager from the site. Live miss: call
// 5ee5f03b (inbound, staff answered, time confirmed, agent_committed_booking null) was held on
// caller_not_authorized and lost a same-day job. Anonymized shapes only.
const fs = require('fs');
const {
  RENTER_VISIT_NOTE, staffOnCall, renterVisitNote, renterCardExtraction, settleRenterCard, addRenterNoteToVisit,
} = require('../services/call-renter-booking');
const { landlordApprovalOpen } = require('../services/call-renter-approval');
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
    scheduling: { status: 'confirmed', confirmed_start_at: START, caller_accepted_slot: true, agent_committed_booking: null, definite_commitment: true, relative_date_used: false, ...scheduling },
    confidence: { overall: 0.9, service_address: 0.9 },
    consent: {},
    triage_flags: ['caller_not_authorized'],
    evidence: [
      { field_path: '/scheduling/confirmed_start_at', speaker: 'agent', quote: 'We will see you around five.' },
      { field_path: '/scheduling/caller_accepted_slot', speaker: 'caller', quote: 'All right, thanks so much.' },
    ],
    ...over,
  };
}
const route = (extraction, opts = {}) => canAutoRoute(extraction, {
  contactPhone: '+19415550100', addressValidation: { status: 'validated_accept', inServiceArea: true, county: 'Manatee County' },
  staffOnCall: true, transcript: TALK, transcriptLabelsTrusted: true, callDirection: 'inbound', aiCallerRelay: false, callStartedAt: '2026-12-24T15:00:00-05:00', ...opts,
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
    ['staff did not commit', { agent_committed_booking: false }],
    ['staff were still checking', { definite_commitment: false }],
  ])('%s', (_name, scheduling) => expectHeld(route(renter({ scheduling }))));

  test.each([
    ['voicemail', renter({ meta: { is_voicemail: true } }), {}],
    ['no staff on the call', renter(), { staffOnCall: false }],
    ['staff fact not passed', renter(), { staffOnCall: undefined }],
    ['speaker labels not trusted', renter(), { transcriptLabelsTrusted: false }],
    ['a call staff placed, Waves never introduced', renter(), { callDirection: 'outbound' }],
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
    'My landlord has to approve it first.',
    'They need to okay it before anyone comes.',
    'We can do it once the property manager says yes.',
    'I am waiting on my landlord.',
    'I don\u2019t have permission yet.',
    'I didn\u2019t get approval from them.',
    'My landlord won\u2019t authorize it.',
    'My landlord told me not to schedule this.',
    'She said no.',
    'My landlord said, \u201cNo.\u201d',
    'My landlord said, \'No.\'',
    'My landlord never gave me permission.',
    'My landlord told me I can\u2019t schedule service.',
    'I need my landlord to approve it first.',
    'I have to get my landlord to sign off on it.',
    'I need my landlord\u2019s okay.',
    'I need my property manager\u2019s approval.',
    'My landlord said you may not come.',
    'Approval from the landlord is still pending.',
    'I still haven\u2019t received approval from my landlord.',
    'I haven\u2019t asked my landlord for permission yet.',
    'My landlord\u2019s approval is pending.',
    'The property manager declined to authorize treatment.',
    'My landlord doesn\u2019t want anyone in the attic.',
    'No, he didn\u2019t.',
    'My landlord said it\u2019s not approved.',
    'They told me I can\u2019t book anything.',
    'My landlord said do not come.',
    'My landlord said no one is allowed in.',
    'I asked the property manager and he said absolutely not.',
    'They won\u2019t let us do that.',
    'I still need to get the okay from my landlord.',
    'I wasn\u2019t able to get approval.',
  ])('approval owed or refused: %s', (words) => {
    expect(landlordApprovalOpen(`Agent: Hi.\nCaller: ${words}`)).toBe(true);
    expectHeld(route(renter(), { transcript: `${TALK}\nCaller: ${words}` }));
  });

  test.each([
    'The property management company says they tried four places.',
    'I texted the landlord and he never had a problem.',
    'I will email the landlord the bill.',
    'We read the lease and we are responsible for pest control.',
    'I do not need approval.',
    'They should be okay with five.',
    'I don\u2019t need to ask my landlord.',
    'I don\u2019t have to get permission for this.',
    'My landlord doesn\u2019t have to approve it.',
    'After my landlord approved it I called you.',
    'The landlord said no problem, go ahead.',
    'My landlord gave me permission, no need to call again.',
    'The property manager said there is no charge to me.',
    'The landlord is no longer in Florida.',
    'My landlord refused to pay, so I will pay.',
    'I did get permission from my landlord.',
    'I was able to get approval.',
    'There is no approval needed.',
    'Approval is not required.',
    'My landlord won\u2019t pay for it, so I am.',
    'My landlord told me not to worry about it.',
    'They tried four companies and they said no.',
    'The property manager said they tried four companies, but I don\u2019t believe them, so they said I could call.',
    'My landlord doesn\u2019t cover pest control.',
    'I don\u2019t need my landlord to approve it.',
    'The landlord is not home.',
    'My landlord approved the visit but won\u2019t be home.',
    'My landlord isn\u2019t in town and doesn\u2019t live here.',
    'The landlord is not responsible for bugs.',
  ])('ordinary renter talk is not a refusal: %s', (words) => expect(landlordApprovalOpen(`Caller: ${words}`)).toBe(false));

  test.each([
    ['asked, then a yes from the landlord', ['I need to ask my landlord.', 'I just called my landlord and she said yes.']],
    ['asked, then a yes from someone else', ['I need to ask my landlord.', 'I called my landlord and my wife said yes.']],
    ['asked, then permission for something else', ['I need to ask my landlord.', 'I have permission to park.']],
    ['a no, then a yes', ['My landlord said no.', 'The landlord called back and approved it.']],
    ['a yes, then a no', ['My landlord said yes.', 'Wait, she said no.']],
  ])('once approval is owed or refused, nothing said later books it: %s', (_name, words) => {
    expectHeld(route(renter(), { transcript: `${TALK}\n${words.map((w) => `Caller: ${w}`).join('\n')}` }));
  });

  test.each([
    ['Did your landlord approve it?', 'No, not yet.', true],
    ['Has the property manager okayed the visit?', 'Not yet.', true],
    ['Do you have permission from the owner?', 'Nope.', true],
    ['Did your landlord approve it?', 'They said no.', true],
    ['Did your landlord approve it?', 'My property manager told me no.', true],
    ['Did your landlord approve it?', 'They said yes.', false],
    ['Did your landlord approve it?', 'Yes, he did.', false],
    ['Does your landlord need to approve it?', 'No, he does not need to.', false],
    ['Do you still need to get approval from your landlord?', 'Yes.', true],
    ['Do you need us to call when we are on the way?', 'Yes, please.', false],
    ['Okay, so we need your address, okay?', 'Yes.', false],
    ['Do you need to ask your landlord?', 'Yes.', true],
    ['Do you have to get permission?', 'No.', false],
    ['Is your landlord home today?', 'No.', false],
  ])('staff ask "%s", the renter says "%s"', (asked, answer, holds) => {
    const r = route(renter(), { transcript: `Agent: ${asked}\nCaller: ${answer}\n${TALK}` });
    if (holds) expectHeld(r); else expect(r).toMatchObject({ allowed: true, renterBooking: true });
  });

  test('a call staff placed books once Waves introduces itself under Agent, and not under Caller', () => {
    const placed = (intro) => route(renter(), { callDirection: 'outbound', transcript: `${intro}\n${TALK}` });
    expect(placed('Agent: Hi, this is Alex with Waves.')).toMatchObject({ allowed: true, renterBooking: true });
    expectHeld(placed('Caller: Hi, this is Alex with Waves.'));
  });

  describe('the agreement must be in the recording', () => {
    const [slot, accepted] = renter().evidence;
    test.each([
      ['the words of another call', renter(), { transcript: 'Agent: Waves, this is Sam.\nCaller: I am just getting prices. No booking please.' }],
      ['no evidence', renter({ evidence: [] }), {}],
      ['no acceptance quote', renter({ evidence: [slot] }), {}],
      ['no staff quote', renter({ evidence: [accepted] }), {}],
      ['the acceptance is staff words', renter({ evidence: [slot, { ...accepted, quote: 'We will see you around five.' }] }), {}],
      ['a line nobody is named on', renter(), { transcript: `${TALK}\nthanks` }],
    ])('held: %s', (_name, extraction, opts) => expectHeld(route(extraction, opts)));

    test.each([
      'We cannot see you at five.', 'Can we see you at five?', 'Maybe we will see you at five.', 'We will see you at five if a truck frees up.',
    ])('held when what staff said is: %s', (quote) => {
      const evidence = [{ ...slot, quote }, accepted];
      expectHeld(route(renter({ evidence }), { transcript: TALK.replace('We will see you around five.', quote) }));
    });

    test('one staff quote that refuses the time holds it, whatever the others say; a staff question does not', () => {
      const says = (line) => ({
        evidence: [{ ...slot, field_path: '/scheduling/status' }, { ...slot, quote: line }, accepted],
        transcript: TALK.replace('Agent: Are they paying for this?', `Agent: ${line}`),
      });
      const refused = says('We cannot see you at five.');
      expectHeld(route(renter({ evidence: refused.evidence }), { transcript: refused.transcript }));
      const asked = says('How does five sound?');
      expect(route(renter({ evidence: asked.evidence }), { transcript: asked.transcript })).toMatchObject({ allowed: true, renterBooking: true });
    });

    test('books a time the renter asked for and staff agreed to', () => {
      const evidence = [
        { ...slot, speaker: 'caller', quote: 'Can you come today at five?' },
        { field_path: '/scheduling/status', speaker: 'agent', quote: 'Sure, that works.' }, accepted,
      ];
      const transcript = TALK.replace('Agent: We will see you around five.', 'Caller: Can you come today at five?\nAgent: Sure, that works.');
      expect(route(renter({ evidence }), { transcript })).toMatchObject({ allowed: true, renterBooking: true });
    });
  });

  test('staff wording is not the renter wording', () => {
    expect(landlordApprovalOpen('Agent: Do you need to ask your landlord?\nCaller: No, they said I could call.')).toBe(false);
  });

  test.each([
    'Agent: My landlord said no.',
    'Agent: I need to ask my landlord first.',
    'Agent: The landlord has to approve it first.',
    'Agent: We are waiting on the property manager.',
    'Speaker 2: The property manager won\u2019t allow it.',
  ])('swapped or missing speaker labels do not hide it: %s', (line) => {
    expectHeld(route(renter(), { transcript: `${TALK}\n${line}` }));
  });

  test.each([
    'Agent: I will call the property manager when we get there.',
    'Agent: Did your landlord say no?',
    'Agent: Does the landlord have to approve it?',
  ])('staff talk that settles nothing does not hold it: %s', (line) => {
    expect(route(renter(), { transcript: `${TALK}\n${line}` })).toMatchObject({ allowed: true, renterBooking: true });
  });

  describe('a grounded staff commitment (the older path that also clears caller_not_authorized)', () => {
    const COMMIT = 'We will see you Thursday, December 24 at 5 PM.';
    const committed = (relationship = 'tenant') => renter({
      caller: { relationship_to_property: relationship },
      scheduling: { agent_committed_booking: true },
      evidence: [
        { field_path: '/scheduling/agent_committed_booking', speaker: 'agent', quote: COMMIT },
        { field_path: '/scheduling/caller_accepted_slot', speaker: 'caller', quote: 'Thank you.' },
      ],
    });
    // Nothing but a sign-off may follow the commitment, so the renter's words come first.
    const talk = (words) => `Agent: Waves, this is Sam.\nCaller: ${words}\nAgent: ${COMMIT}\nCaller: Thank you.`;
    const commitRoute = (extraction, words) => route(extraction, {
      agentCommitFailOpen: true, transcriptLabelsTrusted: true, callStartedAt: '2026-12-22T15:00:00-05:00', transcript: talk(words),
    });
    test('books a renter with nothing outstanding, with the note, and turns an earlier blocking card advisory', () => {
      expect(commitRoute(committed(), 'There is a dead animal smell.').gateDemotedFlags).toEqual(['caller_not_authorized']);
      expect(commitRoute(committed(), 'There is a dead animal smell.')).toMatchObject({ allowed: true, renterBooking: true });
    });
    test.each(['My landlord said no.', 'My landlord won\u2019t authorize it.', 'My landlord told me not to schedule this.'])(
      'does not overrule a landlord: %s', (words) => expectHeld(commitRoute(committed(), words)),
    );
    test('a renter that path lets through without a quoted acceptance still gets the note and the card', () => {
      const extraction = committed();
      extraction.evidence = extraction.evidence.slice(0, 1);
      expect(commitRoute(extraction, 'There is a dead animal smell.')).toMatchObject({ allowed: true, renterBooking: true, gateDemotedFlags: ['caller_not_authorized'] });
    });
    test('is unchanged for every other caller', () => {
      const r = commitRoute(committed('real_estate_agent'), 'My landlord said no.');
      expect(r.allowed).toBe(true);
      expect(r.renterBooking).toBeUndefined();
    });
  });

  test('every other brake: bad address, off-hour start, do not contact', () => {
    expect(route(renter(), { addressValidation: { status: 'confirm_needed' } })).toMatchObject({ allowed: false, appointmentBlockingFlags: ['address_unverified'] });
    expectHeld(route(renter({ scheduling: { confirmed_start_at: '2026-12-24T17:30:00-05:00' } })));
    expect(route(renter({ consent: { do_not_contact_request: true } })).allowed).toBe(false);
  });

  test('a renter held only by something else still gets the renter card, so a later refusal can find it', () => {
    const r = route(renter(), { addressValidation: { status: 'confirm_needed' } });
    expect(r).toMatchObject({ allowed: false, renterBooking: true, failedOpenFlags: ['caller_not_authorized'] });
    expect(renterCardExtraction('caller_not_authorized', r, renter()).meta.call_summary).toMatch(/^The renter agreed this time with staff/);
  });

  test('a renter re-held on a conflicting address keeps the renter marker for its card', () => {
    const { demoteFailOpenOnV1AddressConflict } = require('../services/call-recording-processor')._test;
    const verdict = { allowed: true, flags: [], usesOnFileAddress: true, renterBooking: true, failedOpenFlags: ['caller_not_authorized'], gateDemotedFlags: ['caller_not_authorized'] };
    const onFile = { address_line1: '100 Example St', city: 'Venice', state: 'FL', zip: '34285' };
    const stated = { address_line1: '900 Other Ave', city: 'Sarasota', state: 'FL', zip: '34236' };
    expect(demoteFailOpenOnV1AddressConflict(verdict, stated, onFile)).toMatchObject({ allowed: false, reason: 'v1_only_new_address', renterBooking: true });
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
  // One stored visit; the write is applied to what is stored then, as Postgres would.
  const store = (stored) => {
    const writes = [];
    const trx = () => {
      let open = true;
      const q = {
        where: () => q,
        whereNotIn: (col, list) => { open = open && !list.includes(stored[col]); return q; },
        whereRaw: (_sql, [note]) => { open = open && !String(stored.notes || '').includes(note); return q; },
        update: ({ notes }) => {
          if (open) { writes.push(notes.sql); stored.notes = [notes.bindings[0], stored.notes].filter(Boolean).join(' '); }
          return { returning: async () => (open ? [{ ...stored }] : []) };
        },
      };
      return q;
    };
    trx.raw = (sql, bindings) => ({ sql, bindings });
    return { trx, writes, stored };
  };
  const visit = (over = {}) => ({ id: 'v1', status: 'confirmed', source_call_log_id: 'c1', notes: 'Gate on the left.', ...over });
  const booking = { renterBooking: true, callId: 'c1' };

  test('only a renter booking gets it', () => {
    expect(renterVisitNote(true)).toBe('Call the property manager from the site before starting: confirm approval, the price and who gets the bill.');
    expect(renterVisitNote(false)).toBeNull();
  });

  test('an existing visit gets it once, ahead of its own notes', async () => {
    const db = store(visit());
    const row = await addRenterNoteToVisit(db.trx, visit(), booking);
    expect(row.notes).toBe(`${RENTER_VISIT_NOTE} Gate on the left.`);
    await addRenterNoteToVisit(db.trx, row, booking);
    expect(db.stored.notes).toBe(`${RENTER_VISIT_NOTE} Gate on the left.`);
    expect(db.writes).toHaveLength(1);
  });

  test('a note staff saved after the visit was read is kept', async () => {
    const db = store(visit({ notes: 'Gate on the left. Dog in yard.' }));
    await addRenterNoteToVisit(db.trx, visit(), booking);
    expect(db.stored.notes).toBe(`${RENTER_VISIT_NOTE} Gate on the left. Dog in yard.`);
    expect(db.writes[0]).toContain('|| notes');
  });

  test.each([
    ['another caller', visit(), { renterBooking: false }],
    ['a skipped visit', visit(), { ...booking, skip: true }],
    ['a completed visit', visit({ status: 'completed' }), booking],
    ['a visit another call booked', visit({ source_call_log_id: 'c2' }), booking],
  ])('no write for %s', async (_name, row, opts) => {
    const db = store({ ...row });
    expect(await addRenterNoteToVisit(db.trx, row, opts)).toBe(row);
    expect(db.writes).toHaveLength(0);
  });

  test('no write when the visit was completed after it was read', async () => {
    const db = store(visit({ status: 'completed' }));
    await addRenterNoteToVisit(db.trx, visit(), booking);
    expect(db.writes).toHaveLength(0);
  });

  test('the office card says approval does not hold it, and claims no visit yet', () => {
    const ex = renter();
    expect(renterCardExtraction('caller_not_authorized', { renterBooking: true }, ex).meta.call_summary).toMatch(/approval does not hold the booking\. Once the visit is on the schedule, .*property manager.*Renter with a dead animal smell\./);
    expect(renterCardExtraction('caller_not_authorized', {}, ex)).toBe(ex);
    expect(renterCardExtraction('commercial_requires_quote', { renterBooking: true }, ex)).toBe(ex);
  });
});

describe('an earlier pass left a card open', () => {
  const run = async (item) => {
    const calls = [];
    const conn = (table) => {
      const q = {
        where: (...w) => { calls.push([table, 'where', ...w]); return q; }, whereIn: (column) => { calls.push([table, 'whereIn', column]); return q; },
        select: () => q, update: async ({ updated_at: _at, ...patch }) => { calls.push([table, 'update', patch]); },
      };
      return q;
    };
    await settleRenterCard(conn, item, 'tok-1');
    return calls;
  };
  const card = (summary, severity = 'advisory') => ({ call_log_id: 'c1', reason_code: 'caller_not_authorized', severity, summary });
  const own = [
    ['triage_items', 'where', { call_log_id: 'c1', reason_code: 'caller_not_authorized' }],
    ['call_log', 'where', { id: 'c1', processing_token: 'tok-1' }],
    ['triage_items', 'whereIn', 'status'], ['triage_items', 'whereIn', 'call_log_id'],
  ];
  const { call_summary: lead } = renterCardExtraction('caller_not_authorized', { renterBooking: true }, renter()).meta;

  test('booked: the open card turns advisory with the new text, only while this pass owns the call; its status stays', async () => {
    const calls = await run(card(lead));
    expect(calls).toEqual(expect.arrayContaining(own));
    expect(calls.at(-1)).toEqual(['triage_items', 'update', { severity: 'advisory', summary: lead }]);
    expect(calls).toHaveLength(own.length + 1);
  });
  test('held after all: only the advisory card this ruling left open turns blocking again', async () => {
    const calls = await run(card('My landlord said no.', 'blocking'));
    expect(calls).toEqual(expect.arrayContaining([
      ...own,
      ['triage_items', 'where', { severity: 'advisory' }],
      ['triage_items', 'where', 'summary', 'like', expect.stringMatching(/^The renter agreed this time with staff.*%$/)],
    ]));
    expect(calls.at(-1)).toEqual(['triage_items', 'update', { severity: 'blocking', summary: 'My landlord said no.' }]);
  });
  test('any other card is left alone', async () => {
    expect(await run(card('A realtor called.'))).toEqual([]);
    expect(await run({ ...card('x', 'blocking'), reason_code: 'address_unverified' })).toEqual([]);
    expect(await run(null)).toEqual([]);
  });
});

// processRecording is one large closure, so its wiring is pinned from the source, as the
// family-member and WDO-arranger suites do.
describe('processor wiring', () => {
  const source = fs.readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
  const count = (text) => source.split(text).length - 1;
  test('both live verdicts read the staff fact; the approved one marks the booking', () => {
    expect(count('staffOnCall: staffOnCall(call),')).toBe(2);
    expect(source).toMatch(/\.ignore\(\);\s+await settleRenterCard\(trx, item, procToken\);/);
    expect(count('extraction: renterCardExtraction(f, routingResult, v2Extraction)')).toBe(3);
    expect(source).toMatch(/insert\(card\)[^;]*\.ignore\(\);\s+await settleRenterCard\(db, card, procToken\);/);
    expect(source).toMatch(/insert\(triageItem\)[^;]*\.ignore\(\);\s+await settleRenterCard\(db, triageItem, procToken\);/);
    expect(count('renterBooking: v2RenterBooking } = routingResult);')).toBe(1);
  });
  test('the audits judge the call with the same facts as the live decision', () => {
    const { buildFailOpenRoutingContext } = require('../services/call-recording-processor');
    const call = { direction: 'inbound', answered_by: 'human', transcription: TALK, created_at: '2026-12-24T15:00:00-05:00' };
    const { options } = buildFailOpenRoutingContext({ call, customer: null, contactPhone: '+19415550100', failOpenEnabled: false, gates: { isEnabled: (name) => name === 'callAgentCommitTrustedLabels' } });
    expect(route(renter(), { staffOnCall: undefined, transcript: undefined, callStartedAt: undefined, transcriptLabelsTrusted: undefined, callDirection: undefined, ...options })).toMatchObject({ allowed: true, renterBooking: true });
    expect(buildFailOpenRoutingContext({ call: { ...call, answered_by: null }, customer: null, contactPhone: '+19415550100', failOpenEnabled: false, gates: { isEnabled: () => false } }).options.staffOnCall).toBeUndefined();
  });
  test('a new visit leads its notes with it; reused, attached and idempotent visits get it too', () => {
    expect(source).toMatch(/notes: \[[^\]]*?renterVisitNote\(v2RenterBooking\),\s+'Booked via phone call\.'/);
    expect(count('primaryRow = await noteFeeOnStaffVisit(trx, await addRenterNoteToVisit(trx, await appendExcludedAccessNoteOnReusedRow(trx, primaryRow,')).toBe(1);
    expect(count('await addRenterNoteToVisit(trx, stamped, {')).toBe(1);
    expect(count('return addRenterNoteToVisit(trx, await appendExcludedAccessNoteOnReusedRow(trx, existingByKey,')).toBe(1);
  });
  test('every existing-visit write names its call', () => {
    expect(count('addRenterNoteToVisit(trx, ')).toBe(3);
    expect(source.match(/\{ renterBooking: v2RenterBooking, callId: call\.id/g)).toHaveLength(3);
  });
  test('the office screen looks for the words the card really starts with', () => {
    const screen = fs.readFileSync(require.resolve('../../client/src/pages/admin/TriageInboxTabV2.jsx'), 'utf8');
    const [, start] = screen.match(/RENTER_CARD_START = "([^"]+)"/);
    expect(renterCardExtraction('caller_not_authorized', { renterBooking: true }, renter()).meta.call_summary.startsWith(start)).toBe(true);
  });
  test('the contract is versioned', () => {
    expect(V2_DECISION_VERSIONS.indexOf('v2-1.55.0')).toBe(V2_DECISION_VERSIONS.indexOf('v2-1.54.0') + 1);
  });
});
