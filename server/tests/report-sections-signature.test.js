/**
 * Stored PDF visibility signature for Service Coverage + Visit Timeline (Settings audit #9).
 * - Default configs emit "" so existing cached PDF keys remain byte-identical.
 * - Any non-default visibility/copy toggle emits a deterministic `-scvt<12-hex>` suffix.
 * - Stored legacy `mapPrecisionMode: 'approximate'` normalizes to 'exact' (still "").
 * - Both reports-public.js and pdf-queue.js compose loadReportSectionsVisibilitySignature.
 */
const fs = require('fs');
const path = require('path');
const { DEFAULT_SERVICE_COVERAGE_CONFIG } = require('../services/service-report/service-coverage');
const { DEFAULT_VISIT_TIMELINE_CONFIG } = require('../services/service-report/visit-timeline');
const { reportPdfStorageKey } = require('../services/service-report/pdf-storage');
const {
  reportSectionsVisibilitySignature,
  loadReportSectionsVisibilitySignature,
  DEFAULT_SNAPSHOT_JSON,
} = require('../services/service-report/report-sections-signature');

describe('reportSectionsVisibilitySignature (#9)', () => {
  test('default configs (and null/undefined/legacy approximate) emit empty string so existing PDF keys stay unchanged', () => {
    expect(reportSectionsVisibilitySignature(DEFAULT_SERVICE_COVERAGE_CONFIG, DEFAULT_VISIT_TIMELINE_CONFIG)).toBe('');
    expect(reportSectionsVisibilitySignature(null, null)).toBe('');
    expect(reportSectionsVisibilitySignature(undefined, undefined)).toBe('');
    expect(reportSectionsVisibilitySignature({ mapPrecisionMode: 'approximate' }, {})).toBe('');

    const baseKey = reportPdfStorageKey('svc-1', { visibilitySignature: 'pp1234567890' });
    const withDefault = reportPdfStorageKey('svc-1', {
      visibilitySignature: 'pp1234567890' + reportSectionsVisibilitySignature(DEFAULT_SERVICE_COVERAGE_CONFIG, DEFAULT_VISIT_TIMELINE_CONFIG),
    });
    expect(withDefault).toBe(baseKey);
  });

  test('changing Service Coverage or Visit Timeline visibility settings changes the PDF key deterministically', () => {
    const hideMap = reportSectionsVisibilitySignature({ showMap: false }, DEFAULT_VISIT_TIMELINE_CONFIG);
    const hideMapAgain = reportSectionsVisibilitySignature({ showMap: false }, DEFAULT_VISIT_TIMELINE_CONFIG);
    const hideTimeline = reportSectionsVisibilitySignature(DEFAULT_SERVICE_COVERAGE_CONFIG, { showOnCustomerReports: false });
    const showDuration = reportSectionsVisibilitySignature(DEFAULT_SERVICE_COVERAGE_CONFIG, { showDuration: true });

    expect(hideMap).toMatch(/^-scvt[0-9a-f]{12}$/);
    expect(hideMap).toBe(hideMapAgain);
    expect(hideTimeline).toMatch(/^-scvt[0-9a-f]{12}$/);
    expect(showDuration).toMatch(/^-scvt[0-9a-f]{12}$/);
    expect(new Set([hideMap, hideTimeline, showDuration]).size).toBe(3);

    const kDefault = reportPdfStorageKey('svc-1', { visibilitySignature: 'pp123' });
    const kHideMap = reportPdfStorageKey('svc-1', { visibilitySignature: 'pp123' + hideMap });
    expect(kHideMap).not.toBe(kDefault);
  });

  test('changing actionCopyTemplates changes the PDF visibility signature', () => {
    const base = reportSectionsVisibilitySignature(DEFAULT_SERVICE_COVERAGE_CONFIG, DEFAULT_VISIT_TIMELINE_CONFIG);
    const custom = reportSectionsVisibilitySignature({
      actionCopyTemplates: { ...DEFAULT_SERVICE_COVERAGE_CONFIG.actionCopyTemplates, treated: 'Custom treated copy.' },
    }, DEFAULT_VISIT_TIMELINE_CONFIG);
    expect(base).toBe('');
    expect(custom).toMatch(/^-scvt[0-9a-f]{12}$/);
  });

  test('loadReportSectionsVisibilitySignature loads both configs from system_settings and fails closed on DB errors', async () => {
    const knex = (table) => ({
      where: ({ key }) => ({
        first: async () => {
          if (table === 'system_settings' && key === 'service_reports.service_coverage') {
            return { value: JSON.stringify({ showMap: false }) };
          }
          return null;
        },
      }),
    });
    const sig = await loadReportSectionsVisibilitySignature(knex);
    expect(sig).toBe(reportSectionsVisibilitySignature({ showMap: false }, DEFAULT_VISIT_TIMELINE_CONFIG));
    expect(await loadReportSectionsVisibilitySignature(null)).toBe('');

    const failingKnex = () => ({
      where: () => ({ first: async () => { throw new Error('db down'); } }),
    });
    const errSig1 = await loadReportSectionsVisibilitySignature(failingKnex);
    const errSig2 = await loadReportSectionsVisibilitySignature(failingKnex);
    expect(errSig1).toMatch(/^-scvterr-[0-9a-f]{12}$/);
    expect(errSig2).toMatch(/^-scvterr-[0-9a-f]{12}$/);
    expect(errSig1).not.toBe(errSig2);
  });

  test('pins the default snapshot keys so future default edits intentionally review PDF cache impact', () => {
    const parsed = JSON.parse(DEFAULT_SNAPSHOT_JSON);
    expect(parsed.coverage.mapPrecisionMode).toBe('exact');
    expect(parsed.coverage.showMap).toBe(true);
    expect(parsed.timeline.showOnCustomerReports).toBe(true);
    expect(parsed.timeline.showDuration).toBe(false);
  });

  test('both reports-public.js and pdf-queue.js compose loadReportSectionsVisibilitySignature on lookup, store, and fence sites', () => {
    const reportsPublic = fs.readFileSync(path.join(__dirname, '..', 'routes', 'reports-public.js'), 'utf8');
    const pdfQueue = fs.readFileSync(path.join(__dirname, '..', 'services', 'service-report', 'pdf-queue.js'), 'utf8');
    expect((reportsPublic.match(/loadReportSectionsVisibilitySignature\(/g) || []).length).toBeGreaterThanOrEqual(2);
    expect((pdfQueue.match(/loadReportSectionsVisibilitySignature\(/g) || []).length).toBeGreaterThanOrEqual(3);
  });
});
