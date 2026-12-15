'use strict';

// Guards for WDO phone pricing on production's pricing_type='variable' catalog row:
// 1. Verified unquoted WDO phone bookings (V2 price_discussed=false, zero unresolved
//    quote signals) resolve the $150-$275 home-size/construction table price.
// 2. Missing V2 extraction (legacy/shadow routing) and any unresolved quote judgment,
//    quote_requested, hedged/declined/invalid quote, or incomplete discussion stay null
//    (never silently fall back to $250 catalog or auto-invoice unconfirmed quotes).
// 3. Hedged single agent WDO quotes on confirmed bookings (inspection_only, optional
//    termite secondary tag, price_offered_by_staff=false) ring the read-only 15-minute
//    call-booking-check Schedule price bell so staff confirms the price before billing.
// 4. Implicit evidence amount matching compares exact integer cents (rejects $175.01 vs $175).

const mockLookup = jest.fn();
jest.mock('../services/service-report/start-offer-lookup', () => ({
  strictCacheOnlyPropertyLookup: (...args) => mockLookup(...args),
}));

const { resolveCallBookingPrice } = require('../services/call-booking-catalog');
const { wdoCallBookingPrice, callBookingPriceNote } = require('../services/wdo-booking-price');
const { _private: { judgePrice, priceDetailFor } } = require('../services/call-booking-check');

const PROD_WDO_ROW = {
  id: 'svc-wdo-prod',
  service_key: 'wdo_inspection',
  name: 'WDO Inspection Service',
  short_name: 'WDO Inspection',
  category: 'termite',
  billing_type: 'one_time',
  pricing_type: 'variable',
  base_price: '250.00',
};

const PROD_RODENT_INSP_ROW = {
  id: 'svc-rodent-insp',
  service_key: 'rodent_inspection',
  name: 'Rodent Inspection Service',
  short_name: 'Rodent Insp',
  category: 'rodent',
  billing_type: 'one_time',
  pricing_type: 'variable',
  base_price: '75.00',
};

const ADDRESS = { line1: '100 Sample Way', line2: '', city: 'Palmetto', state: 'FL', zip: '34221' };
const BILLING = new Map([['wdo inspection service', 'one_time']]);

const VERIFIED_UNQUOTED_WDO_V2 = {
  scheduling: { status: 'confirmed', caller_accepted_slot: true, agent_committed_booking: true },
  service_request: {
    quoted_price_usd: null,
    price_discussed: false,
    quote_requested: false,
    quote_promised: false,
    price_is_final: null,
    price_offered_by_staff: null,
    price_accepted_by_caller: null,
    price: null,
    prices: [],
    specific_service_name: 'WDO Inspection Service',
    service_intent: 'inspection_only',
  },
};

