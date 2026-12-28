'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const featureGates = require('../config/feature-gates');
const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { priceFoamDrill, priceRecurringFoam, priceTrenching } = require('../services/pricing-engine/service-pricing');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { termiticideReplayOverrides, applyUnchangedRevisionPricingKnobs } = require('../services/estimate-tree-shrub-knob-replay');
const { resolveOneTimeServiceCopy } = require('../services/estimate-one-time-copy');
const { preservedOneTimeAddOnRowsFromBreakdown } = require('../routes/estimate-public');
const {
  isTermiteTreatmentEstimate,
  isWdoInspectionEstimate,
  notifyPositiveWdoFindingIfNeeded,
} = require('../services/wdo-positive-finding-alert');
const {
  STALE_DRAFT_PREFIX,
  HOT_UNFOLLOWED_PREFIX,
  isExcludedTestCustomer,
  isTermiteOrWdoEstimate,
  isHighValueOrMultiServiceEstimate,
  hasFollowUpContact,
  runTermiteQuoteRescueSweep,
} = require('../services/termite-quote-rescue-alerts');
const { composeAdminAlert } = require('../services/admin-alert-compose');
const { classify } = require('../services/admin-alert-relevance');

const BASE = {
  homeSqFt: 2000,
  stories: 1,
  lotSqFt: 10000,
  propertyType: 'Single Family',
  urgency: 'NONE',
  isAfterHours: false,
  isRecurringCustomer: false,
};

const ORIG_ADAM_PHONE = process.env.ADAM_PHONE;

afterEach(() => {
  delete process.env.GATE_FOAM_SPOT_FLOOR_225;
  delete process.env.GATE_TERMITE_TREATMENT_RENEWAL_249;
  if (ORIG_ADAM_PHONE === undefined) delete process.env.ADAM_PHONE;
  else process.env.ADAM_PHONE = ORIG_ADAM_PHONE;
});

