'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const {
  LANES,
  classifyLane,
  splitConstraintFlags,
  OPERATIONAL_ONLY_CONSTRAINT_FLAGS,
  LABEL_RESTRICTED_LAWN_TRACKS,
  _private: { buildDraftNotes },
} = require('../services/estimator-engine/draft-builder');
const { _private: composerPrivate } = require('../services/estimator-engine/intent-composer');
const { SQFT_SOURCES } = require('../services/estimator-engine/source-arbitration');

function cleanArgs(overrides = {}) {
  return {
    intent: {
      decision: 'draft',
      customer_name: 'Pat Homeowner',
      customer_phone: '9415550199',
      customer_email: 'pat@example.com',
      address: '123 Palm Ave, Bradenton FL 34209',
      category: 'RESIDENTIAL',
      is_commercial: false,
      services: { pest: { frequency: 'quarterly', roachType: 'none' } },
      evidence: [{ decision: 'pest', quote: 'looking for quarterly pest control', speaker: 'caller' }],
      constraint_flags: [],
      uncertainties: [],
      confidence: 'high',
      ...(overrides.intent || {}),
    },
    propertyFacts: {
      home: { value: 2100, source: SQFT_SOURCES.COUNTY_ASSESSED, rejected: [] },
      lot: { value: 9000, source: SQFT_SOURCES.COUNTY_ASSESSED, rejected: [] },
      ...(overrides.propertyFacts || {}),
    },
    engineResult: {
      summary: {},
      lineItems: [{ service: 'pest_control', monthly: 38, annual: 456 }],
      ...(overrides.engineResult || {}),
    },
    totals: { monthly: 38, annual: 456, oneTime: 0, ...(overrides.totals || {}) },
    comps: null,
    calibration: [],
    context: {
      isExistingCustomer: false,
      extractionSource: 'enriched',
      phone: '+19415550199',
      transcript: 'Caller: looking for quarterly pest control and we have two dogs in the yard.',
      smsThread: [],
      ...(overrides.context || {}),
    },
  };
}

