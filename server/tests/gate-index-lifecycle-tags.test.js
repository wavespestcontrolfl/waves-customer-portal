const {
  PERMANENT_GATES,
  expectedIndex,
  currentIndex,
  gateLifecycleTag,
} = require('../../scripts/generate-gate-index');
const { scanGates } = require('../../scripts/lib/gate-scan');

describe('gate-index lifecycle classification (owner ruling 2026-12-06 relabel gates)', () => {
  test('every explicit PERMANENT_GATES override matches an active gate read by production code', () => {
    const scanned = scanGates();
    const stale = [...PERMANENT_GATES].filter((name) => !scanned.has(name)).sort();
    expect(stale).toEqual([]);
  });

  test('tags protected money, comms, paid-API, public-route, autonomous-write, and _SINCE switches as permanent', () => {
    const protectedSamples = [
      // Money, pricing, billing, tax & credits
      ['GATE_ACCEPT_ACH_CAPTURE', ''],
      ['GATE_ACCOUNTING_GL', 'owner 2026-11-27 General Ledger'],
      ['GATE_AUTOPAY_SETUP_LINK', ''],
      ['GATE_AUTO_APPLY_ACCOUNT_CREDIT', ''],
      ['GATE_BALANCE_VISIBILITY', ''],
      ['GATE_BOOKING_PAY_AT_VISIT', ''],
      ['GATE_BUILDING_USE_TAX', ''],
      ['GATE_CARD_HOLD_PARK_ON_CANCEL', ''],
      ['GATE_ESTIMATE_OFFER_TIERS', ''],
      ['GATE_ESTIMATE_REFERRAL_CODE', ''],
      ['GATE_ONE_TIME_PEST_MEMBER_PERK_UNCLAMP', ''],
      ['GATE_PARTIAL_PAYMENTS', ''],
      ['GATE_PLAID_SYNC', ''],
      ['GATE_PORTAL_ACH_AUTOPAY', ''],
      ['GATE_SLAB_HOME_NO_TAX', ''],
      ['GATE_VISIT_CLOSEOUT', ''],
      ['GATE_ZELLE_BANK_RECONCILE', ''],
      // Customer comms, outreach & consent
      ['GATE_BOOKING_ABANDON_RECOVERY', ''],
      ['GATE_CALL_INBOUND_IMPLIED_CONSENT', ''],
      ['GATE_CANCEL_NOTICE_HOOK', ''],
      ['GATE_NEWSLETTER_PROOF_APPROVAL', ''],
      ['GATE_PREVISIT_BALANCE_5DAY', ''],
      ['GATE_RECIPIENT_DOUBLE_OPTIN', ''],
      ['GATE_RECRUITING_COMMS', ''],
      ['GATE_REFERRAL_NUDGE_ENROLL', ''],
      ['GATE_REVIEW_ASK_RESULTS_VISIT', ''],
      ['GATE_REVIEW_SEQUENCES', ''],
      // Paid APIs, LLM calls & ads spend
      ['GATE_ADS_CAPACITY_WORK_DAYS', ''],
      ['GATE_ADS_NEGATIVES', ''],
      ['GATE_ASK_WAVES', ''],
      ['GATE_CALL_REPLAY_EVAL', ''],
      ['GATE_DATAFORSEO_RESOLVE_POISONED', ''],
      ['GATE_FACTCHECK', ''],
      ['GATE_GEO_GRID', ''],
      ['GATE_INCIDENT_EVAL', ''],
      ['GATE_LAWN_ASSESSMENT_REFEREE', ''],
      ['GATE_PROACTIVE_LINETYPE_LOOKUP', ''],
      ['GATE_ROOF_ENTRY_READ', ''],
      ['GATE_VISIT_PREP_PEST_READ', ''],
      // Public routes, security/auth & external integrations
      ['GATE_APPOINTMENT_PAGE', ''],
      ['GATE_APP_PROPERTY_SCOPE', ''],
      ['GATE_JOB_APPLICATIONS', ''],
      ['GATE_MCP_ADMIN_READ', ''],
      ['GATE_POSTHOG_INGEST_PROXY', ''],
      ['GATE_REFERRAL_FRIEND_PAGE', ''],
      ['GATE_SETTINGS_GATE_FLIP', ''],
      // Autonomous writes & forward-only _SINCE cutoffs (with non-empty descriptions too)
      ['GATE_AUTO_DISPATCH', ''],
      ['GATE_CUSTOMER_DEDUPE_AUTO_MERGE', ''],
      ['GATE_IB_PLATFORM', ''],
      ['GATE_PEST_STRANDED_RECOVERY', ''],
      ['GATE_ROUTE_REORDER', ''],
      ['GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE', 'forward-only cutoff timestamp'],
      ['GATE_UNIFIED_CARD_ADD_SINCE', 'ISO timestamp cutoff paired with unified card add'],
      ['GATE_FUTURE_EXAMPLE_SINCE', 'any new forward-only cutoff with description'],
    ];

    for (const [name, desc] of protectedSamples) {
      expect({ name, tag: gateLifecycleTag(name, desc) }).toEqual({ name, tag: 'permanent' });
    }
  });

  test('keeps genuine internal UI and sub-feature rollout switches labeled rollout', () => {
    const rolloutSamples = [
      ['GATE_AGENT_ACTIVITY', 'Activity tab in /admin/agents — read-only feed'],
      ['GATE_APP_RATING_PROMPT', ''],
      ['GATE_AUTO_DISPATCH_PROOFREADER', ''],
      ['GATE_AUTO_DISPATCH_RAIN_PASS', ''],
      ['GATE_CALLBACK_SOURCE_TECH', 'leaderboard attribution'],
      ['GATE_FAST_COMPLETE_PHASE1', 'UI speedups on Fast Complete sheet'],
      ['GATE_NOTE_BOX_PHOTOS', 'Photos in the notes box'],
      ['GATE_ROUTE_REORDER_COMPLETE_ORDER', ''],
      ['GATE_PHOTO_MARKS', ''],
      ['GATE_YARD_WRAPPED', 'year-in-review card'],
    ];

    for (const [name, desc] of rolloutSamples) {
      expect({ name, tag: gateLifecycleTag(name, desc) }).toEqual({ name, tag: 'rollout' });
    }
  });

  test('a disclaimer about texts, prices or spend does not make a gate permanent', () => {
    for (const desc of [
      'Never sends texts. Shows a card on the Team tab',
      'Sends no emails, no texts and no calls',
      'read-only list, $0 spend, zero customer comms',
      'reorders the sheet; no price change',
      'zero customer SMS or emails, $0/mo API spend',
    ]) {
      expect({ desc, tag: gateLifecycleTag('GATE_SYNTHETIC_PANEL', desc) }).toEqual({ desc, tag: 'rollout' });
    }
  });

  test('a real effect, or a named kill switch, keeps the tag beside a disclaimer', () => {
    for (const desc of [
      'emails the customer; sends no texts',
      'no longer skips those emails',
      'not only texts but books the visit',
      'zero customer texts. Named instant kill switch',
      'est. ~$0.07-$0.13/mo Twilio SMS, no price change',
      'no price change, but each read is paid API spend',
    ]) {
      expect({ desc, tag: gateLifecycleTag('GATE_SYNTHETIC_PANEL', desc) }).toEqual({ desc, tag: 'permanent' });
    }
  });

  test('gates that pay, price, notify or spend stay permanent when their notes also carry a disclaimer', () => {
    for (const suffix of ['DYNAMIC_SALES_LADDER', 'MEMBER_FREE_TIER1_WASP', 'TERMITE_TREATMENT_RENEWAL_249',
      'MANUAL_ACCEPT_CONSUMER_NOTICE_RECONCILE', 'AUTO_DISPATCH_CO_VISIT_PAIRING', 'AUTO_DISPATCH_NEARBY_MULTI_PROPERTY']) {
      expect(currentIndex()).toMatch(new RegExp(`^- \`GATE_${suffix}\` .* — \\[permanent\\]`, 'm'));
    }
  });

  test('handles missing or nullish gate names and descriptions safely', () => {
    expect(gateLifecycleTag(null, null)).toBe('rollout');
    expect(gateLifecycleTag(undefined, undefined)).toBe('rollout');
    expect(gateLifecycleTag('GATE_FUTURE_AUTOPAY_RULE', null)).toBe('permanent');
  });

  test('docs/gate-index.md stays synced with scripts/generate-gate-index.js', () => {
    expect(currentIndex()).toBe(expectedIndex());
  });
});
