'use strict';

const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { sanitizeClientIdentityFields } = require('../services/estimate-client-identity-fields');
const { savedFloorReplaySignals, savedMemberFreeTier1WaspSignal } = require('../services/estimate-floor-signal-replay');
const { oneTimeLineEffects } = require('../services/estimate-accept-effects');
const { isStructuralOneTimeOnlyEstimate } = require('../routes/estimate-public');
const { completionInvoiceAmount } = require('../services/billing-lane');
const estimateConverter = require('../services/estimate-converter');
const {
  MEMBER_FREE_TIER1_WASP_YEARLY_CAP,
  etYearBounds,
  estimateHasMemberFreeWaspLine,
  memberFreeWaspGrossPrice,
  stampCommittedVisitPrice,
  loadMemberFreeTier1WaspUsage,
  assertMemberFreeWaspAllowanceInTrx,
  assertMemberFreeWaspRowsInTrx,
  assertMemberFreeWaspAllowanceForExtensionInTrx,
  runUnarchiveWithMemberWaspGuard,
  attachMemberFreeWaspUsageForQuote,
  resolveMemberFreeWaspUsageForSave,
} = require('../services/member-free-wasp-usage');
const {
  isSpecialtyHouseholdEstimate,
  filterSpecialtyUnsentDrafts,
  filterSpecialtyViewedUnaccepted,
  appendSpecialtyQuoteAlerts,
} = require('../services/specialty-quote-alerts');

const CUSTOMER_UUID = '11111111-1111-4111-8111-111111111111';
const EST_A = '22222222-2222-4222-8222-222222222222';
const EST_B = '33333333-3333-4333-8333-333333333333';

const baseStandaloneWaspInput = (overrides = {}) => ({
  homeSqFt: 1800,
  stories: 1,
  priorQualifyingServices: ['pest_control'],
  recurringCustomer: true,
  services: {
    stinging: {
      species: 'PAPER_WASP',
      tier: 1,
      removal: 'NONE',
      aggressive: 'NO',
      height: 'GROUND',
      confined: 'NO',
      urgency: 'ROUTINE',
      afterHours: false,
      ...(overrides.stinging || {}),
    },
  },
  ...overrides,
});

