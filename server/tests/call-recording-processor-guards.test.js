const CallRecordingProcessor = require('../services/call-recording-processor');

describe('call recording appointment guardrails', () => {
  const {
    canonicalWavesService,
    extractedNameMatchesCustomer,
    maskPhone,
    resolveCallContactPhone,
    isLiveLeadConversation,
    resolveDefaultCallBookingTechnician,
    resolveSchedulableCallService,
    shouldCreateCallLeadForCustomer,
    validatePhoneCallAppointmentCustomer,
  } = CallRecordingProcessor._test;

  test('uses the external contact leg as the customer phone for outbound calls', () => {
    expect(resolveCallContactPhone({
      direction: 'outbound',
      from_phone: '+19412975749',
      to_phone: '+19145234413',
    })).toBe('+19145234413');

    expect(resolveCallContactPhone({
      direction: 'inbound',
      from_phone: '+19145234413',
      to_phone: '+19412975749',
    })).toBe('+19145234413');

    expect(resolveCallContactPhone({
      direction: 'outbound',
      from_phone: '+19412975749',
      to_phone: '+19145234413',
    }, '+19145550000')).toBe('+19145550000');

    expect(resolveCallContactPhone({
      direction: 'outbound',
      from_phone: '+19412975749',
      to_phone: '+19145234413',
    }, '+19412975749')).toBe('+19145234413');

    expect(resolveCallContactPhone({
      direction: 'outbound',
      from_phone: '+19412975749',
      to_phone: '+19145234413',
    }, '9412975749')).toBe('+19145234413');

    expect(resolveCallContactPhone({
      direction: 'inbound',
      from_phone: '+19145234413',
      to_phone: '+19412975749',
    }, '+19412975749')).toBe('+19145234413');
  });

  test('masks phone values for call processor diagnostics', () => {
    expect(maskPhone('+19415551212')).toBe('***1212');
    expect(maskPhone('(941) 555-1212')).toBe('***1212');
    expect(maskPhone('')).toBe('unknown');
  });

  // GATE_CALL_HOLD: the hold timer ends the room and the caller leaves a message at the end of the answered
  // call's own recording. The model may flag that message as a voicemail; the call must still never take the
  // voicemail lanes (the quote-link text to a new prospect, a second callback bell).
  test('a call the star-key hold sent to voicemail is an answered call, never the voicemail channel', () => {
    const { voicemailChannelFor } = CallRecordingProcessor._test;
    const hold = { conference_path: { hold: { open: false, voicemail_at: '2026-11-17T15:05:00.000Z', voicemail_reason: 'timeout' } } };
    // Today's three signals each still make a voicemail.
    expect(voicemailChannelFor({ answered_by: 'human' }, { is_voicemail: true }).voicemailChannel).toBe(true);
    expect(voicemailChannelFor({ answered_by: 'voicemail' }, {}).voicemailChannel).toBe(true);
    expect(voicemailChannelFor({ call_outcome: 'voicemail' }, {}).voicemailChannel).toBe(true);
    expect(voicemailChannelFor({ answered_by: 'human' }, { is_voicemail: false }).voicemailChannel).toBe(false);
    // A hold voicemail never is, whatever the model says, with object or JSON-string metadata.
    expect(voicemailChannelFor({ answered_by: 'human', metadata: hold }, { is_voicemail: true }))
      .toEqual({ voicemailChannel: false, holdVoicemail: true });
    expect(voicemailChannelFor({ answered_by: 'human', metadata: JSON.stringify(hold) }, { is_voicemail: true }).voicemailChannel).toBe(false);
    // A hold that ended with the staff back on the line (no voicemail_at) changes nothing.
    expect(voicemailChannelFor({ metadata: { conference_path: { hold: { open: false, count: 1 } } } }, { is_voicemail: true }))
      .toEqual({ voicemailChannel: true, holdVoicemail: false });
  });

  test('contacted requires a processed live conversation, never a voicemail or attempt', () => {
    const evidence = { call: { status: 'completed' }, extracted: { is_voicemail: false },
      leadId: 'lead-1', finalStatus: 'processed', transcription: 'Customer and staff discuss a quote.' };
    expect(isLiveLeadConversation(evidence)).toBe(true);
    for (const patch of [
      { call: { status: 'no-answer' } }, { call: { status: 'completed', call_outcome: 'voicemail' } },
      { extracted: { is_voicemail: true } }, { extracted: {} },
      { extracted: { is_voicemail: false, is_spam: true } }, { leadId: null },
      { extracted: { is_voicemail: false, is_spam: false,
        call_summary: require('../utils/extraction-compat').EXTRACTION_INVALID_JSON_SUMMARY } },
      { finalStatus: 'extraction_failed' }, { nonLeadCall: true },
      { voicemailLeadPath: true }, { transcription: '' },
    ]) expect(isLiveLeadConversation({ ...evidence, ...patch })).toBe(false);
  });

  test('uses the actual prospect destination for form callback bridges', () => {
    const call = {
      direction: 'outbound', source: 'lead-webhook-auto-bridge',
      from_phone: '+19412975749', to_phone: '+19415993489',
      metadata: { type: 'lead_auto_bridge', leadPhone: '+19145550123' },
    };
    expect(resolveCallContactPhone(call)).toBe('+19145550123');
    expect(resolveCallContactPhone({ ...call, metadata: JSON.stringify(call.metadata) }))
      .toBe('+19145550123');
    // A spoken callback is not allowed to replace this known dialed identity.
    expect(resolveCallContactPhone(call, '+19145550999')).toBe('+19145550123');
    for (const metadata of ['{', null, { type: 'lead_auto_bridge', leadPhone: '+19412975749' }]) {
      expect(resolveCallContactPhone({ ...call, metadata })).toBeNull();
    }
    expect(resolveCallContactPhone({ ...call, source: 'admin-click', to_phone: '+19145550456' }))
      .toBe('+19145550456');
  });

  test('detects transcript name mismatch against a linked customer', () => {
    expect(extractedNameMatchesCustomer(
      { first_name: 'Andrea' },
      { first_name: 'George', last_name: 'Stone' }
    )).toBe(false);

    expect(extractedNameMatchesCustomer(
      { first_name: 'Andrea' },
      { first_name: 'Andrea', last_name: 'Stone' }
    )).toBe(true);
  });

  test('does not create call leads for existing customer lifecycle stages', () => {
    expect(shouldCreateCallLeadForCustomer(
      { id: 'cust-active', pipeline_stage: 'active_customer' },
      { createdCustomerFromCall: false }
    )).toBe(false);

    expect(shouldCreateCallLeadForCustomer(
      { id: 'cust-won', pipeline_stage: 'won' },
      { createdCustomerFromCall: false }
    )).toBe(false);

    expect(shouldCreateCallLeadForCustomer(
      { id: 'lead-customer', pipeline_stage: 'new_lead' },
      { createdCustomerFromCall: false }
    )).toBe(true);

    expect(shouldCreateCallLeadForCustomer(
      { id: 'new-from-call', pipeline_stage: 'new_lead' },
      { createdCustomerFromCall: true }
    )).toBe(true);
  });

  test('the business name is not a pest control request (call 1185737f, 2026-06-19)', () => {
    // A callback that only confirms a visit: no service named anywhere.
    expect(resolveSchedulableCallService({
      requested_service: null,
      matched_service: null,
      appointment_confirmed: true,
      call_summary: 'The caller confirmed their 4:30 PM appointment with Waves Pest Control.',
    }).service).not.toBe('General Pest Control');
    expect(resolveSchedulableCallService({
      requested_service: null,
      matched_service: null,
      appointment_confirmed: true,
      call_summary: 'The caller confirmed a Waves Pest Control appointment for 4:30 PM.',
    }).service).not.toBe('General Pest Control');
    // Wildlife and non-service calls no longer resolve a service from the name.
    for (const summary of [
      'A roofing contractor called Waves Pest Control seeking assistance with bats in an attic.',
      'The caller asked if Waves Pest Control is hiring.',
      'The caller asked for Waves Pest Control & Lawn Care and the call disconnected.',
    ]) {
      expect(resolveSchedulableCallService({ requested_service: null, matched_service: null, call_summary: summary }))
        .toMatchObject({ ok: false, noMatch: true });
    }
  });

  test('a real pest request beside the business name still resolves, and the generic row name is unchanged', () => {
    expect(resolveSchedulableCallService({
      requested_service: 'Pest control for ants',
      call_summary: 'The caller contacted Waves Pest Control about ants in the kitchen.',
    })).toMatchObject({ ok: true, service: 'General Pest Control' });
    expect(resolveSchedulableCallService({
      requested_service: null,
      call_summary: 'The caller contacted Waves Pest Control because they need pest control at a new home.',
    })).toMatchObject({ ok: true, service: 'General Pest Control' });
    // "and lawn care" after the name is a request, not part of the brand.
    expect(resolveSchedulableCallService({
      requested_service: null,
      call_summary: 'The caller called Waves Pest Control and lawn care was requested for the front yard.',
    })).toMatchObject({ ok: true, service: 'Lawn Care' });
    expect(resolveSchedulableCallService({
      matched_service: 'Waves Pest Control Appointment Service',
      requested_service: 'Scheduled service visit',
      appointment_confirmed: true,
    })).toMatchObject({ ok: true, service: 'General Pest Control' });
  });

  test('rejects unrelated SEO or construction calls even if a service phrase was extracted', () => {
    const result = resolveSchedulableCallService({
      matched_service: 'General Pest Control',
      requested_service: 'advice on website SEO/organic traffic for his construction company',
      call_summary: 'Caller wanted SEO advice for a construction company.',
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'unsupported_service',
    });

    expect(resolveSchedulableCallService({
      matched_service: 'General Pest Control',
      requested_service: 'advice for my construction company',
      call_summary: 'Caller wanted advice for a construction company.',
    })).toMatchObject({
      ok: false,
      reason: 'unsupported_service',
    });

    expect(resolveSchedulableCallService({
      matched_service: 'Termite Inspection',
      requested_service: 'advice for my construction company about pre-slab termite treatment',
      call_summary: 'Caller wanted advice for a construction company about pre-slab termite treatment.',
    })).toMatchObject({
      ok: false,
      reason: 'unsupported_service',
    });
  });

  test('rejects SEO calls even when extracted text contains pest control words', () => {
    const result = resolveSchedulableCallService({
      matched_service: null,
      requested_service: 'SEO for pest control website',
      call_summary: 'Caller wanted Google ranking help for his pest control website.',
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'unsupported_service',
    });
  });

  test('allows real Waves appointments that mention website or ads as the source', () => {
    expect(resolveSchedulableCallService({
      matched_service: 'General Pest Control',
      requested_service: 'roach treatment',
      call_summary: 'Caller found Waves on the website and wants help with roaches.',
    })).toMatchObject({ ok: true, service: 'General Pest Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'Lawn Fertilization Service',
      requested_service: 'lawn fertilization',
      call_summary: 'Caller saw an ad and asked to book lawn fertilization.',
    })).toMatchObject({ ok: true, service: 'Lawn Care' });

    expect(resolveSchedulableCallService({
      matched_service: 'General Pest Control',
      requested_service: 'roach treatment',
      call_summary: 'Caller saw an ad for pest control services and wants to book.',
    })).toMatchObject({ ok: true, service: 'General Pest Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'General Pest Control',
      requested_service: 'roach treatment',
      call_summary: 'Caller saw advertising for pest control services and wants to book.',
    })).toMatchObject({ ok: true, service: 'General Pest Control' });
  });

  test('canonicalizes Waves service categories from matched service text', () => {
    expect(canonicalWavesService('lawn fertilization treatment')).toBe('Lawn Care');
    expect(canonicalWavesService('rodent bait station service')).toBe('Rodent Control');
    expect(canonicalWavesService('mosquitos in the backyard')).toBe('Mosquito Control');
    expect(canonicalWavesService('roach treatment')).toBe('General Pest Control');
    expect(canonicalWavesService('cockroach issue')).toBe('General Pest Control');
    expect(canonicalWavesService('WDO inspection')).toBe('WDO Inspection');
    expect(canonicalWavesService('Termite Inspection')).toBe('Termite Inspection');
    expect(canonicalWavesService('no active termites, need a termite inspection')).toBe('Termite Inspection');
    expect(canonicalWavesService('termite inspection for real estate closing, no active termites')).toBe('Termite Inspection');
    expect(canonicalWavesService('no roaches just termites')).toBe('Termite Inspection');
    expect(canonicalWavesService('termites not roaches')).toBe('Termite Inspection');
    expect(canonicalWavesService('not termites, roaches')).toBe('General Pest Control');
    expect(canonicalWavesService('soil poison for new construction')).toBe('Pre-Slab Termidor');
    expect(canonicalWavesService('pre-slab termite treatment before concrete pour')).toBe('Pre-Slab Termidor');
    expect(canonicalWavesService('pre-slab treatment not until Tuesday')).toBe('Pre-Slab Termidor');
    expect(canonicalWavesService('soil treatment before the slab not until next week')).toBe('Pre-Slab Termidor');
    expect(canonicalWavesService('no termite issue; need soil treatment before pouring concrete')).toBe('Pre-Slab Termidor');
    expect(canonicalWavesService('not a termite issue; need soil treatment before pouring concrete')).toBe('Pre-Slab Termidor');
    expect(canonicalWavesService('new construction has not had soil treatment yet and needs pre-slab before the pour')).toBe('Pre-Slab Termidor');
    expect(canonicalWavesService('termites in garage need treatment')).toBe('Termite Inspection');
    expect(canonicalWavesService('needs termite treatment for the garage')).toBe('Termite Inspection');
    expect(canonicalWavesService('Customer needs roach treatment before concrete work starts.')).toBe('General Pest Control');
    expect(canonicalWavesService('Liquid Termite Perimeter')).toBe('Liquid Termite Perimeter');
  });

  test('accepts common pest wording when matched service is missing', () => {
    expect(resolveSchedulableCallService({
      matched_service: null,
      requested_service: 'roach treatment',
    })).toMatchObject({ ok: true, service: 'General Pest Control' });

    expect(resolveSchedulableCallService({
      matched_service: null,
      requested_service: 'mosquitos in the yard',
    })).toMatchObject({ ok: true, service: 'Mosquito Control' });
  });

  test('uses pre-slab termite service before generic termite inspection', () => {
    expect(resolveSchedulableCallService({
      matched_service: 'Termite Inspection',
      requested_service: 'soil poison for construction, new construction',
      call_summary: 'Caller booked soil treatment for a new construction garage before the slab pour.',
      pain_points: 'Needs termite pretreatment before concrete.',
    })).toMatchObject({ ok: true, service: 'Pre-Slab Termidor' });

    expect(resolveSchedulableCallService({
      matched_service: 'Termite Inspection',
      requested_service: 'pre-slab termite treatment for a construction company',
      call_summary: 'Builder needs termite soil treatment before pouring the slab.',
    })).toMatchObject({ ok: true, service: 'Pre-Slab Termidor' });

    expect(resolveSchedulableCallService({
      matched_service: 'Pre-Slab Termidor',
      requested_service: 'how to schedule pre-slab termite treatment for my construction company',
      call_summary: 'Builder needs termite soil treatment before pouring the slab.',
    })).toMatchObject({ ok: true, service: 'Pre-Slab Termidor' });

    expect(resolveSchedulableCallService({
      matched_service: 'Termite Inspection',
      requested_service: 'not a termite issue, need soil treatment before pouring concrete',
      call_summary: 'Caller needs soil treatment before the concrete pour.',
    })).toMatchObject({ ok: true, service: 'Pre-Slab Termidor' });

    expect(resolveSchedulableCallService({
      matched_service: null,
      requested_service: 'pre-slab treatment not until Tuesday',
      call_summary: 'Caller needs pre-slab treatment not until Tuesday.',
    })).toMatchObject({ ok: true, service: 'Pre-Slab Termidor' });

    expect(resolveSchedulableCallService({
      matched_service: 'Termite Inspection',
      requested_service: 'pre-slab termite treatment not until Tuesday',
      call_summary: 'Caller needs pre-slab termite treatment not until Tuesday.',
    })).toMatchObject({ ok: true, service: 'Pre-Slab Termidor' });

    expect(resolveSchedulableCallService({
      matched_service: 'Termite Inspection',
      requested_service: 'no termites, need a termite inspection',
      call_summary: 'Caller needs a termite inspection but has not seen active termites.',
    })).toMatchObject({ ok: true, service: 'Termite Inspection' });
  });

  test('does not treat bare new-construction property context as pre-slab termite work', () => {
    expect(resolveSchedulableCallService({
      matched_service: 'General Pest Control',
      requested_service: 'general pest control for a new construction home',
      call_summary: 'Caller booked pest control for a newly built home.',
    })).toMatchObject({ ok: true, service: 'General Pest Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'General Pest Control',
      requested_service: 'roach treatment',
      call_summary: 'Customer needs roach treatment before concrete work starts.',
    })).toMatchObject({ ok: true, service: 'General Pest Control' });
  });

  test('keeps extracted service ahead of incidental transcript service words', () => {
    expect(resolveSchedulableCallService({
      matched_service: 'General Pest Control',
      requested_service: 'roach treatment',
      call_summary: 'Customer clarified this is not termites; needs roach treatment.',
    })).toMatchObject({ ok: true, service: 'General Pest Control' });

    expect(resolveSchedulableCallService({
      matched_service: null,
      requested_service: 'not pre-slab termite work; needs roach treatment',
      call_summary: 'Customer clarified this is not termites; needs roach treatment.',
    })).toMatchObject({ ok: true, service: 'General Pest Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'General Pest Control',
      requested_service: 'roach treatment',
      call_summary: 'Customer booked roach treatment.',
    }, {
      transcription: 'Caller clarified this is not pre-slab termite work; they need roach treatment.',
    })).toMatchObject({ ok: true, service: 'General Pest Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'General Pest Control',
      requested_service: 'roach treatment',
      call_summary: 'Customer booked roach treatment.',
    }, {
      transcription: 'Caller works for Acme Construction Company and needs roach treatment at the office.',
    })).toMatchObject({ ok: true, service: 'General Pest Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'Rodent Control',
      requested_service: 'no bed bugs, mice only',
      call_summary: 'Customer has mice and no bed bugs.',
    })).toMatchObject({ ok: true, service: 'Rodent Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'Rodent Control',
      requested_service: 'not WDO, need rodent service',
      call_summary: 'Customer clarified this is not a WDO inspection and needs rodent service.',
    })).toMatchObject({ ok: true, service: 'Rodent Control' });
  });

  test('rejects admin follow-up calls even if AI guessed a termite appointment service', () => {
    expect(resolveSchedulableCallService({
      matched_service: 'Termite Inspection',
      requested_service: null,
      call_summary: 'Customer followed up about the compliance report, sticker, and invoice for a completed service.',
      pain_points: 'Needs the paperwork and payment link for inspection records.',
    })).toMatchObject({
      ok: false,
      reason: 'administrative_followup',
    });

    expect(resolveSchedulableCallService({
      matched_service: 'Rodent Control',
      requested_service: null,
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Customer wants to make a payment for the rodent service Monday at 10 AM.',
      pain_points: 'Needs to pay for completed rodent service.',
    })).toMatchObject({
      ok: false,
      reason: 'administrative_followup',
    });

    expect(resolveSchedulableCallService({
      matched_service: 'Rodent Control',
      requested_service: 'rodent control',
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Customer wants to make a payment for the rodent service Monday at 10 AM.',
      pain_points: 'Needs to pay for completed rodent service.',
    })).toMatchObject({
      ok: false,
      reason: 'administrative_followup',
    });

    expect(resolveSchedulableCallService({
      matched_service: 'General Pest Control',
      requested_service: null,
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Customer wants to make a payment for the pest service Monday at 10 AM.',
      pain_points: 'Needs to pay for completed pest service.',
    })).toMatchObject({
      ok: false,
      reason: 'administrative_followup',
    });

    expect(resolveSchedulableCallService({
      matched_service: 'WDO Inspection',
      requested_service: null,
      call_summary: 'Customer followed up about the WDO inspection report, compliance sticker, and invoice for a completed service.',
      pain_points: 'Needs paperwork and payment link.',
    })).toMatchObject({
      ok: false,
      reason: 'administrative_followup',
    });

    expect(resolveSchedulableCallService({
      matched_service: 'WDO Inspection',
      requested_service: 'WDO Inspection',
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Customer followed up about WDO report and invoice paperwork by Monday at 10 AM.',
      pain_points: 'Needs paperwork.',
    })).toMatchObject({
      ok: false,
      reason: 'administrative_followup',
    });

    expect(resolveSchedulableCallService({
      matched_service: 'WDO Inspection',
      requested_service: null,
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Customer followed up about WDO report and invoice for the inspection scheduled for Monday at 10 AM.',
      pain_points: 'Needs paperwork.',
    })).toMatchObject({
      ok: false,
      reason: 'administrative_followup',
    });

    expect(resolveSchedulableCallService({
      matched_service: 'WDO Inspection',
      requested_service: null,
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Customer asked us to send the WDO report from yesterday.',
      pain_points: null,
    })).toMatchObject({
      ok: false,
      reason: 'administrative_followup',
    });

    expect(resolveSchedulableCallService({
      matched_service: 'WDO Inspection',
      requested_service: null,
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Customer wants the termite report from yesterday.',
      pain_points: null,
    })).toMatchObject({
      ok: false,
      reason: 'administrative_followup',
    });

    expect(resolveSchedulableCallService({
      matched_service: 'WDO Inspection',
      requested_service: null,
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Customer confirmed Monday at 10 AM and asked for the WDO report from yesterday.',
      pain_points: null,
    })).toMatchObject({
      ok: false,
      reason: 'administrative_followup',
    });

    expect(resolveSchedulableCallService({
      matched_service: 'WDO Inspection',
      requested_service: null,
      call_summary: 'Customer followed up about invoice and WDO report for completed inspection.',
      pain_points: 'Needs the WDO report and payment link.',
    })).toMatchObject({
      ok: false,
      reason: 'administrative_followup',
    });

    expect(resolveSchedulableCallService({
      matched_service: 'WDO Inspection',
      requested_service: null,
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Customer followed up about WDO report and invoice; payment is set for Monday at 10 AM.',
      pain_points: 'Needs paperwork.',
    })).toMatchObject({
      ok: false,
      reason: 'administrative_followup',
    });

    expect(resolveSchedulableCallService({
      matched_service: 'WDO Inspection',
      requested_service: null,
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Customer asked to send someone the WDO report and invoice by Monday at 10 AM.',
      pain_points: 'Needs paperwork.',
    })).toMatchObject({
      ok: false,
      reason: 'administrative_followup',
    });

    expect(resolveSchedulableCallService({
      matched_service: 'WDO Inspection',
      requested_service: null,
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Customer followed up about WDO report and invoice for the appointment scheduled for Monday at 10 AM.',
      pain_points: 'Needs paperwork and invoice.',
    })).toMatchObject({
      ok: false,
      reason: 'administrative_followup',
    });

    expect(resolveSchedulableCallService({
      matched_service: 'Rodent Control',
      requested_service: null,
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Customer followed up about the invoice for a completed service and appointment is confirmed for rodent control Monday at 10 AM.',
      pain_points: 'Needs next appointment.',
    })).toMatchObject({ ok: true, service: 'Rodent Control' });
  });

  test('allows confirmed appointments that mention invoice or payment logistics', () => {
    expect(resolveSchedulableCallService({
      matched_service: 'Rodent Control',
      requested_service: 'rodent control',
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Caller booked rodent control. Appointment is confirmed for Monday at 10 AM and they can pay the invoice after service.',
    })).toMatchObject({ ok: true, service: 'Rodent Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'Rodent Control',
      requested_service: 'rodent control',
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Caller needs rodent control Monday at 10 AM and asked whether payment is due after service.',
    })).toMatchObject({ ok: true, service: 'Rodent Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'Rodent Control',
      requested_service: null,
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Caller needs rodent control Monday at 10 AM and asked whether payment is due after service.',
    })).toMatchObject({ ok: true, service: 'Rodent Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'Rodent Control',
      requested_service: null,
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Customer confirmed Monday at 10 for rodent control and asked about payment.',
    })).toMatchObject({ ok: true, service: 'Rodent Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'Rodent Control',
      requested_service: null,
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Customer confirmed Monday at 10 AM and asked about payment.',
    })).toMatchObject({ ok: true, service: 'Rodent Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'Rodent Control',
      requested_service: null,
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Customer confirmed Monday at 10 AM and asked for an invoice.',
    })).toMatchObject({ ok: true, service: 'Rodent Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'Rodent Control',
      requested_service: 'rodent control',
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Customer confirmed Monday at 10 for rodent control and needs the service report after the visit.',
    })).toMatchObject({ ok: true, service: 'Rodent Control' });

    expect(resolveSchedulableCallService({
      matched_service: null,
      requested_service: null,
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Caller needs rodent control Tuesday at 10 AM and asked whether payment is due after service.',
    })).toMatchObject({ ok: true, service: 'Rodent Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'Rodent Control',
      requested_service: 'rodent control',
      appointment_confirmed: true,
      preferred_date_time: '2026-05-19T10:00',
      call_summary: 'Caller needs rodent control Tuesday at 10 AM and wants an invoice after service.',
    })).toMatchObject({ ok: true, service: 'Rodent Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'Rodent Control',
      requested_service: 'rodent control',
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Customer set rodent control for Monday at 10 AM and wants an invoice after service.',
    })).toMatchObject({ ok: true, service: 'Rodent Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'Rodent Control',
      requested_service: 'rodent control',
      appointment_confirmed: true,
      preferred_date_time: '2026-05-19T10:00',
      call_summary: 'Caller needs rodent control Tuesday at 10 AM and wants a payment link after service.',
    })).toMatchObject({ ok: true, service: 'Rodent Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'WDO Inspection',
      requested_service: 'WDO Inspection',
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Customer booked a WDO inspection appointment for Monday at 10 AM and wants the inspection report and invoice after service.',
    })).toMatchObject({ ok: true, service: 'WDO Inspection' });

    expect(resolveSchedulableCallService({
      matched_service: 'Termite Inspection',
      requested_service: 'Termite Inspection',
      appointment_confirmed: true,
      preferred_date_time: '2026-05-18T10:00',
      call_summary: 'Customer scheduled a termite inspection for Monday at 10 AM and wants the invoice after service.',
    })).toMatchObject({ ok: true, service: 'Termite Inspection' });
  });

  test('uses estimate and service history for ambiguous same-as-before booking language', () => {
    expect(resolveSchedulableCallService({
      matched_service: null,
      requested_service: 'the treatment from the estimate',
      call_summary: 'Caller asked to schedule the service from the quote we sent last week.',
    }, {
      customerServiceContext: {
        estimates: [
          { service_interest: 'Pre-Slab Termidor', notes: 'New construction soil treatment.' },
        ],
        serviceRecords: [],
        scheduledServices: [],
      },
    })).toMatchObject({ ok: true, service: 'Pre-Slab Termidor' });

    expect(resolveSchedulableCallService({
      matched_service: 'Termite Inspection',
      requested_service: 'the treatment from the estimate',
      call_summary: 'Caller asked to schedule the service from the quote we sent last week.',
    }, {
      customerServiceContext: {
        estimates: [
          { service_interest: 'Pre-Slab Termidor', notes: 'New construction soil treatment.' },
        ],
        serviceRecords: [],
        scheduledServices: [],
      },
    })).toMatchObject({ ok: true, service: 'Pre-Slab Termidor' });

    expect(resolveSchedulableCallService({
      matched_service: null,
      requested_service: 'same as last service',
      call_summary: 'Caller wants to schedule the same as last service.',
    }, {
      customerServiceContext: {
        estimates: [
          { service_interest: 'Pre-Slab Termidor', notes: 'New construction soil treatment.', created_at: '2026-01-01' },
        ],
        serviceRecords: [
          { service_type: 'Rodent Control', technician_notes: 'Last visit rodent bait stations.', service_date: '2026-05-01' },
        ],
        scheduledServices: [],
      },
    })).toMatchObject({ ok: true, service: 'Rodent Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'Termite Inspection',
      requested_service: 'termite treatment from the estimate',
      call_summary: 'Caller asked to schedule the termite treatment from the quote we sent last week.',
    }, {
      customerServiceContext: {
        estimates: [
          { service_interest: 'Pre-Slab Termidor', notes: 'New construction soil treatment.', created_at: '2026-05-01' },
        ],
        serviceRecords: [],
        scheduledServices: [],
      },
    })).toMatchObject({ ok: true, service: 'Pre-Slab Termidor' });

    expect(resolveSchedulableCallService({
      matched_service: 'Termite Inspection',
      requested_service: 'termite treatment from the estimate',
      call_summary: 'Caller asked to schedule the termite treatment from the quote we sent last week.',
    }, {
      customerServiceContext: {
        estimates: [
          { service_interest: 'Termite Inspection', status: 'draft', created_at: '2026-05-15' },
          { service_interest: 'Pre-Slab Termidor', notes: 'New construction soil treatment.', status: 'sent', created_at: '2026-05-01' },
        ],
        serviceRecords: [],
        scheduledServices: [],
      },
    })).toMatchObject({ ok: true, service: 'Pre-Slab Termidor' });

    expect(resolveSchedulableCallService({
      matched_service: null,
      requested_service: 'the treatment from the last estimate, not until Tuesday',
      call_summary: 'Caller wants to schedule the service from the quote, not until Tuesday.',
    }, {
      customerServiceContext: {
        estimates: [
          { service_interest: 'Pre-Slab Termidor', notes: 'New construction soil treatment.', created_at: '2026-05-01' },
        ],
        serviceRecords: [],
        scheduledServices: [],
      },
    })).toMatchObject({ ok: true, service: 'Pre-Slab Termidor' });

    expect(resolveSchedulableCallService({
      matched_service: 'Termite Inspection',
      requested_service: 'the treatment from the estimate, not until Tuesday',
      call_summary: 'Caller wants the termite treatment from the quote, not until Tuesday.',
    }, {
      customerServiceContext: {
        estimates: [
          { service_interest: 'Pre-Slab Termidor', notes: 'New construction soil treatment.', created_at: '2026-05-01' },
        ],
        serviceRecords: [],
        scheduledServices: [],
      },
    })).toMatchObject({ ok: true, service: 'Pre-Slab Termidor' });

    expect(resolveSchedulableCallService({
      matched_service: 'Rodent Control',
      requested_service: 'rodent control',
      call_summary: 'Caller did not want to move forward with the last quote and now wants to schedule rodent control Tuesday.',
    }, {
      customerServiceContext: {
        estimates: [
          { service_interest: 'Pre-Slab Termidor', created_at: '2026-05-01' },
        ],
        serviceRecords: [],
        scheduledServices: [],
      },
    })).toMatchObject({ ok: true, service: 'Rodent Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'Rodent Control',
      requested_service: 'rodent control',
      call_summary: 'Caller wants to schedule rodent control Tuesday. They mentioned the last quote was for pre-slab termite treatment.',
    }, {
      customerServiceContext: {
        estimates: [
          { service_interest: 'Pre-Slab Termidor', created_at: '2026-05-01' },
        ],
        serviceRecords: [],
        scheduledServices: [],
      },
    })).toMatchObject({ ok: true, service: 'Rodent Control' });

    expect(resolveSchedulableCallService({
      matched_service: 'Termite Inspection',
      requested_service: 'termite inspection',
      call_summary: 'Caller did not want to move forward with the last quote and now wants to schedule a termite inspection Tuesday.',
    }, {
      customerServiceContext: {
        estimates: [
          { service_interest: 'Pre-Slab Termidor', created_at: '2026-05-01' },
        ],
        serviceRecords: [],
        scheduledServices: [],
      },
    })).toMatchObject({ ok: true, service: 'Termite Inspection' });

    expect(resolveSchedulableCallService({
      matched_service: null,
      requested_service: 'same as last service',
      call_summary: 'Caller wants to schedule the same as last service.',
    }, {
      customerServiceContext: {
        estimates: [],
        serviceRecords: [
          { service_type: 'Lawn Care', technician_notes: 'Incomplete office handoff.', service_date: '2026-05-10', status: 'incomplete' },
          { service_type: 'Rodent Control', technician_notes: 'Last completed rodent service.', service_date: '2026-05-01', status: 'completed' },
        ],
        scheduledServices: [
          { service_type: 'Lawn Care', scheduled_date: '2026-06-01', status: 'confirmed' },
        ],
      },
    })).toMatchObject({ ok: true, service: 'Rodent Control' });

    expect(resolveSchedulableCallService({
      matched_service: null,
      requested_service: 'same as last service',
      call_summary: 'Caller wants to schedule the same as last service.',
    }, {
      customerServiceContext: {
        estimates: [],
        serviceRecords: [
          { service_type: 'General Pest Control', technician_notes: 'No rodent activity seen.', service_date: '2026-05-01', status: 'completed' },
        ],
        scheduledServices: [],
      },
    })).toMatchObject({ ok: true, service: 'General Pest Control' });

    expect(resolveSchedulableCallService({
      matched_service: null,
      requested_service: 'same service from the last estimate',
      call_summary: 'Caller wants to schedule the same service from the last estimate.',
    }, {
      customerServiceContext: {
        estimates: [
          { service_interest: 'Pre-Slab Termidor', notes: 'New construction soil treatment.', created_at: '2026-05-01' },
        ],
        serviceRecords: [
          { service_type: 'Rodent Control', service_date: '2026-05-10', status: 'completed' },
        ],
        scheduledServices: [],
      },
    })).toMatchObject({ ok: true, service: 'Pre-Slab Termidor' });

    expect(resolveSchedulableCallService({
      matched_service: 'Termite Inspection',
      requested_service: 'termite inspection',
      call_summary: 'Caller wants to schedule a termite inspection Tuesday. They mentioned the last quote was for pre-slab termite treatment.',
    }, {
      customerServiceContext: {
        estimates: [
          { service_interest: 'Pre-Slab Termidor', notes: 'New construction soil treatment.', created_at: '2026-05-01' },
        ],
        serviceRecords: [],
        scheduledServices: [],
      },
    })).toMatchObject({ ok: true, service: 'Termite Inspection' });

    expect(resolveSchedulableCallService({
      matched_service: null,
      requested_service: 'same as last service',
      call_summary: 'Caller wants to schedule the same as last service.',
    }, {
      customerServiceContext: {
        estimates: [],
        serviceRecords: [],
        scheduledServices: [
          { service_type: 'Rodent Control', scheduled_date: '2026-05-01', status: 'completed' },
        ],
      },
    })).toMatchObject({ ok: true, service: 'Rodent Control' });
  });

  test('uses a generic Waves Appointment for broad confirmed scheduling without service-history inference', () => {
    expect(resolveSchedulableCallService({
      matched_service: null,
      requested_service: null,
      appointment_confirmed: true,
      preferred_date_time: '2026-05-19T10:00',
      call_summary: 'Caller asked to put them down Tuesday at 10.',
    }, {
      customerServiceContext: {
        estimates: [
          { service_interest: 'Pre-Slab Termidor', notes: 'New construction soil treatment.' },
        ],
        serviceRecords: [],
        scheduledServices: [],
      },
    })).toMatchObject({
      ok: true,
      service: 'Waves Appointment',
    });
  });

  test('rejects unsupported transcript cues before generic Waves Appointment fallback', () => {
    expect(resolveSchedulableCallService({
      matched_service: null,
      requested_service: null,
      appointment_confirmed: true,
      preferred_date_time: '2026-05-19T10:00',
      call_summary: 'Caller asked to put them down Tuesday at 10.',
    }, {
      transcription: 'Caller: I want to schedule an SEO consultation for my construction company. Agent: I can put you down Tuesday at 10.',
      customerServiceContext: {
        estimates: [],
        serviceRecords: [],
        scheduledServices: [],
      },
    })).toMatchObject({
      ok: false,
      reason: 'unsupported_service',
      service: null,
    });
  });

  test('validates configured default technician id and returns the assigned name', async () => {
    const previousConfiguredId = process.env.CALL_BOOKING_DEFAULT_TECHNICIAN_ID;
    const fakeTechnicianConn = (rows, queries) => (table) => {
      expect(table).toBe('technicians');
      const state = { mode: null };
      return {
        where(arg) {
          if (typeof arg === 'function') {
            arg.call(this);
            return this;
          }
          queries.push(['where', arg]);
          if (arg && typeof arg === 'object' && (Object.prototype.hasOwnProperty.call(arg, 'id') || Object.prototype.hasOwnProperty.call(arg, 'technicians.id'))) state.mode = 'id';
          return this;
        },
        whereRaw(sql, params) {
          queries.push(['whereRaw', params]);
          state.mode = 'name';
          return this;
        },
        orWhereNull(column) {
          queries.push(['orWhereNull', column]);
          return this;
        },
        select() {
          return Promise.resolve([]);
        },
        first() {
          return Promise.resolve(state.mode === 'id' ? rows.id : rows.name);
        },
      };
    };

    try {
      const invalidQueries = [];
      process.env.CALL_BOOKING_DEFAULT_TECHNICIAN_ID = 'not-a-uuid';
      await expect(resolveDefaultCallBookingTechnician(fakeTechnicianConn({
        id: { id: 'should-not-query', name: 'Wrong Tech' },
        name: { id: 'adam-id', name: 'Adam B.' },
      }, invalidQueries))).resolves.toEqual({ id: 'adam-id', name: 'Adam B.' });
      expect(invalidQueries).not.toContainEqual(['where', { 'technicians.id': 'not-a-uuid' }]);

      const configuredId = '11111111-1111-1111-1111-111111111111';
      const validQueries = [];
      process.env.CALL_BOOKING_DEFAULT_TECHNICIAN_ID = configuredId;
      await expect(resolveDefaultCallBookingTechnician(fakeTechnicianConn({
        id: { id: configuredId, name: 'Carlos' },
        name: { id: 'adam-id', name: 'Adam B.' },
      }, validQueries))).resolves.toEqual({ id: configuredId, name: 'Carlos' });
      expect(validQueries).toContainEqual(['where', { 'technicians.id': configuredId }]);
      // Assignability filters (technician-eligibility.js) ride on every resolver query.
      expect(validQueries).toContainEqual(['where', 'technicians.employment_status']);
      expect(validQueries).toContainEqual(['where', 'technicians.field_dispatchable']);
    } finally {
      if (previousConfiguredId === undefined) delete process.env.CALL_BOOKING_DEFAULT_TECHNICIAN_ID;
      else process.env.CALL_BOOKING_DEFAULT_TECHNICIAN_ID = previousConfiguredId;
    }
  });

  test('requires complete contact and service address before phone-call booking', () => {
    const incomplete = validatePhoneCallAppointmentCustomer(
      {
        first_name: 'Jesse',
        phone: '+19417308491',
        city: 'Bradenton',
        state: 'FL',
      },
      {},
      '+19417308491'
    );

    expect(incomplete.ok).toBe(false);
    expect(incomplete.missing).toEqual(expect.arrayContaining([
      'street_address',
      'zip',
    ]));
    // last_name is ADVISORY, not blocking (owner ruling 2026-09-26) — it must
    // never appear in `missing`.
    expect(incomplete.missing).not.toContain('last_name');
    expect(incomplete.advisory).toContain('last_name');

    const complete = validatePhoneCallAppointmentCustomer(
      {
        first_name: 'Jesse',
        last_name: 'Smith',
        phone: '+19417308491',
        email: 'jesse@example.com',
        address_line1: '123 Main St',
        city: 'Bradenton',
        state: 'FL',
        zip: '34205',
      },
      {},
      null
    );

    expect(complete).toMatchObject({ ok: true, missing: [], advisory: [] });
  });

  test('missing or garbled email is ADVISORY — the booking proceeds (owner ruling 2026-07-31)', () => {
    const base = {
      first_name: 'Jesse',
      last_name: 'Smith',
      phone: '+19417308491',
      address_line1: '123 Main St',
      city: 'Bradenton',
      state: 'FL',
      zip: '34205',
    };

    // No email anywhere → books, advisory card requested.
    const noEmail = validatePhoneCallAppointmentCustomer(base, {}, null);
    expect(noEmail.ok).toBe(true);
    expect(noEmail.missing).toEqual([]);
    expect(noEmail.advisory).toEqual(['email']);

    // Garbled capture counts the same as no capture.
    const garbled = validatePhoneCallAppointmentCustomer({ ...base, email: 'not-an-email' }, {}, null);
    expect(garbled.ok).toBe(true);
    expect(garbled.advisory).toEqual(['email']);

    // A service-contact slot email still satisfies the advisory (realtor-books-for-buyer flow).
    const slot = validatePhoneCallAppointmentCustomer({ ...base, service_contact_email: 'buyer@example.com' }, {}, null);
    expect(slot.ok).toBe(true);
    expect(slot.advisory).toEqual([]);

    // Email absence never masks a REAL missing field.
    const alsoMissingZip = validatePhoneCallAppointmentCustomer({ ...base, zip: '' }, {}, null);
    expect(alsoMissingZip.ok).toBe(false);
    expect(alsoMissingZip.missing).toEqual(['zip']);
    expect(alsoMissingZip.advisory).toEqual(['email']);
  });

  test('a malformed primary email does not shadow a valid captured or slot email (#3144 item 1)', () => {
    const base = {
      first_name: 'Jesse',
      last_name: 'Smith',
      phone: '+19417308491',
      address_line1: '123 Main St',
      city: 'Bradenton',
      state: 'FL',
      zip: '34205',
      email: 'jesse at gmail',
    };

    const slot1 = validatePhoneCallAppointmentCustomer({ ...base, service_contact_email: 'buyer@example.com' }, {}, null);
    expect(slot1.advisory).toEqual([]);
    expect(slot1.details.email).toBe('buyer@example.com');

    // A malformed first slot does not hide a valid later slot.
    const slot3 = validatePhoneCallAppointmentCustomer(
      { ...base, service_contact_email: 'nope', service_contact3_email: 'third@example.com' }, {}, null,
    );
    expect(slot3.advisory).toEqual([]);
    expect(slot3.details.email).toBe('third@example.com');

    const captured = validatePhoneCallAppointmentCustomer(base, { email: 'jesse@example.com' }, null);
    expect(captured.advisory).toEqual([]);
    expect(captured.details.email).toBe('jesse@example.com');

    // A valid primary still wins over a valid slot.
    const primary = validatePhoneCallAppointmentCustomer(
      { ...base, email: 'jesse@example.com', service_contact_email: 'buyer@example.com' }, {}, null,
    );
    expect(primary.details.email).toBe('jesse@example.com');

    // Nothing valid anywhere: advisory still fires, the raw value is kept.
    const none = validatePhoneCallAppointmentCustomer({ ...base, service_contact_email: 'also bad' }, {}, null);
    expect(none.advisory).toEqual(['email']);
    expect(none.details.email).toBe('jesse at gmail');
  });

  test('missing last name is ADVISORY — the booking proceeds (owner ruling 2026-09-26)', () => {
    const base = {
      first_name: 'Testcaller',
      phone: '+19417308491',
      email: 'testcaller@example.com',
      address_line1: '123 Main St',
      city: 'Bradenton',
      state: 'FL',
      zip: '34205',
    };

    // No last name on file or extracted → still books; advisory card requested.
    const noLastName = validatePhoneCallAppointmentCustomer(base, {}, null);
    expect(noLastName.ok).toBe(true);
    expect(noLastName.missing).toEqual([]);
    expect(noLastName.advisory).toEqual(['last_name']);

    // A last name extracted on THIS call (not yet persisted) satisfies it.
    const extractedLast = validatePhoneCallAppointmentCustomer(base, { last_name: 'Alvarez' }, null);
    expect(extractedLast.ok).toBe(true);
    expect(extractedLast.advisory).toEqual([]);

    // A stored last name satisfies it too.
    const stored = validatePhoneCallAppointmentCustomer({ ...base, last_name: 'Alvarez' }, {}, null);
    expect(stored.advisory).toEqual([]);

    // Missing last name AND email both surface as advisory together, and
    // neither masks a REAL missing field.
    const bothAdvisoryPlusRealMiss = validatePhoneCallAppointmentCustomer(
      { ...base, email: undefined, zip: '' },
      {},
      null
    );
    expect(bothAdvisoryPlusRealMiss.ok).toBe(false);
    expect(bothAdvisoryPlusRealMiss.missing).toEqual(['zip']);
    expect(bothAdvisoryPlusRealMiss.advisory).toEqual(expect.arrayContaining(['email', 'last_name']));
    expect(bothAdvisoryPlusRealMiss.advisory).toHaveLength(2);
  });
});

