/**
 * Public quote wizard — per-application price derivation + booking-invite
 * SMS template wiring (owner reports, 2026-06-12):
 *
 *   1. The wizard result caption showed "$432/yr"; the owner wants the
 *      per-application price ("$108 per application"). derivePerApplication
 *      returns {amount, visitsPerYear} only when the quote has exactly one
 *      recurring line (counted by positive monthly) AND that line's per-app
 *      price + cadence are derivable — anything else falls back to the
 *      annual caption client-side. Cadence quirk (Codex r1): pest lines
 *      expose visitsPerYear with a STRING frequency ('quarterly'); lawn
 *      lines expose a NUMERIC frequency (apps/year) and no visitsPerYear.
 *
 *   2. The post-quote booking SMS must use quote_wizard_booking_invite, NOT
 *      estimate_accepted_onetime ("Thanks for booking…") — nothing is booked
 *      at the quote moment.
 */

const { generateEstimate } = require('../services/pricing-engine');
const { _internals } = require('../routes/public-quote');

const { derivePerApplication, resolveRealLotSqFt, publicQuoteTreeShrubTierRejection, publicQuoteTreeShrubTierInput } = _internals;

const BASE_PROPERTY = { homeSqFt: 1800, lotSqFt: 8783, stories: 1, yearBuilt: 2005 };

describe('derivePerApplication', () => {
  test('single recurring service (quarterly pest) yields per-app amount and cadence', () => {
    const estimate = generateEstimate({
      ...BASE_PROPERTY,
      services: { pest: { frequency: 'quarterly' } },
    });
    const result = derivePerApplication(estimate);
    expect(result).not.toBeNull();
    expect(result.visitsPerYear).toBe(4);
    expect(result.amount).toBeGreaterThan(0);
    // Per-app × visits reconciles with the engine's annual (rounding aside).
    const annual = Number(estimate.summary.recurringAnnualAfterDiscount);
    expect(Math.abs(result.amount * result.visitsPerYear - annual)).toBeLessThanOrEqual(result.visitsPerYear);
  });

  test('lawn-only quote derives cadence from numeric frequency (no visitsPerYear on lawn lines)', () => {
    const estimate = generateEstimate({
      ...BASE_PROPERTY,
      services: { lawn: { track: 'st_augustine', tier: 'enhanced' } },
    });
    const result = derivePerApplication(estimate);
    expect(result).not.toBeNull();
    expect(result.amount).toBeGreaterThan(0);
    expect([6, 9, 12]).toContain(result.visitsPerYear);
  });

  test("pest+lawn returns null — never present one line's per-app as the whole quote's", () => {
    const estimate = generateEstimate({
      ...BASE_PROPERTY,
      services: {
        pest: { frequency: 'quarterly' },
        lawn: { track: 'st_augustine', tier: 'enhanced' },
      },
    });
    expect(derivePerApplication(estimate)).toBeNull();
  });

  test('pest+mosquito returns null even though only the pest line has perApp', () => {
    const estimate = generateEstimate({
      ...BASE_PROPERTY,
      services: {
        pest: { frequency: 'quarterly' },
        mosquito: { tier: 'monthly12' },
      },
    });
    expect(derivePerApplication(estimate)).toBeNull();
  });

  test('single recurring line without per-app pricing returns null', () => {
    const estimate = {
      lineItems: [{ service: 'mosquito', monthly: 54 }],
    };
    expect(derivePerApplication(estimate)).toBeNull();
  });

  test('one-time-only line items (no monthly) return null', () => {
    const estimate = {
      lineItems: [
        { service: 'bed_bug', price: 850, perApp: null, visitsPerYear: null },
      ],
    };
    expect(derivePerApplication(estimate)).toBeNull();
  });

  test('missing or empty estimate returns null', () => {
    expect(derivePerApplication(null)).toBeNull();
    expect(derivePerApplication({})).toBeNull();
    expect(derivePerApplication({ lineItems: [] })).toBeNull();
  });

  test('amount keeps exact cents (codex 2642 r1: whole-dollar rounding drifted from the annual math)', () => {
    const estimate = {
      lineItems: [{ service: 'pest_control', monthly: 35.83, perApp: 107.5, visitsPerYear: 4 }],
    };
    expect(derivePerApplication(estimate).amount).toBe(107.5);
  });

  test('prefers the discounted annual over the list per-application rate', () => {
    const estimate = {
      lineItems: [{ service: 'pest_control', monthly: 31.88, perApp: 107.5, annualAfterDiscount: 382.5, visitsPerYear: 4 }],
    };
    // 382.50 / 4 = 95.625 -> 95.63 (discounted), not the $107.50 list rate.
    expect(derivePerApplication(estimate).amount).toBe(95.63);
  });

  test('string frequency (pest shape) never coerces into a cadence', () => {
    const estimate = {
      lineItems: [{ service: 'pest_control', monthly: 36, perApp: 108, frequency: 'quarterly' }],
    };
    // No visitsPerYear and non-numeric frequency → underivable, fall back.
    expect(derivePerApplication(estimate)).toBeNull();
  });
});

describe('resolveRealLotSqFt — trusted lot gate for commercial mosquito', () => {
  test('a lookup-measured parcel lot is trusted (enriched.lotSqFt)', () => {
    expect(resolveRealLotSqFt({ enrichedLotSqFt: 32000, lotSqFt: 8000, lotSizeConfirmed: false })).toBe(32000);
  });

  test('a customer-confirmed (hand-edited) lot is trusted', () => {
    expect(resolveRealLotSqFt({ enrichedLotSqFt: null, lotSqFt: 25000, lotSizeConfirmed: true })).toBe(25000);
  });

  test('a customer-confirmed edit wins over a stale lookup parcel (used as the engine lot)', () => {
    // The customer corrected the lookup on the confirm step — their value must be
    // what we both trust AND feed to the pricer, not the stale enriched value.
    expect(resolveRealLotSqFt({ enrichedLotSqFt: 20000, lotSqFt: 25000, lotSizeConfirmed: true })).toBe(25000);
  });

  test('the synthetic default lot (posted but never measured/confirmed) is NOT trusted → null', () => {
    // The wizard seeds lotSqFt='8000' when the lookup has no parcel; without a
    // confirm flag this must NOT count as a measured lot (else commercial mosquito
    // auto-prices off a fabricated area). Regression for the PR bot's P1.
    expect(resolveRealLotSqFt({ enrichedLotSqFt: undefined, lotSqFt: 8000, lotSizeConfirmed: false })).toBeNull();
    expect(resolveRealLotSqFt({ enrichedLotSqFt: 0, lotSqFt: 8000, lotSizeConfirmed: undefined })).toBeNull();
  });

  test('a confirmed-but-zero lot is not trusted', () => {
    expect(resolveRealLotSqFt({ enrichedLotSqFt: null, lotSqFt: 0, lotSizeConfirmed: true })).toBeNull();
  });
});

