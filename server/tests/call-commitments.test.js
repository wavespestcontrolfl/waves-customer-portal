// Pure behaviour of the commitments extractor: identity, deterministic
// seeds from the V2 extraction, transcript grounding of model output, and
// evidence anchoring to diarized segments. Fixtures are fictitious.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const {
  COMMITMENT_KINDS,
  commitmentKey,
  deriveCommitmentsFromExtraction,
  groundModelCommitments,
  anchorEvidence,
  buildCommitmentsPrompt,
  MODEL_OUTPUT_SCHEMA,
  MIN_MODEL_CONFIDENCE,
} = require('../services/call-commitments');

const TRANSCRIPT = [
  'Agent: Thanks for calling Waves, this is the office.',
  "Caller: Hi, I've got ants in the kitchen and I'd like a price.",
  "Agent: Sure, I'll email you an estimate this afternoon.",
  "Caller: Great, and I'll text you a couple of photos of the ant trail.",
  'Agent: Perfect, someone will call you back tomorrow morning to book it.',
  'Agent: And I will send the WDO paperwork over tonight.',
].join('\n');

const SEGMENTS = [
  { index: 0, speaker: 'A', start_ms: 0, end_ms: 2200, text: 'Thanks for calling Waves, this is the office.' },
  { index: 1, speaker: 'B', start_ms: 2300, end_ms: 6100, text: "Hi, I've got ants in the kitchen and I'd like a price." },
  { index: 2, speaker: 'A', start_ms: 6200, end_ms: 9800, text: "Sure, I'll email you an estimate this afternoon." },
  { index: 3, speaker: 'B', start_ms: 9900, end_ms: 13500, text: "Great, and I'll text you a couple of photos of the ant trail." },
  { index: 4, speaker: 'A', start_ms: 13600, end_ms: 17900, text: 'Perfect, someone will call you back tomorrow morning to book it.' },
];

describe('commitmentKey', () => {
  test('enumerated kinds key on party:kind so a reprocess upserts', () => {
    expect(commitmentKey({ party: 'waves', kind: 'send_estimate', description: 'Send the estimate' })).toBe('waves:send_estimate');
    expect(commitmentKey({ party: 'waves', kind: 'send_estimate', description: 'Email the quote tonight' })).toBe('waves:send_estimate');
    expect(commitmentKey({ party: 'customer', kind: 'send_photos', description: 'x' })).toBe('customer:send_photos');
  });
  test('free-form kinds key on a stopword-free slug of the description', () => {
    const a = commitmentKey({ party: 'waves', kind: 'other', description: 'We will leave the gate code with the technician' });
    const b = commitmentKey({ party: 'waves', kind: 'other', description: 'We will leave the gate code with the technician.' });
    expect(a).toBe(b);
    expect(a).toMatch(/^waves:other:/);
  });
  test('repeatable kinds keep one row per distinct promise; singular kinds do not', () => {
    const report = commitmentKey({ party: 'waves', kind: 'send_paperwork', description: 'Send the WDO report' });
    const forms = commitmentKey({ party: 'waves', kind: 'send_paperwork', description: 'Send the termite treatment paperwork' });
    expect(report).not.toBe(forms);
    expect(report).toMatch(/^waves:send_paperwork:/);
    const info1 = commitmentKey({ party: 'customer', kind: 'provide_info', description: 'Text the gate code' });
    const info2 = commitmentKey({ party: 'customer', kind: 'provide_info', description: 'Send the HOA contact' });
    expect(info1).not.toBe(info2);
    // Two estimate promises are the same obligation.
    expect(commitmentKey({ party: 'waves', kind: 'send_estimate', description: 'Email the quote' }))
      .toBe(commitmentKey({ party: 'waves', kind: 'send_estimate', description: 'Send an estimate tonight' }));
  });
  test('a repeatable promise keys on its verbatim quote, so a paraphrased description on reprocess is the same row (codex gh-r15 P2)', () => {
    const quote = { quote: 'I will send you the inspection report tonight', speaker: 'agent' };
    const a = commitmentKey({ party: 'waves', kind: 'send_report', description: 'Send the inspection report', evidence: [quote] });
    const b = commitmentKey({ party: 'waves', kind: 'send_report', description: 'Email the inspection findings', evidence: [{ ...quote, quote: 'I WILL send you the inspection report tonight.' }] });
    expect(a).toBe(b);
    expect(a).toMatch(/^waves:send_report:q[0-9a-f]{12}$/);
    const other = commitmentKey({ party: 'waves', kind: 'send_report', description: 'Send the inspection report', evidence: [{ quote: 'and the treatment plan goes out Friday', speaker: 'agent' }] });
    expect(other).not.toBe(a);
  });
  test('one quoted link promise for two current visits has two stable keys', () => {
    const common = { party: 'waves', kind: 'send_reschedule_link', description: 'Text both links',
      evidence: [{ quote: 'I will text you both reschedule links', speaker: 'agent' }] };
    const first = { ...common, subject: { visit_date: '2026-09-20', service: 'Pest Service', address: '123 Main St',
      date_claims: [{ binding: 'appointment', month: 9, day: 20, quote: 'September 20' }, { binding: 'delivery', weekday: 1, quote: 'Monday' }] } };
    const second = { ...common, subject: { visit_date: '2026-09-27', service: 'Pest Service', address: '123 Main St',
      date_claims: [{ binding: 'appointment', month: 9, day: 27, quote: 'September 27' }] } };
    expect(commitmentKey(first)).not.toBe(commitmentKey(second));
    expect(commitmentKey(first)).toMatch(/^waves:send_reschedule_link:q[0-9a-f]{12}:s[0-9a-f]{12}$/);
    expect(commitmentKey({ ...first, description: 'Email two links', subject: { ...first.subject, service: 'pest service', address: '123 MAIN ST',
      date_claims: [...first.subject.date_claims].reverse().concat(first.subject.date_claims[0], { binding: 'requested', month: 10, day: 1, quote: 'October 1' }) } })).toBe(commitmentKey(first));
  });
  test('a richer claim for the same full visit date does not mint a new key', () => {
    const base = { party: 'waves', kind: 'send_reschedule_link', description: 'Send link',
      evidence: [{ quote: 'I will send your reschedule link', speaker: 'agent' }] };
    const partial = { ...base, subject: { visit_date: '2030-09-20', service: 'Pest Service', address: '123 Main St',
      date_claims: [{ binding: 'appointment', month: 9, day: 20, quote: 'September 20' }] } };
    const full = { ...base, subject: { ...partial.subject, date_claims: [
      { binding: 'appointment', year: 2030, month: 9, day: 20, quote: 'September 20, 2030' },
    ] } };
    expect(commitmentKey(full)).toBe(commitmentKey(partial));
    expect(commitmentKey({ ...full, subject: { ...full.subject, visit_date: null } })).toBe(commitmentKey(partial));
  });
  test('a human key keeps its :h suffix even for a very long description', () => {
    const { REPEATABLE_KINDS } = require('../services/call-commitments');
    expect(REPEATABLE_KINDS.has('provide_info')).toBe(true);
    const longWord = 'x'.repeat(300);
    const base = commitmentKey({ party: 'customer', kind: 'provide_info', description: longWord });
    expect(base.length).toBeLessThanOrEqual(160);
    // The human variant reserves room for the suffix (checked here through
    // the same construction addHumanCommitment uses).
    const suffix = ':h' + require('crypto').createHash('sha1').update(longWord).digest('hex').slice(0, 6);
    const key = `${base.slice(0, 160 - suffix.length)}${suffix}`;
    expect(key.length).toBe(160);
    expect(key.endsWith(suffix)).toBe(true);
    expect(key).not.toBe(base);
  });

  test('unknown kinds and parties are coerced, never thrown', () => {
    expect(commitmentKey({ party: 'martian', kind: 'teleport', description: 'beam up' })).toMatch(/^waves:other:/);
  });
});