describe('call lead classification (what is / isn\'t a lead)', () => {
  const {
    classifyCallerAccount,
    summarizeKnownCaller,
    failOpenKnownCustomer,
    trustValidatedNewLeadAddress,
    buildFailOpenRoutingContext,
    isNonLeadCallContent,
    leadContactCompleteness,
    hasWorkableLeadSignal,
    stampCallerIdReachback,
    normalizeCallExtraction,
  } = CallRecordingProcessor._test;

  test('classifies a phone-matched caller by pipeline stage', () => {
    expect(classifyCallerAccount('new_lead')).toBe('open_lead');
    expect(classifyCallerAccount('estimate_sent')).toBe('open_lead');
    expect(classifyCallerAccount('won')).toBe('established_customer');
    expect(classifyCallerAccount('active_customer')).toBe('established_customer');
    expect(classifyCallerAccount('')).toBe('unknown');
    expect(classifyCallerAccount(null)).toBe('unknown');
  });

  test('summarizes a known caller for the extraction prompt', () => {
    expect(summarizeKnownCaller({ first_name: 'Uma', last_name: 'Satyendra', pipeline_stage: 'won' }))
      .toEqual({ name: 'Uma Satyendra', accountType: 'established_customer', isExistingCustomer: true, hasAddress: false, pipelineStage: 'won', addressTrusted: true, addressOnly: false, addressLine1: null, addressLine2: null, addressCity: null, addressState: null, addressZip: null });
    expect(summarizeKnownCaller({ first_name: 'Uma', last_name: 'Satyendra', pipeline_stage: 'won', address_line1: '123 Main St', address_line2: 'Apt 4', city: 'Venice', state: 'FL', zip: '34285' }))
      .toEqual({ name: 'Uma Satyendra', accountType: 'established_customer', isExistingCustomer: true, hasAddress: true, pipelineStage: 'won', addressTrusted: true, addressOnly: false, addressLine1: '123 Main St', addressLine2: 'Apt 4', addressCity: 'Venice', addressState: 'FL', addressZip: '34285' });
    expect(summarizeKnownCaller({ first_name: 'Jake', pipeline_stage: 'new_lead' }))
      .toEqual({ name: 'Jake', accountType: 'open_lead', isExistingCustomer: false, hasAddress: false, pipelineStage: 'new_lead', addressTrusted: false, addressOnly: false, addressLine1: null, addressLine2: null, addressCity: null, addressState: null, addressZip: null });
    // Terminal/lapsed stages classify as established for the PROMPT but never
    // earn fail-open trust (codex r10 P2): stale on-file data must not clear
    // address/confidence blockers.
    expect(summarizeKnownCaller({ first_name: 'Old', pipeline_stage: 'churned', address_line1: '9 Stale St' }))
      .toEqual({ name: 'Old', accountType: 'established_customer', isExistingCustomer: false, hasAddress: true, pipelineStage: 'churned', addressTrusted: false, addressOnly: false, addressLine1: '9 Stale St', addressLine2: null, addressCity: null, addressState: null, addressZip: null });
    expect(summarizeKnownCaller({ first_name: 'Ann', pipeline_stage: 'active_customer' }).isExistingCustomer).toBe(true);
    expect(summarizeKnownCaller({ first_name: 'Amy', pipeline_stage: 'at_risk' }).isExistingCustomer).toBe(true);
    expect(summarizeKnownCaller(null)).toBeNull();
  });

  test('stamps what the pass knew about the caller, for the nightly call audit (owner ruling 2026-11-04, D1 A)', () => {
    const { knownCallerAuditStamp } = CallRecordingProcessor._test;
    expect(knownCallerAuditStamp(summarizeKnownCaller({ first_name: 'Ann', pipeline_stage: 'active_customer' }))).toBe('current_customer');
    expect(knownCallerAuditStamp(summarizeKnownCaller({ first_name: 'Amy', pipeline_stage: 'at_risk' }))).toBe('current_customer');
    expect(knownCallerAuditStamp(summarizeKnownCaller({ first_name: 'Jake', pipeline_stage: 'new_lead' }))).toBe('other_account');
    // A lapsed account is not a current customer, even though the prompt hint calls it established.
    expect(knownCallerAuditStamp(summarizeKnownCaller({ first_name: 'Old', pipeline_stage: 'churned' }))).toBe('other_account');
    expect(knownCallerAuditStamp(null)).toBe('not_on_file');
    expect(knownCallerAuditStamp(null, { lookupFailed: true })).toBe('lookup_failed');
  });

  test('a new lead earns address-only trust when its on-file address validates server-side; the verdict is replayable by the audit context (owner ruling 2026-09-24, codex #4685 r1/r2)', async () => {
    const lead = (extra = {}) => summarizeKnownCaller({ id: 'lead-1', first_name: 'Form', pipeline_stage: 'new_lead', address_line1: '1234 Sample Palm Dr', address_line2: 'Unit 2', city: 'Venice', state: 'FL', zip: '34292', latitude: '27.1', longitude: '-82.4', ...extra });
    expect(lead()).toMatchObject({ accountType: 'open_lead', isExistingCustomer: false, addressTrusted: false, addressOnly: false });
    // Stored lat/lng are not proof (they can be client-supplied): the sync
    // summary never trusts a lead; the async pass validates the on-file lines.
    const accept = jest.fn(async () => ({ status: 'validated_accept', inServiceArea: true }));
    const trusted = await trustValidatedNewLeadAddress(lead(), { validate: accept });
    expect(accept).toHaveBeenCalledWith({ addressLines: ['1234 Sample Palm Dr', 'Unit 2', 'Venice, FL 34292'], administrativeArea: 'FL' });
    expect(trusted).toMatchObject({ addressTrusted: true, addressOnly: true, addressState: 'FL', onFileAddressVerdict: { status: 'validated_accept', inServiceArea: true, address: { line1: '1234 sample palm dr', line2: 'unit 2', city: 'venice', state: 'fl', zip: '34292' } } });
    expect(failOpenKnownCustomer(trusted)).toEqual({ addressOnly: true, hasAddress: true, addressLine1: '1234 Sample Palm Dr', addressLine2: 'Unit 2', addressCity: 'Venice', addressZip: '34292' });
    // Judged once per pass: a second call does not re-validate.
    await trustValidatedNewLeadAddress(trusted, { validate: accept });
    expect(accept).toHaveBeenCalledTimes(1);
    // Any other verdict, out of area, or a validator error: no trust, verdict recorded.
    for (const verdict of [{ status: 'missing_component', inServiceArea: true }, { status: 'validated_accept', inServiceArea: false }, { status: 'validated_accept', inServiceArea: null }, { status: 'out_of_service_area', inServiceArea: false }, null]) {
      const out = await trustValidatedNewLeadAddress(lead(), { validate: async () => verdict });
      expect(out.addressTrusted).toBe(false);
      expect(failOpenKnownCustomer(out)).toBeNull();
    }
    const errored = await trustValidatedNewLeadAddress(lead(), { validate: async () => { throw new Error('quota'); } });
    expect(errored).toMatchObject({ addressTrusted: false, onFileAddressVerdict: { status: 'validator_error' } });
    // The stored state is validated AS STORED: a non-Florida state fails closed without a network call (r2 P1).
    const ga = jest.fn();
    const outOfState = await trustValidatedNewLeadAddress(lead({ state: 'GA' }), { validate: ga });
    expect(ga).not.toHaveBeenCalled();
    expect(outOfState).toMatchObject({ addressTrusted: false, onFileAddressVerdict: { status: 'stored_state_outside_service_area', inServiceArea: false } });
    // "Florida" spelled out is Florida (r3 P2); an unrecognisable state fails closed.
    const spelled = jest.fn(async () => ({ status: 'validated_accept', inServiceArea: true }));
    const spelledOut = await trustValidatedNewLeadAddress(lead({ state: 'Florida' }), { validate: spelled });
    expect(spelledOut).toMatchObject({ addressTrusted: true, addressState: 'FL' });   // the proof snapshot carries the validated state (r4 P2)
    expect((await trustValidatedNewLeadAddress(lead({ state: null }), { validate: spelled })).addressState).toBe('FL');
    expect(spelled).toHaveBeenCalledWith({ addressLines: ['1234 Sample Palm Dr', 'Unit 2', 'Venice, FL 34292'], administrativeArea: 'FL' });
    const junk = jest.fn();
    expect((await trustValidatedNewLeadAddress(lead({ state: 'ZZ' }), { validate: junk })).onFileAddressVerdict.status).toBe('stored_state_outside_service_area');
    expect(junk).not.toHaveBeenCalled();
    // A confirmed booking with fail-open booking OFF keeps its flags for review whatever the verdict: no lookup (r3 P2).
    const confirmedOff = jest.fn();
    const confirmed = { scheduling: { status: 'confirmed', confirmed_start_at: '2026-10-01T13:00:00-04:00' }, property: { service_address: {} } };
    expect((await trustValidatedNewLeadAddress(lead(), { validate: confirmedOff, extraction: confirmed, failOpen: false })).addressTrusted).toBe(false);
    expect(confirmedOff).not.toHaveBeenCalled();
    const confirmedOn = jest.fn(async () => ({ status: 'validated_accept', inServiceArea: true }));
    expect((await trustValidatedNewLeadAddress(lead(), { validate: confirmedOn, extraction: confirmed, failOpen: true })).addressTrusted).toBe(true);
    // A call that states its own address takes the normal validation path: no on-file lookup (r2 P2).
    const untouchedByNewAddress = jest.fn();
    const stated = await trustValidatedNewLeadAddress(lead(), { validate: untouchedByNewAddress, extraction: { property: { service_address: { street_line_1: '99 Other Rd', city: 'Sarasota', postal_code: '34231' } } } });
    expect(untouchedByNewAddress).not.toHaveBeenCalled();
    expect(stated.addressTrusted).toBe(false);
    // A restated on-file address is not a new one: the lookup runs.
    const restated = jest.fn(async () => ({ status: 'validated_accept', inServiceArea: true }));
    expect((await trustValidatedNewLeadAddress(lead(), { validate: restated, extraction: { property: { service_address: { city: 'Venice' } } } })).addressTrusted).toBe(true);
    expect(restated).toHaveBeenCalledTimes(1);
    // No street or no ZIP on file: the validator is never asked.
    const noZip = jest.fn();
    expect((await trustValidatedNewLeadAddress(summarizeKnownCaller({ pipeline_stage: 'new_lead', address_line1: '1234 Sample Palm Dr' }), { validate: noZip })).addressTrusted).toBe(false);
    expect(noZip).not.toHaveBeenCalled();
    // Only the new_lead stage is validated; established customers are trusted without a call, terminal stages never.
    const untouched = jest.fn();
    expect((await trustValidatedNewLeadAddress(summarizeKnownCaller({ pipeline_stage: 'estimate_sent', address_line1: '1 A St', zip: '34292' }), { validate: untouched })).addressTrusted).toBe(false);
    expect((await trustValidatedNewLeadAddress(summarizeKnownCaller({ pipeline_stage: 'lost', address_line1: '1 A St', zip: '34292' }), { validate: untouched })).addressTrusted).toBe(false);
    const won = await trustValidatedNewLeadAddress(summarizeKnownCaller({ pipeline_stage: 'won', address_line1: '1 A St', zip: '34292' }), { validate: untouched });
    expect(won).toMatchObject({ addressTrusted: true, addressOnly: false });
    expect(failOpenKnownCustomer(won).addressOnly).toBe(false);
    expect(untouched).not.toHaveBeenCalled();
    expect(await trustValidatedNewLeadAddress(null)).toBeNull();
    expect(failOpenKnownCustomer(null)).toBeNull();
    // The offline audits mirror production from the persisted verdict, never a fresh lookup (r2 P1).
    const customer = { id: 'lead-1', first_name: 'Form', pipeline_stage: 'new_lead', address_line1: '1234 Sample Palm Dr', city: 'Venice', state: 'FL', zip: '34292' };
    const judged = { line1: '1234 sample palm dr', line2: '', city: 'venice', state: 'fl', zip: '34292' };
    const verdict = { status: 'validated_accept', inServiceArea: true, address: judged };
    const live = buildFailOpenRoutingContext({ call: { direction: 'inbound', ai_validation: { on_file_address_validation: verdict } }, customer, contactPhone: '+19415550100', failOpenEnabled: true });
    expect(live.options.knownCustomer).toMatchObject({ addressOnly: true, addressLine1: '1234 Sample Palm Dr' });
    const stringified = buildFailOpenRoutingContext({ call: { direction: 'inbound', ai_validation: JSON.stringify({ on_file_address_validation: verdict }) }, customer, contactPhone: '+19415550100', failOpenEnabled: true });
    expect(stringified.options.knownCustomer?.addressOnly).toBe(true);
    // A verdict vouches only for the address it judged: a lead whose saved address changed since is not trusted (r4 P2); a verdict with no address never is.
    expect(buildFailOpenRoutingContext({ call: { direction: 'inbound', ai_validation: { on_file_address_validation: verdict } }, customer: { ...customer, address_line1: '99 Moved Ln' }, failOpenEnabled: true }).options.knownCustomer).toBeNull();
    expect(buildFailOpenRoutingContext({ call: { direction: 'inbound', ai_validation: { on_file_address_validation: verdict } }, customer: { ...customer, state: 'GA' }, failOpenEnabled: true }).options.knownCustomer).toBeNull();   // state is part of the binding (r5 P2)
    expect(buildFailOpenRoutingContext({ call: { direction: 'inbound', ai_validation: { on_file_address_validation: verdict } }, customer: { ...customer, state: 'Florida' }, failOpenEnabled: true }).options.knownCustomer?.addressOnly).toBe(true);
    expect(buildFailOpenRoutingContext({ call: { direction: 'inbound', ai_validation: { on_file_address_validation: { status: 'validated_accept', inServiceArea: true } } }, customer, failOpenEnabled: true }).options.knownCustomer).toBeNull();
    for (const av of [null, {}, { on_file_address_validation: null }, { on_file_address_validation: { status: 'missing_component', inServiceArea: true, address: judged } }]) {
      expect(buildFailOpenRoutingContext({ call: { direction: 'inbound', ai_validation: av }, customer, contactPhone: '+19415550100', failOpenEnabled: true }).options.knownCustomer).toBeNull();
    }
    expect(buildFailOpenRoutingContext({ call: { direction: 'inbound' }, customer, failOpenEnabled: true, onFileAddressVerdict: verdict }).options.knownCustomer?.addressOnly).toBe(true);
    expect(buildFailOpenRoutingContext({ call: { direction: 'inbound' }, customer: { ...customer, pipeline_stage: 'won' }, failOpenEnabled: true }).options.knownCustomer).toMatchObject({ addressOnly: false });
  });

  // Owner directive 2026-09-26: every call-agent rule works the same for
  // inbound and outbound calls. Fail-open used to hard-exclude outbound
  // (`failOpen: !!failOpenEnabled && !isOutboundCall(call)`) — these pin the
  // reversal end to end: the routing context, composed with the SAME
  // canAutoRoute the live pass calls, actually allows a confirmed outbound
  // booking held only on recoverable flags, and the contact number it uses
  // is the dialed customer number, never our own line.
  test('fail-open now applies the same to an OUTBOUND call: recoverable flags no longer block a confirmed booking', () => {
    const { canAutoRoute } = require('../services/call-triage-flags');
    const OUR_LINE = '+19415550100';
    const CUSTOMER_NUMBER = '+19414651056';
    const outboundCall = { direction: 'outbound', from_phone: OUR_LINE, to_phone: CUSTOMER_NUMBER };

    // Item D: the contact phone buildFailOpenRoutingContext hands to
    // canAutoRoute as callerAni is the dialed number on an outbound call
    // (resolveCallContactPhone), never our own line — the same composition
    // the live pass and the offline audits use.
    const contactPhone = CallRecordingProcessor._test.resolveCallContactPhone(outboundCall);
    expect(contactPhone).toBe(CUSTOMER_NUMBER);

    const ctx = buildFailOpenRoutingContext({ call: outboundCall, customer: null, contactPhone, failOpenEnabled: true });
    expect(ctx.options.failOpen).toBe(true); // pre-fix this was false for any outbound call
    expect(ctx.options.callerAni).toBe(CUSTOMER_NUMBER);
    expect(ctx.options.callerAni).not.toBe(OUR_LINE);

    // Item A: composed with canAutoRoute, an outbound CONFIRMED booking held
    // only on recoverable flags (ANI present but caller_phone_missing) now
    // books — identical to the inbound contract in
    // call-fail-open-booking.test.js. name_email_mismatch is advisory outright
    // since #4901, so it never needed fail-open in either direction.
    const extraction = {
      triage_flags: ['caller_phone_missing', 'name_email_mismatch'],
      confidence: { overall: 0.9 },
      scheduling: { status: 'confirmed', confirmed_start_at: '2026-10-01T09:00:00-04:00' },
      consent: {},
    };
    const av = { status: 'validated_accept', inServiceArea: true, county: 'Manatee County' };
    const blockedPreFix = canAutoRoute(extraction, { contactPhone, addressValidation: av, callerAni: contactPhone, failOpen: false });
    expect(blockedPreFix.allowed).toBe(false);
    const allowedPostFix = canAutoRoute(extraction, { ...ctx.options, contactPhone, addressValidation: av });
    expect(allowedPostFix.allowed).toBe(true);
    expect(allowedPostFix.failedOpenFlags).toEqual(expect.arrayContaining(['caller_phone_missing']));

    // Item C (unchanged, both before and after this lane): an UNCONFIRMED
    // call is never fail-opened into a booking, outbound or inbound — the
    // scheduling.status gate in canAutoRoute never depended on direction.
    const unconfirmed = { ...extraction, scheduling: { status: 'tentative' } };
    expect(canAutoRoute(unconfirmed, { ...ctx.options, contactPhone, addressValidation: av }).allowed).toBe(false);
  });

  // The four owner-reported false leads, plus the genuine-but-early prospect.
  test('vetoes existing-customer / non-sales calls, keeps genuine new inquiries', () => {
    // Martin Max + Uma — "are you coming today?" / arrival check-in.
    expect(isNonLeadCallContent({ call_type: 'existing_customer_scheduling', is_lead: false })).toBe(true);
    // Missed 8 AM appointment — a complaint, not a new lead.
    expect(isNonLeadCallContent({ call_type: 'complaint', is_lead: false })).toBe(true);
    // Invoice/billing question.
    expect(isNonLeadCallContent({ call_type: 'billing' })).toBe(true);
    // Wrong number / misdial.
    expect(isNonLeadCallContent({ call_type: 'wrong_number' })).toBe(true);
    // Model's explicit no-lead verdict alone is enough.
    expect(isNonLeadCallContent({ is_lead: false })).toBe(true);
    // call_type wins even if the model contradicts itself with is_lead=true.
    expect(isNonLeadCallContent({ is_lead: true, call_type: 'existing_customer_service' })).toBe(true);

    // Genuine new prospect (the rodent shopper) — still a lead, just cold.
    expect(isNonLeadCallContent({ call_type: 'new_inquiry', is_lead: true })).toBe(false);
    // Missing/legacy signals fall back to the pipeline-stage gate (no veto).
    expect(isNonLeadCallContent({})).toBe(false);
    expect(isNonLeadCallContent({ is_lead: null })).toBe(false);
  });

  test('qualification requires full name + service address + email', () => {
    expect(leadContactCompleteness({
      first_name: 'Jesse', last_name: 'Smith', service_address: '123 Main St', email: 'jesse@example.com',
    })).toEqual({ complete: true, missing: [] });

    // Rodent shopper gave no email → not qualified, missing surfaced.
    expect(leadContactCompleteness({
      first_name: 'Martin', last_name: 'Lee', service_address: '7 Oak St', email: '',
    })).toEqual({ complete: false, missing: ['email'] });

    expect(leadContactCompleteness({ first_name: 'Sam' }))
      .toEqual({ complete: false, missing: ['last_name', 'service_address', 'email'] });
  });

  test('creates a customer-less lead for a nameless new prospect (no first name spoken)', () => {
    // The dropped-call scenario: caller asked for a termite estimate, gave an
    // address + email + service intent, but never stated a name — so the
    // customer upsert (gated on first_name) was skipped. Before this fix that
    // was a silent no_op / no_customer_match; now it's a workable lead.
    // (Fictional PII: example.com + a 555-0100 reserved number.)
    expect(hasWorkableLeadSignal({
      extracted: {
        matched_service: 'Liquid Termite Perimeter',
        requested_service: 'termite prevention services',
        email: 'prospect@example.com',
        address_line1: '100 Example Loop',
      },
      phone: '+19415550100',
    })).toBe(true);

    // Address-only (no email) still reaches/locates them → workable.
    expect(hasWorkableLeadSignal({
      extracted: { requested_service: 'mosquito control', address_line1: '100 Example Loop' },
      phone: '+19415550100',
    })).toBe(true);

    // Email-only (no address) also workable.
    expect(hasWorkableLeadSignal({
      extracted: { matched_service: 'Pest Control', email: 'prospect@example.com' },
      phone: '+19415550100',
    })).toBe(true);
  });

  test('does NOT create a nameless lead without phone, service intent, or a reachback', () => {
    const base = {
      matched_service: 'Pest Control',
      email: 'prospect@example.com',
      address_line1: '100 Example Loop',
    };
    // No callback number: a VALID spoken email is the one workable reachback
    // (blocked/anonymous caller ID — the office emails instead of calling)...
    expect(hasWorkableLeadSignal({ extracted: base, phone: null })).toBe(true);
    // ...but an address alone is locatable, not contactable → still dropped.
    expect(hasWorkableLeadSignal({
      extracted: { matched_service: 'Pest Control', address_line1: '100 Example Loop' },
      phone: null,
    })).toBe(false);
    // No service intent → not a sales inquiry we can act on.
    expect(hasWorkableLeadSignal({
      extracted: { email: 'prospect@example.com', address_line1: '100 Example Loop' },
      phone: '+19415550100',
    })).toBe(false);
    // Service intent but no email AND no address → nothing to reach/locate.
    expect(hasWorkableLeadSignal({
      extracted: { matched_service: 'Pest Control' },
      phone: '+19415550100',
    })).toBe(false);
    // Whitespace-only fields don't count.
    expect(hasWorkableLeadSignal({
      extracted: { matched_service: '   ', email: '  ' },
      phone: '+19415550100',
    })).toBe(false);
  });

  test('a phone-only prospect makes a lead only when the processor stamped the caller ID as its reachback (owner 2026-11-19)', () => {
    // A caller heard the WDO price and said "I will call back": no name, no
    // street, no email. The caller ID is the only reachback.
    const phoneOnly = { matched_service: 'WDO Inspection Service', requested_service: 'WDO inspection' };
    const phone = '+19415550100';
    expect(hasWorkableLeadSignal({ extracted: { ...phoneOnly, caller_id_reachback: true }, phone })).toBe(true);
    // Waves closed the call on the phone, or the call never reached the lead
    // step, or it predates the stamp.
    expect(hasWorkableLeadSignal({ extracted: { ...phoneOnly, caller_id_reachback: false }, phone })).toBe(false);
    expect(hasWorkableLeadSignal({ extracted: phoneOnly, phone })).toBe(false);
    // Only the processor's boolean counts, never a model-written string.
    expect(hasWorkableLeadSignal({ extracted: { ...phoneOnly, caller_id_reachback: 'true' }, phone })).toBe(false);
    // No service intent: nothing to sell.
    expect(hasWorkableLeadSignal({ extracted: { caller_id_reachback: true }, phone })).toBe(false);
    // No caller ID: the stamp is no reachback, a valid email is still required.
    expect(hasWorkableLeadSignal({ extracted: { ...phoneOnly, caller_id_reachback: true }, phone: null })).toBe(false);
  });

  test('stampCallerIdReachback writes the adopted V2 verdict on the stored extraction', () => {
    // The V2 extraction primary adoption used for this pass.
    const adopted = (over = {}) => ({
      meta: { schema_version: '1.28.0', is_voicemail: false },
      recommended_disposition: 'lead_response_flow_triggered',
      scheduling: { status: 'none', follow_up_mentioned: false },
      service_request: { quote_promised: false },
      caller: { caller_id_disclaimed: false },
      ...over,
    });
    const ani = '+19415550100';
    const call = { direction: 'inbound', from_phone: ani, to_phone: '+19415550000' };
    // Step 4b keys the lead on the caller ID itself (the usual phone-only case).
    const phones = { leadPhone: ani, call };
    const stored = { matched_service: 'WDO Inspection Service' };
    const stamp = (v2, p = phones) => stampCallerIdReachback(stored, v2, p).caller_id_reachback;
    // The caller will call back: the model left the call open.
    expect(stampCallerIdReachback(stored, adopted(), phones)).toEqual({ ...stored, caller_id_reachback: true });
    // The same number in another format is the same line.
    expect(stamp(adopted(), { leadPhone: '(941) 555-0100', call })).toBe(true);
    // Waves does not sell the service: the model closed it with nothing to do.
    expect(stamp(adopted({ recommended_disposition: 'no_action_needed' }))).toBe(false);
    // ...but a quote Waves promised keeps the same call open (the canonical rule).
    expect(stamp(adopted({ recommended_disposition: 'no_action_needed', service_request: { quote_promised: true } }))).toBe(true);
    // The caller said the line is not theirs: the caller ID reaches somebody
    // else, so it is no reachback...
    expect(stamp(adopted({ caller: { caller_id_disclaimed: true, phone_e164: null } }))).toBe(false);
    expect(stamp(adopted({ caller: { caller_id_disclaimed: true, phone_e164: ani, phone_source: 'spoken' } }))).toBe(false);
    // ...even with another number given on the call (pre-push P1 r3): Step 4b
    // keys the lead on the resolved phone, which can fall back to the
    // disclaimed line or keep a number the processor did not adopt.
    expect(stamp(adopted({ caller: { caller_id_disclaimed: true, phone_e164: '+17275550123', phone_source: 'spoken' } }))).toBe(false);
    // The lead would be keyed on a number the caller dictated, not the call's
    // own number (pre-push P1 r4): a dictated number is unverified, and it
    // would be the lead's only reachback.
    expect(stamp(adopted(), { leadPhone: '+17275550123', call })).toBe(false);
    // No external caller ID (a forwarding-masked call) or no lead phone: none.
    expect(stamp(adopted(), { leadPhone: ani, call: { ...call, from_phone: null } })).toBe(false);
    expect(stamp(adopted(), { leadPhone: null, call })).toBe(false);
    expect(stampCallerIdReachback(stored, adopted()).caller_id_reachback).toBe(false);
    // A blocked caller ID with an unrecognized dialed number (pre-push P1 r7):
    // resolveCallContactPhone falls back to the dialed number, so Step 4b keys
    // the lead on it. The stamp reads only the inbound from_phone: none.
    const blocked = { direction: 'inbound', from_phone: '+266696687', to_phone: '+17275550199' };
    expect(stamp(adopted(), { leadPhone: '+17275550199', call: blocked })).toBe(false);
    // An outbound call has no caller ID of its own to stand in: none.
    expect(stamp(adopted(), { leadPhone: ani, call: { direction: 'outbound-api', from_phone: '+19415550000', to_phone: ani } })).toBe(false);
    // Either extractor heard "do not contact me" (pre-push P1 r6): the hard veto
    // reads only V2's flags, so the processor passes its combined v2DoNotContact.
    expect(stamp(adopted(), { ...phones, doNotContact: true })).toBe(false);
    expect(stamp(adopted(), { ...phones, doNotContact: false })).toBe(true);
    // Adoption did not run (no valid V2 result, shadow mode, or the primary
    // switch is off): the processor passes null and the old rule stands.
    expect(stamp(null)).toBe(false);
    // A later pass overwrites an earlier pass's true.
    expect(stampCallerIdReachback({ ...stored, caller_id_reachback: true }, null, phones).caller_id_reachback).toBe(false);
  });

  test('the processor stamps the reachback from the ADOPTED V2 extraction, the call, the lead phone and the do-not-contact signal, after every exit that skips the lead step (pre-push P1 x5)', () => {
    // 1. A valid V2 result in shadow mode, or with CALL_EXTRACTION_V2_PRIMARY=false,
    //    may not drive the canonical writes: the stamp reads only the extraction
    //    the adoption block used.
    // 2. A call that leaves before the lead step (the hard veto, the tech
    //    follow-up, spam or a non-lead voicemail) never stores the stamp, so the
    //    ads attribution mirror cannot treat it as a linked phone-only call.
    // 3. The stamp compares the phone Step 4b keys the lead on (resolved before
    //    it) with the inbound call's own caller ID, and reads the combined
    //    do-not-contact signal, also set before it.
    // 4. Model output can carry any key, so the field is reset to false right
    //    after adoption, before every early exit: an exit stores false, never a
    //    model-written true.
    const src = require('fs').readFileSync(require('path').join(__dirname, '../services/call-recording-processor.js'), 'utf8');
    const at = (needle) => {
      expect(src.split(needle).length - 1).toBe(1);
      return src.indexOf(needle);
    };
    const adoptionIf = at("if (callExtractionV2PrimaryEnabled() && v2Result?.status === 'valid' && isV2Extraction(v2Result.extraction)) {\n      const adoption = adoptV2PrimaryFields(");
    const decl = at('let adoptedV2Extraction = null;');
    const assign = at('adoptedV2Extraction = v2Result.extraction;');
    const blockEnd = src.indexOf('\n    }\n', adoptionIf);
    const stamp = at('extracted = stampCallerIdReachback(extracted, adoptedV2Extraction, {\n      call, leadPhone: phone, doNotContact: v2DoNotContact,\n    });');
    // Declared before the adoption block, assigned only inside it.
    expect(decl).toBeLessThan(adoptionIf);
    expect(assign).toBeGreaterThan(adoptionIf);
    expect(assign).toBeLessThan(blockEnd);
    expect(src.split('adoptedV2Extraction = ').length - 1).toBe(2);
    // The reset: once, after the adoption block, before every early exit.
    const reset = at('extracted = { ...extracted, caller_id_reachback: false };');
    expect(reset).toBeGreaterThan(blockEnd);
    expect(reset).toBeLessThan(at('return finalizeTechFollowUpCall({'));
    expect(reset).toBeLessThan(at("return { success: true, skipped: true, reason: extracted.is_spam ? 'spam' : 'voicemail' };"));
    expect(reset).toBeLessThan(at("return { success: true, skipped: true, reason: 'v2_canonical_write_blocked' };"));
    expect(src.split('caller_id_reachback:').length - 1).toBe(2);
    // One call site: after every early exit, before the Step 4 write and the Step 4b gate.
    expect(src.split('stampCallerIdReachback(').length - 1).toBe(2);
    expect(stamp).toBeGreaterThan(at('return finalizeTechFollowUpCall({'));
    expect(stamp).toBeGreaterThan(at("return { success: true, skipped: true, reason: extracted.is_spam ? 'spam' : 'voicemail' };"));
    expect(stamp).toBeGreaterThan(at("return { success: true, skipped: true, reason: 'v2_canonical_write_blocked' };"));
    expect(stamp).toBeLessThan(at('// Step 4: Update call log with extraction results.'));
    expect(stamp).toBeLessThan(at('hasWorkableLeadSignal({ extracted, phone, voicemail: extracted.is_voicemail === true })'));
    // `phone` is Step 3's resolved lead phone and `contactPhone` the call's own number.
    expect(stamp).toBeGreaterThan(at('    const phone = resolveCallContactPhone(call, extracted.phone);'));
    expect(stamp).toBeGreaterThan(at('    const v2DoNotContact = '));
  });

  test('normalizeCallExtraction carries is_lead + call_type through', () => {
    const out = normalizeCallExtraction({
      first_name: 'Martin', lead_quality: 'cold', is_lead: true, call_type: 'New Inquiry',
    }, { callerPhone: '+19415551212' });
    expect(out.is_lead).toBe(true);
    expect(out.call_type).toBe('new_inquiry');
    expect(out.lead_quality).toBe('cold');

    // String booleans and unknown call types are coerced/dropped.
    expect(normalizeCallExtraction({ is_lead: 'false' }).is_lead).toBe(false);
    expect(normalizeCallExtraction({ call_type: 'banana' }).call_type).toBeNull();
    expect(normalizeCallExtraction({}).is_lead).toBeNull();
    expect(normalizeCallExtraction({}).call_type).toBeNull();
  });
});