describe('booking SMS template wiring', () => {
  const fs = require('fs');
  const path = require('path');
  const routeSource = fs.readFileSync(
    path.join(__dirname, '../routes/public-quote.js'),
    'utf8'
  );

  test('quote-moment SMS renders quote_wizard_booking_invite, not estimate_accepted_onetime', () => {
    // estimate_accepted_onetime stays in use elsewhere (estimate-accept flow,
    // admin resend) — but the wizard route itself must not send it.
    const textSource = fs.readFileSync(path.join(__dirname, '../services/quote-tool-text.js'), 'utf8');
    expect(textSource).toContain("'quote_wizard_booking_invite'");
    expect(textSource).not.toContain("'estimate_accepted_onetime'");
    expect(routeSource).not.toContain("'estimate_accepted_onetime'");
  });

  test('one-time quote SMS uses the regular booking invite path', () => {
    const retiredTemplateKey = ['estimate', 'onetime', 'followup'].join('_');
    expect(routeSource).not.toContain(retiredTemplateKey);
    // …with the per-leg deliverability recheck this PR added (#4667 r32): a link it could not vouch for is never texted.
    expect(routeSource).toContain('if (normalizedPhone) {');
    // A run the office must price hands over no link, only the fact (it drops a waiting text).
    expect(routeSource).toContain('link: smsLinkDeliverable && !quoteRequired ? bookingUrl : null, quoteRequired: !!quoteRequired');
    expect(routeSource).toContain('bookingServiceFor(serviceInterest, keyedService)');
    expect(routeSource).toContain("'quote-wizard-onetime'");
    expect(routeSource).toContain("bookingParams.set('service_label', bookingServiceLabel)");
    expect(routeSource).toContain('bookingServiceLabel = serviceInterest || bookingService.label');
  });

  test('migration seeds the new template with the booking_url variable', () => {
    const migration = require('../models/migrations/20260612000001_quote_wizard_booking_invite_sms.js');
    expect(typeof migration.up).toBe('function');
    expect(typeof migration.down).toBe('function');
    const source = fs.readFileSync(
      path.join(__dirname, '../models/migrations/20260612000001_quote_wizard_booking_invite_sms.js'),
      'utf8'
    );
    expect(source).toContain('quote_wizard_booking_invite');
    expect(source).toContain('{booking_url}');
    expect(source).not.toContain('Thanks for booking');
  });
});

describe('one-time quote booking source', () => {
  test('quote-wizard one-time links are treated as non-recurring booking sources', () => {
    const bookingRoute = require('../routes/booking');

    expect(bookingRoute._internals.isOneTimeBookingSource('estimate-accept')).toBe(true);
    expect(bookingRoute._internals.isOneTimeBookingSource('quote-wizard-onetime')).toBe(true);
    expect(bookingRoute._internals.isOneTimeBookingSource('quote-wizard')).toBe(false);
    expect(bookingRoute._internals.cleanBookingServiceLabel('  Wasp   & Hornet Control  ')).toBe('Wasp & Hornet Control');
  });

  test('public booking page posts the quoted one-time service label when present', () => {
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(
      path.join(__dirname, '../../client/src/pages/PublicBookingPage.jsx'),
      'utf8'
    );

    expect(source).toContain("searchParams.get('service_label')");
    expect(source).toContain('service_type: quotedServiceLabel || service.label');
    expect(source).toContain('quoted_service_label: quotedServiceLabel || null');
  });
});

describe('treeShrub count mapping — omitted count must reach the engine as ABSENT (2026-07-05)', () => {
  // The /calculate mapping used `treeCount: services.treeShrub.treeCount ?? 0`,
  // and priceTreeShrub's density fallback runs ONLY when the field is absent/
  // null/empty — an explicit 0 is treated as a real count. So every
  // blank-count public quote priced zero trees. These pin the engine contract
  // the fixed mapping relies on.

  const TREED_PROPERTY = { ...BASE_PROPERTY, treeDensity: 'moderate' };

  test('omitted treeCount → density fallback estimates the count', () => {
    const estimate = generateEstimate({
      ...TREED_PROPERTY,
      services: { treeShrub: { access: 'easy' } },
    });
    const line = (estimate.lineItems || []).find((l) => /tree/i.test(l.service || l.label || ''));
    expect(line).toBeTruthy();
    expect(JSON.stringify(estimate.warnings || line.warnings || [])).toMatch(/estimated 4 trees/i);
  });

  test('explicit treeCount: 0 suppresses the fallback (why the mapping must omit the key)', () => {
    const withZero = generateEstimate({
      ...TREED_PROPERTY,
      services: { treeShrub: { access: 'easy', treeCount: 0 } },
    });
    const withOmitted = generateEstimate({
      ...TREED_PROPERTY,
      services: { treeShrub: { access: 'easy' } },
    });
    const total = (e) => Number(e.summary?.recurringAnnualAfterDiscount || 0) + Number(e.summary?.oneTimeTotal || 0);
    expect(total(withOmitted)).toBeGreaterThan(total(withZero));
  });

  test('route mapping omits treeCount unless a positive number was sent', () => {
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(path.join(__dirname, '../routes/public-quote.js'), 'utf8');
    expect(source).not.toContain('treeCount ?? 0');
    expect(source).toMatch(/Number\.isFinite\(treeShrubCount\) && treeShrubCount > 0/);
  });
});

describe('publicQuoteTreeShrubTierRejection — Light (4x/quarterly) refused on the public /calculate boundary too (codex P1 pre-push, 2026-09-24)', () => {
  // property-lookup-v2.js's TREE_SHRUB_TIERS only protects the admin
  // builder; this unkeyed public route forwarded services.treeShrub.tier
  // unchanged, so it needs its own guard against a fresh Light request
  // after the tier's retirement.
  test('an absent tier is not rejected (the engine default runs)', () => {
    expect(publicQuoteTreeShrubTierRejection(undefined)).toBeNull();
    expect(publicQuoteTreeShrubTierRejection('')).toBeNull();
    expect(publicQuoteTreeShrubTierRejection(null)).toBeNull();
  });

  test('the sold tier is accepted, case/whitespace-insensitively', () => {
    expect(publicQuoteTreeShrubTierRejection('standard')).toBeNull();
    expect(publicQuoteTreeShrubTierRejection(' Standard ')).toBeNull();
    expect(publicQuoteTreeShrubTierRejection('STANDARD')).toBeNull();
  });

  test('enhanced (9x, retired 2026-12-24) is rejected, not silently priced', () => {
    expect(publicQuoteTreeShrubTierRejection('enhanced')).toMatch(/must be standard/i);
    expect(publicQuoteTreeShrubTierRejection('ENHANCED')).toMatch(/must be standard/i);
  });

  test('light (retired 2026-09-24) is rejected, not silently priced', () => {
    expect(publicQuoteTreeShrubTierRejection('light')).toMatch(/must be standard/i);
    expect(publicQuoteTreeShrubTierRejection('LIGHT')).toMatch(/must be standard/i);
  });

  test('the already-retired premium tier and any unknown value are rejected too', () => {
    expect(publicQuoteTreeShrubTierRejection('premium')).toMatch(/must be standard/i);
    expect(publicQuoteTreeShrubTierRejection('gold')).toMatch(/must be standard/i);
  });

  // codex P0 round 4: String(tier || '') used to coerce every non-string
  // type FIRST, so ['standard'] stringified into the valid string
  // 'standard' and slipped past the allowlist, while present-but-falsy
  // values (false, 0) coerced to '' and were wrongly treated as absent
  // instead of refused. Only undefined/null/blank-after-trim are absent —
  // every other type must reach the same "not sellable" 400.
  test('a non-string tier is rejected outright, never coerced into a valid string (codex P0 r4)', () => {
    expect(publicQuoteTreeShrubTierRejection(['standard'])).toMatch(/must be standard/i);
    expect(publicQuoteTreeShrubTierRejection(['light'])).toMatch(/must be standard/i);
    expect(publicQuoteTreeShrubTierRejection({ toString: () => 'standard' })).toMatch(/must be standard/i);
  });

  test('present-but-falsy values (false, 0) are rejected, not treated as absent (codex P0 r4)', () => {
    expect(publicQuoteTreeShrubTierRejection(false)).toMatch(/must be standard/i);
    expect(publicQuoteTreeShrubTierRejection(0)).toMatch(/must be standard/i);
  });

  // codex r17 P2: the rejection treats a whitespace-only tier as absent,
  // but the route forwarded the raw value and normalizeTreeShrubTier trimmed
  // it to an empty key and threw — a 500 instead of Standard.
  test('a tier the rejection treats as absent reaches the engine as absent (codex r17)', () => {
    expect(publicQuoteTreeShrubTierInput('   ')).toBeUndefined();
    expect(publicQuoteTreeShrubTierInput('')).toBeUndefined();
    expect(publicQuoteTreeShrubTierInput(null)).toBeUndefined();
    expect(publicQuoteTreeShrubTierInput(undefined)).toBeUndefined();
    expect(publicQuoteTreeShrubTierInput('standard')).toBe('standard');
    expect(publicQuoteTreeShrubTierInput(' Enhanced ')).toBe(' Enhanced ');
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(path.join(__dirname, '../routes/public-quote.js'), 'utf8');
    expect(source).toMatch(/tier: publicQuoteTreeShrubTierInput\(services\.treeShrub\.tier\)/);
    expect(() => generateEstimate({ ...BASE_PROPERTY, services: { treeShrub: { tier: '   ', access: 'easy', treeCount: 4 } } })).toThrow(/Unknown T&S tier/);
    const priced = generateEstimate({ ...BASE_PROPERTY, services: { treeShrub: { tier: publicQuoteTreeShrubTierInput('   '), access: 'easy', treeCount: 4 } } });
    const line = (priced.lineItems || []).find((l) => /tree/i.test(l.service || l.label || ''));
    expect(line?.tier).toBe('standard');
  });

  test('end-to-end: generateEstimate would otherwise price an explicit light request unchanged (why the route boundary — not the engine — must reject it)', () => {
    // The engine itself still knows how to price the grandfathered
    // customer's plan; the public route is the correct place to refuse a
    // NEW request, not the engine.
    const estimate = generateEstimate({
      ...BASE_PROPERTY,
      services: { treeShrub: { tier: 'light', access: 'easy' } },
    });
    const line = (estimate.lineItems || []).find((l) => l.service === 'tree_shrub');
    expect(line?.tier).toBe('light');
    expect(publicQuoteTreeShrubTierRejection('light')).toBeTruthy();
  });
});

