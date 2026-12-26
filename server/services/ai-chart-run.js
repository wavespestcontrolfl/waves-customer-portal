/**
 * Runs one asked-for chart, from the words to the rows (owner 2026-12-25: Ask for a chart lives in the Waves AI bar).
 *
 * ai-chart-builder.js writes the SQL and the chart spec and never runs anything. Every query goes through the read-only
 * sandbox here, with one repair round when the first query does not run or names a column it did not return.
 */
const { MemoryStore } = require('express-rate-limit');
const { generateChartSpec, extractImageIntent } = require('./ai-chart-builder');
const { runReadOnlyAnalyticsQuery } = require('./analytics-sql-sandbox');
const { isUserFeatureEnabled } = require('./feature-flags');
const logger = require('./logger');

// The per-person switch (Admin > Feature flags). Off unless a person has it on, and off when it cannot be read.
const AI_CHARTS_FLAG = 'dashboard-ai-charts';
async function aiChartsEnabled(technicianId) {
  try {
    return await isUserFeatureEnabled(technicianId, AI_CHARTS_FLAG);
  } catch (err) {
    logger.error(`[ai-chart] flag check failed: ${err.message}`);
    return false;
  }
}

// Each chart can make up to three model calls, so one person gets 40 an hour.
const HOURLY_LIMIT = 40;
const asked = new MemoryStore();
asked.init({ windowMs: 60 * 60 * 1000 });

const MAX_IMAGES = 3;
const MAX_ROWS = 400; // a line has at most 366 points; a saved answer never carries more than this

const refused = (code, message) => ({ ok: false, code, message });
const FAILED = refused('chart_query_failed', 'The question could not be turned into a query that runs.');

// The columns the spec names that the query did not return.
function missingColumns(spec, fields) {
  return [spec.x, ...spec.y].filter((name) => name && !fields.includes(name));
}

// Last resort: point x and y at real columns, so what is drawn is always what came back.
function fitToColumns(spec, fields) {
  if (!fields.length) return spec;
  const x = fields.includes(spec.x) ? spec.x : fields[0];
  const y = spec.y.filter((name) => fields.includes(name));
  return { ...spec, x, y: y.length ? y : [fields.find((name) => name !== x) || fields[0]] };
}

// What is wrong with a spec, or its rows.
async function tryQuery(spec) {
  try {
    const { rows, fields } = await runReadOnlyAnalyticsQuery(spec.sql);
    const missing = missingColumns(spec, fields);
    const problem = missing.length
      ? `The chart references column(s) [${missing.join(', ')}] that your SELECT did not output (it returned: ${fields.join(', ')}). Alias the SELECT columns so x/y match, or fix x/y.`
      : null;
    return { rows, fields, problem };
  } catch (err) {
    logger.warn(`[ai-chart] query failed (${err.code || err.name})`);
    return { problem: err.message };
  }
}

async function runSpec(request, intent, spec) {
  const first = await tryQuery(spec);
  if (!first.problem) return { spec, ...first };
  const repaired = await generateChartSpec(request, { intent, errorContext: first.problem });
  const second = repaired.ok ? await tryQuery(repaired.spec) : {};
  if (second.rows) return { spec: repaired.spec, ...second };
  return first.rows ? { spec, ...first } : null;
}

/** `images` are { data, mimeType }. Answers { ok: true, chart: { spec, rows, fields, more } } or { ok: false, code, message }. */
async function runChart({ technicianId, request, images = [] }) {
  const { totalHits } = await asked.increment(`aichart_${technicianId}`);
  if (totalHits > HOURLY_LIMIT) return refused('too_many_charts', `${HOURLY_LIMIT} charts were asked for in the last hour, which is the limit. Try again later.`);
  const intent = images.length ? await extractImageIntent(images.slice(0, MAX_IMAGES)) : null;
  const made = await generateChartSpec(request, { intent });
  if (!made.ok) {
    return made.reason === 'unanswerable'
      ? refused('chart_not_answerable', made.message || 'Waves does not keep the numbers for that.')
      : FAILED;
  }
  const done = await runSpec(request, intent, made.spec);
  if (!done) return FAILED;
  return { ok: true, chart: { spec: fitToColumns(done.spec, done.fields), rows: done.rows.slice(0, MAX_ROWS), fields: done.fields, more: done.rows.length > MAX_ROWS } };
}

module.exports = { aiChartsEnabled, runChart, HOURLY_LIMIT, MAX_ROWS };