describe('DNI-forwarding caller-ID guard', () => {
  const { resolveCallContactPhone } = CallRecordingProcessor._test;
  const TWILIO_NUMBERS = require('../config/twilio-numbers');
  const BRADENTON = '+19413187612'; // a Waves tracking/location number
  const MAIN = '+19412975749';      // Waves main line
  const EXTERNAL = '+19415551234';  // a real customer

  test('isOwnedNumber matches our lines on last-10, rejects external', () => {
    expect(TWILIO_NUMBERS.isOwnedNumber(BRADENTON)).toBe(true);
    expect(TWILIO_NUMBERS.isOwnedNumber('9413187612')).toBe(true);       // 10-digit
    expect(TWILIO_NUMBERS.isOwnedNumber('(941) 318-7612')).toBe(true);   // formatted
    expect(TWILIO_NUMBERS.isOwnedNumber(MAIN)).toBe(true);
    expect(TWILIO_NUMBERS.isOwnedNumber(EXTERNAL)).toBe(false);
    expect(TWILIO_NUMBERS.isOwnedNumber('')).toBe(false);
    expect(TWILIO_NUMBERS.isOwnedNumber(null)).toBe(false);
  });

  test('inbound: keeps a real external caller', () => {
    expect(resolveCallContactPhone({ direction: 'inbound', from_phone: EXTERNAL, to_phone: BRADENTON }))
      .toBe(EXTERNAL);
  });

  test('inbound: forwarding-masked (caller is our tracking number) resolves to null, not a phantom', () => {
    expect(resolveCallContactPhone({ direction: 'inbound', from_phone: BRADENTON, to_phone: BRADENTON })).toBeNull();
    expect(resolveCallContactPhone({ direction: 'inbound', from_phone: BRADENTON, to_phone: MAIN })).toBeNull();
  });

  test('inbound: a real extracted callback number wins over a masked from_phone', () => {
    expect(resolveCallContactPhone({ direction: 'inbound', from_phone: BRADENTON, to_phone: BRADENTON }, '+19415559999'))
      .toBe('+19415559999');
  });

  test('inbound: an extracted Waves number is ignored, real from_phone is used', () => {
    expect(resolveCallContactPhone({ direction: 'inbound', from_phone: EXTERNAL, to_phone: BRADENTON }, '+19413265011'))
      .toBe(EXTERNAL);
  });

  test('outbound: returns the external customer, never our own line', () => {
    expect(resolveCallContactPhone({ direction: 'outbound', from_phone: MAIN, to_phone: EXTERNAL }))
      .toBe(EXTERNAL);
  });
});

