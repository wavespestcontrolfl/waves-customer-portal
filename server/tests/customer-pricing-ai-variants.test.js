/**
 * variantsForService — the quote options the customer-pricing AI offers.
 * Locks the lawn ladder now that 'basic' (4 applications, retired 2026-07-09)
 * and 'standard' (6 applications/bi-monthly, retired 2026-09-24 — owner
 * directive: "i dont want to offer bi-monthly lawn care service anymore")
 * are BOTH retired for new sales: neither is ever offered, and prompts
 * naming either fall through to the full sold ladder instead of silently
 * pricing a different tier under the old label.
 *
 * Heavy module deps are mocked so this stays a pure-function test.
 */

jest.mock('../services/pricing-engine', () => ({}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/datetime-et', () => ({ etDateString: () => '2026-05-29' }));

const { variantsForService } = require('../services/customer-pricing-ai');

const SOLD_LADDER = ['lawn-enhanced', 'lawn-premium'];

describe('variantsForService — lawn_care', () => {
  test('offers the two sold tiers, Enhanced first so it stays the default, Basic and Standard never', () => {
    // The portal panel auto-selects options[0]; Enhanced must lead so a generic
    // "add lawn care" quote defaults to the 9-application plan.
    const all = variantsForService('lawn_care', 'lawn care please');
    const ids = all.map((o) => o.id);
    expect(ids[0]).toBe('lawn-enhanced');
    expect(ids).toEqual(SOLD_LADDER);
    expect(all.some((o) => o.tier === 'basic' || o.lawnFreq === 4)).toBe(false);
    expect(all.some((o) => o.tier === 'standard' || o.lawnFreq === 6)).toBe(false);
  });

  test('a live DB re-enable of 6x brings Standard back after Enhanced (codex #4744 r2)', () => {
    const { LAWN_TIERS } = require('../services/pricing-engine/constants');
    const was = LAWN_TIERS.standard.hidden;
    try {
      LAWN_TIERS.standard.hidden = false;
      expect(variantsForService('lawn_care', 'lawn care please').map((o) => o.id))
        .toEqual(['lawn-enhanced', 'lawn-standard', 'lawn-premium']);
      expect(variantsForService('lawn_care', '', true).map((o) => o.id)).toEqual(['lawn-enhanced']);
    } finally {
      LAWN_TIERS.standard.hidden = was;
    }
  });

  test('generic request returns the enhanced default only', () => {
    const generic = variantsForService('lawn_care', '', true);
    expect(generic.map((o) => o.id)).toEqual(['lawn-enhanced']);
  });

  test('premium tier-name / 12-application intent returns premium only', () => {
    expect(variantsForService('lawn_care', 'I want the premium lawn plan').map((o) => o.id)).toEqual(['lawn-premium']);
    expect(variantsForService('lawn_care', 'lawn with 12 applications').map((o) => o.id)).toEqual(['lawn-premium']);
  });

  test('explicit basic tier-name / 4-application intent returns the full sold ladder (quarterly retired)', () => {
    // The retired plan must neither be advertised nor silently priced as a
    // different tier under its old label — the customer sees what IS sold.
    expect(variantsForService('lawn_care', 'just the basic lawn plan').map((o) => o.id)).toEqual(SOLD_LADDER);
    expect(variantsForService('lawn_care', 'lawn with 4 applications').map((o) => o.id)).toEqual(SOLD_LADDER);
    expect(variantsForService('lawn_care', 'lawn with 4x applications/yr').map((o) => o.id)).toEqual(SOLD_LADDER);
  });

  test('explicit standard tier-name / 6-application intent returns the full sold ladder (bi-monthly retired 2026-09-24)', () => {
    // Same treatment as basic/4x above: the retired bi-monthly plan is
    // neither advertised nor silently priced as a different tier under its
    // old label — the customer sees what IS sold (enhanced/premium).
    expect(variantsForService('lawn_care', 'just the standard lawn plan').map((o) => o.id)).toEqual(SOLD_LADDER);
    expect(variantsForService('lawn_care', 'lawn with 6 applications').map((o) => o.id)).toEqual(SOLD_LADDER);
    expect(variantsForService('lawn_care', 'lawn with 6x applications/yr').map((o) => o.id)).toEqual(SOLD_LADDER);
    expect(variantsForService('lawn_care', 'bi-monthly lawn care please').map((o) => o.id)).toEqual(SOLD_LADDER);
  });

  test('Nx-suffix counts copied from the labels narrow to the right tier', () => {
    // "Nx applications/yr" is the customer-facing option label, so a copied
    // request must resolve to the matching tier rather than the 9x default.
    expect(variantsForService('lawn_care', 'lawn with 12x applications/yr').map((o) => o.id)).toEqual(['lawn-premium']);
    // Enhanced (9) narrows for both the bare and "x"-suffixed forms.
    expect(variantsForService('lawn_care', 'lawn with 9x applications/yr').map((o) => o.id)).toEqual(['lawn-enhanced']);
    expect(variantsForService('lawn_care', 'lawn with 9 applications').map((o) => o.id)).toEqual(['lawn-enhanced']);
    expect(variantsForService('lawn_care', 'enhanced lawn plan').map((o) => o.id)).toEqual(['lawn-enhanced']);
  });

  test('a stray digit (sq ft / address) does NOT collapse the quote to a single tier', () => {
    expect(variantsForService('lawn_care', 'price lawn for 4,000 sq ft').map((o) => o.id))
      .toEqual(SOLD_LADDER);
    expect(variantsForService('lawn_care', 'lawn at 123 4th Ave').map((o) => o.id))
      .toEqual(SOLD_LADDER);
  });

  test('a bare cadence word referring to an existing service does NOT narrow the lawn tiers', () => {
    // "quarterly"/"monthly" here describe the existing pest plan, not the lawn add-on.
    expect(variantsForService('lawn_care', 'I have quarterly pest and want to add lawn care').map((o) => o.id))
      .toEqual(SOLD_LADDER);
    expect(variantsForService('lawn_care', 'I have monthly pest, add lawn care').map((o) => o.id))
      .toEqual(SOLD_LADDER);
  });
});

describe('variantsForService — tree_shrub', () => {
  test('offers 6 and 4 visits together with 6 first; a caller that takes one plan gets 6 (owner 2026-12-30)', () => {
    const all = variantsForService('tree_shrub', 'tree and shrub care');
    expect(all.map((o) => [o.id, o.tier, o.cadence])).toEqual([
      ['tree-standard', 'standard', '6 visits/year'], ['tree-four', 'four_x', '4 visits/year'],
    ]);
    expect(variantsForService('tree_shrub', '', true).map((o) => o.id)).toEqual(['tree-standard']);
  });
});
