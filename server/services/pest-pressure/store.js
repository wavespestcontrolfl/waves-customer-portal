/**
 * Pest Pressure persistence layer.
 *
 * Responsible for reading the active admin config, persisting calculated
 * scores, looking up the previous score for trend resolution, and reading
 * back history for admin views.
 *
 * Knex rows store JSON config columns as jsonb — node-postgres returns
 * those as already-parsed JS objects, so no JSON.parse() needed on read.
 * Insert path JSON.stringify()s for consistency with the migration seed.
 */

const crypto = require('crypto');
const db = require('../../models/db');
const { savepointRead } = require('../../utils/savepoint-read');
const { DEFAULT_CONFIG } = require('./config');
const { resolveLabel } = require('./label');
const { classifyScoreScale } = require('./score-scale');

// Fields whose values change what the customer sees on a Pest Pressure
// surface (card visibility, narrative text, breakdown table, explanation
// copy). Used to derive a short signature embedded in the PDF storage
// key — when admin flips any of these, the key changes, cached PDFs
// become cache-miss, and the next request re-renders against the new
// config. Anything outside this set (weights, labels, trend thresholds)
// affects the calculated score, NOT visible rendering, and falls in the
// next natural pest_pressure_scores recalculation.
const VISIBILITY_AFFECTING_FIELDS = [
  'enabled',
  'showOnCustomerReport',
  'enabledServiceLines',
  'requireRecurringFrequency',
  // Toggles the "How we calculate Pest Pressure" disclosure in the card.
  'showHowCalculated',
  // The actual paragraph rendered inside that disclosure — admin-editable.
  // Hash the verbatim string so a copy edit invalidates caches.
  'customerExplanationText',
  // Toggles the per-component breakdown table rendered to customers.
  'showComponentBreakdownToCustomer',
  // Active label names and score bands used when resolving overridden labels at render time.
  'labels',
];

function canonicalLabels(labels) {
  if (!Array.isArray(labels) || labels.length === 0) return null;
  return labels.map((l) => ({
    key: String(l?.key || ''),
    name: String(l?.name || ''),
    min: Number(l?.min),
    max: Number(l?.max),
  }));
}

const DEFAULT_LABELS_JSON = JSON.stringify(canonicalLabels(DEFAULT_CONFIG.labels));

function pestPressureVisibilitySignature(config) {
  // Stable hash: sort the allow list so e.g. ['mosquito','pest'] and
  // ['pest','mosquito'] produce the same signature.
  const enabledLines = Array.isArray(config && config.enabledServiceLines)
    ? config.enabledServiceLines.slice().sort()
    : null;
  const labels = canonicalLabels(config && config.labels);
  const customLabels = labels && JSON.stringify(labels) !== DEFAULT_LABELS_JSON ? labels : null;
  const payload = JSON.stringify({
    enabled: Boolean(config && config.enabled),
    showOnCustomerReport: Boolean(config && config.showOnCustomerReport),
    enabledServiceLines: enabledLines,
    requireRecurringFrequency: Boolean(config && config.requireRecurringFrequency),
    showHowCalculated: Boolean(config && config.showHowCalculated),
    showComponentBreakdownToCustomer: Boolean(config && config.showComponentBreakdownToCustomer),
    customerExplanationText: (config && typeof config.customerExplanationText === 'string')
      ? config.customerExplanationText
      : null,
    ...(customLabels ? { labels: customLabels } : {}),
  });
  return crypto.createHash('sha1').update(payload).digest('hex').slice(0, 12);
}

const CONFIG_COLUMNS = [
  'id', 'scope', 'enabled',
  'show_on_customer_report', 'show_how_calculated', 'show_component_breakdown_to_customer',
  'missing_data_behavior', 'minimum_data_required',
  'allow_manual_override', 'allow_technician_client_rating_entry',
  'enabled_service_lines', 'require_recurring_frequency',
  'weights', 'labels', 'trend_thresholds',
  'service_frequency_windows', 'client_question_text',
  'customer_explanation_text', 'calculation_version',
  'created_by', 'updated_by', 'created_at', 'updated_at',
];