describe('Termite PR B dark gates: Spot Foam $225 floor & $249/yr opt-in renewal', () => {
  test('both gates are dark (false) by default, off by strict === "true", and surfaced via lawnV2FeatureFlags only when live', () => {
    expect(featureGates.foamSpotFloor225Live()).toBe(false);
    expect(featureGates.termiteTreatmentRenewal249Live()).toBe(false);
    expect(featureGates.lawnV2FeatureFlags().foamSpotFloor225).toBeUndefined();
    expect(featureGates.lawnV2FeatureFlags().termiteTreatmentRenewal249).toBeUndefined();
    process.env.GATE_FOAM_SPOT_FLOOR_225 = '1';
    process.env.GATE_TERMITE_TREATMENT_RENEWAL_249 = 'yes';
    expect(featureGates.foamSpotFloor225Live()).toBe(false);
    expect(featureGates.termiteTreatmentRenewal249Live()).toBe(false);
    process.env.GATE_FOAM_SPOT_FLOOR_225 = 'true';
    process.env.GATE_TERMITE_TREATMENT_RENEWAL_249 = 'true';
    expect(featureGates.lawnV2FeatureFlags()).toMatchObject({
      foamSpotFloor225: true,
      termiteTreatmentRenewal249: true,
    });
  });

  test('GATE_FOAM_SPOT_FLOOR_225 applies $225 floor to one-time Spot Foam only, keeps recurring untouched, and pins replay', () => {
    const offFoam = priceFoamDrill(5);
    expect(offFoam.price).toBe(182);
    expect(offFoam.pricingKnobs.floor).toBe(0);

    process.env.GATE_FOAM_SPOT_FLOOR_225 = 'true';
    const preGateSaved = { result: mapV1ToLegacyShape(generateEstimate({ ...BASE, services: { foam: { points: 5 } }, foamPricingKnobs: offFoam.pricingKnobs }), 2000) };
    const replayedPreGate = generateEstimate({
      ...BASE,
      services: { foam: { points: 5 } },
      ...termiticideReplayOverrides(preGateSaved),
    });
    expect(replayedPreGate.lineItems.find((i) => i.service === 'foam_drill').price).toBe(182);

    const onFoam5 = priceFoamDrill(5);
    const onFoam10 = priceFoamDrill(10);
    const onRec5 = priceRecurringFoam(5, { cadence: 'quarterly' });
    expect(onFoam5.price).toBe(225);
    expect(onFoam5.pricingKnobs.floor).toBe(225);
    expect(onFoam10.price).toBe(308);
    expect(onRec5.oneTimePerVisit).toBe(182);
    expect(onRec5.perVisit).toBe(164);
    expect(onRec5.annual).toBe(656);

    const gatedSaved = { result: mapV1ToLegacyShape(generateEstimate({ ...BASE, services: { foam: { points: 5 } } }), 2000) };
    delete process.env.GATE_FOAM_SPOT_FLOOR_225;
    const replayedGated = generateEstimate({
      ...BASE,
      services: { foam: { points: 5 } },
      ...termiticideReplayOverrides(gatedSaved),
    });
    expect(replayedGated.lineItems.find((i) => i.service === 'foam_drill').price).toBe(225);

    // Legacy saved $182 Spot Foam row with NO pricingKnobs retains $182 on BOTH public replay AND staff revision when gate is ON
    process.env.GATE_FOAM_SPOT_FLOOR_225 = 'true';
    const legacyUnstampedFoam = {
      result: { oneTime: { items: [{ service: 'foam_drill', name: 'Termite Foam Service', points: 5, price: 182 }] } },
    };
    const replayedLegacyFoam = generateEstimate({
      ...BASE,
      services: { foam: { points: 5 } },
      ...termiticideReplayOverrides(legacyUnstampedFoam),
    });
    expect(replayedLegacyFoam.lineItems.find((i) => i.service === 'foam_drill').price).toBe(182);

    const staffRevisionInput = applyUnchangedRevisionPricingKnobs(
      { ...BASE, services: { foam: { points: 5 }, pestControl: { selected: true } } },
      legacyUnstampedFoam,
      { status: 'sent', pricing_authority: 'SERVER' },
    );
    const revisedLegacyFoam = generateEstimate(staffRevisionInput);
    expect(revisedLegacyFoam.lineItems.find((i) => i.service === 'foam_drill').price).toBe(182);
  });

  test('GATE_TERMITE_TREATMENT_RENEWAL_249 exposes opt-in $249/yr renewal on Trenching & Bora-Care without inflating totals and pins replay', () => {
    const offEst = generateEstimate({
      ...BASE,
      services: {
        trenching: { perimeterLF: 120, dirtLF: 100, concreteLF: 20, productKey: 'taurus_sc', labelConfirmed: true },
        boraCare: { atticSqFt: 1500 },
      },
    });
    const offTrench = offEst.lineItems.find((i) => i.service === 'trenching');
    const offBc = offEst.lineItems.find((i) => i.service === 'bora_care');
    expect(offTrench.renewal).toBe(325);
    expect(offTrench.annualRenewalOffer).toBeNull();
    expect(offBc.annualRenewalOffer).toBeNull();

    process.env.GATE_TERMITE_TREATMENT_RENEWAL_249 = 'true';
    const onEst = generateEstimate({
      ...BASE,
      services: {
        trenching: { perimeterLF: 120, dirtLF: 100, concreteLF: 20, productKey: 'taurus_sc', labelConfirmed: true },
        boraCare: { atticSqFt: 1500 },
      },
    });
    const onTrench = onEst.lineItems.find((i) => i.service === 'trenching');
    const onBc = onEst.lineItems.find((i) => i.service === 'bora_care');
    expect(onTrench.price).toBe(offTrench.price);
    expect(onBc.price).toBe(offBc.price);
    expect(onEst.summary.oneTimeTotal).toBe(offEst.summary.oneTimeTotal);
    expect(onEst.summary.recurringAnnualAfterDiscount).toBe(0);
    expect(onEst.summary.recurringMonthlyAfterDiscount).toBe(0);
    const onMapped = mapV1ToLegacyShape(onEst, 2000);
    expect(onMapped.recurring.annualTotal).toBe(0);
    expect(onMapped.recurring.monthlyTotal).toBe(0);
    expect(onMapped.oneTime.total).toBe(offEst.summary.oneTimeTotal);
    expect(onTrench.renewal).toBe(249);
    expect(onTrench.annualRenewalOffer).toMatchObject({
      available: true,
      optIn: true,
      includedInTotal: false,
      annualPrice: 249,
      type: 'retreatment_only',
    });
    expect(onBc.annualRenewalOffer).toMatchObject({
      available: true,
      optIn: true,
      includedInTotal: false,
      annualPrice: 249,
      type: 'retreatment_only',
    });

    const preGateMapped = mapV1ToLegacyShape(offEst, 2000);
    const replayedPreGate = generateEstimate({
      ...BASE,
      services: {
        trenching: { perimeterLF: 120, dirtLF: 100, concreteLF: 20, productKey: 'taurus_sc', labelConfirmed: true },
        boraCare: { atticSqFt: 1500 },
      },
      ...termiticideReplayOverrides({ result: preGateMapped }),
    });
    expect(replayedPreGate.lineItems.find((i) => i.service === 'trenching').annualRenewalOffer).toBeNull();
    expect(replayedPreGate.lineItems.find((i) => i.service === 'trenching').renewal).toBe(325);
    expect(replayedPreGate.lineItems.find((i) => i.service === 'bora_care').annualRenewalOffer).toBeNull();

    const gatedMapped = mapV1ToLegacyShape(onEst, 2000);
    delete process.env.GATE_TERMITE_TREATMENT_RENEWAL_249;
    const replayedGated = generateEstimate({
      ...BASE,
      services: {
        trenching: { perimeterLF: 120, dirtLF: 100, concreteLF: 20, productKey: 'taurus_sc', labelConfirmed: true },
        boraCare: { atticSqFt: 1500 },
      },
      ...termiticideReplayOverrides({ result: gatedMapped }),
    });
    expect(replayedGated.lineItems.find((i) => i.service === 'trenching').renewal).toBe(249);
    expect(replayedGated.lineItems.find((i) => i.service === 'bora_care').annualRenewalOffer.annualPrice).toBe(249);

    // Legacy trenching row missing productOz/productSurcharge still preserves $325 renewal / null offer when gate flips ON
    process.env.GATE_TERMITE_TREATMENT_RENEWAL_249 = 'true';
    const legacyMinimalTrench = {
      result: { oneTime: { items: [{ service: 'trenching', name: 'Trenching', price: 1200, renewal: 325 }] } },
    };
    const replayedLegacyTrench = generateEstimate({
      ...BASE,
      services: { trenching: { perimeterLF: 120, dirtLF: 100, concreteLF: 20, productKey: 'taurus_sc', labelConfirmed: true } },
      ...termiticideReplayOverrides(legacyMinimalTrench),
    });
    expect(replayedLegacyTrench.lineItems.find((i) => i.service === 'trenching').annualRenewalOffer).toBeNull();
    expect(replayedLegacyTrench.lineItems.find((i) => i.service === 'trenching').renewal).toBe(325);

    // Customer one-time copy surfaces the optional $249/yr retreatment renewal on Bora-Care & Trenching even under guaranteeScope='none'
    const bcCopyOn = resolveOneTimeServiceCopy(onBc, { guaranteeScope: 'none' });
    const bcCopyOff = resolveOneTimeServiceCopy(offBc, { guaranteeScope: 'none' });
    const trenchCopyOn = resolveOneTimeServiceCopy(onTrench, { guaranteeScope: 'none' });
    expect(bcCopyOn.terms).toContain('Optional annual retreatment-only warranty renewal available at $249/yr');
    expect(bcCopyOn.terms).toContain("not included in today's total");
    expect(bcCopyOff.terms).not.toContain('$249/yr');
    expect(trenchCopyOn.terms).toContain('Optional annual retreatment-only warranty renewal available at $249/yr');

    // Aligned one-time choice add-on rows (e.g. Pest one-time option + Bora-Care) preserve annualRenewalOffer
    const preserved = preservedOneTimeAddOnRowsFromBreakdown({
      items: [{
        service: 'bora_care',
        label: 'Bora-Care Wood Treatment Service',
        amount: onBc.price,
        annualRenewalOffer: onBc.annualRenewalOffer,
      }],
    });
    expect(preserved).toHaveLength(1);
    expect(preserved[0].annualRenewalOffer).toMatchObject({ optIn: true, includedInTotal: false, annualPrice: 249 });
  });

  test('trenching ignores untrusted client renewal options and suppresses renewal when warranty approval is required', () => {
    // Gate OFF: untrusted options/options.knobs cannot force renewal on or set an arbitrary price
    const spoofedOff = priceTrenching(
      { homeSqFt: 2000 },
      {
        perimeterLF: 120,
        dirtLF: 100,
        concreteLF: 20,
        productKey: 'taurus_sc',
        labelConfirmed: true,
        annualRenewalOptIn: true,
        annualRenewalPrice: 1,
        knobs: { annualRenewalOptIn: true, annualRenewalPrice: 1 },
      },
    );
    expect(spoofedOff.annualRenewalOffer).toBeNull();
    expect(spoofedOff.renewal).toBe(325);

    // Gate ON: untrusted options cannot override the $249 server price, and warrantyQuoteRequired suppresses the offer
    process.env.GATE_TERMITE_TREATMENT_RENEWAL_249 = 'true';
    const spoofedOn = priceTrenching(
      { homeSqFt: 2000 },
      {
        perimeterLF: 120,
        dirtLF: 100,
        concreteLF: 20,
        productKey: 'taurus_sc',
        labelConfirmed: true,
        annualRenewalPrice: 1,
        knobs: { annualRenewalOptIn: false, annualRenewalPrice: 1 },
      },
    );
    expect(spoofedOn.annualRenewalOffer.annualPrice).toBe(249);
    expect(spoofedOn.renewal).toBe(249);

    const warrantyBlocked = priceTrenching(
      { homeSqFt: 2000 },
      {
        perimeterLF: 120,
        dirtLF: 100,
        concreteLF: 20,
        productKey: 'talstar_p',
        warrantyTier: 'five_year_repair_retreat',
        labelConfirmed: true,
      },
    );
    expect(warrantyBlocked.quoteRequired).toBe(true);
    expect(warrantyBlocked.price).toBeNull();
    expect(warrantyBlocked.annualRenewalOffer).toBeNull();
    expect(warrantyBlocked.renewal).toBe(325);
  });
});

