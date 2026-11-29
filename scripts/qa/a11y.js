'use strict';
const { AxeBuilder } = require('@axe-core/playwright');

const WCAG_TAGS = Object.freeze(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']);
const BLOCKING_IMPACTS = new Set(['critical']);

function summarizeAxeResults(results, routePath) {
  const violations = Array.isArray(results?.violations) ? results.violations : [];
  const compact = violations.map((v) => ({
    id: v.id,
    impact: v.impact || 'unknown',
    help: v.help,
    nodes: Array.isArray(v.nodes) ? v.nodes.length : 0,
  }));
  const blocking = compact.filter((v) => BLOCKING_IMPACTS.has(v.impact));
  const advisory = compact.filter((v) => !BLOCKING_IMPACTS.has(v.impact));
  return {
    route: routePath,
    passes: Array.isArray(results?.passes) ? results.passes.length : 0,
    totalViolations: compact.length,
    blockingCount: blocking.length,
    blocking,
    advisory,
  };
}

async function auditPageAccessibility(page, routePath, { Builder = AxeBuilder, tags = WCAG_TAGS } = {}) {
  const results = await new Builder({ page }).withTags([...tags]).analyze();
  return summarizeAxeResults(results, routePath);
}

module.exports = { WCAG_TAGS, BLOCKING_IMPACTS, summarizeAxeResults, auditPageAccessibility };