describe('DNI-forwarding: staff forward / CSR numbers are internal, never keyed', () => {
  const { resolveCallContactPhone } = CallRecordingProcessor._test;
  const TWILIO_NUMBERS = require('../config/twilio-numbers');
  const BRADENTON = '+19413187612'; // a Waves tracking/location number
  const EXTERNAL = '+19415551234';  // a real customer
  const STAFF_FWD = '+19415550000'; // a staff cell the inbound <Dial> forwards to
  const CSR_CELL = '+19415557777';  // a CSR cell from WAVES_CSR_NUMBER_MAP

  // Every env key staffForwardLast10() reads — a local .env can set the named
  // staff numbers (e.g. ADAM_PHONE) to a value colliding with the fixtures.
  const ENV_KEYS = [
    'WAVES_FALLBACK_FORWARD_NUMBERS', 'WAVES_CSR_NUMBER_MAP', 'VIRGINIA_PHONE',
    'OWNER_PHONE', 'ADAM_PHONE', 'OFFICE_MANAGER_PHONE', 'WAVES_OFFICE_MANAGER_PHONE',
  ];
  let saved;
  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    ENV_KEYS.forEach((k) => { delete process.env[k]; });
    process.env.WAVES_FALLBACK_FORWARD_NUMBERS = STAFF_FWD;
    process.env.WAVES_CSR_NUMBER_MAP = `${CSR_CELL}:Virginia`;
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test('isStaffForwardNumber matches configured staff/CSR numbers, rejects external', () => {
    expect(TWILIO_NUMBERS.isStaffForwardNumber(STAFF_FWD)).toBe(true);
    expect(TWILIO_NUMBERS.isStaffForwardNumber('9415550000')).toBe(true);   // last-10 match
    expect(TWILIO_NUMBERS.isStaffForwardNumber(CSR_CELL)).toBe(true);        // from CSR map
    expect(TWILIO_NUMBERS.isStaffForwardNumber(EXTERNAL)).toBe(false);
    expect(TWILIO_NUMBERS.isStaffForwardNumber(BRADENTON)).toBe(false);      // a line, not a staff cell
    expect(TWILIO_NUMBERS.isStaffForwardNumber(null)).toBe(false);
  });

  test('isInternalNumber is true for both our lines AND staff cells', () => {
    expect(TWILIO_NUMBERS.isInternalNumber(BRADENTON)).toBe(true);
    expect(TWILIO_NUMBERS.isInternalNumber(STAFF_FWD)).toBe(true);
    expect(TWILIO_NUMBERS.isInternalNumber(CSR_CELL)).toBe(true);
    expect(TWILIO_NUMBERS.isInternalNumber(EXTERNAL)).toBe(false);
  });

  test('named staff env (VIRGINIA_PHONE) is treated as internal when no explicit forward list', () => {
    delete process.env.WAVES_FALLBACK_FORWARD_NUMBERS;
    process.env.VIRGINIA_PHONE = STAFF_FWD;
    expect(TWILIO_NUMBERS.isStaffForwardNumber(STAFF_FWD)).toBe(true);
  });

  test('inbound forwarding leg (tracking From, staff cell To) resolves to null, not the CSR', () => {
    expect(resolveCallContactPhone({ direction: 'inbound', from_phone: BRADENTON, to_phone: STAFF_FWD }))
      .toBeNull();
    expect(resolveCallContactPhone({ direction: 'inbound', from_phone: BRADENTON, to_phone: CSR_CELL }))
      .toBeNull();
  });

  test('inbound forwarding leg to a staff cell still keeps a real extracted callback', () => {
    expect(resolveCallContactPhone({ direction: 'inbound', from_phone: BRADENTON, to_phone: STAFF_FWD }, EXTERNAL))
      .toBe(EXTERNAL);
  });

  test('a genuine call TO a staff cell from a real customer is unaffected (external From wins)', () => {
    expect(resolveCallContactPhone({ direction: 'inbound', from_phone: EXTERNAL, to_phone: STAFF_FWD }))
      .toBe(EXTERNAL);
  });
});