function rowToConfig(row) {
  if (!row) return null;
  return {
    id: row.id,
    scope: row.scope,
    enabled: row.enabled,
    showOnCustomerReport: row.show_on_customer_report,
    showHowCalculated: row.show_how_calculated,
    showComponentBreakdownToCustomer: row.show_component_breakdown_to_customer,
    missingDataBehavior: row.missing_data_behavior,
    minimumDataRequired: row.minimum_data_required || {},
    allowManualOverride: row.allow_manual_override,
    allowTechnicianClientRatingEntry: row.allow_technician_client_rating_entry,
    enabledServiceLines: Array.isArray(row.enabled_service_lines)
      ? row.enabled_service_lines
      : DEFAULT_CONFIG.enabledServiceLines,
    requireRecurringFrequency: typeof row.require_recurring_frequency === 'boolean'
      ? row.require_recurring_frequency
      : DEFAULT_CONFIG.requireRecurringFrequency,
    weights: row.weights,
    labels: row.labels,
    trendThresholds: row.trend_thresholds,
    serviceFrequencyWindows: row.service_frequency_windows,
    clientQuestionText: row.client_question_text,
    customerExplanationText: row.customer_explanation_text,
    calculationVersion: row.calculation_version,
  };
}

/**
 * Load the active config for the given scope. Falls back to DEFAULT_CONFIG
 * when the configs table is absent (early rollout / fresh DB) or no row
 * exists yet — preserves "engine runs even without admin config" behavior.
 */
async function loadActiveConfig(knex = db, { scope = 'global' } = {}) {
  const hasTable = await savepointRead(knex, (k) => k.schema.hasTable('pest_pressure_configs')).catch(() => false);
  if (!hasTable) return { ...DEFAULT_CONFIG, _source: 'default_no_table' };

  const row = await savepointRead(knex, (k) => k('pest_pressure_configs')
    .where({ scope })
    .first(CONFIG_COLUMNS))
    .catch(() => null);
  if (!row) return { ...DEFAULT_CONFIG, _source: 'default_no_row' };

  const parsed = rowToConfig(row);
  return { ...DEFAULT_CONFIG, ...parsed, _source: 'db' };
}

/**
 * Read the most recent prior Pest Pressure score for trend resolution.
 * Filters by service_line when provided so quarterly pest reports don't
 * use a lawn baseline.
 *
 * currentScale ('technician_rating' | 'blended', see score-scale.js): only a
 * previous score recorded on the SAME scale is a baseline. #4741 (2026-09-24)
 * made a technician tap the score directly while older scores were blended,
 * so a June 0.9 -> September 3.0 "+2.1 vs. last visit" compares two scales.
 * With no same-scale previous score the result is { value: null } (plus
 * otherScaleOnly: true when earlier scores exist on the other scale), so no
 * up/down trend is persisted. Omit currentScale for the legacy
 * any-scale lookup.
 */
const PREVIOUS_SCORE_SCAN_LIMIT = 25;

async function loadPreviousScore(knex, { customerId, serviceLine = null, beforeServiceRecordId = null, beforeServiceDate = null, currentScale = null }) {
  const q = knex('pest_pressure_scores')
    .where('customer_id', customerId)
    .whereNotNull('displayed_score')
    .whereNot('data_completeness', 'insufficient')
    .orderBy('service_date', 'desc')
    .orderBy('calculated_at', 'desc');
  if (serviceLine) q.where('service_line', serviceLine);
  if (beforeServiceRecordId) q.whereNot('service_record_id', beforeServiceRecordId);
  if (beforeServiceDate) q.where('service_date', '<=', beforeServiceDate);
  let row;
  if (currentScale) {
    const candidates = await q
      .limit(PREVIOUS_SCORE_SCAN_LIMIT)
      .select('displayed_score', 'service_date', 'service_record_id', 'component_scores');
    row = (candidates || []).find((candidate) => classifyScoreScale({
      componentScores: candidate.component_scores,
      at: candidate.service_date,
    }) === currentScale);
    // Earlier scores exist, just none on this scale: not a first score
    // (calculate.js turns this into the neutral 'rescaled' trend).
    if (!row) return { value: null, otherScaleOnly: (candidates || []).length > 0 };
  } else {
    row = await q.limit(1).first('displayed_score', 'service_date', 'service_record_id');
  }
  if (!row || row.displayed_score === null) return { value: null };
  return {
    value: Number(row.displayed_score),
    serviceDate: row.service_date,
    serviceRecordId: row.service_record_id,
  };
}

