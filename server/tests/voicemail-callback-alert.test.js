/**
 * GATE_VOICEMAIL_CALLBACK_ALERT — service-request voicemails that the
 * workable-lead gate declined (existing customer match, or a non-lead
 * call_type veto) must surface a callback bell instead of ending silent.
 * Root incident: a WDO-closing voicemail (May 2026) dead-ended terminal and
 * the lead survived only via a manual re-key that minted a duplicate account.
 */

const { _test } = require('../services/call-recording-processor');
const NotificationService = require('../services/notification-service');
const { TRIGGER_REGISTRY } = require('../services/notification-triggers');

const {
  voicemailCallbackAlertPlan,
  voicemailCallbackAsked,
  isSilentOrNoiseVoicemail,
  resolveSilentVoicemailCallbackAlert,
  countRecentUnansweredVoicemails,
} = _test;

// Synthetic caller only — no real customer data in fixtures (AGENTS.md).
const TEST_PHONE = '+15005550006';

function wdoVoicemail(overrides = {}) {
  return {
    is_voicemail: true,
    is_spam: false,
    is_lead: false,
    call_type: 'voicemail',
    first_name: 'sam',
    last_name: 'example',
    matched_service: 'WDO Inspection',
    requested_service: 'wdo',
    ...overrides,
  };
}