describe('deriveCommitmentsFromExtraction (V2 seeds)', () => {
  // The transcript the fixture's quotes came from: a seed needs its quote in
  // the claimed speaker's turn (codex gh-r15 P1).
  const transcript = [
    'Caller: Hi, I have ants in the kitchen and wanted a price.',
    "Agent: I'll get you a written estimate tonight, it is about a hundred forty nine.",
    'Caller: Thursday at ten works. Call me back tomorrow at nine.',
    'Agent: Sure, someone will call you back tomorrow at nine.',
    'Agent: We come back around the twentieth for the follow-up.',
  ].join('\n');
  const derive = (args) => deriveCommitmentsFromExtraction({ transcript, ...args });
  const v2 = {
    service_request: { quote_promised: true, quoted_price_usd: 149 },
    scheduling: {
      status: 'confirmed',
      confirmed_start_at: '2026-09-03T10:00:00-04:00',
      callback_window_start: '2026-09-02T09:00:00-04:00',
      follow_up_mentioned: true,
      follow_up_start_at: '2026-09-20T09:00:00-04:00',
    },
    caller: { preferred_contact_method: 'email' },
    confidence: { overall: 0.82, scheduling_window: 0.7 },
    evidence: [
      { field_path: '/service_request/quote_promised', quote: "I'll get you a written estimate tonight", speaker: 'agent', transcript_offset_ms: null },
      { field_path: '/service_request/quoted_price_usd', quote: 'about a hundred forty nine', speaker: 'agent', transcript_offset_ms: null },
      { field_path: '/scheduling/confirmed_start_at', quote: 'Thursday at ten works', speaker: 'caller', transcript_offset_ms: null },
      { field_path: '/scheduling/callback_window_start', quote: 'call me back tomorrow at nine', speaker: 'caller', transcript_offset_ms: null },
      { field_path: '/scheduling/callback_window_start', quote: 'someone will call you back tomorrow at nine', speaker: 'agent', transcript_offset_ms: null },
      { field_path: '/scheduling/follow_up_start_at', quote: 'we come back around the twentieth', speaker: 'agent', transcript_offset_ms: null },
    ],
  };

  test('quote_promised → send_estimate with the pinned price evidence and the caller\'s channel', () => {
    const items = derive({ v2 });
    const est = items.find((i) => i.kind === 'send_estimate');
    expect(est).toMatchObject({ party: 'waves', channel: 'email', confidence: 0.82, origin: 'v2:service_request.quote_promised' });
    expect(est.evidence).toEqual([
      expect.objectContaining({ quote: "I'll get you a written estimate tonight", speaker: 'agent' }),
      expect.objectContaining({ quote: 'about a hundred forty nine', speaker: 'agent' }),
    ]);
  });

  test('a spoken price alone never seeds send_estimate — the promise itself needs a pinned quote (codex #3738 gh-r7 P1)', () => {
    const priceOnly = { ...v2, evidence: v2.evidence.filter((e) => e.field_path !== '/service_request/quote_promised') };
    expect(derive({ v2: priceOnly }).find((i) => i.kind === 'send_estimate')).toBeUndefined();
  });

  test('a callback window → callback with a STATED due time; follow_up_mentioned → technician_follow_up; a confirmed slot alone seeds NO confirmation promise', () => {
    const items = derive({ v2 });
    // A booked slot proves the booking, not a promise to text later — the
    // pipeline sends its own confirmation; an explicit promise needs the
    // model pass and verbatim evidence.
    expect(items.map((i) => i.kind).sort()).toEqual(['callback', 'send_estimate', 'technician_follow_up']);
    const cb = items.find((i) => i.kind === 'callback');
    expect(cb.due_at).toBe(new Date('2026-09-02T09:00:00-04:00').toISOString());
    expect(cb.due_basis).toBe('stated');
    const fu = items.find((i) => i.kind === 'technician_follow_up');
    expect(fu.due_basis).toBe('stated');
  });

  test('a TIME-ONLY callback window (the persisted schema shape) is pinned to the ET date of the call, rolling to the next day when that time had already passed', () => {
    const timeOnly = { ...v2, scheduling: { ...v2.scheduling, callback_window_start: '09:00' } };
    const at = (start) => derive({ v2: timeOnly, callStartedAt: start }).find((i) => i.kind === 'callback');
    // Called at eight in the morning: nine this morning.
    // The TIME was stated, the date is derived: due_basis says so (codex gh-r15 P2).
    expect(at('2026-09-02T08:00:00-04:00')).toMatchObject({ due_at: new Date('2026-09-02T09:00:00-04:00').toISOString(), due_basis: 'suggested' });
    // Called at three in the afternoon: nine tomorrow.
    expect(at('2026-09-02T15:00:00-04:00')).toMatchObject({ due_at: new Date('2026-09-03T09:00:00-04:00').toISOString(), due_basis: 'suggested' });
    // No call start to pin the time to: the promise is still recorded, with
    // no invented instant — the implicit deadline applies.
    const unpinned = derive({ v2: timeOnly }).find((i) => i.kind === 'callback');
    expect(unpinned).toMatchObject({ due_at: null, due_basis: null, origin: 'v2:scheduling.callback_window_start' });
    expect(unpinned.description).toContain('asked for 09:00');
  });

  test('a callback time in the old offset form (rows before schema 1.27.0) reads as the same ET wall clock', () => {
    const at = (value, start) => derive({ v2: { ...v2, scheduling: { ...v2.scheduling, callback_window_start: value } }, callStartedAt: start }).find((i) => i.kind === 'callback');
    const nine = new Date('2026-09-02T09:00:00-04:00').toISOString();
    expect(at('09:00:00-04:00', '2026-09-02T08:00:00-04:00')).toMatchObject({ due_at: nine, due_basis: 'suggested' });
    // The season slipped (-05:00 in September): the spoken hour still stands.
    expect(at('09:00:00-05:00', '2026-09-02T08:00:00-04:00')).toMatchObject({ due_at: nine, due_basis: 'suggested' });
    expect(at('09:00:00', '2026-09-02T08:00:00-04:00')).toMatchObject({ due_at: nine, due_basis: 'suggested' });
    // Every Eastern spelling the old format allowed: -04, -0400, -04:00 (codex #6215 r7 P2).
    for (const zone of ['-04', '-05', '-0400', '-0500']) expect(at(`09:00:00${zone}`, '2026-09-02T08:00:00-04:00')).toMatchObject({ due_at: nine, due_basis: 'suggested' });
    // A UTC time is not a bare ET wall clock: no invented instant.
    expect(at('09:00:00Z', '2026-09-02T08:00:00-04:00')).toMatchObject({ due_at: null, due_basis: null });
  });

  // codex #6215 r1 P1: the deadline is the latest bound the caller gave.
  describe('callback window end', () => {
    const cbFor = (start, end, callStart = '2026-09-02T08:00:00-04:00') => derive({
      v2: { ...v2, scheduling: { ...v2.scheduling, callback_window_start: start, callback_window_end: end } },
      callStartedAt: callStart,
    }).find((i) => i.kind === 'callback');
    const et = (wall) => new Date(`${wall}-04:00`).toISOString();

    test('"between nine and eleven" is due at eleven, not nine', () => {
      const cb = cbFor('09:00', '11:00');
      expect(cb).toMatchObject({ due_at: et('2026-09-02T11:00:00'), due_basis: 'suggested', origin: 'v2:scheduling.callback_window_start' });
      expect(cb.description).toContain('asked for 09:00 to 11:00');
    });

    test('a call made inside the window is still due at its end today', () => {
      expect(cbFor('09:00', '11:00', '2026-09-02T10:00:00-04:00').due_at).toBe(et('2026-09-02T11:00:00'));
    });

    test('a window already over when the call started is due at its end tomorrow', () => {
      expect(cbFor('09:00', '11:00', '2026-09-02T15:00:00-04:00').due_at).toBe(et('2026-09-03T11:00:00'));
    });

    test('a dated start with a bare-time end is due at that end on the start\'s day', () => {
      expect(cbFor('2026-09-04T09:00', '11:00')).toMatchObject({ due_at: et('2026-09-04T11:00:00'), due_basis: 'stated' });
    });

    test('a dated end is taken as written', () => {
      expect(cbFor('2026-09-04T09:00', '2026-09-04T11:30')).toMatchObject({ due_at: et('2026-09-04T11:30:00'), due_basis: 'stated' });
    });

    test('"before four" has no start: the promise is recorded and due at four', () => {
      const cb = cbFor(null, '16:00');
      expect(cb).toMatchObject({ due_at: et('2026-09-02T16:00:00'), due_basis: 'suggested', origin: 'v2:scheduling.callback_window_end' });
      expect(cb.description).toContain('asked by 16:00');
    });

    test('a date that does not exist gives no due time, never a rolled-forward day (codex #6215 r2 P2)', () => {
      expect(cbFor('2026-02-30T14:00', null)).toMatchObject({ due_at: null, due_basis: null });
      expect(cbFor('2026-13-40T14:00', null)).toMatchObject({ due_at: null, due_basis: null });
      expect(cbFor('2026-02-30T09:00', '11:00')).toMatchObject({ due_at: null, due_basis: null });
      // A real date still reads.
      expect(cbFor('2028-02-29T14:00', null).due_at).toBe(new Date('2028-02-29T14:00:00-05:00').toISOString());
    });

    test('fractional seconds on an offset-free dated time are still the ET wall clock', () => {
      expect(cbFor('2026-09-04T14:00:00.000', null).due_at).toBe(et('2026-09-04T14:00:00'));
      expect(cbFor('2026-09-04T09:00', '2026-09-04T11:30:00.5').due_at).toBe(et('2026-09-04T11:30:00'));
    });

    test('a dated time with a Z or a non-Eastern offset gets no due time (codex #6215 r3 P1)', () => {
      for (const value of ['2026-09-04T14:00Z', '2026-09-04T14:00:00Z', '2026-09-04T14:00:00+02:00', '2026-09-04T14:00:00-07:00']) {
        expect(cbFor(value, null)).toMatchObject({ due_at: null, due_basis: null });
      }
      // An Eastern offset of either season is the wall clock it spells.
      expect(cbFor('2026-09-04T14:00:00-05:00', null).due_at).toBe(et('2026-09-04T14:00:00'));
    });

    test('an Eastern clock that does not exist or happens twice gets no due time (codex #6215 r3 P2)', () => {
      expect(cbFor('2026-03-08T02:30', null, '2026-03-06T09:00:00-05:00')).toMatchObject({ due_at: null, due_basis: null });
      expect(cbFor('2026-11-01T01:30', null, '2026-10-30T09:00:00-04:00')).toMatchObject({ due_at: null, due_basis: null });
      expect(cbFor('2026-11-01T09:30', null, '2026-10-30T09:00:00-04:00').due_at).toBe(new Date('2026-11-01T09:30:00-05:00').toISOString());
      // An offset does not make a missing clock real (r6 P2).
      expect(cbFor('2026-03-08T02:30:00-05:00', null, '2026-03-06T09:00:00-05:00')).toMatchObject({ due_at: null });
      expect(cbFor('2026-03-08T02:30:00-04:00', null, '2026-03-06T09:00:00-05:00')).toMatchObject({ due_at: null });
      // A written offset names which 1:30 it is: the instant stands (r5 P2).
      expect(cbFor('2026-11-01T01:30:00-04:00', null, '2026-10-30T09:00:00-04:00').due_at).toBe(new Date('2026-11-01T01:30:00-04:00').toISOString());
      expect(cbFor('2026-11-01T01:30:00-05:00', null, '2026-10-30T09:00:00-04:00').due_at).toBe(new Date('2026-11-01T01:30:00-05:00').toISOString());
    });

    test('a bare end beside a dated start gets the same DST checks; the start then stands (codex #6215 r4 P2)', () => {
      expect(cbFor('2026-03-08T01:00', '02:30', '2026-03-06T09:00:00-05:00').due_at).toBe(new Date('2026-03-08T01:00:00-05:00').toISOString());
      expect(cbFor('2026-11-01T00:30', '01:30', '2026-10-30T09:00:00-04:00').due_at).toBe(new Date('2026-11-01T00:30:00-04:00').toISOString());
    });

    test('an unreadable end falls back to the start', () => {
      expect(cbFor('09:00', '11:00:00Z')).toMatchObject({ due_at: et('2026-09-02T09:00:00'), due_basis: 'suggested' });
    });
  });

  test('a callback datetime with no offset (the form the model writes when a day was named) is that ET wall clock', () => {
    const named = { ...v2, scheduling: { ...v2.scheduling, callback_window_start: '2026-09-04T14:00' } };
    const cb = derive({ v2: named, callStartedAt: '2026-09-02T08:00:00-04:00' }).find((i) => i.kind === 'callback');
    expect(cb).toMatchObject({ due_at: new Date('2026-09-04T14:00:00-04:00').toISOString(), due_basis: 'stated' });
  });

  test('a callback the caller asked for is a promise only once the agent accepted it: caller-only evidence seeds nothing, and so does the disposition alone (codex gh-r17 P1)', () => {
    const callerOnly = { ...v2, evidence: v2.evidence.filter((e) => !(e.field_path === '/scheduling/callback_window_start' && e.speaker === 'agent')) };
    expect(derive({ v2: callerOnly }).find((i) => i.kind === 'callback')).toBeUndefined();
    const dispositionOnly = { scheduling: {}, service_request: {}, recommended_disposition: 'callback_task_created', evidence: [{ field_path: '/scheduling/callback_window_start', quote: 'call me back tomorrow at nine', speaker: 'caller', transcript_offset_ms: null }] };
    expect(derive({ v2: dispositionOnly })).toEqual([]);
    // The agent's acceptance carries it (and is the evidence).
    const cb = derive({ v2 }).find((i) => i.kind === 'callback');
    expect(cb.evidence.some((e) => e.speaker === 'agent')).toBe(true);
  });

  test('nothing is seeded from an empty or non-committal extraction', () => {
    expect(derive({ v2: null, v1: null })).toEqual([]);
    expect(derive({ v2: { scheduling: { status: 'requested' }, service_request: {} } })).toEqual([]);
  });

  test('only V2 seeds: the derivation takes no V1 or disposition input, and unknown keys are ignored', () => {
    expect(derive({ v2: null, v1: { quote_promised: true }, disposition: 'callback_task_created' })).toEqual([]);
    expect(derive({ v2: { scheduling: {} } })).toEqual([]);
  });

  test('a seed needs its quote in the transcript, in the claimed speaker\'s turn; an agent-owned field needs an agent quote (codex gh-r15 P1)', () => {
    // Hallucinated quote: schema-valid, nonempty evidence, not in the words.
    const hallucinated = { ...v2, evidence: [{ field_path: '/service_request/quote_promised', quote: 'I will mail you a formal proposal', speaker: 'agent', transcript_offset_ms: null }] };
    expect(derive({ v2: hallucinated }).find((i) => i.kind === 'send_estimate')).toBeUndefined();
    // A caller line attributed to the agent-owned promise field: not grounded.
    const misattributed = { ...v2, evidence: [{ field_path: '/service_request/quote_promised', quote: 'Thursday at ten works', speaker: 'agent', transcript_offset_ms: null }] };
    expect(derive({ v2: misattributed }).find((i) => i.kind === 'send_estimate')).toBeUndefined();
    // The same caller line claimed as the CALLER's: found, but the promise field still needs an agent quote.
    const callerOnly = { ...v2, evidence: [{ field_path: '/service_request/quote_promised', quote: 'Thursday at ten works', speaker: 'caller', transcript_offset_ms: null }] };
    expect(derive({ v2: callerOnly }).find((i) => i.kind === 'send_estimate')).toBeUndefined();
    // No transcript at all: nothing can be grounded, nothing is seeded.
    expect(deriveCommitmentsFromExtraction({ v2 })).toEqual([]);
    // Unlabelled transcript: flat match, the claimed speaker is taken as is.
    expect(deriveCommitmentsFromExtraction({ v2, transcript: transcript.replace(/^(Agent|Caller): /gm, '') }).map((i) => i.kind).sort()).toEqual(['callback', 'send_estimate', 'technician_follow_up']);
  });

  test('a V2 flag with no pinned transcript quote is not seeded — the model pass must ground it', () => {
    expect(derive({ v2: { ...v2, evidence: [] } })).toEqual([]);
    expect(derive({ v2: { scheduling: {}, recommended_disposition: 'callback_task_created', evidence: [] } })).toEqual([]);
  });
});

describe('groundModelCommitments', () => {
  test('keeps commitments whose quotes are verbatim in the transcript and drops the rest', () => {
    const out = groundModelCommitments([
      { party: 'waves', kind: 'send_estimate', description: 'Email an estimate', confidence: 0.9, evidence: [{ quote: "I'll email you an estimate this afternoon", speaker: 'agent' }] },
      { party: 'customer', kind: 'send_photos', description: 'Text photos', confidence: 0.8, evidence: [{ quote: 'I will send you the photos by carrier pigeon', speaker: 'caller' }] },
      { party: 'waves', kind: 'callback', description: 'Call back tomorrow', confidence: 0.3, evidence: [{ quote: 'someone will call you back tomorrow morning', speaker: 'agent' }] },
    ], TRANSCRIPT);
    expect(out.kept.map((k) => k.kind)).toEqual(['send_estimate']);
    expect(out.droppedUngrounded).toBe(1);
    expect(out.droppedLowConfidence).toBe(1);
    expect(MIN_MODEL_CONFIDENCE).toBeGreaterThan(0.3);
  });

  test('a verbatim affirmation from the right speaker does not ground a promise — the quote must express the action (codex gh-r11 P1)', () => {
    const transcript = 'Agent: Can I send you an estimate tonight?\nCaller: Yes.\nCaller: Sure, I will text you the photos of the ants tonight.';
    const out = groundModelCommitments([
      { party: 'customer', kind: 'make_payment', description: 'Pay the invoice', confidence: 0.9, evidence: [{ quote: 'Yes.', speaker: 'caller' }] },
      { party: 'customer', kind: 'send_photos', description: 'Text photos of the ants', confidence: 0.9, evidence: [{ quote: 'I will text you the photos of the ants tonight', speaker: 'caller' }] },
    ], transcript);
    expect(out.kept.map((k) => k.kind)).toEqual(['send_photos']);
    expect(out.droppedUngrounded).toBe(1);
  });

  test('a quote proves a party only from that party\'s speaker turn: a caller line cannot ground a Waves promise, an agent line cannot ground a customer one', () => {
    const out = groundModelCommitments([
      // The caller's own words, filed by the model as a Waves obligation.
      { party: 'waves', kind: 'other', description: 'Text photos', confidence: 0.9, evidence: [{ quote: "I'll text you a couple of photos", speaker: 'agent' }] },
      // The agent's promise, filed as the customer's.
      { party: 'customer', kind: 'other', description: 'Email an estimate', confidence: 0.9, evidence: [{ quote: "I'll email you an estimate this afternoon", speaker: 'caller' }] },
      // Right party, wrong model speaker tag: the turn decides, the tag is corrected.
      { party: 'waves', kind: 'callback', description: 'Call back', confidence: 0.9, evidence: [{ quote: 'someone will call you back tomorrow morning', speaker: 'caller' }] },
    ], TRANSCRIPT);
    expect(out.kept.map((k) => k.kind)).toEqual(['callback']);
    expect(out.kept[0].evidence[0].speaker).toBe('agent');
    expect(out.droppedUngrounded).toBe(2);
  });

  test('a transcript with no speaker labels falls back to flat grounding', () => {
    const flat = TRANSCRIPT.replace(/^(Agent|Caller): /gm, '');
    const out = groundModelCommitments([
      { party: 'waves', kind: 'send_estimate', description: 'Email an estimate', confidence: 0.9, evidence: [{ quote: "I'll email you an estimate this afternoon", speaker: 'agent' }] },
    ], flat);
    expect(out.kept).toHaveLength(1);
    expect(out.kept[0].evidence[0].speaker).toBe('agent');
  });

  test('grounding is case- and punctuation-insensitive but never fuzzy on words', () => {
    const out = groundModelCommitments([
      { party: 'customer', kind: 'send_photos', description: 'Text photos', confidence: 0.8, evidence: [{ quote: "i'll TEXT you a couple of photos", speaker: 'caller' }] },
      { party: 'customer', kind: 'send_photos', description: 'Text photos', confidence: 0.8, evidence: [{ quote: "i'll text you several photos", speaker: 'caller' }] },
    ], TRANSCRIPT);
    expect(out.kept).toHaveLength(1);
    expect(out.droppedUngrounded).toBe(1);
  });

  test('a naive model due_at is read as Eastern, never UTC', () => {
    const out = groundModelCommitments([
      { party: 'waves', kind: 'callback', description: 'Call back at nine', confidence: 0.8, due_at: '2026-09-02T09:00:00', evidence: [{ quote: 'someone will call you back tomorrow morning', speaker: 'agent' }] },
    ], TRANSCRIPT);
    // 9 am EDT is 13:00Z.
    expect(out.kept[0].due_at).toBe('2026-09-02T13:00:00.000Z');
    expect(out.kept[0].due_basis).toBe('stated');
  });

  test('an AI time with an Eastern offset of either season is the wall clock it spells; other offsets are instants (#5081 follow-up)', () => {
    const say = (due_at) => groundModelCommitments([
      { party: 'waves', kind: 'callback', description: 'Call back at three', confidence: 0.8, due_at, evidence: [{ quote: 'someone will call you back tomorrow morning', speaker: 'agent' }] },
    ], TRANSCRIPT).kept[0].due_at;
    // July is EDT: 3 PM is 19:00Z. "-05:00" is the model's season slip —
    // still 3 PM, never 4 PM. Seconds ride along.
    expect(say('2026-07-10T15:00:00-04:00')).toBe('2026-07-10T19:00:00.000Z');
    expect(say('2026-07-10T15:00:00-05:00')).toBe('2026-07-10T19:00:00.000Z');
    expect(say('2026-07-10T15:00:30-0500')).toBe('2026-07-10T19:00:30.000Z');
    // Fractional seconds never fall through to UTC parsing (pre-push audit P1).
    expect(say('2026-07-10T15:00:00.000-04:00')).toBe('2026-07-10T19:00:00.000Z');
    expect(say('2026-07-10T15:00:00.123456-05:00')).toBe('2026-07-10T19:00:00.000Z');
    expect(say('2026-07-10T15:00')).toBe('2026-07-10T19:00:00.000Z');
    // January is EST: the same rule the other way round.
    expect(say('2026-01-10T15:00:00-04:00')).toBe('2026-01-10T20:00:00.000Z');
    // The fall-back night repeats 1:00–2:00: both offsets are valid there
    // and name different instants — each is kept as written (codex #5139 r2 P1).
    expect(say('2026-11-01T01:30:00-04:00')).toBe('2026-11-01T05:30:00.000Z');
    expect(say('2026-11-01T01:30:00-05:00')).toBe('2026-11-01T06:30:00.000Z');
    // A UTC or other offset is a real instant.
    expect(say('2026-07-10T20:00:00Z')).toBe('2026-07-10T20:00:00.000Z');
    expect(say('2026-07-10T15:00:00-07:00')).toBe('2026-07-10T22:00:00.000Z');
  });

  test('a nonempty due_at the parser rejects is not a stated deadline: kept, counted, and its wording rides in due_text (codex gh-r12 P2)', () => {
    const out = groundModelCommitments([
      { party: 'waves', kind: 'callback', description: 'Call back tomorrow morning', confidence: 0.8, due_at: 'tomorrow-ish', evidence: [{ quote: 'someone will call you back tomorrow morning', speaker: 'agent' }] },
    ], 'Agent: someone will call you back tomorrow morning.');
    expect(out.kept).toHaveLength(1);
    expect(out.kept[0].due_at).toBeNull();
    expect(out.kept[0].due_basis).toBeNull();
    expect(out.kept[0].due_text).toBe('tomorrow-ish');
    expect(out.malformedDueAt).toBe(1);
  });

  test('an unknown channel or kind is coerced; a stated due_at is kept as ISO', () => {
    const out = groundModelCommitments([
      { party: 'waves', kind: 'send_paperwork', channel: 'fax', description: 'Send WDO paperwork', confidence: 0.7, due_at: '2026-09-02T09:00:00-04:00', evidence: [{ quote: 'I will send the WDO paperwork over tonight', speaker: 'agent' }] },
    ], TRANSCRIPT);
    expect(out.kept[0]).toMatchObject({ channel: 'unknown', kind: 'send_paperwork', due_basis: 'stated' });
    expect(out.kept[0].due_at).toBe(new Date('2026-09-02T09:00:00-04:00').toISOString());
  });
});

