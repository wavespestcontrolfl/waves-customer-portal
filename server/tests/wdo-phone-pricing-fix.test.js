'use strict';

// Guards for 2026-12-15 WDO phone pricing lesson:
// 1. Unquoted WDO phone bookings on production's pricing_type='variable' catalog row
//    resolve the $150-$275 home-size/construction table price (wdoCallBookingPrice).
// 2. Any WDO call with price discussion or unresolved/hedged/declined/invalid quote
//    evidence holds estimated_price=null (never overwrites with $250 catalog or
//    auto-invoices an unaccepted non-final estimate).
// 3. Hedged single agent WDO quotes (Jessica H. shape: "Um, probably looking at like 175.",
//    service_intent='inspection_only', secondary_categories=['termite'], price_offered_by_staff=false)
//    ring the read-only 15-minute call-booking-check Schedule price bell so staff confirms
//    the price before billing.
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

  test('unquoted WDO call on variable catalog row resolves catalog fallback and then WDO table price', async () => {
    const resolved = resolveCallBookingPrice({ quotedPrice: null, catalogRow: PROD_WDO_ROW, v2Extraction: null });
    expect(resolved).toEqual({ price: 250, source: 'catalog' });
    const withTable = await wdoCallBookingPrice(resolved, {
      catalogRow: PROD_WDO_ROW,
      linkage: { propertyId: null, address: ADDRESS },
    });
    expect(withTable).toMatchObject({ price: 150, source: 'wdo_table' });
    expect(callBookingPriceNote(withTable)).toBe('Price by home size and construction: $150.00.');

    // Unquoted V2 extraction with price_discussed=false also resolves the table price.
    const unquotedV2 = {
      scheduling: { status: 'confirmed', caller_accepted_slot: true, agent_committed_booking: true },
      service_request: {
        quoted_price_usd: null,
        price_discussed: false,
        price_is_final: null,
        price_offered_by_staff: null,
        price_accepted_by_caller: null,
        price: null,
        prices: [],
        specific_service_name: 'WDO Inspection Service',
        service_intent: 'inspection_only',
      },
    };
    expect(resolveCallBookingPrice({ quotedPrice: null, catalogRow: PROD_WDO_ROW, v2Extraction: unquotedV2 }))
      .toEqual({ price: 250, source: 'catalog' });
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
          evidence_quote: 'Um, probably looking at like 175.',
        },
        prices: [],
        secondary_categories: ['termite'],
        specific_service_name: 'WDO Inspection Service',
        primary_service_category: 'wdo',
        service_intent: 'inspection_only',
      },
    };
    // Booking never auto-bills an unaccepted non-final hedged quote and never overwrites with $250.
    expect(resolveCallBookingPrice({ quotedPrice: null, catalogRow: PROD_WDO_ROW, v2Extraction: hedgedV2 }))
      .toEqual({ price: null, source: null });

    // Read-only Schedule price bell catches the blank-price WDO visit and surfaces $175 for staff confirmation.
    const visit = {
      id: 'visit-jessica',
      visit_date: '2026-11-24',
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
    expect(priceDetailFor({ visit, amount: 175, name: 'Jessica H.', callerAccepted: false })).toContain('$175');

    // Declined quotes, ranges, and non-inspection conflicting intents do NOT ring the WDO price bell.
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
    expect(resolveCallBookingPrice({ quotedPrice: null, catalogRow: PROD_RODENT_INSP_ROW, v2Extraction: null }))
      .toEqual({ price: null, source: null });
  });
});