async function loadScoreForServiceRecord(knex, serviceRecordId) {
  if (!serviceRecordId) return null;
  return knex('pest_pressure_scores').where({ service_record_id: serviceRecordId }).first();
}

/**
 * Null out service_records.pdf_storage_key so the next /report/:token/pdf
 * request treats the cached PDF as a miss and re-renders. Called after any
 * write to pest_pressure_scores that changes the customer-visible score
 * (persist, override set, override remove). Without this, the cached PDF
 * shows the old displayed_score even after admin overrides or recalcs.
 *
 * Best-effort: a failed UPDATE doesn't block the score write — at worst
 * the customer sees a stale PDF until the next visibility-config edit
 * or the next service-record completion writes a new pdf_storage_key.
 */
async function invalidatePdfCacheForServiceRecord(knex, serviceRecordId) {
  if (!serviceRecordId) return;
  try {
    await knex('service_records')
      .where({ id: serviceRecordId })
      .update({ pdf_storage_key: null });
  } catch (err) {
    // Don't propagate — derived/secondary side effect.
  }
}

function buildPersistedOverrideFields(existing, payload) {
  if (!existing || !existing.is_overridden || payload.clearOverride) {
    return {
      is_overridden: false,
      original_calculated_score: null,
      displayed_score: payload.result.score,
      override_reason: null,
      overridden_by: null,
      overridden_at: null,
    };
  }
  const overrideLabels = payload.result?.configSnapshot?.labels || DEFAULT_CONFIG.labels;
  const preservedLabel = existing.displayed_score != null
    ? resolveLabel(Number(existing.displayed_score), overrideLabels)
    : null;
  return {
    is_overridden: true,
    original_calculated_score: existing.original_calculated_score || existing.calculated_score,
    displayed_score: existing.displayed_score,
    label_key: preservedLabel ? preservedLabel.key : existing.label_key,
    label_name: preservedLabel ? preservedLabel.name : existing.label_name,
    override_reason: existing.override_reason,
    overridden_by: existing.overridden_by,
    overridden_at: existing.overridden_at,
  };
}

/**
 * Upsert a calculated score for one service_record. UNIQUE(service_record_id)
 * means recalculation on the same report overwrites the prior row; the
 * override fields (overridden_by, overridden_at, override_reason,
 * original_calculated_score) are preserved if currently set unless the
 * caller explicitly clears them via `clearOverride`.
 */
async function persistScore(knex, payload) {
  if (!payload || !payload.serviceRecordId) {
    throw new TypeError('persistScore: payload.serviceRecordId is required');
  }
  const existing = await loadScoreForServiceRecord(knex, payload.serviceRecordId);

  const baseRow = {
    customer_id: payload.customerId,
    service_record_id: payload.serviceRecordId,
    service_line: payload.serviceLine || null,
    service_date: payload.serviceDate,
    review_period_start: payload.reviewPeriodStart || null,
    review_period_end: payload.reviewPeriodEnd || null,
    calculated_score: payload.result.score,
    label_key: payload.result.label ? payload.result.label.key : null,
    label_name: payload.result.label ? payload.result.label.name : null,
    trend: payload.result.trend,
    trend_delta: payload.result.trendDelta,
    data_completeness: payload.result.dataCompleteness,
    component_scores: JSON.stringify(payload.result.componentScores),
    component_weights: JSON.stringify(payload.result.componentWeights),
    missing_components: JSON.stringify(payload.result.missingComponents),
    explanation: payload.result.summary || null,
    config_snapshot: JSON.stringify(payload.result.configSnapshot),
    calculation_version: payload.result.calculationVersion,
    calculated_at: knex.fn.now(),
  };

  // Preserve existing override (and its matching label) when recalculating;
  // clearOverride explicitly resets it.
  const row = {
    ...baseRow,
    ...buildPersistedOverrideFields(existing, payload),
  };

  if (existing) {
    await knex('pest_pressure_scores').where({ id: existing.id }).update({ ...row, updated_at: knex.fn.now() });
    await invalidatePdfCacheForServiceRecord(knex, payload.serviceRecordId);
    return { ...existing, ...row };
  }
  const [inserted] = await knex('pest_pressure_scores').insert(row).returning('*');
  await invalidatePdfCacheForServiceRecord(knex, payload.serviceRecordId);
  return inserted;
}