describe('anchorEvidence', () => {
  test('pins a quote to the diarized segment (index + timestamps) that contains it', () => {
    const [e] = anchorEvidence([{ quote: "I'll email you an estimate this afternoon", speaker: 'agent' }], { segments: SEGMENTS, transcript: TRANSCRIPT });
    expect(e).toMatchObject({ matched: true, segment_index: 2, start_ms: 6200, end_ms: 9800, speaker: 'agent' });
  });
  test('falls back to a character offset in the flat transcript when there are no segments', () => {
    const [e] = anchorEvidence([{ quote: 'call you back tomorrow morning', speaker: 'agent' }], { segments: null, transcript: TRANSCRIPT });
    expect(e.matched).toBe(true);
    expect(e.segment_index).toBeUndefined();
    expect(TRANSCRIPT.slice(e.char_offset, e.char_offset + 30).toLowerCase()).toBe('call you back tomorrow morning');
  });
  test('a quote the transcript does not contain is kept as UNMATCHED, never relocated', () => {
    const [e] = anchorEvidence([{ quote: 'we guarantee it for a year', speaker: 'agent' }], { segments: SEGMENTS, transcript: TRANSCRIPT });
    expect(e).toEqual({ quote: 'we guarantee it for a year', speaker: 'agent', matched: false });
  });
  test('empty quotes and unknown speakers are handled', () => {
    expect(anchorEvidence([{ quote: '', speaker: 'agent' }, null, { quote: 'ants', speaker: 'narrator' }], { transcript: TRANSCRIPT }))
      .toEqual([{ quote: 'ants', speaker: null, matched: true, char_offset: expect.any(Number) }]);
  });
});

describe('kindBelongsToParty — a kind belongs to one party', () => {
  const { kindBelongsToParty } = require('../services/call-commitments');
  test('waves kinds are waves-only, customer kinds customer-only, other is both, unknown is neither', () => {
    expect(kindBelongsToParty('waves', 'send_estimate')).toBe(true);
    expect(kindBelongsToParty('customer', 'send_estimate')).toBe(false);
    expect(kindBelongsToParty('customer', 'send_photos')).toBe(true);
    expect(kindBelongsToParty('waves', 'send_photos')).toBe(false);
    expect(kindBelongsToParty('waves', 'other')).toBe(true);
    expect(kindBelongsToParty('customer', 'other')).toBe(true);
    expect(kindBelongsToParty('martian', 'other')).toBe(false);
  });
  test('model output with a mismatched pairing is dropped, not re-labelled', () => {
    const out = groundModelCommitments([
      { party: 'customer', kind: 'send_estimate', description: 'x', confidence: 0.9, evidence: [{ quote: 'this is the office', speaker: 'agent' }] },
    ], TRANSCRIPT);
    expect(out.kept).toEqual([]);
    expect(out.droppedMismatched).toBe(1);
  });
});

describe('parseDueAt — office-entered times are Eastern', () => {
  const { parseDueAt } = require('../services/call-commitments');
  test('a naive datetime-local string is pinned to ET, not to the server\'s UTC clock', () => {
    // 1 pm Eastern on 2026-09-05 (EDT, UTC-4) is 17:00Z.
    expect(parseDueAt('2026-09-05T13:00').toISOString()).toBe('2026-09-05T17:00:00.000Z');
    // Winter: EST, UTC-5.
    expect(parseDueAt('2026-12-05T13:00').toISOString()).toBe('2026-12-05T18:00:00.000Z');
  });
  test('an ISO instant with an offset is taken as-is; empty is null; garbage is NaN', () => {
    expect(parseDueAt('2026-09-05T17:00:00.000Z').toISOString()).toBe('2026-09-05T17:00:00.000Z');
    expect(parseDueAt('2026-09-05T13:00:00-04:00').toISOString()).toBe('2026-09-05T17:00:00.000Z');
    expect(parseDueAt('')).toBeNull();
    expect(parseDueAt(null)).toBeNull();
    expect(Number.isNaN(parseDueAt('next tuesday'))).toBe(true);
  });
});

describe('model contract', () => {
  test('the prompt forbids inference and demands verbatim quotes; it never carries a phone number', () => {
    const prompt = buildCommitmentsPrompt({ transcript: TRANSCRIPT, callStartedAt: '2026-09-01T14:00:00Z' });
    expect(prompt).toMatch(/Only list what was actually SAID/);
    expect(prompt).toMatch(/VERBATIM quote/);
    expect(prompt).toContain(TRANSCRIPT);
  });
  test('the output schema pins the kinds the table CHECK-constrains', () => {
    expect(MODEL_OUTPUT_SCHEMA.properties.commitments.items.properties.kind.enum).toEqual(COMMITMENT_KINDS);
    const migration = require('../models/migrations/20260909000092_reschedule_link_promises');
    expect(new Set(migration.COMMITMENT_KINDS)).toEqual(new Set(COMMITMENT_KINDS));
  });
  test('the prompt and schema request a complete date-claim list and delivery timing type', () => {
    const prompt = buildCommitmentsPrompt({ transcript: 'Agent: I will send the link tomorrow.', callStartedAt: '2026-09-01T14:00:00Z' });
    expect(prompt).toMatch(/date_claims is a COMPLETE list/);
    expect(prompt).toMatch(/deadline.*ONLY when the agent explicitly promises/);
    const props = MODEL_OUTPUT_SCHEMA.properties.commitments.items.properties;
    expect(props.due_type.enum).toEqual(['floor', 'deadline', null]);
    expect(props.subject.required || []).not.toContain('date_claims');
    expect(props.subject.additionalProperties).toBe(false);
    expect(props.subject.properties.identity_unresolved).toBeUndefined();
    expect(props.subject.properties.identity_unresolved_reason).toBeUndefined();
    expect(props.subject.properties.identity_claims).toBeUndefined();
    expect(props.subject.properties.date_claims.items.properties.binding.enum).toEqual(['appointment', 'requested', 'delivery', 'unresolved']);
  });
});

describe('structured reschedule-link dates and delivery timing', () => {
  const transcript = [
    'Caller: My September 20 appointment needs to move to Friday.',
    'Agent: I will text the reschedule link tomorrow at nine, before I call on Friday.',
  ].join('\n');
  const base = {
    party: 'waves', kind: 'send_reschedule_link', description: 'Text the reschedule link', confidence: 0.9,
    evidence: [{ quote: 'I will text the reschedule link tomorrow at nine', speaker: 'agent' }],
    due_at: '2026-09-14T09:00:00-04:00', due_text: 'tomorrow at nine', due_type: 'floor',
  };
  test('persists proven appointment and ET-relative delivery components', () => {
    const spoken = 'Caller: My September 20 appointment.\nAgent: I will text the reschedule link tomorrow at 9am.';
    const claims = [
      { binding: 'appointment', quote: 'September 20', month: 9, day: 20 },
      { binding: 'delivery', quote: 'tomorrow', year: 2026, month: 9, day: 14 },
    ];
    const out = groundModelCommitments([{ ...base, evidence: [{ quote: 'I will text the reschedule link tomorrow at 9am', speaker: 'agent' }], subject: { date_claims: claims } }], spoken, new Date('2026-09-14T02:00:00Z'));
    expect(out.kept[0].subject.date_claims).toEqual(claims);
    expect(groundModelCommitments([{ ...base, evidence: [{ quote: 'I will text the reschedule link tomorrow at 9am', speaker: 'agent' }], subject: { date_claims: [] } }], spoken).kept[0].subject.date_claims).toBeNull();
    const generic = 'Agent: I will text you a reschedule link for that appointment.';
    const simple = { ...base, evidence: [{ quote: generic.slice(7), speaker: 'agent' }], subject: { date_claims: [] } };
    expect(groundModelCommitments([{ ...simple, due_at: null, due_type: null }], generic).kept[0].subject.date_claims).toEqual([]);
    expect(groundModelCommitments([simple], generic).kept[0].subject.date_claims).toBeNull();
    const appointmentOnly = `Caller: My September 20 appointment.\n${generic}`;
    const appointmentClaims = [{ binding: 'appointment', quote: 'September 20', month: 9, day: 20 }];
    expect(groundModelCommitments([{ ...simple, due_at: null, due_type: null,
      subject: { date_claims: appointmentClaims } }], appointmentOnly).kept[0].subject.date_claims).toEqual(appointmentClaims);
    expect(groundModelCommitments([{ ...simple, subject: { date_claims: appointmentClaims } }], appointmentOnly).kept[0].subject.date_claims).toBeNull();
  });
  test.each([
    { due_at: '2026-09-14T09:00:00-04:00', due_type: 'deadline' },
    { due_at: '2026-09-13T09:00:00-04:00', due_type: 'floor' },
    { due_at: null, due_type: null },
  ])('extraction parks a delivery date with unproved timing: %j', timing => {
    const quote = 'I will text the reschedule link tomorrow morning';
    const item = { ...base, ...timing, evidence: [{ quote, speaker: 'agent' }], subject: { date_claims: [
      { binding: 'delivery', quote: 'tomorrow morning', year: 2026, month: 9, day: 14 },
    ] } };
    expect(groundModelCommitments([item], `Agent: ${quote}.`, new Date('2026-09-14T02:00:00Z')).kept[0].subject.date_claims).toBeNull();
  });
  test('a bare delivery day cannot ground a model-invented late clock', () => {
    const quote = 'I will text the reschedule link tomorrow';
    const item = { ...base, due_at: '2026-09-14T23:59:00-04:00', due_text: 'tomorrow',
      evidence: [{ quote, speaker: 'agent' }], subject: { date_claims: [
        { binding: 'delivery', quote: 'tomorrow', year: 2026, month: 9, day: 14 },
      ] } };
    const out = groundModelCommitments([item], `Agent: ${quote}.`, new Date('2026-09-14T02:00:00Z'));
    expect(out.kept).toHaveLength(1);
    expect(out.kept[0].subject.date_claims).toBeNull();
  });
  test('a newly extracted by-date needs an explicit deadline type', () => {
    const quote = 'I will text the reschedule link by tomorrow at 9am';
    const claims = [{ binding: 'delivery', quote: 'tomorrow', year: 2026, month: 9, day: 14 }];
    const make = (dueType) => ({ ...base, due_type: dueType, evidence: [{ quote, speaker: 'agent' }],
      subject: { date_claims: claims } });
    const spoken = `Agent: ${quote}.`;
    const reference = new Date('2026-09-14T02:00:00Z');
    for (const dueType of [undefined, null, 'floor']) {
      expect(groundModelCommitments([make(dueType)], spoken, reference).kept[0].subject.date_claims).toBeNull();
    }
    expect(groundModelCommitments([make('deadline')], spoken, reference).kept[0].subject.date_claims).toEqual(claims);
  });
  test('an unresolved callback date invalidates the complete list while preserving the promise', () => {
    const item = { ...base, subject: { date_claims: [
      { binding: 'appointment', quote: 'My September 20 appointment needs to move to Friday', month: 9, day: 20 },
      { binding: 'requested', quote: 'move to Friday', weekday: 5 },
      { binding: 'delivery', quote: 'I will text the reschedule link tomorrow at nine', year: 2026, month: 9, day: 14 },
      { binding: 'unresolved', quote: 'before I call on Friday', weekday: 5 },
    ] } };
    const out = groundModelCommitments([item], transcript);
    expect(out.kept).toHaveLength(1);
    expect(out.kept[0].subject.date_claims).toBeNull();
    expect(out.kept[0]).toMatchObject({ due_type: 'floor', due_basis: 'stated', due_at: '2026-09-14T13:00:00.000Z' });
    const row = require('../services/call-commitments').toRow('call', out.kept[0], { generation: 4 });
    expect(row.due_type).toBe('floor');
    expect(JSON.parse(row.subject).date_claims).toBeNull();
  });
  test('an explicit empty list cannot hide dates spoken in the transcript', () => {
    const empty = groundModelCommitments([{ ...base, subject: { date_claims: [] } }], transcript).kept[0];
    const missing = groundModelCommitments([{ ...base, subject: { visit_date: '2026-09-20' } }], transcript).kept[0];
    const ungrounded = groundModelCommitments([{ ...base, subject: { date_claims: [
      { binding: 'appointment', quote: 'my October 21 appointment', month: 10, day: 21 },
    ] } }], transcript).kept[0];
    expect(empty.subject.date_claims).toBeNull();
    expect(missing.subject.date_claims).toBeNull();
    expect(ungrounded.subject.date_claims).toBeNull();
  });
  test('unproved model visit fields cannot become identity when date coverage fails', () => {
    const spoken = 'Caller: I am out next Tuesday.\nAgent: I will text you a reschedule link for that appointment.';
    const quote = 'I will text you a reschedule link for that appointment';
    const model = { ...base, evidence: [{ quote, speaker: 'agent' }], subject: {
      visit_date: '2026-09-15', service: 'Pest Service', date_claims: [{ binding: 'appointment', weekday: 2, quote: 'Tuesday' }],
    } };
    const first = groundModelCommitments([model], spoken, new Date('2026-09-14T14:00:00Z')).kept[0];
    const second = groundModelCommitments([{ ...model, subject: { ...model.subject, visit_date: '2026-09-16', service: 'Lawn Service' } }], spoken,
      new Date('2026-09-14T14:00:00Z')).kept[0];
    expect(first.subject).toMatchObject({ date_claims: null, identity_unresolved: true,
      identity_unresolved_reason: 'incomplete_extraction', identity_claims: [] });
    expect(commitmentKey(first)).toBe(commitmentKey(second));
  });
  test('invalid calendar components or fabricated weekdays invalidate the whole list', () => {
    const quote = 'My September 20 appointment needs to move to Friday';
    for (const claim of [
      { binding: 'appointment', quote, month: 13, day: 20 },
      { binding: 'appointment', quote, year: 2026, month: 2, day: 30 },
      { binding: 'appointment', quote, year: 2026, month: 9, day: 20, weekday: 1 },
    ]) {
      const item = groundModelCommitments([{ ...base, subject: { date_claims: [claim] } }], transcript).kept[0];
      expect(item.subject.date_claims).toBeNull();
    }
  });
  test('only a valid explicit deadline survives; missing or invalid due_at has no timing type', () => {
    const deadline = groundModelCommitments([{ ...base, due_type: 'deadline', due_text: 'by tomorrow at nine', subject: { date_claims: [] } }], transcript).kept[0];
    expect(deadline.due_type).toBe('deadline');
    expect(groundModelCommitments([{ ...base, due_type: 'deadline', due_at: 'tomorrow-ish' }], transcript).kept[0].due_type).toBeNull();
    expect(groundModelCommitments([{ ...base, due_type: 'deadline', due_at: null }], transcript).kept[0].due_type).toBeNull();
    expect(groundModelCommitments([{ ...base, due_type: undefined }], transcript).kept[0].due_type).toBeNull();
  });
});