describe('voicemailCallbackAlertPlan', () => {
  test('service-request voicemail declined by the lead path produces an alert plan', () => {
    const plan = voicemailCallbackAlertPlan({
      extracted: wdoVoicemail(),
      voicemailChannel: true,
      voicemailLeadPath: false,
      vmPhone: TEST_PHONE,
    });
    expect(plan).toEqual({
      name: 'Sam Example',
      service: 'WDO Inspection',
      phone: TEST_PHONE,
    });
  });

  test('nameless caller still alerts with a null name', () => {
    const plan = voicemailCallbackAlertPlan({
      extracted: wdoVoicemail({ first_name: null, last_name: null }),
      voicemailChannel: true,
      voicemailLeadPath: false,
      vmPhone: TEST_PHONE,
    });
    expect(plan).toMatchObject({ name: null, service: 'WDO Inspection' });
  });

  test('no alert when the workable lead path already took the voicemail', () => {
    expect(voicemailCallbackAlertPlan({
      extracted: wdoVoicemail(),
      voicemailChannel: true,
      voicemailLeadPath: true,
      vmPhone: TEST_PHONE,
    })).toBeNull();
  });

  test('unknown caller without service intent stays bell-free (solicitor/robocall voicemails)', () => {
    expect(voicemailCallbackAlertPlan({
      extracted: wdoVoicemail({ matched_service: null, requested_service: null }),
      voicemailChannel: true,
      voicemailLeadPath: false,
      vmPhone: TEST_PHONE,
      knownCustomer: false,
      transcript: 'hey give me a call back when you can',
    })).toBeNull();
  });

  test('unknown caller who asks for a callback rings the bell (owner 2026-10-12)', () => {
    const plan = voicemailCallbackAlertPlan({
      extracted: wdoVoicemail({ matched_service: null, requested_service: null }),
      voicemailChannel: true,
      voicemailLeadPath: false,
      vmPhone: TEST_PHONE,
      knownCustomer: false,
      callbackAsked: true,
      transcript: 'my name is Sam Example, I would like you to give me a call back',
    });
    expect(plan).toMatchObject({ name: 'Sam Example', service: null, phone: TEST_PHONE });
    // Dead air never rings on this basis either.
    expect(voicemailCallbackAlertPlan({
      extracted: wdoVoicemail({ matched_service: null, requested_service: null }),
      voicemailChannel: true,
      voicemailLeadPath: false,
      vmPhone: TEST_PHONE,
      callbackAsked: true,
      transcript: '[VOICEMAIL]',
    })).toBeNull();
  });

  test('callback-asked needs V2 as the primary extractor and a valid verdict that is not spam', () => {
    const v2 = (extraction, status = 'valid') => ({ status, extraction });
    const asked = { recommended_disposition: 'callback_task_created', spam_verdict: { spam_kind: 'not_spam' } };
    const primary = { v2Primary: true };
    expect(voicemailCallbackAsked(v2(asked), primary)).toBe(true);
    expect(voicemailCallbackAsked(v2(asked, 'invalid'), primary)).toBe(false);
    expect(voicemailCallbackAsked(v2({ ...asked, spam_verdict: { spam_kind: 'solicitation' } }), primary)).toBe(false);
    expect(voicemailCallbackAsked(v2({ ...asked, recommended_disposition: 'voicemail_processed' }), primary)).toBe(false);
    expect(voicemailCallbackAsked(null, primary)).toBe(false);
    // A left message is a second basis: the model files the same voicemail
    // under either label (call audit 2026-10-13).
    const filed = { recommended_disposition: 'voicemail_processed', call_nature: 'voicemail_message', spam_verdict: { spam_kind: 'not_spam' } };
    expect(voicemailCallbackAsked(v2(filed), primary)).toBe(true);
    expect(voicemailCallbackAsked(v2({ ...filed, call_nature: 'silent_or_noise' }), primary)).toBe(false);
    expect(voicemailCallbackAsked(v2({ ...filed, call_nature: 'other', recommended_disposition: 'no_action_needed' }), primary)).toBe(false);
    expect(voicemailCallbackAsked(v2({ ...filed, spam_verdict: { spam_kind: 'solicitation' } }), primary)).toBe(false);
    expect(voicemailCallbackAsked(v2(filed, 'invalid'), primary)).toBe(false);
    // The spam_kind label is optional in the schema; the required boolean decides without it.
    const noKind = (verdict) => v2({ ...filed, spam_verdict: verdict });
    expect(voicemailCallbackAsked(noKind({ is_spam_content: false }), primary)).toBe(true);
    expect(voicemailCallbackAsked(noKind({ is_spam_content: false, spam_kind: null }), primary)).toBe(true);
    expect(voicemailCallbackAsked(noKind({ is_spam_content: true }), primary)).toBe(false);
    expect(voicemailCallbackAsked(noKind({}), primary)).toBe(false);
    expect(voicemailCallbackAsked(noKind({ is_spam_content: false, spam_kind: 'wrong_number' }), primary)).toBe(false);
    expect(voicemailCallbackAsked(noKind({ is_spam_content: true, spam_kind: 'not_spam' }), primary)).toBe(false);
    // A voicemail that asks not to be contacted rings nothing, in either shape of the flag.
    expect(voicemailCallbackAsked(v2({ ...filed, consent: { do_not_contact_request: true } }), primary)).toBe(false);
    expect(voicemailCallbackAsked(v2(filed), { ...primary, extracted: { do_not_contact_request: true } })).toBe(false);
    expect(voicemailCallbackAsked(v2({ ...asked, consent: { do_not_contact_request: true } }), primary)).toBe(false);
    expect(voicemailCallbackAsked(v2({ ...filed, consent: { do_not_contact_request: false } }), primary)).toBe(true);
    expect(voicemailCallbackAsked(v2(filed), { v2Primary: false })).toBe(false);
    // Shadow mode (V2 on, routing off): the verdict is evaluation data and rings nothing.
    expect(voicemailCallbackAsked(v2(asked), { v2Primary: false })).toBe(false);
    // The default reads the live mode; this test process runs with V2 off.
    expect(voicemailCallbackAsked(v2(asked))).toBe(false);
  });

  test('non-spam voicemails with customer call_nature ring from unlinked phones unless closed', () => {
    const v2 = (extraction, status = 'valid') => ({ status, extraction });
    const primary = { v2Primary: true };
    for (const nature of ['existing_customer_scheduling', 'existing_customer_service', 'billing_question', 'new_lead']) {
      for (const dispo of ['existing_customer_routed', 'voicemail_processed', 'lead_response_flow_triggered', null]) {
        expect(voicemailCallbackAsked(v2({
          call_nature: nature,
          recommended_disposition: dispo,
          spam_verdict: { spam_kind: 'not_spam', is_spam_content: false },
        }), primary)).toBe(true);
      }
      for (const closed of ['no_action_needed', 'spam_discarded', 'wrong_number_closed']) {
        expect(voicemailCallbackAsked(v2({
          call_nature: nature,
          recommended_disposition: closed,
          spam_verdict: { spam_kind: 'not_spam', is_spam_content: false },
        }), primary)).toBe(false);
      }
      expect(voicemailCallbackAsked(v2({
        call_nature: nature,
        recommended_disposition: 'existing_customer_routed',
        spam_verdict: { spam_kind: 'solicitation', is_spam_content: true },
      }), primary)).toBe(false);
      expect(voicemailCallbackAsked(v2({
        call_nature: nature,
        recommended_disposition: 'existing_customer_routed',
        spam_verdict: { spam_kind: 'not_spam', is_spam_content: false },
        consent: { do_not_contact_request: true },
      }), primary)).toBe(false);
      expect(voicemailCallbackAsked(v2({
        call_nature: nature,
        recommended_disposition: 'existing_customer_routed',
        spam_verdict: { spam_kind: 'not_spam', is_spam_content: false },
      }), { v2Primary: false })).toBe(false);
    }

    for (const nonCustomer of ['vendor_or_partner', 'job_applicant', 'silent_or_noise', 'other']) {
      expect(voicemailCallbackAsked(v2({
        call_nature: nonCustomer,
        recommended_disposition: 'voicemail_processed',
        spam_verdict: { spam_kind: 'not_spam', is_spam_content: false },
      }), primary)).toBe(false);
    }

    // Preserve existing alert behavior for voicemail_message regardless of recommended_disposition.
    expect(voicemailCallbackAsked(v2({
      call_nature: 'voicemail_message',
      recommended_disposition: 'no_action_needed',
      spam_verdict: { spam_kind: 'not_spam', is_spam_content: false },
    }), primary)).toBe(true);

    const schedVm = v2({
      call_nature: 'existing_customer_scheduling',
      recommended_disposition: 'existing_customer_routed',
      spam_verdict: { spam_kind: 'not_spam', is_spam_content: false },
    });
    expect(voicemailCallbackAlertPlan({
      extracted: wdoVoicemail({ matched_service: null, requested_service: null, first_name: null, last_name: null }),
      voicemailChannel: true,
      voicemailLeadPath: false,
      vmPhone: TEST_PHONE,
      knownCustomer: false,
      callbackAsked: voicemailCallbackAsked(schedVm, primary),
      transcript: 'hi, calling about my upcoming Friday visit, please call me back',
    })).toEqual({ name: null, service: null, phone: TEST_PHONE });

    expect(voicemailCallbackAlertPlan({
      extracted: wdoVoicemail({ matched_service: null, requested_service: null, first_name: null, last_name: null }),
      voicemailChannel: true,
      voicemailLeadPath: false,
      vmPhone: TEST_PHONE,
      knownCustomer: false,
      callbackAsked: voicemailCallbackAsked(schedVm, primary),
      transcript: '[VOICEMAIL]',
    })).toBeNull();
  });

  test('KNOWN customer without service intent rings the bell (owner ruling 2026-07-30)', () => {
    const plan = voicemailCallbackAlertPlan({
      extracted: wdoVoicemail({ matched_service: null, requested_service: null }),
      voicemailChannel: true,
      voicemailLeadPath: false,
      vmPhone: TEST_PHONE,
      knownCustomer: true,
      transcript: 'hey Adam, call me back when you can',
    });
    expect(plan).toMatchObject({ name: 'Sam Example', service: null, phone: TEST_PHONE });
  });

  test('known customer dead-air voicemail never rings (pocket dial)', () => {
    expect(voicemailCallbackAlertPlan({
      extracted: wdoVoicemail({ matched_service: null, requested_service: null, first_name: null, last_name: null }),
      voicemailChannel: true,
      voicemailLeadPath: false,
      vmPhone: TEST_PHONE,
      knownCustomer: true,
      transcript: '[VOICEMAIL] [NO SPEECH]',
    })).toBeNull();
  });

  test('isSilentOrNoiseVoicemail detects valid V2 silent_or_noise / no_action_needed verdicts', () => {
    const v2 = (extraction, status = 'valid') => ({ status, extraction });
    const silent = { call_nature: 'silent_or_noise', recommended_disposition: 'no_action_needed' };
    expect(isSilentOrNoiseVoicemail(v2(silent), { v2Primary: true })).toBe(true);
    expect(isSilentOrNoiseVoicemail(v2(silent), { v2Primary: false })).toBe(false);
    expect(isSilentOrNoiseVoicemail(v2(silent, 'invalid'), { v2Primary: true })).toBe(false);
    expect(isSilentOrNoiseVoicemail(null, { v2Primary: true })).toBe(false);
    expect(isSilentOrNoiseVoicemail(v2({ call_nature: 'voicemail_message', recommended_disposition: 'no_action_needed' }), { v2Primary: true })).toBe(false);
    expect(isSilentOrNoiseVoicemail(v2({ call_nature: 'existing_customer_scheduling', recommended_disposition: 'no_action_needed' }), { v2Primary: true })).toBe(false);
    expect(isSilentOrNoiseVoicemail(v2({ call_nature: 'silent_or_noise', recommended_disposition: 'callback_task_created' }), { v2Primary: true })).toBe(false);
    expect(isSilentOrNoiseVoicemail(v2({ call_nature: 'silent_or_noise', recommended_disposition: 'voicemail_processed' }), { v2Primary: true })).toBe(false);
  });

  test('known customer agent-only greeting with silentOrNoise never rings', () => {
    const silentV2 = {
      status: 'valid',
      extraction: { call_nature: 'silent_or_noise', recommended_disposition: 'no_action_needed' },
    };
    expect(voicemailCallbackAlertPlan({
      extracted: wdoVoicemail({ matched_service: null, requested_service: null, first_name: null, last_name: null }),
      voicemailChannel: true,
      voicemailLeadPath: false,
      vmPhone: TEST_PHONE,
      knownCustomer: true,
      transcript: 'Agent: Waves Pest Control, this is Sam.',
      silentOrNoise: isSilentOrNoiseVoicemail(silentV2, { v2Primary: true }),
    })).toBeNull();
    expect(voicemailCallbackAlertPlan({
      extracted: wdoVoicemail({ matched_service: null, requested_service: null, first_name: null, last_name: null }),
      voicemailChannel: true,
      voicemailLeadPath: false,
      vmPhone: TEST_PHONE,
      knownCustomer: true,
      transcript: 'Agent: Waves Pest Control, this is Sam.',
      silentOrNoise: false,
    })).toEqual({ name: null, service: null, phone: TEST_PHONE });
  });

  test('no alert for an outbound call that reached the customer voicemail', () => {
    // Our own recorded message can name the service — that must not ring a
    // "callback needed" bell.
    expect(voicemailCallbackAlertPlan({
      extracted: wdoVoicemail(),
      voicemailChannel: true,
      voicemailLeadPath: false,
      vmPhone: TEST_PHONE,
      outbound: true,
    })).toBeNull();
  });

  test('no alert for spam, non-voicemail channel, or missing callback number', () => {
    expect(voicemailCallbackAlertPlan({
      extracted: wdoVoicemail({ is_spam: true }),
      voicemailChannel: true,
      voicemailLeadPath: false,
      vmPhone: TEST_PHONE,
    })).toBeNull();
    expect(voicemailCallbackAlertPlan({
      extracted: wdoVoicemail(),
      voicemailChannel: false,
      voicemailLeadPath: false,
      vmPhone: TEST_PHONE,
    })).toBeNull();
    expect(voicemailCallbackAlertPlan({
      extracted: wdoVoicemail(),
      voicemailChannel: true,
      voicemailLeadPath: false,
      vmPhone: null,
    })).toBeNull();
  });
});