describe('persisted engineResult.lineItems keeps T&S palm evidence (Codex round 5 P0 on #4789)', () => {
  // The /calculate handler persists a SLIM projection of each engine line
  // item into estimateDataObj.engineResult.lineItems (draft.estimate_data) —
  // most raw engine fields (costs, warnings, provenance…) are deliberately
  // dropped. Before this fix, palmCount/palmCountSource/palmReserveActive/
  // pricingKnobs were dropped too, so a persisted wizard draft could never
  // prove its T&S line priced its palms: treeShrubPalmCountForEstData's raw-
  // lineItems fallback (no mapped envelope on this shape) had nothing to
  // read, and pricedTreeShrubPalmCount fails closed with no evidence — the
  // palm-care bullet silently never showed on a real wizard quote that HAD
  // priced palms.
  const fs = require('fs');
  const path = require('path');
  const routeSource = fs.readFileSync(path.join(__dirname, '../routes/public-quote.js'), 'utf8');
  const { treeShrubPalmCountForEstData } = require('../routes/estimate-public');

  test('the lineItems mapping keeps palmCount, palmCountSource, palmReserveActive, and pricingKnobs for tree_shrub rows', () => {
    expect(routeSource).toMatch(
      /item\.service === 'tree_shrub' && item\.palmCount !== undefined/,
    );
    expect(routeSource).toContain('palmCountSource: item.palmCountSource');
    expect(routeSource).toContain('palmReserveActive: item.palmReserveActive');
    expect(routeSource).toContain('pricingKnobs: item.pricingKnobs');
  });

  // Mirrors exactly what that mapping produces for a REAL priceTreeShrub()
  // line item (field names/shape) — not a hand-picked subset.
  function persistedTsLineItem(overrides = {}) {
    return {
      service: 'tree_shrub',
      name: 'Tree & Shrub',
      annual: 801,
      monthly: 66.75,
      ...overrides,
    };
  }
  function persistedEstimateData(tsLineItem) {
    // engineResult sits at the TOP level of the persisted estimate_data for
    // a quote-wizard draft — no `result` envelope, no mapped tsMeta/ts rows
    // at all (this shape only exists for a wizard draft, never an
    // admin-mapped save), so treeShrubPalmCountForEstData's raw-lineItems
    // fallback is the ONLY evidence source reachable here.
    return { engineResult: { summary: {}, lineItems: [tsLineItem] } };
  }

  test('treeShrubPalmCountForEstData resolves a priced (service-line) count from the persisted shape', () => {
    const estData = persistedEstimateData(persistedTsLineItem({
      palmCount: 4,
      palmCountSource: 'service_line',
      palmReserveActive: false,
      pricingKnobs: { perPalmAnnual: 0, minutesPerPalmVisit: 0 },
    }));
    expect(treeShrubPalmCountForEstData(estData)).toBe(4);
  });

  test('treeShrubPalmCountForEstData resolves a priced (armed property) count from the persisted shape', () => {
    const estData = persistedEstimateData(persistedTsLineItem({
      palmCount: 6,
      palmCountSource: 'property',
      palmReserveActive: true,
      pricingKnobs: { perPalmAnnual: 16, minutesPerPalmVisit: 1.5 },
    }));
    expect(treeShrubPalmCountForEstData(estData)).toBe(6);
  });

  test('treeShrubPalmCountForEstData fails closed for an unpriced (unarmed property) count from the persisted shape', () => {
    const estData = persistedEstimateData(persistedTsLineItem({
      palmCount: 4,
      palmCountSource: 'property',
      palmReserveActive: false,
      pricingKnobs: { perPalmAnnual: 0, minutesPerPalmVisit: 0 },
    }));
    expect(treeShrubPalmCountForEstData(estData)).toBeNull();
  });

  test('a quote with no palms at all (fields omitted, per the mapping\'s own ?. guard) resolves to null', () => {
    const estData = persistedEstimateData(persistedTsLineItem());
    expect(treeShrubPalmCountForEstData(estData)).toBeNull();
  });
});

describe('lawnPestControl — one-time turf-pest knockdown (owner decision 2026-07-05)', () => {
  test('services.lawnPestControl produces a priced one-time pest line', () => {
    const estimate = generateEstimate({
      ...BASE_PROPERTY,
      services: { lawnPestControl: {} },
    });
    const line = (estimate.lineItems || []).find((l) => l.service === 'one_time_lawn' && l.treatmentType === 'pest');
    expect(line).toBeTruthy();
    // Persistence compacts lines to service + name — without the distinct
    // name a lawn-pest row renders as generic one_time_lawn downstream.
    expect(line.name).toBe('One-Time Lawn Pest Control Service');
    // ONE_TIME.lawn floor ($115) is the engine's owner-set minimum.
    expect(line.price).toBeGreaterThanOrEqual(115);
    expect(Number(estimate.summary?.oneTimeTotal || 0)).toBeGreaterThanOrEqual(line.price);
  });

  test('coexists with a weed-type oneTimeLawn line (separate line items)', () => {
    const estimate = generateEstimate({
      ...BASE_PROPERTY,
      services: { oneTimeLawn: { treatmentType: 'weed' }, lawnPestControl: {} },
    });
    const types = (estimate.lineItems || [])
      .filter((l) => l.service === 'one_time_lawn')
      .map((l) => l.treatmentType)
      .sort();
    expect(types).toEqual(['pest', 'weed']);
  });
});