describe('reschedule-link upsert identity across quote-only rows', () => {
  const { upsertCommitments } = require('../services/call-commitments');
  const quote = 'I will text both reschedule links';
  const item = (visitDate) => ({ party: 'waves', kind: 'send_reschedule_link', description: 'Text a reschedule link',
    evidence: [{ quote, speaker: 'agent' }], subject: { visit_date: visitDate, date_claims: [
      { binding: 'appointment', year: 2026, month: 9, day: Number(visitDate.slice(-2)), quote: `the ${visitDate} visit` },
    ] } });
  const write = async (oldSubject, items = [item('2026-09-20'), item('2026-09-27')]) => {
    const oldRows = oldSubject === undefined ? [] : (Array.isArray(oldSubject) ? oldSubject : [
      { commitment_key: commitmentKey({ ...item('2026-09-20'), subject: null }), subject: oldSubject },
    ]);
    const raw = jest.fn(async (sql) => ({ rows: String(sql).includes('INSERT INTO call_commitments') ? [{ id: 'row' }] : [] }));
    const trx = Object.assign(jest.fn((table) => {
      if (table !== 'call_commitments') throw new Error(`unexpected table ${table}`);
      return { where: () => ({ whereRaw: () => ({ orderBy: () => ({ forUpdate: () => ({ select: async () => oldRows }) }) }) }) };
    }), { raw });
    const activation = jest.spyOn(require('../services/reschedule-link-promises'), 'recordLiveActivation').mockResolvedValue();
    try {
      const result = await upsertCommitments({ transaction: async (fn) => fn(trx) }, 'call', items);
      const insertCalls = raw.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO call_commitments'));
      return { result, inserts: insertCalls.map(([, values]) => values), insertSql: insertCalls[0]?.[0] };
    } finally { activation.mockRestore(); }
  };
  test('two visits with one promise quote insert separately and a matching legacy row keeps its key', async () => {
    const fresh = await write(undefined);
    expect(fresh.result.written).toBe(2);
    expect(new Set(fresh.inserts.map((values) => values[1])).size).toBe(2);
    const legacy = await write({ visit_date: '2026-09-20' });
    expect(legacy.result.written).toBe(2);
    expect(legacy.inserts[0][1]).toBe(commitmentKey({ ...item('2026-09-20'), subject: null }));
    expect(legacy.inserts[1][1]).toBe(commitmentKey(item('2026-09-27')));
    expect(JSON.parse(legacy.inserts[1].at(-1)).date_claims).toHaveLength(1);
  });
  test('an unidentifiable legacy row leaves all new obligations visible but parked', async () => {
    const ambiguous = await write(null);
    expect(ambiguous.result.written).toBe(2);
    expect(new Set(ambiguous.inserts.map((values) => values[1])).size).toBe(2);
    for (const values of ambiguous.inserts) expect(JSON.parse(values.at(-1)).date_claims).toBeNull();
    const distinct = await write({ visit_date: '2026-10-04' });
    for (const values of distinct.inserts) expect(JSON.parse(values.at(-1)).date_claims).toHaveLength(1);
  });
  test('a dismissed row keeps its conflict identity when reprocessed with a richer equivalent date claim', async () => {
    const partial = item('2026-09-20');
    partial.subject.date_claims = [{ binding: 'appointment', month: 9, day: 20, quote: 'September 20' }];
    const richer = item('2026-09-20');
    const first = await write(undefined, [partial]);
    const reprocessed = await write(undefined, [richer]);
    expect(reprocessed.inserts[0][1]).toBe(first.inserts[0][1]);
    // The same-key ON CONFLICT path cannot clear a human dismissal or
    // replace its reviewed subject; those fields are guarded in SQL.
    expect(reprocessed.insertSql).toMatch(/subject = CASE WHEN call_commitments\.human_state IS NULL/);
    expect(reprocessed.insertSql).not.toMatch(/status = EXCLUDED\.status/);
  });
  test('adding spoken service and address reuses a dismissed subject-suffixed key', async () => {
    const prior = item('2026-09-20');
    const richer = { ...prior, subject: { ...prior.subject, service: 'Pest Service', address: '123 Main St' } };
    expect(commitmentKey(richer)).not.toBe(commitmentKey(prior));
    const oldRows = [{ commitment_key: commitmentKey(prior), subject: prior.subject, status: 'dismissed', human_state: 'dismissed' }];
    const reprocessed = await write(oldRows, [richer]);
    expect(reprocessed.inserts[0][1]).toBe(oldRows[0].commitment_key);
    expect(reprocessed.insertSql).toMatch(/subject = CASE WHEN call_commitments\.human_state IS NULL/);
    expect(reprocessed.insertSql).not.toMatch(/status = EXCLUDED\.status/);
  });
  test('different partial appointment days do not borrow a dismissed same-service key', async () => {
    const prior = { ...item('2026-09-20'), subject: { service: 'Pest Service',
      date_claims: [{ binding: 'appointment', month: 9, day: 20, quote: 'September 20' }] } };
    const next = { ...prior, subject: { service: 'Pest Service',
      date_claims: [{ binding: 'appointment', month: 9, day: 27, quote: 'September 27' }] } };
    const oldRows = [{ commitment_key: commitmentKey(prior), subject: prior.subject, status: 'dismissed', human_state: 'dismissed' }];
    const result = await write(oldRows, [next]);
    expect(result.inserts[0][1]).toBe(commitmentKey(next));
    expect(result.inserts[0][1]).not.toBe(oldRows[0].commitment_key);
    expect(JSON.parse(result.inserts[0].at(-1)).date_claims).toEqual(next.subject.date_claims);
  });
  test('missing an old partial appointment component parks instead of aliasing', async () => {
    const prior = { ...item('2026-09-20'), subject: { service: 'Pest Service',
      date_claims: [{ binding: 'appointment', month: 9, day: 20, quote: 'September 20' }] } };
    const lessSpecific = { ...prior, subject: { service: 'Pest Service',
      date_claims: [{ binding: 'appointment', month: 9, quote: 'September' }] } };
    const oldRows = [{ commitment_key: commitmentKey(prior), subject: prior.subject, status: 'dismissed', human_state: 'dismissed' }];
    const result = await write(oldRows, [lessSpecific]);
    expect(result.inserts[0][1]).not.toBe(oldRows[0].commitment_key);
    expect(JSON.parse(result.inserts[0].at(-1))).toMatchObject({ date_claims: null, identity_unresolved: true });
  });
  test('an exact existing subject key wins even when another prior row overlaps it', async () => {
    const sparse = item('2026-09-20');
    const richer = { ...sparse, subject: { ...sparse.subject, service: 'Pest Service' } };
    const oldRows = [
      { commitment_key: commitmentKey(sparse), subject: sparse.subject },
      { commitment_key: commitmentKey(richer), subject: richer.subject, status: 'dismissed', human_state: 'dismissed' },
    ];
    const result = await write(oldRows, [richer]);
    expect(result.inserts[0][1]).toBe(commitmentKey(richer));
    expect(JSON.parse(result.inserts[0].at(-1)).date_claims).toHaveLength(1);
  });
  test('one sparse old subject matching two new same-date visits parks both', async () => {
    const prior = item('2026-09-20');
    const pest = { ...prior, subject: { ...prior.subject, service: 'Pest Service' } };
    const lawn = { ...prior, subject: { ...prior.subject, service: 'Lawn Service' } };
    const oldRows = [{ commitment_key: commitmentKey(prior), subject: prior.subject }];
    const result = await write(oldRows, [pest, lawn]);
    expect(result.result.written).toBe(2);
    expect(new Set(result.inserts.map((values) => values[1])).size).toBe(2);
    for (const values of result.inserts) expect(JSON.parse(values.at(-1))).toMatchObject({ date_claims: null, identity_unresolved: true,
      identity_unresolved_reason: 'reconciliation_ambiguity' });
    const secondPassRows = oldRows.concat(result.inserts.map((values) => ({ commitment_key: values[1], subject: JSON.parse(values.at(-1)) })));
    const second = await write(secondPassRows, [pest, lawn]);
    for (const values of second.inserts) expect(JSON.parse(values.at(-1))).toMatchObject({ date_claims: null, identity_unresolved: true,
      identity_unresolved_reason: 'reconciliation_ambiguity' });
  });
  test('an internally parked alias remains parked when a later extraction adds optional detail', async () => {
    const prior = item('2026-09-20');
    const enriched = { ...prior, subject: { ...prior.subject, service: 'Pest Service' } };
    const oldRows = [{ commitment_key: commitmentKey(prior), subject: { ...prior.subject, date_claims: null, identity_unresolved: true } }];
    const second = await write(oldRows, [enriched]);
    expect(second.inserts[0][1]).toBe(oldRows[0].commitment_key);
    expect(JSON.parse(second.inserts[0].at(-1))).toMatchObject({ date_claims: null, identity_unresolved: true,
      identity_unresolved_reason: 'reconciliation_ambiguity' });
  });
  test('a generic missing claim list is not an identity marker and can be completed on reprocess', async () => {
    const prior = item('2026-09-20');
    const oldRows = [{ commitment_key: commitmentKey(prior), subject: { ...prior.subject, date_claims: null } }];
    const second = await write(oldRows, [prior]);
    expect(JSON.parse(second.inserts[0].at(-1)).date_claims).toHaveLength(1);
    expect(JSON.parse(second.inserts[0].at(-1)).identity_unresolved).toBeUndefined();
  });
  test('a normalized date-free extraction with missing claims recovers when a later pass proves the explicit empty list', async () => {
    const transcript = 'Agent: I will text you a reschedule link for that appointment.';
    const promise = { party: 'waves', kind: 'send_reschedule_link', description: 'Text the reschedule link', confidence: 0.9,
      evidence: [{ quote: 'I will text you a reschedule link for that appointment', speaker: 'agent' }], due_at: null, due_type: null };
    const missing = groundModelCommitments([{ ...promise, subject: null }], transcript).kept[0];
    const corrected = groundModelCommitments([{ ...promise, subject: { date_claims: [] } }], transcript).kept[0];
    expect(missing.subject).toMatchObject({ date_claims: null, identity_unresolved: true,
      identity_unresolved_reason: 'incomplete_extraction' });
    expect(corrected.subject).toMatchObject({ date_claims: [] });
    const first = await write(undefined, [missing]);
    const stored = [{ commitment_key: first.inserts[0][1], subject: JSON.parse(first.inserts[0].at(-1)) }];
    const second = await write(stored, [corrected]);
    const recovered = JSON.parse(second.inserts[0].at(-1));
    expect(second.inserts[0][1]).toBe(stored[0].commitment_key);
    expect(recovered.date_claims).toEqual([]);
    expect(recovered.identity_unresolved).toBeUndefined();
    expect(recovered.identity_unresolved_reason).toBeUndefined();
  });
  test('two independently proved partial visits keep distinct parked identities across generations', async () => {
    const transcript = [
      'Caller: My Tuesday appointment.',
      'Caller: My Wednesday appointment.',
      'Agent: I will text you a reschedule link for that appointment.',
    ].join('\n');
    const promise = { party: 'waves', kind: 'send_reschedule_link', description: 'Text a reschedule link', confidence: 0.9,
      evidence: [{ quote: 'I will text you a reschedule link for that appointment', speaker: 'agent' }], due_at: null, due_type: null };
    const modelItems = [2, 3].map((weekday) => ({ ...promise, subject: { date_claims: [
      { binding: 'appointment', weekday, quote: weekday === 2 ? 'Tuesday' : 'Wednesday' },
    ] } }));
    const grounded = groundModelCommitments(modelItems, transcript, new Date('2026-09-14T14:00:00Z')).kept;
    expect(grounded).toHaveLength(2);
    expect(new Set(grounded.map(commitmentKey)).size).toBe(2);
    for (const entry of grounded) {
      expect(entry.subject).toMatchObject({ date_claims: null, identity_unresolved: true,
        identity_unresolved_reason: 'incomplete_extraction' });
      expect(entry.subject.identity_claims).toHaveLength(1);
    }
    const first = await write(undefined, grounded);
    expect(first.result.written).toBe(2);
    const stored = first.inserts.map((values) => ({ commitment_key: values[1], subject: JSON.parse(values.at(-1)) }));
    const second = await write(stored, grounded);
    expect(second.result.written).toBe(2);
    expect(second.inserts.map((values) => values[1])).toEqual(first.inserts.map((values) => values[1]));
    for (const values of second.inserts) expect(JSON.parse(values.at(-1))).toMatchObject({ date_claims: null, identity_unresolved: true });
    const dismissed = [{ ...stored[0], status: 'dismissed', human_state: 'dismissed' }];
    const terminal = await write(dismissed, grounded);
    expect(terminal.inserts[0][1]).toBe(dismissed[0].commitment_key);
    expect(terminal.inserts[1][1]).not.toBe(dismissed[0].commitment_key);
    expect(terminal.insertSql).toMatch(/subject = CASE WHEN call_commitments\.human_state IS NULL/);
    expect(terminal.insertSql).not.toMatch(/status = EXCLUDED\.status/);
  });
  test('a proved partial identity stays parked when a later full-date extraction aliases its key', async () => {
    const promise = { party: 'waves', kind: 'send_reschedule_link', description: 'Text the link',
      evidence: [{ quote: 'I will text your reschedule link', speaker: 'agent' }] };
    const priorSubject = { date_claims: null, identity_unresolved: true,
      identity_claims: [{ binding: 'appointment', weekday: 2, quote: 'Tuesday' }] };
    const newer = { ...promise, subject: { visit_date: '2026-09-15',
      date_claims: [{ binding: 'appointment', year: 2026, month: 9, day: 15, weekday: 2, quote: 'Tuesday September 15' }] } };
    const oldRows = [{ commitment_key: commitmentKey({ ...promise, subject: priorSubject }), subject: priorSubject }];
    const result = await write(oldRows, [newer]);
    expect(result.inserts[0][1]).toBe(oldRows[0].commitment_key);
    expect(JSON.parse(result.inserts[0].at(-1))).toMatchObject({ date_claims: null, identity_unresolved: true,
      identity_claims: priorSubject.identity_claims });
  });
});

