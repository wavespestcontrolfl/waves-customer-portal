/**
 * What a weekly events lineup should cover, and how one event scores in it (pure).
 */

const {
  effectiveScore,
  isWeekend,
  unmetConstraints,
} = require('../services/newsletter-portfolio');

// Days of 2026-08-04 (Tue) → 2026-08-09 (Sun) (EDT). Times chosen mid-day ET. The issue window is
// Thursday-Sunday (owner 2026-11-26); the Tue/Wed entries are for tests that mix in out-of-window days.
const DAY = {
  tue: '2026-08-04T18:00:00Z',
  wed: '2026-08-05T18:00:00Z',
  thu: '2026-08-06T18:00:00Z',
  fri: '2026-08-07T22:00:00Z',
  sat: '2026-08-08T18:00:00Z',
  sun: '2026-08-09T18:00:00Z',
  // Friday 8 PM ET = Saturday 00:00 UTC — the UTC-shift trap.
  friEvening: '2026-08-08T00:00:00Z',
};

let seq = 0;
function ev(overrides = {}) {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    title: `Event ${seq}`,
    admin_status: 'approved',
    editorial_score: 80,
    start_at: DAY.sat,
    region_zone: `zone-${seq % 5}`,
    venue_name: `Venue ${seq}`,
    source_id: `source-${seq % 6}`,
    family_friendly: true,
    is_free: false,
    price_text: 'Ticketed',
    novelty_type: 'one_time',
    audience_tags: ['family'],
    score_breakdown: { family_status: 'confirmed', penalty_flags: [] },
    ...overrides,
  };
}

describe('effective score provenance', () => {
  test('scored rows use their score; starred unscored rows are hero-grade; manual unscored rows sit at the floor', () => {
    expect(effectiveScore(ev({ editorial_score: 91 }))).toBe(91);
    expect(effectiveScore(ev({ editorial_score: null, admin_status: 'featured' }))).toBe(88);
    expect(effectiveScore(ev({ editorial_score: null }))).toBe(75);
  });

  test('a star outranks the numeric score: scored-then-starred is hero-grade', () => {
    expect(effectiveScore(ev({ editorial_score: 80, admin_status: 'featured' }))).toBe(88);
    expect(effectiveScore(ev({ editorial_score: 60, admin_status: 'featured' }))).toBe(88);
    expect(effectiveScore(ev({ editorial_score: 95, admin_status: 'featured' }))).toBe(95);
  });
});

describe('ET weekend math', () => {
  test('a Friday-evening event stored as Saturday-midnight UTC is still a Friday weekend event', () => {
    expect(isWeekend(ev({ start_at: DAY.friEvening }))).toBe(true);
    expect(isWeekend(ev({ start_at: DAY.tue }))).toBe(false);
    expect(isWeekend(ev({ start_at: null }))).toBe(false);
  });
});

describe('unmetConstraints', () => {
  const unmet = (events) => unmetConstraints(events).map((c) => c.key);

  test('an empty lineup misses every minimum', () => {
    expect(unmet([])).toEqual(['weekend', 'weekend_days', 'zones', 'family', 'parents', 'free', 'hero', 'novelty']);
  });

  test('counts distinct weekend days and zones, and Thursday is not a weekend day', () => {
    const fridays = [1, 2, 3, 4].map(() => ev({ start_at: DAY.fri, region_zone: 'sarasota' }));
    expect(unmet(fridays)).toEqual(expect.arrayContaining(['weekend_days', 'zones']));
    expect(unmet(fridays)).not.toContain('weekend');
    expect(unmet([1, 2, 3, 4].map(() => ev({ start_at: DAY.thu })))).toContain('weekend');
  });

  test.each([
    ['family', 2, { family_friendly: null, audience_tags: [], score_breakdown: { family_status: 'confirmed' } }],
    ['parents', 2, { score_breakdown: { family_status: 'adults_lean' } }],
    ['free', 1, { price_text: '$0.00' }],
    ['hero', 1, { editorial_score: 90 }],
    ['novelty', 1, { novelty_type: 'annual_signature' }],
  ])('%s is met by %i matching picks', (key, count, patch) => {
    const picks = Array.from({ length: count }, () => ev(patch));
    expect(unmet(picks)).not.toContain(key);
    expect(unmet(picks.slice(1))).toContain(key);
  });
});