describe('cockroach chip path — roachType reaches the engine (2026-07-05)', () => {
  test('roachType regular auto-adds the one-time Cockroach Treatment line', () => {
    // The engine deliberately does NOT raise the recurring price for roach
    // activity (the multiplicative roachModifier is zeroed) — it recovers the
    // heavier visit-1 cost via an auto-added one-time pest_initial_roach line.
    const plain = generateEstimate({
      ...BASE_PROPERTY,
      services: { pest: { frequency: 'quarterly' } },
    });
    const roach = generateEstimate({
      ...BASE_PROPERTY,
      services: { pest: { frequency: 'quarterly', roachType: 'regular' } },
    });
    expect((plain.lineItems || []).find((l) => l.service === 'pest_initial_roach')).toBeUndefined();
    const knockdown = (roach.lineItems || []).find((l) => l.service === 'pest_initial_roach');
    expect(knockdown).toBeTruthy();
    expect(knockdown.autoFiredFromRecurringPest).toBe(true);
    expect(knockdown.price).toBeGreaterThan(0);
    const oneTime = (e) => Number(e.summary?.oneTimeTotal || 0);
    expect(oneTime(roach)).toBeGreaterThanOrEqual(oneTime(plain) + knockdown.price);
  });

  test('route mapping forwards roachType (the label must never outrun the price)', () => {
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(path.join(__dirname, '../routes/public-quote.js'), 'utf8');
    expect(source).toMatch(/services\.pest\.roachType \? \{ roachType: services\.pest\.roachType \}/);
  });

  test('label uses ENGINE normalization — raw truthy junk must not label an unpriced knockdown (codex rd2)', () => {
    const { publicQuotePestLabel } = _internals;
    expect(publicQuotePestLabel({ frequency: 'quarterly', roachType: 'regular' })).toBe('Quarterly Pest Control + Cockroach Treatment Service');
    expect(publicQuotePestLabel({ frequency: 'quarterly', roachType: 'palmetto' })).toBe('Quarterly Pest Control + Cockroach Treatment Service');
    // German resolves its own configured display name (codex #3078 r3 —
    // the generic suffix mislabeled German-roach quotes).
    expect(publicQuotePestLabel({ frequency: 'quarterly', roachType: 'german' })).toBe('Quarterly Pest Control + German Cockroach Treatment');
    // The engine normalizes these to 'none' and prices NO knockdown line —
    // a raw truthiness check would still have appended the label.
    for (const junk of ['false', 'no', 'NONE', 'not-a-roach-type']) {
      expect(publicQuotePestLabel({ frequency: 'quarterly', roachType: junk })).toBe('Quarterly Pest Control');
    }
    expect(publicQuotePestLabel({ frequency: 'quarterly' })).toBe('Quarterly Pest Control');
  });
});

describe('palm-only booking link — routes to tree_shrub, not lawn_care (codex rd2, 2026-07-05)', () => {
  test('palm engine line is recurring service palm_injection (so the recurring resolver, not bookingServiceFor, decides)', () => {
    const estimate = generateEstimate({
      ...BASE_PROPERTY,
      services: { palm: { palmCount: 4, treatmentType: 'nutrition' } },
    });
    const line = (estimate.lineItems || []).find((l) => l.service === 'palm_injection');
    expect(line).toBeTruthy();
    expect(Number(line.monthlyBeforeCredits || 0)).toBeGreaterThan(0);
  });

  test('recurring booking resolver counts palm_injection toward the tree_shrub booking bucket', () => {
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(path.join(__dirname, '../routes/public-quote.js'), 'utf8');
    expect(source).toMatch(/pricedServiceKeys\.has\('palm_injection'\)/);
  });
});

describe('bed bug public mapping — engine enum keys only, never a public 500 (codex rd3, 2026-07-05)', () => {
  const { publicQuoteBedBugInput } = _internals;

  test('defaults are the chat-gate product AND valid engine keys (old residential default threw)', () => {
    expect(publicQuoteBedBugInput({})).toEqual({
      method: 'CHEMICAL', rooms: 2, severity: 'moderate', prepStatus: 'ready', occupancyType: 'singleFamily',
    });
    // Junk/label-ish values collapse to the defaults instead of reaching assertEnum.
    expect(publicQuoteBedBugInput({ occupancyType: 'residential', severity: 'bad', prepStatus: 'nope', method: 'HEAT' }))
      .toEqual({ method: 'CHEMICAL', rooms: 2, severity: 'moderate', prepStatus: 'ready', occupancyType: 'singleFamily' });
  });

  test('valid keys pass through case-insensitively', () => {
    const out = publicQuoteBedBugInput({ occupancyType: 'HOTEL', severity: 'heavy', prepStatus: 'partial', rooms: 5 });
    expect(out).toEqual({ method: 'CHEMICAL', rooms: 5, severity: 'heavy', prepStatus: 'partial', occupancyType: 'hotel' });
  });

  test('mapped default shape actually prices through the engine without throwing', () => {
    const estimate = generateEstimate({
      ...BASE_PROPERTY,
      services: { bedBug: publicQuoteBedBugInput({}) },
    });
    const line = (estimate.lineItems || []).find((l) => l.service === 'bed_bug');
    expect(line).toBeTruthy();
    expect(Number(line.price || line.total || 0)).toBeGreaterThan(0);
  });
});