/**
 * Update the active config for the given scope. Caller must have already
 * called validateConfig and confirmed it's valid. Returns the row that
 * was actually persisted so the route layer can return it to the client
 * and pass it (with the previous row) to the audit helper.
 *
 * Stores the camelCase config back as snake_case jsonb columns.
 */
async function updateActiveConfig(knex, { scope = 'global', updatedBy = null, config }) {
  if (!config || typeof config !== 'object') {
    throw new TypeError('updateActiveConfig: config is required');
  }
  const row = {
    enabled: Boolean(config.enabled),
    show_on_customer_report: Boolean(config.showOnCustomerReport),
    show_how_calculated: Boolean(config.showHowCalculated),
    show_component_breakdown_to_customer: Boolean(config.showComponentBreakdownToCustomer),
    missing_data_behavior: config.missingDataBehavior,
    minimum_data_required: JSON.stringify(config.minimumDataRequired || {}),
    allow_manual_override: Boolean(config.allowManualOverride),
    allow_technician_client_rating_entry: Boolean(config.allowTechnicianClientRatingEntry),
    enabled_service_lines: JSON.stringify(Array.isArray(config.enabledServiceLines) ? config.enabledServiceLines : []),
    require_recurring_frequency: Boolean(config.requireRecurringFrequency),
    weights: JSON.stringify(config.weights),
    labels: JSON.stringify(config.labels),
    trend_thresholds: JSON.stringify(config.trendThresholds),
    service_frequency_windows: JSON.stringify(config.serviceFrequencyWindows),
    client_question_text: JSON.stringify(config.clientQuestionText),
    customer_explanation_text: config.customerExplanationText,
    calculation_version: config.calculationVersion,
    updated_by: updatedBy || null,
    updated_at: knex.fn.now(),
  };

  const existing = await knex('pest_pressure_configs').where({ scope }).first('id');
  if (existing) {
    await knex('pest_pressure_configs').where({ id: existing.id }).update(row);
    return knex('pest_pressure_configs').where({ id: existing.id }).first(CONFIG_COLUMNS).then(rowToConfig);
  }
  const [inserted] = await knex('pest_pressure_configs')
    .insert({ ...row, scope, created_by: updatedBy || null })
    .returning(CONFIG_COLUMNS);
  return rowToConfig(inserted);
}

/**
 * Apply a manual override to a calculated score. Records the
 * original_calculated_score for later restoration, sets displayed_score
 * to the override value, captures actor + reason + timestamp, and
 * mirrors displayed_score back to service_records.pressure_index so the
 * customer-facing report immediately shows the overridden number.
 *
 * Throws if the row doesn't exist or if the supplied displayedScore is
 * out of the 0–5 range. Validation of the reason field is the caller's
 * responsibility (route layer enforces non-empty + length cap).
 */
// Strict 0..5 numeric parser for manual overrides: refuses null, undefined,
// blank/whitespace strings, booleans, hex/scientific notation, and objects so
// blank inputs can never coerce to 0 via Number('').
const OVERRIDE_SCORE_STRING_RE = /^\d(?:\.\d+)?$/;
function parseOverrideScore(value) {
  if (typeof value === 'number') {
    if (Number.isFinite(value) && value >= 0 && value <= 5) return value;
    throw new RangeError('applyOverride: displayedScore must be a number between 0 and 5');
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (OVERRIDE_SCORE_STRING_RE.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num >= 0 && num <= 5) return num;
    }
  }
  throw new RangeError('applyOverride: displayedScore must be a number between 0 and 5');
}

async function resolveActiveLabels(knex, labels) {
  if (Array.isArray(labels) && labels.length > 0) return labels;
  const active = await loadActiveConfig(knex).catch(() => null);
  return (active && Array.isArray(active.labels) && active.labels.length > 0)
    ? active.labels
    : DEFAULT_CONFIG.labels;
}

