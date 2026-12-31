const {
  CUSTOMER_SMS_TRIAGE_WORKFLOW,
  classifyCustomerSmsTriageIntent,
  classifyEstimateSmsIntent,
  classifyServiceSchedulingSmsIntent,
  extractShortCode,
  normalizePhoneLast10,
  routeEstimateOrCustomerReply,
} = require('../services/estimate-conversion-agent');

describe('estimate conversion agent shadow decisions', () => {
  const estimate = {
    id: 'estimate-1',
    customer_name: 'Paul Stratton',
    status: 'viewed',
    waveguard_tier: 'bronze',
  };

  test('detects Paul-style estimate acceptance and keeps scheduling/billing guarded', () => {
    const decision = classifyEstimateSmsIntent(
      'Ok. I think I will give your team a try. Can we look to start the week of June 8th?',
      { estimate }
    );

    expect(decision).toMatchObject({
      intent: 'accepted_estimate_by_text',
      confidence: expect.any(Number),
      suggestedMessage: expect.stringContaining('openings for that week'),
    });
    expect(decision.confidence).toBeGreaterThanOrEqual(0.9);
    expect(decision.recommendedActions).toEqual(expect.arrayContaining([
      'mark_conversion_intent',
      'mark_estimate_accepted_after_review',
      'link_lead_to_estimate',
      'propagate_waveguard_tier',
      'offer_calendar_slots_for_requested_window',
    ]));
    expect(decision.autoActionsAllowed).toEqual(expect.arrayContaining([
      'mark_conversion_intent',
      'link_lead_to_estimate',
      'set_next_follow_up',
    ]));
    expect(decision.blockedActions).toEqual(expect.arrayContaining([
      'silently_schedule_without_confirmed_slot',
      'create_subscription',
      'charge_card',
    ]));
    expect(decision.safetyFlags).toEqual(expect.arrayContaining([
      'billing_invoice_only',
      'never_create_subscription',
      'scheduling_requires_explicit_slot',
    ]));
  });

  test('answers first-visit home access without inventing a booked slot', () => {
    const decision = classifyEstimateSmsIntent(
      'I can start any time, I just do not need to have it start for a couple weeks. Do I need to be home for the 1st visit?',
      { estimate }
    );

    expect(decision.recommendedActions).toEqual(expect.arrayContaining([
      'answer_home_access_question',
      'offer_calendar_slots_for_requested_window',
    ]));
    expect(decision.suggestedMessage).toContain('do not need to be home');
    expect(decision.blockedActions).toContain('silently_schedule_without_confirmed_slot');
  });

  test('skips unrelated texts without an estimate context', () => {
    const decision = classifyEstimateSmsIntent('Thanks, have a good day', {});
    expect(decision.intent).toBeNull();
    expect(decision.recommendedActions).toEqual([]);
  });

  test('skips unrelated courtesy texts even with an estimate context', () => {
    const decision = classifyEstimateSmsIntent('Great! Thank you', { estimate });
    expect(decision.intent).toBeNull();
    expect(decision.recommendedActions).toEqual([]);
  });

  test('keeps general estimate questions but gives them a draft action', () => {
    const decision = classifyEstimateSmsIntent('How much would it be to add lawn pest control later?', { estimate });
    expect(decision.intent).toBe('estimate_question');
    expect(decision.recommendedActions).toEqual(expect.arrayContaining(['draft_estimate_question_reply']));
    expect(decision.autoActionsAllowed).toEqual(expect.arrayContaining(['draft_estimate_question_reply']));
  });

  test('does not treat casual start phrasing as a scheduling window', () => {
    const decision = classifyEstimateSmsIntent(
      "Turner may be free but they did not even look at the attic space for the boracare! Guess we have to start somewhere",
      {}
    );
    expect(decision.intent).toBeNull();
    expect(decision.recommendedActions).toEqual([]);
  });

  test('routes existing-customer availability replies to service scheduling', () => {
    const customer = { id: 'customer-1', first_name: 'Dale', last_name: 'Brush' };
    const routed = routeEstimateOrCustomerReply(
      "Wednesday or Friday morning would work. If you're not free then, next week Monday, Wednesday morning.",
      { customer }
    );

    expect(routed.workflow).toBe('service_scheduling_sms');
    expect(routed.decision).toMatchObject({
      intent: 'service_scheduling_window_reply',
      confidence: expect.any(Number),
      suggestedMessage: null,
      metadata: {
        scenarioLabel: 'scheduling_multi_window',
      },
    });
    expect(routed.decision.metadata).not.toHaveProperty('offeredWindows');
    expect(routed.decision.recommendedActions).toEqual(expect.arrayContaining([
      'draft_service_scheduling_reply',
      'check_route_availability',
      'confirm_service_window_after_review',
    ]));
    expect(routed.decision.autoActionsAllowed).toEqual(['draft_service_scheduling_reply']);
    expect(routed.decision.blockedActions).toEqual(expect.arrayContaining([
      'silently_schedule_without_confirmed_slot',
      'create_subscription',
      'charge_card',
    ]));
  });

  test('does not route estimate acceptance with timing into service scheduling', () => {
    const customer = { id: 'customer-1', first_name: 'Paul' };
    const routed = routeEstimateOrCustomerReply(
      'Ok. I think I will give your team a try. Can we start the week of June 8th?',
      { customer, estimate }
    );

    expect(routed.workflow).toBe('estimate_conversion_sms');
    expect(routed.decision.intent).toBe('accepted_estimate_by_text');
  });

  test('recent scheduling prompt can route service scheduling even with an old open estimate', () => {
    const customer = { id: 'customer-1', first_name: 'Dale' };
    const routed = routeEstimateOrCustomerReply(
      'Wednesday or Friday morning would work.',
      {
        customer,
        estimate,
        recentSmsThread: [
          { direction: 'outbound', body: 'Ok, what availability do you have? We will adjust around your schedule.' },
          { direction: 'inbound', body: 'Wednesday or Friday morning would work.' },
        ],
      }
    );

    expect(routed.workflow).toBe('service_scheduling_sms');
    expect(routed.decision.reasoningSummary).toContain('recent service scheduling prompt');
  });

  test('active scheduling thread accepts time-only availability replies', () => {
    const customer = { id: 'customer-1', first_name: 'Dale' };
    const context = {
      customer,
      recentSmsThread: [
        { direction: 'outbound', body: 'What time works for you?' },
      ],
    };

    const timeOnly = routeEstimateOrCustomerReply('9am works', context);
    const partOfDay = routeEstimateOrCustomerReply('morning is fine', context);

    expect(timeOnly.workflow).toBe('service_scheduling_sms');
    expect(timeOnly.decision.metadata.scenarioLabel).toBe('scheduling_time_only');
    expect(timeOnly.decision.suggestedMessage).toBeNull();
    expect(partOfDay.workflow).toBe('service_scheduling_sms');
    expect(partOfDay.decision.metadata.scenarioLabel).toBe('scheduling_time_only');
    expect(partOfDay.decision.suggestedMessage).toBeNull();
  });

  test('weather reschedule texts route to service scheduling with no template draft', () => {
    const routed = routeEstimateOrCustomerReply('Looks like rain is headed here. Do we need to reschedule?', {
      customer: { id: 'customer-1', first_name: 'Dale' },
      recentSmsThread: [
        { direction: 'outbound', body: 'We are on the route this morning.' },
      ],
    });

    expect(routed.workflow).toBe('service_scheduling_sms');
    expect(routed.decision).toMatchObject({
      intent: 'service_reschedule_weather_question',
      metadata: { scenarioLabel: 'rain_reschedule' },
      suggestedMessage: null,
    });
  });

  test('bare reschedule request is not mislabeled as weather reschedule', () => {
    const routed = routeEstimateOrCustomerReply('Can we reschedule?', {
      customer: { id: 'customer-1', first_name: 'Dale' },
    });

    expect(routed.workflow).toBe(CUSTOMER_SMS_TRIAGE_WORKFLOW);
    expect(routed.decision.intent).toBe('customer_nudge_needs_reply');
    expect(routed.decision.metadata.scenarioLabel).toBe('customer_nudge');
    expect(routed.decision.suggestedMessage).toBeNull();
  });

  test('service scheduling classifier requires an existing customer scheduling signal', () => {
    expect(classifyServiceSchedulingSmsIntent('Wednesday morning works', {}).intent).toBeNull();
    expect(classifyServiceSchedulingSmsIntent('Thanks for the update', { customer: { id: 'customer-1' } }).intent).toBeNull();
  });

  test('triage queues customer nudges that do not match specialized workflows', () => {
    const routed = routeEstimateOrCustomerReply('Hey Adam?', {
      customer: { id: 'customer-1', first_name: 'Jess' },
    });

    expect(routed.workflow).toBe(CUSTOMER_SMS_TRIAGE_WORKFLOW);
    expect(routed.decision).toMatchObject({
      intent: 'customer_nudge_needs_reply',
      suggestedMessage: null,
      metadata: { scenarioLabel: 'customer_nudge' },
    });
    expect(routed.decision.recommendedActions).toEqual(expect.arrayContaining([
      'review_thread_context',
      'draft_customer_reply',
    ]));
    expect(routed.decision.blockedActions).toContain('send_without_human_review');
  });

  test('triage captures courtesy replies as no reply needed', () => {
    const decision = classifyCustomerSmsTriageIntent('Thank you!', {
      customer: { id: 'customer-1', first_name: 'Dale' },
    });

    expect(decision).toMatchObject({
      intent: 'no_reply_needed',
      suggestedMessage: null,
      metadata: { scenarioLabel: 'no_reply_needed', noReplyNeeded: true },
    });
    expect(decision.recommendedActions).toEqual(['mark_no_reply_needed']);
  });

  test('triage requires lookup for unknown senders', () => {
    const routed = routeEstimateOrCustomerReply('Ugh, we are going to see what we can accomplish', {});

    expect(routed.workflow).toBe(CUSTOMER_SMS_TRIAGE_WORKFLOW);
    expect(routed.decision).toMatchObject({
      intent: 'needs_customer_lookup',
      suggestedMessage: null,
      metadata: { scenarioLabel: 'unknown_sender' },
    });
    expect(routed.decision.safetyFlags).toContain('needs_customer_lookup');
  });

  describe('service issues outrank the estimate and scheduling lanes', () => {
    const context = { customer: { id: 'customer-1', first_name: 'Louis' }, estimate };

    test.each([
      'Adam never confirmed he went back to home a few weeks ago to spray in the rear lanai',
      'There are still ants all over my lanai',
      'The webs by the front door are back already',
      'Your tech left the lanai door open and my dog got out',
      'Can someone call me? My dog is sick after you sprayed the shrubs',
      'I was charged twice for the lanai treatment',
      "I'm going to go ahead and cancel",
      'Nobody showed up Tuesday morning',
      'He didn\u2019t come back to do the lanai',
    ])('%s', (body) => {
      const routed = routeEstimateOrCustomerReply(body, context);
      expect(routed.workflow).toBe(CUSTOMER_SMS_TRIAGE_WORKFLOW);
      expect(routed.decision).toMatchObject({ intent: 'customer_issue_needs_review', suggestedMessage: null });
    });

    test.each([
      ["What's included in a typical visit?", 'estimate_question'],
      ['Do you treat ants in the back yard and lanai?', 'estimate_question'],
      ['No problem, go ahead and start the service', 'accepted_estimate_by_text'],
      ['Sorry I missed your call. Sign me up', 'accepted_estimate_by_text'],
    ])('%s stays in the estimate lane', (body, intent) => {
      expect(routeEstimateOrCustomerReply(body, context).decision.intent).toBe(intent);
    });

    test.each([
      'No problem, late morning Tuesday works',
      'I need to cancel Tuesday, can we do Friday instead?',
    ])('%s stays in the scheduling lane', (body) => {
      expect(routeEstimateOrCustomerReply(body, { customer: context.customer }).workflow).toBe('service_scheduling_sms');
    });
  });

  test('extracts short-code estimate links and normalizes phones', () => {
    expect(extractShortCode('Hello Paul! Your estimate is ready: https://portal.wavespestcontrol.com/l/ek556')).toBe('ek556');
    expect(normalizePhoneLast10('+1 (941) 555-0101')).toBe('9415550101');
  });
});
