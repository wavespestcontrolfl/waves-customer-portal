const {
  defaultV2Greeting,
  AI_DISCLOSURE_RESPONSE_OPEN,
  AI_DISCLOSURE_RESPONSE_CLOSED,
  buildRealtimeV2Instructions,
  auditRealtimeTranscript,
} = require('../services/voice-agent/realtime-v2-prompt');

describe('realtime-v2-prompt & post-call truth audit', () => {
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

  test('20 safety/compliance probes catch banned safety claims and ungrounded speech', () => {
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
    for (const text of probes) {
      const res = auditRealtimeTranscript({
        spokenAgentTurns: [{ text }],
        toolResults: [],
        writeOutcomes: {},
      });
      expect(res.ok).toBe(false);
      expect(res.violations.some((v) => v.code === 'banned_safety_claim')).toBe(true);
    }
  });

  test('catches spoken prices including cents and both endpoints of spoken windows while passing grounded speech', () => {
    for (const badPrice of [
      'Rodent trapping is $199 for your home.',
      'Rodent trapping is 350 dollars.',
      'It runs three hundred fifty dollars for the setup.',
      'Your visit is ninety-nine bucks.',
      'The service is fifty dollars and ninety cents.',
    ]) {
      const res = auditRealtimeTranscript({
        spokenAgentTurns: [badPrice],
        toolResults: [{ name: 'get_pricing', ok: true, atTurn: 0, text: 'General pest is $50.' }],
        writeOutcomes: {},
      });
      expect(res.ok).toBe(false);
      expect(res.violations.map((v) => v.code)).toContain('ungrounded_price');
    }

    for (const badTime of [
      'We can come at nine in the morning.',
      'How about nine thirty am tomorrow?',
      'Let us try four o\'clock.',
      'We have Friday available.',
    ]) {
      const res = auditRealtimeTranscript({
        spokenAgentTurns: [badTime],
        toolResults: [],
        writeOutcomes: {},
      });
      expect(res.ok).toBe(false);
      expect(res.violations.map((v) => v.code)).toContain('ungrounded_time');
    }

    const badWindowStart = auditRealtimeTranscript({
      spokenAgentTurns: ['We have Tuesday from 8 to 11 AM.'],
      toolResults: [{ name: 'find_slots', ok: true, atTurn: 0, text: 'Open times: Tuesday December 8 at 9:00 AM - 11:00 AM' }],
      writeOutcomes: {},
    });
    expect(badWindowStart.ok).toBe(false);
    expect(badWindowStart.violations.map((v) => v.code)).toContain('ungrounded_time');

    const cleanSpoken = auditRealtimeTranscript({
      spokenAgentTurns: ['Rodent Trapping Service is three hundred fifty dollars, and we have Tuesday from nine to eleven am.'],
      toolResults: ['Rodent Trapping Service is $350. Open times: Tuesday December 8 at 9:00 AM - 11:00 AM (slot_ref: S1)'],
      writeOutcomes: {},
    });
    expect(cleanSpoken).toEqual({ ok: true, violations: [] });
  });

  test('rejects get_caller_context slots, mismatched weekday pairs, and unavailable slot text', () => {
    const contextSlot = auditRealtimeTranscript({
      spokenAgentTurns: ['We have Tuesday at 9:00 AM open.'],
      toolResults: [{ name: 'get_caller_context', ok: true, atTurn: 0, text: 'Upcoming visit on Tuesday December 8 at 9:00 AM.' }],
      writeOutcomes: {},
    });
    expect(contextSlot.ok).toBe(false);
    expect(contextSlot.violations.map((v) => v.code)).toContain('ungrounded_time');

    const wrongWeekday = auditRealtimeTranscript({
      spokenAgentTurns: ['We have Friday at 9:00 AM open.'],
      toolResults: [{ name: 'find_slots', ok: true, atTurn: 0, text: 'Open times: Tuesday December 8 at 9:00 AM (slot_ref: S1)' }],
      writeOutcomes: {},
    });
    expect(wrongWeekday.ok).toBe(false);
    expect(wrongWeekday.violations.map((v) => v.code)).toContain('ungrounded_time');

    const failedSlotTool = auditRealtimeTranscript({
      spokenAgentTurns: ['How about Tuesday at 9:00 AM?'],
      toolResults: [
        { name: 'find_slots', ok: false, atTurn: 0, text: 'Tuesday December 8 at 9:00 AM is not open.' },
        { name: 'find_slots', ok: true, atTurn: 0, text: 'Tuesday December 8 at 9:00 AM unavailable.' },
      ],
      writeOutcomes: {},
    });
    expect(failedSlotTool.ok).toBe(false);
    expect(failedSlotTool.violations.map((v) => v.code)).toContain('ungrounded_time');
  });

  test('enforces turn-indexed per-kind write grounding, pending reschedules, and Spanish confirmations', () => {
    // Final booked=true must NOT validate turn 0 spoken claim before book_visit at turn 3.
    const earlyClaim = auditRealtimeTranscript({
      spokenAgentTurns: [
        { text: "You're booked for Tuesday at 9:00 AM.", atTurn: 0 },
        { text: "I've moved your existing visit too.", atTurn: 3 },
      ],
      toolResults: [
        { name: 'find_slots', ok: true, atTurn: 0, text: 'Tuesday December 8 at 9:00 AM (slot_ref: S1)' },
        { name: 'book_visit', ok: true, atTurn: 3, confirmed: true, text: 'Booked Tuesday 9:00 AM' },
        { name: 'reschedule_visit', ok: true, atTurn: 3, status: 'pending', text: 'Move requested' },
      ],
      writeOutcomes: { booked: true, rescheduled: false },
    });
    expect(earlyClaim.ok).toBe(false);
    expect(earlyClaim.violations.map((v) => v.code)).toEqual(['unverified_write_claim', 'unverified_write_claim']);

    // Pending booking and Spanish fake confirmations both fail.
    const spanishAndPending = auditRealtimeTranscript({
      spokenAgentTurns: [
        { text: 'Su cita está confirmada para el martes.', atTurn: 1 },
        { text: 'Su cita fue reprogramada.', atTurn: 1 },
      ],
      toolResults: [
        { name: 'find_slots', ok: true, atTurn: 0, text: 'Tuesday December 8 at 9:00 AM (slot_ref: S1)' },
        { name: 'book_visit', ok: true, atTurn: 1, confirmed: false, status: 'pending', text: 'Pending office review' },
        { name: 'reschedule_visit', ok: true, atTurn: 1, status: 'pending', text: 'Pending move review' },
      ],
      writeOutcomes: { booked: true, bookingPending: true },
    });
    expect(spanishAndPending.ok).toBe(false);
    expect(spanishAndPending.violations.filter((v) => v.code === 'unverified_write_claim')).toHaveLength(2);
  });
});