describe('one-time add-ons block quote→book (codex rd3 P1 + rd4 P1s, 2026-07-05)', () => {
  const { estimateBlocksBookingHandoff, estimateBlocksSelfBookLink } = _internals;

  test('ANY mixed recurring + one-time quote blocks handoff; plain recurring does not', () => {
    const plain = generateEstimate({
      ...BASE_PROPERTY,
      services: { pest: { frequency: 'quarterly' } },
    });
    const roach = generateEstimate({
      ...BASE_PROPERTY,
      services: { pest: { frequency: 'quarterly', roachType: 'regular' } },
    });
    const lawnPestMix = generateEstimate({
      ...BASE_PROPERTY,
      services: { pest: { frequency: 'quarterly' }, lawnPestControl: {} },
    });
    expect(estimateBlocksBookingHandoff(plain)).toBe(false);
    expect(estimateBlocksBookingHandoff(roach)).toBe(true);
    expect(estimateBlocksBookingHandoff(lawnPestMix)).toBe(true);
    // Sanity: the blocker keys off the mixed shape, not a service allowlist.
    expect(Number(roach.summary.oneTimeTotal)).toBeGreaterThan(0);
    expect(Number(lawnPestMix.summary.oneTimeTotal)).toBeGreaterThan(0);
  });

  test('standalone rodent bait keeps its self-book funnel: the $99 setup share is carved out of the mixed-billing gate (codex #3591 r8)', () => {
    // Non-member rodent-only quote: the engine attaches the intrinsic $99
    // bait-station setup as a one-time line (oneTimeTotal 99) but reports
    // its share, so the gate sees NO real one-time add-on.
    const rodentOnly = generateEstimate({
      ...BASE_PROPERTY,
      services: { rodentBait: {} },
    });
    expect(rodentOnly.lineItems.some((l) => l.service === 'rodent_bait_setup' && l.price === 99)).toBe(true);
    expect(Number(rodentOnly.summary.oneTimeTotal)).toBe(99);
    expect(Number(rodentOnly.summary.rodentBaitSetupTotal)).toBe(99);
    expect(estimateBlocksBookingHandoff(rodentOnly)).toBe(false);
    expect(estimateBlocksSelfBookLink(rodentOnly)).toBe(false);
    // A REAL one-time add-on beside the rodent plan still blocks — only the
    // setup share is exempt, not the whole one-time bucket.
    const rodentPlusRoach = generateEstimate({
      ...BASE_PROPERTY,
      services: { rodentBait: {}, pest: { frequency: 'quarterly', roachType: 'regular' } },
    });
    expect(Number(rodentPlusRoach.summary.rodentBaitSetupTotal)).toBe(0); // member → waived
    expect(estimateBlocksBookingHandoff(rodentPlusRoach)).toBe(true);
    const rodentPlusWeed = generateEstimate({
      ...BASE_PROPERTY,
      services: { rodentBait: {}, oneTimeLawn: { treatmentType: 'weed' } },
    });
    expect(Number(rodentPlusWeed.summary.oneTimeTotal)).toBeGreaterThan(99);
    expect(estimateBlocksBookingHandoff(rodentPlusWeed)).toBe(true);
  });

  test('the persisted setupFeeQuote basis carries the rodent setup obligation into self-booking (codex #3591 r17 P1)', () => {
    const { setupFeeQuoteBasisForEstimate } = _internals;
    const rodentOnly = generateEstimate({ ...BASE_PROPERTY, services: { rodentBait: {} } });
    expect(setupFeeQuoteBasisForEstimate(rodentOnly)).toEqual({ qualifies: true, kind: 'rodent_bait_setup', amount: 99 });
    const pestOnly = generateEstimate({ ...BASE_PROPERTY, services: { pest: { frequency: 'quarterly' } } });
    expect(setupFeeQuoteBasisForEstimate(pestOnly)).toEqual({ qualifies: true, kind: 'waveguard_membership', amount: 99 });
    // pest + rodent: no membership-fee solo mix, and rodent's setup is waived by pest.
    const pestRodent = generateEstimate({ ...BASE_PROPERTY, services: { pest: { frequency: 'quarterly' }, rodentBait: {} } });
    expect(setupFeeQuoteBasisForEstimate(pestRodent)).toEqual({ qualifies: false, kind: null, amount: 0 });
    expect(setupFeeQuoteBasisForEstimate(rodentOnly, { commercialDetected: true })).toEqual({ qualifies: false, kind: null, amount: 0 });
  });

  test('a ZERO rodent-setup decision strips the engine row + its one-time share from the draft, and the frozen resolver honors it (codex #3591 r26 P1)', () => {
    const { stripWaivedRodentSetupFromDraft } = _internals;
    const draft = {
      oneTimeTotal: 99,
      engineResult: {
        summary: { oneTimeTotal: 99, rodentBaitSetupTotal: 99, year1Total: 455 },
        lineItems: [{ service: 'rodent_bait', annual: 356 }, { service: 'rodent_bait_setup', price: 99 }],
      },
      setupFeeQuote: { amount: 0, waived: 'fee_already_queued', kind: 'rodent_bait_setup' },
    };
    expect(stripWaivedRodentSetupFromDraft(draft)).toBe(99);
    expect(draft.engineResult.lineItems.map((l) => l.service)).toEqual(['rodent_bait']);
    expect(draft.oneTimeTotal).toBe(0);
    expect(draft.engineResult.summary).toEqual({ oneTimeTotal: 0, rodentBaitSetupTotal: 0, year1Total: 356 });
    const { frozenRodentBaitSetupAmount } = require('../services/estimate-converter');
    // Belt: a draft that still carries the row but persisted the zero decision bills nothing.
    expect(frozenRodentBaitSetupAmount({
      engineResult: { lineItems: [{ service: 'rodent_bait_setup', price: 99 }] },
      setupFeeQuote: { amount: 0, waived: 'fee_already_queued', kind: 'rodent_bait_setup' },
    })).toBe(0);
    // The membership fee's zero waiver never suppresses a rodent setup line.
    expect(frozenRodentBaitSetupAmount({
      engineResult: { lineItems: [{ service: 'rodent_bait_setup', price: 99 }] },
      setupFeeQuote: { amount: 0, waived: 'existing_member', kind: 'waveguard_membership' },
    })).toBe(99);
  });

  test('the account-level member waiver applies to the membership fee only; a rodent-only member still owes the rodent setup (codex #3591 r18 P1)', () => {
    const { resolveSetupFeeQuoteDecision } = _internals;
    const membership = { qualifies: true, kind: 'waveguard_membership', amount: 99 };
    const rodent = { qualifies: true, kind: 'rodent_bait_setup', amount: 99 };
    expect(resolveSetupFeeQuoteDecision(membership, { activeMember: true })).toEqual({ amount: 0, waived: 'existing_member', kind: 'waveguard_membership' });
    expect(resolveSetupFeeQuoteDecision(rodent, { activeMember: true })).toEqual({ amount: 99, kind: 'rodent_bait_setup' });
    // A queued claim elsewhere on the account waives the MEMBERSHIP fee, but
    // the per-series rodent setup only when the claim was booked from THIS
    // draft (codex #3591 r64 P1) — a second rodent program for another
    // property never rides the first series' in-flight stamp.
    expect(resolveSetupFeeQuoteDecision(membership, { feeAlreadyQueued: true })).toEqual({ amount: 0, waived: 'fee_already_queued', kind: 'waveguard_membership' });
    expect(resolveSetupFeeQuoteDecision(rodent, { feeAlreadyQueued: true })).toEqual({ amount: 99, kind: 'rodent_bait_setup' });
    expect(resolveSetupFeeQuoteDecision(rodent, { feeAlreadyQueued: true, queuedForThisDraft: true })).toEqual({ amount: 0, waived: 'fee_already_queued', kind: 'rodent_bait_setup' });
    expect(resolveSetupFeeQuoteDecision(rodent, {})).toEqual({ amount: 99, kind: 'rodent_bait_setup' });
  });

  // GATE_RETURNING_SETUP_FEE_GAP (owner 2026-11-24): the website quote freezes the same answer the staff save
  // stores, so self-booking (it reads the frozen amount) queues no fee. Regressions: the wizard still discloses
  // $99 to a customer back inside the window, the rule reaches the rodent setup, or the frozen quote (it belongs
  // to whoever typed the matching phone) carries a visit date.
  test('the returning-customer rule freezes a zero membership fee, names its reason and no dates', () => {
    const { resolveSetupFeeQuoteDecision } = _internals;
    const Returning = require('../services/returning-setup-fee-waiver');
    const membership = { qualifies: true, kind: 'waveguard_membership', amount: 99 };
    const rodent = { qualifies: true, kind: 'rodent_bait_setup', amount: 99 };
    expect(resolveSetupFeeQuoteDecision(membership, { returningWaives: true })).toEqual({ amount: 0, waived: 'returning_customer', kind: 'waveguard_membership' });
    expect(resolveSetupFeeQuoteDecision(rodent, { returningWaives: true })).toEqual({ amount: 99, kind: 'rodent_bait_setup' });
    expect(resolveSetupFeeQuoteDecision(membership, { activeMember: true, returningWaives: true }).waived).toBe('existing_member');
    // The rule decides on the wizard's own raw engine lines (monthly > 0), the lines its fee basis reads.
    const lines = (services) => generateEstimate({ ...BASE_PROPERTY, services }).lineItems
      .filter((item) => Number(item?.monthlyAfterDiscount ?? item?.monthly) > 0);
    const history = { todayKey: '2026-11-24', lastByFamily: { pest_control: { lastVisitKey: '2026-08-21', cycleDays: 91 } } };
    expect(Returning.decideReturningSetupFeeWaiverForPlan(lines({ pest: { frequency: 'quarterly' } }), history))
      .toEqual(expect.objectContaining({ family: 'pest_control', gapDays: 95, windowDays: 121 }));
    expect(Returning.decideReturningSetupFeeWaiverForPlan(lines({ pest: { frequency: 'quarterly' }, mosquito: {} }), history)).toBeNull();
    // The decision runs inside the draft write's transaction, with the matched customer, on the quote's own lines (source contract).
    const publicQuote = require('fs').readFileSync(require('path').join(__dirname, '..', 'routes', 'public-quote.js'), 'utf8');
    expect(publicQuote).toMatch(/resolveSetupFeeQuoteWithReturningRule\(\s+setupFeeBasis,\s+\{ activeMember, feeAlreadyQueued, queuedForThisDraft \},\s+\{ q, customerId, recurringLines: recurringQuoteLines\(estimate\), address: quoteFullAddress \},/);
  });

  // The rule is the last reason, asked only about a membership fee still owed. Regressions: a failed history read
  // turns a member's or a queued fee's waiver back into a $99 quote, the history is read for a fee already waived,
  // or a failed read waives.
  describe('the returning-customer rule on the website quote (GATE_RETURNING_SETUP_FEE_GAP)', () => {
    afterEach(() => { delete process.env.GATE_RETURNING_SETUP_FEE_GAP; jest.restoreAllMocks(); });
    const Returning = require('../services/returning-setup-fee-waiver');
    const { resolveSetupFeeQuoteWithReturningRule } = _internals;
    const membership = { qualifies: true, kind: 'waveguard_membership', amount: 99 };
    const rodent = { qualifies: true, kind: 'rodent_bait_setup', amount: 99 };
    const recurringLines = generateEstimate({ ...BASE_PROPERTY, services: { pest: { frequency: 'quarterly' } } }).lineItems
      .filter((item) => Number(item?.monthlyAfterDiscount ?? item?.monthly) > 0);
    const failingRead = () => ({ transaction: jest.fn(async () => { throw new Error('db down'); }) });
    const decide = (basis, facts, q) => resolveSetupFeeQuoteWithReturningRule(basis, facts, { q, customerId: 'cust-back', recurringLines });

    test('a member\'s and a queued fee\'s waiver stand when the history read fails, and the history is never read for them', async () => {
      process.env.GATE_RETURNING_SETUP_FEE_GAP = 'true';
      for (const [facts, waived] of [[{ activeMember: true }, 'existing_member'], [{ feeAlreadyQueued: true }, 'fee_already_queued']]) {
        const q = failingRead();
        await expect(decide(membership, facts, q)).resolves.toEqual({ amount: 0, waived, kind: 'waveguard_membership' });
        expect(q.transaction).not.toHaveBeenCalled();
      }
      // The rodent setup is never the rule's: no history read for it either.
      const q = failingRead();
      await expect(decide(rodent, {}, q)).resolves.toEqual({ amount: 99, kind: 'rodent_bait_setup' });
      expect(q.transaction).not.toHaveBeenCalled();
    });

    test('a fee still owed keeps its amount when the history read fails, and is waived when the history shows a visit inside the window', async () => {
      process.env.GATE_RETURNING_SETUP_FEE_GAP = 'true';
      const q = failingRead();
      await expect(decide(membership, {}, q)).resolves.toEqual({ amount: 99, kind: 'waveguard_membership' });
      expect(q.transaction).toHaveBeenCalledTimes(1);
      // The savepoint read answers the customer's history: a quarterly pest visit 95 days back (window 121).
      const history = { todayKey: '2026-11-24', lastByFamily: { pest_control: { lastVisitKey: '2026-08-21', cycleDays: 91 } } };
      await expect(decide(membership, {}, { transaction: async () => history }))
        .resolves.toEqual({ amount: 0, waived: Returning.FROZEN_WAIVED_REASON, kind: 'waveguard_membership' });
      // A visit outside the window keeps the fee.
      const old = { todayKey: '2026-11-24', lastByFamily: { pest_control: { lastVisitKey: '2026-07-01', cycleDays: 91 } } };
      await expect(decide(membership, {}, { transaction: async () => old })).resolves.toEqual({ amount: 99, kind: 'waveguard_membership' });
    });

    test('gate off: no history read and the fee stays', async () => {
      const q = failingRead();
      await expect(decide(membership, {}, q)).resolves.toEqual({ amount: 99, kind: 'waveguard_membership' });
      expect(q.transaction).not.toHaveBeenCalled();
    });
  });

  test('the queued-claim probes carry draft provenance for the rodent kind (source contracts, codex #3591 r64 P1)', () => {
    const fs = require('fs');
    const path = require('path');
    const publicQuote = fs.readFileSync(path.join(__dirname, '..', 'routes', 'public-quote.js'), 'utf8');
    // The draft-provenance probe is its OWN query, never a comparison against
    // one arbitrary account-wide `.first()` (codex #3591 r65 P1).
    expect(publicQuote).toMatch(/const consumableClaimProbe = \(\) => q\('scheduled_services as claim'\)/);
    expect(publicQuote).toMatch(/feeAlreadyQueued = !!\(await consumableClaimProbe\(\)\.first\('claim\.id'\)\);/);
    expect(publicQuote).toMatch(/queuedForThisDraft = !!draftEstimateId\s+&& !!\(await consumableClaimProbe\(\)\.where\('claim\.source_estimate_id', draftEstimateId\)\.first\('claim\.id'\)\);/);
    expect(publicQuote).toMatch(/decideSetupFeeQuote\(q, existingEst \? existingEst\.id : null\)/);
    const booking = fs.readFileSync(path.join(__dirname, '..', 'routes', 'booking.js'), 'utf8');
    expect(booking).toMatch(/\.modify\(\(qb\) => \{ if \(rodentSetupQuote\) qb\.where\('claim\.source_estimate_id', freshPricingEst\.id\); \}\)/);
  });

  test('bed bug quotes never get a self-book link (generic 60-min pest slot undersizes a multi-visit treatment)', () => {
    const bedBug = generateEstimate({
      ...BASE_PROPERTY,
      services: { bedBug: _internals.publicQuoteBedBugInput({}) },
    });
    expect(estimateBlocksBookingHandoff(bedBug)).toBe(false); // one-time-only, no recurring
    expect(estimateBlocksSelfBookLink(bedBug)).toBe(true);
    // One-time-only NON-bed-bug quotes still self-book.
    const weed = generateEstimate({
      ...BASE_PROPERTY,
      services: { oneTimeLawn: { treatmentType: 'weed' } },
    });
    expect(estimateBlocksSelfBookLink(weed)).toBe(false);
    // Palm-only recurring still self-books (rides tree_shrub with its label).
    const palm = generateEstimate({
      ...BASE_PROPERTY,
      services: { palm: { palmCount: 4, treatmentType: 'nutrition' } },
    });
    expect(estimateBlocksSelfBookLink(palm)).toBe(false);
  });

  test('mint rides the built link; confirm re-checks the stored shape at gate AND pricing', () => {
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(path.join(__dirname, '../routes/public-quote.js'), 'utf8');
    // The handoff token mints for every self-bookable shape (it is the
    // customers-only gate pass — estimator leads must carry it into
    // /booking/confirm or the gate walls them out of their own funnel).
    // The response exposes id+token exactly when the self-book link was
    // BUILT — a token without a sanctioned link would let the astro CTA's
    // deploy-skew fallback resurrect a misrouted hand-built URL.
    expect(source).toMatch(/!quoteRequired && !commercialDetected && !estimateBlocksSelfBookLink\(estimate\)/);
    expect(source).toMatch(/if \(draftEstimateId && bookingUrl\) \{/);
    expect(source).toMatch(/if \(draftEstimateId\) \{\s*\n\s*const \{ mintEstimateHandoffToken \}/);
    expect(source).toMatch(/response\.booking_url = bookingUrl/);
    // Every self-book link carries the lead trigger: non-pest/one-time
    // bookings seed no quarterly series, so /confirm's lead→won conversion
    // (`followUpRows.length > 0 || lead_id`) needs the param (Codex r2).
    expect(source).toMatch(/bookingParams\.set\('lead', lead\.id\)/);
    // Recurring programs beyond pest/lawn/tree route to their own funnel
    // services; unmapped recurring shapes withhold the link instead of
    // falling through to Lawn Care (Codex r2).
    expect(source).toMatch(/wantsMosquito/);
    expect(source).toMatch(/wantsTermite/);
    expect(source).toMatch(/wantsRodent/);
    expect(source).toMatch(/bookingServiceId = null/);
    // Mint-time no longer runs the priceability predicate — the stored
    // draft's CURRENT shape is re-checked confirm-side (the wizard refreshes
    // drafts in place) by ONE shared predicate at BOTH the customers-only
    // gate pass and the pay-at-visit pricing site.
    expect(source).not.toMatch(/handoffPriceable/);
    const bookingSource = fs.readFileSync(path.join(__dirname, '../routes/booking.js'), 'utf8');
    expect((bookingSource.match(/wizardDraftSelfServeBookable/g) || []).length).toBeGreaterThanOrEqual(2);
    // Recovery-rebuilt / older handoff links carry no ?lead= — /confirm
    // derives the conversion trigger from the VERIFIED handoff estimate's
    // stored lead_id, so non-pest/one-time bookings still convert the quote
    // lead (trigger only; conversion stays customer-keyed, Codex r3).
    expect(bookingSource).toMatch(/handoffEstimate\?\.source === 'quote_wizard' && handoffEstimate\?\.estimate_data\?\.lead_id/);
    // The confirm-side predicate mirrors the funnel mappability of this
    // file's bookingServiceId branches (stale unmapped-recurring tokens must
    // not gate-pass a link the mint would withhold).
    const payAtVisitSource = fs.readFileSync(path.join(__dirname, '../services/booking-pay-at-visit.js'), 'utf8');
    expect(payAtVisitSource).toMatch(/RECURRING_FUNNEL_MAPPABLE_SERVICES/);
    // Palm-only recurring bookings carry their quoted label into /book.
    expect(source).toMatch(/recurringServiceLabelParam = bookingServiceLabel/);
    expect(source).toMatch(/bookingParams\.set\('service_label', recurringServiceLabelParam\)/);
  });
});

describe('unitOnMultiUnitParcelForcesSiteQuote — unit address on a multi-unit parcel', () => {
  const { unitOnMultiUnitParcelForcesSiteQuote } = _internals;

  test('unit line + multi-unit parcel forces the site-confirmed manual quote (Unit 408 regression)', () => {
    expect(unitOnMultiUnitParcelForcesSiteQuote(
      { line2: 'Unit 408' },
      { unitCount: 32, homeSqFt: 40704, isCommercial: true },
    )).toBe(true);
  });

  test('unit line with no enrichment (or single-unit parcel) prices normally', () => {
    expect(unitOnMultiUnitParcelForcesSiteQuote({ line2: 'Unit 4' }, {})).toBe(false);
    expect(unitOnMultiUnitParcelForcesSiteQuote({ line2: 'Apt B' }, { unitCount: 1 })).toBe(false);
    expect(unitOnMultiUnitParcelForcesSiteQuote({ line2: '  ' }, { unitCount: 32 })).toBe(false);
  });

  test('multi-unit parcel WITHOUT a unit line is a whole-building request and prices normally (#2721)', () => {
    expect(unitOnMultiUnitParcelForcesSiteQuote({ line2: null }, { unitCount: 32 })).toBe(false);
    expect(unitOnMultiUnitParcelForcesSiteQuote({}, { unitCount: 32 })).toBe(false);
    expect(unitOnMultiUnitParcelForcesSiteQuote({ line1: '123 Main St', line2: '' }, { unitCount: 32 })).toBe(false);
  });

  test('an INLINE unit in line1 (free-form input, no dedicated unit field) still forces the site quote', () => {
    expect(unitOnMultiUnitParcelForcesSiteQuote({ line1: '123 Main St Apt 4', line2: '' }, { unitCount: 12 })).toBe(true);
    expect(unitOnMultiUnitParcelForcesSiteQuote({ line1: '204 3rd Street West Unit 408' }, { unitCount: 32 })).toBe(true);
  });

  test('a residential-classified duplex (shaped unitCount 1, parcel residentialUnits 2) still forces the site quote', () => {
    // detectCategory now classifies county-attested ≤4-unit parcels
    // residential, but the enrichment still describes the WHOLE building —
    // the county's attested count rides in parcel.residentialUnits and a
    // unit-suffixed lead must site-quote, not price off both units' sqft.
    expect(unitOnMultiUnitParcelForcesSiteQuote(
      { line2: 'Unit B' },
      { unitCount: 1, isCommercial: false, parcel: { residentialUnits: 2 } },
    )).toBe(true);
    // Whole-building duplex request (no unit line) still prices normally.
    expect(unitOnMultiUnitParcelForcesSiteQuote(
      {},
      { unitCount: 1, parcel: { residentialUnits: 2 } },
    )).toBe(false);
    // Single-family parcel with the attested count of 1 is unaffected.
    expect(unitOnMultiUnitParcelForcesSiteQuote(
      { line2: 'Unit 1' },
      { unitCount: 1, parcel: { residentialUnits: 1 } },
    )).toBe(false);
  });
});

/**
 * Per-service breakdown (2026-08-01): the public quote widget led with a
 * combined "$X/mo" headline because a multi-service quote has no single
 * per-application price. The unit rule applies there exactly as it does on
 * the estimate page, so the response now carries one entry per recurring
 * service and the widget quotes each the way it bills.
 */
describe('derivePerApplicationBreakdown', () => {
  const { derivePerApplicationBreakdown } = _internals;

  test('multi-service quote yields one per-application entry per recurring service', () => {
    const estimate = generateEstimate({
      ...BASE_PROPERTY,
      services: {
        pest: { frequency: 'quarterly' },
        lawn: { track: 'st_augustine', tier: 'enhanced' },
      },
    });
    // derivePerApplication deliberately refuses this shape...
    expect(derivePerApplication(estimate)).toBeNull();
    // ...but every line is individually expressible.
    const lines = derivePerApplicationBreakdown(estimate);
    expect(lines).not.toBeNull();
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(typeof line.label).toBe('string');
      expect(line.label.length).toBeGreaterThan(0);
      expect(line.per_application).toBeGreaterThan(0);
      expect(line.visits_per_year).toBeGreaterThan(0);
    }
    // The entries reconcile with the engine's recurring annual (cent rounding
    // aside, one cent per line per visit at worst).
    const annual = Number(estimate.summary.recurringAnnualAfterDiscount);
    const summed = lines.reduce((acc, l) => acc + l.per_application * l.visits_per_year, 0);
    // One CENT of rounding per application at worst (codex #3124 r2: the
    // visit count alone allowed a whole dollar per application).
    const tolerance = lines.reduce((acc, l) => acc + l.visits_per_year, 0) / 100;
    expect(Math.abs(summed - annual)).toBeLessThanOrEqual(tolerance);
  });

  test('single-service quote agrees with derivePerApplication', () => {
    const estimate = generateEstimate({
      ...BASE_PROPERTY,
      services: { pest: { frequency: 'quarterly' } },
    });
    const single = derivePerApplication(estimate);
    const lines = derivePerApplicationBreakdown(estimate);
    expect(lines).toHaveLength(1);
    expect(lines[0].per_application).toBe(single.amount);
    expect(lines[0].visits_per_year).toBe(single.visitsPerYear);
  });

  // All-or-nothing: a partial breakdown would show two of three charged
  // services and read as the whole plan.
  test('returns null when ANY recurring line cannot be expressed per application', () => {
    const estimate = {
      lineItems: [
        { service: 'pest', name: 'Pest Control', monthly: 39, perApp: 117, visitsPerYear: 4 },
        { service: 'mosquito', name: 'Mosquito', monthly: 54 },
      ],
    };
    expect(derivePerApplicationBreakdown(estimate)).toBeNull();
  });

  test('returns null when a line has no label to show', () => {
    const estimate = {
      lineItems: [{ monthly: 39, perApp: 117, visitsPerYear: 4 }],
    };
    expect(derivePerApplicationBreakdown(estimate)).toBeNull();
  });

  // Codex #3124 r1: raw engine rows carry a service KEY and no name, so the
  // key must resolve to server-owned copy — never echo 'pest_control'.
  test('resolves customer-facing labels from the engine service key', () => {
    const estimate = generateEstimate({
      ...BASE_PROPERTY,
      services: {
        pest: { frequency: 'quarterly' },
        lawn: { track: 'st_augustine', tier: 'enhanced' },
      },
    });
    const labels = derivePerApplicationBreakdown(estimate).map((l) => l.label);
    expect(labels).toEqual(expect.arrayContaining(['Pest Control', 'Lawn Care']));
    for (const label of labels) expect(label).not.toMatch(/_/);
  });

  test('drops the breakdown for an unrecognized service key rather than leaking it', () => {
    const estimate = {
      lineItems: [{ service: 'some_new_engine_key', monthly: 39, perApp: 117, visitsPerYear: 4 }],
    };
    expect(derivePerApplicationBreakdown(estimate)).toBeNull();
  });

  // Codex #3124 r2 (superseding r1): rodent bait is BILLED MONTHLY — its
  // four visits are an operational cadence, not a billing unit
  // (service-pricing.js: "quarterly visits (4/yr) — billed monthly to
  // customer"), and it deliberately emits no perApp/perVisit. Deriving
  // annual÷visits told the widget the customer pays "$147 per application"
  // when they pay $49/mo.
  test('excludes monthly-billed rodent bait rather than inventing a per-application price', () => {
    const rodentOnly = {
      lineItems: [{ service: 'rodent_bait', monthly: 49, annual: 588, visitsPerYear: 4 }],
    };
    expect(derivePerApplicationBreakdown(rodentOnly)).toBeNull();
    expect(derivePerApplication(rodentOnly)).toBeNull();
    // All-or-nothing: a bundle containing rodent drops the whole breakdown
    // instead of presenting a partial plan.
    const bundle = {
      lineItems: [
        { service: 'pest_control', name: 'Pest Control', monthly: 39, perApp: 117, visitsPerYear: 4 },
        { service: 'rodent_bait', monthly: 49, annual: 588, visitsPerYear: 4 },
      ],
    };
    expect(derivePerApplicationBreakdown(bundle)).toBeNull();
  });

  // Codex #3124 r4: RESIDENTIAL termite bait bills per application (owner
  // 2026-07-20) and the engine emits the explicit pair — the r2 blacklist
  // over-reached and stripped it. Shape is the real generateEstimate output.
  test('derives residential termite bait — it bills per application, unlike rodent bait', () => {
    const termiteOnly = {
      lineItems: [{ service: 'termite_bait', monthly: 24, perApp: 72, visitsPerYear: 4, annual: 288 }],
    };
    const lines = derivePerApplicationBreakdown(termiteOnly);
    expect(lines).toHaveLength(1);
    expect(lines[0].label).toBe('Termite Bait Monitoring');
    expect(lines[0].per_application).toBe(72); // 288 / 4
    expect(lines[0].visits_per_year).toBe(4);
    expect(derivePerApplication(termiteOnly)).toEqual({ amount: 72, visitsPerYear: 4 });
    // And the bundle keeps its full breakdown instead of collapsing.
    const bundle = {
      lineItems: [
        { service: 'pest_control', name: 'Pest Control', monthly: 33.9, perApp: 113, visitsPerYear: 4, annualAfterDiscount: 406.8 },
        { service: 'termite_bait', monthly: 21.6, perApp: 72, visitsPerYear: 4, annualAfterDiscount: 259.2 },
      ],
    };
    expect(derivePerApplicationBreakdown(bundle)).toHaveLength(2);
  });

  // Commercial keeps billing monthly and is exempt from the unit rule, even
  // though its engine rows do carry perApp/perVisit.
  test('excludes commercial termite bait despite its explicit per-application signal', () => {
    const commercial = {
      lineItems: [{ service: 'commercial_termite_bait', monthly: 75, perApp: 225, perVisit: 225, visitsPerYear: 4, annual: 900 }],
    };
    expect(derivePerApplicationBreakdown(commercial)).toBeNull();
    expect(derivePerApplication(commercial)).toBeNull();
  });

  test('a line with cadence but no explicit per-application signal is excluded', () => {
    // Absence of perApp/perVisit is the design signal for monthly-billed
    // shapes — annual÷visits must not stand on its own.
    const estimate = {
      lineItems: [{ service: 'some_station_service', name: 'Stations', monthly: 30, annual: 360, visitsPerYear: 4 }],
    };
    expect(derivePerApplicationBreakdown(estimate)).toBeNull();
  });

  // Palm-injection rows carry appsPerYear + perVisit and no name — the real
  // engine shape (codex #3124 r2); an unrecognized cadence field dropped both
  // palm-only quotes and every bundle containing palm.
  test('derives palm injection from appsPerYear and labels it', () => {
    const estimate = {
      lineItems: [{ service: 'palm_injection', monthly: 166.67, perVisit: 500, appsPerYear: 4, annual: 2000 }],
    };
    const lines = derivePerApplicationBreakdown(estimate);
    expect(lines).toHaveLength(1);
    expect(lines[0].label).toBe('Palm Tree Injections');
    expect(lines[0].per_application).toBe(500); // 2000 / 4
    expect(lines[0].visits_per_year).toBe(4);
    expect(derivePerApplication(estimate)).toEqual({ amount: 500, visitsPerYear: 4 });
  });

  test('one-time-only and empty estimates return null', () => {
    expect(derivePerApplicationBreakdown({ lineItems: [{ service: 'bed_bug', price: 850 }] })).toBeNull();
    expect(derivePerApplicationBreakdown({ lineItems: [] })).toBeNull();
    expect(derivePerApplicationBreakdown(null)).toBeNull();
  });
});
