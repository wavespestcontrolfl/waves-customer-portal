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
  SERVICE_COVERAGE_CONFIG_KEY,
  DEFAULT_SERVICE_COVERAGE_CONFIG,
  mergeServiceCoverageConfig,
} = require('./service-coverage');
const {
  VISIT_TIMELINE_CONFIG_KEY,
  DEFAULT_VISIT_TIMELINE_CONFIG,
  mergeVisitTimelineConfig,
} = require('./visit-timeline');

function parseSettingJson(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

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
    actionCopyTemplates: cfg.actionCopyTemplates || {},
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
  try {
    const [coverageRow, timelineRow] = await Promise.all([
      knex('system_settings').where({ key: SERVICE_COVERAGE_CONFIG_KEY }).first(),
      knex('system_settings').where({ key: VISIT_TIMELINE_CONFIG_KEY }).first(),
    ]);
    return reportSectionsVisibilitySignature(
      parseSettingJson(coverageRow?.value),
      parseSettingJson(timelineRow?.value),
    );
  } catch {
    // Fail closed with a per-call uncacheable nonce: neither cache lookup nor
    // the pre/post-render stability fence can ever match it, so an unreadable
    // settings state can never serve or cache a PDF built from defaults.
    return `-scvterr-${crypto.randomBytes(6).toString('hex')}`;
  }
}

module.exports = {
  reportSectionsVisibilitySignature,
  loadReportSectionsVisibilitySignature,
  DEFAULT_SNAPSHOT_JSON,
};
