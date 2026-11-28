'use strict';

const {
  hasConfirmedBookingOnCall,
  shouldSuppressDraftForAgreedPrice,
} = require('../utils/call-agreed-price');
const {
  askedServiceLinesRequired,
  askedRequiredLinesForPromise,
  estimateCoversAllAskedLines,
  estimatesCoverAskedLines,
  findCoveringEstimate,
  missingAskedServiceLines,
} = require('../services/call-estimate-service-match');
const { _private: { applyVerbalPriceReviewNotice, applyVerbalPriceReviewToReusedDraft } } = require('../services/estimator-engine');

describe('PR C1b: Unbooked written-quote-promised exception for verbal price quotes', () => {
  const agreed = { amount: 250, unit: 'one_time' };

  test('ALWAYS suppresses drafting when a visit is confirmed/booked on the call (2026-09-24 ruling preserved)', () => {
    expect(hasConfirmedBookingOnCall({ appointment_confirmed: true }, null)).toBe(true);
    expect(hasConfirmedBookingOnCall({}, { scheduling: { status: 'confirmed' } })).toBe(true);
    // Unconfirmed proposed slot is NOT a confirmed booking (must not leave caller with neither booking nor draft)
    expect(hasConfirmedBookingOnCall({}, { scheduling: { status: 'proposed', agent_committed_booking: true } })).toBe(false);

    expect(shouldSuppressDraftForAgreedPrice({
      agreedPrice: agreed,
      quotePromised: true,
      extracted: { appointment_confirmed: true },
      v2Extraction: { scheduling: { status: 'confirmed' } },
    })).toBe(true);

    // V2 scheduling status is authoritative: legacy appointment_confirmed=true must NOT suppress
    // drafting when V2 reports an unbooked proposed slot
    expect(hasConfirmedBookingOnCall(
      { appointment_confirmed: true },
      { scheduling: { status: 'proposed', agent_committed_booking: true } },
    )).toBe(false);
    expect(shouldSuppressDraftForAgreedPrice({
      agreedPrice: agreed,
      quotePromised: true,
      extracted: { appointment_confirmed: true },
      v2Extraction: { scheduling: { status: 'proposed', agent_committed_booking: true } },
    })).toBe(false);
  });

  test('ALWAYS suppresses drafting when no written quote was promised', () => {
    expect(shouldSuppressDraftForAgreedPrice({
      agreedPrice: agreed,
      quotePromised: false,
      extracted: { appointment_confirmed: false },
      v2Extraction: { scheduling: { status: 'none' } },
    })).toBe(true);
  });

  test('allows drafting for staff review ONLY when NO visit was booked AND staff promised a written quote', () => {
    expect(shouldSuppressDraftForAgreedPrice({
      agreedPrice: agreed,
      quotePromised: true,
      extracted: { appointment_confirmed: false },
      v2Extraction: { scheduling: { status: 'none', agent_committed_booking: false } },
    })).toBe(false);

    expect(shouldSuppressDraftForAgreedPrice({ agreedPrice: null, quotePromised: false })).toBe(false);
  });

  test('applyVerbalPriceReviewNotice elevates green drafts to yellow with verbal price banner and preserves red', async () => {
    const context = {
      call: {
        v2_extraction_status: 'valid',
        ai_extraction_enriched: {
          service_request: { price: { amount_usd: 250, unit: 'one_time', accepted: true } },
        },
      },
    };
    const elevated = applyVerbalPriceReviewNotice({ lane: 'green', reasons: [], causes: [] }, context);
    expect(elevated.lane).toBe('yellow');
    expect(elevated.reasons).toEqual([
      'verbal price discussed on call ($250.00 one-time) — verify written quote matches',
    ]);

    const red = applyVerbalPriceReviewNotice({ lane: 'red', reasons: ['missing address'], causes: [] }, context);
    expect(red.lane).toBe('red');
    expect(red.reasons).toEqual(['missing address']);

    const noV2 = applyVerbalPriceReviewNotice({ lane: 'green', reasons: [] }, {
      call: { v2_extraction_status: 'schema_failed', ai_extraction_enriched: context.call.ai_extraction_enriched },
    });
    expect(noV2.lane).toBe('green');
    expect(noV2.reasons).toEqual([]);

    // Reused editable green draft on reprocessing locks, re-reads live estimate_data (preserving
    // concurrent staff pricing edits/delivery claims), elevates to yellow, and confirms affected > 0
    const updatedPayloads = [];
    const liveEstimateData = {
      staff_price_override: 275,
      delivery_claim: { token: 'claim-1' },
      estimatorEngine: { lane: 'green', reasons: [] },
    };
    const makeTxConn = (liveRow, affectedCount = 1) => {
      const trx = jest.fn(() => ({
        where: jest.fn(() => ({
          forUpdate: jest.fn(() => ({ first: jest.fn().mockResolvedValue(liveRow) })),
          update: jest.fn((patch) => {
            updatedPayloads.push(JSON.parse(patch.estimate_data));
            return Promise.resolve(affectedCount);
          }),
        })),
      }));
      trx.transaction = (fn) => fn(trx);
      return trx;
    };
    const reused = await applyVerbalPriceReviewToReusedDraft(
      { id: 'est-9', status: 'draft', estimate_data: { estimatorEngine: { lane: 'green', reasons: [] } } },
      { lane: 'green', commercialProposal: false },
      context,
      makeTxConn({ id: 'est-9', status: 'draft', estimate_data: liveEstimateData }, 1),
    );
    expect(reused).toMatchObject({
      lane: 'yellow',
      elevated: true,
      notice: 'verbal price discussed on call ($250.00 one-time) — verify written quote matches',
    });
    expect(updatedPayloads).toHaveLength(1);
    expect(updatedPayloads[0]).toMatchObject({
      staff_price_override: 275,
      delivery_claim: { token: 'claim-1' },
      estimatorEngine: {
        lane: 'yellow',
        reasons: ['verbal price discussed on call ($250.00 one-time) — verify written quote matches'],
      },
    });

    // If the draft was already sent concurrently (status !== 'draft' or 0 rows updated), do NOT claim elevation
    const alreadySent = await applyVerbalPriceReviewToReusedDraft(
      { id: 'est-10', status: 'draft', estimate_data: { estimatorEngine: { lane: 'green', reasons: [] } } },
      { lane: 'green', commercialProposal: false },
      context,
      makeTxConn({ id: 'est-10', status: 'sent', estimate_data: liveEstimateData }, 0),
    );
    expect(alreadySent).toMatchObject({ lane: 'green', elevated: false, notice: null });
  });
});

