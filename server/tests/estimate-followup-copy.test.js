/**
 * Per-category drip copy (estimate-followup-copy.js).
 *
 * Pins: category resolution folding rules (single residential lane keeps
 * its key, commercial_* folds to commercial, multi-lane folds to bundle,
 * unclassifiable folds to unknown), the always-complete email var set,
 * GSM-7 safety of every SMS-bound string, and the truth-scope rule —
 * recurring-terms claims (callbacks / 90-day / no-contract) never render
 * for rodent, termite, commercial, bundle, or unknown estimates.
 */

jest.mock('../services/estimate-service-lines', () => ({
  inferEstimateServiceLines: jest.fn(),
}));
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const { inferEstimateServiceLines } = require('../services/estimate-service-lines');
const {
  RECURRING_TERMS_LANES,
  copyCategoryForEstimate,
  followupEmailVars,
  followupSmsHook,
  _private: {
    PACKS,
    RECURRING_TERMS_BENEFIT,
    LAWN_BENEFIT,
    TREE_SHRUB_BENEFIT,
    NO_GUARANTEE_BENEFIT,
    ONE_TIME_MULTI_VISIT_HOOK,
    ONE_TIME_MULTI_VISIT_INCLUDED,
    REPORT_TOUR_VIDEOS_LIVE,
    REPORT_TOURS_HELD,
    REPORT_TOUR_CUT,
  },
} = require('../services/estimate-followup-copy');

const EMAIL_VAR_KEYS = [
  'service_label',
  'category_headline',
  'category_hook',
  'category_benefit',
  'category_question',
];

