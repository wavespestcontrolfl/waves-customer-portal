'use strict';

const { classifyCallBookingPolicy, TIERS, NEXT_ACTIONS, POLICY_VERSION } = require('../services/call-booking-policy');

function baseExtraction(overrides = {}) {
  return {
    meta: { is_spam: false, is_voicemail: false },
    consent: { do_not_contact_request: false, sms_declined: false },
    property: { property_type: 'single_family', hoa_common_area_service: false },
    scheduling: { status: 'confirmed', confirmed_start_at: '2026-12-20T17:00:00-05:00' },
    service_request: { service_intent: 'recurring_membership_inquiry', quote_requested: false, quote_promised: false, price_discussed: false },
    triage_flags: [],
    ...overrides,
  };
}

describe('Phase 1: call-booking-policy 4-path classifier', () => {
  test('routes auto-routable confirmed residential call to book_now', () => {
    const out = classifyCallBookingPolicy({
      extraction: baseExtraction(),
      routingResult: { allowed: true, appointmentBlockingFlags: [] },
      addressValidation: { status: 'validated_accept', inServiceArea: true },
    });
    expect(out).toMatchObject({
      policyVersion: POLICY_VERSION,
      tier: TIERS.BOOK_NOW,
      reasonCode: 'confirmed_auto_routable',
      nextAction: NEXT_ACTIONS.AUTO_BOOK,
      missingFact: null,
    });
  });

  test('routes confirmed residential call blocked ONLY on missing/unverified address to hold_and_clarify with 3m rescue', () => {
    const out = classifyCallBookingPolicy({
      extraction: baseExtraction({ triage_flags: ['address_unverifiable'] }),
      routingResult: { allowed: false, appointmentBlockingFlags: ['address_unverifiable', 'address_unverified'] },
      addressValidation: { status: 'missing_component', inServiceArea: true },
    });
    expect(out).toMatchObject({
      tier: TIERS.HOLD_AND_CLARIFY,
      reasonCode: 'missing_address_with_locked_time',
      nextAction: NEXT_ACTIONS.CLARIFY_ADDRESS,
      missingFact: 'address',
      rescueMinutes: 3,
    });
  });

  test('keeps commercial voice commitment in rescue_staff (1-tap confirm, never auto-book)', () => {
    const out = classifyCallBookingPolicy({
      extraction: baseExtraction({ property: { property_type: 'commercial' }, triage_flags: ['commercial_requires_quote'] }),
      routingResult: { allowed: true, appointmentBlockingFlags: [] },
      isCommercial: true,
    });
    expect(out).toMatchObject({
      tier: TIERS.RESCUE_STAFF,
      reasonCode: 'commercial_confirm_required',
      nextAction: NEXT_ACTIONS.STAFF_RESCUE_PUSH,
      missingFact: 'commercial_approval',
      rescueMinutes: 3,
    });
  });

  test('routes third-party open draft quote (caller_not_authorized + draft) to rescue_staff', () => {
    const out = classifyCallBookingPolicy({
      extraction: baseExtraction({
        scheduling: { status: 'requested', confirmed_start_at: null },
        triage_flags: ['caller_not_authorized'],
      }),
      hasOpenDraftEstimate: true,
    });
    expect(out).toMatchObject({
      tier: TIERS.RESCUE_STAFF,
      reasonCode: 'third_party_draft_quote',
      nextAction: NEXT_ACTIONS.STAFF_RESCUE_PUSH,
      missingFact: 'authorization',
      rescueMinutes: 3,
    });
  });

  test('routes unbooked requested call to wide_net_offer (offer_two_slots)', () => {
    const out = classifyCallBookingPolicy({
      extraction: baseExtraction({ scheduling: { status: 'requested', confirmed_start_at: null } }),
    });
    expect(out).toMatchObject({
      tier: TIERS.WIDE_NET_OFFER,
      reasonCode: 'unbooked_requested_slots',
      nextAction: NEXT_ACTIONS.OFFER_TWO_SLOTS,
      missingFact: 'time',
    });
  });

  test('routes price/quote ask with real service intent to wide_net_offer (send_price_link), excluding none/billing intents', () => {
    const quoteAsk = classifyCallBookingPolicy({
      extraction: baseExtraction({
        scheduling: { status: 'not_discussed', confirmed_start_at: null },
        service_request: { service_intent: 'recurring_membership_inquiry', quote_requested: true },
      }),
    });
    expect(quoteAsk).toMatchObject({
      tier: TIERS.WIDE_NET_OFFER,
      reasonCode: 'quote_asked_price_link',
      nextAction: NEXT_ACTIONS.SEND_PRICE_LINK,
    });

    const noneIntent = classifyCallBookingPolicy({
      extraction: baseExtraction({
        scheduling: { status: 'not_discussed', confirmed_start_at: null },
        service_request: { service_intent: 'none', quote_requested: true },
      }),
    });
    expect(noneIntent.tier).toBe(TIERS.NO_ACTION);
  });

  test('routes missed inbound calls and lead voicemails to wide_net_offer (instant_missed_call_reply)', () => {
    const missed = classifyCallBookingPolicy({
      call: { direction: 'inbound', status: 'no-answer', duration_seconds: 20, from_phone: '+19415550199' },
      extraction: null,
    });
    expect(missed).toMatchObject({
      tier: TIERS.WIDE_NET_OFFER,
      reasonCode: 'missed_call_or_lead_voicemail',
      nextAction: NEXT_ACTIONS.INSTANT_MISSED_CALL_REPLY,
    });

    const leadVm = classifyCallBookingPolicy({
      extraction: baseExtraction({
        call_nature: 'new_lead_inquiry',
        meta: { is_spam: false, is_voicemail: true },
        scheduling: { status: 'requested', confirmed_start_at: null },
      }),
    });
    expect(leadVm.nextAction).toBe(NEXT_ACTIONS.INSTANT_MISSED_CALL_REPLY);

    const billingVm = classifyCallBookingPolicy({
      extraction: baseExtraction({
        call_nature: 'billing_or_payment',
        meta: { is_spam: false, is_voicemail: true },
        service_request: { service_intent: 'follow_up_existing_service' },
        scheduling: { status: 'not_discussed', confirmed_start_at: null },
      }),
    });
    expect(billingVm.tier).toBe(TIERS.NO_ACTION);

    const outboundMissed = classifyCallBookingPolicy({
      call: { direction: 'outbound-dial', status: 'no-answer', duration_seconds: 0 },
      extraction: null,
    });
    expect(outboundMissed.tier).toBe(TIERS.NO_ACTION);
  });

  test('returns no_action on spam, DNC, out-of-service-area, or already-booked calls', () => {
    expect(classifyCallBookingPolicy({ extraction: baseExtraction({ meta: { is_spam: true } }) }).tier).toBe(TIERS.NO_ACTION);
    expect(classifyCallBookingPolicy({ extraction: baseExtraction({ consent: { do_not_contact_request: true } }) }).tier).toBe(TIERS.NO_ACTION);
    expect(classifyCallBookingPolicy({ extraction: baseExtraction(), addressValidation: { inServiceArea: false } }).tier).toBe(TIERS.NO_ACTION);
    expect(classifyCallBookingPolicy({ extraction: baseExtraction(), hasScheduledVisit: true }).reasonCode).toBe('already_booked');
  });

  test('enforces ringing exclusion, SMS suppression, voicemail staff-hold priority, standalone routing reason, and on-the-hour guard', () => {
    // Live ringing call must NOT classify as missed
    expect(classifyCallBookingPolicy({ call: { direction: 'inbound', status: 'ringing', duration_seconds: 0 }, extraction: null }).tier).toBe(TIERS.NO_ACTION);

    // Explicit SMS decline, caller.ani_cannot_text, or caller_id_disclaimed suppresses SMS
    expect(classifyCallBookingPolicy({
      extraction: baseExtraction({ scheduling: { status: 'requested', confirmed_start_at: null }, consent: { sms_declined: true } }),
    })).toMatchObject({ tier: TIERS.NO_ACTION, reasonCode: 'sms_suppressed' });
    expect(classifyCallBookingPolicy({
      extraction: baseExtraction({ scheduling: { status: 'requested', confirmed_start_at: null }, caller: { ani_cannot_text: true } }),
    })).toMatchObject({ tier: TIERS.NO_ACTION, reasonCode: 'sms_suppressed' });
    expect(classifyCallBookingPolicy({
      extraction: baseExtraction({ caller: { caller_id_disclaimed: true } }),
      routingResult: { allowed: false, appointmentBlockingFlags: ['address_unverifiable'] },
    }).tier).toBe(TIERS.RESCUE_STAFF);

    // Advisory flags in routingResult.flags (e.g. missing_last_name) must NOT block hold_and_clarify
    expect(classifyCallBookingPolicy({
      extraction: baseExtraction(),
      routingResult: { allowed: false, appointmentBlockingFlags: ['address_unverifiable'], flags: ['address_unverifiable', 'missing_last_name'] },
      addressValidation: { status: 'missing_component', inServiceArea: true },
    })).toMatchObject({ tier: TIERS.HOLD_AND_CLARIFY, nextAction: NEXT_ACTIONS.CLARIFY_ADDRESS });

    // Commercial lead voicemail stays rescue_staff (never automated missed-call SMS)
    expect(classifyCallBookingPolicy({
      extraction: baseExtraction({
        meta: { is_voicemail: true },
        property: { property_type: 'commercial' },
        scheduling: { status: 'requested', confirmed_start_at: null },
      }),
    })).toMatchObject({ tier: TIERS.RESCUE_STAFF, reasonCode: 'commercial_confirm_required' });

    // Standalone routingResult.reason ('address_not_validated') maps to hold_and_clarify
    expect(classifyCallBookingPolicy({
      extraction: baseExtraction(),
      routingResult: { allowed: false, reason: 'address_not_validated' },
      addressValidation: { status: 'missing_component', inServiceArea: true },
    })).toMatchObject({ tier: TIERS.HOLD_AND_CLARIFY, nextAction: NEXT_ACTIONS.CLARIFY_ADDRESS });

    // Off-hour confirmed start routes to rescue_staff even if only address blockers were listed
    expect(classifyCallBookingPolicy({
      extraction: baseExtraction({ scheduling: { status: 'confirmed', confirmed_start_at: '2026-12-20T15:30:00-05:00' } }),
      routingResult: { allowed: false, appointmentBlockingFlags: ['missing_service_address'] },
    })).toMatchObject({ tier: TIERS.RESCUE_STAFF, missingFact: 'time' });
  });

  test('fails closed on missing/null sms_declined, in-progress voicemail, voicemail grace window, billing_question, outbound voicemail, vendor voicemail, and cancellation voicemail', () => {
    const NOW = new Date('2026-12-19T15:10:00Z');
    // In-progress voicemail (not terminal status) must NOT trigger instant_missed_call_reply
    expect(classifyCallBookingPolicy({
      call: { direction: 'inbound', status: 'in-progress', answered_by: 'voicemail', duration_seconds: 25, from_phone: '+19415550199' },
      extraction: null,
      now: NOW,
    }).tier).toBe(TIERS.NO_ACTION);

    // Terminal missed call inside VOICEMAIL_GRACE_MS (2m old) must wait; past 5m grace qualifies
    expect(classifyCallBookingPolicy({
      call: { direction: 'inbound', status: 'no-answer', duration_seconds: 25, from_phone: '+19415550199', updated_at: '2026-12-19T15:08:00Z' },
      extraction: null,
      now: NOW,
    }).tier).toBe(TIERS.NO_ACTION);
    expect(classifyCallBookingPolicy({
      call: { direction: 'inbound', status: 'no-answer', duration_seconds: 25, from_phone: '+19415550199', updated_at: '2026-12-19T15:04:00Z' },
      extraction: null,
      now: NOW,
    }).nextAction).toBe(NEXT_ACTIONS.INSTANT_MISSED_CALL_REPLY);

    // Missing or null consent.sms_declined fails closed (sms_refusal_unrecorded) on BOTH offers and address clarify
    for (const consent of [{ do_not_contact_request: false }, { do_not_contact_request: false, sms_declined: null }]) {
      expect(classifyCallBookingPolicy({
        extraction: baseExtraction({ consent, scheduling: { status: 'requested', confirmed_start_at: null } }),
      })).toMatchObject({ tier: TIERS.NO_ACTION, reasonCode: 'sms_suppressed' });
      expect(classifyCallBookingPolicy({
        extraction: baseExtraction({ consent }),
        routingResult: { allowed: false, appointmentBlockingFlags: ['missing_service_address'] },
        addressValidation: { status: 'missing_component', inServiceArea: true },
      }).tier).toBe(TIERS.RESCUE_STAFF);
    }

    // billing_question, outbound voicemail, vendor voicemail (even with requested status), and cancellation voicemail -> no_action
    expect(classifyCallBookingPolicy({
      call: { direction: 'inbound' },
      extraction: baseExtraction({
        call_nature: 'billing_question',
        meta: { is_spam: false, is_voicemail: true },
        scheduling: { status: 'requested', confirmed_start_at: null },
      }),
    }).tier).toBe(TIERS.NO_ACTION);
    expect(classifyCallBookingPolicy({
      call: { direction: 'outbound-dial' },
      extraction: baseExtraction({
        call_nature: 'new_lead',
        meta: { is_spam: false, is_voicemail: true },
        scheduling: { status: 'requested', confirmed_start_at: null },
      }),
    }).tier).toBe(TIERS.NO_ACTION);
    expect(classifyCallBookingPolicy({
      call: { direction: 'inbound' },
      extraction: baseExtraction({
        call_nature: 'vendor_or_partner',
        meta: { is_spam: false, is_voicemail: true },
        scheduling: { status: 'requested', confirmed_start_at: null },
      }),
    }).tier).toBe(TIERS.NO_ACTION);
    expect(classifyCallBookingPolicy({
      call: { direction: 'inbound' },
      extraction: baseExtraction({
        meta: { is_spam: false, is_voicemail: true },
        service_request: { service_intent: 'cancellation_request', primary_service_category: 'pest_control' },
        scheduling: { status: 'requested', confirmed_start_at: null },
      }),
    }).tier).toBe(TIERS.NO_ACTION);
  });

  test('honors in-area AV over stale model out_of_service_area, keeps missing_unit_number on staff, skips preconnect spam, caller_phone_missing, and declined quotes', () => {
    // Stale model out_of_service_area suppressed when authoritative addressValidation confirmed inServiceArea=true
    expect(classifyCallBookingPolicy({
      extraction: baseExtraction({ triage_flags: ['out_of_service_area'] }),
      routingResult: { allowed: true, appointmentBlockingFlags: [] },
      addressValidation: { status: 'validated_accept', inServiceArea: true },
    })).toMatchObject({ tier: TIERS.BOOK_NOW, nextAction: NEXT_ACTIONS.AUTO_BOOK });

    // missing_unit_number stays human-only rescue_staff even when appointmentBlockingFlags only carries address_unverified
    expect(classifyCallBookingPolicy({
      extraction: baseExtraction(),
      routingResult: { allowed: false, appointmentBlockingFlags: ['address_unverified'], flags: ['address_unverified', 'missing_unit_number'] },
      addressValidation: { status: 'missing_component', inServiceArea: true },
    })).toMatchObject({ tier: TIERS.RESCUE_STAFF, nextAction: NEXT_ACTIONS.STAFF_RESCUE_PUSH });

    // Failed preconnect spam screen / silent_voicemail must NOT receive instant_missed_call_reply
    expect(classifyCallBookingPolicy({
      call: {
        direction: 'inbound',
        status: 'no-answer',
        duration_seconds: 25,
        from_phone: '+19415550199',
        metadata: { preconnect_screen: 'failed' },
      },
      extraction: null,
    }).tier).toBe(TIERS.NO_ACTION);
    expect(classifyCallBookingPolicy({
      call: {
        direction: 'inbound',
        status: 'completed',
        answered_by: 'voicemail',
        duration_seconds: 25,
        from_phone: '+19415550199',
        metadata: { spam_route: 'silent_voicemail' },
      },
      extraction: null,
    }).tier).toBe(TIERS.NO_ACTION);

    // caller_phone_missing suppresses SMS offers
    expect(classifyCallBookingPolicy({
      extraction: baseExtraction({ scheduling: { status: 'requested', confirmed_start_at: null } }),
      routingResult: { allowed: false, flags: ['caller_phone_missing'] },
    })).toMatchObject({ tier: TIERS.NO_ACTION, reasonCode: 'sms_suppressed' });

    // Declined estimate / declined price must NOT trigger send_price_link
    expect(classifyCallBookingPolicy({
      extraction: baseExtraction({
        scheduling: { status: 'not_discussed', confirmed_start_at: null },
        estimate_response: 'declined',
        service_request: { service_intent: 'recurring_membership_inquiry', price_discussed: true },
      }),
      hasOpenEstimate: true,
    }).tier).toBe(TIERS.NO_ACTION);
  });
});