describe('PR 2: GATE_MEMBER_FREE_TIER1_WASP & Specialty Quote Action Inbox alerts', () => {
  const prevGate = process.env.GATE_MEMBER_FREE_TIER1_WASP;
  const prevCommScoped = process.env.GATE_COMMERCIAL_ONETIME_SCOPED;

  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_MEMBER_FREE_TIER1_WASP;
    else process.env.GATE_MEMBER_FREE_TIER1_WASP = prevGate;
    if (prevCommScoped === undefined) delete process.env.GATE_COMMERCIAL_ONETIME_SCOPED;
    else process.env.GATE_COMMERCIAL_ONETIME_SCOPED = prevCommScoped;
  });

  test('gate stays dark by default: existing recurring pest members pay $127.50 standalone while bundled pest stays $0', () => {
    delete process.env.GATE_MEMBER_FREE_TIER1_WASP;
    const standalone = generateEstimate(baseStandaloneWaspInput({
      memberFreeTier1WaspUsage: { available: true, year: 2026, cap: 2, usedCount: 0, remaining: 2 },
    }));
    const line = standalone.lineItems.find((i) => i.service === 'stinging_insect');
    expect(line.priceAfterDiscount).toBe(127.5);
    expect(line.memberFreeTier1WaspApplied).toBe(false);
    expect(standalone.pricingMetadata.memberFreeTier1Wasp).toBe(false);

    // Same-quote recurring pest bundle stays $0 (includedOnProgram: true)
    const bundled = generateEstimate({
      homeSqFt: 1800,
      stories: 1,
      services: {
        pest: { frequency: 'quarterly' },
        stinging: { species: 'PAPER_WASP', tier: 1, removal: 'NONE' },
      },
    });
    const bundledLine = bundled.lineItems.find((i) => i.service === 'stinging_insect');
    expect(bundledLine.price).toBe(0);
    expect(bundledLine.includedOnProgram).toBe(true);
  });

  test('gate ON honors $0 Tier-1 Paper Wasp & Mud Dauber up to 2/yr ET cap, fails closed without usage, and keeps non-qualifying work billed', () => {
    process.env.GATE_MEMBER_FREE_TIER1_WASP = 'true';

    // Eligible Paper Wasp (0 used)
    const paperEst = generateEstimate(baseStandaloneWaspInput({
      memberFreeTier1WaspUsage: { available: true, year: 2026, cap: 2, usedCount: 0, remaining: 2 },
    }));
    const paperLine = paperEst.lineItems.find((i) => i.service === 'stinging_insect');
    expect(paperLine.price).toBe(0);
    expect(paperLine.priceBeforeDiscount).toBe(150);
    expect(paperLine.priceAfterDiscount).toBe(0);
    expect(paperLine.includedOnProgram).toBe(false);
    expect(paperLine.freeWithRecurringPestApplied).toBe(true);
    expect(paperLine.memberFreeTier1WaspApplied).toBe(true);
    expect(paperLine.memberFreeTier1WaspCap).toBe(2);
    expect(paperLine.memberFreeTier1WaspUsedThisYear).toBe(0);
    expect(paperEst.pricingMetadata.memberFreeTier1Wasp).toBe(true);

    // Mapped legacy shape retains standalone $0 row (onProg=false) for customer display & scheduling
    const mapped = mapV1ToLegacyShape(paperEst);
    const mappedSpec = mapped.oneTime.specItems.find((s) => s.service === 'stinging_insect');
    expect(mappedSpec).toBeDefined();
    expect(mappedSpec.onProg).not.toBe(true);
    expect(mappedSpec.memberFreeTier1WaspApplied).toBe(true);
    expect(mappedSpec.price).toBe(0);

    // Eligible Mud Dauber (1 used -> still under 2/yr cap)
    const mudEst = generateEstimate(baseStandaloneWaspInput({
      stinging: { species: 'MUD_DAUBER', tier: 1 },
      memberFreeTier1WaspUsage: { available: true, year: 2026, cap: 2, usedCount: 1, remaining: 1 },
    }));
    expect(mudEst.lineItems.find((i) => i.service === 'stinging_insect').price).toBe(0);
    expect(mudEst.lineItems.find((i) => i.service === 'stinging_insect').memberFreeTier1WaspApplied).toBe(true);

    // Cap reached (2 used) -> charges standard $127.50 with cap warning
    const cappedEst = generateEstimate(baseStandaloneWaspInput({
      memberFreeTier1WaspUsage: { available: true, year: 2026, cap: 2, usedCount: 2, remaining: 0 },
    }));
    const cappedLine = cappedEst.lineItems.find((i) => i.service === 'stinging_insect');
    expect(cappedLine.priceAfterDiscount).toBe(127.5);
    expect(cappedLine.memberFreeTier1WaspApplied).toBe(false);
    expect(cappedLine.warnings).toContain('member_free_wasp_yearly_cap_reached');
    expect(cappedEst.pricingMetadata.memberFreeTier1Wasp).toBe(false);

    // Fail-closed when usage unavailable or omitted
    const unavailableEst = generateEstimate(baseStandaloneWaspInput({
      memberFreeTier1WaspUsage: { available: false, year: 2026, cap: 2, usedCount: null, remaining: 0 },
    }));
    const unavailableLine = unavailableEst.lineItems.find((i) => i.service === 'stinging_insect');
    expect(unavailableLine.priceAfterDiscount).toBe(127.5);
    expect(unavailableLine.memberFreeTier1WaspApplied).toBe(false);
    expect(unavailableLine.warnings).toContain('member_free_wasp_usage_unavailable');

    const omittedUsageEst = generateEstimate(baseStandaloneWaspInput());
    expect(omittedUsageEst.lineItems.find((i) => i.service === 'stinging_insect').priceAfterDiscount).toBe(127.5);

    // Non-qualifying species / tier / add-on / non-pest member / commercial stay billed
    const yj = generateEstimate(baseStandaloneWaspInput({
      stinging: { species: 'YJ_AERIAL', tier: 1 },
      memberFreeTier1WaspUsage: { available: true, year: 2026, cap: 2, usedCount: 0, remaining: 2 },
    }));
    expect(yj.lineItems.find((i) => i.service === 'stinging_insect').priceAfterDiscount).toBe(127.5);

    const tier2 = generateEstimate(baseStandaloneWaspInput({
      stinging: { species: 'PAPER_WASP', tier: 2 },
      memberFreeTier1WaspUsage: { available: true, year: 2026, cap: 2, usedCount: 0, remaining: 2 },
    }));
    expect(tier2.lineItems.find((i) => i.service === 'stinging_insect').priceAfterDiscount).toBeGreaterThan(0);

    const withRemoval = generateEstimate(baseStandaloneWaspInput({
      stinging: { species: 'PAPER_WASP', tier: 1, removal: 'SMALL' },
      memberFreeTier1WaspUsage: { available: true, year: 2026, cap: 2, usedCount: 0, remaining: 2 },
    }));
    expect(withRemoval.lineItems.find((i) => i.service === 'stinging_insect').priceAfterDiscount).toBeGreaterThan(0);
    expect(withRemoval.lineItems.find((i) => i.service === 'stinging_insect').warnings).toContain('wasp_bundle_not_applied_to_high_risk_removal');

    const lawnOnlyMember = generateEstimate(baseStandaloneWaspInput({
      priorQualifyingServices: ['lawn_care'],
      memberFreeTier1WaspUsage: { available: true, year: 2026, cap: 2, usedCount: 0, remaining: 2 },
    }));
    expect(lawnOnlyMember.lineItems.find((i) => i.service === 'stinging_insect').priceAfterDiscount).toBe(127.5);

    // Profile-classified commercial property (without raw input.isCommercial) never receives residential $0 perk
    process.env.GATE_COMMERCIAL_ONETIME_SCOPED = 'true';
    const profileCommercial = generateEstimate(baseStandaloneWaspInput({
      propertyType: 'commercial',
      memberFreeTier1WaspUsage: { available: true, year: 2026, cap: 2, usedCount: 0, remaining: 2 },
    }));
    const commLine = profileCommercial.lineItems.find((i) => i.service === 'stinging_insect');
    expect(commLine).toBeDefined();
    expect(commLine.memberFreeTier1WaspApplied).toBe(false);
    expect(commLine.price).toBeGreaterThan(0);
  });

  test('saved quotes preserve quote-time memberFreeTier1Wasp across gate flips, ignore stale engineResult, and strip forged client fields', () => {
    const forged = sanitizeClientIdentityFields({
      homeSqFt: 1800,
      memberFreeTier1Wasp: true,
      legacyMemberFreeTier1Wasp: false,
      memberFreeTier1WaspUsage: { available: true, usedCount: 0, cap: 2 },
    });
    expect(forged.memberFreeTier1Wasp).toBeUndefined();
    expect(forged.legacyMemberFreeTier1Wasp).toBeUndefined();
    expect(forged.memberFreeTier1WaspUsage).toBeUndefined();

    // Pre-rule unstamped saved stinging quote replays at $127.50 even after gate turns ON
    process.env.GATE_MEMBER_FREE_TIER1_WASP = 'true';
    const preRuleSaved = {
      result: { oneTime: { items: [{ service: 'stinging_insect', price: 127.5 }] } },
    };
    const preRuleSignals = savedFloorReplaySignals(preRuleSaved);
    expect(preRuleSignals.legacyMemberFreeTier1Wasp).toBe(true);
    const replayedPreRule = generateEstimate(baseStandaloneWaspInput({
      ...preRuleSignals,
      memberFreeTier1WaspUsage: { available: true, year: 2026, cap: 2, usedCount: 0, remaining: 2 },
    }));
    expect(replayedPreRule.lineItems.find((i) => i.service === 'stinging_insect').priceAfterDiscount).toBe(127.5);

    // Request-only legacy draft (EstimateToolViewV2 writes 'STING') stays legacy
    expect(savedMemberFreeTier1WaspSignal({ engineRequest: { selectedServices: ['STING'] } })).toEqual({
      legacyMemberFreeTier1Wasp: true,
    });

    // Saved quote priced with memberFreeTier1Wasp=true replays $0 even after gate turns OFF and usage is at cap
    delete process.env.GATE_MEMBER_FREE_TIER1_WASP;
    const savedFree = {
      result: {
        pricingMetadata: { memberFreeTier1Wasp: true },
        oneTime: { specItems: [{ service: 'stinging_insect', price: 0, memberFreeTier1WaspApplied: true }] },
      },
    };
    const savedFreeSignals = savedFloorReplaySignals(savedFree);
    expect(savedFreeSignals.memberFreeTier1Wasp).toBe(true);
    const replayedFree = generateEstimate(baseStandaloneWaspInput({
      ...savedFreeSignals,
      memberFreeTier1WaspUsage: { available: true, year: 2026, cap: 2, usedCount: 2, remaining: 0 },
    }));
    expect(replayedFree.lineItems.find((i) => i.service === 'stinging_insect').price).toBe(0);

    // Authoritative result beats stale engineResult
    const conflict = {
      result: {
        pricingMetadata: { memberFreeTier1Wasp: false },
        oneTime: { specItems: [{ service: 'stinging_insect', price: 127.5 }] },
      },
      engineResult: {
        pricingMetadata: { memberFreeTier1Wasp: true },
        lineItems: [{ service: 'stinging_insect', price: 0, memberFreeTier1WaspApplied: true }],
      },
    };
    expect(savedMemberFreeTier1WaspSignal(conflict)).toEqual({ memberFreeTier1Wasp: false });

    // Unstamped lawn-only quote has no stinging evidence -> adding stinging later uses live gate
    const savedLawnOnly = { result: { lineItems: [{ service: 'lawn_care', monthly: 95, annual: 1140 }] } };
    expect(savedMemberFreeTier1WaspSignal(savedLawnOnly)).toEqual({});
  });

  test('loadMemberFreeTier1WaspUsage enforces ET year boundaries, deduplicates source_estimate_id, and fails closed on DB error', async () => {
    // 2026-01-01T02:00:00Z is 2025-12-31 21:00 ET -> still 2025!
    expect(etYearBounds(new Date('2026-01-01T02:00:00Z')).year).toBe(2025);
    expect(etYearBounds(new Date('2026-01-01T06:00:00Z')).year).toBe(2026);

    const makeMockDb = ({ visits = [], estimates = [], fail = false } = {}) => {
      const recorded = [];
      const fn = (table) => {
        const b = {
          leftJoin: jest.fn((...args) => { recorded.push({ table, method: 'leftJoin', args }); return b; }),
          where: jest.fn((...args) => {
            recorded.push({ table, method: 'where', args });
            if (typeof args[0] === 'function') args[0].call(b, b);
            return b;
          }),
          whereNull: jest.fn((...args) => { recorded.push({ table, method: 'whereNull', args }); return b; }),
          whereNotNull: jest.fn((...args) => { recorded.push({ table, method: 'whereNotNull', args }); return b; }),
          whereNotIn: jest.fn(() => b),
          whereIn: jest.fn((...args) => { recorded.push({ table, method: 'whereIn', args }); return b; }),
          whereRaw: jest.fn((...args) => { recorded.push({ table, method: 'whereRaw', args }); return b; }),
          whereNot: jest.fn((...args) => { recorded.push({ table, method: 'whereNot', args }); return b; }),
          orWhere: jest.fn((...args) => {
            recorded.push({ table, method: 'orWhere', args });
            if (typeof args[0] === 'function') args[0].call(b, b);
            return b;
          }),
          select: jest.fn(async () => {
            if (fail) throw new Error('db down');
            return String(table).startsWith('scheduled_services') ? visits : estimates;
          }),
        };
        return b;
      };
      fn.raw = jest.fn(async (...args) => { recorded.push({ table: 'raw', method: 'raw', args }); return {}; });
      fn._recorded = recorded;
      return fn;
    };

    const standaloneFreeWaspData = { result: { oneTime: { specItems: [{ service: 'stinging_insect', price: 0, memberFreeTier1WaspApplied: true }] } } };
    const bundledPestWaspData = { result: { pricingMetadata: { memberFreeTier1Wasp: false }, lineItems: [{ service: 'stinging_insect', price: 0, includedOnProgram: true, freeWithRecurringPestApplied: true }] } };

    // 1 standalone perk visit linked to EST_A + 1 unlinked $0 comp + 1 bundled recurring-pest $0 visit + EST_A dup + EST_B open free wasp = 2 used (bundled & unlinked comp excluded!)
    const dbOk = makeMockDb({
      visits: [
        { id: 'v1', source_estimate_id: EST_A, source_estimate_data: standaloneFreeWaspData },
        { id: 'v-comp', source_estimate_id: null, source_estimate_data: null },
        { id: 'v-bundled', source_estimate_id: 'est-bundled', source_estimate_data: bundledPestWaspData },
      ],
      estimates: [
        { id: EST_A, estimate_data: standaloneFreeWaspData },
        { id: EST_B, estimate_data: standaloneFreeWaspData },
        // Revised paid estimate with stale $0 engineResult must NOT consume allowance
        {
          id: 'est-revised-paid',
          estimate_data: {
            result: { pricingMetadata: { memberFreeTier1Wasp: false }, oneTime: { specItems: [{ service: 'stinging_insect', price: 127.5, memberFreeTier1WaspApplied: false }] } },
            engineResult: { pricingMetadata: { memberFreeTier1Wasp: true }, lineItems: [{ service: 'stinging_insect', price: 0, memberFreeTier1WaspApplied: true }] },
          },
        },
      ],
    });
    const usage = await loadMemberFreeTier1WaspUsage(dbOk, { customerId: CUSTOMER_UUID, now: new Date('2026-06-15T15:00:00Z') });
    expect(usage).toEqual({
      available: true,
      year: 2026,
      cap: MEMBER_FREE_TIER1_WASP_YEARLY_CAP,
      usedCount: 2,
      remaining: 0,
    });
    // Schema & cross-year check: visits filter strictly on ss.estimated_price = 0 and join estimates; open/pending-delivery offers ('sending', unaccepted 'scheduled') stay reserved across New Year
    expect(dbOk._recorded.some((r) => String(r.table).startsWith('scheduled_services') && r.method === 'where' && r.args[0] === 'ss.estimated_price' && r.args[1] === 0)).toBe(true);
    expect(dbOk._recorded.some((r) => String(r.table).startsWith('scheduled_services') && r.method === 'leftJoin' && r.args[0] === 'estimates as se')).toBe(true);
    expect(dbOk._recorded.some((r) => r.table === 'estimates' && r.method === 'whereIn' && Array.isArray(r.args[1]) && r.args[1].includes('sending') && r.args[1].includes('send_failed') && r.args[1].includes('draft'))).toBe(true);
    expect(estimateHasMemberFreeWaspLine({ sendSnapshot: { memberFreeTier1Wasp: true } })).toBe(true);
    // Client-supplied opts.now cannot spoof preview usage year
    process.env.GATE_MEMBER_FREE_TIER1_WASP = 'true';
    const spoofedPreview = await attachMemberFreeWaspUsageForQuote(makeMockDb(), baseStandaloneWaspInput(), { customerId: CUSTOMER_UUID, now: new Date('1999-01-01T15:00:00Z') }, null, new Date('2026-06-15T15:00:00Z'));
    expect(spoofedPreview.memberFreeTier1WaspUsage.year).toBe(2026);
    expect(dbOk._recorded.some((r) => r.table === 'estimates' && r.method === 'where' && r.args[0] === 'status' && r.args[1] === 'scheduled')).toBe(true);
    // Verify December open offer remains counted on January 5 (only committed rows carry the year date filter)
    const janDb = makeMockDb({
      visits: [],
      estimates: [{ id: 'est-dec-open', status: 'scheduled', accepted_at: null, created_at: '2026-12-20T15:00:00Z', expires_at: '2027-01-20T15:00:00Z', estimate_data: standaloneFreeWaspData }],
    });
    const janUsage = await loadMemberFreeTier1WaspUsage(janDb, { customerId: CUSTOMER_UUID, now: new Date('2027-01-05T15:00:00Z') });
    expect(janUsage).toEqual({ available: true, year: 2027, cap: 2, usedCount: 1, remaining: 1 });
    // Verify only 1 year-bound whereRaw exists on estimates (inside committedInYear, NOT after openOffer)
    const estDateFilters = janDb._recorded.filter((r) => r.table === 'estimates' && r.method === 'whereRaw' && /COALESCE\(accepted_at/.test(String(r.args[0])));
    const estOpenFilterIdx = janDb._recorded.findIndex((r) => r.table === 'estimates' && r.method === 'whereIn' && Array.isArray(r.args[1]) && r.args[1].includes('sending'));
    const estDateFilterIdx = janDb._recorded.findIndex((r) => r.table === 'estimates' && r.method === 'whereRaw' && /COALESCE\(accepted_at/.test(String(r.args[0])));
    expect(estDateFilters).toHaveLength(1);
    expect(estDateFilterIdx).toBeLessThan(estOpenFilterIdx);

    // Extension, send, and unarchive paths all reacquire the allowance under lock and reject with 409 once 2 replacements hold both slots
    const expiredOrArchivedRow = { id: '44444444-4444-4444-8444-444444444444', customer_id: CUSTOMER_UUID, status: 'draft', estimate_data: standaloneFreeWaspData };
    await expect(assertMemberFreeWaspAllowanceForExtensionInTrx(dbOk, {
      estimate: { ...expiredOrArchivedRow, status: 'expired' },
      anchor: { estimate_data: standaloneFreeWaspData },
      now: new Date('2026-06-15T15:00:00Z'),
    })).rejects.toMatchObject({ statusCode: 409, code: 'MEMBER_FREE_WASP_YEARLY_CAP_REACHED' });
    await expect(assertMemberFreeWaspRowsInTrx(dbOk, [expiredOrArchivedRow], new Date('2026-06-15T15:00:00Z')))
      .rejects.toMatchObject({ statusCode: 409, code: 'MEMBER_FREE_WASP_YEARLY_CAP_REACHED' });
    dbOk.transaction = async (cb) => cb(dbOk);
    const nowJune = new Date('2026-06-15T15:00:00Z');
    await expect(runUnarchiveWithMemberWaspGuard(dbOk, { ...expiredOrArchivedRow, expires_at: '2026-06-30T15:00:00Z' }, jest.fn(), nowJune))
      .rejects.toMatchObject({ statusCode: 409, code: 'MEMBER_FREE_WASP_YEARLY_CAP_REACHED' });
    // Restoring terminal/expired archived records (declined, expired, accepted) skips allowance reservation so history can be restored
    const writeUnarchiveMock = jest.fn(async () => [{ id: expiredOrArchivedRow.id }]);
    for (const terminalRow of [
      { ...expiredOrArchivedRow, status: 'declined' },
      { ...expiredOrArchivedRow, status: 'expired' },
      { ...expiredOrArchivedRow, status: 'accepted', accepted_at: '2026-05-01T15:00:00Z' },
      { ...expiredOrArchivedRow, status: 'draft', expires_at: '2026-06-01T15:00:00Z' },
    ]) {
      await expect(runUnarchiveWithMemberWaspGuard(dbOk, terminalRow, writeUnarchiveMock, nowJune)).resolves.toHaveLength(1);
    }
    expect(writeUnarchiveMock).toHaveBeenCalledTimes(4);

    // Standalone $0 member wasp quote is classified as structural one-time-only (not recurring), suppresses recurring conversion, and bills $0 on completion even for per-application customers
    process.env.GATE_MEMBER_FREE_TIER1_WASP = 'true';
    const freeEstForPublic = generateEstimate(baseStandaloneWaspInput({
      memberFreeTier1WaspUsage: { available: true, year: 2026, cap: 2, usedCount: 0, remaining: 2 },
    }));
    const freeEstData = { result: mapV1ToLegacyShape(freeEstForPublic), engineResult: freeEstForPublic };
    expect(isStructuralOneTimeOnlyEstimate(freeEstData, { monthly_total: 0, annual_total: 0, onetime_total: 0 })).toBe(true);
    expect(estimateConverter.shouldSuppressRecurringConversion({
      billingTerm: 'standard',
      monthlyRate: 0,
      annualTotal: 0,
      oneTimeTotal: 0,
      recurringServices: [],
      estimateData: freeEstData,
    })).toBe(true);
    const grossBase = memberFreeWaspGrossPrice(freeEstData);
    expect(grossBase).toBe(150);
    // commitReservation price helper stamps estimated_price=0, primary_line_price=150, and offsetting fixed_amount line_discount_* so adding a $25 add-on prices the visit at $25 (not $175)
    const commitUpdates = {};
    stampCommittedVisitPrice(commitUpdates, 0, { estimate_data: freeEstData });
    expect(commitUpdates).toEqual({
      estimated_price: 0,
      primary_line_price: 150,
      line_discount_id: null,
      line_discount_name: 'Recurring Pest Member — Free Tier-1 Wasp (2/yr)',
      line_discount_type: 'fixed_amount',
      line_discount_amount: 150,
      line_discount_dollars: 150,
    });
    const { resolveUpdateDetailsAddonFinancials } = require('../routes/admin-schedule')._test;
    const withAddon = await resolveUpdateDetailsAddonFinancials({
      db: makeMockDb(),
      existing: { ...commitUpdates, service_key_snapshot: 'bee_wasp_removal', service_category_snapshot: 'specialty' },
      updates: {},
      primaryGross: commitUpdates.primary_line_price,
      normalizedAddons: [{ base: 25, price: 25, serviceKey: 'fire_ant_spot', serviceCategory: 'specialty' }],
      effDiscountType: null,
      effDiscountAmount: null,
      effMaxDiscountDollars: null,
      effServiceKeyFilter: null,
      effServiceCategoryFilter: null,
      appointmentDiscountId: null,
    });
    expect(withAddon.financials.price).toBe(25);
    const nonWaspZero = {};
    stampCommittedVisitPrice(nonWaspZero, 0, { estimate_data: { result: { lineItems: [{ service: 'lawn_care', price: 95 }] } } });
    expect(nonWaspZero).toEqual({});
    const positiveUpdates = {};
    stampCommittedVisitPrice(positiveUpdates, 127.5, null);
    expect(positiveUpdates).toEqual({ estimated_price: 127.5 });
    // With estimated_price=0 and primary_line_price=150 persisted by commitReservation, completion billing stays $0 for per-application and monthly members alike (even when GATE_STAMPED_ZERO_FREE is off)
    expect(completionInvoiceAmount({
      estimatedPrice: 0,
      primaryLinePrice: grossBase,
      isCallback: false,
      perApplicationBilling: true,
      perApplicationFee: 112,
      monthlyRate: 38,
      billingMode: 'per_application',
      serviceType: 'Bee / Wasp Removal',
    })).toBe(0);
    expect(completionInvoiceAmount({
      estimatedPrice: 0,
      primaryLinePrice: grossBase,
      isCallback: false,
      perApplicationBilling: false,
      perApplicationFee: null,
      monthlyRate: 59,
      billingMode: 'monthly_membership',
      serviceType: 'Bee / Wasp Removal',
    })).toBe(0);

    // Missing database or invalid customerId fails closed (available: false, remaining: 0)
    expect(await loadMemberFreeTier1WaspUsage(null, { customerId: CUSTOMER_UUID })).toMatchObject({ available: false, remaining: 0 });
    expect(await loadMemberFreeTier1WaspUsage(dbOk, { customerId: 'not-a-uuid' })).toMatchObject({ available: false, remaining: 0 });

    // Acceptance booking-card extractor carries standalone $0 member wasp visit as schedulable work (never refuses as comped)
    process.env.GATE_MEMBER_FREE_TIER1_WASP = 'true';
    const freeEst = generateEstimate(baseStandaloneWaspInput({
      memberFreeTier1WaspUsage: { available: true, year: 2026, cap: 2, usedCount: 0, remaining: 2 },
    }));
    const freeMapped = mapV1ToLegacyShape(freeEst);
    const cardEffects = oneTimeLineEffects({
      onetime_total: 0,
      estimate_data: { result: freeMapped, engineResult: freeEst },
    }, estimateConverter);
    expect(cardEffects.refusal).toBeNull();
    expect(cardEffects.lines).toHaveLength(1);
    expect(cardEffects.lines[0]).toMatchObject({
      kind: 'one_time_line',
      name: 'Stinging Insect',
      amount: 0,
      consequence: 'schedule_and_invoice_by_hand',
    });

    expect(estimateHasMemberFreeWaspLine({
      result: { pricingMetadata: { memberFreeTier1Wasp: false }, oneTime: { specItems: [{ service: 'stinging_insect', price: 127.5 }] } },
      engineResult: { pricingMetadata: { memberFreeTier1Wasp: true }, lineItems: [{ service: 'stinging_insect', price: 0, memberFreeTier1WaspApplied: true }] },
    })).toBe(false);

    // Transaction guard locks per (customer, ET year) and refuses concurrent 3rd free offer with 409
    await expect(assertMemberFreeWaspAllowanceInTrx(dbOk, {
      customerId: CUSTOMER_UUID,
      estimateData: { result: { oneTime: { specItems: [{ service: 'stinging_insect', price: 0, memberFreeTier1WaspApplied: true }] } } },
      now: new Date('2026-06-15T15:00:00Z'),
    })).rejects.toMatchObject({ statusCode: 409, code: 'MEMBER_FREE_WASP_YEARLY_CAP_REACHED' });
    expect(dbOk._recorded.some((r) => r.method === 'raw' && /pg_advisory_xact_lock/.test(String(r.args[0])))).toBe(true);

    // Save path ignores body.reviseEstimateId when storedEstimateRow is absent
    process.env.GATE_MEMBER_FREE_TIER1_WASP = 'true';
    const dbSave = makeMockDb();
    await resolveMemberFreeWaspUsageForSave(dbSave, { engineRequest: { selectedServices: ['STING'] } }, { customerId: CUSTOMER_UUID, reviseEstimateId: EST_A }, { priorQualifyingServices: ['pest_control'], storedEstimateRow: null });
    expect(dbSave._recorded.some((r) => r.table === 'estimates' && r.method === 'whereNot' && r.args[1] === EST_A)).toBe(false);

    // Fail-closed on DB error
    const usageErr = await loadMemberFreeTier1WaspUsage(makeMockDb({ fail: true }), { customerId: CUSTOMER_UUID });
    expect(usageErr.available).toBe(false);
    expect(usageErr.remaining).toBe(0);

    // attachMemberFreeWaspUsageForQuote skips DB completely when gate is OFF and strips forged usage
    delete process.env.GATE_MEMBER_FREE_TIER1_WASP;
    const attachedOff = await attachMemberFreeWaspUsageForQuote(makeMockDb({ fail: true }), {
      priorQualifyingServices: ['pest_control'],
      services: { stinging: { species: 'PAPER_WASP', tier: 1 } },
      memberFreeTier1WaspUsage: { available: true, usedCount: 0, cap: 2 },
    }, { customerId: CUSTOMER_UUID });
    expect(attachedOff.memberFreeTier1WaspUsage).toBeUndefined();
  });

  test('specialty Action Inbox alerts flag 4h+ unsent drafts & 24h+ viewed quotes, skip superseded/non-specialty/test rows, and fail soft', async () => {
    const now = new Date('2026-12-02T20:00:00Z');
    const hoursAgo = (h) => new Date(now.getTime() - h * 3600 * 1000).toISOString();

    expect(isSpecialtyHouseholdEstimate({ estimate_data: { result: { lineItems: [{ service: 'bed_bug' }] } } })).toBe(true);
    expect(isSpecialtyHouseholdEstimate({ estimate_data: { engineRequest: { selectedServices: ['FLEA'] } } })).toBe(true);
    expect(isSpecialtyHouseholdEstimate({ estimate_data: null, service_interest: 'Yellow Jacket Nest Removal' })).toBe(true);
    expect(isSpecialtyHouseholdEstimate({ estimate_data: { result: { lineItems: [{ service: 'lawn_care' }] } }, service_interest: 'Flea' })).toBe(false);
    // Revised lawn quote retaining stale flea engineResult must NOT be classified as specialty
    expect(isSpecialtyHouseholdEstimate({
      estimate_data: {
        result: { recurring: { services: [{ service: 'lawn_care' }] } },
        engineResult: { lineItems: [{ service: 'flea' }] },
      },
    })).toBe(false);
    expect(isSpecialtyHouseholdEstimate({ estimate_data: null, service_interest: 'Tick Control Yard' })).toBe(false);

    const drafts = [
      { id: 'd-old-bb', status: 'draft', customer_id: 'c1', customer_name: 'Jane Real', property_id: 'p1', address: '100 Main St', created_at: hoursAgo(6), onetime_total: 449, estimate_data: { result: { lineItems: [{ service: 'bed_bug' }] } } },
      { id: 'd-fresh-wasp', status: 'draft', customer_id: 'c2', customer_name: 'Bob Fresh', created_at: hoursAgo(2), onetime_total: 275, service_interest: 'Wasp nest' },
      { id: 'd-superseded', status: 'draft', customer_id: 'c3', customer_name: 'Sam Sent', property_id: 'p3', address: '300 Oak Ave', created_at: hoursAgo(10), onetime_total: 350, service_interest: 'Flea treatment' },
      { id: 'd-lawn', status: 'draft', customer_id: 'c4', customer_name: 'Liam Lawn', created_at: hoursAgo(8), annual_total: 900, estimate_data: { result: { lineItems: [{ service: 'lawn_care' }] } } },
    ];
    const laterSent = [
      // Matching specialty family (flea) supersedes d-superseded
      { id: 's-new', status: 'sent', customer_id: 'c3', property_id: 'p3', address: '300 Oak Ave', created_at: hoursAgo(5), sent_at: hoursAgo(5), service_interest: 'Flea Elimination' },
      // Unrelated lawn quote at d-old-bb's property must NOT hide the bed bug draft
      { id: 's-lawn-unrelated', status: 'sent', customer_id: 'c1', property_id: 'p1', address: '100 Main St', created_at: hoursAgo(2), sent_at: hoursAgo(2), estimate_data: { result: { lineItems: [{ service: 'lawn_care' }] } } },
    ];
    expect(filterSpecialtyUnsentDrafts(drafts, laterSent, { now }).map((r) => r.id)).toEqual(['d-old-bb']);

    const viewed = [
      { id: 'v-old-flea', status: 'viewed', customer_id: 'c5', customer_name: 'Pat Viewed', property_id: 'p5', address: '500 Pine Rd', viewed_at: hoursAgo(30), created_at: hoursAgo(36), onetime_total: 310, estimate_data: { result: { lineItems: [{ service: 'flea_package' }] } } },
      { id: 'v-fresh-wasp', status: 'viewed', customer_id: 'c6', customer_name: 'Recent View', viewed_at: hoursAgo(12), created_at: hoursAgo(15), onetime_total: 275, service_interest: 'Paper wasp' },
      { id: 'v-superseded', status: 'viewed', customer_id: 'c7', customer_name: 'Accepted Later', property_id: 'p7', address: '700 Palm Dr', viewed_at: hoursAgo(40), created_at: hoursAgo(48), onetime_total: 449, service_interest: 'Bed bug' },
      // Grouped sibling A viewed at -36h; sibling B was created EARLIER (-50h) and accepted AFTER view (-10h) -> A must be suppressed!
      { id: 'v-group-a', status: 'viewed', customer_id: 'c8', customer_name: 'Group Alt', estimate_group_id: 'grp-1', property_id: 'p8', address: '800 Bay Blvd', viewed_at: hoursAgo(36), created_at: hoursAgo(50), onetime_total: 449, estimate_data: { result: { lineItems: [{ service: 'bed_bug' }] } } },
    ];
    const laterAccepted = [
      { id: 'a-new', status: 'accepted', customer_id: 'c7', property_id: 'p7', address: '700 Palm Dr', created_at: hoursAgo(20), accepted_at: hoursAgo(20), service_interest: 'Bed bug treatment' },
      { id: 'a-lawn-unrelated', status: 'accepted', customer_id: 'c5', property_id: 'p5', address: '500 Pine Rd', created_at: hoursAgo(10), accepted_at: hoursAgo(10), estimate_data: { result: { lineItems: [{ service: 'lawn_care' }] } } },
      // Scheduled-for-delivery sibling with NO accepted_at must NOT suppress v-old-flea
      { id: 's-future-delivery', status: 'scheduled', customer_id: 'c5', property_id: 'p5', address: '500 Pine Rd', created_at: hoursAgo(10), updated_at: hoursAgo(5), accepted_at: null, estimate_data: { result: { lineItems: [{ service: 'flea_package' }] } } },
      { id: 'a-group-b', status: 'accepted', customer_id: 'c8', estimate_group_id: 'grp-1', property_id: 'p8', address: '800 Bay Blvd', created_at: hoursAgo(50), accepted_at: hoursAgo(10), estimate_data: { result: { lineItems: [{ service: 'bed_bug' }] } } },
    ];
    expect(filterSpecialtyViewedUnaccepted(viewed, laterAccepted, { now }).map((r) => r.id)).toEqual(['v-old-flea']);

    // appendSpecialtyQuoteAlerts emits both alerts and fails soft on DB error
    const alerts = [];
    const failures = [];
    const failingDb = () => { throw new Error('boom'); };
    await appendSpecialtyQuoteAlerts(alerts, failures, { conn: failingDb, now });
    expect(alerts).toEqual([]);
    expect(failures.map((f) => f.id)).toEqual(['specialty_unsent_drafts_4h', 'specialty_viewed_unaccepted_24h']);
  });
});
