// Guards the agronomic-wiki hardening pass:
//  - a failed AI call never overwrites an existing page with the placeholder
//  - unchanged data skips regeneration instead of paying for a rewrite
//  - product pages key on the canonical catalog product (alias-aware) with
//    LIKE-escaped matching, and variant-named duplicates fold into it
//  - zero-outcome months don't generate seasonal pages
//  - weeklyRefreshIfDue enforces weekly cadence from a daily cron and a
//    failed refresh leaves an error row in the update log
//  - assessment pairing applies recency windows

jest.mock('../models/db', () => {
  const fn = (table) => global.__wikiDbMock(table);
  fn.raw = (...args) => global.__wikiDbMock.raw(...args);
  return fn;
});
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/fawn-weather', () => ({ getCurrent: jest.fn() }));
// anthropicAcceptsEffort lets the wire request carry a caller's effort, as it
// would on a real Opus 5.5 DEEP model.
jest.mock('../config/models', () => ({ DEEP: 'test-model', ROUTINE: 'test-model', FLAGSHIP: 'test-model', anthropicAcceptsEffort: () => true }));
jest.mock('../services/lawn-grass-context', () => ({
  loadCustomerGrassContext: jest.fn(async () => ({
    trackKey: 'st_augustine',
    grassType: 'St. Augustine',
    propertySqft: 10000,
    sunExposure: null,
    irrigationSystem: null,
  })),
  irrigationTypeHasSystem: jest.fn(() => null),
}));
jest.mock('@anthropic-ai/sdk', () => {
  return class MockAnthropic {
    constructor(opts) {
      global.__anthropicOpts = opts;
      this.messages = {
        create: (...args) => global.__anthropicCreate(...args),
      };
    }
  };
});

const wiki = require('../services/agronomic-wiki');
const { escapeLike } = wiki.__private;

// ── chainable knex-ish mock ────────────────────────────────────────────────
function makeDb(responses = {}) {
  const state = {
    responses,
    calls: {},
    inserts: {},
    updates: {},
    deletes: {},
  };
  const dbFn = (table) => {
    const rec = { table, ops: [] };
    (state.calls[table] = state.calls[table] || []).push(rec);
    const callIdx = state.calls[table].length - 1;
    const resolveRows = () => {
      const conf = state.responses[table];
      if (typeof conf === 'function') return conf(rec, callIdx) || [];
      if (Array.isArray(conf)) return conf;
      return [];
    };
    const b = {};
    for (const m of ['where', 'andWhere', 'orWhere', 'whereRaw', 'orWhereRaw', 'whereIn', 'whereNull', 'orWhereNull', 'whereNotNull', 'orderBy', 'orderByRaw', 'limit', 'offset', 'select', 'groupBy']) {
      b[m] = (...args) => {
        rec.ops.push([m, args]);
        if (typeof args[0] === 'function') args[0].call(b);
        return b;
      };
    }
    b.first = async (...args) => {
      rec.ops.push(['first', args]);
      const rows = resolveRows();
      return rows[0] ?? null;
    };
    b.count = (...args) => {
      rec.ops.push(['count', args]);
      return b;
    };
    b.insert = (row) => {
      rec.ops.push(['insert', [row]]);
      (state.inserts[table] = state.inserts[table] || []).push(row);
      return {
        returning: async () => [{ id: `${table}-${(state.inserts[table] || []).length}`, ...row }],
        then: (res, rej) => Promise.resolve([1]).then(res, rej),
      };
    };
    b.update = (patch) => {
      rec.ops.push(['update', [patch]]);
      (state.updates[table] = state.updates[table] || []).push(patch);
      return {
        returning: async () => [{ ...(resolveRows()[0] || {}), ...patch }],
        then: (res, rej) => Promise.resolve(1).then(res, rej),
      };
    };
    b.del = async () => {
      rec.ops.push(['del', []]);
      state.deletes[table] = (state.deletes[table] || 0) + 1;
      return 1;
    };
    b.then = (res, rej) => {
      let rows;
      try {
        rows = resolveRows();
      } catch (err) {
        return Promise.reject(err).then(res, rej);
      }
      return Promise.resolve(rows).then(res, rej);
    };
    return b;
  };
  dbFn.state = state;
  // COALESCE-style patches pass through as opaque tokens — the harness
  // records the patch object, it never executes SQL.
  dbFn.raw = (sql, bindings) => ({ sql, bindings });
  return dbFn;
}

function useDb(responses) {
  const dbFn = makeDb(responses);
  global.__wikiDbMock = dbFn;
  return dbFn.state;
}

