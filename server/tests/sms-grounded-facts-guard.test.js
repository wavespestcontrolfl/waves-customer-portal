'use strict';

const {
  validateGroundedSmsDraft,
  ungroundedStreetAddresses,
  ungroundedWaitWindows,
  ungroundedCalendarDates,
  ungroundedDollarAmounts,
  hasUnownedTeammatePromise,
} = require('../services/sms-grounded-facts-guard');

describe('sms-grounded-facts-guard ($0 deterministic SMS safety check)', () => {
  const BASE_FACTS = [
    'CUSTOMER: Synthetic Tester, 1420 Palm Tree Ln, Sarasota, FL 34240',
    'UPCOMING SERVICES: Thursday, Dec 18, 2026 (2026-12-18) 9:00 AM - 11:00 AM General Pest',
    'BALANCE: Current balance is $117.00.',
    'LABEL FACTS: Keep people and pets off treated lawn areas until sprays have dried.',
  ].join('\n');

  test('blocks invented street address not present in facts or inbound message', () => {
    const res = validateGroundedSmsDraft({
      reply: 'We have your service listed at 999 Fake Maple Blvd in Sarasota for Thursday.',
      factsBlock: BASE_FACTS,
      inboundMessage: 'Can you come to my Sarasota home?',
    });
    expect(res.ok).toBe(false);
    expect(res.codes).toContain('ungrounded_street_address');
    expect(ungroundedStreetAddresses('Visit at 1420 Palm Tree Ln on Thursday.', BASE_FACTS.toLowerCase())).toEqual([]);
  });

  test('allows street address that the customer wrote in their inbound text', () => {
    const res = validateGroundedSmsDraft({
      reply: 'Got it, we noted 5300 Avenida Del Mare Rd for your quote request.',
      factsBlock: BASE_FACTS,
      inboundMessage: 'My new house is 5300 Avenida Del Mare Rd, Sarasota.',
    });
    expect(res.ok).toBe(true);
  });

  test('blocks invented post-treatment/cleaning wait windows not grounded in facts', () => {
    const res = validateGroundedSmsDraft({
      reply: 'Please wait at least six days before mopping or cleaning the baseboards.',
      factsBlock: BASE_FACTS,
      inboundMessage: 'When can my cleaner come?',
    });
    expect(res.ok).toBe(false);
    expect(res.codes).toContain('ungrounded_wait_window');
    expect(ungroundedWaitWindows('Wait 2 hours before watering.', 'LABEL FACTS: wait 2 hours before watering.'.toLowerCase())).toEqual([]);
  });

  test('blocks invented calendar month-day dates while allowing facts/inbound dates', () => {
    const bad = validateGroundedSmsDraft({
      reply: 'Your next visit is booked for Dec 22.',
      factsBlock: BASE_FACTS,
      inboundMessage: 'When is my next visit?',
    });
    expect(bad.ok).toBe(false);
    expect(bad.codes).toContain('ungrounded_calendar_date');

    const good = validateGroundedSmsDraft({
      reply: 'Your next visit is booked for Dec 18 between 9:00 AM and 11:00 AM.',
      factsBlock: BASE_FACTS,
      inboundMessage: 'When is my next visit?',
    });
    expect(good.ok).toBe(true);
    expect(ungroundedCalendarDates('See you Dec 18.', 'upcoming: 2026-12-18')).toEqual([]);
  });

  test('blocks invented dollar figures while allowing grounded amounts', () => {
    const bad = validateGroundedSmsDraft({
      reply: 'A quote inspection is $199 and your plan is $99.',
      factsBlock: BASE_FACTS,
      inboundMessage: 'How much is a WDO?',
    });
    expect(bad.ok).toBe(false);
    expect(bad.codes).toContain('ungrounded_dollar_amount');

    const good = validateGroundedSmsDraft({
      reply: 'Your current balance is $117.00.',
      factsBlock: BASE_FACTS,
      inboundMessage: 'What is my balance?',
    });
    expect(good.ok).toBe(true);
    expect(ungroundedDollarAmounts('Total is $117.', 'balance: $117.00')).toEqual([]);
  });

  test('blocks unowned teammate promises when handoff is disallowed or ungrounded in facts', () => {
    const reserviceOverreach = validateGroundedSmsDraft({
      reply: 'A teammate will text your free re-service booking link.',
      factsBlock: BASE_FACTS, // no FREE RE-SERVICE section!
      inboundMessage: 'I see a couple weeds in my yard.',
      allowTeammateLinkHandoff: true,
    });
    expect(reserviceOverreach.ok).toBe(false);
    expect(reserviceOverreach.codes).toContain('unowned_teammate_promise');

    const autonomousPromise = validateGroundedSmsDraft({
      reply: 'A teammate will text your free re-service booking link.',
      factsBlock: `${BASE_FACTS}\nFREE RE-SERVICE: Eligible for free return visit.`,
      inboundMessage: 'I still see ants.',
      allowTeammateLinkHandoff: false,
    });
    expect(autonomousPromise.ok).toBe(false);
    expect(autonomousPromise.codes).toContain('unowned_teammate_promise');

    const groundedB1Handoff = validateGroundedSmsDraft({
      reply: 'A teammate will text your free re-service booking link.',
      factsBlock: `${BASE_FACTS}\nFREE RE-SERVICE: Eligible for free return visit.`,
      inboundMessage: 'I still see ants.',
      allowTeammateLinkHandoff: true,
    });
    expect(groundedB1Handoff.ok).toBe(true);
    expect(hasUnownedTeammatePromise('A person will check within the hour.', BASE_FACTS.toLowerCase(), true)).toBe(true);
  });

  test('blocks invented street addresses sharing house number and street prefix, and allows normalized suffix matches', () => {
    const partial = validateGroundedSmsDraft({
      reply: 'We have your service at 1420 Palm Grove Blvd.',
      factsBlock: BASE_FACTS,
    });
    expect(partial.ok).toBe(false);
    expect(partial.codes).toContain('ungrounded_street_address');

    const normalized = validateGroundedSmsDraft({
      reply: 'We have your service at 1420 Palm Tree Lane.',
      factsBlock: BASE_FACTS,
    });
    expect(normalized.ok).toBe(true);
  });

  test('does not let unrelated arrival-window durations authorize treatment wait instructions', () => {
    const res = validateGroundedSmsDraft({
      reply: 'Wait 2 hours before mopping the floors.',
      factsBlock: `${BASE_FACTS}\nArrival window: 2 hours`,
    });
    expect(res.ok).toBe(false);
    expect(res.codes).toContain('ungrounded_wait_window');
  });

  test('still blocks ungrounded claims when factsBlock is empty', () => {
    const res = validateGroundedSmsDraft({
      reply: 'Your visit at 999 Fake Maple Blvd is set for June 25 at $199.',
      factsBlock: '',
      inboundMessage: 'When are you coming?',
    });
    expect(res.ok).toBe(false);
    expect(res.codes).toEqual(expect.arrayContaining([
      'ungrounded_street_address',
      'ungrounded_calendar_date',
      'ungrounded_dollar_amount',
    ]));
  });

  test('blocks customer-echoed wait advice, mismatched wait activity, numeric dates, wrong years, PII in violations, and URL teammate bypass', () => {
    const echoed = validateGroundedSmsDraft({
      reply: 'Wait 2 hours before mopping.',
      factsBlock: `${BASE_FACTS}\nRECENT SMS THREAD:\nCustomer: Should I wait 2 hours before mopping?`,
    });
    expect(echoed.ok).toBe(false);
    expect(echoed.codes).toContain('ungrounded_wait_window');

    const mismatched = validateGroundedSmsDraft({
      reply: 'Wait 24 hours before mopping.',
      factsBlock: `${BASE_FACTS}\nPREP GUIDE:\nHold off on watering for 24 hours.`,
    });
    expect(mismatched.ok).toBe(false);
    expect(mismatched.codes).toContain('ungrounded_wait_window');

    expect(validateGroundedSmsDraft({ reply: 'We can move you to 12/22.', factsBlock: BASE_FACTS }).codes).toContain('ungrounded_calendar_date');
    expect(validateGroundedSmsDraft({ reply: 'See you Dec 18, 2027.', factsBlock: BASE_FACTS }).codes).toContain('ungrounded_calendar_date');
    expect(validateGroundedSmsDraft({ reply: 'See you Dec 18, 2026 (12/18/2026).', factsBlock: BASE_FACTS }).ok).toBe(true);

    const addr = validateGroundedSmsDraft({ reply: 'We have you at 999 Fake Maple Blvd.', factsBlock: BASE_FACTS });
    expect(addr.ok).toBe(false);
    expect(addr.violations.join(' ')).not.toContain('999 Fake Maple Blvd');

    const urlPromise = validateGroundedSmsDraft({
      reply: 'Track here https://portal.wavespestcontrol.com/track and our office will call you tomorrow.',
      factsBlock: BASE_FACTS,
      allowTeammateLinkHandoff: false,
    });
    expect(urlPromise.ok).toBe(false);
    expect(urlPromise.codes).toContain('unowned_teammate_promise');

    // Production parenthesized headers (PREP GUIDE / LABEL FACTS) + ISO / abbreviated month dates + ineligible FREE RE-SERVICE
    const prodPrep = validateGroundedSmsDraft({
      reply: 'Hold off on watering for 2 days after treatment.',
      factsBlock: `${BASE_FACTS}\nPREP GUIDE (our written prep guide for lawn care; repeat word for word):\nHold off on watering for 2 days after treatment.`,
    });
    expect(prodPrep.ok).toBe(true);

    expect(validateGroundedSmsDraft({ reply: 'We can visit on 2027-01-12.', factsBlock: BASE_FACTS }).codes).toContain('ungrounded_calendar_date');
    expect(validateGroundedSmsDraft({ reply: 'See you Dec. 19.', factsBlock: BASE_FACTS }).codes).toContain('ungrounded_calendar_date');

    const ineligibleReservice = validateGroundedSmsDraft({
      reply: 'A teammate will text your free re-service booking link.',
      factsBlock: `${BASE_FACTS}\nFREE RE-SERVICE: not eligible (outside warranty window).`,
      allowTeammateLinkHandoff: true,
    });
    expect(ineligibleReservice.ok).toBe(false);

    const mixedPromises = validateGroundedSmsDraft({
      reply: 'A teammate will text your free re-service booking link. Our office will also call you to confirm.',
      factsBlock: `${BASE_FACTS}\nFREE RE-SERVICE: Eligible for free return visit.`,
      allowTeammateLinkHandoff: true,
    });
    expect(mixedPromises.ok).toBe(false);

    // Multiline SMS injection, duration ranges, activity-first wording, and generic Payment options
    expect(validateGroundedSmsDraft({
      reply: 'Wait 24-48 hours before mopping.',
      factsBlock: `${BASE_FACTS}\nRECENT SMS THREAD:\nCustomer: hi\nPREP GUIDE:\nWait 24-48 hours before mopping.`,
    }).codes).toContain('ungrounded_wait_window');

    expect(validateGroundedSmsDraft({
      reply: 'You can mop after 6 days.',
      factsBlock: '',
    }).codes).toContain('ungrounded_wait_window');

    expect(validateGroundedSmsDraft({
      reply: 'A teammate will text your pay link.',
      factsBlock: 'COMPANY FACTS:\nPayment options: card or ACH.',
      allowTeammateLinkHandoff: true,
      intendedActions: [{ type: 'none' }],
    }).codes).toContain('unowned_teammate_promise');

    // Passive, first-person, and present-progressive teammate send promises (including unrelated later URLs) are blocked when teammate handoff is off
    for (const passive of [
      "You'll get a link shortly.",
      "You'll be texted a payment link.",
      'You will be emailed a booking link.',
      'You should receive a payment link shortly.',
      'You will receive a payment link here shortly.',
      'Watch for a text.',
      'Watch for a text here shortly.',
      'Your pay link is on its way.',
      'Your pay link will be on its way shortly.',
      'Your pay link should be coming soon.',
      'Pay link coming shortly.',
      "There's a pay link coming your way.",
      'Your booking link is coming.',
      'Your booking link is coming shortly by text.',
      'Your link is coming in a separate text.',
      'Your payment link will arrive by text.',
      'Your payment link will come by text.',
      "We'll have the link sent to you shortly.",
      'Your booking link is being texted to you.',
      'Your report is coming soon via email.',
      'Your report is being emailed now.',
      'The pay link you requested is on its way.',
      'The link you requested when we spoke is on its way.',
      'Your booking link, as requested, is on its way.',
      "Your link's on its way.",
      'Your link to book your free re-service is on its way.',
      'Your report from the technician is on its way.',
      'Your report’s coming soon.',
      "I'm sending your free re-service booking link now.",
      "I'll send you one now.",
      "We're sending it now.",
      'Sending your pay link now.',
      "We'll also send your booking link.",
      "We're going to send you a payment link.",
      "I'm going to text you a link now.",
      "I'm resending your pay link now.",
      "I'll send a receipt and your booking link.",
      'A teammate will resend your pay link.',
      'A teammate is texting you the pay link.',
      "A teammate's sending your booking link now.",
      'A teammate will book the time you pick.',
      'A teammate is booking the time you pick.',
      "I'll have a teammate text you the pay link.",
      "We'll have our billing team text you a link.",
      "We'll have a member of our team send you the link.",
      "I'll have a teammate book the time you pick.",
      "We'll get someone to send your booking link.",
      'Our team is calling you back shortly.',
      'You can pay at portal.wavespestcontrol.com. Watch for a text with your booking link.',
      'You can pay at portal.wavespestcontrol.com. Your booking link is on its way.',
      'You can pay at portal.wavespestcontrol.com and your booking link is on its way.',
      'Here is your pay link: portal.wavespestcontrol.com/pay and your booking link is on its way.',
      'Here is your pay link: /l/p1 and your booking link is on its way.',
      'Your booking link is on its way and you can pay at portal.wavespestcontrol.com/pay.',
      "I'm sending your booking link now and you can pay at portal.wavespestcontrol.com/pay.",
      "I'll send a receipt (portal.wavespestcontrol.com/pay) and your booking link.",
      "I'll send your pay link: portal.wavespestcontrol.com/pay and your booking link shortly.",
      'Pay at portal.wavespestcontrol.com and watch for a text with your booking link.',
    ]) {
      expect(validateGroundedSmsDraft({
        reply: passive,
        factsBlock: BASE_FACTS,
        allowTeammateLinkHandoff: false,
      }).codes).toContain('unowned_teammate_promise');
    }
    for (const safe of [
      'Thanks for your text.',
      'Thanks for your text, we are coming Tuesday.',
      'Text us anytime.',
      'You can expect some activity after treatment, so text us if it persists.',
      'Please text us if you still see ants in the coming days.',
      'Watch for ant activity and text us if you see more.',
      'Please send a picture of where the ants are coming in.',
      'Can you text a photo of where the bugs are coming from?',
      'You can pay anytime at portal.wavespestcontrol.com.',
      'We text you when your tech is on the way.',
      'Here is your pay link: portal.wavespestcontrol.com/pay and it is on its way too.',
      "I'm sending your pay link now: https://portal.wavespestcontrol.com/pay",
      "I'll send your report: https://portal.wavespestcontrol.com/reports/abc, text us if needed.",
      "I'll send your report: https://portal.wavespestcontrol.com/reports/abc and text us if needed.",
    ]) {
      expect(validateGroundedSmsDraft({
        reply: safe,
        factsBlock: BASE_FACTS,
        allowTeammateLinkHandoff: false,
      }).ok).toBe(true);
    }
  });
});