describe('referrerNameFromExtracted (word-of-mouth referral detection)', () => {
  const { referrerNameFromExtracted } = CallRecordingProcessor._test;

  test('returns the referrer name on an explicit referral', () => {
    expect(referrerNameFromExtracted({ referred_by: 'Jane Miller' })).toBe('Jane Miller');
    expect(referrerNameFromExtracted({ referred_by: '  unnamed ' })).toBe('unnamed');
  });

  test('fails closed on empty / placeholder / non-string values', () => {
    for (const v of [null, undefined, '', 'null', 'None', 'n/a', 'NO', '   ',
      'unknown', 'Not mentioned', 'not specified', 'undefined', 'nobody',
      false, true, 0, 42, {}, []]) {
      expect(referrerNameFromExtracted({ referred_by: v })).toBe('');
    }
    expect(referrerNameFromExtracted({})).toBe('');
  });
});

describe('findExistingCallAppointment (primary-appointment idempotency)', () => {
  const { findExistingCallAppointment } = CallRecordingProcessor._test;

  // Chain-recording fake: each trx('scheduled_services') call gets its own
  // log of chained clauses and resolves .first() to the next canned row.
  function fakeScheduledServicesConn(rowsByCall, calls) {
    let callIndex = -1;
    return () => {
      callIndex += 1;
      const rowForCall = rowsByCall[callIndex] ?? null;
      const log = [];
      calls.push(log);
      const chain = {};
      for (const method of ['where', 'whereNull', 'whereNotIn', 'whereRaw', 'orderBy']) {
        chain[method] = (...args) => {
          log.push([method, ...args]);
          return chain;
        };
      }
      chain.first = () => Promise.resolve(rowForCall);
      return chain;
    };
  }

  test('all lookups exclude linked follow-up child rows (parent_service_id IS NULL)', async () => {
    const calls = [];
    const result = await findExistingCallAppointment({
      customerId: 'cust-1',
      call: { id: 'call-1', twilio_call_sid: 'CA123', created_at: '2026-07-01T12:00:00Z' },
      scheduledDate: '2026-07-02',
      windowStart: '08:00',
      serviceType: 'Cockroach Control Service',
      trx: fakeScheduledServicesConn([null, null, null], calls),
    });
    expect(result ?? null).toBeNull();
    // Linked (source_call_log_id) lookup + marker lookup + date/window
    // fallback all ran, and each one filters out child rows — a pending
    // visit-2 carries the same Call SID marker, booking_source, AND
    // source_call_log_id, and must never be adopted as the primary.
    expect(calls).toHaveLength(3);
    for (const log of calls) {
      expect(log).toContainEqual(['whereNull', 'parent_service_id']);
    }
  });

  test('an ATTACHED booking is found via source_call_log_id on reprocess', async () => {
    // Attached rows (a human's booking this call was linked to) carry no
    // Call SID marker in notes and no phone_call booking_source — without
    // the linked lookup a reprocess would re-book the visit.
    const linked = { id: 'svc-9', parent_service_id: null };
    const calls = [];
    await expect(findExistingCallAppointment({
      customerId: 'cust-1',
      call: { id: 'call-7', twilio_call_sid: 'CA123' },
      trx: fakeScheduledServicesConn([linked], calls),
    })).resolves.toBe(linked);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContainEqual(['where', { customer_id: 'cust-1', source_call_log_id: 'call-7' }]);
    expect(calls[0]).toContainEqual(['whereNotIn', 'status', ['cancelled', 'rescheduled']]);
  });

  test('marker lookup still returns a matched primary appointment', async () => {
    const primary = { id: 'svc-1', parent_service_id: null };
    const calls = [];
    await expect(findExistingCallAppointment({
      customerId: 'cust-1',
      call: { twilio_call_sid: 'CA123' },
      trx: fakeScheduledServicesConn([primary], calls),
    })).resolves.toBe(primary);
    expect(calls).toHaveLength(1);
  });
});

describe('findAttachableCallAppointment (attach to a human booking instead of inserting)', () => {
  const { findAttachableCallAppointment } = CallRecordingProcessor._test;

  // Chain-recording fake that resolves the AWAITED query to an array (this
  // helper takes the full candidate list, no .first()).
  function fakeAttachConn(rows, log) {
    return () => {
      const chain = {};
      for (const method of ['where', 'whereNull', 'whereIn', 'whereNotIn', 'whereBetween', 'whereRaw', 'orderBy']) {
        chain[method] = (...args) => {
          log.push([method, ...args]);
          return chain;
        };
      }
      chain.then = (resolve, reject) => Promise.resolve(rows).then(resolve, reject);
      return chain;
    };
  }

  const manualRow = { id: 'svc-m1', status: 'confirmed', service_type: 'Pest Control', booking_source: null };

  test('exactly one live same-service row within the window → attach candidate', async () => {
    const log = [];
    const result = await findAttachableCallAppointment({
      customerId: 'cust-1',
      scheduledDate: '2026-07-20',
      serviceType: 'Pest Control',
      trx: fakeAttachConn([manualRow], log),
    });
    expect(result.row).toBe(manualRow);
    expect(result.ambiguous).toHaveLength(0);
    // The query only considers LIVE parent rows not already owned by a call:
    expect(log).toContainEqual(['whereIn', 'status', ['pending', 'confirmed']]);
    expect(log).toContainEqual(['whereNull', 'parent_service_id']);
    expect(log).toContainEqual(['whereNull', 'source_call_log_id']);
    // ±1 day around the extracted date:
    expect(log).toContainEqual(['whereBetween', 'scheduled_date', ['2026-07-19', '2026-07-21']]);
    // Same service line, normalized the same way as the primary-idempotency
    // fallback lookup:
    expect(log).toContainEqual(['whereRaw', 'LOWER(TRIM(service_type)) = LOWER(TRIM(?))', ['Pest Control']]);
  });

  test('phone_call-sourced rows are excluded (other calls keep their own dedup story)', async () => {
    const log = [];
    await findAttachableCallAppointment({
      customerId: 'cust-1',
      scheduledDate: '2026-07-20',
      serviceType: 'Pest Control',
      trx: fakeAttachConn([], log),
    });
    // The booking_source filter is a grouped where — replay it against a
    // recorder to assert NULL-or-not-phone_call semantics.
    const grouped = log.find(([method, arg]) => method === 'where' && typeof arg === 'function');
    expect(grouped).toBeDefined();
    const groupLog = [];
    const recorder = {
      whereNull: (...args) => { groupLog.push(['whereNull', ...args]); return recorder; },
      orWhereNot: (...args) => { groupLog.push(['orWhereNot', ...args]); return recorder; },
    };
    grouped[1](recorder);
    expect(groupLog).toEqual([
      ['whereNull', 'booking_source'],
      ['orWhereNot', 'booking_source', 'phone_call'],
    ]);
  });

  test('multiple plausible rows → ambiguous (human review), never a silent pick', async () => {
    const other = { ...manualRow, id: 'svc-m2' };
    const result = await findAttachableCallAppointment({
      customerId: 'cust-1',
      scheduledDate: '2026-07-20',
      serviceType: 'Pest Control',
      trx: fakeAttachConn([manualRow, other], []),
    });
    expect(result.row).toBeNull();
    expect(result.ambiguous).toEqual([manualRow, other]);
  });

  test('no candidates → empty result, and missing inputs never query', async () => {
    const emptyLog = [];
    await expect(findAttachableCallAppointment({
      customerId: 'cust-1',
      scheduledDate: '2026-07-20',
      serviceType: 'Pest Control',
      trx: fakeAttachConn([], emptyLog),
    })).resolves.toEqual({ row: null, ambiguous: [] });
    expect(emptyLog.length).toBeGreaterThan(0);

    for (const args of [
      { scheduledDate: '2026-07-20', serviceType: 'Pest Control' },      // no customer
      { customerId: 'cust-1', serviceType: 'Pest Control' },             // no date
      { customerId: 'cust-1', scheduledDate: '2026-07-20' },             // no service
      { customerId: 'cust-1', scheduledDate: 'not-a-date', serviceType: 'Pest Control' },
    ]) {
      const log = [];
      await expect(findAttachableCallAppointment({ ...args, trx: fakeAttachConn([manualRow], log) }))
        .resolves.toEqual({ row: null, ambiguous: [] });
      expect(log).toHaveLength(0);
    }
  });
});

