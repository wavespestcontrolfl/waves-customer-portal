/**
 * Deterministic PDF cache signature for customer-facing Service Coverage and
 * Visit Timeline visibility/copy settings (Settings -> Reports, audit #9).
 *
 * Returns "" (empty string) when both configs match the code defaults so
 * existing stored PDF keys remain byte-identical and zero existing PDFs are
 * needlessly rebuilt. Any change away from the defaults emits a stable
 * `-scvt<12-char sha1>` suffix so cached PDFs invalidate immediately.
 */
const crypto = require('crypto');
const {
  DEFAULT_SERVICE_COVERAGE_CONFIG,
  mergeServiceCoverageConfig,
  loadServiceCoverageConfig,
} = require('./service-coverage');
const {
  DEFAULT_VISIT_TIMELINE_CONFIG,
  mergeVisitTimelineConfig,
  loadVisitTimelineConfig,
} = require('./visit-timeline');

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortKeysDeep(value[key]);
    }
    return out;
  }
  return value;
}

function coverageVisibilitySnapshot(raw) {
  const cfg = mergeServiceCoverageConfig(raw || {});
  return {
    enabled: cfg.enabled !== false,
    showOnCustomerReports: cfg.showOnCustomerReports !== false,
    defaultTitle: cfg.defaultTitle || '',
    titleByServiceLine: cfg.titleByServiceLine || {},
    introByServiceLine: cfg.introByServiceLine || {},
    disclaimerText: cfg.disclaimerText || '',
    showAddress: cfg.showAddress !== false,
    showServiceDate: cfg.showServiceDate !== false,
    showMap: cfg.showMap !== false,
    showList: cfg.showList !== false,
    showSummaryCounts: cfg.showSummaryCounts !== false,
    showLegend: cfg.showLegend !== false,
    showInaccessibleReasonsToCustomer: cfg.showInaccessibleReasonsToCustomer !== false,
    mapPrecisionMode: cfg.mapPrecisionMode,
    statusLabels: cfg.statusLabels || {},
  };
}

function timelineVisibilitySnapshot(raw) {
  const cfg = mergeVisitTimelineConfig(raw || {});
  return {
    enabled: cfg.enabled !== false,
    showOnCustomerReports: cfg.showOnCustomerReports !== false,
    title: cfg.title,
    showTechnicianEnRoute: cfg.showTechnicianEnRoute,
    showTechnicianOnSite: cfg.showTechnicianOnSite,
    showServiceCompleted: cfg.showServiceCompleted,
    serviceCompletedRequiredWhenReportCompleted: cfg.serviceCompletedRequiredWhenReportCompleted,
    showCustomerContact: cfg.showCustomerContact,
    showCustomerContactAsTimelineEvent: cfg.showCustomerContactAsTimelineEvent,
    showReportGenerated: cfg.showReportGenerated,
    showExactTimes: cfg.showExactTimes,
    showDuration: cfg.showDuration,
    minimumDurationMinutes: cfg.minimumDurationMinutes,
    showTimingNoteWhenDurationUnavailable: cfg.showTimingNoteWhenDurationUnavailable,
    showDataSourceNote: cfg.showDataSourceNote,
    dataSourceNote: cfg.dataSourceNote,
  };
}

const DEFAULT_SNAPSHOT_JSON = JSON.stringify(sortKeysDeep({
  coverage: coverageVisibilitySnapshot(DEFAULT_SERVICE_COVERAGE_CONFIG),
  timeline: timelineVisibilitySnapshot(DEFAULT_VISIT_TIMELINE_CONFIG),
}));

function reportSectionsVisibilitySignature(coverageConfig, timelineConfig) {
  const currentJson = JSON.stringify(sortKeysDeep({
    coverage: coverageVisibilitySnapshot(coverageConfig),
    timeline: timelineVisibilitySnapshot(timelineConfig),
  }));
  if (currentJson === DEFAULT_SNAPSHOT_JSON) return '';
  return `-scvt${crypto.createHash('sha1').update(currentJson).digest('hex').slice(0, 12)}`;
}

async function loadReportSectionsVisibilitySignature(knex) {
  if (!knex) return '';
  const [coverageConfig, timelineConfig] = await Promise.all([
    loadServiceCoverageConfig(knex).catch(() => null),
    loadVisitTimelineConfig(knex).catch(() => null),
  ]);
  return reportSectionsVisibilitySignature(coverageConfig, timelineConfig);
}

module.exports = {
  reportSectionsVisibilitySignature,
  loadReportSectionsVisibilitySignature,
  DEFAULT_SNAPSHOT_JSON,
};