describe('WDO phone pricing fix on production pricing_type=variable catalog row', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLookup.mockResolvedValue({
      enriched: {
        living_area_sqft: 1644,
        exterior_wall_type: 'Concrete Block',
        foundation_type: 'Slab',
        field_confidence: { living_area_sqft: 'high', exterior_wall_type: 'high', foundation_type: 'high' },
      },
    });
  });

  test('verified unquoted WDO call (price_discussed=false) resolves catalog fallback and WDO table price; missing V2 fails closed', async () => {
    const resolved = resolveCallBookingPrice({ quotedPrice: null, catalogRow: PROD_WDO_ROW, v2Extraction: VERIFIED_UNQUOTED_WDO_V2 });
    expect(resolved).toEqual({ price: 250, source: 'catalog' });
    const withTable = await wdoCallBookingPrice(resolved, {
      catalogRow: PROD_WDO_ROW,
      linkage: { propertyId: null, address: ADDRESS },
    });
    expect(withTable).toMatchObject({ price: 150, source: 'wdo_table' });
    expect(callBookingPriceNote(withTable)).toBe('Price by home size and construction: $150.00.');

    // Missing V2 extraction (legacy/shadow routing) MUST fail closed to null (never assume unquoted).
    expect(resolveCallBookingPrice({ quotedPrice: null, catalogRow: PROD_WDO_ROW, v2Extraction: null }))
      .toEqual({ price: null, source: null });

    // Unresolved judgments (false instead of null), quote_requested, estimate_response, or accepted null-amount term block fallback.
    for (const patch of [
      { price_discussed: null },
      { quote_requested: true },
      { estimate_response: 'accepted' },
      { price_is_final: false },
      { price_offered_by_staff: false },
      { price_accepted_by_caller: false },
      { price: { amount_usd: null, amount_max_usd: null, accepted: true } },
    ]) {
      const blockedV2 = {
        ...VERIFIED_UNQUOTED_WDO_V2,
        service_request: { ...VERIFIED_UNQUOTED_WDO_V2.service_request, ...patch },
      };
      expect(resolveCallBookingPrice({ quotedPrice: null, catalogRow: PROD_WDO_ROW, v2Extraction: blockedV2 }))
        .toEqual({ price: null, source: null });
    }

    // Explicitly waived / no-charge WDO booking (where V2 sets price_discussed=false) MUST NOT become billable.
    expect(resolveCallBookingPrice({
      quotedPrice: null,
      catalogRow: PROD_WDO_ROW,
      v2Extraction: VERIFIED_UNQUOTED_WDO_V2,
      transcript: 'Agent: We will do the WDO inspection at no charge since you are already a customer.',
    })).toEqual({ price: null, source: null });
    expect(resolveCallBookingPrice({
      quotedPrice: null,
      catalogRow: PROD_WDO_ROW,
      v2Extraction: { ...VERIFIED_UNQUOTED_WDO_V2, meta: { call_summary: 'Booked a complimentary WDO inspection.' } },
    })).toEqual({ price: null, source: null });
  });

  test('hedged unaccepted WDO quote holds estimated_price=null (never auto-billed or overwritten by $250) and rings the Schedule price bell', () => {
    const hedgedV2 = {
      scheduling: { status: 'confirmed', caller_accepted_slot: true, agent_committed_booking: true },
      service_request: {
        quoted_price_usd: null,
        price_discussed: true,
        price_is_final: false,
        price_offered_by_staff: false,
        price_accepted_by_caller: false,
        price: {
          amount_usd: 175,
          amount_max_usd: null,
          unit: 'unknown',
          accepted: false,
          stated_by: 'agent',
          caller_response: 'no_response',
          evidence_quote: 'Probably around 175.',
        },
        prices: [],
        secondary_categories: ['termite'],
        specific_service_name: 'WDO Inspection Service',
        primary_service_category: 'wdo',
        service_intent: 'inspection_only',
      },
    };
    expect(resolveCallBookingPrice({ quotedPrice: null, catalogRow: PROD_WDO_ROW, v2Extraction: hedgedV2 }))
      .toEqual({ price: null, source: null });

    const visit = {
      id: 'visit-wdo-1',
      visit_date: '2026-12-10',
      service_type: 'WDO Inspection Service',
      row_name: 'WDO Inspection Service',
      row_service_key: 'wdo_inspection',
      row_billing_type: 'one_time',
      estimated_price: null,
      create_invoice_on_complete: false,
      v2_extraction_status: 'valid',
      ai_extraction_enriched: hedgedV2,
    };
    expect(judgePrice(visit, BILLING)).toEqual({ verdict: 'problem', amount: 175, callerAccepted: false });
    expect(priceDetailFor({ visit, amount: 175, name: 'Pat Synthetic', callerAccepted: false })).toContain('$175');

    // Declined quotes, ranges, extra services, and second accepted null-amount fees do NOT ring the WDO price bell.
    const declinedVisit = {
      ...visit,
      ai_extraction_enriched: {
        ...hedgedV2,
        service_request: { ...hedgedV2.service_request, price: { ...hedgedV2.service_request.price, caller_response: 'declined' } },
      },
    };
    expect(judgePrice(declinedVisit, BILLING)).toEqual({ verdict: 'unknown' });

    const rangeVisit = {
      ...visit,
      ai_extraction_enriched: {
        ...hedgedV2,
        service_request: { ...hedgedV2.service_request, price: { ...hedgedV2.service_request.price, amount_max_usd: 225 } },
      },
    };
    expect(judgePrice(rangeVisit, BILLING)).toEqual({ verdict: 'unknown' });

    const extraServiceVisit = {
      ...visit,
      ai_extraction_enriched: {
        ...hedgedV2,
        service_request: { ...hedgedV2.service_request, secondary_categories: ['lawn_care'] },
      },
    };
    expect(judgePrice(extraServiceVisit, BILLING)).toEqual({ verdict: 'unknown' });

    const extraAcceptedNullFeeVisit = {
      ...visit,
      ai_extraction_enriched: {
        ...hedgedV2,
        service_request: {
          ...hedgedV2.service_request,
          prices: [
            hedgedV2.service_request.price,
            { amount_usd: null, amount_max_usd: null, unit: 'one_time', accepted: true, stated_by: 'agent', caller_response: 'accepted' },
          ],
        },
      },
    };
    expect(judgePrice(extraAcceptedNullFeeVisit, BILLING)).toEqual({ verdict: 'unknown' });
  });

  test('declined ranges, invalid quotes ($15), disputed accepted quotes, and incomplete price discussions never fall through to $250 catalog', () => {
    const baseV2 = {
      scheduling: { status: 'confirmed', caller_accepted_slot: true, agent_committed_booking: true },
      service_request: {
        quoted_price_usd: null,
        price_is_final: false,
        price_offered_by_staff: false,
        price_accepted_by_caller: false,
        prices: [],
        secondary_categories: [],
        specific_service_name: 'WDO Inspection Service',
        primary_service_category: 'wdo',
        service_intent: 'inspection_only',
      },
    };
    const cases = [
      { ...baseV2, service_request: { ...baseV2.service_request, price: { amount_usd: 175, amount_max_usd: 225, unit: 'one_time', stated_by: 'agent', caller_response: 'declined', evidence_quote: '$175 to $225' } } },
      { ...baseV2, service_request: { ...baseV2.service_request, price: { amount_usd: 15, amount_max_usd: null, unit: 'one_time', stated_by: 'agent', caller_response: 'no_response', evidence_quote: '$15' } } },
      { ...baseV2, service_request: { ...baseV2.service_request, price: { amount_usd: null, amount_max_usd: null, unit: 'one_time', stated_by: 'agent', caller_response: 'no_response', evidence_quote: 'We can do the WDO for $175.' } } },
      { ...baseV2, service_request: { ...baseV2.service_request, price_discussed: true, price: { amount_usd: null, amount_max_usd: null, unit: 'unknown', stated_by: 'agent', caller_response: 'no_response', evidence_quote: null } } },
      { ...baseV2, service_request: { ...baseV2.service_request, quoted_price_usd: 175, price_is_final: false, price_offered_by_staff: true, price_accepted_by_caller: true, price: { amount_usd: 175, amount_max_usd: null, unit: 'one_time', accepted: true, stated_by: 'agent', caller_response: 'accepted', evidence_quote: 'It is $175.' } } },
    ];
    for (const v2Extraction of cases) {
      expect(resolveCallBookingPrice({ quotedPrice: null, catalogRow: PROD_WDO_ROW, v2Extraction }))
        .toEqual({ price: null, source: null });
    }
    expect(resolveCallBookingPrice({ quotedPrice: 15, catalogRow: PROD_WDO_ROW, v2Extraction: null }))
      .toEqual({ price: null, source: null });
  });

  test('implicit final unhedged quote compares integer cents (rejects $175.01 evidence against $175 amount)', () => {
    const pennyMismatchV2 = {
      scheduling: { status: 'confirmed', caller_accepted_slot: true, agent_committed_booking: true },
      service_request: {
        quoted_price_usd: null,
        price_is_final: true,
        price_offered_by_staff: true,
        price_accepted_by_caller: null,
        price: {
          amount_usd: 175,
          amount_max_usd: null,
          unit: 'one_time',
          stated_by: 'agent',
          caller_response: 'no_response',
          evidence_quote: 'It is $175.01.',
        },
        prices: [],
        secondary_categories: [],
        specific_service_name: 'WDO Inspection Service',
        service_intent: 'inspection_only',
      },
    };
    expect(resolveCallBookingPrice({ quotedPrice: null, catalogRow: PROD_WDO_ROW, v2Extraction: pennyMismatchV2 }))
      .toEqual({ price: null, source: null });
  });

  test('non-WDO variable one-time service stays unpriced when unquoted (no unintended widening)', () => {
    expect(resolveCallBookingPrice({ quotedPrice: null, catalogRow: PROD_RODENT_INSP_ROW, v2Extraction: VERIFIED_UNQUOTED_WDO_V2 }))
      .toEqual({ price: null, source: null });
  });
});