async function applyOverride(knex, { serviceRecordId, displayedScore, reason, overriddenBy, labels = null }) {
  if (!serviceRecordId) throw new TypeError('applyOverride: serviceRecordId is required');
  const num = parseOverrideScore(displayedScore);
  const existing = await loadScoreForServiceRecord(knex, serviceRecordId);
  if (!existing) {
    const err = new Error('score_not_found');
    err.statusCode = 404;
    throw err;
  }
  const rounded = Math.round(num * 10) / 10;
  const activeLabels = await resolveActiveLabels(knex, labels);
  const resolvedLabel = resolveLabel(rounded, activeLabels);
  if (!resolvedLabel) {
    throw new RangeError('applyOverride: unable to resolve label for displayedScore');
  }
  const original = existing.is_overridden
    ? (existing.original_calculated_score !== null && existing.original_calculated_score !== undefined
      ? existing.original_calculated_score
      : existing.calculated_score)
    : existing.calculated_score;

  await knex('pest_pressure_scores').where({ id: existing.id }).update({
    is_overridden: true,
    displayed_score: rounded,
    label_key: resolvedLabel.key,
    label_name: resolvedLabel.name,
    original_calculated_score: original,
    override_reason: reason || null,
    overridden_by: overriddenBy || null,
    overridden_at: knex.fn.now(),
    updated_at: knex.fn.now(),
  });

  await knex('service_records')
    .where({ id: serviceRecordId })
    .update({ pressure_index: rounded, pdf_storage_key: null });

  return loadScoreForServiceRecord(knex, serviceRecordId);
}

/**
 * Remove a manual override. Restores displayed_score to the most recent
 * calculated_score (which is still on the row from the last engine run)
 * and re-mirrors that to service_records.pressure_index. Returns null
 * when no row exists or when the row isn't overridden.
 */
function snapshotLabels(configSnapshot) {
  if (!configSnapshot) return null;
  let parsed = configSnapshot;
  if (typeof configSnapshot === 'string') {
    try { parsed = JSON.parse(configSnapshot); } catch { return null; }
  }
  return Array.isArray(parsed?.labels) && parsed.labels.length > 0 ? parsed.labels : null;
}

async function removeOverride(knex, { serviceRecordId, labels = null }) {
  if (!serviceRecordId) throw new TypeError('removeOverride: serviceRecordId is required');
  const existing = await loadScoreForServiceRecord(knex, serviceRecordId);
  if (!existing) return null;
  if (!existing.is_overridden) return existing;

  const restored = existing.calculated_score;
  const historicalLabels = snapshotLabels(existing.config_snapshot) || await resolveActiveLabels(knex, labels);
  const restoredLabel = restored !== null && restored !== undefined
    ? resolveLabel(Number(restored), historicalLabels)
    : null;
  await knex('pest_pressure_scores').where({ id: existing.id }).update({
    is_overridden: false,
    displayed_score: restored,
    label_key: restoredLabel ? restoredLabel.key : null,
    label_name: restoredLabel ? restoredLabel.name : null,
    original_calculated_score: null,
    override_reason: null,
    overridden_by: null,
    overridden_at: null,
    updated_at: knex.fn.now(),
  });

  // Always mirror the override removal to service_records.pressure_index,
  // including the null case. With the previous guard, removing an override
  // from an "insufficient data" score left the old overridden value in
  // pressure_index — so customer/report surfaces reading pressure_index
  // would continue showing the stale score after the override was cleared.
  await knex('service_records')
    .where({ id: serviceRecordId })
    .update({ pressure_index: restored ?? null, pdf_storage_key: null });

  return loadScoreForServiceRecord(knex, serviceRecordId);
}

async function listRecentScores(knex, { limit = 25 } = {}) {
  return knex('pest_pressure_scores as p')
    .leftJoin('customers as c', 'p.customer_id', 'c.id')
    .orderBy('p.service_date', 'desc')
    .orderBy('p.calculated_at', 'desc')
    .limit(limit)
    .select(
      'p.id', 'p.service_record_id', 'p.customer_id', 'p.service_date',
      'p.service_line', 'p.calculated_score', 'p.displayed_score',
      'p.label_key', 'p.label_name', 'p.trend', 'p.trend_delta',
      'p.data_completeness', 'p.is_overridden', 'p.override_reason',
      'p.overridden_by', 'p.overridden_at', 'p.calculation_version',
      'p.calculated_at',
      knex.raw("trim(both ' ' from concat_ws(' ', c.first_name, c.last_name)) as customer_name"),
    );
}

