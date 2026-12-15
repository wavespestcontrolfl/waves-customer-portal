// isLiveVisitStatus — the ONE null-tolerant predicate for "is this visit
// still live/open" (Codex round 16 P2 #4131), shared by
// resolveVisitForIssuedInvoice (invoice-issued-closeout.js) and the locked
// closeout recheck (complete-scheduled-service.js), which used to accept
// only the string statuses and threw issued_visit_in_progress on a legacy
// NULL-status visit the resolver had just admitted. No mocks needed — pure
// function, same OPEN_VISIT_STATUSES source both call sites derive from.
const {
  isLiveVisitStatus,
  isArrivedVisitStatus,
  isEnRouteVisitStatus,
  isDirectTapToPayInvoice,
  tapToPayProofForInvoice,
  invoicePaidByTapToPay,
  issuedCloseoutVisitRefusal,
  OPEN_VISIT_STATUSES,
  ARRIVED_VISIT_STATUSES,
  isReportAfterPayHoldSkippedService,
} = require('../services/invoice-issued-closeout');

describe('isLiveVisitStatus', () => {
  test('a NULL (or undefined) status is live — the repository\'s legacy live-visit convention', () => {
    expect(isLiveVisitStatus(null)).toBe(true);
    expect(isLiveVisitStatus(undefined)).toBe(true);
  });

  test('every OPEN_VISIT_STATUSES entry is live', () => {
    for (const status of OPEN_VISIT_STATUSES) {
      expect(isLiveVisitStatus(status)).toBe(true);
    }
  });

  test('a terminal/in-progress status is not live', () => {
    for (const status of ['completed', 'cancelled', 'canceled', 'en_route', 'on_site', 'no_show']) {
      expect(isLiveVisitStatus(status)).toBe(false);
    }
  });
});

describe('isArrivedVisitStatus', () => {
  test('on_site is the only arrived status — en_route has not reached the property (owner 2026-10-04)', () => {
    expect(ARRIVED_VISIT_STATUSES).toEqual(['on_site']);
    expect(isArrivedVisitStatus('on_site')).toBe(true);
    for (const status of [null, undefined, 'pending', 'confirmed', 'en_route', 'completed', 'cancelled']) {
      expect(isArrivedVisitStatus(status)).toBe(false);
    }
  });

  test('no status is both unstarted and arrived', () => {
    for (const status of [...OPEN_VISIT_STATUSES, ...ARRIVED_VISIT_STATUSES]) {
      expect(isLiveVisitStatus(status) && isArrivedVisitStatus(status)).toBe(false);
    }
  });
});

describe('isReportAfterPayHoldSkippedService (owner 2026-12-02 close quick calls; trapping removed 2026-12-04)', () => {
  test('skips non-chemical non-trapping findingsTypes (exclusion, sanitation, wildlife) and holds rodent_trapping for trap count-out', () => {
    for (const findingsType of ['rodent_exclusion', 'rodent_sanitation', 'wildlife_trapping']) {
      expect(isReportAfterPayHoldSkippedService({ findingsType, serviceKey: findingsType })).toBe(true);
    }
    expect(isReportAfterPayHoldSkippedService({ findingsType: 'rodent_trapping', serviceKey: 'rodent_trapping' })).toBe(false);
  });

  test('skips quick-call serviceKeys (bee/wasp, mud dauber, web sweep, exclusion/sanitation/wildlife) even when findingsType is null', () => {
    for (const key of [
      'bee_wasp_removal',
      'mud_dauber_removal',
      'area_addon_web_sweep',
      'wildlife_trapping',
      'rodent_exclusion_only',
      'rodent_sanitation_standard',
    ]) {
      expect(isReportAfterPayHoldSkippedService({ serviceKey: key, findingsType: null })).toBe(true);
      expect(isReportAfterPayHoldSkippedService({ serviceKey: null, findingsType: null }, { service_key_snapshot: key })).toBe(true);
    }
  });

  test('holds all rodent trapping and trap-only retainer keys on payment so Fast Complete trap count-out runs (owner 2026-12-04)', () => {
    for (const key of [
      'rodent_trapping',
      'rodent_trapping_followup',
      'rodent_trapping_exclusion',
      'rodent_trapping_sanitation',
      'rodent_trapping_exclusion_sanitation',
      'rodent_trap_check_additional',
      'trap_only_retainer_monthly',
      'trap_only_retainer_plus',
      'trap_only_retainer_standard',
    ]) {
      expect(isReportAfterPayHoldSkippedService({ serviceKey: key, findingsType: 'rodent_trapping' })).toBe(false);
      expect(isReportAfterPayHoldSkippedService({ serviceKey: key, findingsType: null })).toBe(false);
      expect(isReportAfterPayHoldSkippedService({ serviceKey: null, findingsType: null }, { service_key_snapshot: key })).toBe(false);
    }
  });

  test('falls back to complete quick-call service_type labels only when no serviceKey exists', () => {
    expect(isReportAfterPayHoldSkippedService({}, { service_type: 'Bee / Wasp Nest Removal Service' })).toBe(true);
    expect(isReportAfterPayHoldSkippedService({}, { service_type: 'Mud Dauber Nest Removal Service' })).toBe(true);
    expect(isReportAfterPayHoldSkippedService({}, { service_type: 'Web Sweep' })).toBe(true);
    expect(isReportAfterPayHoldSkippedService({}, { service_type: 'Web Sweep + Quarterly Pest' })).toBe(false);
    expect(isReportAfterPayHoldSkippedService({ serviceKey: 'pest_one_time' }, { service_type: 'Web Sweep' })).toBe(false);
  });

  test('keeps overnight hold for chemical, bait, inspection, and rodent trapping services', () => {
    for (const [serviceKey, findingsType] of [
      ['pest_one_time', null],
      ['quarterly_pest', null],
      ['lawn_care', null],
      ['cockroach_control', 'cockroach'],
      ['rodent_bait_station', 'rodent_bait_station'],
      ['rodent_inspection', 'rodent_inspection'],
      ['rodent_general_one_time', 'rodent_inspection'],
      ['rodent_trapping', 'rodent_trapping'],
      ['rodent_trapping_followup', 'rodent_trapping'],
      ['foam_drill', 'termite_treatment'],
      ['palm_injection_semiannual', 'palm_injection'],
      ['mosquito_barrier', null],
      ['bed_bug_treatment', null],
      ['flea_tick', null],
    ]) {
      expect(isReportAfterPayHoldSkippedService({ serviceKey, findingsType })).toBe(false);
    }
  });
});

