const { reportPdfStorageKey } = require('../services/service-report/pdf-storage');

describe('reportPdfStorageKey', () => {
  test('carries the content version, so older stored PDFs re-render', () => {
    expect(reportPdfStorageKey('svc-1')).toContain('p16-no-status-or-next-step-20261224');
  });

  test('no signature: no suffix', () => {
    expect(reportPdfStorageKey('svc-1')).toMatch(/^reports\/svc-1\/report-[^.]+\.pdf$/);
  });

  test('a signature is part of the path, and a different one misses the cache', () => {
    const key = reportPdfStorageKey('svc-1', { visibilitySignature: 'abc123def456' });
    expect(key).toContain('-vabc123def456');
    expect(key).not.toBe(reportPdfStorageKey('svc-1', { visibilitySignature: 'other' }));
  });
});
