const SKIP = !process.env.DATABASE_URL;
const { randomUUID } = require('crypto');
const { createLawnVisitDb } = require('./helpers/lawn-visit-db');
const { answer, finding, photo } = require('./helpers/lawn-visit-fixtures');

let mockKnex;
jest.mock('../models/db', () => mockKnex);
jest.mock('../middleware/admin-auth', () => ({ adminAuthenticate: (_req, _res, next) => next(), requireTechOrAdmin: (_req, _res, next) => next(), requireAdmin: (_req, _res, next) => next() }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));
jest.mock('../services/knowledge-bridge', () => ({}));
jest.mock('../services/lawn-intelligence', () => ({ assessPhotoQuality: jest.fn() }));
jest.mock('../services/photos', () => null);
jest.mock('../services/customer-pricing-ai', () => ({ withTurfProfileFence: (knex, _id, work) => knex.transaction(work) }));
jest.mock('../services/lawn-grass-context', () => ({
  ...jest.requireActual('../services/lawn-grass-context'),
  loadCustomerGrassContext: jest.fn(async () => ({ grassTypeLabel: 'St. Augustine', trackKey: 'st_augustine' })),
}));
jest.mock('../services/lawn-protocol-operating-layer', () => ({ getProtocolWindowContext: jest.fn(), summarizeProtocolContext: jest.fn() }));
jest.mock('../services/service-report/application-conditions', () => ({ fetchRecentMinTempF: jest.fn(async () => null) }));