// Basic GSM-7 alphabet (plus the escape-extension chars we allow). An SMS
// string outside this set flips the message to UCS-2 and doubles segments.
const GSM7 = /^[A-Za-z0-9 @£$¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ!"#¤%&'()*+,\-./:;<=>?¡ÄÖÑÜ§¿äöñüà\n\r^{}\\[\]~|€]*$/;

function lanes(...keys) {
  inferEstimateServiceLines.mockReturnValue(keys.map((key) => ({ key })));
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('copyCategoryForEstimate', () => {
  test.each(['pest', 'lawn', 'mosquito', 'tree_shrub', 'palm_injection', 'rodent', 'termite'])(
    'single %s lane keeps its key', (key) => {
      lanes(key);
      expect(copyCategoryForEstimate({ id: 'e1' })).toBe(key);
    },
  );

  test('any commercial lane folds to commercial', () => {
    lanes('commercial_pest', 'pest');
    expect(copyCategoryForEstimate({ id: 'e1' })).toBe('commercial');
  });

  test('two residential lanes fold to bundle', () => {
    lanes('pest', 'lawn');
    expect(copyCategoryForEstimate({ id: 'e1' })).toBe('bundle');
  });

  test('unknown-only lanes fold to unknown', () => {
    lanes('unknown');
    expect(copyCategoryForEstimate({ id: 'e1' })).toBe('unknown');
  });

  test('inference failure fails soft to unknown (copy never blocks a send)', () => {
    inferEstimateServiceLines.mockImplementation(() => {
      throw new Error('boom');
    });
    expect(copyCategoryForEstimate({ id: 'e1' })).toBe('unknown');
  });
});

describe('followupEmailVars', () => {
  const LANES_FOR = {
    pest: ['pest'],
    lawn: ['lawn'],
    mosquito: ['mosquito'],
    tree_shrub: ['tree_shrub'],
    palm_injection: ['palm_injection'],
    rodent: ['rodent'],
    termite: ['termite'],
    commercial: ['commercial_pest'],
    bundle: ['pest', 'lawn'],
    // one_time is reached by estimate SHAPE (structural one-time-only),
    // not by a lane key — the loop below swaps in the one-time fixture.
    one_time: ['pest'],
    unknown: ['unknown'],
  };
  const ONE_TIME_ONLY_ESTIMATE = {
    id: 'e1',
    monthly_total: 0,
    annual_total: 0,
    onetime_total: 257,
    estimate_data: {
      result: {
        recurring: { services: [] },
        oneTime: { total: 257, items: [{ service: 'flea_treatment', name: 'Flea Cleanout', price: 257 }] },
      },
    },
  };

  test('every category yields the complete, non-empty var set', () => {
    for (const category of Object.keys(PACKS)) {
      lanes(...LANES_FOR[category]);
      const est = category === 'one_time' ? ONE_TIME_ONLY_ESTIMATE : { id: 'e1' };
      expect(copyCategoryForEstimate(est)).toBe(category);
      const vars = followupEmailVars(est);
      for (const key of EMAIL_VAR_KEYS) {
        expect(typeof vars[key]).toBe('string');
        expect(vars[key].length).toBeGreaterThan(0);
      }
    }
  });

  test('pest estimates speak pest', () => {
    lanes('pest');
    const vars = followupEmailVars({ id: 'e1' });
    expect(vars.service_label).toBe('pest control');
    expect(vars.category_headline).toContain('pest-free');
  });

  test('subjects stay <= 60 chars for every service_label', () => {
    for (const pack of Object.values(PACKS)) {
      expect(`Your Waves ${pack.label} estimate is ready to review`.length).toBeLessThanOrEqual(60);
      expect(`Questions about your Waves ${pack.label} estimate?`.length).toBeLessThanOrEqual(60);
    }
  });
});

describe('truth scope — recurring-terms claims only where the estimate page makes them', () => {
  // Owner 2026-12-26: the 90-day count is back, and same-day service is a promise for one-time work only.
  test('the money-back guarantee says 90 days; only one-time estimates mention same-day service', () => {
    for (const line of [RECURRING_TERMS_BENEFIT, LAWN_BENEFIT]) expect(line).toMatch(/90-day money-back guarantee/);
    const sameDay = Object.keys(PACKS).filter((category) => /same-day/i.test(JSON.stringify(PACKS[category])));
    expect(sameDay).toEqual(['one_time']);
  });

  const NEUTRAL_CATEGORIES = ['rodent', 'termite', 'palm_injection', 'commercial', 'bundle', 'unknown'];

  test.each(NEUTRAL_CATEGORIES)('%s benefit line is terms-neutral', (category) => {
    const benefit = PACKS[category].benefit;
    expect(benefit).not.toMatch(/callback/i);
    expect(benefit).not.toMatch(/money-back/i);
    expect(benefit).not.toMatch(/contract/i);
  });

  test('termite and palm injection make no guarantee claim (owner ruling)', () => {
    expect(PACKS.termite.benefit).not.toMatch(/guarantee/i);
    expect(PACKS.palm_injection.benefit).toBe(NO_GUARANTEE_BENEFIT);
    expect(PACKS.palm_injection.benefit).not.toMatch(/guarantee/i);
    expect(PACKS.palm_injection.faq.betweenVisits).toBe('');
  });

  test('no pack promises a reply time', () => {
    for (const pack of Object.values(PACKS)) expect(pack.question).not.toMatch(/in minutes/i);
  });

  test.each(['pest', 'mosquito'])(
    '%s keeps the recurring-terms line with unlimited free callbacks', (category) => {
      expect(PACKS[category].benefit).toBe(RECURRING_TERMS_BENEFIT);
    },
  );

  test('lawn promises free between-visit service calls and money-back guarantee without unlimited callbacks', () => {
    expect(PACKS.lawn.benefit).toBe(LAWN_BENEFIT);
    expect(PACKS.lawn.benefit).toContain('free between-visit service calls');
    expect(PACKS.lawn.benefit).not.toMatch(/unlimited free callbacks/i);
  });

  test('tree_shrub promises free between-visit service calls without unlimited callbacks or money-back guarantee', () => {
    expect(PACKS.tree_shrub.benefit).toBe(TREE_SHRUB_BENEFIT);
    expect(PACKS.tree_shrub.benefit).not.toMatch(/unlimited free callbacks|money-back|guarantee/i);
    expect(PACKS.tree_shrub.faq.betweenVisits).toBe('Free between-visit service calls. Reply to a service reminder text and we’ll come take a look.');
  });

  test('bundle describes separate service visits on each service schedule', () => {
    expect(PACKS.bundle.included).toBe('Every service on your plan was priced from your actual property — one plan, separate service visits on each service’s own schedule, and one team accountable for all of it.');
    expect(PACKS.bundle.included).not.toContain('one schedule');
  });

  test('RECURRING_TERMS_LANES covers residential plan-term lanes without palm_injection', () => {
    expect(RECURRING_TERMS_LANES).toEqual(['pest', 'lawn', 'mosquito', 'tree_shrub']);
  });
});

describe('followupSmsHook', () => {
  test('always returns a non-empty GSM-7 phrase', () => {
    for (const category of Object.keys(PACKS)) {
      const hook = PACKS[category].smsHook;
      expect(hook.length).toBeGreaterThan(0);
      expect(hook).toMatch(GSM7);
    }
    lanes('lawn');
    expect(followupSmsHook({ id: 'e1' })).toBe('greener-lawn program');
  });

  test('SMS labels are GSM-7 too (labels can ride SMS contexts)', () => {
    for (const pack of Object.values(PACKS)) {
      expect(pack.label).toMatch(GSM7);
    }
  });
});

describe('report-tour video slots (owner 2026-07-23 marketing videos)', () => {
  // Truth scope: a category only advertises the report tour its plan
  // actually produces; everything else gets empty slots so the email
  // module drops (same mechanism as the FAQ rows).
  // Only RECURRING_TERMS_BENEFIT packs may carry a video — the tours state
  // the callbacks / no-contract / 90-day claims on camera (v2 re-cut).
  const VIDEO_SLUGS = {
    pest: 'pest',
    lawn: 'lawn',
    tree_shrub: 'tree-shrub',
    palm_injection: 'tree-shrub',
  };
  const NO_VIDEO = ['mosquito', 'rodent', 'termite', 'commercial', 'bundle', 'unknown'];

  // Off from 2026-09-26 (the first cuts said the retired 90-day money-back
  // claim on camera); back on with the 2026-11-22 re-cut the owner approved.
  test('report tours are on: the 2026-11-22 re-cut carries no 90-day claim', () => {
    expect(REPORT_TOUR_VIDEOS_LIVE).toBe(true);
  });

  // The lawn and tree-shrub cuts are held: lawn shows a re-entry countdown on
  // camera, and tree-shrub (shared with palm_injection) shows closing cards
  // promising unlimited callbacks and a money-back guarantee. Each keeps its
  // pack config and emits empty slots until its corrected re-cut ships.
  test('lawn and tree-shrub tours are held and emit empty slots across lawn, tree_shrub, and palm_injection', () => {
    expect([...REPORT_TOURS_HELD].sort()).toEqual(['lawn', 'tree-shrub']);
    for (const [category, slug] of [['lawn', 'lawn'], ['tree_shrub', 'tree-shrub'], ['palm_injection', 'tree-shrub']]) {
      lanes(category);
      const vars = followupEmailVars({ id: 'e1' });
      expect(PACKS[category].video.slug).toBe(slug);
      expect(vars.report_video_preview).toBe('');
      expect(vars.report_video_url).toBe('');
      expect(vars.report_video_caption).toBe('');
    }
  });

  const LIVE_SLUGS = Object.entries(VIDEO_SLUGS).filter(([, slug]) => !REPORT_TOURS_HELD.has(slug));

  test.each(LIVE_SLUGS)('%s pack links its %s tour: preview, mp4 and caption', (category, slug) => {
    lanes(category);
    const vars = followupEmailVars({ id: 'e1' });
    expect(PACKS[category].video.slug).toBe(slug);
    // The cut date is in the link: the files are cached for an hour, and a
    // link without it could play the older cut right after a re-cut.
    expect(REPORT_TOUR_CUT).toMatch(/^\d{8}$/);
    expect(vars.report_video_preview).toBe(`https://portal.wavespestcontrol.com/app-email/videos/waves-${slug}-tour-preview.gif?v=${REPORT_TOUR_CUT}`);
    expect(vars.report_video_url).toBe(`https://portal.wavespestcontrol.com/app-email/videos/waves-${slug}-tour.mp4?v=${REPORT_TOUR_CUT}`);
    expect(vars.report_video_caption).toBe(PACKS[category].video.caption);
    expect(vars.report_video_caption).not.toMatch(/90-day/i);
  });

  test.each(NO_VIDEO)('%s pack emits empty video slots (module drops)', (category) => {
    if (category === 'commercial') lanes('commercial_pest');
    else if (category === 'unknown') lanes();
    else if (category === 'bundle') lanes('pest', 'lawn');
    else lanes(category);
    const vars = followupEmailVars({ id: 'e1' });
    expect(vars.report_video_preview).toBe('');
    expect(vars.report_video_url).toBe('');
    expect(vars.report_video_caption).toBe('');
  });

  test('every live (unheld) video is one of the produced tours, on a recurring-terms pack', () => {
    for (const pack of Object.values(PACKS)) {
      if (pack.video) {
        expect(['pest', 'lawn', 'tree-shrub']).toContain(pack.video.slug);
        if (!REPORT_TOURS_HELD.has(pack.video.slug)) {
          expect(pack.benefit).toBe(RECURRING_TERMS_BENEFIT);
        }
      }
    }
  });
});

describe('one-time-only demotion (estimator audit 2026-07-24)', () => {
  // #2969 built the terms-neutral one-time hero because one-time quotes get
  // a 30-day callback, not unlimited callbacks / 90-day MBG — the drip must
  // not re-promise the recurring terms the estimate page withholds.
  function oneTimeOnlyEstimate() {
    return {
      id: 'e-ot',
      monthly_total: 0,
      annual_total: 0,
      onetime_total: 257,
      estimate_data: {
        result: {
          recurring: { services: [] },
          oneTime: { total: 257, items: [{ service: 'flea_treatment', name: 'Flea Cleanout', price: 257 }] },
        },
      },
    };
  }

  test('a one-time-only pest quote demotes to the one_time pack', () => {
    lanes('pest');
    expect(copyCategoryForEstimate(oneTimeOnlyEstimate())).toBe('one_time');
  });

  test('a one-time-only multi-lane quote demotes too (never the bundle pack)', () => {
    lanes('pest', 'lawn');
    expect(copyCategoryForEstimate(oneTimeOnlyEstimate())).toBe('one_time');
  });

  test('commercial one-time quotes keep the commercial pack (already terms-neutral)', () => {
    lanes('commercial_pest');
    expect(copyCategoryForEstimate(oneTimeOnlyEstimate())).toBe('commercial');
  });

  test('one_time vars carry no recurring-terms claims and no report-tour video', () => {
    lanes('pest');
    const vars = followupEmailVars(oneTimeOnlyEstimate());
    const allText = Object.values(vars).join(' ');
    expect(allText).not.toMatch(/90-day/i);
    expect(allText).not.toMatch(/unlimited free callbacks/i);
    expect(allText).not.toMatch(/no long-term contract/i);
    expect(vars.category_benefit).toBe(PACKS.one_time.benefit);
    expect(vars.faq_terms).toBe('');
    expect(vars.faq_between_visits).toBe('');
    expect(vars.report_video_preview).toBe('');
    expect(vars.report_video_url).toBe('');
    expect(vars.report_video_caption).toBe('');
  });

  test('a pest quote WITH recurring dollars keeps the pest pack and its recurring terms', () => {
    lanes('pest');
    const est = {
      id: 'e-rec',
      monthly_total: 95,
      annual_total: 1140,
      onetime_total: 149,
      estimate_data: {
        result: {
          recurring: { monthlyTotal: 95, services: [{ name: 'Pest Control', mo: 95 }] },
          oneTime: { total: 149, items: [{ service: 'waveguard_setup', name: 'WaveGuard setup', price: 149 }] },
        },
      },
    };
    expect(copyCategoryForEstimate(est)).toBe('pest');
    expect(followupEmailVars(est).category_benefit).toBe(RECURRING_TERMS_BENEFIT);
  });

  // Owner ruling: no guarantee of any kind on termite. Termite folds into
  // three packs that carry "satisfaction guaranteed", so the benefit line
  // has to follow the lane, not the pack.
  test.each([
    ['a one-time trenching / pre-slab / Bora-Care quote', ['termite'], 'one_time'],
    ['a termite + pest quote', ['pest', 'termite'], 'one_time'],
  ])('%s makes no guarantee', (_, keys, category) => {
    lanes(...keys);
    expect(copyCategoryForEstimate(oneTimeOnlyEstimate())).toBe(category);
    expect(followupEmailVars(oneTimeOnlyEstimate()).category_benefit).not.toMatch(/guarantee/i);
  });

  test('a one-time pest quote keeps its satisfaction guarantee', () => {
    lanes('pest');
    expect(followupEmailVars(oneTimeOnlyEstimate()).category_benefit).toMatch(/satisfaction guaranteed/i);
  });

  test.each([
    ['German roach cleanout', ['pest'], { service: 'german_roach', name: 'German Roach Cleanout', price: 395 }],
    ['Flea package', ['pest'], { service: 'flea_package', name: 'Flea Package', price: 295 }],
    ['Bed bug treatment', ['pest'], { service: 'bed_bug_chemical', name: 'Bed Bug Treatment', price: 695 }],
    ['Rodent trapping', ['rodent'], { service: 'rodent_trapping', name: 'Rodent Trapping', price: 350 }],
  ])('multi-visit one-time %s drops "One visit" from hook and included copy', (_label, laneList, item) => {
    lanes(...laneList);
    const est = {
      id: 'e-mv',
      monthly_total: 0,
      annual_total: 0,
      onetime_total: item.price,
      estimate_data: { result: { recurring: { services: [] }, oneTime: { total: item.price, items: [item] } } },
    };
    const vars = followupEmailVars(est);
    expect(vars.category_hook).toBe(ONE_TIME_MULTI_VISIT_HOOK);
    expect(vars.category_included).toBe(ONE_TIME_MULTI_VISIT_INCLUDED);
    expect(vars.category_hook).not.toMatch(/one visit/i);
    expect(vars.category_included).not.toMatch(/one visit/i);
  });

  test('single-visit one-time quotes keep the "One visit" wording', () => {
    lanes('pest');
    const est = {
      id: 'e-sv',
      monthly_total: 0,
      annual_total: 0,
      onetime_total: 185,
      estimate_data: {
        result: {
          recurring: { services: [] },
          oneTime: { total: 185, items: [{ service: 'wasp', name: 'Wasp Nest Removal', price: 185 }] },
        },
      },
    };
    const vars = followupEmailVars(est);
    expect(vars.category_hook).toBe(PACKS.one_time.hook);
    expect(vars.category_included).toBe(PACKS.one_time.included);
  });

  test('one-time and bundled palm injection quotes drop guarantee wording', () => {
    lanes('palm_injection');
    expect(followupEmailVars({
      id: 'e-palm-ot',
      monthly_total: 0,
      annual_total: 0,
      onetime_total: 240,
      estimate_data: { result: { recurring: { services: [] }, oneTime: { total: 240, items: [{ service: 'palm_injection', name: 'Palm Trunk Injection', price: 240 }] } } },
    }).category_benefit).toBe(NO_GUARANTEE_BENEFIT);

    lanes('lawn', 'palm_injection');
    expect(followupEmailVars({
      id: 'e-palm-bundle',
      monthly_total: 120,
      annual_total: 1440,
      onetime_total: 0,
      estimate_data: { result: { recurring: { monthlyTotal: 120, services: [{ name: 'Lawn Care' }, { name: 'Palm Injection' }] } } },
    }).category_benefit).toBe(NO_GUARANTEE_BENEFIT);
  });
});

describe('no guarantee wherever termite may be quoted', () => {
  const recurring = {
    id: 'e-rec', monthly_total: 95, annual_total: 1140, onetime_total: 0,
    estimate_data: { result: { recurring: { monthlyTotal: 95, services: [{ name: 'Pest Control', mo: 95 }] } } },
  };

  test.each([
    ['a recurring termite + pest bundle', ['pest', 'termite'], 'bundle'],
    ['commercial termite bait monitoring', ['commercial_termite_bait'], 'commercial'],
    ['an estimate with no classifiable lane', ['unknown'], 'unknown'],
  ])('%s', (_, keys, category) => {
    lanes(...keys);
    expect(copyCategoryForEstimate(recurring)).toBe(category);
    expect(followupEmailVars(recurring).category_benefit).not.toMatch(/guarantee/i);
  });

  test('a lane-inference failure fails soft to the guarantee-free line', () => {
    inferEstimateServiceLines.mockImplementation(() => { throw new Error('boom'); });
    expect(followupEmailVars(recurring).category_benefit).not.toMatch(/guarantee/i);
  });

  test('a recurring pest + lawn bundle keeps its satisfaction guarantee', () => {
    lanes('pest', 'lawn');
    expect(followupEmailVars(recurring).category_benefit).toMatch(/satisfaction guaranteed/i);
  });
});
