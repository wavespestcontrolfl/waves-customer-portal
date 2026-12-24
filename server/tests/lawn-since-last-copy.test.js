// "Since your last visit" copy. Pure selection over the
// frozen treatment memory (P12).
// Synthetic data only.
//
// Pins: every sentence is one of the module's fixed strings and passes the
// lawn copy guard; no score is compared between visits; a watched topic is
// named only while today's report still carries it; the banner owns watering.

const { buildSinceLastCopy, APPLIED_NOUN, WATCH_TOPIC } = require('../services/service-report/lawn-since-last-copy');
const { checkLawnModelCopy } = require('../services/service-report/lawn-copy-guards');
const { TAG_BY_KIND } = require('../services/service-report/lawn-visit-memory');

const applied = (kind, name = `Product ${kind}`) => ({ name, kind, tag: TAG_BY_KIND[kind], activeIngredient: null, targets: [] });
const sinceLast = (overrides = {}) => ({
  v: 1, priorAssessmentId: 'la-prior', priorDate: '2026-08-01',
  applied: [applied('herbicide')], checks: [{ key: 'weeds', status: 'watch' }],
  ...overrides,
});
const card = (category, status = 'watch') => ({ category, status });

describe('the sentence tables', () => {
  test('cover every product kind the memory freezes', () => {
    expect(Object.keys(APPLIED_NOUN).sort()).toEqual(Object.keys(TAG_BY_KIND).sort());
  });

  test('every applied sentence passes the lawn copy guard', () => {
    for (const noun of Object.values(APPLIED_NOUN)) {
      const text = `Last visit we applied ${noun}.`;
      expect({ text, reasons: checkLawnModelCopy(text, {}).reasons }).toEqual({ text, reasons: [] });
    }
  });
});

describe('buildSinceLastCopy', () => {
  test('no memory, or a memory with no usable date, says nothing', () => {
    expect(buildSinceLastCopy()).toBeNull();
    expect(buildSinceLastCopy({ sinceLast: null })).toBeNull();
    expect(buildSinceLastCopy({ sinceLast: sinceLast({ priorDate: null }) })).toBeNull();
    expect(buildSinceLastCopy({ sinceLast: sinceLast({ priorDate: 'Aug 1' }) })).toBeNull();
  });

  test('the applied line names each product kind once, in order, three at most', () => {
    const copy = buildSinceLastCopy({
      sinceLast: sinceLast({
        applied: [applied('herbicide', 'A'), applied('herbicide', 'B'), applied('fungicide'), applied('fertilizer'), applied('insecticide')],
        checks: [],
      }),
    });
    expect(copy).toEqual({ priorDate: '2026-08-01', lines: ['Last visit we applied weed control, fungus protection and fertilizer.'] });
  });

  test('"a lawn treatment" stands alone only: beside a named treatment it is dropped, and an unknown kind is never named', () => {
    const only = buildSinceLastCopy({ sinceLast: sinceLast({ applied: [applied('other')], checks: [] }) });
    expect(only.lines).toEqual(['Last visit we applied a lawn treatment.']);
    const mixed = buildSinceLastCopy({ sinceLast: sinceLast({ applied: [applied('other'), applied('fungicide')], checks: [] }) });
    expect(mixed.lines).toEqual(['Last visit we applied fungus protection.']);
    expect(buildSinceLastCopy({ sinceLast: sinceLast({ applied: [{ name: 'X', kind: 'mystery' }], checks: [] }) })).toBeNull();
  });

  test('no product name, active ingredient or date ever appears in a line', () => {
    const copy = buildSinceLastCopy({
      sinceLast: sinceLast({ applied: [{ ...applied('herbicide', 'Brandname 75 WG'), activeIngredient: 'Halosulfuron' }] }),
      insights: [card('weeds')],
    });
    const text = copy.lines.join(' ');
    expect(text).not.toMatch(/Brandname|Halosulfuron|2026|August|\d/);
  });

  describe('watch list', () => {
    const watched = sinceLast({ applied: [], checks: [{ key: 'weeds', status: 'watch' }, { key: 'mowing', status: 'watch' }, { key: 'water', status: 'needs_attention' }] });

    test('names only the prior topics today\'s report still carries as watch or needs attention', () => {
      const copy = buildSinceLastCopy({ sinceLast: watched, insights: [card('weeds'), card('water', 'needs_attention'), card('mowing', 'healthy'), card('damage')] });
      expect(copy.lines).toEqual(['Still on our watch list: weeds and watering.']);
    });

    test('a topic today\'s report no longer carries is not called cleared: it is simply not named', () => {
      expect(buildSinceLastCopy({ sinceLast: watched, insights: [card('overall', 'healthy')] })).toBeNull();
    });

    test('under a watering banner the banner owns water and coverage', () => {
      const all = sinceLast({ applied: [], checks: [{ key: 'water', status: 'watch' }, { key: 'coverage', status: 'watch' }, { key: 'damage', status: 'watch' }] });
      const insights = [card('water'), card('coverage'), card('damage')];
      expect(buildSinceLastCopy({ sinceLast: all, insights }).lines).toEqual(['Still on our watch list: watering, sprinkler coverage and stressed areas.']);
      expect(buildSinceLastCopy({ sinceLast: all, insights, bannerPresent: true }).lines).toEqual(['Still on our watch list: stressed areas.']);
    });

    test('a recheck record on a check adds no better / same / worse wording (nothing writes one yet)', () => {
      const rechecked = sinceLast({ applied: [], checks: [{ key: 'weeds', status: 'watch', recheck: { verdict: 'better', source: 'photo_pair' } }] });
      expect(buildSinceLastCopy({ sinceLast: rechecked, insights: [card('weeds')] }).lines).toEqual(['Still on our watch list: weeds.']);
    });

    test('every watch topic is a key the memory can freeze', () => {
      expect(Object.keys(WATCH_TOPIC).sort()).toEqual(['coverage', 'damage', 'mowing', 'water', 'weeds']);
    });
  });
});