(SKIP ? describe.skip : describe)('visit assessment route and provenance (real PostgreSQL)', () => {
  let owned;
  let assess;
  let runs;
  let lawn;
  let dispatch;
  let quality;
  let protocol;
  const oldVisitGate = process.env.GATE_LAWN_VISIT_ASSESSMENT;
  const oldHistoryGate = process.env.GATE_LAWN_PROPERTY_HISTORY;
  const photos = [photo('YQ==', 'front'), photo('Yg==', 'close_up'), photo('Yw==')];
  const complete = (extra = {}) => ({
    ...answer({ grass_type: 'unknown', findings: [finding({ photo_refs: [1, 3] })] }),
    photo_quality: [{ photo: 1, quality: 'adequate', issue: '' }, { photo: 2, quality: 'poor', issue: 'blurred' }, { photo: 3, quality: 'limited', issue: 'glare' }],
    ...extra,
  });

  beforeAll(async () => {
    owned = await createLawnVisitDb();
    mockKnex = owned.knex;
    for (const table of ['property_preferences', 'customer_turf_profiles']) {
      await mockKnex.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)', [owned.schema, table, table]);
    }
    // Imports capture this test-owned database, never the application pool.
    lawn = require('../services/lawn-assessment');
    jest.spyOn(lawn, 'assessInsertFields').mockResolvedValue({});
    jest.spyOn(lawn, 'analyzePhoto');
    runs = require('../services/lawn-visit-runs');
    dispatch = require('../services/llm/call').dispatchWithFallback;
    quality = require('../services/lawn-intelligence').assessPhotoQuality;
    protocol = require('../services/lawn-protocol-operating-layer').getProtocolWindowContext;
    assess = require('../routes/admin-lawn-assessment').stack.find((layer) => layer.route?.path === '/assess').route.stack[0].handle;
  }, 60000);
  beforeEach(() => {
    process.env.GATE_LAWN_VISIT_ASSESSMENT = 'true';
    process.env.GATE_LAWN_PROPERTY_HISTORY = 'false';
    jest.clearAllMocks();
    dispatch.mockResolvedValue({ ok: true, json: complete(), provider: 'gemini', model: 'fixture-model', usage: {}, failures: [] });
    quality.mockResolvedValue({ passed: true, issues: [] });
    protocol.mockResolvedValue(null);
    lawn.analyzePhoto.mockResolvedValue({ composite: { turf_density: 70, weed_coverage: 10, color_health: 7, fungal_activity: 'none', thatch_visibility: 'low', grass_type: null }, divergenceFlags: [] });
  });
  afterAll(async () => {
    if (oldVisitGate === undefined) delete process.env.GATE_LAWN_VISIT_ASSESSMENT; else process.env.GATE_LAWN_VISIT_ASSESSMENT = oldVisitGate;
    if (oldHistoryGate === undefined) delete process.env.GATE_LAWN_PROPERTY_HISTORY; else process.env.GATE_LAWN_PROPERTY_HISTORY = oldHistoryGate;
    jest.restoreAllMocks();
    if (owned) await owned.dispose();
  });

  async function customer(knex = mockKnex) {
    const id = randomUUID();
    await knex('customers').insert({ id, first_name: 'Assess fixture', phone: `+1555${String(parseInt(id.slice(0, 6), 16) % 10000000).padStart(7, '0')}` });
    return id;
  }
  async function request(body) {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    const next = jest.fn();
    await assess({ body, technicianId: null }, res, next);
    if (next.mock.calls.length) throw next.mock.calls[0][0];
    return { status: res.status.mock.calls[0]?.[0] || 200, body: res.json.mock.calls[0][0] };
  }

  test('one visit call persists unknown scores, owned text, and index-aligned photo evidence', async () => {
    const customerId = await customer();
    const { body } = await request({ customerId, photos, technicianNotes: 'Private fixture note' });
    expect(require('../services/logger').error).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(quality).not.toHaveBeenCalled();
    expect(lawn.analyzePhoto).not.toHaveBeenCalled();
    expect(protocol).not.toHaveBeenCalled();
    const run = await runs.loadRun(body.assessment.id, mockKnex);
    const stored = await mockKnex('lawn_assessments').where({ id: body.assessment.id }).first();
    const photoRows = await mockKnex('lawn_assessment_photos').where({ assessment_id: stored.id }).orderBy('photo_order');
    expect(body).toMatchObject({ success: true, aiAvailable: true, isBaseline: false, analyzedCount: 3, photosStored: 3 });
    expect(stored).toMatchObject({ is_baseline: false, confirmed_by_tech: false, color_health: null, overall_score: null });
    expect(run).toMatchObject({ assessment_id: stored.id, status: 'complete', photo_ids: photoRows.map((row) => row.id), technician_notes_present: true });
    expect(run.reconciliation.published_observations).toBe(stored.observations);
    expect(body.visitAssessment).toEqual(runs.responseForRun(run));
    expect(body.visitAssessment).not.toHaveProperty('raw_response');
    expect(body.visitAssessment).not.toHaveProperty('vision_context');
    expect(photoRows.map((row) => row.photo_type)).toEqual(['front_yard', 'close_up', 'general']);
    expect(photoRows.map((row) => row.zone)).toEqual(['front', 'close_up', null]);
    expect(photoRows.map((row) => row.customer_visible)).toEqual([true, false, true]);
    expect(photoRows.map((row) => row.is_best_photo)).toEqual([true, false, false]);
  });

  test('a read stores no score on the row, only its signals; score scale 2 still stamps the row and scale 1 leaves the stamp NULL', async () => {
    const visitAssessment = require('../services/lawn-visit-assessment');
    const real = visitAssessment.analyzeVisit;
    const rating = (value) => ({ determinable: true, value });
    const legacy = await request({ customerId: await customer(), photos });
    expect((await mockKnex('lawn_assessments').where({ id: legacy.body.assessment.id }).first()).score_scale).toBeNull();
    // GATE_LAWN_SCORE_SCALE_V2 needs GATE_LAWN_PROPERTY_HISTORY, which this suite keeps off: the read is forced to scale 2.
    const spy = jest.spyOn(visitAssessment, 'analyzeVisit').mockImplementation((args) => real({ ...args, scale2: true }));
    // A live read carries each photo's light (the visit assessment is on), so scale 2 runs under the lighting variant.
    dispatch.mockResolvedValue({
      ok: true, provider: 'gemini', model: 'fixture-model', usage: {}, failures: [],
      json: complete({
        scores: { turf_density: rating(82), weed_control: rating(78), color_health: rating(85), condition: rating(90) },
        photo_quality: [
          { photo: 1, quality: 'adequate', issue: '', lighting: 'full_sun', hard_shadows: 'no' },
          { photo: 2, quality: 'poor', issue: 'blurred', lighting: 'overcast', hard_shadows: 'unknown' },
          { photo: 3, quality: 'limited', issue: 'glare', lighting: 'full_sun', hard_shadows: 'yes' },
        ],
      }),
    });
    try {
      const scale2Customer = await customer();
      const [visit] = await mockKnex('scheduled_services').insert({ customer_id: scale2Customer, scheduled_date: '2026-10-20', service_type: 'lawn' }).returning('*');
      const { body } = await request({ customerId: scale2Customer, photos, serviceId: visit.id });
      const stored = await mockKnex('lawn_assessments').where({ id: body.assessment.id }).first();
      expect(stored).toMatchObject({ score_scale: 2, turf_density: null, weed_suppression: null, color_health: null, fungus_control: null, thatch_level: null, stress_damage: null, overall_score: null, confirmed_by_tech: false });
      expect(Object.keys(stored.composite_scores).sort()).toEqual(['drought_stress', 'observations', 'overwatering_signal']);
      expect(stored.adjusted_scores).toEqual(stored.composite_scores);
      for (const key of ['displayScores', 'adjustedScores', 'overallScore']) expect(body).not.toHaveProperty(key);
      // The screen's Last visit row on this read's scale comes back with the read (none here).
      expect(body).toHaveProperty('lastVisit', null);
      const run = await runs.loadRun(body.assessment.id, mockKnex);
      expect(run.prompt_version).toBe('lawn-visit-v1-lighting-scale2');
      // The run keeps each photo's light for the report's color comparison; the technician's answer leaves it out.
      const storedQuality = typeof run.photo_quality === 'string' ? JSON.parse(run.photo_quality) : run.photo_quality;
      expect(storedQuality.map((row) => [row.photo, row.quality, row.lighting, row.hard_shadows])).toEqual([
        [1, 'adequate', 'full_sun', false], [2, 'poor', 'overcast', null], [3, 'limited', 'full_sun', true],
      ]);
      expect(body.visitAssessment.photoQuality.map((row) => Object.keys(row).sort())).toEqual([['issue', 'photo', 'quality'], ['issue', 'photo', 'quality'], ['issue', 'photo', 'quality']]);
      // Both providers miss: the row is stamped the same way.
      dispatch.mockResolvedValue({ ok: false, reason: 'gemini_timeout', failures: [] });
      const missed = await request({ customerId: await customer(), photos });
      expect(missed.body.aiAvailable).toBe(false);
      expect((await mockKnex('lawn_assessments').where({ id: missed.body.assessment.id }).first()).score_scale).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  test('provider exhaustion stores a pending unavailable assessment with no healthy defaults', async () => {
    dispatch.mockResolvedValue({ ok: false, reason: 'all_providers_failed', failures: [{ provider: 'gemini', reason: 'timeout' }] });
    const { body } = await request({ customerId: await customer(), photos });
    expect(body).toMatchObject({ success: true, aiAvailable: false, bestPhotoId: null, visitAssessment: { status: 'unavailable' } });
    for (const key of ['turf_density', 'weed_suppression', 'color_health', 'fungus_control', 'thatch_level', 'stress_damage']) expect(body.assessment[key]).toBeNull();
    expect((await mockKnex('lawn_assessment_photos').where({ assessment_id: body.assessment.id })).every((row) => !row.customer_visible)).toBe(true);
  });

  test('all-poor photos return the retake hold without writing an assessment or run', async () => {
    dispatch.mockResolvedValue({ ok: true, json: complete({ photo_quality: photos.map((_, index) => ({ photo: index + 1, quality: 'poor', issue: 'blurred' })) }) });
    const customerId = await customer();
    expect((await request({ customerId, photos })).body.success).toBe(false);
    expect(await mockKnex('lawn_assessments').where({ customer_id: customerId })).toEqual([]);
    expect(await mockKnex('lawn_assessment_runs').where({ customer_id: customerId })).toEqual([]);
  });

  test('bad photos and a service owned by another customer fail before paid analysis', async () => {
    const customerId = await customer();
    expect((await request({ customerId, photos: [photo('YQ==', 'garage')] })).status).toBe(400);
    const [service] = await mockKnex('scheduled_services').insert({ customer_id: await customer(), scheduled_date: '2026-06-08', service_type: 'lawn' }).returning('*');
    expect((await request({ customerId, photos, serviceId: service.id })).status).toBe(400);
    expect(dispatch).not.toHaveBeenCalled();
  });

  test('a run insert failure rolls back the assessment instead of leaving a legacy fallback row', async () => {
    const customerId = await customer();
    await mockKnex.raw('ALTER TABLE lawn_assessment_runs ADD CONSTRAINT fail_run_insert CHECK (false) NOT VALID');
    try {
      await expect(request({ customerId, photos })).rejects.toMatchObject({ code: '23514' });
      expect(await mockKnex('lawn_assessments').where({ customer_id: customerId })).toEqual([]);
      expect(await mockKnex('lawn_assessment_photos').where({ customer_id: customerId })).toEqual([]);
    } finally { await mockKnex.raw('ALTER TABLE lawn_assessment_runs DROP CONSTRAINT fail_run_insert'); }
  });

  test('a failed photo row leaves its prompt-position gap in the persisted run', async () => {
    await mockKnex.raw('ALTER TABLE lawn_assessment_photos ADD CONSTRAINT skip_middle_photo CHECK (photo_order <> 1) NOT VALID');
    try {
      const { body } = await request({ customerId: await customer(), photos });
      const run = await runs.loadRun(body.assessment.id, mockKnex);
      const rows = await mockKnex('lawn_assessment_photos').where({ assessment_id: body.assessment.id }).orderBy('photo_order');
      expect(run.photo_ids).toEqual([rows[0].id, null, rows[1].id]);
    } finally { await mockKnex.raw('ALTER TABLE lawn_assessment_photos DROP CONSTRAINT skip_middle_photo'); }
  });

  test('turning the visit gate off restores per-photo calls and ignores a pending run for the legacy baseline', async () => {
    const customerId = await customer();
    await request({ customerId, photos });
    expect(await runs.priorAssessmentCount(customerId, mockKnex)).toBe(0);
    process.env.GATE_LAWN_VISIT_ASSESSMENT = 'false';
    jest.clearAllMocks();
    const { body } = await request({ customerId, photos });
    expect(body.isBaseline).toBe(true);
    expect(body).not.toHaveProperty('visitAssessment');
    expect(dispatch).not.toHaveBeenCalled();
    expect(quality).toHaveBeenCalledTimes(3);
    expect(lawn.analyzePhoto).toHaveBeenCalledTimes(3);
    expect(await runs.loadRun(body.assessment.id, mockKnex)).toBeUndefined();
    expect(await runs.priorAssessmentCount(customerId, mockKnex)).toBe(1);
    await mockKnex('lawn_assessments').where({ customer_id: customerId }).update({ confirmed_by_tech: true });
    expect(await runs.priorAssessmentCount(customerId, mockKnex)).toBe(2);
  });

  test('gate off still records a technician-chosen slot; unlabeled photos keep the upload-order type', async () => {
    const customerId = await customer();
    process.env.GATE_LAWN_VISIT_ASSESSMENT = 'false';
    const { body } = await request({ customerId, photos });
    const photoRows = await mockKnex('lawn_assessment_photos').where({ assessment_id: body.assessment.id }).orderBy('photo_order');
    expect(photoRows.map((row) => row.zone)).toEqual(['front', 'close_up', null]);
    expect(photoRows.map((row) => row.photo_type)).toEqual(['front_yard', 'close_up', 'trouble_spot']);
  });

  test('shot list on: the capture mode is stored beside every photo and zones round-trip; the eval case reads it back', async () => {
    const evalLib = require('../services/eval/lawn-visit-assessment-eval');
    const shotPhotos = [photo('YQ==', 'front'), photo('Yg==', 'back'), photo('Yw==', 'close_up')];
    process.env.GATE_LAWN_SHOT_LIST = 'true';
    try {
      dispatch.mockResolvedValue({ ok: true, json: { ...complete(), photo_quality: shotPhotos.map((_, i) => ({ photo: i + 1, quality: 'adequate', issue: '' })) }, provider: 'gemini', model: 'fixture-model', usage: {}, failures: [] });
      const { body } = await request({ customerId: await customer(), photos: shotPhotos });
      const stored = await mockKnex('lawn_assessments').where({ id: body.assessment.id }).first();
      expect(stored.photos.map((meta) => meta.photoVocabulary)).toEqual(['shot_list_v1', 'shot_list_v1', 'shot_list_v1']);
      const rows = await mockKnex('lawn_assessment_photos').where({ assessment_id: stored.id }).orderBy('photo_order');
      expect(rows.map((row) => row.zone)).toEqual(['front', 'back', 'close_up']);
      // This harness has no S3, so the route stored `pending/...` keys, which the
      // eval (rightly) treats as an incomplete photo set and skips. Give the rows
      // the keys a captured visit has, as the exporter would see them.
      expect(rows.every((row) => row.s3_key.startsWith('pending/'))).toBe(true);
      const testCase = evalLib.fixtureCase(stored, rows.map((row) => ({ ...row, s3_key: `lawn/${row.id}.jpg` })), {});
      expect(testCase.incompletePhotos).toBe(false);
      expect(testCase.photoVocabulary).toBe('shot_list_v1');
      const seen = [];
      const out = await evalLib.runEval([testCase], { analyzeVisit: async (input) => { seen.push(input); return { status: 'unavailable' }; }, loadPhoto: async () => ({ data: 'YQ==', mimeType: 'image/jpeg' }) });
      expect(out.skipped).toEqual([]);
      expect(seen).toHaveLength(1);
      expect(seen[0].shotList).toBe(true);
      expect(seen[0].photos.map((p) => p.zone)).toEqual(['front', 'back', 'close_up']);
    } finally {
      delete process.env.GATE_LAWN_SHOT_LIST;
    }
  });

  test('GATE_LAWN_PHOTO_LABEL_PICK: a pick differing from the slot is stored beside its photo; same-as-slot and unknown picks are dropped; gate off stores none', async () => {
    const pickPhotos = [
      { ...photo('YQ==', 'front'), labelKey: 'garage' },
      { ...photo('Yg==', 'shade'), labelKey: 'close_up' },
      { ...photo('Yw==', 'close_up'), labelKey: 'close_up' },
    ];
    const run = async () => {
      dispatch.mockResolvedValue({ ok: true, json: { ...complete(), photo_quality: pickPhotos.map((_, i) => ({ photo: i + 1, quality: 'adequate', issue: '' })) }, provider: 'gemini', model: 'fixture-model', usage: {}, failures: [] });
      const { body } = await request({ customerId: await customer(), photos: pickPhotos });
      const stored = await mockKnex('lawn_assessments').where({ id: body.assessment.id }).first();
      return stored.photos.map((meta) => meta.labelKey ?? null);
    };
    process.env.GATE_LAWN_SHOT_LIST = 'true';
    try {
      expect(await run()).toEqual([null, null, null]);
      process.env.GATE_LAWN_PHOTO_LABEL_PICK = 'true';
      expect(await run()).toEqual([null, 'close_up', null]);
    } finally {
      delete process.env.GATE_LAWN_SHOT_LIST;
      delete process.env.GATE_LAWN_PHOTO_LABEL_PICK;
    }
  });

  test('shot list off: nothing new is stored beside the photos, and the replay is the legacy one', async () => {
    const evalLib = require('../services/eval/lawn-visit-assessment-eval');
    const { body } = await request({ customerId: await customer(), photos });
    const stored = await mockKnex('lawn_assessments').where({ id: body.assessment.id }).first();
    for (const meta of stored.photos) expect(Object.keys(meta).sort()).toEqual(['filename', 'uploadedAt']);
    const rows = await mockKnex('lawn_assessment_photos').where({ assessment_id: stored.id }).orderBy('photo_order');
    const testCase = evalLib.fixtureCase(stored, rows, {});
    expect(Object.keys(testCase)).not.toContain('photoVocabulary');
  });

  test('gate off still rejects two Front photos', async () => {
    const customerId = await customer();
    process.env.GATE_LAWN_VISIT_ASSESSMENT = 'false';
    const twoFronts = photos.map((photo) => ({ ...photo, zone: 'front' }));
    const { status, body } = await request({ customerId, photos: twoFronts });
    expect(status).toBe(400);
    expect(body.error).toMatch(/only one photo can be the front/i);
  });

  test('the optional run table read leaves a caller transaction usable during migration lag', async () => {
    const legacy = await createLawnVisitDb(false);
    try {
      const customerId = await customer(legacy.knex);
      await legacy.knex.transaction(async (trx) => {
        await trx('lawn_assessments').insert({ customer_id: customerId, service_date: '2026-06-08' });
        expect(await runs.priorAssessmentCount(customerId, trx)).toBe(1);
        await trx('lawn_assessments').where({ customer_id: customerId }).update({ observations: 'Committed after missing run table' });
      });
      expect((await legacy.knex('lawn_assessments').where({ customer_id: customerId }).first()).observations).toBe('Committed after missing run table');
    } finally { await legacy.dispose(); }
  });

  test('concurrent legacy replacements install only one baseline after a pending visit run', async () => {
    const customerId = await customer();
    await request({ customerId, photos });
    process.env.GATE_LAWN_VISIT_ASSESSMENT = 'false';
    await Promise.all([request({ customerId, photos }), request({ customerId, photos })]);
    expect(await mockKnex('lawn_assessments').where({ customer_id: customerId, is_baseline: true })).toHaveLength(1);
  });

  test('an unrelated schema error is propagated without aborting the outer transaction', async () => {
    const customerId = await customer();
    const rollback = new Error('restore fixture column');
    await expect(mockKnex.transaction(async (trx) => {
      await trx.raw('ALTER TABLE lawn_assessment_runs RENAME COLUMN assessment_id TO missing_assessment_id');
      await expect(runs.priorAssessmentCount(customerId, trx)).rejects.toMatchObject({ code: '42703' });
      expect((await trx('customers').where({ id: customerId }).first()).id).toBe(customerId);
      throw rollback;
    })).rejects.toBe(rollback);
  });

  test('duplicate pending /assess with identical photos reuses the existing complete run without re-calling the LLM', async () => {
    const router = require('../routes/admin-lawn-assessment');
    const dedupeLayer = router.stack.find((layer) => !layer.route && layer.name === 'maybeReuseRecentAssess');
    expect(dedupeLayer).toBeTruthy();
    const customerId = await customer();
    const [service] = await mockKnex('scheduled_services')
      .insert({ customer_id: customerId, scheduled_date: '2026-12-19', service_type: 'Every 6 Weeks Lawn Care Service' })
      .returning('*');
    const callThroughDedupe = async (body) => {
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
      const req = { method: 'POST', body, technicianId: null, adminUser: { role: 'admin' } };
      let passed = false;
      await dedupeLayer.handle(req, res, (err) => { if (err) throw err; passed = true; });
      if (passed) {
        const next = jest.fn();
        await assess(req, res, next);
        if (next.mock.calls.length) throw next.mock.calls[0][0];
      }
      return { status: res.status.mock.calls[0]?.[0] || 200, body: res.json.mock.calls[0][0] };
    };

    const twoPhotos = [photo('YQ==', 'front'), photo('Yg==', 'close_up')];
    dispatch.mockResolvedValueOnce({
      ok: true,
      json: complete({
        findings: [finding({ photo_refs: [1, 2] })],
        photo_quality: [{ photo: 1, quality: 'adequate', issue: '' }, { photo: 2, quality: 'adequate', issue: '' }],
      }),
      provider: 'gemini',
      model: 'fixture-model',
      usage: {},
      failures: [],
    });
    const first = await callThroughDedupe({ customerId, serviceId: service.id, photos: twoPhotos, preSpray: true });
    expect(first.status).toBe(200);
    expect(first.body.reused).toBeUndefined();
    expect(dispatch).toHaveBeenCalledTimes(1);

    // Exact same photos + serviceId within 10 min -> reused, zero extra LLM calls, zero duplicate rows.
    const second = await callThroughDedupe({ customerId, serviceId: service.id, photos: twoPhotos, preSpray: true });
    expect(second.status).toBe(200);
    expect(second.body.reused).toBe(true);
    expect(second.body.assessment.id).toBe(first.body.assessment.id);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(await mockKnex('lawn_assessments').where({ customer_id: customerId, service_id: service.id })).toHaveLength(1);

    // Adding a 3rd photo changes the fingerprint -> runs a fresh assessment.
    const third = await callThroughDedupe({ customerId, serviceId: service.id, photos: [...twoPhotos, photo('Yw==', 'trouble')], preSpray: true });
    expect(third.status).toBe(200);
    expect(third.body.reused).toBeUndefined();
    expect(third.body.assessment.id).not.toBe(first.body.assessment.id);
    expect(dispatch).toHaveBeenCalledTimes(2);

    // Changing technicianNotes text on the same 3 photos -> runs fresh (does not reuse stale note run).
    const fourth = await callThroughDedupe({
      customerId, serviceId: service.id, photos: [...twoPhotos, photo('Yw==', 'trouble')], technicianNotes: 'chinch bug damage near curb', preSpray: true,
    });
    expect(fourth.status).toBe(200);
    expect(fourth.body.reused).toBeUndefined();
    expect(dispatch).toHaveBeenCalledTimes(3);

    // Same 3 photos + identical technicianNotes -> reuses the 4th run.
    const fifth = await callThroughDedupe({
      customerId, serviceId: service.id, photos: [...twoPhotos, photo('Yw==', 'trouble')], technicianNotes: 'chinch bug damage near curb', preSpray: true,
    });
    expect(fifth.status).toBe(200);
    expect(fifth.body.reused).toBe(true);
    expect(fifth.body.assessment.id).toBe(fourth.body.assessment.id);
    expect(dispatch).toHaveBeenCalledTimes(3);
  });

  test('confirming an unavailable run promotes its unrated photos to customer_visible and sets Front hero', async () => {
    const customerId = await customer();
    dispatch.mockResolvedValue({ ok: false, reason: 'all_providers_failed', failures: [{ provider: 'gemini', reason: 'gemini_timeout' }] });
    const { body } = await request({ customerId, photos: [photo('Yg==', 'close_up'), photo('YQ==', 'front'), photo('Yw==', 'trouble')] });
    expect(body.aiAvailable).toBe(false);
    const beforeRows = await mockKnex('lawn_assessment_photos').where({ assessment_id: body.assessment.id }).orderBy('photo_order');
    expect(beforeRows.every((r) => !r.customer_visible)).toBe(true);

    const out = await runs.confirmRun({
      assessmentId: body.assessment.id,
      propertyHistoryEnabled: false,
    }, mockKnex);

    expect(out.assessment.confirmed_by_tech).toBe(true);
    const afterRows = await mockKnex('lawn_assessment_photos').where({ assessment_id: body.assessment.id }).orderBy('photo_order');
    expect(afterRows.every((r) => r.customer_visible === true && r.quality_gate_passed === true)).toBe(true);
    const frontRow = afterRows.find((r) => r.zone === 'front');
    expect(frontRow.is_best_photo).toBe(true);
    expect(out.assessment.best_photo_id).toBe(frontRow.id);
  });

  test('lawn-report-photo-check SQL flags unexplained hidden photos and missing/unusable heroes in Postgres', async () => {
    const { _private } = require('../services/lawn-report-photo-check');
    const customerId = await customer();
    const now = new Date();
    const since = new Date(now.getTime() - 7 * 86400 * 1000);

    // 1. Complete run with a passed-quality photo that became hidden -> MUST flag hidden.
    const [hiddenPassed] = await mockKnex('lawn_assessments').insert({
      customer_id: customerId, service_date: '2026-12-19', confirmed_by_tech: true, confirmed_at: now,
    }).returning('*');
    await mockKnex('lawn_assessment_runs').insert({
      assessment_id: hiddenPassed.id, customer_id: customerId, status: 'complete', prompt_version: 'v1', context_hash: 'h1',
    });
    await mockKnex('lawn_assessment_photos').insert({
      assessment_id: hiddenPassed.id, customer_id: customerId, s3_key: 'lawn/passed-hidden.jpg',
      filename: 'a.jpg', mime_type: 'image/jpeg', photo_order: 0,
      quality_score: 80, quality_gate_passed: true, quality_issues: '[]', customer_visible: false, is_best_photo: false,
    });

    // 2. Legacy assessment where every photo was explicitly rejected as poor -> MUST NOT flag.
    const [legacyPoor] = await mockKnex('lawn_assessments').insert({
      customer_id: customerId, service_date: '2026-12-19', confirmed_by_tech: true, confirmed_at: now,
    }).returning('*');
    await mockKnex('lawn_assessment_photos').insert({
      assessment_id: legacyPoor.id, customer_id: customerId, s3_key: 'lawn/poor-only.jpg',
      filename: 'b.jpg', mime_type: 'image/jpeg', photo_order: 0,
      quality_score: 20, quality_gate_passed: false, quality_issues: JSON.stringify(['blurry']), customer_visible: false, is_best_photo: false,
    });

    // 3. Confirmed assessment with usable visible photo but pending/ hero -> MUST flag missing hero.
    const [staleHero] = await mockKnex('lawn_assessments').insert({
      customer_id: customerId, service_date: '2026-12-19', confirmed_by_tech: true, confirmed_at: now,
    }).returning('*');
    const [pendingHeroPhoto] = await mockKnex('lawn_assessment_photos').insert({
      assessment_id: staleHero.id, customer_id: customerId, s3_key: 'pending/stale/front.jpg',
      filename: 'p.jpg', mime_type: 'image/jpeg', photo_order: 0,
      quality_score: 80, quality_gate_passed: true, quality_issues: '[]', customer_visible: true, is_best_photo: true,
    }).returning('*');
    await mockKnex('lawn_assessment_photos').insert({
      assessment_id: staleHero.id, customer_id: customerId, s3_key: 'lawn/usable-back.jpg',
      filename: 'u.jpg', mime_type: 'image/jpeg', photo_order: 1,
      quality_score: 80, quality_gate_passed: true, quality_issues: '[]', customer_visible: true, is_best_photo: false,
    });
    await mockKnex('lawn_assessments').where({ id: staleHero.id }).update({ best_photo_id: pendingHeroPhoto.id });

    // 4. Healthy confirmed assessment with valid visible hero -> MUST NOT flag either check.
    const [healthy] = await mockKnex('lawn_assessments').insert({
      customer_id: customerId, service_date: '2026-12-19', confirmed_by_tech: true, confirmed_at: now,
    }).returning('*');
    const [healthyPhoto] = await mockKnex('lawn_assessment_photos').insert({
      assessment_id: healthy.id, customer_id: customerId, s3_key: 'lawn/healthy-front.jpg',
      filename: 'h.jpg', mime_type: 'image/jpeg', photo_order: 0,
      quality_score: 80, quality_gate_passed: true, quality_issues: '[]', customer_visible: true, is_best_photo: true,
    }).returning('*');
    await mockKnex('lawn_assessments').where({ id: healthy.id }).update({ best_photo_id: healthyPhoto.id });

    const [hiddenRows, heroRows] = await Promise.all([
      _private.readHiddenPhotoAssessments(mockKnex, since),
      _private.readMissingHeroAssessments(mockKnex, since),
    ]);
    expect(hiddenRows.map((r) => r.id)).toContain(hiddenPassed.id);
    expect(hiddenRows.map((r) => r.id)).not.toContain(legacyPoor.id);
    expect(hiddenRows.map((r) => r.id)).not.toContain(healthy.id);
    expect(heroRows.map((r) => r.id)).toContain(staleHero.id);
    expect(heroRows.map((r) => r.id)).not.toContain(healthy.id);
  });
});