describe('row conversion and drop counters (codex gh-r9 P2)', () => {
  const { toRow, groundModelCommitments } = require('../services/call-commitments');
  test('a relative due_text with no due_at rides in the persisted description; a stated instant makes it redundant', () => {
    const base = { party: 'waves', kind: 'send_estimate', description: 'Send the caller an estimate', channel: 'email', evidence: [] };
    expect(toRow('c', { ...base, due_text: 'later today', due_at: null }, { generation: 1 }).description).toBe('Send the caller an estimate (later today)');
    expect(toRow('c', { ...base, due_text: 'tomorrow at nine', due_at: '2026-09-03T13:00:00Z' }, { generation: 1 }).description).toBe('Send the caller an estimate');
  });
  test('a party/kind mismatch is counted among the drops', () => {
    const out = groundModelCommitments([{ party: 'customer', kind: 'send_estimate', description: 'x', confidence: 0.9, evidence: [{ quote: 'hello there', speaker: 'caller' }] }], 'Caller: hello there');
    expect(out.kept).toEqual([]);
    expect(out.droppedMismatched).toBe(1);
  });
});

describe('a historical replay never records a reschedule-link promise (Codex #6346 r4 P1)', () => {
  const { recordCallCommitments } = require('../services/call-commitments');
  const transcript = 'Agent: I will text you a link to reschedule your visit, thanks for calling Waves today.';
  const answer = JSON.stringify({ commitments: [{ party: 'waves', kind: 'send_reschedule_link', description: 'Text a reschedule link', channel: 'sms', due_text: null, due_at: null, confidence: 0.9, evidence: [{ quote: 'I will text you a link to reschedule your visit', speaker: 'agent' }] }] });
  const setup = () => {
    const raw = jest.fn(async () => ({ rows: [{ id: 'row' }], rowCount: 1 }));
    const trx = Object.assign(jest.fn(() => ({ where: () => ({ forShare: () => ({ first: async () => ({ id: 'c' }) }) }) })), { raw });
    return { trx, conn: { transaction: async (fn) => fn(trx) }, modelClient: { messages: { create: jest.fn(async () => ({ content: [{ type: 'text', text: answer }] })) } } };
  };
  const call = { id: 'c', created_at: new Date().toISOString(), transcript_structured: null };
  // Whether the promise reached the commitments write at all.
  const reachedWrite = (trx) => trx.mock.calls.some(([table]) => table === 'call_commitments');
  test('historicalReplay omits it and reports the count', async () => {
    const { trx, conn, modelClient } = setup();
    const out = await recordCallCommitments({ conn, call, transcript, procToken: 'tok', modelClient, historicalReplay: true });
    expect(out.model).toBe(1);
    expect(out.omittedLinkPromises).toBe(1);
    expect(reachedWrite(trx)).toBe(false);
  });
  test('a live pass records it as before', async () => {
    const { trx, conn, modelClient } = setup();
    const out = await recordCallCommitments({ conn, call, transcript, procToken: 'tok', modelClient });
    expect(out.omittedLinkPromises).toBe(0);
    expect(reachedWrite(trx)).toBe(true);
  });
});

describe('recordCallCommitments keeps the deterministic seeds when the model leg fails (codex gh-r8 P1)', () => {
  const { recordCallCommitments } = require('../services/call-commitments');
  test('a rejected provider call is reported, and the seeds are still upserted', async () => {
    const raw = jest.fn(async () => ({ rows: [{ id: 'row' }], rowCount: 1 }));
    const trx = Object.assign(jest.fn(() => ({ where: () => ({ forShare: () => ({ first: async () => ({ id: 'c' }) }) }) })), { raw });
    const conn = { transaction: async (fn) => fn(trx) };
    const v2 = {
      service_request: { quote_promised: true },
      caller: { preferred_contact_method: 'email' },
      confidence: { overall: 0.8 },
      evidence: [{ field_path: '/service_request/quote_promised', quote: 'I will email you an estimate', speaker: 'agent', transcript_offset_ms: null }],
    };
    const modelClient = { messages: { create: jest.fn(async () => { throw new Error('provider timeout'); }) } };
    const out = await recordCallCommitments({ conn, call: { id: 'c', created_at: new Date().toISOString(), transcript_structured: null }, transcript: 'Agent: I will email you an estimate this afternoon, thank you for calling us today.', v2, procToken: 'tok', modelClient });
    expect(out.error).toBeUndefined();
    expect(out.seeds).toBe(1);
    expect(out.skipped).toBe('model_failed');
    // Provider text never leaves the adapter; the reason codes of both legs do.
    expect(out.modelError).toBe('all_providers_failed (anthropic:error, openai:no_key)');
    expect(raw).toHaveBeenCalled();
    // upsertCommitments now takes the shared per-call advisory lock (its own
    // trx.raw call) before the ownership-fence read, ahead of the INSERT —
    // see call-commitments.js's own doc comment and reschedule-link-promises.js's
    // module comment for why (codex #4293 P1, lock-order inversion fix).
    // The INSERT is no longer necessarily the first raw call; find it
    // instead of assuming its position.
    expect(raw.mock.calls.some((call) => String(call[0]).includes('INSERT INTO call_commitments'))).toBe(true);
    const [sql, bindings] = raw.mock.calls.find((call) => String(call[0]).includes('INSERT INTO call_commitments'));
    expect(sql).toContain('due_type');
    expect(sql.match(/\?/g)).toHaveLength(bindings.length);
  });
});

describe('recordCallCommitments fixes the promised-link activation boundary atomically with the commitment write (codex #4293 P2 r4)', () => {
  const { recordCallCommitments } = require('../services/call-commitments');
  const { gates } = require('../config/feature-gates');
  // The fake connections below model the boundary write only; the callback-card
  // preparation that follows a commitment write has its own suites.
  beforeEach(() => { jest.spyOn(require('../services/callback-cards'), 'prepareCallbackCards').mockResolvedValue(0); });
  afterEach(() => { jest.restoreAllMocks(); });

  // upsertCommitments now calls recordLiveActivation FIRST INSIDE its own
  // write transaction (not ahead of it), so the boundary write and the
  // commitment row share one trx — the mock has to answer both call_log
  // (the ownership fence) and system_settings (persistedActivationBoundary's
  // read, insert-if-absent, re-read) on the SAME object conn.transaction
  // hands back, exactly like a real knex transaction would.
  function fakeConn(systemSettings) {
    // rows[0].now backs persistedActivationBoundary's `await conn.raw('SELECT
    // now() ...')` — the transaction-clock read this boundary now persists
    // instead of a JS `new Date()` (codex #4293 P1).
    const raw = jest.fn(async () => ({ rows: [{ id: 'row', now: new Date() }], rowCount: 1 }));
    function trx(table) {
      if (table === 'call_log') return { where: () => ({ forShare: () => ({ first: async () => ({ id: 'c' }) }) }) };
      if (table !== 'system_settings') throw new Error(`unexpected table: ${table}`);
      let key;
      const b = {
        where: (eq) => { key = eq.key; return b; },
        first: async () => (systemSettings[key] !== undefined ? { value: systemSettings[key] } : null),
        insert: (data) => ({ onConflict: () => ({ ignore: async () => {
          if (!(data.key in systemSettings)) systemSettings[data.key] = data.value;
          return 1;
        } }) }),
      };
      return b;
    }
    trx.raw = raw;
    const conn = Object.assign(jest.fn(trx), { transaction: async (fn) => fn(trx) });
    return conn;
  }

  // Simulates a transient system_settings failure: the boundary read/write
  // throws once, then behaves normally — used to prove the commitment row
  // never commits un-boundaried (codex #4293 P2 r4).
  function fakeConnWithTransientFailure(systemSettings) {
    const raw = jest.fn(async () => ({ rows: [{ id: 'row', now: new Date() }], rowCount: 1 }));
    let calls = 0;
    function trx(table) {
      if (table === 'call_log') return { where: () => ({ forShare: () => ({ first: async () => ({ id: 'c' }) }) }) };
      if (table !== 'system_settings') throw new Error(`unexpected table: ${table}`);
      calls += 1;
      if (calls === 1) throw new Error('connection terminated unexpectedly');
      let key;
      const b = {
        where: (eq) => { key = eq.key; return b; },
        first: async () => (systemSettings[key] !== undefined ? { value: systemSettings[key] } : null),
        insert: (data) => ({ onConflict: () => ({ ignore: async () => {
          if (!(data.key in systemSettings)) systemSettings[data.key] = data.value;
          return 1;
        } }) }),
      };
      return b;
    }
    trx.raw = raw;
    const conn = Object.assign(jest.fn(trx), { transaction: async (fn) => fn(trx) });
    return conn;
  }

  const v2 = {
    service_request: { quote_promised: true },
    caller: { preferred_contact_method: 'email' },
    confidence: { overall: 0.8 },
    evidence: [{ field_path: '/service_request/quote_promised', quote: 'I will email you an estimate', speaker: 'agent', transcript_offset_ms: null }],
  };
  const modelClient = { messages: { create: jest.fn(async () => { throw new Error('provider timeout'); }) } };
  const run = (conn) => recordCallCommitments({ conn, call: { id: 'c', created_at: new Date().toISOString(), transcript_structured: null },
    transcript: 'Agent: I will email you an estimate this afternoon, thank you for calling us today.', v2, procToken: 'tok', modelClient });

  test('gate live, nothing persisted: the boundary is on record by the time this write returns, not deferred to a later sweep', async () => {
    const priorGate = process.env.GATE_RESCHEDULE_LINK_ON_PROMISE, priorEnv = process.env.RESCHEDULE_LINK_PROMISE_ACTIVATED_AT;
    const priorCommitments = gates.callCommitments;
    try {
      gates.callCommitments = true;
      process.env.GATE_RESCHEDULE_LINK_ON_PROMISE = 'true';
      delete process.env.RESCHEDULE_LINK_PROMISE_ACTIVATED_AT;
      const systemSettings = {};
      const out = await run(fakeConn(systemSettings));
      expect(out.error).toBeUndefined();
      expect(systemSettings.reschedule_link_promise_activated_at).toBeDefined();
    } finally {
      if (priorGate === undefined) delete process.env.GATE_RESCHEDULE_LINK_ON_PROMISE; else process.env.GATE_RESCHEDULE_LINK_ON_PROMISE = priorGate;
      if (priorEnv === undefined) delete process.env.RESCHEDULE_LINK_PROMISE_ACTIVATED_AT; else process.env.RESCHEDULE_LINK_PROMISE_ACTIVATED_AT = priorEnv;
      gates.callCommitments = priorCommitments;
    }
  });

  test('gate off (or shadow): the write proceeds exactly as before and system_settings is never touched', async () => {
    const priorGate = process.env.GATE_RESCHEDULE_LINK_ON_PROMISE, priorCommitments = gates.callCommitments;
    try {
      delete process.env.GATE_RESCHEDULE_LINK_ON_PROMISE;
      gates.callCommitments = true;
      const systemSettings = {};
      const out = await run(fakeConn(systemSettings));
      expect(out.error).toBeUndefined();
      expect(out.seeds).toBe(1);
      expect(systemSettings.reschedule_link_promise_activated_at).toBeUndefined();
    } finally {
      if (priorGate === undefined) delete process.env.GATE_RESCHEDULE_LINK_ON_PROMISE; else process.env.GATE_RESCHEDULE_LINK_ON_PROMISE = priorGate;
      gates.callCommitments = priorCommitments;
    }
  });

  test('gate live, a transient system_settings failure: the commitment row does not commit un-boundaried', async () => {
    // Reproduces the P2 finding directly: with the boundary write and the
    // commitment upsert sharing one transaction, a transient failure on the
    // FIRST must roll the SECOND back too — never leave the commitment
    // committed while the boundary is still unset (which a later healthy
    // sweep would then fix at a LATER instant and cancel this legitimate
    // live promise as pre_activation, silently).
    const priorGate = process.env.GATE_RESCHEDULE_LINK_ON_PROMISE, priorEnv = process.env.RESCHEDULE_LINK_PROMISE_ACTIVATED_AT;
    const priorCommitments = gates.callCommitments;
    try {
      gates.callCommitments = true;
      process.env.GATE_RESCHEDULE_LINK_ON_PROMISE = 'true';
      delete process.env.RESCHEDULE_LINK_PROMISE_ACTIVATED_AT;
      const systemSettings = {};
      const out = await run(fakeConnWithTransientFailure(systemSettings));
      // The failure surfaces — it is not swallowed — and nothing was written.
      expect(out.error).toBeDefined();
      expect(out.written).toBe(0);
      expect(systemSettings.reschedule_link_promise_activated_at).toBeUndefined();

      // A retry (the transient condition has now cleared) writes both the
      // boundary and the commitment together.
      const retried = await run(fakeConn(systemSettings));
      expect(retried.error).toBeUndefined();
      expect(systemSettings.reschedule_link_promise_activated_at).toBeDefined();
    } finally {
      if (priorGate === undefined) delete process.env.GATE_RESCHEDULE_LINK_ON_PROMISE; else process.env.GATE_RESCHEDULE_LINK_ON_PROMISE = priorGate;
      if (priorEnv === undefined) delete process.env.RESCHEDULE_LINK_PROMISE_ACTIVATED_AT; else process.env.RESCHEDULE_LINK_PROMISE_ACTIVATED_AT = priorEnv;
      gates.callCommitments = priorCommitments;
    }
  });
});

describe('the model pass sends no sampling controls (current models reject them)', () => {
  const { extractCommitmentsWithModel, callEndedAt } = require('../services/call-commitments');
  test('one request, no temperature, under the per-attempt budget', async () => {
    const transcript = 'Agent: I will email you the WDO paperwork tonight, thank you for calling Waves today.';
    const create = jest.fn()
      .mockImplementationOnce(async () => ({ content: [{ type: 'text', text: JSON.stringify({ commitments: [{ party: 'waves', kind: 'send_paperwork', description: 'Email the WDO paperwork', channel: 'email', due_text: 'tonight', due_at: null, confidence: 0.9, evidence: [{ quote: 'I will email you the WDO paperwork tonight', speaker: 'agent' }] }] }) }] }));
    const out = await extractCommitmentsWithModel(transcript, { client: { messages: { create } } });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].temperature).toBeUndefined();
    expect(create.mock.calls[0][1]).toMatchObject({ maxRetries: 0 });
    expect(out.items.map((i) => i.kind)).toEqual(['send_paperwork']);
    expect(out.items[0].due_type).toBeNull();
  });
  test('callEndedAt: inbound rows end at ring + duration, bridged rows at bridge + duration, other rows at created_at', () => {
    const created = '2026-09-02T14:00:00.000Z';
    expect(callEndedAt({ created_at: created, direction: 'inbound', duration_seconds: 90 }).toISOString()).toBe('2026-09-02T14:01:30.000Z');
    expect(callEndedAt({ created_at: created, direction: 'inbound', duration_seconds: 90, bridged_at: '2026-09-02T14:00:20.000Z' }).toISOString()).toBe('2026-09-02T14:01:50.000Z');
    expect(callEndedAt({ created_at: created, direction: 'outbound-api', duration_seconds: 90 }).toISOString()).toBe(created);
    expect(callEndedAt({ created_at: 'nope' })).toBeNull();
  });
});

