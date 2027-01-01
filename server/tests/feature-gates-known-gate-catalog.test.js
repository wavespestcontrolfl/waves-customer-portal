/**
 * knownGateCatalog (server/config/feature-gates.js) feeds the Intelligence Bar's
 * set_railway_gate: a name outside it is refused, so a typo can never create a
 * Railway variable.
 */
const featureGates = require('../config/feature-gates');

const { knownGateCatalog } = featureGates;

describe('knownGateCatalog', () => {
  const catalog = knownGateCatalog();

  test('lists the gates the file documents and registers', () => {
    for (const name of ['GATE_STAMPED_ZERO_FREE', 'GATE_TWILIO_SMS', 'GATE_LAWN_FAST_COMPLETE', 'GATE_PHOTO_ID_V2']) {
      expect(catalog.has(name)).toBe(true);
    }
  });

  test('every entry is a well-formed GATE_ name', () => {
    for (const [name, entry] of catalog) {
      expect(name).toMatch(/^GATE_[A-Z0-9_]*[A-Z0-9]$/);
      expect(entry.name).toBe(name);
      expect(typeof entry.boolean).toBe('boolean');
    }
  });

  test('carries the header description for a documented gate', () => {
    expect(catalog.get('GATE_STAMPED_ZERO_FREE').description).toMatch(/bills nothing/);
  });

  test('does not know made-up names, and keeps a retired gate out', () => {
    expect(catalog.has('GATE_NOT_A_REAL_GATE_ZZZ')).toBe(false);
    expect(catalog.has('GATE_ESTIMATE_GLASS')).toBe(false);
    for (const name of ["GATE_AGENT_RUNS", "GATE_ANNUAL_PLAN_DOCUMENTS", "GATE_CALLBACK_SPAM_CLOSES_PARENT", "GATE_CALL_PROPERTY_ROLE", "GATE_COMBO_ROUTE_CHECK", "GATE_COMMERCIAL_BID_BUILDER", "GATE_CUSTOMER_NATIVE_BADGES", "GATE_DISPATCH_READINESS", "GATE_BOOKING_RAIN_CHIPS", "GATE_CUSTOMER_RAIN_RANK", "GATE_RESERVICE_RANK_AFTER_NEW", "GATE_PORTAL_CHAT_EMAIL_CHANGE", "GATE_PORTAL_CHAT_RESERVICE_LAWN", "GATE_PORTAL_CHAT_VISIT_FACTS", "GATE_CALL_TRANSCRIPT_SYNC", "GATE_TERRITORY_READOUT", "GATE_RESERVICE_DETAILS_REQUIRED", "GATE_RESERVICE_PEST_CHIPS", "GATE_RESERVICE_PHOTOS", "GATE_JOB_CARD_CUSTOMER_CONTEXT", "GATE_REPORT_RECONCILE_PROMPT", "GATE_LAWN_COST_PLUS_LIST", "GATE_BLOG_BODY_IMAGES", "GATE_CAGE_START_MEDIUM", "GATE_ALERT_CALL_BUTTON", "GATE_STANDARD_WORDING_PREVIEW", "GATE_AGENT_CONTROL_READ", "GATE_ADMIN_OPS_QUEUE", "GATE_DATA_HYGIENE_UI", "GATE_VOICE_POST_CALL_SMS_WRAPUP", "GATE_RECAP_GLASSES_CLIPS", "GATE_LAWN_JEV_TIMING_CHECK", "GATE_CALL_RING_FACT", "GATE_SMS_AGENT_COMPLAINTS", "GATE_SMS_AGENT_BILLING_DISPUTES", "GATE_SMS_AGENT_CHEMICAL_MEDICAL", "GATE_SMS_AGENT_LEGAL", "GATE_LOCAL_OPPORTUNITY_PROSPECTOR", "GATE_REVIEW_YEARLY_ASK", "GATE_ROUTE_REORDER_STALE_ORDER"]) {
      expect(catalog.has(name)).toBe(false);
    }
  });

  test('gates that take a timestamp or mode are never classified as on/off', () => {
    for (const name of [
      'GATE_PEST_STRANDED_RECOVERY', 'GATE_SMS_OPERATIONAL_ACTIONS_SINCE',
      // off | shadow | auto, and shadow | true — read only through their mode lists in this file.
      'GATE_REVIEW_AUTO_REPLY', 'GATE_SMS_SPAM_CLASSIFIER',
      // off | watch — read only through alertCatalogMode().
      'GATE_ALERT_CATALOG',
      // off | shadow | live or off | false | shadow | true — registered in NON_TRUE_MODE_GATES.
      'GATE_UNIFIED_CARD_ADD_TRIGGER',
      'GATE_SMS_30007_LINK_FALLBACK',
      'GATE_SMS_HOUSEHOLD_AUTO_LINK',
      'GATE_CHECK_DEPOSIT_RECEIPTS',
      'GATE_CALL_CRM_ADDRESS_LINK',
      // shadow | live and pilot | true: a plain switch would write a value that skips the mode or is ignored.
      'GATE_CANCEL_AUTOFILL_SMS',
      'GATE_CARD_ASK_RETURNING_ONETIME',
      'GATE_FIELD_FINDING_ESTIMATE_PHOTOS',
      'GATE_ONE_BREATH_CLOSEOUT',
      'GATE_AUTO_DISPATCH_MULTIDAY_SOLVER',
      'GATE_RECURRING_BIRTH_CORRIDOR',
      'GATE_SMS_UNANSWERED_REPLY',
      'GATE_SERVICE_LINE_MAP',
      'GATE_PROMISE_RECORD_EVIDENCE',
      'GATE_PREPAY_MINT_PRICE_HOLD',
      'GATE_AUTOPAY_HOLD_TIMEOUT',
      'GATE_LSA_GAP_FILL',
      'GATE_CALL_MOVE_AGENT',
      'GATE_CALL_SECOND_LISTEN_ADDRESS',
      'GATE_ESTIMATE_ACCEPTANCE_TERMS',
      'GATE_SMS_PROMPT_AUTOPROMOTE',
      // a version number
      'GATE_SMS_VOICE_PROFILE_PIN',
    ]) {
      expect(catalog.get(name).kind).toBe('mode');
      expect(catalog.get(name).boolean).toBe(false);
    }
  });

  // A mode word missing from NON_TRUE_MODE_GATES reads as Off in Settings while the feature runs.
  // 'true' and 'shadow' read right without it.
  test('every mode word a reader here acts on is registered', () => {
    const missing = [];
    let readers = 0;
    for (const [fn, read] of Object.entries(featureGates)) {
      if (typeof read !== 'function' || read.length) continue;
      const source = read.toString();
      const names = [...new Set([...source.matchAll(/process\.env\.(GATE_\w+)/g)].map((m) => m[1]))];
      if (names.length !== 1) continue;
      const [name] = names;
      const before = process.env[name];
      delete process.env[name];
      const unset = read();
      if (typeof unset === 'string') {
        readers += 1;
        for (const [, word] of source.matchAll(/'([a-z]+)'/g)) {
          process.env[name] = word;
          const registered = featureGates.NON_TRUE_MODE_GATES[name]?.values.has(word);
          if (!['true', 'shadow'].includes(word) && read() !== unset && !registered) missing.push(`${fn}: ${name}=${word}`);
        }
      }
      if (before === undefined) delete process.env[name]; else process.env[name] = before;
    }
    expect(readers).toBeGreaterThan(20);
    expect(missing).toEqual([]);
  });

  test('plain on/off gates are classified boolean; a gate only named in a comment is unverified', () => {
    for (const name of ['GATE_STAMPED_ZERO_FREE', 'GATE_TWILIO_SMS', 'GATE_LAWN_FAST_COMPLETE']) {
      expect(catalog.get(name).kind).toBe('boolean');
    }
    const unverified = [...catalog.values()].filter((e) => e.kind === 'unverified');
    expect(unverified.length).toBeGreaterThan(0);
    for (const e of unverified) expect(e.boolean).toBe(false);
  });

  // Codex r3 on #5514: the description is what the bar's confirmation card
  // shows as "controls", so it is kept COMPLETE — never truncated, and with
  // its indented continuation lines (where prerequisites often live).
  test('descriptions are complete: long entries untruncated, continuation lines included', () => {
    const payAfter = catalog.get('GATE_PAY_AFTER_FIRST_VISIT').description;
    expect(payAfter.length).toBeGreaterThan(300);
    expect(payAfter).toMatch(/Off = byte-identical to today\.$/);
    const prepay = catalog.get('GATE_PREPAY_CARD_AND_CHARGE').description;
    expect(prepay).toMatch(/PREREQUISITES: this gate is INERT unless RECURRING_CARD_ON_FILE=true/);
    expect(prepay).toMatch(/the flip checklist is all three vars\.$/);
    // A non-gate header line ends the previous gate's entry.
    for (const e of catalog.values()) expect(e.description || '').not.toMatch(/SELF_SERVE_NOTICE_HOURS=24/);
  });
});