async function listAuditEvents(knex, { limit = 50 } = {}) {
  const hasTable = await knex.schema.hasTable('audit_log').catch(() => false);
  if (!hasTable) return [];
  return knex('audit_log')
    .where('action', 'like', 'pest_pressure.%')
    .orderBy('created_at', 'desc')
    .limit(limit)
    .select('id', 'actor_type', 'actor_id', 'action', 'resource_type', 'resource_id', 'metadata', 'created_at');
}

async function loadHistoryRows(knex, customerId, { serviceLine = null, limit = 12, beforeOrOnServiceDate = null, currentServiceRecordId = null, excludeCallbacks = false } = {}) {
  const q = knex('pest_pressure_scores as pps')
    .leftJoin('service_records as sr', 'sr.id', 'pps.service_record_id')
    .where('pps.customer_id', customerId)
    .orderBy('pps.service_date', 'desc')
    // Deterministic same-day chronology, on IMMUTABLE visit time: the trim
    // below slices at the current row's position, so tied service_date rows
    // must order by when the visit actually happened. calculated_at can't be
    // the tie-break — admin recalculation rewrites it, which would re-sort an
    // older recalculated report ahead of its later sibling and leak that
    // sibling (codex P2 #2824 r2). started_at is stamped at visit time and
    // never rewritten; sr.created_at covers same-day legacy pairs with NULL
    // started_at (pps.id is a RANDOM UUID, not chronology — codex P2 r4 —
    // so it survives only as an arbitrary-but-deterministic last resort).
    .orderByRaw('sr.started_at DESC NULLS LAST')
    .orderByRaw('sr.created_at DESC NULLS LAST')
    .orderBy('pps.id', 'desc')
    // Over-fetch when a same-day trim is requested so the trim can't starve
    // the window below `limit`.
    .limit(currentServiceRecordId ? limit + 8 : limit);
  if (serviceLine) q.where('pps.service_line', serviceLine);
  // OPT-IN, customer-facing display only (owner-delegated ruling 2026-08-30,
  // #3623): callback visits are not trend data points on the customer chart
  // — the CURRENT report's own row always charts itself. Scoring callers
  // (property-score and the pest-pressure pipeline) never pass this flag:
  // callbacks deliberately count there (review-window.js).
  if (excludeCallbacks) {
    q.where(function notCallbackPoint() {
      this.where('sr.is_callback', false).orWhereNull('sr.is_callback');
      if (currentServiceRecordId) this.orWhere('pps.service_record_id', currentServiceRecordId);
    });
  }
  // Token-scoped callers (customer-facing report views) must pass
  // beforeOrOnServiceDate set to the report's own service_date so a
  // long-lived `/api/reports/:token` bearer can't reveal later visits
  // recorded after the report was generated.
  if (beforeOrOnServiceDate) q.where('pps.service_date', '<=', beforeOrOnServiceDate);
  const rows = await q.select(
    'pps.id', 'pps.service_record_id', 'pps.service_date', 'pps.service_line',
    'pps.displayed_score', 'pps.calculated_score', 'pps.label_key', 'pps.label_name',
    'pps.trend', 'pps.trend_delta', 'pps.data_completeness', 'pps.is_overridden',
    'pps.override_reason', 'pps.overridden_by', 'pps.overridden_at',
    'pps.calculation_version', 'pps.calculated_at', 'pps.component_scores',
  );
  // The date bound alone leaks same-day sibling visits: viewing the earlier
  // report after a later same-day visit completes would chart the later
  // score. Trim at this report's own row whenever it's stored (mirrors
  // activity-scores-store); the legacy no-row fallback keeps the date bound.
  if (currentServiceRecordId) {
    const currentIdx = rows.findIndex((row) => String(row.service_record_id) === String(currentServiceRecordId));
    if (currentIdx >= 0) return rows.slice(currentIdx).slice(0, limit);
    // Current row absent from the fetched window: either it was never stored
    // (legacy report) or enough later same-day siblings exist to push it past
    // the limit+8 cap. Check directly and FAIL CLOSED in the stored case —
    // chart the current row plus strictly-earlier days only — instead of
    // falling back to the newest rows, which would include the very visits
    // the trim exists to hide (codex P2 #2824 r3).
    const currentRow = await knex('pest_pressure_scores as pps')
      .where('pps.customer_id', customerId)
      .where('pps.service_record_id', currentServiceRecordId)
      .select(
        'pps.id', 'pps.service_record_id', 'pps.service_date', 'pps.service_line',
        'pps.displayed_score', 'pps.calculated_score', 'pps.label_key', 'pps.label_name',
        'pps.trend', 'pps.trend_delta', 'pps.data_completeness', 'pps.is_overridden',
        'pps.override_reason', 'pps.overridden_by', 'pps.overridden_at',
        'pps.calculation_version', 'pps.calculated_at', 'pps.component_scores',
      )
      .first();
    if (currentRow) {
      // Query strictly-earlier days directly rather than filtering the
      // already-fetched window: in this branch the window is saturated by
      // same-day siblings, so it may contain few or NO earlier-day rows at
      // all (codex P2 #2824 r4). Dropping the tied day entirely (including
      // legitimate earlier same-day siblings) stays the accepted tradeoff —
      // closed beats leaking later visits.
      const earlierQuery = knex('pest_pressure_scores as pps')
        .leftJoin('service_records as sr', 'sr.id', 'pps.service_record_id')
        .where('pps.customer_id', customerId)
        .where('pps.service_date', '<', currentRow.service_date)
        .orderBy('pps.service_date', 'desc')
        .orderByRaw('sr.started_at DESC NULLS LAST')
        .orderByRaw('sr.created_at DESC NULLS LAST')
        .orderBy('pps.id', 'desc')
        .limit(limit);
      if (serviceLine) earlierQuery.where('pps.service_line', serviceLine);
      // Same opt-in exclusion as the main window: this fallback rebuilds the
      // earlier-days list from scratch, so callback rows would reappear on
      // the customer chart through this rare path (codex #3623 r3 P2). The
      // current row is returned separately above and always charts itself.
      if (excludeCallbacks) {
        earlierQuery.where(function notCallbackPoint() {
          this.where('sr.is_callback', false).orWhereNull('sr.is_callback');
        });
      }
      const earlierDays = await earlierQuery.select(
        'pps.id', 'pps.service_record_id', 'pps.service_date', 'pps.service_line',
        'pps.displayed_score', 'pps.calculated_score', 'pps.label_key', 'pps.label_name',
        'pps.trend', 'pps.trend_delta', 'pps.data_completeness', 'pps.is_overridden',
        'pps.override_reason', 'pps.overridden_by', 'pps.overridden_at',
        'pps.calculation_version', 'pps.calculated_at', 'pps.component_scores',
      ).catch(() => []);
      return [currentRow, ...earlierDays].slice(0, limit);
    }
    return rows.slice(0, limit);
  }
  return rows;
}

// Score history for one customer, newest first. Each row carries pressure_scale
// ('technician_rating' | 'blended', see score-scale.js) instead of the raw
// component_scores: #4741 (2026-09-24) made a technician tap the score
// directly while older scores were blended, so consumers that chart or diff
// two rows must only pair rows on the same scale.
async function loadHistoryForCustomer(knex, customerId, options = {}) {
  const rows = await loadHistoryRows(knex, customerId, options);
  return (rows || []).map(({ component_scores: componentScores, ...row }) => ({
    ...row,
    pressure_scale: classifyScoreScale({ componentScores, at: row.service_date }),
  }));
}

module.exports = {
  loadActiveConfig,
  updateActiveConfig,
  loadPreviousScore,
  loadScoreForServiceRecord,
  persistScore,
  parseOverrideScore,
  applyOverride,
  removeOverride,
  listRecentScores,
  listAuditEvents,
  loadHistoryForCustomer,
  rowToConfig,
  pestPressureVisibilitySignature,
  invalidatePdfCacheForServiceRecord,
  VISIBILITY_AFFECTING_FIELDS,
};
