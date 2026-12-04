const {
  defaultV2Greeting,
  AI_DISCLOSURE_RESPONSE_OPEN,
  AI_DISCLOSURE_RESPONSE_CLOSED,
  buildRealtimeV2Instructions,
  auditRealtimeTranscript,
} = require('../services/voice-agent/realtime-v2-prompt');

describe('realtime-v2-prompt & post-call truth audit', () => {
  test('uses normal Waves greeting without unprompted AI disclosure and responds honestly with transfer when asked', () => {
    const greeting = defaultV2Greeting();
    expect(greeting).toMatch(/Waves Pest Control/i);
    expect(greeting).not.toMatch(/\b(ai|automated|bot|robot)\b/i);

    const openPrompt = buildRealtimeV2Instructions({ officeOpen: true, allowlistEnabled: true });
    expect(openPrompt).toContain(AI_DISCLOSURE_RESPONSE_OPEN);
    expect(openPrompt).toContain('transfer_to_office');
    expect(openPrompt).toContain('Never ask callers to spell email addresses by voice');
    expect(openPrompt).toContain('per application');

    const closedPrompt = buildRealtimeV2Instructions({ officeOpen: false, allowlistEnabled: false });
    expect(closedPrompt).toContain(AI_DISCLOSURE_RESPONSE_CLOSED);
    expect(closedPrompt).toContain('Office status: CLOSED');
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

  test('catches ungrounded prices, times, and unverified booked/moved claims while passing grounded calls', () => {
    const ungroundedPrice = auditRealtimeTranscript({
      spokenAgentTurns: ['Rodent trapping is $199 for your home.'],
      toolResults: ['Rodent Trapping Service is $350.'],
      writeOutcomes: {},
    });
    expect(ungroundedPrice.ok).toBe(false);
    expect(ungroundedPrice.violations.map((v) => v.code)).toContain('ungrounded_price');

    const ungroundedTime = auditRealtimeTranscript({
      spokenAgentTurns: ['I can get someone out at 7:30 AM tomorrow.'],
      toolResults: ['Open times: 9:00 AM - 11:00 AM'],
      writeOutcomes: {},
    });
    expect(ungroundedTime.ok).toBe(false);
    expect(ungroundedTime.violations.map((v) => v.code)).toContain('ungrounded_time');

    const fakeBooking = auditRealtimeTranscript({
      spokenAgentTurns: ["I've booked your appointment for Friday."],
      toolResults: ['Slot S1 available at 10:00 AM'],
      writeOutcomes: { booked: false, rescheduled: false },
    });
    expect(fakeBooking.ok).toBe(false);
    expect(fakeBooking.violations.map((v) => v.code)).toContain('unverified_write_claim');

    const clean = auditRealtimeTranscript({
      spokenAgentTurns: ["Rodent Trapping Service is $350, and I've booked your visit for the 9:00 AM to 11:00 AM arrival window."],
      toolResults: ['Rodent Trapping Service is $350. Open 9:00 AM - 11:00 AM'],
      writeOutcomes: { booked: true, rescheduled: false },
    });
    expect(clean).toEqual({ ok: true, violations: [] });
  });
});
