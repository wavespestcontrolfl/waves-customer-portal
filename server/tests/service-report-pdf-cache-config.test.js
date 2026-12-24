const mockBuildReportV1Data = jest.fn(async () => ({}));
const mockBuildServiceReportDynamicContext = jest.fn(async () => ({}));
const mockRenderServiceReportV1Pdf = jest.fn(async () => ({ pdf: Buffer.from('%PDF-1.4'), imageFailures: 0 }));
const mockGetHealthyStoredReportPdf = jest.fn(async () => null);
const mockPutReportPdf = jest.fn(async (recordId, pdf, { visibilitySignature } = {}) => (
  `reports/${recordId}/report-${visibilitySignature}.pdf`
));
const mockReportPdfStorageKey = jest.fn((recordId, { visibilitySignature } = {}) => (
  `reports/${recordId}/report-${visibilitySignature}.pdf`
));
let mockActivePestPressureConfig;
const mockLoadActiveConfig = jest.fn(async () => mockActivePestPressureConfig);
const mockPestPressureVisibilitySignature = jest.fn((config) => `sig-${config.key}`);

jest.mock('../services/service-report/report-data', () => ({
  buildReportV1Data: mockBuildReportV1Data,
  // Real implementation: pure, synchronous, and part of the render path
  // (queued PDFs must never fossilize live-only schedule fields).
  stripLiveOnlyScheduleFields: jest.requireActual('../services/service-report/report-data').stripLiveOnlyScheduleFields,
  // Same precedent for report_copy's own live-only strip (codex P1
  // 2026-09-28, GATE_REPORT_PRODUCT_COPY) — pdf-queue.js calls this
  // unconditionally on every render.
  stripLiveOnlyReportProductCopy: jest.requireActual('../services/service-report/report-data').stripLiveOnlyReportProductCopy,
  // Storage-key component (#3168). Stubbed empty here the same way
  // timeOnSiteAdjustedPdfSignature is: this suite asserts the Pest Pressure
  // config threading, and a non-empty component would only add noise to the
  // expected key.
  lawnAssessmentPdfSignature: async () => '',
  // Non-lawn fixture: nothing to pin, empty key component (#3172).
  resolveCanonicalLawnRender: jest.fn(async () => ({ pin: null, signature: '' })),
}));
// Photo-set key component (#4091). Stubbed empty like the lawn / time-on-site
// components above: the real one queries service_photos with orderBy, which
// this suite's minimal knex stub does not model, and its failure posture
// (unique token → fence trips → nothing stored) would mask the config
// assertions. Its own behavior is pinned in photo-set-signature.test.js.
jest.mock('../services/service-report/photo-set-signature', () => ({
  reportPhotoSetPdfSignature: async () => '',
}));
jest.mock('../services/service-report/dynamic-context', () => ({
  buildServiceReportDynamicContext: mockBuildServiceReportDynamicContext,
}));
jest.mock('../services/service-report/pdf', () => ({
  renderServiceReportV1Pdf: mockRenderServiceReportV1Pdf,
  // Photo-reachability probe (codex P2 #3176 r18): reachable here — this
  // suite asserts the config keying, not the photo gate.
  countUnreachableReportPhotos: jest.fn().mockResolvedValue(0),
}));
jest.mock('../services/service-report/pdf-storage', () => ({
  getHealthyStoredReportPdf: mockGetHealthyStoredReportPdf,
  putReportPdf: mockPutReportPdf,
  reportPdfStorageKey: mockReportPdfStorageKey,
  // Real behavior: '' for every record without the timeOnSiteAdjusted /
  // reentryAdjusted markers (see admin-dispatch-time-on-site.test.js and
  // admin-dispatch-reentry.test.js for the components' own tests).
  timeOnSiteAdjustedPdfSignature: () => '',
  reentryAdjustedPdfSignature: () => '',
  joinedReportPdfSignature: () => '',
  treeShrubReviewPdfSignature: jest.requireActual('../services/service-report/pdf-storage').treeShrubReviewPdfSignature,
  // Applicator-identity key component (Poison Control lane): stubbed empty
  // like the other adjustment components above — this suite asserts the
  // Pest Pressure config threading, and the real implementation requires
  // report-data.js, which this file mocks separately. Its own behavior is
  // pinned directly against resolveApplicatorFdacsId in
  // report-identity-snapshot.test.js.
  applicatorIdentityPdfSignature: async () => '',
  applicatorRenderedPdfSignature: () => '',
}));
jest.mock('../services/pest-pressure/store', () => ({
  loadActiveConfig: mockLoadActiveConfig,
  pestPressureVisibilitySignature: mockPestPressureVisibilitySignature,
}));
jest.mock('../utils/portal-url', () => ({
  ...jest.requireActual('../utils/portal-url'),
  // Env-dependent key component (r18/r20) stubbed empty: this suite asserts
  // the Pest Pressure config threading with exact key strings, and the
  // origin hash varies with the machine's CLIENT_URL. Its own behavior is
  // pinned in portal-url.test.js.
  publicOriginPdfSignature: () => '',
}));
jest.mock('../services/logger', () => ({
  warn: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
}));