describe('customer_voicemail_callback trigger registry entry', () => {
  const entry = TRIGGER_REGISTRY.customer_voicemail_callback;

  test('is registered with a Communication-group high-priority bell', () => {
    expect(entry).toBeTruthy();
    expect(entry.category).toBe('voicemail_callback');
    expect(entry.priority).toBe('high');
    expect(entry.group).toBe('Communication');
  });

  test('build links to the Calls tab with a banner-first title and the real callback number', () => {
    // Owner ruling 2026-07-30: the WHO leads the title (banners truncate)
    // and the callback number is shown unmasked — a masked number is
    // undialable. The trigger is allowContactDetails for exactly this.
    expect(entry.allowContactDetails).toBe(true);
    const built = entry.build({
      name: 'Sam Example',
      service: 'WDO Inspection',
      phone: TEST_PHONE,
      customerId: 'cust-1',
    });
    expect(built.title).toBe('Voicemail — Sam Example');
    expect(built.body).toContain('Sam Example');
    expect(built.body).toContain('WDO Inspection');
    // The whole number, written the way the office writes it (owner 2026-11-04), never the raw +1 form.
    expect(built.body).toContain('Callback: (500) 555-0006');
    expect(built.body).not.toContain(TEST_PHONE);
    // Voicemails render under the Calls tab — ?thread= would open the SMS
    // view instead.
    expect(built.link).toBe('/admin/communications#tab=calls');

    const anon = entry.build({ phone: TEST_PHONE });
    expect(anon.title).toBe('Voicemail — (500) 555-0006');
    expect(anon.link).toBe('/admin/communications#tab=calls');
  });

  test('build includes both Call and one-tap Called back buttons and escalates repeat voicemails', () => {
    const callLogId = '00000000-0000-4000-8000-0000000000a1';
    const single = entry.build({
      name: 'Sam Example',
      service: 'Lawn Care',
      phone: TEST_PHONE,
      callLogId,
    });
    expect(single.alert.buttons).toEqual({
      kind: 'call_back',
      items: [
        expect.objectContaining({ id: 'call', label: 'Call' }),
        { id: 'called_back', label: 'Called back' },
      ],
    });

    const repeat = entry.build({
      name: 'Sam Example',
      service: 'Lawn Care',
      phone: TEST_PHONE,
      callLogId,
      repeatCount: 3,
    });
    expect(repeat.title).toBe('Repeat voicemail (3x) — Sam Example');
    expect(repeat.body).toBe('Sam Example - Called 3 times in 7 days - Asked about Lawn Care - Callback: (500) 555-0006');
  });

  test('countRecentUnansweredVoicemails returns 1 without caller identifiers and counts repeats since last outreach', async () => {
    expect(await countRecentUnansweredVoicemails({ phone: null, customerId: null })).toBe(1);

    const makeBuilder = (result) => {
      const b = {
        where: jest.fn((fn) => { if (typeof fn === 'function') fn(b); return b; }),
        whereNot: jest.fn(() => b),
        whereNull: jest.fn(() => b),
        whereRaw: jest.fn(() => b),
        whereNotNull: jest.fn(() => b),
        orWhere: jest.fn((fn) => { if (typeof fn === 'function') fn(b); return b; }),
        orWhereRaw: jest.fn(() => b),
        modify: jest.fn((fn) => { fn(b); return b; }),
        max: jest.fn(() => b),
        count: jest.fn(() => b),
        first: jest.fn(async () => result),
      };
      return b;
    };

    const calls = [
      makeBuilder({ last_at: null }),
      makeBuilder({ last_at: null }),
      makeBuilder({ last_at: null }),
      makeBuilder({ cnt: '1' }),
    ];
    let idx = 0;
    const fakeConn = jest.fn(() => calls[idx++]);
    const count = await countRecentUnansweredVoicemails({
      phone: TEST_PHONE,
      customerId: '00000000-0000-4000-8000-0000000000c1',
      callId: '00000000-0000-4000-8000-0000000000a2',
      callCreatedAt: new Date('2026-12-08T15:00:00Z'),
    }, fakeConn);
    expect(count).toBe(2);
    expect(calls[3].whereNot).toHaveBeenCalledWith('id', '00000000-0000-4000-8000-0000000000a2');
  });

  test('push tag is unique per call so one caller cannot hide another', () => {
    const { __private } = require('../services/notification-triggers');
    const tagA = __private.pushTagFor('customer_voicemail_callback', { callLogId: 'call-a' });
    const tagB = __private.pushTagFor('customer_voicemail_callback', { callLogId: 'call-b' });
    expect(tagA).not.toBe(tagB);
    expect(tagA).toContain('call-a');
    // Same call re-push keeps a stable tag (replaces itself, not others).
    expect(__private.pushTagFor('customer_voicemail_callback', { callLogId: 'call-a' })).toBe(tagA);
  });

  test('two-pass reprocessing resolves open callback alert when current generation confirms silence', async () => {
    const callId = '00000000-0000-4000-8000-0000000000f1';
    const greeting = 'Agent: Waves Pest Control, this is Sam.';
    const pass1V2 = null;
    const pass2V2 = {
      status: 'valid',
      extraction: { call_nature: 'silent_or_noise', recommended_disposition: 'no_action_needed' },
    };

    const pass1Plan = voicemailCallbackAlertPlan({
      extracted: wdoVoicemail({ matched_service: null, requested_service: null, first_name: null, last_name: null }),
      voicemailChannel: true,
      voicemailLeadPath: false,
      vmPhone: TEST_PHONE,
      knownCustomer: true,
      transcript: greeting,
      silentOrNoise: isSilentOrNoiseVoicemail(pass1V2, { v2Primary: true }),
    });
    expect(pass1Plan).toEqual({ name: null, service: null, phone: TEST_PHONE });

    const pass2Plan = voicemailCallbackAlertPlan({
      extracted: wdoVoicemail({ matched_service: null, requested_service: null, first_name: null, last_name: null }),
      voicemailChannel: true,
      voicemailLeadPath: false,
      vmPhone: TEST_PHONE,
      knownCustomer: true,
      transcript: greeting,
      silentOrNoise: isSilentOrNoiseVoicemail(pass2V2, { v2Primary: true }),
    });
    expect(pass2Plan).toBeNull();

    const makeTrx = (ownedRow) => {
      const builder = {
        where: jest.fn(() => builder),
        forUpdate: jest.fn(() => builder),
        first: jest.fn(async () => ownedRow),
      };
      const trx = jest.fn(() => builder);
      return { trx, builder };
    };

    const active = makeTrx({ id: callId });
    const supersede = jest.fn(async () => 1);
    const activeDb = { transaction: jest.fn(async (fn) => fn(active.trx)) };
    const closed = await resolveSilentVoicemailCallbackAlert({
      callId,
      procGeneration: 2,
      database: activeDb,
      notificationService: { supersedeVoicemailCallbackAdmin: supersede },
    });
    expect(closed).toBe(1);
    expect(active.builder.where).toHaveBeenCalledWith({ id: callId, processing_generation: 2 });
    expect(supersede).toHaveBeenCalledWith({ callLogId: callId, conn: active.trx });

    // Stale or missing processing generation must not close the alert.
    const stale = makeTrx(null);
    const staleSupersede = jest.fn(async () => 1);
    const staleDb = { transaction: jest.fn(async (fn) => fn(stale.trx)) };
    expect(await resolveSilentVoicemailCallbackAlert({
      callId,
      procGeneration: 1,
      database: staleDb,
      notificationService: { supersedeVoicemailCallbackAdmin: staleSupersede },
    })).toBe(0);
    expect(staleSupersede).not.toHaveBeenCalled();

    expect(await resolveSilentVoicemailCallbackAlert({
      callId,
      procGeneration: null,
      database: activeDb,
      notificationService: { supersedeVoicemailCallbackAdmin: staleSupersede },
    })).toBe(0);
    expect(staleSupersede).not.toHaveBeenCalled();
  });

  test('NotificationService.supersedeVoicemailCallbackAdmin closes only matching customer_voicemail_callback rows', async () => {
    const callLogId = '00000000-0000-4000-8000-0000000000f2';
    let updatedPayload = null;
    const query = {
      where: jest.fn(() => query),
      whereNull: jest.fn(() => query),
      whereRaw: jest.fn(() => query),
      orWhereRaw: jest.fn(() => query),
      update: jest.fn(async (payload) => {
        updatedPayload = payload;
        return 1;
      }),
    };
    const fakeConn = jest.fn(() => query);
    fakeConn.raw = jest.fn((sql, bindings) => ({ sql, bindings }));

    const updated = await NotificationService.supersedeVoicemailCallbackAdmin({ callLogId, conn: fakeConn });
    expect(updated).toBe(1);
    expect(fakeConn).toHaveBeenCalledWith('notifications');
    expect(query.where).toHaveBeenCalledWith({ recipient_type: 'admin', category: 'voicemail_callback' });
    expect(query.whereRaw).toHaveBeenCalledWith("metadata->>'triggerKey' = ?", ['customer_voicemail_callback']);
    expect(query.whereRaw).toHaveBeenCalledWith("metadata->'payload'->>'callLogId' = ?", [callLogId]);
    expect(updatedPayload).toMatchObject({
      done_by: 'supersede',
    });
  });
});