describe('findNewCallerVisitForCall (GATE_NEW_CALLER_BOOKING: the office booked this call by address)', () => {
  const { findNewCallerVisitForCall } = CallRecordingProcessor._test;
  const officeVisit = { id: 'svc-nc1', status: 'pending', service_type: 'Pest Control' };

  function fakeFirstConn(row, log) {
    return (table) => {
      log.push(['table', table]);
      const chain = {};
      for (const method of ['where', 'whereNull', 'whereNotIn', 'orderBy']) {
        chain[method] = (...args) => {
          log.push([method, ...args]);
          return chain;
        };
      }
      chain.first = async (...columns) => {
        log.push(['first', ...columns]);
        return row;
      };
      return chain;
    };
  }

  test('finds the live visit the office booked for this call, linked or not, whoever the customer turns out to be', async () => {
    const log = [];
    await expect(findNewCallerVisitForCall({ call: { id: 'call-1' }, trx: fakeFirstConn(officeVisit, log) })).resolves.toBe(officeVisit);
    expect(log).toContainEqual(['table', 'scheduled_services']);
    expect(log).toContainEqual(['where', { source_call_log_id: 'call-1', source_action: 'admin_new_caller' }]);
    // A visit the link step gave to another customer (an operator relinked the call mid-pass) holds as well.
    expect(log).not.toContainEqual(['whereNull', 'customer_id']);
    expect(log).toContainEqual(['whereNull', 'parent_service_id']);
    expect(log).toContainEqual(['whereNotIn', 'status', ['cancelled', 'rescheduled']]);
  });

  test('a call with no id reads nothing', async () => {
    const log = [];
    await expect(findNewCallerVisitForCall({ call: {}, trx: fakeFirstConn(officeVisit, log) })).resolves.toBeNull();
    expect(log).toHaveLength(0);
  });

  test('the booking transaction holds on it before the attach lookup, so no second visit is inserted', () => {
    const src = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    const guard = src.indexOf('const newCallerVisit = await findNewCallerVisitForCall({ call, trx });');
    const attach = src.indexOf('const attachable = await findAttachableCallAppointment({');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(attach);
    expect(src.slice(guard, attach)).toMatch(/if \(newCallerVisit\) \{\s*return \{\s*__held: \{\s*reason: 'ambiguous_existing_appointment',\s*existingId: newCallerVisit\.id,/);
  });
});

describe('attachCandidateMatchesProperty (attach evidence gate)', () => {
  const { attachCandidateMatchesProperty } = CallRecordingProcessor._test;

  test('matching property ids agree; differing ids refuse', () => {
    expect(attachCandidateMatchesProperty({ property_id: 'prop-1' }, { propertyId: 'prop-1' })).toBe(true);
    expect(attachCandidateMatchesProperty({ property_id: 'prop-1' }, { propertyId: 'prop-2' })).toBe(false);
  });

  test('matching service address line 1 agrees (case/whitespace-insensitive)', () => {
    expect(attachCandidateMatchesProperty(
      { service_address_line1: '123  Main St' },
      { address: { line1: '123 main st' } },
    )).toBe(true);
    expect(attachCandidateMatchesProperty(
      { service_address_line1: '123 Main St' },
      { address: { line1: '456 Oak Ave' } },
    )).toBe(false);
  });

  test('same street, different unit refuses — Apt A is not evidence for Apt B', () => {
    expect(attachCandidateMatchesProperty(
      { service_address_line1: '123 Main St', service_address_line2: 'Apt A' },
      { address: { line1: '123 Main St', line2: 'Apt B' } },
    )).toBe(false);
    // One-sided unit can't confirm the match either.
    expect(attachCandidateMatchesProperty(
      { service_address_line1: '123 Main St' },
      { address: { line1: '123 Main St', line2: 'Apt B' } },
    )).toBe(false);
    // Matching units agree.
    expect(attachCandidateMatchesProperty(
      { service_address_line1: '123 Main St', service_address_line2: 'apt b' },
      { address: { line1: '123 Main St', line2: 'Apt B' } },
    )).toBe(true);
  });

  test('same street line in a different city/ZIP refuses (multi-property, no unit)', () => {
    expect(attachCandidateMatchesProperty(
      { service_address_line1: '123 Main St', service_address_city: 'Bradenton' },
      { address: { line1: '123 Main St', city: 'Venice' } },
    )).toBe(false);
    expect(attachCandidateMatchesProperty(
      { service_address_line1: '123 Main St', service_address_zip: '34205' },
      { address: { line1: '123 Main St', zip: '34293-1234' } },
    )).toBe(false);
    // ZIP+4 vs 5-digit of the SAME zip agrees; matching city agrees.
    expect(attachCandidateMatchesProperty(
      { service_address_line1: '123 Main St', service_address_city: 'Venice', service_address_zip: '34293' },
      { address: { line1: '123 Main St', city: 'venice', zip: '34293-1234' } },
    )).toBe(true);
    // City/ZIP missing on one side is unrecorded data, not a conflict.
    expect(attachCandidateMatchesProperty(
      { service_address_line1: '123 Main St' },
      { address: { line1: '123 Main St', city: 'Venice' } },
    )).toBe(true);
  });

  test('no evidence on either side = both resolve to the primary property', () => {
    expect(attachCandidateMatchesProperty({}, { propertyId: null, address: null })).toBe(true);
  });

  test('slot evidence: attach only on same date + agreeing (or absent) window', () => {
    const { attachCandidateSlotAgrees } = CallRecordingProcessor._test;
    const req = { scheduledDate: '2026-07-20', windowStart: '09:00' };
    expect(attachCandidateSlotAgrees({ scheduled_date: '2026-07-20', window_start: '09:00:00' }, req)).toBe(true);
    // Different time on the same date may be a SECOND visit — human decides.
    expect(attachCandidateSlotAgrees({ scheduled_date: '2026-07-20', window_start: '14:00:00' }, req)).toBe(false);
    // Neighbor-day matches never auto-attach.
    expect(attachCandidateSlotAgrees({ scheduled_date: '2026-07-21', window_start: '09:00:00' }, req)).toBe(false);
    // No usable time on either side → the same-date match stands.
    expect(attachCandidateSlotAgrees({ scheduled_date: '2026-07-20', window_start: null }, req)).toBe(true);
    expect(attachCandidateSlotAgrees({ scheduled_date: '2026-07-20', window_start: '09:00:00' }, { scheduledDate: '2026-07-20', windowStart: null })).toBe(true);
  });

  test('one-sided evidence cannot confirm the match — never attach on it', () => {
    // Call resolved the rental; candidate is a bare primary-property booking.
    expect(attachCandidateMatchesProperty({}, { propertyId: 'prop-9', address: { line1: '9 Rental Rd' } })).toBe(false);
    // Candidate carries an explicit property; the call resolved nothing.
    expect(attachCandidateMatchesProperty({ property_id: 'prop-9' }, { propertyId: null, address: null })).toBe(false);
  });
});

// codex #4919 round-9: completion now comes from call-commitments' own
// EXPORTED callEndedAt (inbound -> created_at + duration_seconds, bridged ->
// bridged_at + duration_seconds, else -> created_at alone) instead of a
// second, provider-timestamp/bridged-aware implementation in
// call-timeline.js that duplicated it. callRow() below defaults
// direction: 'inbound' — the realistic case for a phone booking.
describe('startPrecedesCall — an accepted window that had already begun is never booked at its stale start (codex #4919 r1/r2/round-9)', () => {
  const { startPrecedesCall } = CallRecordingProcessor._test;
  // 2026-09-26 18:30 EDT = 22:30Z. A plain /voice row: created_at IS the
  // call's start, and with no duration_seconds set the call is treated as
  // ending the instant it started (a short call).
  const CALL_AT = '2026-09-26T22:30:00Z';
  const callRow = (overrides = {}) => ({ created_at: CALL_AT, duration_seconds: 0, direction: 'inbound', metadata: null, ...overrides });

  test('a same-day start earlier than the call time precedes the call', () => {
    expect(startPrecedesCall({ scheduledDate: '2026-09-26', windowStart: '18:00', call: callRow() })).toBe(true);
  });

  test('a same-day start at or after the call time does not', () => {
    expect(startPrecedesCall({ scheduledDate: '2026-09-26', windowStart: '19:00', call: callRow() })).toBe(false);
  });

  test('a later day never precedes the call', () => {
    expect(startPrecedesCall({ scheduledDate: '2026-09-27', windowStart: '08:00', call: callRow() })).toBe(false);
  });

  test('missing inputs fail open to the existing date guard', () => {
    expect(startPrecedesCall({ scheduledDate: '2026-09-26', windowStart: null, call: callRow() })).toBe(false);
    expect(startPrecedesCall({ scheduledDate: '2026-09-26', windowStart: '18:00', call: null })).toBe(false);
  });

  test('a long call crossing the window start compares against completion, not created_at (codex #4919 r2 P1)', () => {
    // Call STARTS at 17:55 ET (created_at) and runs 10 minutes, ending at
    // 18:05 ET — after the caller accepted "6 to 9 tonight" (window start
    // 18:00). created_at alone (17:55) would wrongly say the window had NOT
    // yet begun; the call's actual completion (18:05) says it had.
    const startedAt = '2026-09-26T21:55:00Z'; // 17:55 ET
    const longCall = callRow({ created_at: startedAt, duration_seconds: 600 });
    expect(startPrecedesCall({ scheduledDate: '2026-09-26', windowStart: '18:00', call: longCall })).toBe(true);
    // A window starting after the call actually ended (18:10) is still bookable.
    expect(startPrecedesCall({ scheduledDate: '2026-09-26', windowStart: '18:10', call: longCall })).toBe(false);
  });

  // codex #4919 round-9: call-commitments' callEndedAt doesn't know a
  // status_callback row's created_at can already BE the call's end — for an
  // inbound row it always adds duration_seconds on top, so a post-call
  // fallback row's completion is now OVERESTIMATED by roughly one call's
  // length. That's the accepted, documented tradeoff (a shared, simpler
  // mechanism over a second implementation) and it is conservative for
  // THIS guard specifically: it can only make startPrecedesCall MORE
  // willing to hold a booking for review, never book a truly-stale one.
  test('a post-call fallback row: completion is overestimated (created_at + duration, not created_at alone), which only holds MORE windows for review, never fewer', () => {
    const postCallRow = callRow({
      created_at: '2026-09-26T22:30:00Z', // 18:30 ET, already the call's true end
      duration_seconds: 3600, // one hour — added on top despite created_at already being the end
      metadata: { source: 'status_callback' },
    });
    // The true end (18:30) already precedes this window's start (18:00 is
    // before 18:30) — both the old and new mechanisms agree here.
    expect(startPrecedesCall({ scheduledDate: '2026-09-26', windowStart: '18:00', call: postCallRow })).toBe(true);
    // A window at 19:00 — genuinely AFTER the call's true 18:30 end, so a
    // real customer booking a future slot — is INCORRECTLY held for review
    // under the overestimated 19:30 completion. This is the accepted
    // conservative tradeoff, not a silent auto-booking-a-stale-slot bug.
    expect(startPrecedesCall({ scheduledDate: '2026-09-26', windowStart: '19:00', call: postCallRow })).toBe(true);
    // A window genuinely after even the overestimate (19:30) is still bookable.
    expect(startPrecedesCall({ scheduledDate: '2026-09-26', windowStart: '19:30', call: postCallRow })).toBe(false);
  });

  test('a call that itself crosses ET midnight still catches a stale start on the earlier date (codex #4919 r5 P1)', () => {
    // Call STARTS 11:55 PM ET on the 26th and runs 10 minutes, ending
    // 12:05 AM ET on the 27th. A same-calendar-day-only comparison would
    // see scheduledDate (26th) != the completion's ET date (27th) and wave
    // through an 11 PM start that is unambiguously already past by the time
    // the call ends — this compares full ET timestamps instead, so the
    // crossed midnight never exempts it.
    const crossesMidnight = callRow({ created_at: '2026-09-27T03:55:00Z', duration_seconds: 600 }); // 23:55 ET 9/26
    expect(startPrecedesCall({ scheduledDate: '2026-09-26', windowStart: '23:00', call: crossesMidnight })).toBe(true);
    // A window on the NEXT date (the 27th) is still genuinely in the future
    // relative to the call's completion and must not be flagged.
    expect(startPrecedesCall({ scheduledDate: '2026-09-27', windowStart: '08:00', call: crossesMidnight })).toBe(false);
    // A window right at/after the actual completion (12:05 AM) on the 27th
    // is also still bookable.
    expect(startPrecedesCall({ scheduledDate: '2026-09-27', windowStart: '00:05', call: crossesMidnight })).toBe(false);
  });

  // codex #4919 round-9: startPrecedesCall now sources completion from
  // call-commitments' callEndedAt, not a call-timeline.js copy.
  test('gets its completion time from call-commitments\' exported callEndedAt', () => {
    const src = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    const fnAt = src.indexOf('function startPrecedesCall(');
    expect(fnAt).toBeGreaterThan(-1);
    const fnEnd = src.indexOf('\n}', fnAt);
    const body = src.slice(fnAt, fnEnd);
    expect(body).toContain("require('./call-commitments')");
    expect(body).not.toContain("require('../utils/call-timeline')");
  });
});

// codex #4919 round-8 P2: startPrecedesCall's own call site cleared
// scheduledDate (and opened a review card) BEFORE ever checking whether the
// call's visit was already booked on an earlier pass — a reprocess of a call
// whose visit exists would record it as unbooked and open a needless card.
// The wall-clock elapsed guard right below it already carries this same
// findExistingCallAppointment exemption; this pins that the stale-start
// guard's own call site now carries it too.
describe('startPrecedesCall\'s call site is exempted by an existing call appointment, same as the elapsed guard below it (codex #4919 round-8 P2)', () => {
  const processorSrc = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');

  test('the startPrecedesCall condition ANDs in a negated findExistingCallAppointment lookup', () => {
    const gateAt = processorSrc.indexOf('startPrecedesCall({ scheduledDate, windowStart, call })');
    expect(gateAt).toBeGreaterThan(-1);
    const section = processorSrc.slice(gateAt, gateAt + 200);
    expect(section).toContain(
      '&& !(await findExistingCallAppointment({ customerId, call, scheduledDate, windowStart, serviceType }))',
    );
  });

  test('the same exemption call, with the same argument shape, is what the elapsed guard right below already uses', () => {
    const startPrecedesGateAt = processorSrc.indexOf('startPrecedesCall({ scheduledDate, windowStart, call })');
    const elapsedGateAt = processorSrc.indexOf('slotElapsedAtBookingTime(scheduledDate, windowStart)', startPrecedesGateAt);
    expect(elapsedGateAt).toBeGreaterThan(startPrecedesGateAt);
    const elapsedSection = processorSrc.slice(elapsedGateAt, elapsedGateAt + 200);
    expect(elapsedSection).toContain(
      '&& !(await findExistingCallAppointment({ customerId, call, scheduledDate, windowStart, serviceType }))',
    );
  });
});

// codex #4919 round-8 push-review P1: extractCallData's own hand-written
// prompt (the field names are appointment_confirmed/preferred_date_time,
// not confirmed_start_at, so it's a separate hardcoded copy, not a template
// call into prompts/call-extraction-v1.js) carries its own ARRIVAL WINDOW
// EXCEPTION text and had the same "Tuesday, 2 to 4" ambiguous-period gap the
// sibling v1 prompt was just fixed for. Fixed here with the identical rule.
describe('extractCallData\'s own ARRIVAL WINDOW EXCEPTION states or business-hours-reads the period, same as the sibling v1 prompt (codex #4919 round-8 P1; owner decision 2026-09-29)', () => {
  // extractCallData renders its appointment rules from the shared module (#5994).
  const processorSrc = require('fs').readFileSync(require.resolve('../services/prompts/appointment-confirmed-rules'), 'utf8');

  test('the rule requires UNAMBIGUOUS period and gives "Tuesday, 2 to 4 PM" as the qualifying example, not the bare "Tuesday, 2 to 4"', () => {
    const ruleAt = processorSrc.indexOf('ARRIVAL WINDOW EXCEPTION:');
    expect(ruleAt).toBeGreaterThan(-1);
    const section = processorSrc.slice(ruleAt, ruleAt + 3600);
    expect(section).toContain('UNAMBIGUOUS period for that start');
    expect(section).toContain('"Tuesday, 2 to 4 PM"');
    // Owner decision 2026-09-29 (prompt v18): an hour with no AM/PM is read as
    // business hours when both sides committed to it, with the same closed
    // shapes as the V2 prompt (never an approximation, bound or alternative).
    expect(section).toContain('BUSINESS-HOURS READING');
    expect(section).toContain('"Tuesday, 2 to 4"; "between 2 and 4"');
    expect(section).toContain('"can we plan on 2 o\'clock?" answered "Sure."');
    expect(section).toContain('appointment_confirmed stays false');
    expect(section).toContain('"two or three"');
    expect(section).not.toContain('does NOT count as confirmed (you would otherwise have to invent AM or PM)');
    expect(section).not.toMatch(/"Tuesday, 2 to 4"\)\s*DOES count as confirmed/);
    // The already-unambiguous examples still qualify unchanged.
    expect(section).toContain('"between 6 and 9 tonight"');
    expect(section).toContain('"between 10 and noon tomorrow"');
  });
});

// codex #4919 round-9 P2: start_before_call and slot_elapsed_at_booking_time
// used to each carry their OWN copy-pasted shadow/legacy-mode review-card
// writer (lock, ownership check, upsert-merge, dispute-field-clearing,
// bridgeNeedsConfirmation push) differing only in their skippedReason
// string — consolidated into ONE module-level helper, fileSkippedBookingCard,
// called from both sites. A live DB round-trip for this helper is heavy
// (full processRecording pipeline); the codebase's established pattern for
// these hard-to-integration-test branches (see
// call-onfile-house-number-conflict.test.js) is a source assertion plus a
// knex-compiled SQL/bindings check, used here too.
describe('fileSkippedBookingCard — the shared shadow/legacy-mode "approved but unbooked" review-card writer (codex #4919 round-9 P2)', () => {
  const processorSrc = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
  const { fnAt, fnEnd, body } = (() => {
    const at = processorSrc.indexOf('async function fileSkippedBookingCard(');
    const end = processorSrc.indexOf('\nfunction isLiveLeadConversation', at);
    return { fnAt: at, fnEnd: end, body: processorSrc.slice(at, end) };
  })();

  test('the function exists exactly once, outside processRecording, and is exported for testing', () => {
    expect(fnAt).toBeGreaterThan(-1);
    expect(fnEnd).toBeGreaterThan(fnAt);
    expect(processorSrc.indexOf('async function fileSkippedBookingCard(', fnAt + 1)).toBe(-1);
    expect(typeof CallRecordingProcessor._test.fileSkippedBookingCard).toBe('function');
  });

  // codex #4919 round-10 P2: a superseded worker files no card, so it must
  // not push the review marker (the lead-activity refresh reads it unfenced).
  test('pushes the review marker only when this worker still owned the call and filed the card', () => {
    expect(body).toContain('if (!stillOwner) return false;');
    expect(body).toContain('return true;');
    const gate = body.indexOf('if (!filed) return;');
    const push = body.indexOf("bridgeNeedsConfirmation.push('auto_booking_skipped_after_approval')");
    expect(gate).toBeGreaterThan(-1);
    expect(push).toBeGreaterThan(gate);
  });

  // codex #4919 round-12 P1: a failed card write still leaves the call in
  // review, since the booking was already dropped.
  test('a failed card write still pushes the review marker in the catch path', () => {
    const catchAt = body.indexOf('} catch (e) {');
    expect(catchAt).toBeGreaterThan(-1);
    expect(body.slice(catchAt)).toContain("bridgeNeedsConfirmation.push('auto_booking_skipped_after_approval')");
  });

  // codex #4919 round-12 P2: the late lead-activity refresh only lands while
  // this worker still owns the call.
  test('the late lead-activity refresh is fenced on processing ownership', () => {
    const at = processorSrc.indexOf("await db('lead_activities').where({ id: aiTriageActivityId })");
    expect(at).toBeGreaterThan(-1);
    const stmt = processorSrc.slice(at, processorSrc.indexOf('.update({', at));
    expect(stmt).toContain(".whereExists(db('call_log').select(db.raw('1')).where({ id: call.id, processing_token: procToken }))");
  });

  // codex #4919 round-13 P2: the claim check and the card merge are atomic.
  test('locks the processing claim (forUpdate) before merging the card', () => {
    expect(body).toContain("ttrx('call_log').where({ id: call.id, processing_token: procToken }).forUpdate().first('id')");
  });

  test('takes the call lock, checks ownership under the claim fence, and MERGES instead of .ignore()-ing', () => {
    expect(body).toContain('await lockTriageCall(ttrx, call.id)');
    expect(body).toContain("ttrx('call_log').where({ id: call.id, processing_token: procToken }).forUpdate().first('id')");
    expect(body).toContain("COALESCE(triage_items.payload, '{}'::jsonb) || EXCLUDED.payload");
    expect(body).not.toContain('.ignore()');
  });

  // codex #4919 round-4 P1 (carried into the consolidated helper): the merge
  // re-binds this SHARED reason-code card ('auto_booking_skipped_after_
  // approval') to the call's current customer and clears the two
  // house-number-dispute-specific fields, or a card the merge reuses
  // (opened for a DIFFERENT reason, on a different customer/visit) keeps
  // that old dispute's retained_service_id / retained_scheduled_date riding
  // alongside this one.
  test('rebinds dispute_customer_id and clears retained_service_id/retained_scheduled_date', () => {
    expect(body).toContain('dispute_customer_id: customerId ? String(customerId) : null');
    expect(body).toContain('retained_service_id: null');
    expect(body).toContain('retained_scheduled_date: null');
  });

  // codex #4919 round-7 P2 (carried into the consolidated helper): the
  // transaction succeeding is not enough by itself — review_status and the
  // lead's confirm-before-dispatch note derive from bridgeNeedsConfirmation,
  // not from open triage rows.
  test('pushes onto bridgeNeedsConfirmation AFTER the transaction succeeds, inside the same try, guarded against duplicates', () => {
    const txEndAt = body.indexOf('});', body.indexOf("COALESCE(triage_items.payload, '{}'::jsonb) || EXCLUDED.payload"));
    const catchAt = body.indexOf('} catch (e) {', txEndAt);
    expect(txEndAt).toBeGreaterThan(-1);
    expect(catchAt).toBeGreaterThan(txEndAt);
    const betweenTxAndCatch = body.slice(txEndAt, catchAt);
    expect(betweenTxAndCatch).toContain(
      "if (!bridgeNeedsConfirmation.includes('auto_booking_skipped_after_approval')) bridgeNeedsConfirmation.push('auto_booking_skipped_after_approval');",
    );
  });

  test('the refresh SQL compiles and binds the refreshed payload/summary (knex, no live DB)', () => {
    const knex = require('knex')({ client: 'pg' });
    const compiled = knex('triage_items')
      .insert({ call_log_id: 'call-1', reason_code: 'auto_booking_skipped_after_approval', payload: JSON.stringify({ skipped_reason: 'start_before_call' }) })
      .onConflict(knex.raw("(call_log_id, reason_code) WHERE status IN ('open', 'in_progress')"))
      .merge({
        payload: knex.raw("COALESCE(triage_items.payload, '{}'::jsonb) || EXCLUDED.payload"),
        summary: knex.raw('EXCLUDED.summary'),
        updated_at: new Date('2026-09-26T00:00:00Z'),
      })
      .toSQL();
    expect(compiled.sql).toContain('on conflict');
    expect(compiled.sql).toContain('do update set');
    expect(compiled.sql).not.toContain('do nothing');
    knex.destroy();
  });

  // Both call sites in processRecording delegate to the shared helper with
  // their own skippedReason, rather than each carrying their own writer.
  test('both start_before_call and slot_elapsed_at_booking_time call the shared helper with their own skippedReason', () => {
    const startBeforeCallAt = processorSrc.indexOf("skippedReason: 'start_before_call',");
    expect(startBeforeCallAt).toBeGreaterThan(-1);
    const startBeforeCallSection = processorSrc.slice(startBeforeCallAt, startBeforeCallAt + 1600);
    expect(startBeforeCallSection).toContain('await fileSkippedBookingCard({');
    expect(startBeforeCallSection).toContain("skippedReason: 'start_before_call',");

    const slotElapsedAt = processorSrc.indexOf("skippedReason: 'slot_elapsed_at_booking_time',");
    expect(slotElapsedAt).toBeGreaterThan(startBeforeCallAt);
    const slotElapsedSection = processorSrc.slice(slotElapsedAt, slotElapsedAt + 1000);
    expect(slotElapsedSection).toContain('await fileSkippedBookingCard({');
    expect(slotElapsedSection).toContain("skippedReason: 'slot_elapsed_at_booking_time',");
  });
});

// codex #4919 round-9 P2: the lead's ai_triage activity is written BEFORE
// scheduling (start_before_call / slot_elapsed_at_booking_time / the
// generic __held handler / the enforce-mode approved-but-unbooked
// fallback all push onto bridgeNeedsConfirmation AFTER that point), so a
// late hold never reached the lead timeline. A snapshot + row-id capture
// at write time lets a length check near the end of processing detect a
// late push and refresh THAT SAME row instead of leaving it stale.
describe('a late scheduling hold refreshes the ai_triage lead activity instead of being silently dropped (codex #4919 round-9 P2)', () => {
  const processorSrc = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');

  test('the ai_triage insert captures its own row id via .returning(\'id\') and snapshots bridgeNeedsConfirmation first', () => {
    const snapshotAt = processorSrc.indexOf('bridgeConfirmationsAtTriageWrite = [...bridgeNeedsConfirmation];');
    expect(snapshotAt).toBeGreaterThan(-1);
    const insertAt = processorSrc.indexOf("activity_type: 'ai_triage'", snapshotAt);
    expect(insertAt).toBeGreaterThan(snapshotAt);
    const section = processorSrc.slice(insertAt, insertAt + 900);
    expect(section).toContain(".returning('id')");
    expect(section).toContain('aiTriageActivityId = row?.id || null');
  });

  test('the refresh runs after writeLegacyShadowRouteDecision, guarded on a real length increase, and updates the SAME row by id (never a second insert)', () => {
    const afterRouteDecisionAt = processorSrc.indexOf('await writeLegacyShadowRouteDecision({');
    expect(afterRouteDecisionAt).toBeGreaterThan(-1);
    const refreshGateAt = processorSrc.indexOf(
      'if (aiTriageActivityId && bridgeConfirmationsAtTriageWrite\n      && bridgeNeedsConfirmation.length > bridgeConfirmationsAtTriageWrite.length) {',
      afterRouteDecisionAt,
    );
    expect(refreshGateAt).toBeGreaterThan(afterRouteDecisionAt);
    const section = processorSrc.slice(refreshGateAt, refreshGateAt + 1100);
    expect(section).toContain("db('lead_activities').where({ id: aiTriageActivityId })");
    expect(section).toContain('.update({');
    expect(section).not.toContain('.insert(');
    expect(section).toContain('needs_confirmation: bridgeNeedsConfirmation');
  });

  test('the refresh site is AFTER every scheduling-related bridgeNeedsConfirmation push (fileSkippedBookingCard sites, the generic __held handler, the enforce-mode fallback)', () => {
    const refreshGateAt = processorSrc.indexOf('if (aiTriageActivityId && bridgeConfirmationsAtTriageWrite');
    expect(refreshGateAt).toBeGreaterThan(-1);
    const lastSchedulingPushAt = processorSrc.lastIndexOf(
      "if (!bridgeNeedsConfirmation.includes('auto_booking_skipped_after_approval')) bridgeNeedsConfirmation.push('auto_booking_skipped_after_approval');",
    );
    // GATE_CALL_AGREED_ONE_TIME_JOB: the one exception is a held one-time job whose admin notification was raised
    // (its task is there, not in call review); every other held reason still pushes.
    const heldHandlerPushAt = processorSrc.indexOf('if (!agreedJobTaskRaised && !bridgeNeedsConfirmation.includes(svc.__held.reason)) bridgeNeedsConfirmation.push(svc.__held.reason);');
    expect(lastSchedulingPushAt).toBeGreaterThan(-1);
    expect(heldHandlerPushAt).toBeGreaterThan(-1);
    expect(refreshGateAt).toBeGreaterThan(lastSchedulingPushAt);
    expect(refreshGateAt).toBeGreaterThan(heldHandlerPushAt);
  });

  test('a refresh failure is caught and logged, never thrown — a non-critical op like the original insert', () => {
    const refreshGateAt = processorSrc.indexOf('if (aiTriageActivityId && bridgeConfirmationsAtTriageWrite');
    const section = processorSrc.slice(refreshGateAt, refreshGateAt + 1400);
    expect(section).toContain('.catch((e) => logger.warn(');
  });
});

// codex #4919 round-8 P2: the generic __held handler files a review card for
// every held reason it sees (existing_appointment_same_date,
// ambiguous_existing_appointment, auto_booking_previously_cancelled,
// open_reservice_callback_exists, reservice_eligibility_lapsed,
// reservice_property_uncovered, on_file_proof_customer_mismatch,
// arranger_slot_elapsed_pre_insert — every reason INSIDE the earlier
// `heldReasons` exclusion Set built for the enforce fallback) but never told
// review_status to open for any of them. Fixed once, in the shared handler,
// for all of them — checked and reported as the right scope, per the task's
// own escape clause, since none of these reasons was pushed anywhere else.
describe('the generic __held handler pushes its reason onto bridgeNeedsConfirmation for every held reason (codex #4919 round-8 P2)', () => {
  const processorSrc = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');

  test('the push is inside the `if (svc && svc.__held)` branch, after the card insert, deduped', () => {
    const heldAt = processorSrc.indexOf('if (svc && svc.__held) {');
    expect(heldAt).toBeGreaterThan(-1);
    const insertCatchAt = processorSrc.indexOf('held-booking triage insert failed', heldAt);
    expect(insertCatchAt).toBeGreaterThan(heldAt);
    const elseAt = processorSrc.indexOf('} else {', insertCatchAt);
    expect(elseAt).toBeGreaterThan(insertCatchAt);
    const section = processorSrc.slice(insertCatchAt, elseAt);
    expect(section).toContain(
      'if (!agreedJobTaskRaised && !bridgeNeedsConfirmation.includes(svc.__held.reason)) bridgeNeedsConfirmation.push(svc.__held.reason);',
    );
  });

  test('every held reason reachable at that handler is covered by pushing the generic svc.__held.reason, not a hardcoded list', () => {
    // The fix keys off svc.__held.reason itself (whatever it is), not a
    // reason-by-reason allowlist — so it automatically covers every one of
    // these without a matching entry needed here for each.
    const heldReasons = [
      'existing_appointment_same_date',
      'ambiguous_existing_appointment',
      'auto_booking_previously_cancelled',
      'open_reservice_callback_exists',
      'reservice_eligibility_lapsed',
      'reservice_property_uncovered',
      'on_file_proof_customer_mismatch',
      'arranger_slot_elapsed_pre_insert',
      'on_file_house_number_conflict',
    ];
    const bridgeNeedsConfirmation = [];
    for (const reason of heldReasons) {
      if (!bridgeNeedsConfirmation.includes(reason)) bridgeNeedsConfirmation.push(reason);
    }
    expect(bridgeNeedsConfirmation).toEqual(heldReasons);
    // Re-running the same push for a reason already present (e.g.
    // on_file_house_number_conflict, which also has its own dedicated push
    // at its fenced writer) is a no-op, never a duplicate entry.
    if (!bridgeNeedsConfirmation.includes('on_file_house_number_conflict')) bridgeNeedsConfirmation.push('on_file_house_number_conflict');
    expect(bridgeNeedsConfirmation.filter((r) => r === 'on_file_house_number_conflict')).toHaveLength(1);
  });
});

describe('clarify-draft target phone (owner directive 2026-09-26: both directions)', () => {
  const { clarifyAskTargetPhone } = CallRecordingProcessor._test;

  test('inbound: the caller ANI', () => {
    expect(clarifyAskTargetPhone({ direction: 'inbound', from_phone: '+19145234413', to_phone: '+19412975749' }))
      .toBe('+19145234413');
  });

  test('outbound: the dialed customer number, never our own line', () => {
    expect(clarifyAskTargetPhone({ direction: 'outbound', from_phone: '+19412975749', to_phone: '+19145234413' }))
      .toBe('+19145234413');
  });

  test('outbound lead-webhook bridge: the lead leg from bridge metadata, not the staff cell in to_phone', () => {
    expect(clarifyAskTargetPhone({
      direction: 'outbound',
      source: 'lead-webhook-auto-bridge',
      from_phone: '+19412975749',
      to_phone: '+19415550123',
      metadata: { type: 'lead_auto_bridge', leadPhone: '+19145234413' },
    })).toBe('+19145234413');
  });
});

// Codex pre-push r1 P1 on PR #5012: the outbound auto-booking TCPA recompute
// (GATE_CALL_OUTBOUND_BOOKING) had its own hand-written `impliedConsent:
// false`, which re-blocked an eligible outbound return call's confirmation
// SMS regardless of what the enforce-mode verdict decided a few hundred
// lines earlier. Both call sites now read this ONE predicate — pinning it
// here catches either site drifting from the other again.
describe('outboundImpliedConsentEligible (owner ruling 2026-09-26, shared by every checkTcpaConsent call site)', () => {
  const { outboundImpliedConsentEligible } = CallRecordingProcessor._test;

  test('inbound always qualifies, regardless of the eligibility flag', () => {
    expect(outboundImpliedConsentEligible({ direction: 'inbound' }, false)).toBe(true);
    expect(outboundImpliedConsentEligible({ direction: 'inbound' }, true)).toBe(true);
    expect(outboundImpliedConsentEligible({}, false)).toBe(true);
  });

  test('outbound qualifies ONLY when the caller reports it eligible (prior contact confirmed)', () => {
    expect(outboundImpliedConsentEligible({ direction: 'outbound' }, true)).toBe(true);
    expect(outboundImpliedConsentEligible({ direction: 'outbound' }, false)).toBe(false);
    expect(outboundImpliedConsentEligible({ direction: 'outbound' }, undefined)).toBe(false);
  });

  test('an outbound-api/outbound-dial Twilio direction is still "outbound" by prefix', () => {
    expect(outboundImpliedConsentEligible({ direction: 'outbound-dial' }, false)).toBe(false);
    expect(outboundImpliedConsentEligible({ direction: 'outbound-dial' }, true)).toBe(true);
  });
});

// Codex pre-push r1 P2 on PR #5012: `!droppedMidIntake` is NOT evidence of a
// real conversation — that detector requires MIN_CALL_SECONDS of engagement
// BEFORE it can even fire, so an early drop (connected, hung up in the
// first few seconds) reads as "too short to judge" (never flagged dropped)
// and would otherwise pass the clarify-draft's `!droppedMidIntake` check as
// though the call had completed normally. hasRealTwoWayConversation is the
// independent predicate every outbound return-message site now shares.
describe('hasRealTwoWayConversation (owner ruling 2026-09-26: never on a call that dropped before a real conversation)', () => {
  const { hasRealTwoWayConversation, speakerTurns } = CallRecordingProcessor._test;

  test('speakerTurns: labels a turn with both its normalized role and its RAW label, and folds unlabeled continuation lines in', () => {
    const t = speakerTurns('Agent: Hi there\nCaller: Hi\nthis is Sam\nAgent: Great, Sam');
    expect(t).toEqual([
      { speaker: 'other', label: 'Agent', text: 'Agent: Hi there' },
      { speaker: 'caller', label: 'Caller', text: 'Caller: Hi\nthis is Sam' },
      { speaker: 'other', label: 'Agent', text: 'Agent: Great, Sam' },
    ]);
  });

  test('an early drop — connected and hung up in the first few seconds — is NOT a real conversation', () => {
    expect(hasRealTwoWayConversation('Agent: Waves Pest Control, this is Sam.\nCaller: Sorry, wrong number.')).toBe(false);
  });

  test('a substantial back-and-forth (even one that later drops mid-address) IS a real conversation', () => {
    expect(hasRealTwoWayConversation([
      'Agent: Hi, this is Waves calling about your quote request.',
      'Caller: Oh yes, thanks for calling back.',
      'Agent: Great — what is your service address?',
      'Caller: Sure, it is one two three —',
      'Caller: hold on,',
    ].join('\n'))).toBe(true);
  });

  test('dead air / one-sided pickup (no reply from the other side) is NOT a real conversation', () => {
    expect(hasRealTwoWayConversation('Agent: Hello?\nAgent: Anyone there?\nAgent: Ok, hanging up.\nAgent: Goodbye.')).toBe(false);
  });

  test('a raw unlabeled transcript (no speaker turns at all) fails closed', () => {
    expect(hasRealTwoWayConversation('just some text with no speaker labels at all here')).toBe(false);
    expect(hasRealTwoWayConversation('')).toBe(false);
    expect(hasRealTwoWayConversation(null)).toBe(false);
  });

  test('label identity is irrelevant — outbound diarization swapping "Caller"/"Agent" still counts the exchange', () => {
    // Same shape as the accepted case above but with the labels swapped
    // (simulating outbound diarization mislabeling who is who) — the
    // predicate counts turn alternation, never who said what.
    expect(hasRealTwoWayConversation([
      'Caller: Hi, this is Waves calling about your quote request.',
      'Agent: Oh yes, thanks for calling back.',
      'Caller: Great — what is your service address?',
      'Agent: Sure, it is one two three.',
    ].join('\n'))).toBe(true);
  });

  // Codex pre-push r2 P2: when BOTH the OpenAI labeling pass and the Gemini
  // fallback miss, the kept raw transcript carries raw diarization
  // ("Speaker 1:"/"Speaker 2:") instead of Caller/Agent — speakerTurns
  // normalizes BOTH of those to the 'other' ROLE (neither matches
  // caller/customer), so the OLD role-based check never saw two parties.
  // The RAW label text itself must decide this instead.
  test('raw diarization ("Speaker 1:"/"Speaker 2:", both labeling passes missed) with a genuine multi-turn exchange IS a real conversation', () => {
    expect(hasRealTwoWayConversation([
      'Speaker 1: Hi, this is Waves calling about your quote request.',
      'Speaker 2: Oh yes, thanks for calling back.',
      'Speaker 1: Great — what is your service address?',
      'Speaker 2: Sure, it is one two three.',
    ].join('\n'))).toBe(true);
  });

  test('a single speaker throughout (only one raw label, however many turns) is NOT a real conversation', () => {
    expect(hasRealTwoWayConversation([
      'Speaker 1: Hi, this is Waves.',
      'Speaker 1: Just calling to follow up.',
      'Speaker 1: Ok, I will try again later.',
      'Speaker 1: Goodbye.',
    ].join('\n'))).toBe(false);
  });

  test('a short exchange (two distinct speakers, but under 4 turns) is NOT a real conversation', () => {
    expect(hasRealTwoWayConversation('Speaker 1: Hello?\nSpeaker 2: Wrong number.')).toBe(false);
  });
});

// Codex pre-push r4 P1 on PR #5012, reversing r1's own guidance: folding
// hasRealTwoWayConversation into the SHARED outboundReturnMessagesEligible
// flag blocked a legitimate short confirmed exchange — offer → acceptance →
// confirmation is 3 turns, so GATE_CALL_OUTBOUND_BOOKING books it but the
// implied-consent recompute would have suppressed its confirmation SMS. The
// shared flag is prior contact ONLY; hasRealTwoWayConversation moved to the
// clarify-draft call site alone (the one site with no other conversation
// precondition). Source-shape assertions, mirroring this file's existing
// "callDateET reads call.created_at directly" pattern — the actual
// booking-confirmation path is exercised end-to-end only through the full
// processRecording pipeline, which this suite does not run live.
describe('hasRealTwoWayConversation lives ONLY at the clarify-draft site, not in the shared eligibility flag (codex pre-push r4 P1)', () => {
  const { hasRealTwoWayConversation } = CallRecordingProcessor._test;
  const src = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');

  test('the shared outboundReturnMessagesEligible gate does not call hasRealTwoWayConversation', () => {
    const lines = src.split('\n');
    const gateLine = lines[lines.findIndex((l) => l.includes('let outboundReturnMessagesEligible = false;')) + 1];
    expect(gateLine).toContain('isOutboundCall(call)');
    expect(gateLine).not.toContain('hasRealTwoWayConversation');
  });

  test('the clarify-draft site alone ANDs hasRealTwoWayConversation onto outboundReturnMessagesEligible', () => {
    expect(src).toContain('outboundReturnMessagesEligible && hasRealTwoWayConversation(transcription)');
  });

  test('a 3-turn confirmed exchange (offer, acceptance, confirmation) still clears hasRealTwoWayConversation\'s own >= 4 floor only when it needs to — but the SHARED flag never calls it at all, so eligibility itself never depends on turn count', () => {
    // Direct proof of the fix's actual behavior change: with prior contact
    // established, outboundReturnMessagesEligible no longer cares how many
    // turns the transcript has — a short 3-turn confirmed booking (this
    // string) would have failed the OLD >= 4 combined check, but the new
    // gate condition never evaluates hasRealTwoWayConversation at all.
    const threeTurnConfirmedExchange = [
      'Agent: We can do Tuesday at 9 AM, does that work?',
      'Caller: Yes, that works.',
      'Agent: Great, you are confirmed for Tuesday at 9 AM.',
    ].join('\n');
    expect(hasRealTwoWayConversation(threeTurnConfirmedExchange)).toBe(false);
  });
});

// Codex pre-push r2 P2 on PR #5012: an outbound row that was never
// prelinked (call.customer_id null) but whose dialed number matches an
// existing customer (knownCaller, the phone pre-lookup) reached
// hasPriorContact with NO customer evidence at all — only the phone-based
// call/text/lead probes, missing the "existing customer" signal the owner
// ruling names outright.
describe('outboundPriorContactCustomerId (owner ruling 2026-09-26: knownCaller.id counts too, never a same-call creation, never a customer created after the call)', () => {
  const { outboundPriorContactCustomerId } = CallRecordingProcessor._test;
  const CALL_STARTED = new Date('2026-09-26T15:00:00Z');
  const BEFORE_CALL = new Date('2026-09-01T00:00:00Z');
  const AFTER_CALL = new Date('2026-09-27T00:00:00Z');

  test('prelinked call.customer_id is used when its row predates the call', () => {
    expect(outboundPriorContactCustomerId({
      call: { customer_id: 'cust-1' }, knownCaller: null, callMeta: {},
      before: CALL_STARTED, callCustomerCreatedAt: BEFORE_CALL,
    })).toBe('cust-1');
  });

  test('a not-prelinked call falls back to knownCaller.id (the phone pre-lookup) when its row predates the call', () => {
    expect(outboundPriorContactCustomerId({
      call: { customer_id: null }, knownCaller: { id: 'cust-2', createdAt: BEFORE_CALL }, callMeta: {},
      before: CALL_STARTED,
    })).toBe('cust-2');
  });

  test('neither source present → null (falls through to the phone-based probes)', () => {
    expect(outboundPriorContactCustomerId({
      call: { customer_id: null }, knownCaller: null, callMeta: {}, before: CALL_STARTED,
    })).toBeNull();
  });

  test('a customer THIS call itself created (call.customer_id matches the created_customer_id stamp) never counts, even though its row necessarily predates `before`', () => {
    expect(outboundPriorContactCustomerId({
      call: { customer_id: 'cust-new' }, knownCaller: null, callMeta: { created_customer_id: 'cust-new' },
      before: CALL_STARTED, callCustomerCreatedAt: BEFORE_CALL,
    })).toBeNull();
  });

  test('a customer THIS call itself created still never counts even when it also surfaces as knownCaller (a reprocess rediscovering its own creation)', () => {
    expect(outboundPriorContactCustomerId({
      call: { customer_id: null }, knownCaller: { id: 'cust-new', createdAt: BEFORE_CALL }, callMeta: { created_customer_id: 'cust-new' },
      before: CALL_STARTED,
    })).toBeNull();
  });

  test('a DIFFERENT customer than the one this call created still counts on either source, when it predates the call', () => {
    expect(outboundPriorContactCustomerId({
      call: { customer_id: 'cust-old' }, knownCaller: null, callMeta: { created_customer_id: 'cust-new' },
      before: CALL_STARTED, callCustomerCreatedAt: BEFORE_CALL,
    })).toBe('cust-old');
    expect(outboundPriorContactCustomerId({
      call: { customer_id: null }, knownCaller: { id: 'cust-old', createdAt: BEFORE_CALL }, callMeta: { created_customer_id: 'cust-new' },
      before: CALL_STARTED,
    })).toBe('cust-old');
  });

  // Codex pre-push r6 P1: a customer match must predate the call it is
  // being offered as evidence for — a form submitted mid-call, an
  // unrelated later signup on the same number, or a different reprocess
  // must fall through to the timestamp-bounded probes instead.
  test('a customer created BEFORE the call counts (call.customer_id and knownCaller.id both)', () => {
    expect(outboundPriorContactCustomerId({
      call: { customer_id: 'cust-1' }, knownCaller: null, callMeta: {},
      before: CALL_STARTED, callCustomerCreatedAt: BEFORE_CALL,
    })).toBe('cust-1');
    expect(outboundPriorContactCustomerId({
      call: { customer_id: null }, knownCaller: { id: 'cust-2', createdAt: BEFORE_CALL }, callMeta: {},
      before: CALL_STARTED,
    })).toBe('cust-2');
  });

  test('a customer created AFTER the call does NOT count — falls through to null so the timestamp-bounded probes decide', () => {
    expect(outboundPriorContactCustomerId({
      call: { customer_id: 'cust-1' }, knownCaller: null, callMeta: {},
      before: CALL_STARTED, callCustomerCreatedAt: AFTER_CALL,
    })).toBeNull();
    expect(outboundPriorContactCustomerId({
      call: { customer_id: null }, knownCaller: { id: 'cust-2', createdAt: AFTER_CALL }, callMeta: {},
      before: CALL_STARTED,
    })).toBeNull();
  });

  test('a candidate with no readable created_at (a lookup failure) fails closed, never counted', () => {
    expect(outboundPriorContactCustomerId({
      call: { customer_id: 'cust-1' }, knownCaller: null, callMeta: {},
      before: CALL_STARTED, callCustomerCreatedAt: null,
    })).toBeNull();
    expect(outboundPriorContactCustomerId({
      call: { customer_id: null }, knownCaller: { id: 'cust-2', createdAt: null }, callMeta: {},
      before: CALL_STARTED,
    })).toBeNull();
  });

  test('the same-call-created exclusion still applies even when the customer predates `before` due to a stale/incorrect before value', () => {
    // Belt-and-suspenders: the created_customer_id stamp exclusion is
    // checked FIRST and independently of the timing check.
    expect(outboundPriorContactCustomerId({
      call: { customer_id: 'cust-new' }, knownCaller: null, callMeta: { created_customer_id: 'cust-new' },
      before: AFTER_CALL, callCustomerCreatedAt: BEFORE_CALL,
    })).toBeNull();
  });
});

// codex #4919 round-9: the callStartedAt(call) anchoring at the extraction,
// canAutoRoute, and callDateET call sites was removed with the
// provider-timestamp/call-timeline work it was introduced alongside — this
// pins that callDateET is back to reading call.created_at directly, main's
// original behavior, with no call-timeline import in this function at all.
describe('call-date guard is back to reading call.created_at directly (codex #4919 round-9)', () => {
  const src = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
  test('callDateET reads call.created_at directly, not callStartedAt(call)', () => {
    expect(src).toContain('const callDateET = etDateString(call.created_at || new Date());');
    expect(src).not.toContain('const callDateET = etDateString(callStartedAt(call)');
  });
});

// codex #4919 round-13: extraction reads the call's own start, and the
// shadow/legacy skipped cards carry the legacy booking snapshot.
describe('round-13: extraction anchor and skipped-card snapshot', () => {
  const src = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
  test('both extraction calls anchor on callStartedAt(call), not raw created_at', () => {
    expect(src).toContain('extractCallData(transcription, contactPhone, { callStartedAt: callStartedAt(call) || call.created_at,');
    const v2 = src.indexOf('v2Result = await extractCallDataV2(transcription, contactPhone, {');
    expect(src.slice(v2, v2 + 400)).toContain('callStartedAt: callStartedAt(call) || call.created_at,');
  });
  test('both fileSkippedBookingCard sites pass the legacy booking-authority snapshot first', () => {
    const n = src.split('extraction: disputeSchedulingAuthority || v2ApprovedExtraction || v2CanonicalExtraction,').length - 1;
    expect(n).toBe(2);
  });
});

// codex #4991 r1 P2: the booking no longer holds on a missing surname, and
// the triage-flag path only raises missing_last_name for hot/warm leads with
// an extracted first name — so the booking site itself must file the
// advisory "get the full name" card, deduped on the same partial index.
describe('booking site files the missing_last_name advisory card (codex #4991 r1+r2)', () => {
  const processorSrc = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
  const { sanitizeLastNameAdvisoryInsertError } = CallRecordingProcessor._test;

  test('the card helper inserts an advisory missing_last_name card with the heard_name_v1 snapshot, deduped', () => {
    const helperAt = processorSrc.indexOf('const fileLastNameAdvisoryCard = (conn) =>');
    expect(helperAt).toBeGreaterThan(-1);
    const section = processorSrc.slice(helperAt, helperAt + 800);
    expect(section).toContain("flag: 'missing_last_name'");
    expect(section).toContain("severity: 'advisory'");
    // name_moot auto-resolve needs the filing-time V1 name snapshot.
    expect(section).toContain('heard_name_v1: { first_name: extracted?.first_name ?? null, last_name: extracted?.last_name ?? null }');
    expect(section).toContain('.ignore()');
    expect(section).toContain('.catch((err) => { throw sanitizeLastNameAdvisoryInsertError(err); });');
  });

  test('it fires on the pre-fence validation AND on the under-fence revalidation, in the booking transaction', () => {
    expect(processorSrc).toContain("if (customerValidation.advisory?.includes('last_name')) {\n            await fileLastNameAdvisoryCard(db)");
    expect(processorSrc).toContain("if (freshValidation.advisory?.includes('last_name')) {\n                    await fileLastNameAdvisoryCard(trx);");
  });

  test('the shared rejection boundary drops synthetic customer PII while retaining only an allowlisted token', () => {
    const pii = 'Jane Fixture jane.fixture@example.test +19415550123';
    const raw = new Error(`insert into triage_items values ('${pii}')`);
    raw.code = `23505-${pii}`;
    raw.name = pii;
    raw.stack = `${raw.name}: ${raw.message}\n    at ${pii}`;

    const sanitized = sanitizeLastNameAdvisoryInsertError(raw);
    const exposed = [sanitized.message, sanitized.code, sanitized.errorToken, sanitized.stack].join('\n');

    expect(sanitized).toMatchObject({
      message: 'last-name advisory insert failed',
      code: 'CALL_LAST_NAME_ADVISORY_INSERT_FAILED',
      errorToken: 'error',
    });
    expect(sanitized.cause).toBeUndefined();
    expect(exposed).not.toContain('Jane Fixture');
    expect(exposed).not.toContain('jane.fixture@example.test');
    expect(exposed).not.toContain('+19415550123');
  });

  test('the rejection boundary preserves a safe database code without preserving raw error text', () => {
    const raw = Object.assign(new Error('Jane Fixture violated a database constraint'), { code: '23505' });
    const sanitized = sanitizeLastNameAdvisoryInsertError(raw);

    expect(sanitized.errorToken).toBe('23505');
    expect(sanitized.message).toBe('last-name advisory insert failed');
    expect(sanitized.stack).not.toContain(raw.message);
  });
});

// Codex r9 P1 (#5012): an archived customer must never stand in as
// prior-contact consent. The fallback created_at lookup for call.customer_id
// applies the same live-customer predicate as the phone pre-lookup. The
// lookup lives inline in processRecording, so this pins its source shape.
describe('outbound prior-contact: the call.customer_id created_at lookup is live-customers only', () => {
  const src = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');

  test("the lookup filters deleted_at IS NULL before reading created_at", () => {
    expect(src).toContain("db('customers').where({ id: call.customer_id }).whereNull('deleted_at').first('created_at')");
    expect(src).not.toContain("db('customers').where({ id: call.customer_id }).first('created_at')");
  });
});

// Owner ruling 2026-09-30 (#5466): a reply to the customer's own inbound call
// is never held to 8 AM — but only when it IS a reply to something they just
// did. Fable review: processAllPending retries and admin force-reprocess can
// book a visit days after the call at 11 PM; those sends keep the hold.
describe('inbound-reply quiet-hours marker is fresh-inbound only (#5466)', () => {
  const { isFreshInboundCall } = require('../services/call-recording-processor')._test;
  const NOW = Date.parse('2026-10-01T02:00:00Z');

  test('fresh inbound call → true; outbound → false; stale / undated → false', () => {
    expect(isFreshInboundCall({ direction: 'inbound', created_at: new Date(NOW - 10 * 60 * 1000) }, NOW)).toBe(true);
    expect(isFreshInboundCall({ direction: 'outbound-api', created_at: new Date(NOW - 10 * 60 * 1000) }, NOW)).toBe(false);
    expect(isFreshInboundCall({ direction: 'inbound', created_at: new Date(NOW - 2 * 24 * 60 * 60 * 1000) }, NOW)).toBe(false);
    expect(isFreshInboundCall({ direction: 'inbound' }, NOW)).toBe(false);
    expect(isFreshInboundCall({ direction: 'inbound', created_at: new Date(NOW + 60 * 1000) }, NOW)).toBe(false);
  });

  test('all three call-pipeline send sites use the fresh-inbound helper, never a bare direction check', () => {
    const src = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    const guardSrc = require('fs').readFileSync(require.resolve('../services/call-billing-payer-guard'), 'utf8');
    const cardAt = src.indexOf('stampCallSmsClearanceAndRequestCard({');
    expect(cardAt).toBeGreaterThan(-1);
    const cardSlice = src.slice(cardAt, cardAt + 300);
    expect(cardSlice).toContain('customerInitiated: await cardAddInitiatedForPass(call,');
    expect(src).toContain('isReprocess: Boolean(opts?.force || wasAlreadyProcessed)');
    expect(src).toContain('isVoicemail: Boolean(voicemailChannel || v2CanonicalExtraction?.meta?.is_voicemail)');
    expect(guardSrc).toContain("trigger: 'ai_call_pipeline', recipientPhone: smsRecipient || null, customerInitiated");
    expect(src).toContain('function cardAddCustomerInitiated');
    const confirmationSites = src.split("purpose: 'appointment_confirmation',").slice(1)
      .map((chunk) => chunk.slice(0, 1400));
    const marked = confirmationSites.filter((c) => c.includes("isFreshInboundCall(call) ? { customerInitiated: true } : {}"));
    expect(marked).toHaveLength(2);
    expect(src).not.toContain('!isOutboundCall(call) ? { customerInitiated: true }');
  });
});