describe('the model pass falls back to OpenAI when Anthropic cannot answer (call audit 2026-10-19)', () => {
  const MODELS = require('../config/models');
  const { extractCommitmentsWithModel } = require('../services/call-commitments');
  const transcript = 'Agent: I will email you the WDO paperwork tonight, thank you for calling Waves today.';
  const answer = JSON.stringify({ commitments: [{ party: 'waves', kind: 'send_paperwork', description: 'Email the WDO paperwork', channel: 'email', due_text: 'tonight', due_at: null, confidence: 0.9, evidence: [{ quote: 'I will email you the WDO paperwork tonight', speaker: 'agent' }] }] });
  const anthropicOk = () => jest.fn(async () => ({ content: [{ type: 'text', text: answer }], model: MODELS.FLAGSHIP }));
  const anthropic400 = () => jest.fn(async () => { throw Object.assign(new Error('You have reached your specified API usage limits.'), { status: 400 }); });
  const openaiBody = (text) => ({ ok: true, status: 200, json: async () => ({ id: 'resp_1', status: 'completed', model: MODELS.OPENAI_REPORT_WRITER, output_text: text, usage: { input_tokens: 10, output_tokens: 10 } }) });
  let savedKey; let savedFetch;
  beforeEach(() => { savedKey = process.env.OPENAI_API_KEY; savedFetch = global.fetch; process.env.OPENAI_API_KEY = 'test-key'; global.fetch = jest.fn(async () => openaiBody(answer)); });
  afterEach(() => { if (savedKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = savedKey; global.fetch = savedFetch; });

  test('the policy is Anthropic FLAGSHIP first and the registry OpenAI model second', () => {
    const policy = MODELS.TEXT_POLICIES.highStakes;
    expect(policy.primary).toMatchObject({ provider: 'anthropic', model: MODELS.FLAGSHIP });
    expect(policy.fallback).toMatchObject({ provider: 'openai', model: MODELS.OPENAI_REPORT_WRITER });
  });

  test('a healthy primary answers and the backup is never called', async () => {
    const create = anthropicOk();
    const out = await extractCommitmentsWithModel(transcript, { client: { messages: { create } } });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][1]).toMatchObject({ maxRetries: 0 });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(out.model).toBe(MODELS.FLAGSHIP);
    expect(out.items.map((i) => i.kind)).toEqual(['send_paperwork']);
  });

  test('a primary 400 (usage limit) moves to the backup, which answers; model names the backup', async () => {
    const create = anthropic400();
    const out = await extractCommitmentsWithModel(transcript, { client: { messages: { create } } });
    expect(create).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(global.fetch.mock.calls[0][1].body).model).toBe(MODELS.OPENAI_REPORT_WRITER);
    expect(out.skipped).toBeUndefined();
    expect(out.model).toBe(MODELS.OPENAI_REPORT_WRITER);
    expect(out.items.map((i) => i.kind)).toEqual(['send_paperwork']);
    expect(typeof out.ms).toBe('number');
  });

  test('unparseable primary output also moves to the backup', async () => {
    const create = jest.fn(async () => ({ content: [{ type: 'text', text: 'sorry, no JSON here' }] }));
    const out = await extractCommitmentsWithModel(transcript, { client: { messages: { create } } });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(out.model).toBe(MODELS.OPENAI_REPORT_WRITER);
    expect(out.items).toHaveLength(1);
  });

  // An ungrounded quote (not in the transcript) is dropped by groundModelCommitments.
  const ungrounded = JSON.stringify({ commitments: [{ party: 'waves', kind: 'send_paperwork', description: 'Email the WDO paperwork', channel: 'email', due_text: 'tonight', due_at: null, confidence: 0.9, evidence: [{ quote: 'words nobody said on this call', speaker: 'agent' }] }] });

  test('a primary whose every claim is dropped moves to the backup (Codex #6346 r3)', async () => {
    const create = jest.fn(async () => ({ content: [{ type: 'text', text: ungrounded }] }));
    const out = await extractCommitmentsWithModel(transcript, { client: { messages: { create } } });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(out.model).toBe(MODELS.OPENAI_REPORT_WRITER);
    expect(out.items.map((i) => i.kind)).toEqual(['send_paperwork']);
  });

  test('both legs dropping every claim is an empty answer with the drop counts, not a skip', async () => {
    global.fetch = jest.fn(async () => openaiBody(ungrounded));
    const out = await extractCommitmentsWithModel(transcript, { client: { messages: { create: jest.fn(async () => ({ content: [{ type: 'text', text: ungrounded }] })) } } });
    expect(out.items).toEqual([]);
    expect(out.skipped).toBeUndefined();
    expect(out.droppedUngrounded).toBe(1);
  });

  test('one leg dropping every claim while the other fails at the provider is a failure, not an empty answer (Codex #6346 r4)', async () => {
    global.fetch = jest.fn(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    const create = jest.fn(async () => ({ content: [{ type: 'text', text: ungrounded }] }));
    await expect(extractCommitmentsWithModel(transcript, { client: { messages: { create } } })).rejects.toThrow(/all_providers_failed/);
  });

  test('an unparseable primary and an all-dropped backup is a failure, not an empty answer (pre-push audit)', async () => {
    global.fetch = jest.fn(async () => openaiBody(ungrounded));
    const create = jest.fn(async () => ({ content: [{ type: 'text', text: 'no JSON here' }] }));
    await expect(extractCommitmentsWithModel(transcript, { client: { messages: { create } } })).rejects.toThrow(/all_providers_failed/);
  });

  test('an empty commitments array is a successful "nothing promised" and never calls the backup', async () => {
    const create = jest.fn(async () => ({ content: [{ type: 'text', text: JSON.stringify({ commitments: [] }) }] }));
    const out = await extractCommitmentsWithModel(transcript, { client: { messages: { create } } });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(out.items).toEqual([]);
  });

  test('both legs failing at the provider throws reason codes only (the caller reports model_failed)', async () => {
    global.fetch = jest.fn(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    await expect(extractCommitmentsWithModel(transcript, { client: { messages: { create: anthropic400() } } }))
      .rejects.toThrow('all_providers_failed (anthropic:anthropic_400, openai:openai_503)');
  });

  test('both legs returning unusable output reports the same skipped outcomes as before', async () => {
    const bad = JSON.stringify({ commitments: [{ party: 'waves', kind: 'callback', description: 'x', channel: 'call', due_text: null, due_at: null, confidence: 0.9, evidence: [] }] });
    global.fetch = jest.fn(async () => openaiBody(bad));
    const create = jest.fn(async () => ({ content: [{ type: 'text', text: bad }] }));
    const out = await extractCommitmentsWithModel(transcript, { client: { messages: { create } } });
    expect(out.skipped).toBe('schema_failed');
    expect(out.items).toEqual([]);
    expect(out.model).toBe(MODELS.OPENAI_REPORT_WRITER);
    global.fetch = jest.fn(async () => openaiBody('not json at all'));
    const out2 = await extractCommitmentsWithModel(transcript, { client: { messages: { create: jest.fn(async () => ({ content: [{ type: 'text', text: 'nope' }] })) } } });
    expect(out2.skipped).toBe('parse_failed');
    expect(out2.items).toEqual([]);
  });

  test('no Anthropic key, no client and no OpenAI key is the old no_provider skip', async () => {
    delete process.env.OPENAI_API_KEY;
    const savedAnthropic = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      const out = await extractCommitmentsWithModel(transcript);
      expect(out).toEqual({ items: [], skipped: 'no_provider' });
    } finally {
      if (savedAnthropic !== undefined) process.env.ANTHROPIC_API_KEY = savedAnthropic;
    }
  });
});

describe('model vocabulary slips are normalized before schema validation (audit 2026-09-23)', () => {
  const { extractCommitmentsWithModel, normalizeChannel, normalizeKind, normalizeModelOutput, buildCommitmentsPrompt } = require('../services/call-commitments');
  const transcript = 'Agent: I will call you back tomorrow morning with the price, thank you for calling Waves today.';
  const reply = (commitments) => ({ content: [{ type: 'text', text: JSON.stringify({ commitments }) }] });
  const item = (extra) => ({ party: 'waves', kind: 'callback', description: 'Call back with the price', channel: 'call', due_text: 'tomorrow morning', due_at: null, confidence: 0.9, evidence: [{ quote: 'I will call you back tomorrow morning with the price', speaker: 'agent' }], ...extra });

  test('channel "phone" (the production failure) is coerced to "call" and the promise survives', async () => {
    const create = jest.fn(async () => reply([item({ channel: 'phone' })]));
    const out = await extractCommitmentsWithModel(transcript, { client: { messages: { create } } });
    expect(out.skipped).toBeUndefined();
    expect(out.items.map((i) => [i.kind, i.channel])).toEqual([['callback', 'call']]);
  });
  test('an unlisted channel word fails soft to "unknown"; an unlisted kind fails soft to "other"', async () => {
    const create = jest.fn(async () => reply([item({ channel: 'carrier pigeon', kind: 'ring_back' })]));
    const out = await extractCommitmentsWithModel(transcript, { client: { messages: { create } } });
    expect(out.skipped).toBeUndefined();
    expect(out.items.map((i) => [i.kind, i.channel])).toEqual([['other', 'unknown']]);
  });
  test('a structural problem (no evidence) is still a schema failure, reported with the offending path', async () => {
    const create = jest.fn(async () => reply([item({ evidence: [] })]));
    const out = await extractCommitmentsWithModel(transcript, { client: { messages: { create } } });
    expect(out.skipped).toBe('schema_failed');
    expect(out.items).toEqual([]);
    expect(out.errors.some((e) => e.instancePath === '/commitments/0/evidence')).toBe(true);
  });
  test('normalizers: case, spacing and aliases; null stays null', () => {
    expect(normalizeChannel('Phone')).toBe('call');
    expect(normalizeChannel('text message')).toBe('sms');
    expect(normalizeChannel('In-Person')).toBe('in_person');
    expect(normalizeChannel('EMAIL')).toBe('email');
    expect(normalizeChannel(null)).toBeNull();
    expect(normalizeChannel('')).toBeNull();
    expect(normalizeChannel('fax')).toBe('unknown');
    expect(normalizeKind('Send Estimate')).toBe('send_estimate');
    expect(normalizeKind('nope')).toBe('other');
    expect(normalizeModelOutput({ commitments: 'not-an-array' })).toEqual({ commitments: 'not-an-array' });
    expect(normalizeModelOutput(null)).toBeNull();
  });
  test('an over-long description or quote is clamped instead of failing the response (11-16, 11-17)', async () => {
    const said = `I will call you back tomorrow morning with the price ${Array.from({ length: 50 }, (_, i) => `detail${i}`).join(' ')}`;
    expect(said.length).toBeGreaterThan(300);
    const longCall = `Agent: ${said}.`;
    const create = jest.fn(async () => reply([item({ description: `Call back with the price ${'and more '.repeat(40)}`, evidence: [{ quote: said, speaker: 'agent' }] })]));
    const out = await extractCommitmentsWithModel(longCall, { client: { messages: { create } } });
    expect(out.skipped).toBeUndefined();
    expect(out.items).toHaveLength(1);
    const [kept] = out.items;
    expect(kept.description.length).toBeLessThanOrEqual(240);
    expect(kept.description).toMatch(/^Call back with the price and more .*…$/);
    expect(kept.evidence[0].quote.length).toBeLessThanOrEqual(300);
    expect(said.startsWith(kept.evidence[0].quote)).toBe(true);
    expect(kept.evidence[0].quote).toMatch(/detail\d+$/);
  });
  test('non-string channel or kind is left for the validator (codex r1 P2): the item still fails the schema', async () => {
    expect(normalizeChannel(false)).toBe(false);
    expect(normalizeChannel(1)).toBe(1);
    expect(normalizeKind({ a: 1 })).toEqual({ a: 1 });
    const create = jest.fn(async () => reply([item({ channel: false })]));
    const out = await extractCommitmentsWithModel(transcript, { client: { messages: { create } } });
    expect(out.skipped).toBe('schema_failed');
    expect(out.errors.some((e) => e.instancePath === '/commitments/0/channel')).toBe(true);
  });
  test('"call back" resolves by party (codex r1 P2): waves -> callback, customer -> call_back', async () => {
    expect(normalizeKind('call back', 'waves')).toBe('callback');
    expect(normalizeKind('Call-Back', 'customer')).toBe('call_back');
    expect(normalizeKind('callback', 'customer')).toBe('call_back');
    expect(normalizeKind('call_back', null)).toBe('call_back');
    const create = jest.fn(async () => reply([item({ kind: 'call back' })]));
    const out = await extractCommitmentsWithModel(transcript, { client: { messages: { create } } });
    expect(out.skipped).toBeUndefined();
    expect(out.droppedMismatched).toBe(0);
    expect(out.items.map((i) => i.kind)).toEqual(['callback']);
  });
  test('surplus evidence is trimmed to the schema cap instead of failing the response; more than 12 commitments are capped too', async () => {
    const four = Array.from({ length: 4 }, () => ({ quote: 'I will call you back tomorrow morning with the price', speaker: 'agent' }));
    const create = jest.fn(async () => reply([item({ evidence: four })]));
    const out = await extractCommitmentsWithModel(transcript, { client: { messages: { create } } });
    expect(out.skipped).toBeUndefined();
    expect(out.items).toHaveLength(1);
    expect(out.items[0].evidence.length).toBeLessThanOrEqual(3);
    // Grounded quotes survive the trim even when they come last (Codex r2 P2).
    const bogus = (n) => ({ quote: `not in the transcript number ${n}`, speaker: 'agent' });
    const mixed = [bogus(1), bogus(2), bogus(3), { quote: 'I will call you back tomorrow morning with the price', speaker: 'agent' }];
    const create2 = jest.fn(async () => reply([item({ evidence: mixed })]));
    const out2 = await extractCommitmentsWithModel(transcript, { client: { messages: { create: create2 } } });
    expect(out2.skipped).toBeUndefined();
    expect(out2.droppedUngrounded).toBe(0);
    expect(out2.items).toHaveLength(1);
    expect(out2.items[0].evidence.map((e) => e.quote)).toEqual(['I will call you back tomorrow morning with the price']);
    // Opposite-speaker quotes rank like ungrounded ones: a Waves promise
    // needs an agent turn, so three caller lines ahead of the one agent
    // line must not consume the cap (Codex r3 P2).
    const twoParty = 'Caller: I will send you the photos tonight and I will pay the deposit tomorrow and I will text you the gate code.\nAgent: I will call you back tomorrow morning with the price.';
    const callerLines = ['I will send you the photos tonight', 'I will pay the deposit tomorrow', 'I will text you the gate code'].map((quote) => ({ quote, speaker: 'agent' }));
    const create3 = jest.fn(async () => reply([item({ evidence: [...callerLines, { quote: 'I will call you back tomorrow morning with the price', speaker: 'agent' }] })]));
    const out3 = await extractCommitmentsWithModel(twoParty, { client: { messages: { create: create3 } } });
    expect(out3.droppedUngrounded).toBe(0);
    expect(out3.items).toHaveLength(1);
    expect(out3.items[0].evidence.map((e) => e.quote)).toEqual(['I will call you back tomorrow morning with the price']);
    // The twelve-commitment cap applies to ACCEPTED results: thirteen
    // grounded commitments keep twelve, and twelve items grounding would
    // drop anyway (ungrounded, low-confidence, party/kind mismatch) never
    // crowd out the one real promise listed after them (r5/r6 P2).
    const thirteen = Array.from({ length: 13 }, (_, i) => item({ description: `Call back with the price ${i}` }));
    const create13 = jest.fn(async () => reply(thirteen));
    expect((await extractCommitmentsWithModel(transcript, { client: { messages: { create: create13 } } })).items).toHaveLength(12);
    const junk = [
      ...Array.from({ length: 5 }, (_, i) => item({ description: `phantom ${i}`, evidence: [{ quote: `nothing like this was said ${i}`, speaker: 'agent' }] })),
      ...Array.from({ length: 4 }, (_, i) => item({ description: `hedged ${i}`, confidence: 0.2 })),
      ...Array.from({ length: 3 }, (_, i) => item({ description: `mismatch ${i}`, party: 'customer', kind: 'send_estimate' })),
    ];
    const createJunk = jest.fn(async () => reply([...junk, item()]));
    const outJunk = await extractCommitmentsWithModel(transcript, { client: { messages: { create: createJunk } } });
    expect(outJunk.skipped).toBeUndefined();
    expect(outJunk.items.map((i) => i.description)).toEqual(['Call back with the price']);
    expect(buildCommitmentsPrompt({ transcript, callStartedAt: '2026-09-01T14:00:00Z' })).toMatch(/at most three quotes per commitment/);
    expect(buildCommitmentsPrompt({ transcript, callStartedAt: '2026-09-01T14:00:00Z' })).toMatch(/at most twelve commitments/);
  });

  // 2026-10-10 call audit: "we'll call the resident to schedule" stayed an open Waves
  // promise after the caller declined the visit later in the same call.
  test('the prompt lists only promises that still stood when the call ended', () => {
    const prompt = buildCommitmentsPrompt({ transcript: 'Agent: We will call the resident to schedule.', callStartedAt: '2026-09-01T14:00:00Z' });
    expect(prompt).toMatch(/1b\. List only what still stood when the call ended\./);
    expect(prompt).toMatch(/later withdrew, replaced or already completed THAT SAME action/);
    expect(prompt).toMatch(/did the promised thing before the call ended and the call itself shows it was done/);
    expect(prompt).toMatch(/does not cancel a DIFFERENT promise the agent still owes/);
    expect(prompt).toMatch(/When it is unclear whether a later statement cancels a promise, keep the promise\./);
    expect(require('../services/call-commitments').EXTRACTOR_VERSION).toBe('commitments-v11');
  });
  test('the prompt names the channel vocabulary', () => {
    const prompt = buildCommitmentsPrompt({ transcript, callStartedAt: '2026-09-01T14:00:00Z' });
    expect(prompt).toMatch(/"channel" is exactly one of "sms", "email", "call", "in_person", "unknown"/);
  });
});