describe('Estimator green-lane unblock', () => {
  test('operational-only constraint flags stay GREEN and are surfaced in draft notes', () => {
    const opFlags = [
      { flag: 'pets_on_property', note: 'Two dogs in the backyard', quote: 'we have two dogs in the yard' },
      { flag: 'gated_access', note: 'HOA gate code needed on arrival', quote: null },
      { flag: 'move_in_timing', note: 'Closing next Friday', quote: null },
    ];
    const args = cleanArgs({ intent: { constraint_flags: opFlags } });
    const { lane, reasons } = classifyLane(args);
    expect(lane).toBe(LANES.GREEN);
    expect(reasons).toEqual([]);

    const { pricingFlags, operationalFlags } = splitConstraintFlags(opFlags);
    expect(pricingFlags).toHaveLength(0);
    expect(operationalFlags).toHaveLength(3);
    expect(OPERATIONAL_ONLY_CONSTRAINT_FLAGS.has('pets_on_property')).toBe(true);
    expect(OPERATIONAL_ONLY_CONSTRAINT_FLAGS.has('gated_access')).toBe(true);

    const notes = buildDraftNotes({ ...args, lane, laneReasons: reasons, model: 'test-model' });
    expect(notes).toContain('Operational / truck-brief notes:');
    expect(notes).toContain('pets_on_property');
    expect(notes).not.toContain('Constraints for review:');
  });

  test('pricing/scope constraint flags STILL force YELLOW even beside operational flags', () => {
    const mixedFlags = [
      { flag: 'pets_on_property', note: 'Dog in yard', quote: null },
      { flag: 'organic_only_backyard', note: 'Caller wants organic only in back yard', quote: null },
    ];
    const args = cleanArgs({ intent: { constraint_flags: mixedFlags } });
    const { lane, reasons } = classifyLane(args);
    expect(lane).toBe(LANES.YELLOW);
    expect(reasons).toContain("constraints the engine can't express: organic_only_backyard");
    expect(reasons.join(' ')).not.toContain('pets_on_property');
  });

  test('standard unified lawn tracks stay GREEN, Bahia included, while Paspalum coercion forces YELLOW', () => {
    expect(LABEL_RESTRICTED_LAWN_TRACKS.has('bahia')).toBe(false);
    expect(LABEL_RESTRICTED_LAWN_TRACKS.has('paspalum')).toBe(true);
    expect(LABEL_RESTRICTED_LAWN_TRACKS.has('st_augustine')).toBe(false);

    for (const standardTrack of ['st_augustine', 'zoysia', 'bermuda', 'bahia']) {
      const { lane, reasons } = classifyLane(cleanArgs({
        intent: {
          services: { lawn: { track: standardTrack, tier: 'enhanced' } },
          evidence: [{ decision: 'lawn', quote: 'want regular lawn care', speaker: 'caller' }],
        },
        engineResult: {
          summary: {},
          lineItems: [{ service: 'lawn_care', monthly: 140, annual: 1680, track: 'st_augustine', grassType: 'St. Augustine' }],
        },
        totals: { monthly: 140, annual: 1680, oneTime: 0 },
        context: { transcript: 'Caller: want regular lawn care', smsThread: [] },
      }));
      expect(lane).toBe(LANES.GREEN);
      expect(reasons).toEqual([]);
    }

    // An older or stubborn read may still raise the retired Bahia flag: it is a note, never a blocker.
    const flagged = classifyLane(cleanArgs({
      intent: {
        services: { lawn: { track: 'bahia', tier: 'enhanced' } },
        evidence: [{ decision: 'lawn', quote: 'want regular lawn care', speaker: 'caller' }],
        constraint_flags: [{ flag: 'bahia_grass_label_restriction', note: 'Bahia lawn.', quote: null }],
      },
      engineResult: { summary: {}, lineItems: [{ service: 'lawn_care', monthly: 140, annual: 1680, track: 'st_augustine', grassType: 'St. Augustine' }] },
      totals: { monthly: 140, annual: 1680, oneTime: 0 },
      context: { transcript: 'Caller: want regular lawn care', smsThread: [] },
    }));
    expect(flagged).toMatchObject({ lane: LANES.GREEN, reasons: [] });

    for (const restrictedTrack of ['paspalum']) {
      const { lane, reasons } = classifyLane(cleanArgs({
        intent: {
          services: { lawn: { track: restrictedTrack, tier: 'enhanced' } },
          evidence: [{ decision: 'lawn', quote: `we have ${restrictedTrack} grass`, speaker: 'caller' }],
        },
        engineResult: {
          summary: {},
          lineItems: [{ service: 'lawn_care', monthly: 140, annual: 1680, track: 'st_augustine', grassType: 'St. Augustine' }],
        },
        totals: { monthly: 140, annual: 1680, oneTime: 0 },
        context: { transcript: `Caller: we have ${restrictedTrack} grass`, smsThread: [] },
      }));
      expect(lane).toBe(LANES.YELLOW);
      expect(reasons.join(' ')).toContain(restrictedTrack);

      const oneTimeRes = classifyLane(cleanArgs({
        intent: {
          services: { oneTimeLawn: { track: restrictedTrack, treatmentType: 'weed' } },
          evidence: [{ decision: 'oneTimeLawn', quote: `weed spray for ${restrictedTrack}`, speaker: 'caller' }],
        },
        engineResult: {
          summary: {},
          lineItems: [{ service: 'one_time_lawn', price: 150, track: 'st_augustine', grassType: 'St. Augustine' }],
        },
        totals: { monthly: 0, annual: 0, oneTime: 150 },
        context: { transcript: `Caller: weed spray for ${restrictedTrack}`, smsThread: [] },
      }));
      expect(oneTimeRes.lane).toBe(LANES.YELLOW);
      expect(oneTimeRes.reasons.join(' ')).toContain(restrictedTrack);
    }
  });

  test('intent-composer prompt enforces one unified lawn track and bans grass/enhanced uncertainties', () => {
    const prompt = composerPrivate.SYSTEM_PROMPT;
    expect(prompt).toContain('ONE unified lawn pricing track');
    expect(prompt).toContain('do NOT treat missing grass type as an uncertainty');
    expect(prompt).toContain('NEVER mention internal words like "enhanced"');
    expect(prompt).toContain('Do NOT put routine operational, pet, or field-access notes');
  });
});