beforeEach(() => {
  global.__anthropicCreate = jest.fn(async () => ({
    content: [{ text: '# Generated Page\n\nReal generated prose about outcomes.' }],
    usage: { input_tokens: 10, output_tokens: 20 },
    model: 'test-model',
  }));
});

// ── helpers ────────────────────────────────────────────────────────────────

describe('helpers', () => {
  test('escapeLike escapes %, _ and backslash', () => {
    expect(escapeLike('AM 1% Mg 5.75% S')).toBe('AM 1\\% Mg 5.75\\% S');
    expect(escapeLike('a_b\\c')).toBe('a\\_b\\\\c');
  });

});

describe('linkTreatmentOutcome (AI wiki page writes retired)', () => {
  test('records treatment_outcomes without touching knowledge_entries', async () => {
    const state = useDb({
      treatment_outcomes: [],
      service_records: [{ id: 'sr-1', customer_id: 'c-1', service_date: '2026-07-01', service_type: 'lawn', scheduled_service_id: null, visit_number: 1 }],
      lawn_assessments: (rec, idx) => (idx === 0
        ? [{ id: 'post-1', service_date: '2026-07-01', turf_density: 5, weed_suppression: 5, color_health: 5, fungus_control: 5, thatch_level: 5 }]
        : [{ id: 'pre-1', service_date: '2026-06-15', turf_density: 4, weed_suppression: 4, color_health: 4, fungus_control: 4, thatch_level: 4 }]),
      service_products: [],
      customers: [{ id: 'c-1' }],
      knowledge_update_log: [],
    });
    const outcome = await wiki.linkTreatmentOutcome('sr-1');
    await new Promise((resolve) => setImmediate(resolve));
    expect(outcome).toBeTruthy();
    expect(state.inserts.treatment_outcomes).toHaveLength(1);
    expect(state.calls.knowledge_entries).toBeUndefined();
    expect(wiki.updateProductPage).toBeUndefined();
    expect(wiki.generatePage).toBeUndefined();
  });
});

// ── linkTreatmentOutcome pairing windows ───────────────────────────────────

describe('linkTreatmentOutcome pairing windows', () => {
  test('bounds pre- and post-assessment lookups around the treatment date', async () => {
    const TREATMENT_DATE = '2026-07-01';
    const state = useDb({
      treatment_outcomes: [],
      service_records: [{
        id: 'sr-1', customer_id: 'c-1', service_date: TREATMENT_DATE,
        service_type: 'lawn', scheduled_service_id: null, visit_number: 1,
      }],
      lawn_assessments: (rec, idx) => (idx === 0
        ? [{ id: 'post-1', service_date: '2026-07-01', turf_density: 5, weed_suppression: 5, color_health: 5, fungus_control: 5, thatch_level: 5 }]
        : [{ id: 'pre-1', service_date: '2026-06-15', turf_density: 4, weed_suppression: 4, color_health: 4, fungus_control: 4, thatch_level: 4 }]),
      service_products: [],
      customers: [{ id: 'c-1' }],
      knowledge_update_log: [],
    });

    const outcome = await wiki.linkTreatmentOutcome('sr-1');
    await new Promise((resolve) => setImmediate(resolve));

    expect(outcome).toBeTruthy();
    expect(state.inserts.treatment_outcomes[0].delta_turf_density).toBe(1);

    const [postRec, preRec] = state.calls.lawn_assessments;
    // post fallback: upper bound via nested andWhere
    const postUpper = postRec.ops.find(([m, a]) => m === 'andWhere' && a[0] === 'service_date' && a[1] === '<=');
    expect(postUpper).toBeTruthy();
    expect(postUpper[1][2]).toBeInstanceOf(Date);
    expect(postUpper[1][2].getTime()).toBe(new Date(TREATMENT_DATE).getTime() + 60 * 86400000);
    // pre: lower bound
    const preLower = preRec.ops.find(([m, a]) => m === 'where' && a[0] === 'service_date' && a[1] === '>=');
    expect(preLower).toBeTruthy();
    expect(preLower[1][2].getTime()).toBe(new Date(TREATMENT_DATE).getTime() - 180 * 86400000);

  });
});

