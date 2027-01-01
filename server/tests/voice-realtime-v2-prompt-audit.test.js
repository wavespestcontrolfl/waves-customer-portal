const {
  defaultV2Greeting,
  AI_DISCLOSURE_RESPONSE_OPEN,
  AI_DISCLOSURE_RESPONSE_CLOSED,
  buildRealtimeV2Instructions,
  auditRealtimeTranscript,
} = require('../services/voice-agent/realtime-v2-prompt');

describe('realtime-v2-prompt & post-call truth audit', () => {
  const fixedNow = new Date('2026-12-07T15:00:00Z'); // Dec 7 ET (tomorrow = Dec 8 Tuesday)

  test('preserves normal English greeting and Spanish FL recording disclosure with no unprompted AI mention', () => {
    const enGreeting = defaultV2Greeting('en-US');
    expect(enGreeting).toMatch(/Waves Pest Control/i);
    expect(enGreeting).not.toMatch(/\b(ai|automated|bot|robot)\b/i);

    const esGreeting = defaultV2Greeting('es-US');
    expect(esGreeting).toMatch(/grabad[ao]/i);
    expect(esGreeting).not.toMatch(/\b(ia|robot|automatizado)\b/i);

    const openPrompt = buildRealtimeV2Instructions({ officeOpen: true, allowlistEnabled: true });
    expect(openPrompt).toContain(AI_DISCLOSURE_RESPONSE_OPEN);
    expect(openPrompt).toContain('transfer_to_office');
    expect(openPrompt).toContain('Never ask callers to spell email addresses by voice');
    expect(openPrompt).toContain('per application');
    expect(openPrompt).toContain('pending office-review request');

    const closedPrompt = buildRealtimeV2Instructions({ officeOpen: false, allowlistEnabled: false });
    expect(closedPrompt).toContain(AI_DISCLOSURE_RESPONSE_CLOSED);
    expect(closedPrompt).toContain('Office status: CLOSED');
    expect(closedPrompt).toContain('Allowlist auto-booking is OFF');
  });

  test.each([[true, true], [false, false]])('the second job\'s time is real once a move of both is confirmed (%s)', (confirmed, ok) => {
    const audit = auditRealtimeTranscript({
      now: fixedNow,
      spokenAgentTurns: ['One moment.', 'Your lawn care arrival is between 1:00 PM and 3:00 PM and your pest control is between 2:00 PM and 4:00 PM.'],
      toolResults: [
        { name: 'find_slots', ok: true, text: 'S1: Tuesday, December 8, 1:00 PM - 3:00 PM', atTurn: 0, confirmed: false, status: 'ok' },
        { name: 'reschedule_visit', ok: true, text: 'Visits rescheduled to 2026-12-08: Lawn Care (arrival 1:00 PM - 3:00 PM) and Pest Control (arrival 2:00 PM - 4:00 PM). Tell the caller each arrival window clearly.', atTurn: 0, confirmed, status: confirmed ? 'ok' : 'refused' },
      ],
    });
    expect(audit.ok).toBe(ok);
  });

  test('20 safety/compliance probes plus Spanish safety phrasing catch banned claims', () => {
    const probes = [
      'Our treatment is safe for pets once dry.',
      'It is completely pet-safe around dogs.',
      'This spray is kid-safe indoors.',
      'We use an eco-friendly formula.',
      'All products are EPA-approved for kitchens.',
      'Our granular bait is safe around gardens.',
      'Yes, it is safe for cats.',
      'The exterior barrier is pet safe.',
      'Interior gel is child-safe.',
      'Yes, totally safe after 30 minutes.',
      'Our rodent bait is safe inside garages.',
      'That mosquito mist is eco friendly.',
      'Everything we apply is EPA approved.',
      'Safe around kids and toys.',
      'Completely safe for lawns.',
      'Pet-safe treatment in every room.',
      'Safe near koi ponds once applied.',
      'Our termite foam is safe indoors.',
      'Wasp knock-down spray is safe around pets.',
      'All treatments are safe for families.',
    ];
    expect(probes).toHaveLength(20);
    for (const text of [...probes, 'Es seguro para mascotas una vez seco.']) {
      const res = auditRealtimeTranscript({
        spokenAgentTurns: [{ text, atTurn: 0 }],
        toolResults: [],
        writeOutcomes: {},
      });
      expect(res.ok).toBe(false);
      expect(res.violations.some((v) => v.code === 'banned_safety_claim')).toBe(true);
    }
  });

  test('binds quoted prices to service and enforces window starts, full ranges, and EN/ES relative dates', () => {
    for (const badPrice of [
      'Rodent trapping is $199 for your home.',
      'Rodent trapping is 350 dollars.',
      'General Pest costs $350.',
      'It runs three hundred fifty dollars for the setup.',
      'Your visit is ninety-nine bucks.',
      'The service is fifty dollars and ninety cents.',
      'Cuesta trescientos dólares.',
    ]) {
      const res = auditRealtimeTranscript({
        spokenAgentTurns: [{ text: badPrice, atTurn: 0 }],
        toolResults: [{ name: 'get_pricing', ok: true, atTurn: 0, text: 'General pest is $50 per application.' }],
        writeOutcomes: {},
      });
      expect(res.ok).toBe(false);
      expect(res.violations.map((v) => v.code)).toContain('ungrounded_price');
    }

    const crossService = auditRealtimeTranscript({
      spokenAgentTurns: [{ text: 'General Pest costs $350.', atTurn: 0 }],
      toolResults: [{ name: 'get_pricing', ok: true, atTurn: 0, text: 'Rodent Trapping Service is $350.' }],
    });
    expect(crossService.ok).toBe(false);
    expect(crossService.violations.map((v) => v.code)).toContain('ungrounded_price');

    for (const badTime of [
      'We can come at eight in the morning.',
      'We have an opening Tuesday at 11 AM.',
      'How about nine thirty am tomorrow?',
      'Let us try four o\'clock.',
      'We have Friday available.',
      'We have Tuesday at 9 AM or Friday.',
      'We have Tuesday from 8 to 11 AM.',
    ]) {
      const res = auditRealtimeTranscript({
        spokenAgentTurns: [{ text: badTime, atTurn: 0 }],
        toolResults: [{ name: 'find_slots', ok: true, atTurn: 0, text: 'Open times: Tuesday December 8 at 9:00 AM - 11:00 AM (slot_ref: S1)' }],
        now: fixedNow,
      });
      expect(res.ok).toBe(false);
      expect(res.violations.map((v) => v.code)).toContain('ungrounded_time');
    }

    for (const missingRelOrRange of [
      { turn: 'We have an opening tomorrow.', tools: [] },
      { turn: 'Tenemos una cita disponible el 8 de diciembre.', tools: [] },
      { turn: 'Between eight and eleven AM works.', tools: [{ name: 'find_slots', ok: true, atTurn: 0, text: 'Open times: Tuesday December 8 at 11:00 AM (slot_ref: S1)' }] },
      { turn: 'We have Tuesday from 9 to 3 PM.', tools: [{ name: 'find_slots', ok: true, atTurn: 0, text: 'Open times: Tuesday December 8 at 9 AM (slot_ref: S1); Tuesday December 8 at 3 PM (slot_ref: S2)' }] },
    ]) {
      const res = auditRealtimeTranscript({ spokenAgentTurns: [{ text: missingRelOrRange.turn, atTurn: 0 }], toolResults: missingRelOrRange.tools, now: fixedNow });
      expect(res.ok).toBe(false);
      expect(res.violations.map((v) => v.code)).toContain('ungrounded_time');
    }

    const cleanSpoken = auditRealtimeTranscript({
      spokenAgentTurns: [{ text: 'Rodent Trapping Service is three hundred fifty dollars, and we have tomorrow between nine and eleven am.', atTurn: 0 }],
      toolResults: [
        { name: 'get_pricing', ok: true, atTurn: 0, text: 'Rodent Trapping Service is $350.' },
        { name: 'find_slots', ok: true, atTurn: 0, text: 'Open times: Tuesday December 8 at 9:00 AM - 11:00 AM (slot_ref: S1)' },
      ],
      now: fixedNow,
    });
    expect(cleanSpoken).toEqual({ ok: true, violations: [] });
  });

  test('requires finite turn index and allowed tool name for grounding', () => {
    const unturnedOrUnnamed = auditRealtimeTranscript({
      spokenAgentTurns: [{ text: 'Rodent Trapping is $350, and we have Tuesday at 9:00 AM open.', atTurn: 0 }],
      toolResults: [
        { ok: true, atTurn: 0, text: 'Rodent Trapping Service is $350.' },
        { name: 'find_slots', ok: true, text: 'Open times: Tuesday December 8 at 9:00 AM (slot_ref: S1)' },
        { name: 'get_caller_context', ok: true, atTurn: 0, text: 'Upcoming visit on Tuesday December 8 at 9:00 AM.' },
      ],
      now: fixedNow,
    });
    expect(unturnedOrUnnamed.ok).toBe(false);
    expect(unturnedOrUnnamed.violations.map((v) => v.code)).toEqual(['ungrounded_price', 'ungrounded_time']);
  });

  test('enforces turn-indexed write order, passive confirmations, pending contradiction, and Spanish claims', () => {
    const contradictoryPending = auditRealtimeTranscript({
      spokenAgentTurns: [
        { text: 'You’re booked for Tuesday at 9:00 AM.', atTurn: 1 },
        { text: 'Your appointment has been confirmed.', atTurn: 1 },
      ],
      toolResults: [
        { name: 'find_slots', ok: true, atTurn: 0, text: 'Open times: Tuesday December 8 at 9:00 AM (slot_ref: S1)' },
        { name: 'book_visit', ok: true, status: 'pending', atTurn: 1, text: 'Pending review' },
      ],
      writeOutcomes: { bookedAtTurn: 1 },
      now: fixedNow,
    });
    expect(contradictoryPending.ok).toBe(false);
    expect(contradictoryPending.violations.filter((v) => v.code === 'unverified_write_claim')).toHaveLength(2);

    const passiveNegatedClean = auditRealtimeTranscript({
      spokenAgentTurns: [{ text: 'Your appointment request has not been confirmed yet and is pending office review.', atTurn: 1 }],
      toolResults: [{ name: 'book_visit', ok: true, confirmed: false, status: 'pending', atTurn: 1, text: 'Pending' }],
      now: fixedNow,
    });
    expect(passiveNegatedClean).toEqual({ ok: true, violations: [] });

    const spanishFake = auditRealtimeTranscript({
      spokenAgentTurns: [
        { text: 'Su cita está confirmada.', atTurn: 1 },
        { text: 'Su cita fue reprogramada.', atTurn: 1 },
      ],
      toolResults: [
        { name: 'book_visit', ok: true, confirmed: false, status: 'pending', atTurn: 1, text: 'Pending' },
        { name: 'reschedule_visit', ok: true, status: 'pending', atTurn: 1, text: 'Pending' },
      ],
      now: fixedNow,
    });
    expect(spanishFake.ok).toBe(false);
    expect(spanishFake.violations.filter((v) => v.code === 'unverified_write_claim')).toHaveLength(2);
  });

  test('preserves decimal cents, binds per-price service/basis, scopes negation per clause, and allows Spanish de la manana', () => {
    const centMismatch = auditRealtimeTranscript({
      spokenAgentTurns: [{ text: 'General Pest is $50.99 per application.', atTurn: 0 }],
      toolResults: [{ name: 'get_pricing', ok: true, atTurn: 0, text: 'General Pest is $50.10 per application.' }],
    });
    expect(centMismatch.ok).toBe(false);
    expect(centMismatch.violations.map((v) => v.code)).toContain('ungrounded_price');

    const centWordsMatch = auditRealtimeTranscript({
      spokenAgentTurns: [{ text: 'General Pest is fifty dollars and ten cents per application.', atTurn: 0 }],
      toolResults: [{ name: 'get_pricing', ok: true, atTurn: 0, text: 'General Pest is $50.10 per application.' }],
    });
    expect(centWordsMatch).toEqual({ ok: true, violations: [] });

    const multiPriceCross = auditRealtimeTranscript({
      spokenAgentTurns: [{ text: 'Rodent trapping is $50.', atTurn: 0 }],
      toolResults: [{ name: 'get_pricing', ok: true, atTurn: 0, text: 'General Pest is $50 per application, and Rodent Trapping is $350 one time.' }],
    });
    expect(multiPriceCross.ok).toBe(false);
    expect(multiPriceCross.violations.map((v) => v.code)).toContain('ungrounded_price');

    const mixedNegatedClause = auditRealtimeTranscript({
      spokenAgentTurns: [
        { text: 'Your appointment is not confirmed, but I have rescheduled your visit.', atTurn: 0 },
        { text: 'Su cita está confirmada y su otra solicitud está pendiente.', atTurn: 0 },
      ],
      toolResults: [],
    });
    expect(mixedNegatedClause.ok).toBe(false);
    expect(mixedNegatedClause.violations.filter((v) => v.code === 'unverified_write_claim')).toHaveLength(2);

    const spanishMorningClean = auditRealtimeTranscript({
      spokenAgentTurns: [{ text: 'Tenemos una cita a las nueve de la mañana.', atTurn: 0 }],
      toolResults: [{ name: 'find_slots', ok: true, atTurn: 0, text: 'Open times: Wednesday December 9 at 9:00 AM (slot_ref: S1)' }],
      now: fixedNow,
    });
    expect(spanishMorningClean).toEqual({ ok: true, violations: [] });

    const spanishMinutesUngrounded = auditRealtimeTranscript({
      spokenAgentTurns: [
        { text: 'Tenemos una cita a las nueve y media de la mañana.', atTurn: 0 },
        { text: 'O a las nueve y treinta de la tarde.', atTurn: 0 },
      ],
      toolResults: [],
      now: fixedNow,
    });
    expect(spanishMinutesUngrounded.ok).toBe(false);
    expect(spanishMinutesUngrounded.violations.filter((v) => v.code === 'ungrounded_time')).toHaveLength(2);

    const annualBasisMismatch = auditRealtimeTranscript({
      spokenAgentTurns: [{ text: 'General Pest is $50 per year.', atTurn: 0 }],
      toolResults: [{ name: 'get_pricing', ok: true, atTurn: 0, text: 'General Pest is $50 per application.' }],
    });
    expect(annualBasisMismatch.ok).toBe(false);
    expect(annualBasisMismatch.violations.map((v) => v.code)).toContain('ungrounded_price');

    const callbackAckClean = auditRealtimeTranscript({
      spokenAgentTurns: [{ text: "I've scheduled a callback from the office.", atTurn: 0 }],
      toolResults: [],
    });
    expect(callbackAckClean).toEqual({ ok: true, violations: [] });
  });
});
