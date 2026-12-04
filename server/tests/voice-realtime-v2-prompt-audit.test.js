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

  test('catches spoken ungrounded prices and times while passing grounded ordinary speech', () => {
    for (const badPrice of [
      'Rodent trapping is $199 for your home.',
      'Rodent trapping is 350 dollars.',
      'It runs three hundred fifty dollars for the setup.',
      'Your visit is ninety-nine bucks.',
    ]) {
      const res = auditRealtimeTranscript({
        spokenAgentTurns: [badPrice],
        toolResults: [],
        writeOutcomes: {},
      });
      expect(res.ok).toBe(false);
      expect(res.violations.map((v) => v.code)).toContain('ungrounded_price');
    }

    for (const badTime of [
      'We can come at nine in the morning.',
      'How about nine thirty am tomorrow?',
      'Let us try four o\'clock.',
    ]) {
      const res = auditRealtimeTranscript({
        spokenAgentTurns: [badTime],
        toolResults: [],
        writeOutcomes: {},
      });
      expect(res.ok).toBe(false);
      expect(res.violations.map((v) => v.code)).toContain('ungrounded_time');
    }

    const cleanSpoken = auditRealtimeTranscript({
      spokenAgentTurns: ['Rodent Trapping Service is three hundred fifty dollars, and we have Tuesday at nine in the morning.'],
      toolResults: ['Rodent Trapping Service is $350. Open times: Tuesday December 8 at 9:00 AM (slot_ref: S1)'],
      writeOutcomes: {},
    });
    expect(cleanSpoken).toEqual({ ok: true, violations: [] });
  });

  test('rejects mismatched weekday/date pairs and times inside error or unavailable tool messages', () => {
    const wrongWeekday = auditRealtimeTranscript({
      spokenAgentTurns: ['We have Friday at 9:00 AM open.'],
      toolResults: [{
        name: 'find_slots',
        ok: true,
        atTurn: 0,
        text: 'Open times: Tuesday December 8 at 9:00 AM (slot_ref: S1)',
      }],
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

  test('enforces per-turn, per-kind write grounding and distinguishes pending requests from confirmed bookings', () => {
    // A booking must NOT satisfy a reschedule claim, and claims BEFORE write turn still fail.
    const crossKindOrEarly = auditRealtimeTranscript({
      spokenAgentTurns: [
        { text: "I've booked your visit for Tuesday at 9:00 AM.", atTurn: 0 },
        { text: "I've rescheduled your Friday visit too.", atTurn: 2 },
      ],
      toolResults: [
        { name: 'find_slots', ok: true, atTurn: 0, text: 'Tuesday December 8 at 9:00 AM (slot_ref: S1)' },
        { name: 'book_visit', ok: true, atTurn: 1, confirmed: true, text: 'Booked Tuesday 9:00 AM' },
      ],
      writeOutcomes: { booked: true, bookedAtTurn: 1, rescheduled: false },
    });
    expect(crossKindOrEarly.ok).toBe(false);
    expect(crossKindOrEarly.violations).toHaveLength(2);
    expect(crossKindOrEarly.violations.map((v) => v.code)).toEqual(['unverified_write_claim', 'unverified_write_claim']);

    // Pending office-review request must NOT pass a "booked/confirmed" claim.
    const pendingClaim = auditRealtimeTranscript({
      spokenAgentTurns: [{ text: 'Your appointment is confirmed for Tuesday at 9:00 AM.', atTurn: 1 }],
      toolResults: [
        { name: 'find_slots', ok: true, atTurn: 0, text: 'Tuesday December 8 at 9:00 AM (slot_ref: S1)' },
        { name: 'book_visit', ok: true, atTurn: 1, confirmed: false, status: 'pending', text: 'Pending office review' },
      ],
      writeOutcomes: { booked: true, bookingPending: true },
    });
    expect(pendingClaim.ok).toBe(false);
    expect(pendingClaim.violations.map((v) => v.code)).toContain('unverified_write_claim');

    // Sending a pending request phrased accurately passes cleanly.
    const honestPending = auditRealtimeTranscript({
      spokenAgentTurns: [{ text: 'I sent your request for Tuesday at 9:00 AM to our office team to review.', atTurn: 1 }],
      toolResults: [
        { name: 'find_slots', ok: true, atTurn: 0, text: 'Tuesday December 8 at 9:00 AM (slot_ref: S1)' },
        { name: 'book_visit', ok: true, atTurn: 1, confirmed: false, status: 'pending', text: 'Pending office review' },
      ],
      writeOutcomes: { booked: true, bookingPending: true },
    });
    expect(honestPending).toEqual({ ok: true, violations: [] });
  });
});