describe('linkTreatmentOutcome score scale (GATE_LAWN_SCORE_SCALE_V2)', () => {
  const run = async (post, pre) => {
    const state = useDb({
      treatment_outcomes: [],
      service_records: [{ id: 'sr-1', customer_id: 'c-1', service_date: '2026-11-10', service_type: 'lawn', scheduled_service_id: null, visit_number: 1 }],
      lawn_assessments: (rec, idx) => (idx === 0 ? [post] : (pre ? [pre] : [])),
      service_products: [],
      customers: [{ id: 'c-1' }],
      knowledge_update_log: [],
    });
    await wiki.linkTreatmentOutcome('sr-1');
    await new Promise((resolve) => setImmediate(resolve));
    const scaleFilter = state.calls.lawn_assessments[1].ops.find(([m, a]) => m === 'whereRaw' && /score_scale/.test(a[0]));
    return { state, scaleFilter };
  };
  const scores = { turf_density: 80, weed_suppression: 78, color_health: 85, fungus_control: 95, thatch_level: 60 };

  test('the pre-assessment must be on the post-assessment\'s scale; with none, the outcome has no deltas', async () => {
    const { state, scaleFilter } = await run({ id: 'post-2', service_date: '2026-11-10', score_scale: 2, ...scores }, null);
    expect(scaleFilter[1]).toEqual(['COALESCE(score_scale, 1) = ?', [2]]);
    expect(state.inserts.treatment_outcomes[0].delta_weed_suppression).toBeNull();
    const one = await run({ id: 'post-1', service_date: '2026-11-10', score_scale: null, ...scores }, null);
    expect(one.scaleFilter[1]).toEqual(['COALESCE(score_scale, 1) = ?', [1]]);
  });

  test('before the column exists (no score_scale key on the row), nothing is filtered', async () => {
    const { scaleFilter } = await run({ id: 'post-0', service_date: '2026-11-10', ...scores }, { id: 'pre-0', service_date: '2026-10-10', ...scores });
    expect(scaleFilter).toBeUndefined();
  });
});

// ── linkTreatmentOutcome weather-enrichment retry ──────────────────────────

describe('linkTreatmentOutcome weather-enrichment retry', () => {
  test('an existing outcome with no weather retries enrichment on the early-return path', async () => {
    const state = useDb({
      treatment_outcomes: [{
        id: 'to-1', service_record_id: 'sr-1', post_assessment_id: 'post-1',
        treatment_date: '2026-07-01',
        avg_temperature: null, avg_humidity: null, total_rainfall: null,
      }],
      // Historical treatment + no usable snapshot: the retry must ATTEMPT
      // (load the post assessment) but fail closed on the freshness gates —
      // no current-conditions fetch, no wrong-day weather write.
      lawn_assessments: [{ id: 'post-1', service_date: '2026-07-01', fawn_snapshot: null }],
    });

    const outcome = await wiki.linkTreatmentOutcome('sr-1');
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(outcome).toEqual(expect.objectContaining({ id: 'to-1' }));
    // Retry wiring fired: the post assessment was loaded for enrichment
    expect(state.calls.lawn_assessments).toHaveLength(1);
    // …but the same-day/freshness gates failed closed: nothing written
    expect(state.updates.treatment_outcomes).toBeUndefined();
  });

  test('an existing outcome that already has weather is returned without a retry', async () => {
    const state = useDb({
      treatment_outcomes: [{
        id: 'to-1', service_record_id: 'sr-1', post_assessment_id: 'post-1',
        treatment_date: '2026-07-01',
        avg_temperature: 88.2, avg_humidity: 71, total_rainfall: 0.4,
      }],
      lawn_assessments: [{ id: 'post-1', service_date: '2026-07-01' }],
    });

    const outcome = await wiki.linkTreatmentOutcome('sr-1');
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(outcome).toEqual(expect.objectContaining({ id: 'to-1' }));
    expect(state.calls.lawn_assessments).toBeUndefined();
    expect(state.updates.treatment_outcomes).toBeUndefined();
  });
});

// ── backfillOutcomeWeather anchor semantics ────────────────────────────────