describe('past-day Tap-to-Pay auto-close rule (owner 2026-12-02)', () => {
  test('isEnRouteVisitStatus matches en_route only', () => {
    expect(isEnRouteVisitStatus('en_route')).toBe(true);
    for (const status of [null, undefined, 'pending', 'confirmed', 'on_site', 'completed']) {
      expect(isEnRouteVisitStatus(status)).toBe(false);
    }
  });

  test('isDirectTapToPayInvoice accepts card_present and non-wallet terminal collected_via markers, and rejects wallets and conflicting methods', () => {
    expect(isDirectTapToPayInvoice({ payment_method: 'card_present' })).toBe(true);
    expect(isDirectTapToPayInvoice({ collected_via: 'terminal_tap_to_pay', payment_method: null })).toBe(true);
    expect(isDirectTapToPayInvoice({ collected_via: 'terminal_card_reader', payment_method: 'terminal_card_reader' })).toBe(true);
    expect(isDirectTapToPayInvoice({ collected_via: 'terminal_tap_to_pay', payment_method: 'apple_pay' })).toBe(false);
    expect(isDirectTapToPayInvoice({ collected_via: 'terminal_tap_to_pay', payment_method: 'google_pay' })).toBe(false);
    expect(isDirectTapToPayInvoice({ collected_via: 'terminal_tap_to_pay', payment_method: 'check' })).toBe(false);
    expect(isDirectTapToPayInvoice({ collected_via: 'terminal_tap_to_pay', payment_method: 'card' })).toBe(false);
    expect(isDirectTapToPayInvoice({ payment_method: 'card' })).toBe(false);
    expect(isDirectTapToPayInvoice({ payment_method: 'apple_pay' })).toBe(false);
  });

  test('tapToPayProofForInvoice requires settled status, checks wallet payments even with collected_via, and resolves verified collection day', async () => {
    const connWith = (rowsByCall) => {
      let idx = 0;
      return jest.fn(() => {
        const row = Array.isArray(rowsByCall) ? rowsByCall[idx++] ?? null : rowsByCall;
        const q = {
          where: jest.fn(() => q),
          whereRaw: jest.fn(() => q),
          orderBy: jest.fn(() => q),
          first: jest.fn(async () => row),
        };
        return q;
      });
    };

    // Non-paid trigger or reopened/unsettled invoice never qualifies.
    expect(await invoicePaidByTapToPay(connWith(null), { status: 'paid', payment_method: 'card_present' }, 'sent')).toBe(false);
    expect(await invoicePaidByTapToPay(connWith(null), { status: 'sent', payment_method: 'card_present' }, 'paid')).toBe(false);
    expect(await invoicePaidByTapToPay(connWith(null), { status: 'refunded', payment_method: 'card_present' }, 'paid')).toBe(false);
    expect(await tapToPayProofForInvoice(connWith(null), {
      status: 'paid', payment_method: 'card_present', paid_at: new Date('2040-03-03T19:00:00Z'),
    }, 'paid')).toEqual({ tapToPay: true, collectionDay: '2040-03-03' });

    // Wallet tap with stale collected_via still queries payments for card_present proof.
    const hitConn = connWith([
      { id: 'pay-1' },
      { metadata: { settled_event_at: '2040-03-03T19:00:00Z' } },
    ]);
    expect(await tapToPayProofForInvoice(hitConn, {
      status: 'paid', payment_method: 'apple_pay', collected_via: 'terminal_tap_to_pay',
      stripe_payment_intent_id: 'pi_1', paid_at: new Date('2040-03-04T15:00:00Z'),
    }, 'paid')).toEqual({ tapToPay: true, collectionDay: '2040-03-03' });
    expect(hitConn).toHaveBeenCalledWith('payments');

    const missConn = connWith([null]);
    expect(await invoicePaidByTapToPay(missConn, {
      status: 'paid', payment_method: 'apple_pay', collected_via: 'terminal_tap_to_pay', stripe_payment_intent_id: 'pi_2',
    }, 'paid')).toBe(false);

    // Reconciled invoice prefers Stripe charge settled_event_at over paid_at; missing settled_event_at yields null day.
    const recWithEvent = connWith([{ metadata: { settled_event_at: '2040-03-02T19:00:00Z' } }]);
    expect(await tapToPayProofForInvoice(recWithEvent, {
      status: 'paid', payment_method: 'card_present', collected_via: 'terminal_tap_to_pay',
      reconciled_at: new Date('2040-03-04T15:00:00Z'), stripe_charge_id: 'ch_1',
      paid_at: new Date('2040-03-04T15:00:00Z'),
    }, 'paid')).toEqual({ tapToPay: true, collectionDay: '2040-03-02' });

    expect(await tapToPayProofForInvoice(connWith([null]), {
      status: 'paid', payment_method: 'card_present', collected_via: 'terminal_tap_to_pay',
      reconciled_at: new Date('2040-03-04T15:00:00Z'), paid_at: new Date('2040-03-04T15:00:00Z'),
    }, 'paid')).toEqual({ tapToPay: true, collectionDay: null });
  });

  test('issuedCloseoutVisitRefusal admits past-day en_route and unstarted visits paid via Tap-to-Pay on or after visit day, never unknown/future/prepaid-before-day', () => {
    const rule = (status, day, opts = {}) => issuedCloseoutVisitRefusal(status, day, { today: '2040-03-04', ...opts });

    // Past-day en_route paid via Tap-to-Pay on visit day or later closes; same-day or unknown/future collectionDay stays visit_en_route.
    expect(rule('en_route', '2040-03-03', { trigger: 'paid', issuedDay: '2040-03-03', tapToPay: true })).toBeNull();
    expect(rule('en_route', '2040-03-02', { trigger: 'paid', issuedDay: '2040-03-03', tapToPay: true })).toBeNull();
    expect(rule('en_route', '2040-03-04', { trigger: 'paid', issuedDay: '2040-03-04', tapToPay: true })).toBe('visit_en_route');
    expect(rule('en_route', '2040-03-03', { trigger: 'paid', issuedDay: '2040-03-04', tapToPay: true, tapCollectionDay: null })).toBe('visit_en_route');
    expect(rule('en_route', '2040-03-03', { trigger: 'paid', issuedDay: '2040-03-04', tapToPay: true, tapCollectionDay: '2040-03-05' })).toBe('visit_en_route');
    // Prepaid BEFORE the visit day still stays open.
    expect(rule('en_route', '2040-03-03', { trigger: 'paid', issuedDay: '2040-03-02', tapToPay: true })).toBe('visit_prepaid');
    expect(rule('en_route', '2040-03-03', { trigger: 'paid', issuedDay: '2040-03-04', tapToPay: true, tapCollectionDay: '2040-03-02' })).toBe('visit_prepaid');
    // Non-Tap-to-Pay en_route and sends never close en_route.
    expect(rule('en_route', '2040-03-03', { trigger: 'paid', issuedDay: '2040-03-03', tapToPay: false })).toBe('visit_en_route');
    expect(rule('en_route', '2040-03-03', { trigger: 'sent', issuedDay: '2040-03-03', tapToPay: true })).toBe('visit_en_route');
    // Unstarted visits settled same-day via Tap-to-Pay also close once past day; missing/earlier collectionDay remains visit_prepaid.
    for (const status of ['pending', 'confirmed', null]) {
      expect(rule(status, '2040-03-03', { trigger: 'paid', issuedDay: '2040-03-03', tapToPay: true })).toBeNull();
      expect(rule(status, '2040-03-03', { trigger: 'paid', issuedDay: '2040-03-03', tapToPay: false })).toBe('visit_prepaid');
      expect(rule(status, '2040-03-03', { trigger: 'paid', issuedDay: '2040-03-02', tapToPay: true })).toBe('visit_prepaid');
      expect(rule(status, '2040-03-03', { trigger: 'paid', issuedDay: '2040-03-04', tapToPay: true, tapCollectionDay: null })).toBe('visit_prepaid');
      expect(rule(status, '2040-03-04', { trigger: 'paid', issuedDay: '2040-03-04', tapToPay: true })).toBe('visit_scheduled_today');
    }
    // Terminal statuses and future dates stay closed to closeout.
    for (const status of ['completed', 'cancelled', 'skipped', 'no_show']) {
      expect(rule(status, '2040-03-03', { trigger: 'paid', issuedDay: '2040-03-03', tapToPay: true })).toBe(`visit_${status}`);
    }
    expect(rule('en_route', '2040-03-05', { trigger: 'paid', issuedDay: '2040-03-04', tapToPay: true })).toBe('visit_in_future');
  });
});