const {
  getOrRenderServiceReportPdf,
  renderAndStoreServiceReportPdf,
} = require('../services/service-report/pdf-queue');

function makeService(overrides = {}) {
  return {
    id: 'service-1',
    status: 'completed',
    report_template_version: 'service_report_v1',
    report_view_token: 'token-1',
    pdf_storage_key: 'old-key',
    ...overrides,
  };
}

function makeKnex(service) {
  const updates = [];
  const knex = jest.fn(() => {
    const query = {
      where: jest.fn(() => query),
      leftJoin: jest.fn(() => query),
      select: jest.fn(() => query),
      first: jest.fn(() => Promise.resolve(service)),
      update: jest.fn((payload) => {
        updates.push(payload);
        return Promise.resolve(1);
      }),
    };
    return query;
  });
  knex.updates = updates;
  // loadServiceRecordForPdf selects knex.raw(...) stamped-address
  // expressions — mirror knex's raw so building the select can't throw.
  knex.raw = (sql) => ({ toString: () => sql });
  return knex;
}

describe('service report PDF Pest Pressure cache config', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockActivePestPressureConfig = { key: 'current', showOnCustomerReport: true };
  });

  test.each(['fixture-assessment', 'none'])('the delivery PDF wrapper returns the browser history identity (pin=%s)', async (pin) => {
    const { resolveCanonicalLawnRender } = require('../services/service-report/report-data');
    resolveCanonicalLawnRender.mockResolvedValueOnce({ pin, signature: '-la-fixture', lawnHistory: { identity: 'fixture-history', eligibleVisitIds: [] } });
    const result = await getOrRenderServiceReportPdf('service-1', {
      token: 'token-1', knex: makeKnex(makeService()), pinnedLawnAssessmentId: pin, propertyHistoryEnabled: true,
    });
    expect(result.pinnedLawnHistoryIdentity).toBe('fixture-history');
    expect(mockRenderServiceReportV1Pdf.mock.calls[0][1].pinnedLawnHistoryIdentity).toBe(result.pinnedLawnHistoryIdentity);
    expect(mockBuildReportV1Data.mock.calls[0][3].pinnedLawnHistoryIdentity).toBe(result.pinnedLawnHistoryIdentity);
  });

  test('renderAndStoreServiceReportPdf keys storage with the same config used to build report data', async () => {
    const knex = makeKnex(makeService());

    const result = await renderAndStoreServiceReportPdf('service-1', {
      token: 'token-1',
      knex,
    });

    expect(mockLoadActiveConfig).toHaveBeenCalledTimes(2);
    expect(mockBuildReportV1Data).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'service-1' }),
      'token-1',
      knex,
      { pestPressureConfig: mockActivePestPressureConfig, pinnedLawnAssessmentId: null, propertyHistoryEnabled: false, lawnPhotoFindings: true, lawnWaterInRain: true },
    );
    expect(mockBuildServiceReportDynamicContext).toHaveBeenCalledWith(expect.objectContaining({
      recordId: 'service-1',
      pestPressureConfig: mockActivePestPressureConfig,
      knex,
    }));
    expect(mockPestPressureVisibilitySignature).toHaveBeenCalledWith(mockActivePestPressureConfig);
    expect(mockPutReportPdf).toHaveBeenCalledWith(
      'service-1',
      Buffer.from('%PDF-1.4'),
      // '-tn0' = the narrative sentinel for payloads that rendered no
      // narrative (mocked data carries none).
      { visibilitySignature: 'sig-current-ton1-pex5-rain1-noarea1-tn0:cleanup1020=1' },
    );
    expect(result.key).toBe('reports/service-1/report-sig-current-ton1-pex5-rain1-noarea1-tn0:cleanup1020=1.pdf');
  });

  test('queued renders carry the Termite V2 dashboard under the termite cache signature (same composer as the route)', async () => {
    const original = process.env.TERMITE_REPORT_V2;
    process.env.TERMITE_REPORT_V2 = 'true';
    try {
      const service = makeService({
        service_line: 'termite',
        service_type: 'Termite Bait Station Service',
        service_data: JSON.stringify({ typedReportSnapshot: { type: 'termite_bait_station', values: { stations_checked: 12, total_stations: 12, termite_activity: 'None observed', bait_consumption: 'None — bait intact' } } }),
      });
      mockBuildReportV1Data.mockImplementationOnce(async () => ({
        serviceLine: 'termite',
        typedReport: { type: 'termite_bait_station', visitSequence: 1, todaysResult: { nextStep: 'Recheck next quarter.' } },
        // live-only field must never fossilize into the queued PDF
        termiteNextMonitoringVisit: { scheduledDate: '2999-01-01', windowStart: '09:00', serviceType: 'Termite Bait Station Service' },
      }));
      const knex = makeKnex(service);
      const result = await renderAndStoreServiceReportPdf('service-1', { token: 'token-1', knex });
      const rendered = mockRenderServiceReportV1Pdf.mock.calls[0][0];
      expect(rendered.termiteReportV2.status.label).toBe('No termite activity observed');
      expect(rendered.termiteReportV2.nextStep).toBe('Recheck next quarter.');
      expect(rendered.termiteReportV2.nextVisit).toBeNull();
      expect(rendered).not.toHaveProperty('termiteNextMonitoringVisit');
      expect(result.key).toContain('-termv2');
    } finally {
      if (original === undefined) delete process.env.TERMITE_REPORT_V2;
      else process.env.TERMITE_REPORT_V2 = original;
    }
  });

  test('getOrRenderServiceReportPdf reuses the cache-check config when it has to render', async () => {
    const knex = makeKnex(makeService({ pdf_storage_key: 'reports/service-1/report-sig-old.pdf' }));

    const result = await getOrRenderServiceReportPdf('service-1', {
      token: 'token-1',
      knex,
    });

    expect(mockLoadActiveConfig).toHaveBeenCalledTimes(2);
    expect(mockReportPdfStorageKey).toHaveBeenCalledWith(
      'service-1',
      // '-ton1-pex5-rain1-noarea1': always-on pest cache key suffixes (owner 2026-10-05).
      { visibilitySignature: 'sig-current-ton1-pex5-rain1-noarea1:cleanup1020=1' },
    );
    expect(mockBuildReportV1Data).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'service-1' }),
      'token-1',
      knex,
      { pestPressureConfig: mockActivePestPressureConfig, pinnedLawnAssessmentId: null, propertyHistoryEnabled: false, lawnPhotoFindings: true, lawnWaterInRain: true },
    );
    expect(mockGetHealthyStoredReportPdf).not.toHaveBeenCalled();
    expect(result.rendered).toBe(true);
    expect(result.key).toBe('reports/service-1/report-sig-current-ton1-pex5-rain1-noarea1-tn0:cleanup1020=1.pdf');
  });

  test.each([
    { service_line: 'tree_shrub' },
    { service_line: null, service_type: 'Tree & Shrub Care' },
  ])('old tree PDFs miss the cache and store the reviewed-score version: %j', async (identity) => {
    const knex = makeKnex(makeService({ ...identity,
      pdf_storage_key: 'reports/service-1/report-sig-current.pdf' }));
    const result = await getOrRenderServiceReportPdf('service-1', { token: 'token-1', knex });
    expect(mockGetHealthyStoredReportPdf).not.toHaveBeenCalled();
    expect(result.rendered).toBe(true);
    expect(mockReportPdfStorageKey).toHaveBeenCalledWith('service-1', {
      visibilitySignature: expect.stringContaining('-tsreview5'),
    });
    expect(mockPutReportPdf).toHaveBeenCalledWith('service-1', expect.any(Buffer), {
      visibilitySignature: expect.stringContaining('-tsreview5'),
    });
    expect(result.key).toContain('-tsreview5');
  });

  describe('GATE_TS_TECH_FINDINGS_COPY joins the tree PDF identity', () => {
    const tree = { service_line: 'tree_shrub', service_type: 'Tree & Shrub Care' };
    const prior = process.env.GATE_TS_TECH_FINDINGS_COPY;
    afterEach(() => {
      if (prior === undefined) delete process.env.GATE_TS_TECH_FINDINGS_COPY; else process.env.GATE_TS_TECH_FINDINGS_COPY = prior;
    });

    test('gate off keeps today\'s exact signature (no mass invalidation while dark); gate on adds the gate and a content revision', () => {
      const { treeShrubReviewPdfSignature } = jest.requireActual('../services/service-report/pdf-storage');
      delete process.env.GATE_TS_TECH_FINDINGS_COPY;
      expect(treeShrubReviewPdfSignature(tree)).toBe('-tsreview5');
      process.env.GATE_TS_TECH_FINDINGS_COPY = 'false';
      expect(treeShrubReviewPdfSignature(tree)).toBe('-tsreview5');
      process.env.GATE_TS_TECH_FINDINGS_COPY = 'true';
      expect(treeShrubReviewPdfSignature(tree)).toBe('-tsreview5-tsfind1');
    });

    test('flipping the gate changes the stored-PDF key; other service lines never change', () => {
      const { treeShrubReviewPdfSignature, reportPdfStorageKey } = jest.requireActual('../services/service-report/pdf-storage');
      delete process.env.GATE_TS_TECH_FINDINGS_COPY;
      const off = reportPdfStorageKey('service-1', { visibilitySignature: treeShrubReviewPdfSignature(tree) });
      process.env.GATE_TS_TECH_FINDINGS_COPY = 'true';
      const on = reportPdfStorageKey('service-1', { visibilitySignature: treeShrubReviewPdfSignature(tree) });
      expect(on).not.toBe(off);
      expect(off).toContain('-tsreview5');
      expect(on).toContain('-tsreview5-tsfind1');
      expect(treeShrubReviewPdfSignature({ service_line: 'lawn' })).toBe('');
    });
  });

  test.each(['lawn', 'pest', 'termite', 'mosquito'])('the tree PDF version does not invalidate %s reports', (serviceLine) => {
    const { treeShrubReviewPdfSignature } = jest.requireActual('../services/service-report/pdf-storage');
    expect(treeShrubReviewPdfSignature({ service_line: serviceLine, service_type: 'Tree & Shrub Care' })).toBe('');
  });

  test('renderAndStoreServiceReportPdf retries instead of storing when config changes during render', async () => {
    const firstConfig = { key: 'first', showOnCustomerReport: true };
    const secondConfig = { key: 'second', showOnCustomerReport: false };
    mockActivePestPressureConfig = secondConfig;
    mockLoadActiveConfig.mockResolvedValueOnce(firstConfig);
    const knex = makeKnex(makeService());

    const result = await renderAndStoreServiceReportPdf('service-1', {
      token: 'token-1',
      knex,
    });

    expect(mockRenderServiceReportV1Pdf).toHaveBeenCalledTimes(2);
    expect(mockBuildReportV1Data.mock.calls[0][3]).toEqual({ pestPressureConfig: firstConfig, pinnedLawnAssessmentId: null, propertyHistoryEnabled: false, lawnPhotoFindings: true, lawnWaterInRain: true });
    expect(mockBuildReportV1Data.mock.calls[1][3]).toEqual({ pestPressureConfig: secondConfig, pinnedLawnAssessmentId: null, propertyHistoryEnabled: false, lawnPhotoFindings: true, lawnWaterInRain: true });
    expect(mockPutReportPdf).toHaveBeenCalledWith(
      'service-1',
      Buffer.from('%PDF-1.4'),
      { visibilitySignature: 'sig-second-ton1-pex5-rain1-noarea1-tn0:cleanup1020=1' },
    );
    expect(result.key).toBe('reports/service-1/report-sig-second-ton1-pex5-rain1-noarea1-tn0:cleanup1020=1.pdf');
  });
});