describe('backfillOutcomeWeather application-moment anchor', () => {
  const { backfillOutcomeWeather } = wiki.__private;
  const outcome = { id: 'to-1' };
  const snapshotPost = (observationTime) => ({
    id: 'post-1', service_date: '2026-07-01',
    fawn_snapshot: JSON.stringify({ observation_time: observationTime }),
    fawn_temp_f: 88.2, fawn_humidity_pct: 71, fawn_rainfall_7d: 0.4,
  });

  test.each([true, false])('today fallback preserves the post-assessment property (has coordinates: %s)', async (hasCoordinates) => {
    const now = new Date();
    const today = require('../utils/datetime-et').etDateString(now);
    const state = useDb({
      treatment_outcomes: [],
      customer_properties: [{ latitude: hasCoordinates ? 27.22 : null, longitude: -81.84 }],
      customers: [{ latitude: 27.14, longitude: -82.34 }],
    });
    const fawn = require('../services/fawn-weather');
    fawn.getCurrent.mockClear();
    fawn.getCurrent.mockResolvedValue({ station: 'Arcadia', temp_f: 82, humidity_pct: 70, rainfall_in: null, observation_time: now.toISOString() });
    const wrote = await backfillOutcomeWeather(outcome, {
      id: 'post-1', customer_id: 'customer', property_id: 'secondary', service_date: today,
    }, today, now);
    expect(wrote).toBe(hasCoordinates);
    expect(state.calls.customer_properties[0].ops).toContainEqual(['where', [{ id: 'secondary', customer_id: 'customer' }]]);
    expect(state.calls.customers).toBeUndefined();
    if (hasCoordinates) expect(fawn.getCurrent).toHaveBeenCalledWith({ latitude: 27.22, longitude: -81.84 });
    else expect(fawn.getCurrent).not.toHaveBeenCalled();
  });

  test('accepts an application-time snapshot even when processing happens much later', async () => {
    // Snapshot recorded 15 minutes after the 9 AM application; the test
    // itself runs long after 2026-07-01 — the old Date.now() freshness
    // check would reject this valid snapshot outright.
    const state = useDb({ treatment_outcomes: [] });
    const wrote = await backfillOutcomeWeather(
      outcome, snapshotPost('2026-07-01 09:15'), '2026-07-01', '2026-07-01 09:00',
    );
    expect(wrote).toBe(true);
    expect(state.updates.treatment_outcomes).toHaveLength(1);
  });

  test('rejects a same-day observation hours away from the application moment', async () => {
    // 11 PM station reading vs a 9 AM application: the same-day gates all
    // pass, but the observation says nothing about application conditions —
    // this is the late-evening sweep-tick misattribution the anchor closes.
    const state = useDb({ treatment_outcomes: [] });
    const wrote = await backfillOutcomeWeather(
      outcome, snapshotPost('2026-07-01 23:00'), '2026-07-01', '2026-07-01 09:00',
    );
    expect(wrote).toBe(false);
    expect(state.updates.treatment_outcomes).toBeUndefined();
  });

  test('space-separated naive station timestamps parse as ET wall-clock, not UTC', async () => {
    // 03:30 ET is 5.5h before the 09:00 ET application → inside the ±6h
    // window and on the treatment day → accepted. If the space-separated
    // form fell through to new Date() on a UTC host, 03:30 would read as
    // 2026-06-30 23:30 ET — wrong day AND outside the window — and this
    // write would not happen.
    const state = useDb({ treatment_outcomes: [] });
    const wrote = await backfillOutcomeWeather(
      outcome, snapshotPost('2026-07-01 03:30'), '2026-07-01', '2026-07-01T09:00',
    );
    expect(wrote).toBe(true);
    expect(state.updates.treatment_outcomes).toHaveLength(1);
  });

  test('fails closed when no application moment is available', async () => {
    const state = useDb({ treatment_outcomes: [] });
    const wrote = await backfillOutcomeWeather(
      outcome, snapshotPost('2026-07-01 09:15'), '2026-07-01', null,
    );
    expect(wrote).toBe(false);
    expect(state.updates.treatment_outcomes).toBeUndefined();
  });
});

// ── sweepMissingOutcomeWeather ─────────────────────────────────────────────

describe('sweepMissingOutcomeWeather', () => {
  test('re-attempts enrichment for all-null rows but fails closed outside the freshness window', async () => {
    const state = useDb({
      // Historical treatment day: the sweep must ATTEMPT (load the post
      // assessment, run the backfill) but the same-day/freshness gates fail
      // closed — no current-conditions fetch, no wrong-day write.
      treatment_outcomes: (rec) => (rec.ops.some(([m]) => m === 'whereNull')
        ? [{ id: 'to-1', post_assessment_id: 'post-1', treatment_date: '2026-07-01' }]
        : []),
      lawn_assessments: [{ id: 'post-1', service_date: '2026-07-01', fawn_snapshot: null }],
    });

    const result = await wiki.sweepMissingOutcomeWeather();

    expect(result).toEqual({ checked: 1, enriched: 0 });
    expect(state.calls.lawn_assessments).toHaveLength(1);
    expect(state.updates.treatment_outcomes).toBeUndefined();
  });

  test('a failed sweep query surfaces as an error result, not a healthy run', async () => {
    useDb({
      treatment_outcomes: () => { throw new Error('scan failed'); },
    });

    const result = await wiki.sweepMissingOutcomeWeather();

    expect(result.error).toBe('scan failed');
    expect(result.checked).toBe(0);
  });
});