describe('Termite PR B: WDO draftQuoteLink, quote rescue alerts, exact test exclusion & resolution checks', () => {
  test('uses exact test-contact identity, strict post-anchor contact timestamps, and WDO inspection eligibility without weakening positive-WDO treatment rule', () => {
    process.env.ADAM_PHONE = '+19415550198';
    expect(isExcludedTestCustomer({ first_name: 'Adam', last_name: 'Martinez', phone: '+19415550100' })).toBe(true);
    expect(isExcludedTestCustomer({ first_name: 'Owner', last_name: 'Cell', phone: '+19415550198' })).toBe(true);
    expect(isExcludedTestCustomer({ first_name: 'Shakedown', last_name: 'Test', phone: '+19415550101' })).toBe(true);
    // Unrelated customer sharing last-4 digits (0198) or "Adam M..." prefix must NOT be excluded
    expect(isExcludedTestCustomer({ first_name: 'Adam', last_name: 'Miller', phone: '+18135550198' })).toBe(false);
    expect(isExcludedTestCustomer({ first_name: 'Jane', last_name: 'Doe', phone: '+18135550198' })).toBe(false);

    // Contact strictly after anchor counts; contact before or at anchor does NOT
    const anchor = new Date('2026-12-02T10:00:00Z');
    expect(hasFollowUpContact({ anchor, textAt: new Date('2026-12-02T09:59:59Z') })).toBe(false);
    expect(hasFollowUpContact({ anchor, backAt: new Date('2026-12-02T10:00:00Z') })).toBe(false);
    expect(hasFollowUpContact({ anchor, textAt: new Date('2026-12-02T10:00:01Z') })).toBe(true);
    expect(hasFollowUpContact({ anchor, replyAt: new Date('2026-12-02T11:00:00Z') })).toBe(true);

    // WDO inspection quote is eligible for rescue sweep while remaining excluded from positive-WDO treatment predicate
    const wdoOnly = { estimate_data: { result: { oneTime: { items: [{ serviceKey: 'wdo_inspection', name: 'WDO Inspection', price: 250 }] } } } };
    expect(isTermiteTreatmentEstimate(wdoOnly)).toBe(false);
    expect(isWdoInspectionEstimate(wdoOnly)).toBe(true);
    expect(isTermiteOrWdoEstimate(wdoOnly)).toBe(true);

    const draftBell = {
      id: 'bell-1',
      category: 'estimate',
      created_at: new Date('2026-12-01T12:00:00Z'),
      metadata: { dedupeKey: `${STALE_DRAFT_PREFIX}est-1`, estimateId: '00000000-0000-4000-8000-000000000001', doneWhen: 'termite_draft_resolved' },
    };
    const draftCls = classify(draftBell);
    expect(draftCls.key).toBe('termite_draft_stale');
    expect(draftCls.rule({ meta: draftBell.metadata, row: draftBell, refs: { estimateId: '00000000-0000-4000-8000-000000000001' }, estimate: { status: 'sent', sent_at: new Date() } })).toBe('Estimate was sent');

    const hotBell = {
      id: 'bell-2',
      category: 'estimate',
      created_at: new Date('2026-12-01T12:00:00Z'),
      metadata: { dedupeKey: `${HOT_UNFOLLOWED_PREFIX}est-2`, estimateId: '00000000-0000-4000-8000-000000000002', customerId: '00000000-0000-4000-8000-000000000099', doneWhen: 'termite_hot_quote_followed_up' },
    };
    const hotCls = classify(hotBell);
    expect(hotCls.key).toBe('termite_hot_unfollowed');
    expect(hotCls.contactRule({
      meta: hotBell.metadata,
      row: hotBell,
      refs: { estimateId: '00000000-0000-4000-8000-000000000002', customerId: '00000000-0000-4000-8000-000000000099' },
      estimate: { status: 'viewed', last_viewed_at: new Date('2026-12-01T11:00:00Z') },
      contact: { anchor: new Date('2026-12-01T12:00:00Z'), textAt: new Date('2026-12-02T12:00:00Z') },
    })).toBe('Answered by text');
    // Earlier contact before a newer quote view must NOT settle the alert
    expect(hotCls.contactRule({
      meta: hotBell.metadata,
      row: hotBell,
      refs: { estimateId: '00000000-0000-4000-8000-000000000002', customerId: '00000000-0000-4000-8000-000000000099' },
      estimate: { status: 'viewed', last_viewed_at: new Date('2026-12-02T15:00:00Z') },
      contact: { anchor: new Date('2026-12-01T12:00:00Z'), textAt: new Date('2026-12-02T12:00:00Z') },
    })).toBeNull();
    // Expired quote closes termiteHotClosed even if status column is still 'viewed'
    expect(hotCls.rule({
      meta: hotBell.metadata,
      row: hotBell,
      refs: { estimateId: '00000000-0000-4000-8000-000000000002' },
      estimate: { status: 'viewed', expires_at: new Date('2020-01-01T00:00:00Z') },
    })).toBe('Estimate expired');
  });

  test('rescue sweep alerts WDO inspections, excludes exact test contacts, caps stale drafts at 14d, and closes truly resolved or aged-out ones', async () => {
    process.env.ADAM_PHONE = '+19415550198';
    const notifications = [];
    const closedUpdates = [];
    const draftId = '11111111-1111-4111-8111-111111111111';
    const hotId = '22222222-2222-4222-8222-222222222222';
    const wdoDraftId = '66666666-6666-4666-8666-666666666666';
    const prospectDraftId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const oldUnresolvedDraftId = '77777777-7777-4777-8777-777777777777';
    const failedSendDraftId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const resolvedDraftId = '88888888-8888-4888-8888-888888888888';
    const testId = '33333333-3333-4333-8333-333333333333';
    const custId = '44444444-4444-4444-8444-444444444444';
    const now = new Date('2026-12-02T13:15:00Z');

    const candidateRows = [
      {
        id: draftId,
        customer_id: custId,
        status: 'draft',
        created_at: new Date('2026-12-01T10:00:00Z'),
        sent_at: null,
        estimate_data: { result: { oneTime: { items: [{ service: 'trenching', price: 950 }] } } },
        first_name: 'Jane',
        last_name: 'Doe',
        phone: '+19415550111',
      },
      {
        id: wdoDraftId,
        customer_id: custId,
        status: 'draft',
        created_at: new Date('2026-12-01T09:00:00Z'),
        sent_at: null,
        estimate_data: { result: { oneTime: { items: [{ serviceKey: 'wdo_inspection', name: 'WDO Inspection', price: 250 }] } } },
        first_name: 'Jane',
        last_name: 'Doe',
        phone: '+19415550111',
      },
      {
        id: prospectDraftId,
        customer_id: null,
        status: 'draft',
        // Within 14d + unlinked prospect (no customer_id) -> alerted with estimate subject
        created_at: new Date('2026-11-29T09:00:00Z'),
        sent_at: null,
        estimate_data: { result: { oneTime: { items: [{ service: 'trenching', price: 1100 }] } } },
        customer_name: 'Sam Prospect',
        customer_phone: '+19415550222',
      },
      {
        id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        customer_id: null,
        status: 'draft',
        // Abandoned 120d-old draft -> ignored by 14d max-age cap
        created_at: new Date('2026-08-04T09:00:00Z'),
        sent_at: null,
        estimate_data: { result: { oneTime: { items: [{ service: 'trenching', price: 1100 }] } } },
        customer_name: 'Old Abandoned',
        customer_phone: '+19415550333',
      },
      {
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        customer_id: custId,
        status: 'scheduled',
        // Scheduled for tomorrow -> NOT stale
        created_at: new Date('2026-11-30T09:00:00Z'),
        scheduled_at: new Date('2026-12-03T14:00:00Z'),
        sent_at: null,
        estimate_data: { result: { oneTime: { items: [{ service: 'trenching', price: 1100 }] } } },
        first_name: 'Jane',
        last_name: 'Doe',
        phone: '+19415550111',
      },
      {
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        customer_id: null,
        status: 'viewed',
        // Unlinked prospect emailed after latest view -> suppressed by prospect email follow-up check
        created_at: new Date('2026-11-28T09:00:00Z'),
        sent_at: new Date('2026-11-28T10:00:00Z'),
        last_viewed_at: new Date('2026-12-02T09:00:00Z'),
        expires_at: new Date('2026-12-10T00:00:00Z'),
        view_count: 3,
        estimate_data: { result: { oneTime: { items: [{ service: 'bora_care', price: 1100 }] } } },
        customer_name: 'Pat Emailed',
        customer_email: 'pat.emailed@example.com',
      },
      {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        customer_id: custId,
        status: 'draft',
        // Draft past expires_at -> excluded from stale-draft alerts
        created_at: new Date('2026-11-20T09:00:00Z'),
        expires_at: new Date('2026-12-01T00:00:00Z'),
        sent_at: null,
        estimate_data: { result: { oneTime: { items: [{ service: 'trenching', price: 950 }] } } },
        first_name: 'Jane',
        last_name: 'Doe',
        phone: '+19415550111',
      },
      {
        id: hotId,
        customer_id: custId,
        status: 'viewed',
        // Created 25 days ago, viewed today -> selected by view activity
        created_at: new Date('2026-11-07T10:00:00Z'),
        sent_at: new Date('2026-11-07T11:00:00Z'),
        last_viewed_at: new Date('2026-12-02T09:00:00Z'),
        expires_at: new Date('2026-12-10T00:00:00Z'),
        view_count: 3,
        estimate_data: { result: { oneTime: { items: [{ service: 'bora_care', price: 1100 }] } } },
        first_name: 'Jane',
        last_name: 'Doe',
        phone: '+19415550111',
      },
      {
        id: '99999999-9999-4999-8999-999999999999',
        customer_id: custId,
        status: 'viewed',
        created_at: new Date('2026-11-25T10:00:00Z'),
        sent_at: new Date('2026-11-25T11:00:00Z'),
        last_viewed_at: new Date('2026-12-02T09:00:00Z'),
        expires_at: new Date('2026-12-01T00:00:00Z'), // expired!
        view_count: 4,
        estimate_data: { result: { oneTime: { items: [{ service: 'bora_care', price: 1100 }] } } },
        first_name: 'Jane',
        last_name: 'Doe',
        phone: '+19415550111',
      },
      {
        id: testId,
        customer_id: '55555555-5555-4555-8555-555555555555',
        status: 'draft',
        created_at: new Date('2026-12-01T08:00:00Z'),
        sent_at: null,
        estimate_data: { result: { oneTime: { items: [{ service: 'trenching', price: 950 }] } } },
        first_name: 'Adam',
        last_name: 'Martinez',
        phone: '+19415550198',
      },
    ];

    const byIdRows = [
      {
        id: oldUnresolvedDraftId,
        customer_id: custId,
        status: 'draft',
        archived_at: null,
        accepted_at: null,
        sent_at: null,
        created_at: new Date('2026-11-01T10:00:00Z'),
        estimate_data: { result: { oneTime: { items: [{ service: 'trenching', price: 950 }] } } },
        first_name: 'Jane',
        last_name: 'Doe',
        phone: '+19415550111',
      },
      {
        id: failedSendDraftId,
        customer_id: custId,
        status: 'send_failed',
        archived_at: null,
        accepted_at: null,
        sent_at: null,
        created_at: new Date('2026-11-01T10:00:00Z'),
        updated_at: new Date('2026-11-30T10:00:00Z'),
        estimate_data: { result: { oneTime: { items: [{ service: 'trenching', price: 950 }] } } },
        first_name: 'Jane',
        last_name: 'Doe',
        phone: '+19415550111',
      },
      {
        id: resolvedDraftId,
        customer_id: custId,
        status: 'sent',
        archived_at: null,
        accepted_at: null,
        sent_at: new Date('2026-12-02T08:00:00Z'),
        created_at: new Date('2026-11-05T10:00:00Z'),
        estimate_data: { result: { oneTime: { items: [{ service: 'trenching', price: 950 }] } } },
        first_name: 'Jane',
        last_name: 'Doe',
        phone: '+19415550111',
      },
    ];

    const fakeConn = (table) => {
      let whereInCol = null;
      let whereInVals = null;
      let rawArgs = [];
      const chain = {
        leftJoin() { return chain; },
        join() { return chain; },
        groupBy() { return chain; },
        where() { return chain; },
        whereIn(col, vals) { whereInCol = col; whereInVals = vals; return chain; },
        whereNull() { return chain; },
        whereNotNull() { return chain; },
        whereRaw(sql, bindings) { rawArgs.push({ sql, bindings }); return chain; },
        modify() { return chain; },
        max() { return chain; },
        groupByRaw() { return chain; },
        orderBy() { return chain; },
        select() { return chain; },
        update(patch) {
          closedUpdates.push({ table, rawArgs, patch });
          return Promise.resolve(1);
        },
        then(res, rej) {
          if (table.startsWith('estimates')) {
            if (whereInCol === 'e.id') {
              return Promise.resolve(byIdRows.filter((r) => whereInVals.includes(r.id))).then(res, rej);
            }
            return Promise.resolve(candidateRows).then(res, rej);
          }
          if (table.startsWith('emails')) {
            return Promise.resolve([
              { to_address: 'pat.emailed@example.com', cc_address: null, bcc_address: null, received_at: new Date('2026-12-02T11:00:00Z') },
            ]).then(res, rej);
          }
          if (table.startsWith('notifications')) {
            const isDraftPrefix = rawArgs.some((a) => JSON.stringify(a.bindings || []).includes(STALE_DRAFT_PREFIX));
            if (isDraftPrefix) {
              return Promise.resolve([
                { dedupe_key: `${STALE_DRAFT_PREFIX}${oldUnresolvedDraftId}` },
                { dedupe_key: `${STALE_DRAFT_PREFIX}${failedSendDraftId}` },
                { dedupe_key: `${STALE_DRAFT_PREFIX}${resolvedDraftId}` },
              ]).then(res, rej);
            }
            return Promise.resolve([]).then(res, rej);
          }
          return Promise.resolve([]).then(res, rej);
        },
      };
      return chain;
    };
    fakeConn.raw = (sql) => sql;

    const summary = await runTermiteQuoteRescueSweep({
      conn: fakeConn,
      now,
      notifyFn: async (cat, body, opts) => {
        notifications.push({ cat, body, opts });
        return { id: `notif-${notifications.length}` };
      },
    });

    expect(summary).toEqual({ staleDrafts: 3, unfollowedHot: 1, raised: 4 });
    expect(notifications.map((n) => n.opts.dedupeKey)).toEqual([
      `${STALE_DRAFT_PREFIX}${draftId}`,
      `${STALE_DRAFT_PREFIX}${wdoDraftId}`,
      `${STALE_DRAFT_PREFIX}${prospectDraftId}`,
      `${HOT_UNFOLLOWED_PREFIX}${hotId}`,
    ]);
    expect(notifications[0].body.link).toBe(`/admin/estimates?editEstimateId=${draftId}`);
    expect(notifications[0].body.buttons).toEqual({
      kind: 'call_back',
      items: [expect.objectContaining({ id: 'call', label: 'Call', args: { customerId: custId } })],
    });
    expect(notifications[2].body.subject).toEqual({ type: 'estimate', id: prospectDraftId });
    expect(notifications[2].body.buttons).toBeUndefined();
    expect(notifications[3].body.buttons).toEqual({
      kind: 'call_back',
      items: [expect.objectContaining({ id: 'call', label: 'Call', args: { customerId: custId } })],
    });
    // Truly sent draft and >14d aged-out draft closed; recent send_failed draft stayed open
    expect(closedUpdates).toHaveLength(1);
    const closedKeys = closedUpdates[0].rawArgs.flatMap((a) => a.bindings || []).flat();
    expect(closedKeys).toContain(`${STALE_DRAFT_PREFIX}${resolvedDraftId}`);
    expect(closedKeys).toContain(`${STALE_DRAFT_PREFIX}${oldUnresolvedDraftId}`);
    expect(closedKeys).not.toContain(`${STALE_DRAFT_PREFIX}${failedSendDraftId}`);
    // Second sweep against already-open alerts counts 0 newly raised when notifyFn returns deduped: true
    const secondSweep = await runTermiteQuoteRescueSweep({
      conn: fakeConn,
      now,
      notifyFn: async () => ({ id: 'existing', deduped: true }),
    });
    expect(secondSweep.raised).toBe(0);
    expect(typeof notifyPositiveWdoFindingIfNeeded).toBe('function');
  });

  test('widened hot-view quote rescue alerts high-value and multi-service residential quotes while keeping stale drafts Termite/WDO-only and skipping small single-service pest quotes', async () => {
    expect(isHighValueOrMultiServiceEstimate({ service_interest: 'Lawn Care + Pest Control', annual_total: 1411.2 })).toBe(true);
    expect(isHighValueOrMultiServiceEstimate({ service_interest: 'Pest Control + Mosquito', annual_total: 720 })).toBe(true);
    expect(isHighValueOrMultiServiceEstimate({ service_interest: 'Rodent Exclusion', onetime_total: 950 })).toBe(true);
    expect(isHighValueOrMultiServiceEstimate({ service_interest: 'Pest Control', annual_total: 352, onetime_total: 99 })).toBe(false);
    expect(isHighValueOrMultiServiceEstimate({ service_interest: 'Tree & Shrub', annual_total: 450 })).toBe(false);
    expect(isHighValueOrMultiServiceEstimate({
      service_interest: '',
      estimate_data: { inputs: { services: { lawn: { tier: 'enhanced' }, pest: { frequency: 'quarterly' } } } },
    })).toBe(true);
    expect(isHighValueOrMultiServiceEstimate({
      service_interest: 'Pest Control',
      estimate_data: { result: { oneTime: { items: [{ name: 'Pest', price: 400 }, { name: 'Promo', kind: 'discount', amount: 500 }] } } },
    })).toBe(false);

    const now = new Date('2026-12-03T13:15:00Z');
    const custId = '44444444-4444-4444-8444-444444444444';
    const hotBundleId = '12121212-1212-4121-8121-121212121212';
    const hotRodentId = '13131313-1313-4131-8131-131313131313';
    const smallPestHotId = '14141414-1414-4141-8141-141414141414';
    const nonTermiteDraftId = '15151515-1515-4151-8151-151515151515';
    const followedUpBundleId = '16161616-1616-4161-8161-161616161616';

    const candidateRows = [
      // Multi-service high-value bundle viewed 2x, 0 follow-up -> ALERTED
      {
        id: hotBundleId,
        customer_id: custId,
        status: 'viewed',
        service_interest: 'Lawn Care + Pest Control',
        annual_total: 1411.2,
        onetime_total: 0,
        monthly_total: 117.6,
        created_at: new Date('2026-11-30T15:00:00Z'),
        sent_at: new Date('2026-11-30T15:05:00Z'),
        last_viewed_at: new Date('2026-12-02T18:00:00Z'),
        expires_at: new Date('2026-12-15T00:00:00Z'),
        view_count: 2,
        first_name: 'Maria',
        last_name: 'Silva',
        phone: '+19415550311',
      },
      // Single-service high-value ($950) Rodent quote viewed 3x -> ALERTED
      {
        id: hotRodentId,
        customer_id: null,
        status: 'viewed',
        service_interest: 'Rodent Exclusion',
        onetime_total: 950,
        created_at: new Date('2026-12-01T15:00:00Z'),
        sent_at: new Date('2026-12-01T15:05:00Z'),
        last_viewed_at: new Date('2026-12-02T19:00:00Z'),
        expires_at: new Date('2026-12-15T00:00:00Z'),
        view_count: 3,
        customer_name: 'Chris Baker',
        customer_phone: '+19415550312',
      },
      // Small single-service Pest Control ($352) viewed 6x -> NOT alerted
      {
        id: smallPestHotId,
        customer_id: custId,
        status: 'viewed',
        service_interest: 'Pest Control',
        annual_total: 352,
        onetime_total: 99,
        monthly_total: 29.33,
        created_at: new Date('2026-12-01T15:00:00Z'),
        sent_at: new Date('2026-12-01T15:05:00Z'),
        last_viewed_at: new Date('2026-12-02T19:00:00Z'),
        expires_at: new Date('2026-12-15T00:00:00Z'),
        view_count: 6,
        first_name: 'Small',
        last_name: 'Pest',
        phone: '+19415550313',
      },
      // Stale 48h non-termite high-value draft -> MUST NOT fire termite-draft-stale (covered by EOD alarm)
      {
        id: nonTermiteDraftId,
        customer_id: custId,
        status: 'draft',
        service_interest: 'Lawn Care + Pest Control',
        annual_total: 1411.2,
        created_at: new Date('2026-12-01T09:00:00Z'),
        sent_at: null,
        first_name: 'Maria',
        last_name: 'Silva',
        phone: '+19415550311',
      },
    ];

    const byIdRows = [
      {
        id: followedUpBundleId,
        customer_id: null,
        status: 'viewed',
        service_interest: 'Lawn Care + Pest Control',
        annual_total: 1141.2,
        created_at: new Date('2026-11-29T15:00:00Z'),
        sent_at: new Date('2026-11-29T15:05:00Z'),
        last_viewed_at: new Date('2026-12-01T18:00:00Z'),
        expires_at: new Date('2026-12-15T00:00:00Z'),
        view_count: 4,
        customer_name: 'Alex Followup',
        customer_email: 'alex.followup@example.com',
      },
    ];

    const notifications = [];
    const closedUpdates = [];
    const fakeConn = (table) => {
      let whereInCol = null;
      let whereInVals = null;
      const rawArgs = [];
      const chain = {
        leftJoin() { return chain; },
        join() { return chain; },
        groupBy() { return chain; },
        where() { return chain; },
        whereIn(col, vals) { whereInCol = col; whereInVals = vals; return chain; },
        whereNull() { return chain; },
        whereNotNull() { return chain; },
        whereRaw(sql, bindings) { rawArgs.push({ sql, bindings }); return chain; },
        modify() { return chain; },
        max() { return chain; },
        groupByRaw() { return chain; },
        orderBy() { return chain; },
        select() { return chain; },
        update(patch) {
          closedUpdates.push({ table, rawArgs, patch });
          return Promise.resolve(1);
        },
        then(res, rej) {
          if (table.startsWith('estimates')) {
            if (whereInCol === 'e.id') {
              return Promise.resolve(byIdRows.filter((r) => whereInVals.includes(r.id))).then(res, rej);
            }
            return Promise.resolve(candidateRows).then(res, rej);
          }
          if (table.startsWith('emails')) {
            return Promise.resolve([
              { to_address: 'alex.followup@example.com', cc_address: null, bcc_address: null, received_at: new Date('2026-12-02T10:00:00Z') },
            ]).then(res, rej);
          }
          if (table.startsWith('notifications')) {
            const isHotPrefix = rawArgs.some((a) => JSON.stringify(a.bindings || []).includes(HOT_UNFOLLOWED_PREFIX));
            if (isHotPrefix) {
              return Promise.resolve([
                { dedupe_key: `${HOT_UNFOLLOWED_PREFIX}${followedUpBundleId}` },
              ]).then(res, rej);
            }
            return Promise.resolve([]).then(res, rej);
          }
          return Promise.resolve([]).then(res, rej);
        },
      };
      return chain;
    };
    fakeConn.raw = (sql) => sql;

    const summary = await runTermiteQuoteRescueSweep({
      conn: fakeConn,
      now,
      notifyFn: async (cat, body, opts) => {
        // Verify every generated alert obeys composeAdminAlert rules
        composeAdminAlert(body);
        notifications.push({ cat, body, opts });
        return { id: `notif-${notifications.length}` };
      },
    });

    expect(summary).toEqual({ staleDrafts: 0, unfollowedHot: 2, raised: 2 });
    expect(notifications.map((n) => n.opts.dedupeKey)).toEqual([
      `${HOT_UNFOLLOWED_PREFIX}${hotBundleId}`,
      `${HOT_UNFOLLOWED_PREFIX}${hotRodentId}`,
    ]);
    expect(notifications[0].body.action).toBe('Follow up on viewed quote for Maria S.');
    expect(notifications[0].body.why).toContain('Lawn Care + Pest Control');
    expect(notifications[0].body.why).toContain('$1,411');
    expect(notifications[1].body.action).toBe('Follow up on viewed quote for Chris B.');
    expect(notifications[1].body.why).toContain('$950');
    // Previously open non-termite hot alert auto-closed after email follow-up
    expect(closedUpdates).toHaveLength(1);
    const closedKeys = closedUpdates[0].rawArgs.flatMap((a) => a.bindings || []).flat();
    expect(closedKeys).toContain(`${HOT_UNFOLLOWED_PREFIX}${followedUpBundleId}`);
  });
});