describe('lead lookups on a call with no lead key', () => {
  const { buildCallOutcomes } = require('../services/call-commitments');
  test('buildCallOutcomes queries nothing for an imported call (no lead_id, no SID, no customer)', async () => {
    // Any other table answers empty; a leads read is the unscoped query
    // this guards against and fails the test outright.
    const empty = () => {
      let first = false;
      const b = new Proxy({}, { get(_, k) {
        if (k === 'then') return (resolve) => resolve(first ? null : []);
        if (k === 'first') return () => { first = true; return b; };
        return () => b;
      } });
      return b;
    };
    const conn = jest.fn((table) => { if (table === 'leads') throw new Error('unscoped query on leads'); return empty(); });
    const out = await buildCallOutcomes(conn, { id: 'c', created_at: new Date().toISOString(), metadata: null, twilio_call_sid: null, customer_id: null });
    expect(out.lead).toBeNull();
    expect(out.estimates).toEqual([]);
    expect(conn.mock.calls.map((c) => c[0])).not.toContain('leads');
  });
});

describe('manual Held-Visits "Book it" Call ID note direct proof on schedule_visit', () => {
  const { notesCarryCallId, resolveFulfillment } = require('../services/call-commitments');

  test('notesCarryCallId matches exact Call ID tokens and rejects prefix collisions', () => {
    expect(notesCarryCallId({ internal_notes: 'Booked from a phone call. Call ID: call-1.' }, 'call-1')).toBe(true);
    expect(notesCarryCallId({ notes: 'Call ID: call-1' }, 'call-1')).toBe(true);
    expect(notesCarryCallId({ internal_notes: 'Booked from a phone call. Call ID: call-10.' }, 'call-1')).toBe(false);
    expect(notesCarryCallId({ internal_notes: 'Booked from a phone call. Call ID: call-1_extra.' }, 'call-1')).toBe(false);
    expect(notesCarryCallId({ internal_notes: 'Regular service visit.' }, 'call-1')).toBe(false);
  });

  test('resolveFulfillment treats same-customer post-call manual Call ID visit as direct proof for schedule_visit (even before a floor due_at) and skips prefix collisions', async () => {
    const callCreated = '2026-12-02T14:00:00.000Z';
    const bookedAt = new Date('2026-12-02T14:25:00.000Z');
    const futureFloor = new Date('2026-12-04T19:00:00.000Z').toISOString();
    const call = { id: 'call-1', created_at: callCreated, duration_seconds: 60, customer_id: 'cust-1', metadata: {} };

    function makeMockConn(noteCandidates) {
      let schedQueryIdx = 0;
      const whereRawCalls = [];
      const conn = jest.fn((table) => {
        if (table === 'scheduled_services') {
          const qIdx = schedQueryIdx++;
          const q = {
            where: jest.fn((arg) => {
              if (typeof arg === 'function') arg.call(q, q);
              return q;
            }),
            orWhereExists: jest.fn(() => q),
            whereNotIn: jest.fn(() => q),
            whereNull: jest.fn(() => q),
            whereRaw: jest.fn((sql, bindings) => { whereRawCalls.push({ sql, bindings }); return q; }),
            orWhereRaw: jest.fn((sql, bindings) => { whereRawCalls.push({ sql, bindings }); return q; }),
            orderBy: jest.fn(() => q),
            limit: jest.fn(() => q),
            modify: jest.fn((fn) => { fn(q); return q; }),
            // The source_call_log_id lookup finds nothing; the read of the booked visit itself finds it, still ahead.
            first: jest.fn(async () => (q.where.mock.calls[0]?.[0]?.id === 'visit-exact' ? { id: 'visit-exact', customer_id: 'cust-1', status: 'scheduled', scheduled_date: '2026-12-04' } : null)),
            select: jest.fn(async () => (qIdx === 1 ? noteCandidates : [])),
          };
          return q;
        }
        const empty = {
          where: jest.fn(() => empty),
          whereIn: jest.fn(() => empty),
          whereNotIn: jest.fn(() => empty),
          whereRaw: jest.fn(() => empty),
          orderBy: jest.fn(() => empty),
          first: jest.fn(async () => null),
          select: jest.fn(async () => []),
        };
        if (table === 'reschedule_log as r') empty.select = jest.fn(() => empty); // the moved-visit subquery
        return empty;
      });
      conn.raw = jest.fn((sql) => sql);
      return { conn, whereRawCalls };
    }

    // Prefix collision row comes first, exact Call ID row comes second -> picks exact row as direct proof
    const { conn, whereRawCalls } = makeMockConn([
      { id: 'visit-wrong', created_at: new Date('2026-12-02T14:15:00.000Z'), scheduled_date: '2026-12-03', status: 'scheduled', internal_notes: 'Booked from a phone call. Call ID: call-10.', notes: null },
      { id: 'visit-exact', created_at: bookedAt, scheduled_date: '2026-12-04', status: 'scheduled', internal_notes: 'Booked from a phone call. Call ID: call-1.', notes: null },
    ]);
    const proof = await resolveFulfillment(conn, { kind: 'schedule_visit', party: 'waves', due_at: futureFloor, due_type: 'floor' }, call);
    // Direct proof of the booking; the promise waits for the visit (promise-visit-done.js).
    expect(proof).toEqual({
      kind: 'appointment_booked',
      record_type: 'scheduled_service',
      record_id: 'visit-exact',
      matched_at: bookedAt,
      strength: 'association',
      booked_strength: 'direct',
      basis: 'visit_booked_from_this_call',
      hint_only: true,
      awaiting_visit: true,
      visit_due_at: '2026-12-05T04:59:00.000Z',
    });
    expect(whereRawCalls.some((c) => c.sql.includes("ESCAPE '\\'"))).toBe(true);

    // Prefix collision alone does NOT match
    const { conn: connCollision } = makeMockConn([
      { id: 'visit-wrong', created_at: bookedAt, scheduled_date: '2026-12-04', status: 'scheduled', internal_notes: 'Booked from a phone call. Call ID: call-10.', notes: null },
    ]);
    expect(await resolveFulfillment(connCollision, { kind: 'schedule_visit', party: 'waves', due_at: futureFloor, due_type: 'floor' }, call)).toBeNull();

    // technician_follow_up must NOT close via the manual Held-Visits Call ID fallback
    const { conn: connFollowUp } = makeMockConn([
      { id: 'visit-exact', created_at: bookedAt, scheduled_date: '2026-12-04', status: 'scheduled', internal_notes: 'Booked from a phone call. Call ID: call-1.', notes: null },
    ]);
    expect(await resolveFulfillment(connFollowUp, { kind: 'technician_follow_up', party: 'waves', due_at: futureFloor, due_type: 'floor' }, call)).toBeNull();
  });

  test('matchesEmailAddressForQuote allows 1-char corporate local typo and rejects free domains, >=2 typos, or short locals', () => {
    const { matchesEmailAddressForQuote, parseEmailSnapshotAddresses } = require('../services/call-commitments');
    expect(matchesEmailAddressForQuote('alex.taylor@acme-builders.invalid', 'alex.taylor@acme-builders.invalid')).toBe(true);
    expect(matchesEmailAddressForQuote('alex.taylr@acme-builders.invalid', 'alex.taylor@acme-builders.invalid')).toBe(true);
    expect(matchesEmailAddressForQuote('alex.taylor@acme-builders.invalid', 'alex.taylro@acme-builders.invalid')).toBe(false); // distance 2
    expect(matchesEmailAddressForQuote('alex.taylr@gmail.com', 'alex.taylor@gmail.com')).toBe(false); // free webmail domain
    expect(matchesEmailAddressForQuote('alex@acme-builders.invalid', 'alec@acme-builders.invalid')).toBe(false); // local < 5 chars
    expect(parseEmailSnapshotAddresses('["sam@acme-builders.invalid", "alex.taylor@acme-builders.invalid"]')).toEqual([
      'sam@acme-builders.invalid',
      'alex.taylor@acme-builders.invalid',
    ]);
  });

  test('send_estimate resolves when a delivered estimate.delivery email CCs the caller (including 1-char corporate typo) and respects service-line vetting', async () => {
    const sentAt = new Date('2026-12-03T20:54:00.000Z');
    const call = {
      id: 'call-cc-1',
      customer_id: 'cust-cc-1',
      twilio_call_sid: 'CAcc1',
      direction: 'inbound',
      from_phone: '+19415550171',
      created_at: new Date('2026-12-03T20:49:00.000Z'),
      duration_seconds: 120,
    };

    function makeEmailConn({
      emailMsgs = [],
      emailPages = null,
      emailError = null,
      estimates = [],
      webhookEvents = [],
      leadRows = [],
      customerEmailRows = [],
      callerEmail = 'alex.taylor@acme-builders.invalid',
      askedCategory = 'termite',
      specificServiceName = null,
      onLeadsQuery = null,
    } = {}) {
      let emailPageIdx = 0;
      const nextEmailPage = () => {
        if (emailError) throw emailError;
        if (Array.isArray(emailPages)) return emailPages[emailPageIdx++] || [];
        return emailMsgs;
      };
      const conn = jest.fn((table) => {
        let isLeadReusedOrDirect = false;
        let isByEstId = false;
        const q = {
          where: jest.fn((arg) => {
            if (arg && typeof arg === 'object' && arg.id === 'call-cc-1') isLeadReusedOrDirect = true;
            return q;
          }),
          whereIn: jest.fn((col) => {
            if (table === 'estimates' && col === 'id') isByEstId = true;
            return q;
          }),
          whereNull: jest.fn(() => q),
          whereNotNull: jest.fn(() => q),
          whereNotIn: jest.fn(() => q),
          whereRaw: jest.fn(() => q),
          orWhere: jest.fn(() => q),
          orWhereIn: jest.fn(() => q),
          orWhereRaw: jest.fn(() => q),
          modify: jest.fn((fn) => { if (typeof fn === 'function') fn(q); return q; }),
          orderBy: jest.fn(() => q),
          orderByRaw: jest.fn(() => q),
          limit: jest.fn(() => q),
          select: jest.fn(async () => {
            if (table === 'leads') {
              if (onLeadsQuery) onLeadsQuery();
              return leadRows;
            }
            if (table === 'customers') return customerEmailRows;
            if (table === 'email_messages') return nextEmailPage();
            if (table === 'sendgrid_webhook_events') return webhookEvents;
            if (table === 'estimates') return isByEstId ? estimates : [];
            return [];
          }),
          first: jest.fn(async () => {
            if (table === 'customers') return { email: callerEmail };
            if (table === 'call_log' && isLeadReusedOrDirect) {
              return {
                v2_extraction_status: 'valid',
                processing_generation: 1,
                ai_extraction_enriched: {
                  service_request: {
                    primary_service_category: askedCategory,
                    ...(specificServiceName ? { specific_service_name: specificServiceName } : {}),
                  },
                },
              };
            }
            return null;
          }),
          then: (res, rej) => Promise.resolve().then(() => (
            table === 'leads' ? leadRows
              : table === 'customers' ? customerEmailRows
                : table === 'email_messages' ? nextEmailPage()
                  : table === 'sendgrid_webhook_events' ? webhookEvents
                    : (table === 'estimates' && isByEstId) ? estimates
                      : []
          )).then(res, rej),
        };
        return q;
      });
      conn.raw = jest.fn((sql) => sql);
      return conn;
    }

    const termiteEst = {
      id: 'est-cc-1',
      sent_at: sentAt,
      status: 'sent',
      accepted_at: null,
      handed_off_at: sentAt,
      first_handed_off_at: sentAt,
      delivered_at_history: [sentAt.toISOString()],
      anchor_handed_off_at: null,
      accept_witness_at: null,
      service_interest: 'Termite Control',
      estimate_data: { result: { results: { termite: { ann: 1200 } } } },
    };

    const ccMsg = {
      id: 'em-cc-1',
      estimate_id: 'est-cc-1',
      sent_at: sentAt,
      status: 'delivered',
      provider_message_id: 'sg-cc-1',
      recipient_email_snapshot: 'colleague@acme-builders.invalid',
      cc_email_snapshot: JSON.stringify(['alex.taylor@acme-builders.invalid']),
      payload_snapshot: JSON.stringify({ service_summary: 'Termite Control' }),
    };

    const ccDeliveredEvent = {
      message_id: 'sg-cc-1',
      email: 'alex.taylor@acme-builders.invalid',
      event_type: 'delivered',
    };

    // Shares the canonical delivery template set (delivery + proposal_delivery + updated)
    const { DELIVERY_TEMPLATE_KEYS } = require('../services/estimate-emailed-service-name');
    expect(DELIVERY_TEMPLATE_KEYS()).toEqual(expect.arrayContaining([
      'estimate.delivery',
      'estimate.proposal_delivery',
      'estimate.updated_delivery',
    ]));

    // Exact CC match with delivered SendGrid webhook -> closes send_estimate without hint_only
    const exactProof = await resolveFulfillment(
      makeEmailConn({ emailMsgs: [ccMsg], estimates: [termiteEst], webhookEvents: [ccDeliveredEvent] }),
      { kind: 'send_estimate', party: 'waves', processing_generation: 1, description: 'Send pre-slab Termidor quote to colleague and CC caller' },
      call,
    );
    expect(exactProof).toEqual({
      kind: 'estimate_sent',
      record_type: 'estimate',
      record_id: 'est-cc-1',
      matched_at: sentAt,
      strength: 'association',
      basis: 'estimate_email_or_cc_delivered_within_14_days',
    });

    // Primary To bounced (email_messages.status = 'bounced'), but CC delivered in SendGrid -> STILL closes on CC
    const bouncedPrimaryDeliveredCc = await resolveFulfillment(
      makeEmailConn({
        emailMsgs: [{ ...ccMsg, status: 'bounced' }],
        estimates: [termiteEst],
        webhookEvents: [
          { message_id: 'sg-cc-1', email: 'colleague@acme-builders.invalid', event_type: 'bounce' },
          ccDeliveredEvent,
        ],
      }),
      { kind: 'send_estimate', party: 'waves', processing_generation: 1, description: 'Send pre-slab Termidor quote' },
      call,
    );
    expect(bouncedPrimaryDeliveredCc).toEqual({
      kind: 'estimate_sent',
      record_type: 'estimate',
      record_id: 'est-cc-1',
      matched_at: sentAt,
      strength: 'association',
      basis: 'estimate_email_or_cc_delivered_within_14_days',
    });

    // Primary To match with status = 'sent' and NO delivery webhook -> rejected (must wait for delivery confirmation)
    const toSentOnlyMsg = {
      ...ccMsg,
      status: 'sent',
      recipient_email_snapshot: 'alex.taylor@acme-builders.invalid',
      cc_email_snapshot: null,
    };
    expect(await resolveFulfillment(
      makeEmailConn({ emailMsgs: [toSentOnlyMsg], estimates: [termiteEst], webhookEvents: [] }),
      { kind: 'send_estimate', party: 'waves', processing_generation: 1, description: 'Send quote' },
      call,
    )).toBeNull();

    // Primary To match with status = 'delivered' (and no bounce) -> closes
    expect(await resolveFulfillment(
      makeEmailConn({ emailMsgs: [{ ...toSentOnlyMsg, status: 'delivered' }], estimates: [termiteEst], webhookEvents: [] }),
      { kind: 'send_estimate', party: 'waves', processing_generation: 1, description: 'Send quote' },
      call,
    )).toEqual({
      kind: 'estimate_sent',
      record_type: 'estimate',
      record_id: 'est-cc-1',
      matched_at: sentAt,
      strength: 'association',
      basis: 'estimate_email_or_cc_delivered_within_14_days',
    });

    // Reused lead email (created before call) -> stays hint_only: true instead of auto-closing
    const reusedLeadProof = await resolveFulfillment(
      makeEmailConn({
        callerEmail: '',
        emailMsgs: [ccMsg],
        estimates: [termiteEst],
        webhookEvents: [ccDeliveredEvent],
        leadRows: [{
          id: 'lead-old-1',
          email: 'alex.taylor@acme-builders.invalid',
          twilio_call_sid: 'CAcc1',
          created_at: new Date('2026-12-01T00:00:00.000Z'),
          estimate_id: null,
        }],
      }),
      { kind: 'send_estimate', party: 'waves', processing_generation: 1, description: 'Send quote' },
      call,
    );
    expect(reusedLeadProof).toEqual({
      kind: 'estimate_sent',
      record_type: 'estimate',
      record_id: 'est-cc-1',
      matched_at: sentAt,
      strength: 'association',
      basis: 'estimate_email_or_cc_delivered_within_14_days',
      hint_only: true,
    });

    // 1-char corporate typo CC match with delivered webhook -> hint_only: true (surfaces hint, does not auto-close)
    const fuzzyProof = await resolveFulfillment(
      makeEmailConn({
        callerEmail: 'alex.taylr@acme-builders.invalid',
        emailMsgs: [ccMsg],
        estimates: [termiteEst],
        webhookEvents: [ccDeliveredEvent],
      }),
      { kind: 'send_estimate', party: 'waves', processing_generation: 1, description: 'Send pre-slab Termidor quote to colleague and CC caller' },
      call,
    );
    expect(fuzzyProof).toEqual({
      kind: 'estimate_sent',
      record_type: 'estimate',
      record_id: 'est-cc-1',
      matched_at: sentAt,
      strength: 'association',
      basis: 'estimate_email_or_cc_delivered_within_14_days',
      hint_only: true,
    });

    // Multi-service promise: fuzzy pest CC + exact lawn CC must remain hint_only (exact lawn does not strip fuzzy flag)
    const sentAt2 = new Date('2026-12-03T20:56:00.000Z');
    const pestEst = { ...termiteEst, id: 'est-ms-pest', service_interest: 'Pest Control', estimate_data: { result: { results: { pest: { ann: 400 } } } } };
    const lawnEst = { ...termiteEst, id: 'est-ms-lawn', sent_at: sentAt2, handed_off_at: sentAt2, first_handed_off_at: sentAt2, delivered_at_history: [sentAt2.toISOString()], service_interest: 'Lawn Care', estimate_data: { result: { results: { lawn: { ann: 900 } } } } };
    const fuzzyPestMsg = {
      id: 'em-ms-1',
      estimate_id: 'est-ms-pest',
      sent_at: sentAt,
      status: 'delivered',
      provider_message_id: 'sg-ms-1',
      recipient_email_snapshot: 'colleague@acme-builders.invalid',
      cc_email_snapshot: JSON.stringify(['alex.taylo@acme-builders.invalid']),
      payload_snapshot: JSON.stringify({ service_summary: 'Pest Control' }),
    };
    const exactLawnMsg = {
      id: 'em-ms-2',
      estimate_id: 'est-ms-lawn',
      sent_at: sentAt2,
      status: 'delivered',
      provider_message_id: 'sg-ms-2',
      recipient_email_snapshot: 'colleague@acme-builders.invalid',
      cc_email_snapshot: JSON.stringify(['alex.taylor@acme-builders.invalid']),
      payload_snapshot: JSON.stringify({ service_summary: 'Lawn Care' }),
    };
    const multiProof = await resolveFulfillment(
      makeEmailConn({
        askedCategory: 'bundled_waveguard',
        specificServiceName: 'Pest Control + Lawn Care',
        emailMsgs: [fuzzyPestMsg, exactLawnMsg],
        estimates: [pestEst, lawnEst],
        webhookEvents: [
          { message_id: 'sg-ms-1', email: 'alex.taylo@acme-builders.invalid', event_type: 'delivered' },
          { message_id: 'sg-ms-2', email: 'alex.taylor@acme-builders.invalid', event_type: 'delivered' },
        ],
      }),
      { kind: 'send_estimate', party: 'waves', processing_generation: 1, description: 'Send pest and lawn quotes' },
      call,
    );
    expect(multiProof).toEqual({
      kind: 'estimate_sent',
      record_type: 'estimate',
      record_id: 'est-ms-lawn',
      matched_at: sentAt2,
      strength: 'association',
      basis: 'estimate_email_or_cc_delivered_within_14_days',
      hint_only: true,
    });

    // CC match without SendGrid delivery webhook -> does not match
    expect(await resolveFulfillment(
      makeEmailConn({ emailMsgs: [ccMsg], estimates: [termiteEst], webhookEvents: [] }),
      { kind: 'send_estimate', party: 'waves', processing_generation: 1, description: 'Send quote' },
      call,
    )).toBeNull();

    // CC match with bounce webhook -> rejected
    expect(await resolveFulfillment(
      makeEmailConn({
        emailMsgs: [ccMsg],
        estimates: [termiteEst],
        webhookEvents: [{ message_id: 'sg-cc-1', email: 'alex.taylor@acme-builders.invalid', event_type: 'bounce' }],
      }),
      { kind: 'send_estimate', party: 'waves', processing_generation: 1, description: 'Send quote' },
      call,
    )).toBeNull();

    // Call without twilio_call_sid or call-linked leadIds never queries unrelated customer leads
    let queriedLeads = false;
    expect(await resolveFulfillment(
      makeEmailConn({
        callerEmail: '',
        emailMsgs: [ccMsg],
        estimates: [termiteEst],
        webhookEvents: [ccDeliveredEvent],
        leadRows: [{ email: 'alex.taylor@acme-builders.invalid' }],
        onLeadsQuery: () => { queriedLeads = true; },
      }),
      { kind: 'send_estimate', party: 'waves', processing_generation: 1, description: 'Send quote' },
      { ...call, twilio_call_sid: null },
    )).toBeNull();
    expect(queriedLeads).toBe(false);

    // Free domain typo does NOT match
    expect(await resolveFulfillment(
      makeEmailConn({
        callerEmail: 'alex.taylr@gmail.com',
        emailMsgs: [{ ...ccMsg, cc_email_snapshot: JSON.stringify(['alex.taylor@gmail.com']) }],
        estimates: [termiteEst],
        webhookEvents: [{ message_id: 'sg-cc-1', email: 'alex.taylor@gmail.com', event_type: 'delivered' }],
      }),
      { kind: 'send_estimate', party: 'waves', processing_generation: 1, description: 'Send quote' },
      call,
    )).toBeNull();

    // Service-line mismatch (lawn promise, termite estimate CC'd) is still rejected
    expect(await resolveFulfillment(
      makeEmailConn({
        emailMsgs: [ccMsg],
        estimates: [termiteEst],
        webhookEvents: [ccDeliveredEvent],
        askedCategory: 'lawn_care',
      }),
      { kind: 'send_estimate', party: 'waves', processing_generation: 1, description: 'Send lawn care quote' },
      call,
    )).toBeNull();

    // Estimate later edited to add lawn care must NOT retroactively fulfill from an earlier pest-only email snapshot,
    // whereas a subsequent estimate.updated_delivery snapshot naming both services fulfills the promise
    const dualEditedEst = {
      ...termiteEst,
      id: 'est-edited-1',
      service_interest: 'Pest Control + Lawn Care',
      estimate_data: { result: { results: { pest: { ann: 400 }, lawn: { ann: 900 } } } },
    };
    const oldPestOnlyMsg = {
      ...ccMsg,
      id: 'em-edit-1',
      estimate_id: 'est-edited-1',
      payload_snapshot: JSON.stringify({ service_summary: 'Pest Control' }),
    };
    expect(await resolveFulfillment(
      makeEmailConn({
        emailMsgs: [oldPestOnlyMsg],
        estimates: [dualEditedEst],
        webhookEvents: [ccDeliveredEvent],
        askedCategory: 'lawn_care',
      }),
      { kind: 'send_estimate', party: 'waves', processing_generation: 1, description: 'Send lawn care quote' },
      call,
    )).toBeNull();

    const updatedDualMsg = {
      ...ccMsg,
      id: 'em-edit-2',
      estimate_id: 'est-edited-1',
      sent_at: sentAt2,
      provider_message_id: 'sg-cc-2',
      payload_snapshot: JSON.stringify({ service_summary: 'Pest Control + Lawn Care' }),
    };
    expect(await resolveFulfillment(
      makeEmailConn({
        emailMsgs: [oldPestOnlyMsg, updatedDualMsg],
        estimates: [dualEditedEst],
        webhookEvents: [
          ccDeliveredEvent,
          { message_id: 'sg-cc-2', email: 'alex.taylor@acme-builders.invalid', event_type: 'delivered' },
        ],
        askedCategory: 'lawn_care',
      }),
      { kind: 'send_estimate', party: 'waves', processing_generation: 1, description: 'Send lawn care quote' },
      call,
    )).toEqual({
      kind: 'estimate_sent',
      record_type: 'estimate',
      record_id: 'est-edited-1',
      matched_at: sentAt2,
      strength: 'association',
      basis: 'estimate_email_or_cc_delivered_within_14_days',
    });

    // Unverified candidates on page 1 do not stop pagination before a delivered match on page 2
    const bouncedPage = Array.from({ length: 200 }, (_, i) => ({
      id: `em-b-${i}`,
      estimate_id: 'est-other',
      sent_at: sentAt,
      status: 'bounced',
      provider_message_id: `sg-b-${i}`,
      recipient_email_snapshot: 'colleague@acme-builders.invalid',
      cc_email_snapshot: JSON.stringify(['alex.taylor@acme-builders.invalid']),
    }));
    const page2Hit = await resolveFulfillment(
      makeEmailConn({
        emailPages: [bouncedPage, [{ ...ccMsg, id: 'em-page-2', sent_at: sentAt2 }]],
        estimates: [termiteEst],
        webhookEvents: [ccDeliveredEvent],
      }),
      { kind: 'send_estimate', party: 'waves', processing_generation: 1, description: 'Send termite quote' },
      call,
    );
    expect(page2Hit).toEqual({
      kind: 'estimate_sent',
      record_type: 'estimate',
      record_id: 'est-cc-1',
      matched_at: sentAt2,
      strength: 'association',
      basis: 'estimate_email_or_cc_delivered_within_14_days',
    });

    // DB lookup errors strip Knex SQL bindings / customer emails before propagating
    let caughtErr = null;
    try {
      await resolveFulfillment(
        makeEmailConn({
          callerEmail: 'secret.user@gmail.com',
          emailError: Object.assign(new Error("select * where strpos(..., 'secret.user@gmail.com') > 0"), { code: 'ECONNRESET' }),
        }),
        { kind: 'send_estimate', party: 'waves', processing_generation: 1, description: 'Send quote' },
        call,
      );
    } catch (err) {
      caughtErr = err;
    }
    expect(caughtErr).not.toBeNull();
    expect(caughtErr.message).toContain('ECONNRESET');
    expect(caughtErr.message).not.toContain('secret.user@gmail.com');

    // Missing send-time service summary falls back to hint_only: true instead of auto-closing on mutable estimate rows
    expect(await resolveFulfillment(
      makeEmailConn({
        emailMsgs: [{ ...ccMsg, payload_snapshot: null, text_snapshot: null }],
        estimates: [termiteEst],
        webhookEvents: [ccDeliveredEvent],
      }),
      { kind: 'send_estimate', party: 'waves', processing_generation: 1, description: 'Send termite quote' },
      call,
    )).toEqual({
      kind: 'estimate_sent',
      record_type: 'estimate',
      record_id: 'est-cc-1',
      matched_at: sentAt,
      strength: 'association',
      basis: 'estimate_email_or_cc_delivered_within_14_days',
      hint_only: true,
    });

    // Ownership conflict (estimate belongs to another customer_id) stays hint_only: true instead of auto-closing
    expect(await resolveFulfillment(
      makeEmailConn({
        emailMsgs: [ccMsg],
        estimates: [{ ...termiteEst, customer_id: 'cust-other' }],
        webhookEvents: [ccDeliveredEvent],
      }),
      { kind: 'send_estimate', party: 'waves', processing_generation: 1, description: 'Send termite quote' },
      call,
    )).toEqual({
      kind: 'estimate_sent',
      record_type: 'estimate',
      record_id: 'est-cc-1',
      matched_at: sentAt,
      strength: 'association',
      basis: 'estimate_email_or_cc_delivered_within_14_days',
      hint_only: true,
    });

    // Shared household/office mailbox with unowned estimate stays hint_only: true instead of auto-closing
    expect(await resolveFulfillment(
      makeEmailConn({
        emailMsgs: [ccMsg],
        estimates: [termiteEst],
        webhookEvents: [ccDeliveredEvent],
        customerEmailRows: [
          { id: 'cust-cc-1', email: 'alex.taylor@acme-builders.invalid' },
          { id: 'cust-spouse', email: 'alex.taylor@acme-builders.invalid' },
        ],
      }),
      { kind: 'send_estimate', party: 'waves', processing_generation: 1, description: 'Send termite quote' },
      call,
    )).toEqual({
      kind: 'estimate_sent',
      record_type: 'estimate',
      record_id: 'est-cc-1',
      matched_at: sentAt,
      strength: 'association',
      basis: 'estimate_email_or_cc_delivered_within_14_days',
      hint_only: true,
    });
  });
});
