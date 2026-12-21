'use strict';

const sharp = require('sharp');
const {
  downscaleImageForLlm,
  visitPhotoFingerprint,
  PRIMARY_GEMINI_MAX_MS,
  LLM_IMAGE_MAX_EDGE,
  LLM_IMAGE_MIN_RESIZE_BYTES,
} = require('../services/lawn-visit-assessment');
const {
  NO_OBSERVATIONS,
  customerObservations,
  sanitizeCustomerPhotoSummary,
  resolveCustomerPhotoSummary,
  isInternalObservationText,
} = require('../services/lawn-visit-customer-copy');
const { buildLawnReportV2 } = require('../services/service-report/lawn-report-v2');
const { UNAVAILABLE_OBSERVATIONS } = require('../services/lawn-visit-result');

describe('Lawn AI reliability & customer report leak guards', () => {
  describe('LLM wire image downscaling and Neon timeout headroom', () => {
    test('PRIMARY_GEMINI_MAX_MS gives Neon 35 s headroom above its 33.2 s p95', () => {
      expect(PRIMARY_GEMINI_MAX_MS).toBe(35000);
    });

    test('downscales large high-res JPEG photos to <= 1024 px for LLM calls while preserving small inputs', async () => {
      // Synthetic noisy 2000x1500 JPEG comfortably exceeds LLM_IMAGE_MIN_RESIZE_BYTES (~180 KB).
      const width = 2000;
      const height = 1500;
      const raw = Buffer.alloc(width * height * 3);
      for (let i = 0; i < raw.length; i += 3) {
        raw[i] = (i * 17) & 255;
        raw[i + 1] = ((i * 31) ^ 0x55) & 255;
        raw[i + 2] = ((i * 13) + 40) & 255;
      }
      const bigJpeg = await sharp(raw, { raw: { width, height, channels: 3 } })
        .jpeg({ quality: 92 })
        .toBuffer();
      expect(bigJpeg.length).toBeGreaterThan(LLM_IMAGE_MIN_RESIZE_BYTES);

      const resized = await downscaleImageForLlm({
        data: bigJpeg.toString('base64'),
        mimeType: 'image/jpeg',
        label: 'Photo 1 (front)',
      });
      const outBuf = Buffer.from(resized.data, 'base64');
      const meta = await sharp(outBuf).metadata();
      expect(Math.max(meta.width, meta.height)).toBeLessThanOrEqual(LLM_IMAGE_MAX_EDGE);
      expect(outBuf.length).toBeLessThan(bigJpeg.length);
      expect(resized.label).toBe('Photo 1 (front)');
      expect(resized.mimeType).toBe('image/jpeg');

      // Tiny mock / already-compact images pass through unchanged.
      const tiny = { data: 'YQ==', mimeType: 'image/jpeg', label: 'Photo 2 (close_up)' };
      expect(await downscaleImageForLlm(tiny)).toEqual(tiny);
    });

    test('visitPhotoFingerprint stays stable for identical photo sets and changes when a 3rd photo or zone changes', () => {
      const a = [{ data: 'YQ==', mimeType: 'image/jpeg' }, { data: 'Yg==', mimeType: 'image/jpeg' }];
      const b = [{ data: 'YQ==', mimeType: 'image/jpeg' }, { data: 'Yg==', mimeType: 'image/jpeg' }];
      const c = [...a, { data: 'Yw==', mimeType: 'image/jpeg' }];
      expect(visitPhotoFingerprint(a, ['front', 'close_up'])).toBe(visitPhotoFingerprint(b, ['front', 'close_up']));
      expect(visitPhotoFingerprint(a, ['front', 'close_up'])).not.toBe(visitPhotoFingerprint(c, ['front', 'close_up', 'trouble']));
      expect(visitPhotoFingerprint(a, ['front', 'close_up'])).not.toBe(visitPhotoFingerprint(a, ['front', 'trouble']));
    });
  });

  describe('Customer web & PDF photoSummary leak guards (fail-closed)', () => {
    const blockedSamples = [
      UNAVAILABLE_OBSERVATIONS,
      'Visual analysis unavailable.',
      'Compared to 2026-11-20: Worse — an increase in diffuse tan thinning patches is visible across the front turf area.',
      'Compared to 2026-11-09: Same — turf density, rich green color, and clean weed-free canopy remain consistent.',
      'Compared to the last visit: Better — fuller grass along the walkway.',
      'Purple valve box lid near the walkway indicates reclaimed water on site.',
      'The front lawn area exhibits good overall density and uniform winter color with minimal weed pressure. A close-up view reveals an isolated area of thinning and browning that warrants monitoring, though missing back, side, and blade-crown shots limit evaluation of the rest of the property.',
      'Overall good coverage, though without back or side photos we cannot assess the backyard.',
    ];

    test.each(blockedSamples)('blocks internal/unavailable observation from customerObservations and buildLawnReportV2: %s', (sample) => {
      expect(isInternalObservationText(sample)).toBe(true);
      expect(sanitizeCustomerPhotoSummary(sample)).toBeNull();
      expect(customerObservations(sample, [])).toBe(NO_OBSERVATIONS);

      const reportV2 = buildLawnReportV2({
        lawnAssessment: {
          assessmentDate: '2026-12-19',
          scores: { overallScore: 85, turfDensity: 81, weedSuppression: 85, colorHealth: 85, stressDamage: 83 },
          observations: sample,
          photos: [{ url: 'https://img.test/front.jpg', zone: 'front', isBest: true, qualityScore: 80 }],
          turfProfile: { grassType: 'st_augustine' },
        },
      });
      expect(reportV2.photoSummary).toBeNull();
    });

    test('preserves clean customer-facing photo summaries intact', () => {
      const cleanSamples = [
        'Overall the lawn photographs healthy and green, with a thinner, lighter strip along the driveway edge and a few soft-edged patches in the shaded back corner worth watching.',
        'A few thin tan patches along the driveway edge.',
        'Turf is dense and even across the front yard.',
      ];
      for (const sample of cleanSamples) {
        expect(isInternalObservationText(sample)).toBe(false);
        expect(sanitizeCustomerPhotoSummary(sample)).toBe(sample);
        const reportV2 = buildLawnReportV2({
          lawnAssessment: {
            assessmentDate: '2026-12-19',
            scores: { overallScore: 82, turfDensity: 80, weedSuppression: 84, colorHealth: 85, stressDamage: 80 },
            observations: sample,
            photos: [{ url: 'https://img.test/front.jpg', zone: 'front', isBest: true, qualityScore: 80 }],
            turfProfile: { grassType: 'st_augustine' },
          },
        });
        expect(reportV2.photoSummary).toBe(sample);
      }
    });

    test('falls back to safety-screened aiSummary when observations holds internal comparison or missing-shot coaching', () => {
      const internalObs = 'Compared to 2026-11-20: Worse — an increase in diffuse tan thinning patches is visible across the front turf area. Missing back/side overviews and a blade-crown detail shot limit definitive diagnosis.';
      const cleanAiSummary = 'Jordan, your St. Augustine lawn still has good color and coverage with broadleaf weeds largely in check, but the tan, thinning patches in the front have increased since the last visit.';
      expect(resolveCustomerPhotoSummary({ observations: internalObs, aiSummary: cleanAiSummary })).toBe(cleanAiSummary);

      const reportV2 = buildLawnReportV2({
        lawnAssessment: {
          assessmentDate: '2026-12-18',
          scores: { overallScore: 80, turfDensity: 80, weedSuppression: 76, colorHealth: 87, stressDamage: 77 },
          observations: internalObs,
          aiSummary: cleanAiSummary,
          photos: [{ url: 'https://img.test/front.jpg', zone: 'front', isBest: true, qualityScore: 85 }],
          turfProfile: { grassType: 'st_augustine' },
        },
      });
      expect(reportV2.photoSummary).toBe(cleanAiSummary);
    });

    test('fails closed to null when fallback aiSummary contains unconfirmed disease claims, access codes, or banned copy', () => {
      const internalObs = 'Compared to 2026-11-20: Same. Missing back/side shots limit evaluation.';
      const unsafeSummaries = [
        'Confirmed chinch bug infestation across the front yard.',
        'Large patch fungal disease is active near the driveway.',
        'Gate code 4821 worked fine and lawn looks good.',
        'Treatment is pet-safe and guaranteed to eliminate weeds.',
        'The treated areas are non-toxic.',
        'No poison was used on the lawn today.',
        'The front yard treatment is safe for everyone.',
        `${'Your front turf shows steady winter color, '.repeat(13)}and the treated turf is safe once dry; your technician confirms the timing.`,
        'Visual analysis unavailable',
      ];
      for (const bad of unsafeSummaries) {
        expect(resolveCustomerPhotoSummary({ observations: internalObs, aiSummary: bad })).toBeNull();
      }
    });
  });

  describe('Unavailable-run confirm photo visibility promotion', () => {
    function buildMockTrx({ runStatus, photos, bestPhotoId = null }) {
      const state = {
        assessment: {
          id: 'la-1',
          customer_id: 'cust-1',
          confirmed_by_tech: false,
          best_photo_id: bestPhotoId,
          observations: runStatus === 'unavailable' ? UNAVAILABLE_OBSERVATIONS : NO_OBSERVATIONS,
          adjusted_scores: null,
          turf_density: null,
          weed_suppression: null,
          color_health: null,
          fungus_control: null,
          thatch_level: null,
          stress_damage: null,
          score_scale: 2,
        },
        run: {
          id: 'run-1',
          assessment_id: 'la-1',
          status: runStatus,
          findings: '[]',
          severities: null,
          scores_raw: null,
          scores_adjusted: null,
          observations: runStatus === 'unavailable' ? UNAVAILABLE_OBSERVATIONS : NO_OBSERVATIONS,
          reconciliation: JSON.stringify({ published_observations: runStatus === 'unavailable' ? UNAVAILABLE_OBSERVATIONS : NO_OBSERVATIONS }),
        },
        photos: photos.map((p) => ({ ...p })),
      };

      const makeBuilder = (table) => {
        const filters = {};
        let inIds = null;
        const api = {
          where(cond) { Object.assign(filters, cond); return api; },
          whereNot() { return api; },
          whereIn(col, vals) { if (col === 'id') inIds = new Set(vals); return api; },
          forUpdate() { return api; },
          orderBy() { return api; },
          first() {
            if (table === 'lawn_assessments') {
              if (filters.is_baseline) return Promise.resolve(null);
              return Promise.resolve({ ...state.assessment });
            }
            if (table === 'lawn_assessment_runs') return Promise.resolve({ ...state.run });
            return Promise.resolve(null);
          },
          update(patch) {
            if (table === 'lawn_assessments') {
              Object.assign(state.assessment, patch);
              return { returning: () => Promise.resolve([{ ...state.assessment }]) };
            }
            if (table === 'lawn_assessment_runs') {
              Object.assign(state.run, patch);
              return { returning: () => Promise.resolve([{ ...state.run }]) };
            }
            if (table === 'lawn_assessment_photos') {
              for (const row of state.photos) {
                if ((inIds && inIds.has(row.id)) || (filters.id && row.id === filters.id)) {
                  Object.assign(row, patch);
                }
              }
              return Promise.resolve(state.photos.length);
            }
            return Promise.resolve(0);
          },
          then(resolve, reject) {
            if (table === 'lawn_assessment_photos') {
              return Promise.resolve(state.photos.map((p) => ({ ...p }))).then(resolve, reject);
            }
            return Promise.resolve([]).then(resolve, reject);
          },
        };
        return api;
      };

      const trx = (table) => makeBuilder(table);
      trx.fn = { now: () => new Date().toISOString() };
      trx.raw = jest.fn(async () => ({ rows: [] }));
      trx.transaction = async (fn) => fn(trx);
      return { trx, state };
    }

    test('promotes hidden unrated photos to customer_visible and picks Front hero when confirming an unavailable run', async () => {
      const visitRuns = require('../services/lawn-visit-runs');
      const { trx, state } = buildMockTrx({
        runStatus: 'unavailable',
        photos: [
          { id: 'p-close', zone: 'close_up', photo_order: 0, customer_visible: false, quality_gate_passed: false, is_best_photo: false },
          { id: 'p-front', zone: 'front', photo_order: 1, customer_visible: false, quality_gate_passed: false, is_best_photo: false },
          { id: 'p-trouble', zone: 'trouble', photo_order: 2, customer_visible: false, quality_gate_passed: false, is_best_photo: false },
        ],
      });

      const out = await visitRuns.confirmRun({
        assessmentId: 'la-1',
        adjustedScores: { turf_density: 81, weed_suppression: 85, color_health: 85, stress_damage: 83 },
        technicianId: 'tech-1',
        propertyHistoryEnabled: false,
        scoreValue: (v) => Number(v),
        calculateOverallScore: () => 84,
      }, trx);

      expect(out.confirmed).toBe(true);
      expect(out.assessment.best_photo_id).toBe('p-front');
      expect(state.photos.every((p) => p.customer_visible === true && p.quality_gate_passed === true)).toBe(true);
      expect(state.photos.find((p) => p.id === 'p-front').is_best_photo).toBe(true);
      expect(state.photos.find((p) => p.id === 'p-close').is_best_photo).toBe(false);
    });

    test('never un-hides AI-rejected poor photos when confirming a complete run', async () => {
      const visitRuns = require('../services/lawn-visit-runs');
      const { trx, state } = buildMockTrx({
        runStatus: 'complete',
        bestPhotoId: 'p-front',
        photos: [
          { id: 'p-front', zone: 'front', photo_order: 0, customer_visible: true, quality_gate_passed: true, is_best_photo: true },
          { id: 'p-poor', zone: 'close_up', photo_order: 1, customer_visible: false, quality_gate_passed: false, is_best_photo: false },
        ],
      });

      const out = await visitRuns.confirmRun({
        assessmentId: 'la-1',
        adjustedScores: { turf_density: 81, weed_suppression: 85, color_health: 85, stress_damage: 83 },
        technicianId: 'tech-1',
        propertyHistoryEnabled: false,
        scoreValue: (v) => Number(v),
        calculateOverallScore: () => 84,
      }, trx);

      expect(out.confirmed).toBe(true);
      expect(state.photos.find((p) => p.id === 'p-poor').customer_visible).toBe(false);
      expect(state.photos.find((p) => p.id === 'p-poor').quality_gate_passed).toBe(false);
    });
  });

  describe('recent pending /assess dedupe matching', () => {
    const { matchesPendingRun, parseClampedTurfHeight, photoLabelsMatch } = require('../services/lawn-assess-dedupe');
    const { notesFingerprint } = require('../services/lawn-visit-assessment');
    const shotList = require('../services/lawn-photo-shots');

    test('photoLabelsMatch rejects reuse when a customer photo label pick changed under GATE_LAWN_PHOTO_LABEL_PICK', () => {
      const stored = JSON.stringify([{ filename: 'a', labelKey: 'side' }, { filename: 'b' }]);
      const sameReq = [{ zone: 'front', labelKey: 'side' }, { zone: 'close_up' }];
      const sameDefaultReq = [{ zone: 'front', labelKey: 'side' }, { zone: 'close_up', labelKey: 'close_up' }];
      const changedReq = [{ zone: 'front', labelKey: 'back' }, { zone: 'close_up' }];
      const clearedReq = [{ zone: 'front' }, { zone: 'close_up' }];

      expect(photoLabelsMatch(sameReq, stored, { labelPick: true, shotList })).toBe(true);
      expect(photoLabelsMatch(sameDefaultReq, stored, { labelPick: true, shotList })).toBe(true);
      expect(photoLabelsMatch(changedReq, stored, { labelPick: true, shotList })).toBe(false);
      expect(photoLabelsMatch(clearedReq, stored, { labelPick: true, shotList })).toBe(false);
      expect(photoLabelsMatch(changedReq, stored, { labelPick: false, shotList })).toBe(true);
    });

    test('clamps turfHeightIn identically to the route (0.5–8 in)', () => {
      expect(parseClampedTurfHeight('3.5')).toBe(3.5);
      expect(parseClampedTurfHeight(0.5)).toBe(0.5);
      expect(parseClampedTurfHeight(8)).toBe(8);
      expect(parseClampedTurfHeight('')).toBeNull();
      expect(parseClampedTurfHeight(null)).toBeNull();
      expect(parseClampedTurfHeight(0.2)).toBeNull();
      expect(parseClampedTurfHeight(12)).toBeNull();
      expect(parseClampedTurfHeight('abc')).toBeNull();
    });

    test('requires matching photo fingerprint, notes hash, clamped turf height, prompt version, and persisted photo_ids', () => {
      const noteHash = notesFingerprint('chinch bugs near driveway');
      const baseRow = {
        prompt_version: 'lawn-visit-v1-shot-list-lighting-scale2',
        technician_notes_present: true,
        photo_ids: JSON.stringify(['p1', 'p2']),
        vision_context: JSON.stringify({ turfHeightIn: 4 }),
        reconciliation: JSON.stringify({
          photo_fingerprint: 'fp-1',
          notes_hash: noteHash,
        }),
      };
      const baseQuery = {
        fingerprint: 'fp-1',
        notesPresent: true,
        notesHash: noteHash,
        turfHeightIn: '4',
        promptVersion: 'lawn-visit-v1-shot-list-lighting-scale2',
        photoCount: 2,
      };

      expect(matchesPendingRun(baseRow, baseQuery)).toBe(true);
      expect(matchesPendingRun({ ...baseRow, photo_ids: JSON.stringify([]) }, baseQuery)).toBe(false);
      expect(matchesPendingRun({ ...baseRow, photo_ids: JSON.stringify(['p1', null]) }, baseQuery)).toBe(false);
      expect(matchesPendingRun({ ...baseRow, photo_ids: JSON.stringify(['p1']) }, baseQuery)).toBe(false);
      expect(matchesPendingRun(baseRow, { ...baseQuery, fingerprint: 'fp-2' })).toBe(false);
      expect(matchesPendingRun(baseRow, { ...baseQuery, notesHash: notesFingerprint('different note') })).toBe(false);
      expect(matchesPendingRun(baseRow, { ...baseQuery, notesPresent: false, notesHash: null })).toBe(false);
      expect(matchesPendingRun(baseRow, { ...baseQuery, turfHeightIn: '3.5' })).toBe(false);
      expect(matchesPendingRun(baseRow, { ...baseQuery, promptVersion: 'other-version' })).toBe(false);
    });
  });
});
