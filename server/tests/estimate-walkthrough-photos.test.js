'use strict';

jest.mock('../services/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));
jest.mock('../services/photos', () => ({
  CUSTOMER_DWELL_TTL_SECONDS: 86400,
  getViewUrl: jest.fn(async (key) => `https://signed.example/${encodeURIComponent(key)}`),
}));

const {
  deriveEstimateGuaranteeScope,
  validateWalkthroughFields,
  findDisallowedWalkthroughReason,
  isWalkthroughItemSafe,
} = require('../services/estimate-walkthrough-sanitizer');
const {
  walkthroughFreezeField,
  walkthroughPhotosEnabled,
  walkthroughAiEnabled,
  holderMatches,
} = require('../services/estimate-walkthrough-snapshot');
const { documentInputProjection } = require('../services/estimate-email-pdf');

describe('estimate walkthrough sanitizer', () => {
  test('accepts clean per-visit protocol findings without pricing or banned claims', () => {
    const out = validateWalkthroughFields({
      serviceKey: 'lawn_care',
      title: 'Thin turf along side fence',
      finding: 'Damp soil and thinning turf observed beside the vinyl fence line.',
      protocolNote: 'Targeted seasonal disease care and watering window guidance.',
    });
    expect(out.serviceKey).toBe('lawn_care');
    expect(out.title).toBe('Thin turf along side fence');
    expect(isWalkthroughItemSafe(out)).toBe(true);
  });

  test.each([
    ['dollar sign', 'Saves $80 on your bundle', 'pest_control', 'all'],
    ['spelled dollars', 'About twelve hundred dollars total', 'pest_control', 'all'],
    ['USD currency wording', 'Service fee is 420 USD', 'pest_control', 'all'],
    ['compact USD currency wording', 'Total is USD400 for service', 'pest_control', 'all'],
    ['suffix USD currency wording', 'Treatment is 80USD.', 'pest_control', 'all'],
    ['compact slash year wording', 'Total is 400/year for service', 'pest_control', 'all'],
    ['standalone annual wording', 'Annual fee covers four visits', 'pest_control', 'all'],
    ['per year wording', 'Includes four visits per year', 'pest_control', 'all'],
    ['yearly wording', 'Yearly package covers beds', 'tree_shrub', 'all'],
    ['annually wording', 'Billed annually for service', 'lawn_care', 'all'],
    ['slash yr', 'Covers 4 stops / yr', 'pest_control', 'all'],
    ['access code', 'Gate code 1234 unlocks the side yard', 'general', 'all'],
    ['pedestrian entrance access code', 'The pedestrian entrance unlocks with 1234.', 'general', 'all'],
    ['fixed re-entry minutes', 'Re-enter in 30 minutes after treatment.', 'lawn_care', 'all'],
    ['pet lawn return minutes', 'Pets can use the lawn after 30 minutes.', 'lawn_care', 'all'],
    ['spelled re-entry minutes', 'Return to the treated area after thirty minutes.', 'lawn_care', 'all'],
    ['rodent-proof claim', 'Sealing vents makes the attic rodent-proof.', 'rodent_exclusion', 'all'],
    ['eliminated overpromise', 'First visit eliminated all ant trails.', 'pest_control', 'all'],
    ['safe word', 'Pet-safe perimeter application', 'pest_control', 'all'],
    ['epa approved', 'Uses EPA-approved granules', 'lawn_care', 'all'],
    ['priority scheduling', 'Includes priority scheduling', 'pest_control', 'all'],
    ['infestation word', 'Active ant infestation on patio', 'pest_control', 'all'],
    ['wrong brand', 'Waves Pest Control & Lawn team', 'lawn_care', 'all'],
    ['fdacs license', 'Licensed & insured FL #JB351547', 'pest_control', 'all'],
    ['standalone licensed claim', 'We are licensed in Florida.', 'pest_control', 'all'],
    ['non-WDO termite diagnosis', 'Observed active subterranean termite tubes', 'pest_control', 'all'],
    ['termite key non-WDO diagnosis bypass', 'Observed active subterranean termite tubes', 'termite', 'all'],
    ['plural non-WDO termite diagnosis', 'We found active termites in the attic.', 'general', 'all'],
    ['plain termite presence statement', 'Termites are present in the attic.', 'general', 'all'],
    ['termite activity statement', 'Termite activity observed near soffit.', 'pest_control', 'all'],
    ['plural wood-destroying organisms', 'Evidence of wood-destroying organisms along sill plate.', 'pest_control', 'all'],
    ['rodent no-contract leak', 'Month-to-month with no long-term contract', 'rodent_bait', 'all'],
    ['termite guarantee leak', 'Satisfaction guaranteed on every station', 'termite', 'all'],
    ['general money-back on termite estimate', 'Backed by a money-back guarantee.', 'general', 'none'],
    ['general free callbacks on commercial/rodent estimate', 'Free callbacks anytime between stops.', 'general', 'satisfaction'],
  ])('rejects disallowed %s', (_label, badText, serviceKey, estimateScope) => {
    const verdict = findDisallowedWalkthroughReason(badText, { serviceKey, estimateScope });
    expect(verdict.ok).toBe(false);
    expect(() => validateWalkthroughFields({
      serviceKey,
      title: 'Valid title',
      finding: badText,
      protocolNote: '',
    }, { estimateScope })).toThrow(/disallowed/i);
    expect(isWalkthroughItemSafe({ serviceKey, title: 'Valid', finding: badText, protocolNote: '' }, { estimateScope })).toBe(false);
  });

  test('derives estimate-wide guarantee scopes using the authoritative estimate classifier', () => {
    expect(deriveEstimateGuaranteeScope({
      estimate_data: { result: { recurring: { services: [{ service: 'termite_bait' }] } } },
    })).toBe('none');
    expect(deriveEstimateGuaranteeScope({
      estimate_data: { proposal: { enabled: true }, result: { recurring: { services: [{ service: 'pest_control', isCommercial: true }] } } },
    })).toBe('satisfaction');
    expect(deriveEstimateGuaranteeScope({
      estimate_data: { result: { recurring: { services: [{ service: 'pest_control' }] } } },
    })).toBe('all');
    expect(deriveEstimateGuaranteeScope({ estimate_data: {} })).toBe('none');
    expect(deriveEstimateGuaranteeScope({}, { noGuaranteeClaims: true })).toBe('none');
    expect(deriveEstimateGuaranteeScope({}, { noEstimateWideGuarantee: true })).toBe('satisfaction');
  });

  test('allows clean rodent station wording while blocking callbacks and guarantee words', () => {
    expect(findDisallowedWalkthroughReason(
      'Exterior tamper-resistant bait stations placed along garage wall and checked on scheduled visits.',
      { serviceKey: 'rodent_bait' },
    ).ok).toBe(true);
    expect(findDisallowedWalkthroughReason('Satisfaction guaranteed on station placement.', { serviceKey: 'rodent_bait' }).ok).toBe(false);
    expect(findDisallowedWalkthroughReason('Free callbacks between quarterly checks.', { serviceKey: 'rodent_bait' }).ok).toBe(false);
  });

  test('blocks access codes split across separate caption fields', () => {
    expect(() => validateWalkthroughFields({
      serviceKey: 'general',
      title: 'Gate code',
      finding: '1234',
      protocolNote: 'Treat perimeter along side wall.',
    })).toThrow(/access code/i);
    expect(isWalkthroughItemSafe({
      serviceKey: 'general',
      title: 'Gate code',
      finding: '1234',
      protocolNote: '',
    })).toBe(false);
    expect(isWalkthroughItemSafe({
      serviceKey: 'general',
      title: 'Gate code',
      finding: 'Side yard fence',
      protocolNote: '1234',
    })).toBe(false);
  });

  test('enforces field length limits and allowed service keys', () => {
    expect(() => validateWalkthroughFields({
      serviceKey: 'unknown_service',
      title: 'Note',
      finding: '',
      protocolNote: '',
    })).toThrow(/Unsupported service key/);

    expect(() => validateWalkthroughFields({
      serviceKey: 'general',
      title: 'x'.repeat(121),
      finding: '',
      protocolNote: '',
    })).toThrow(/120 characters/);

    expect(() => validateWalkthroughFields({
      serviceKey: 'general',
      title: 'Ok',
      finding: 'y'.repeat(401),
      protocolNote: '',
    })).toThrow(/400 characters/);
  });
});

describe('estimate walkthrough gates and freeze field helper', () => {
  afterEach(() => {
    delete process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH;
    delete process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI;
  });

  test('gates are strictly dark by default and require exact true string', () => {
    expect(walkthroughPhotosEnabled()).toBe(false);
    expect(walkthroughAiEnabled()).toBe(false);
    process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH = '1';
    expect(walkthroughPhotosEnabled()).toBe(false);
    process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH = 'true';
    expect(walkthroughPhotosEnabled()).toBe(true);
    expect(walkthroughAiEnabled()).toBe(false);
    process.env.GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI = 'true';
    expect(walkthroughAiEnabled()).toBe(true);
  });

  test('walkthroughFreezeField omits key when empty and preserves storage_error and counts when populated', () => {
    expect(walkthroughFreezeField(null)).toEqual({});
    expect(walkthroughFreezeField({ status: 'disabled', publishedCount: 0, skippedCount: 0, skippedReasons: [] })).toEqual({});
    expect(walkthroughFreezeField({
      status: 'skipped',
      publishedCount: 0,
      skippedCount: 0,
      skippedReasons: ['storage_error'],
    })).toEqual({
      walkthroughPhotos: {
        status: 'skipped',
        publishedCount: 0,
        skippedCount: 0,
        skippedReasons: ['storage_error'],
      },
    });
    expect(walkthroughFreezeField({
      status: 'frozen',
      publishedCount: 2,
      skippedCount: 1,
      skippedReasons: ['unreviewed_ai'],
    })).toEqual({
      walkthroughPhotos: {
        status: 'frozen',
        publishedCount: 2,
        skippedCount: 1,
        skippedReasons: ['unreviewed_ai'],
      },
    });
  });

  test('holderMatches fails closed when lead_changes or customer_changes evidence is missing', () => {
    expect(holderMatches({ customer_id: null, lead_changes: null }, { customer_id: null, customer_changes: 0 })).toBe(false);
    expect(holderMatches({ customer_id: null, lead_changes: 0 }, { customer_id: null })).toBe(false);
    expect(holderMatches({ customer_id: null, lead_changes: 0 }, { customer_id: null, customer_changes: 2 })).toBe(false);
    expect(holderMatches({ customer_id: null, lead_changes: 0 }, { customer_id: null, customer_changes: 0 })).toBe(true);
  });

  test('documentInputProjection fingerprints walkthrough photo identities and captions without expiring URLs', () => {
    const without = documentInputProjection({ estimate: { id: 'e1' } });
    expect(without).not.toHaveProperty('walkthroughPhotos');
    const a = documentInputProjection({
      estimate: { id: 'e1' },
      walkthroughPhotos: {
        items: [{ id: 'p1', serviceKey: 'lawn_care', sortOrder: 0, title: 'Turf', finding: 'Thin', protocolNote: 'Care', imageUrl: 'https://signed/1' }],
      },
    });
    const b = documentInputProjection({
      estimate: { id: 'e1' },
      walkthroughPhotos: {
        items: [{ id: 'p1', serviceKey: 'lawn_care', sortOrder: 0, title: 'Turf', finding: 'Thin', protocolNote: 'Care', imageUrl: 'https://signed/2' }],
      },
    });
    const c = documentInputProjection({
      estimate: { id: 'e1' },
      walkthroughPhotos: {
        items: [{ id: 'p1', serviceKey: 'lawn_care', sortOrder: 0, title: 'Updated', finding: 'Thin', protocolNote: 'Care', imageUrl: 'https://signed/2' }],
      },
    });
    expect(a.walkthroughPhotos).toEqual(b.walkthroughPhotos);
    expect(a.walkthroughPhotos).not.toEqual(c.walkthroughPhotos);
  });
});