describe('PR C1b: Multi-service and exact estimate coverage matching', () => {
  const v2 = (primary, extra = {}) => ({ service_request: { primary_service_category: primary, ...extra } });

  test('askedServiceLinesRequired expands explicit bundles / separator names while preserving single-service labels (Lawn Pest Control, call 5f7d3fc9)', () => {
    // Single-service catalog labels with no multi-service separator stay single-line (Codex #8819 P2)
    expect(askedServiceLinesRequired(v2('lawn_care', { specific_service_name: 'Lawn Pest Control' }))).toEqual(['lawn']);
    expect(askedServiceLinesRequired(v2('lawn_care', { secondary_categories: ['pest_general'], specific_service_name: 'Lawn Insect Control' }))).toEqual(['lawn']);
    // Explicit bundle or separator-joined multi-service name requires ALL asked lines
    expect(askedServiceLinesRequired(v2('bundled_waveguard', { secondary_categories: ['pest_general', 'lawn_care'] })).sort()).toEqual(['lawn', 'pest']);
    expect(askedServiceLinesRequired(v2('bundled_waveguard', { specific_service_name: 'Lawn Care', secondary_categories: ['pest_general'] })).sort()).toEqual(['lawn', 'pest']);
    expect(askedServiceLinesRequired(v2('bundled_waveguard', { specific_service_name: 'Pest Control + Lawn Care' })).sort()).toEqual(['lawn', 'pest']);
    expect(askedServiceLinesRequired(v2('pest_general', { specific_service_name: 'Pest Control + Lawn Care' })).sort()).toEqual(['lawn', 'pest']);
    expect(askedServiceLinesRequired(v2('pest_general', { specific_service_name: 'Pest & Mosquito' })).sort()).toEqual(['mosquito', 'pest']);
    expect(askedServiceLinesRequired(v2('tree_shrub'))).toEqual(['tree_shrub']);
    expect(askedServiceLinesRequired(v2('flea_tick'))).toEqual(['pest']);
    expect(askedServiceLinesRequired(v2('wdo_inspection'))).toEqual(['termite']);
  });

  test('Pest-only estimate does NOT cover a Pest + Lawn ask, while bundle or two separate estimates DO', () => {
    const required = ['pest', 'lawn'];
    const pestOnly = { id: 'e1', service_interest: 'Pest Control' };
    const lawnOnly = { id: 'e2', service_interest: 'Lawn Care' };
    const bundle = { id: 'e3', service_interest: 'Pest Control + Lawn Care' };
    const unclassifiable = { id: 'e4', service_interest: 'Custom Proposal' };

    expect(estimateCoversAllAskedLines(required, ['pest'])).toBe(false);
    expect(estimateCoversAllAskedLines(required, ['pest', 'lawn'])).toBe(true);

    expect(estimatesCoverAskedLines(required, [pestOnly])).toBe(false);
    expect(missingAskedServiceLines(required, [pestOnly])).toEqual(['lawn']);
    expect(findCoveringEstimate(required, [pestOnly])).toBeNull();

    // Bundle covers both in one estimate
    expect(estimatesCoverAskedLines(required, [bundle])).toBe(true);
    expect(missingAskedServiceLines(required, [bundle])).toEqual([]);
    expect(findCoveringEstimate(required, [bundle])).toBe(bundle);

    // Two separate estimates collectively cover both; closing witness is the second (lawn) estimate
    expect(estimatesCoverAskedLines(required, [pestOnly, lawnOnly])).toBe(true);
    expect(missingAskedServiceLines(required, [pestOnly, lawnOnly])).toEqual([]);
    expect(findCoveringEstimate(required, [pestOnly, lawnOnly])).toBe(lawnOnly);

    // Fail-safe: unclassifiable / custom proposal never falsely blocks closure
    expect(estimatesCoverAskedLines(required, [unclassifiable])).toBe(true);
    expect(findCoveringEstimate(required, [unclassifiable])).toBe(unclassifiable);
  });

  test('askedRequiredLinesForPromise respects filing generation and human edit fences', () => {
    const ext = JSON.stringify(v2('bundled_waveguard', { secondary_categories: ['pest_general', 'lawn_care'] }));
    const call = { v2_extraction_status: 'valid', processing_generation: 4, ai_extraction_enriched: ext };
    expect(askedRequiredLinesForPromise({ processing_generation: 4, source: 'ai', human_state: null }, call).sort()).toEqual(['lawn', 'pest']);
    expect(askedRequiredLinesForPromise({ processing_generation: 3, source: 'ai', human_state: null }, call)).toEqual([]);
    expect(askedRequiredLinesForPromise({ processing_generation: 4, human_state: 'edited' }, call)).toEqual([]);
  });
});
