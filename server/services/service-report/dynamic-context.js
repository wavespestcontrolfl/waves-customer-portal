const db = require('../../models/db');
const logger = require('../logger');
const { buildWavesAiSummaryContext, loadAiSummaryRows } = require('./ai-summary');
const { buildNeighborhoodPressureContext } = require('./neighborhood-pressure');
const { buildPremiumExperienceContext, loadPremiumRows } = require('./premium-experience');
const { buildPressureTrendContext } = require('./pressure-trend');
const { buildReentryContext } = require('./reentry');
const { buildSinceLastVisitContext } = require('./since-last-visit');
const { loadActiveConfig, loadScoreForServiceRecord } = require('../pest-pressure/store');
const { buildPestPressureCustomerView } = require('../pest-pressure/customer-view');
const { isOneTimePressureExcludedRecord } = require('../pest-pressure/one-time-exclusion');
const {
  getProtocolWindowContext,
  summarizeProtocolContext,
} = require('../lawn-protocol-operating-layer');
const { loadCustomerGrassContext } = require('../lawn-grass-context');
const { roundStepForPlan } = require('../lawn-program');
const roundsCatchUp = require('../lawn-rounds-catchup');
const { sqlZip5 } = require('../stamped-address');
const { dateOnlyStamp } = require('./time-format');
const { etDateString } = require('../../utils/datetime-et');
const octoberStonewall = require('../../models/migrations/20261122120000_lawn_v13_october_stonewall');

async function safeBuild(label, fn) {
  try {
    return await fn();
  } catch (err) {
    logger.warn('[service-report-dynamic] context module failed', {
      label,
      message: err.message,
    });
    return undefined;
  }
}

const prodColumnInfoCache = new Map();
const prodHasTableCache = new Set();

function canUseSchemaCache(knex) {
  return knex === db && process.env.NODE_ENV !== 'test';
}

async function loadTableColumnInfo(tableName, knex) {
  if (canUseSchemaCache(knex) && prodColumnInfoCache.has(tableName)) {
    return prodColumnInfoCache.get(tableName);
  }
  const cols = await knex(tableName).columnInfo().catch(() => ({}));
  if (canUseSchemaCache(knex) && cols && Object.keys(cols).length > 0) {
    prodColumnInfoCache.set(tableName, cols);
  }
  return cols;
}

async function loadHasTable(tableName, knex) {
  if (canUseSchemaCache(knex) && prodHasTableCache.has(tableName)) {
    return true;
  }
  const exists = await knex.schema.hasTable(tableName);
  if (canUseSchemaCache(knex) && exists === true) {
    prodHasTableCache.add(tableName);
  }
  return exists;
}

async function loadServiceRecordForDynamicContext(recordId, knex = db) {
  const customerCols = await loadTableColumnInfo('customers', knex);
  const customerSelect = [
    // Pest-pressure context keys off the VISIT's location: the stamped
    // service ZIP when present (a rental in another town has that town's
    // pest pressure), the customer mirror otherwise (codex round-9 P2).
    knex.raw('COALESCE(ss.service_address_zip, customers.zip) as zip'),
    // County follows the same rule: when the stamped ZIP wins AND differs
    // from the customer's, the primary's county no longer describes the
    // visit — neighborhood-pressure filters on county+zip together, and a
    // mismatched pair drops or mangles the context (codex round-10 P2).
    // Same-ZIP (or unstamped) visits keep the customer county.
    customerCols.county
      ? knex.raw(`CASE WHEN ss.service_address_zip IS NOT NULL AND NULLIF(${sqlZip5('ss.service_address_zip')}, '') IS DISTINCT FROM NULLIF(${sqlZip5('customers.zip')}, '') THEN NULL ELSE customers.county END as county`)
      : null,
    customerCols.timezone ? 'customers.timezone' : null,
  ].filter(Boolean);
  return knex('service_records')
    .where({ 'service_records.id': recordId })
    .leftJoin('customers', 'service_records.customer_id', 'customers.id')
    .leftJoin('scheduled_services as ss', 'service_records.scheduled_service_id', 'ss.id')
    .select(
      'service_records.*',
      // The visit's series and date: a 9x rounds visit (recurring_pattern lawn_rounds_9) reads its ROUND's lawn protocol step.
      'ss.recurring_pattern as scheduled_recurring_pattern',
      'ss.scheduled_date as scheduled_visit_date',
      'ss.property_id as scheduled_visit_property_id',
      ...customerSelect,
    )
    .first();
}

function parseJson(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function numberOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

async function loadLawnProtocolCompletion(record, knex) {
  if (!record?.id) return null;
  // The existence probe propagates like the lookup below: a transient error
  // must not read as "no completion" (Codex #4113).
  const hasTable = await loadHasTable('lawn_protocol_service_completions', knex);
  if (!hasTable) return null;

  return knex('lawn_protocol_service_completions as lpsc')
    .leftJoin('equipment_systems as es', 'lpsc.equipment_system_id', 'es.id')
    .leftJoin('equipment_calibrations as ec', 'lpsc.calibration_id', 'ec.id')
    .where('lpsc.service_record_id', record.id)
    .select(
      'lpsc.*',
      'es.name as equipment_system_name',
      'es.system_type as equipment_system_type',
      'es.tank_capacity_gal as equipment_tank_capacity_gal',
      'ec.calibration_status',
      'ec.verified_at as calibration_verified_at',
      'ec.verified_test_area_sqft',
      'ec.verified_captured_gallons',
    )
    .first();
  // No catch: a transient lookup failure must not read as "no completion" —
  // an unattributed one-time visit would then fall through to the calendar
  // protocol card this row exists to suppress. The error reaches safeBuild,
  // which omits the module (Codex #4113 P2).
}

async function loadAssignedLawnProtocol(record, knex) {
  if (!record?.scheduled_service_id) return null;
  const cols = await loadTableColumnInfo('scheduled_services', knex);
  if (!cols.lawn_protocol_key) return null;

  return knex('scheduled_services as ss')
    .leftJoin('equipment_systems as es', 'ss.assigned_equipment_system_id', 'es.id')
    .leftJoin('equipment_calibrations as ec', 'ss.assigned_calibration_id', 'ec.id')
    .where('ss.id', record.scheduled_service_id)
    .select(
      'ss.lawn_protocol_key',
      'ss.lawn_protocol_version',
      'ss.lawn_protocol_window_key',
      'ss.lawn_protocol_window_title',
      'ss.lawn_protocol_assignment_source',
      'ss.lawn_protocol_assigned_at',
      'ss.lawn_protocol_assignment_snapshot',
      'ss.assigned_equipment_system_id',
      'ss.assigned_calibration_id',
      'es.name as equipment_system_name',
      'es.system_type as equipment_system_type',
      'es.tank_capacity_gal as equipment_tank_capacity_gal',
      'ec.carrier_gal_per_1000',
      'ec.calibration_status',
      'ec.verified_at as calibration_verified_at',
      'ec.verified_test_area_sqft',
      'ec.verified_captured_gallons',
    )
    .first()
    .catch(() => null);
}

async function resolveAssignedProtocolId({ completion, assignment, knex }) {
  if (completion?.lawn_protocol_id) return completion.lawn_protocol_id;

  const protocolKey = completion?.protocol_key || assignment?.lawn_protocol_key || null;
  if (!protocolKey) return null;

  const query = knex('lawn_protocols').where({ protocol_key: protocolKey });
  const version = completion?.protocol_version || assignment?.lawn_protocol_version || null;
  if (version) query.where({ version });

  const protocol = await query
    .orderBy('effective_from', 'desc')
    .orderBy('created_at', 'desc')
    .first()
    .catch(() => null);
  return protocol?.id || null;
}

async function loadCustomerTurfTrack(record, knex) {
  if (!record?.customer_id) return null;
  // Canonical grass resolution: turf-profile track_key -> profile grass_type ->
  // legacy customers.lawn_type (normalized), validated against protocols.lawn.
  // Returns null only when the grass is genuinely unknown, so we still surface
  // the protocol for customers whose grass is known only from the legacy
  // lawn_type field — without ever defaulting to a guessed grass.
  const { trackKey } = await loadCustomerGrassContext(record.customer_id, knex);
  return trackKey || null;
}

function publicInventoryDeduction(row = {}) {
  return {
    productId: row.productId || null,
    productName: row.productName || null,
    amount: numberOrNull(row.amount),
    amountUnit: row.amountUnit || null,
    status: row.status || null,
    warning: row.warning || null,
    deductedAmount: numberOrNull(row.deductedAmount),
    inventoryUnit: row.inventoryUnit || null,
  };
}

function attachProtocolOperationalContext(protocol, { completion, assignment } = {}) {
  if (!protocol) return null;
  const source = completion ? 'completion_ledger' : (assignment ? 'appointment_assignment' : 'seasonal_default');
  const snapshot = parseJson(assignment?.lawn_protocol_assignment_snapshot, {});
  const equipment = completion || assignment
    ? {
      systemId: completion?.equipment_system_id || assignment?.assigned_equipment_system_id || snapshot?.equipment?.systemId || null,
      calibrationId: completion?.calibration_id || assignment?.assigned_calibration_id || snapshot?.equipment?.calibrationId || null,
      systemName: completion?.equipment_system_name || assignment?.equipment_system_name || snapshot?.equipment?.systemName || null,
      systemType: completion?.equipment_system_type || assignment?.equipment_system_type || null,
      tankCapacityGal: numberOrNull(completion?.equipment_tank_capacity_gal || assignment?.equipment_tank_capacity_gal),
    }
    : null;
  const calibration = completion || assignment
    ? {
      status: completion?.calibration_status || assignment?.calibration_status || snapshot?.equipment?.calibrationStatus || null,
      carrierGalPer1000: numberOrNull(completion?.carrier_gal_per_1000 || assignment?.carrier_gal_per_1000 || snapshot?.equipment?.carrierGalPer1000),
      verifiedAt: completion?.calibration_verified_at || assignment?.calibration_verified_at || null,
      verifiedTestAreaSqft: numberOrNull(completion?.verified_test_area_sqft || assignment?.verified_test_area_sqft),
      verifiedCapturedGallons: numberOrNull(completion?.verified_captured_gallons || assignment?.verified_captured_gallons),
    }
    : null;
  const completionMetadata = parseJson(completion?.metadata, {});
  const inventoryDeductions = Array.isArray(completionMetadata.inventoryDeductions)
    ? completionMetadata.inventoryDeductions
    : [];
  const publicInventoryDeductions = inventoryDeductions.map(publicInventoryDeduction);
  const substitutions = Array.isArray(completionMetadata.substitutions)
    ? completionMetadata.substitutions
    : [];
  const application = completion
    ? {
      treatedSqft: numberOrNull(completion.treated_sqft),
      carrierGalPer1000: numberOrNull(completion.carrier_gal_per_1000),
      totalCarrierGal: numberOrNull(completion.total_carrier_gal),
      checklist: parseJson(completion.checklist, []),
      missingRequiredTasks: parseJson(completion.missing_required_tasks, []),
      expectedResponse: parseJson(completion.expected_response, {}),
      watchItems: parseJson(completion.watch_items, []),
      recheckDueDate: completion.recheck_due_date || null,
      inventory: {
        deductions: publicInventoryDeductions,
        deductedCount: inventoryDeductions.filter((row) => String(row?.status || '').startsWith('deducted')).length,
        warningCount: inventoryDeductions.filter((row) => row?.warning).length,
      },
      substitutions,
    }
    : null;

  return {
    ...protocol,
    source,
    assignment: assignment ? {
      protocolKey: assignment.lawn_protocol_key || snapshot?.protocol?.key || null,
      protocolVersion: assignment.lawn_protocol_version || snapshot?.protocol?.version || null,
      windowKey: assignment.lawn_protocol_window_key || snapshot?.protocol?.windowKey || null,
      windowTitle: assignment.lawn_protocol_window_title || snapshot?.protocol?.windowTitle || null,
      source: assignment.lawn_protocol_assignment_source || null,
      assignedAt: assignment.lawn_protocol_assigned_at || null,
    } : null,
    equipment,
    calibration,
    application,
  };
}

async function buildLawnProtocolReportContext(record, knex, now) {
  const completion = await loadLawnProtocolCompletion(record, knex);
  // An actuals row recorded without a lawn plan (GATE_LAWN_ACTUALS_LEDGER,
  // metadata.attribution 'none': one-time / commercial / unresolved
  // assignment) is authoritative — the closeout said no protocol applied, so
  // the report shows no protocol card rather than the seasonal default
  // labelled as a completed protocol visit.
  if (completion && parseJson(completion.metadata, {}).attribution === 'none') return null;
  const assignment = completion ? null : await loadAssignedLawnProtocol(record, knex);
  // pg hands a DATE column back as a Date: String() of that starts "Mon Oct 05",
  // which made an Invalid Date and threw "Invalid time value" in the window lookup.
  const serviceDay = dateOnlyStamp(record.service_date);
  const serviceDate = serviceDay ? new Date(`${serviceDay}T12:00:00`) : now;
  const windowKey = completion?.window_key || assignment?.lawn_protocol_window_key || null;
  const protocolId = await resolveAssignedProtocolId({ completion, assignment, knex });
  // Resolve the customer's REAL turf track. Do NOT fall back to a default
  // grass: with no assigned protocol and no known grass there is nothing
  // protocol-specific to show, and defaulting to St. Augustine would put
  // another grass's seasonal window + customer-note copy on the report — the
  // assumed-attribute leak family (cf. the #1820 grass-type fix). Refuse to
  // fabricate: skip the protocol context entirely when the grass is unknown.
  const grassTrack = protocolId ? null : await loadCustomerTurfTrack(record, knex);
  if (!protocolId && !grassTrack) return null;

  // A visit on a 9x rounds series: the step of its round (a pinned window, which closeout writes as that step's, still wins) and the
  // real date's weed and spot rows. null for every other visit: the month of its date, as before.
  const roundStep = roundStepForPlan({ recurring_pattern: record.scheduled_recurring_pattern, scheduled_date: record.scheduled_visit_date });
  // A new customer's first rounds visit in round 3 with no pre-emergent this year carries the spring pre-emergent catch-up (the visit's own
  // ledger rows are left out of the check, so the completed visit still reads as it was planned): its March Dimension 2EW row joins the
  // window's products and is labelled. A failed read is "no catch-up" here: the report never fails on it.
  const catchUp = roundStep ? await roundsCatchUp.catchUpWanted(knex, {
    id: record.scheduled_service_id, customer_id: record.customer_id, property_id: record.scheduled_visit_property_id,
    scheduled_date: record.scheduled_visit_date, recurring_pattern: record.scheduled_recurring_pattern,
  }) : false;
  const roundOption = roundStep ? { roundStep: { round: roundStep.round, month: roundStep.month, ...(catchUp ? { catchUp: true } : {}) } } : {};

  let context = null;
  if (windowKey) {
    context = await getProtocolWindowContext(knex, {
      serviceDate,
      protocolId,
      grassTrack,
      region: 'swfl',
      windowKey,
      ...roundOption,
    });
  } else {
    context = await getProtocolWindowContext(knex, {
      serviceDate,
      protocolId,
      grassTrack,
      region: 'swfl',
      ...roundOption,
    });
  }

  const summary = await withCatchUpIfApplied(summarizeProtocolContext(context), { record, knex, catchUp });
  const listed = await withBagAsOfVisit(await withoutUnappliedSwapRows(summary, { record, knex }), { record, completion, knex });
  return attachProtocolOperationalContext(listed, { completion, assignment });
}

// The October v13 bag changed IN PLACE on the staged row (migration 20261122120000: the Dimension granular became Stonewall 0.37%), and a
// report opened later reads that row. A visit made BEFORE the swap keeps the window as it was then, whatever the visit applied, skipped or
// substituted: the swap's own audit record holds the row's earlier product, the earlier goal and the moment of the swap. A visit after
// the swap, a protocol never swapped (or rolled back: the record is gone), a row changed since, or another window: the summary as it is
// (the same object). The reads are not caught: a failed read omits the card for that render (safeBuild) and never names the wrong bag.
async function withBagAsOfVisit(summary, { record, completion, knex }) {
  if (summary?.window?.key !== octoberStonewall.OCTOBER_WINDOW || !summary.id || !Array.isArray(summary.products)) return summary;
  const swap = await knex('lawn_protocol_audit_log').where({ lawn_protocol_id: summary.id, action: octoberStonewall.ACTION })
    .orderBy('created_at', 'desc').first('created_at', 'after_snapshot');
  if (!swap || !visitWasBefore(swap.created_at, { record, completion })) return summary;
  const snapshot = parseJson(swap.after_snapshot, {});
  const was = swappedRowRecord(snapshot);
  const row = was && summary.products.find((product) => String(product.id) === String(was.rowId) && product.protocolProductName === was.name.after);
  if (!row) return summary;
  const catalog = was.productId.before
    ? await knex('products_catalog').where({ id: was.productId.before }).first('name', 'frac_group', 'irac_group', 'hrac_group', 'moa_group', 'analysis_n', 'analysis_p', 'analysis_k')
    : null;
  const goalMoved = Boolean(snapshot.goalWindowId) && summary.window.goal === snapshot.newGoal;
  return {
    ...summary,
    window: goalMoved ? { ...summary.window, goal: snapshot.oldGoal } : summary.window,
    products: summary.products.map((product) => (product === row ? rowBeforeSwap(row, was, catalog || {}) : product)),
  };
}

// The swap record's one staged row in a flat shape ({ before, after } pairs), or null when the record does not hold what this needs.
function swappedRowRecord(snapshot) {
  const recorded = Array.isArray(snapshot.rows) ? snapshot.rows[0] : null;
  const columns = recorded && recorded.columns;
  if (!columns || !columns.product_name || !columns.product_id) return null;
  return { rowId: recorded.rowId, name: columns.product_name, productId: columns.product_id, counter: columns.annual_counter, gateCounter: (recorded.gates || {}).annualCounter };
}

// The summary's product row as the staged row read before the swap. The swap acted only on a row it had checked column for column
// (the migration's ROW_SHAPE, ROW_GATES and rate), so those values and the recorded product and counter are the earlier row; nothing
// is taken from the row as it reads now but its id (a dose the office set for Stonewall later never shows under the Dimension name).
function rowBeforeSwap(row, was, catalog) {
  const { ROW_SHAPE, ROW_GATES, OCT_RATE } = octoberStonewall;
  return {
    ...row,
    productId: was.productId.before,
    productName: catalog.name || was.name.before,
    protocolProductName: was.name.before,
    role: ROW_SHAPE.role,
    applicationMode: ROW_SHAPE.application_mode,
    ratePer1000: OCT_RATE,
    rateUnit: ROW_SHAPE.rate_unit,
    carrierGalPer1000: ROW_SHAPE.carrier_gal_per_1000,
    defaultInPlan: ROW_SHAPE.default_in_plan,
    gates: { ...ROW_GATES, annualCounter: was.gateCounter ? was.gateCounter.before : undefined },
    annualCounter: was.counter ? was.counter.before : row.annualCounter,
    groups: { frac: catalog.frac_group || null, irac: catalog.irac_group || null, hrac: catalog.hrac_group || null, moa: catalog.moa_group || null },
    analysis: { n: catalog.analysis_n ?? null, p: catalog.analysis_p ?? null, k: catalog.analysis_k ?? null },
  };
}

// Was the visit made before `swappedAt`? Its service day against the swap's day (Eastern); on the swap's own day, only a closeout that
// was recorded before the swap (the protocol completion row, else the service record itself). A visit with no readable service day is
// not before.
function visitWasBefore(swappedAt, { record, completion }) {
  const serviceDay = dateOnlyStamp(record?.service_date);
  if (!serviceDay) return false;
  const swapDay = etDateString(new Date(swappedAt));
  if (serviceDay !== swapDay) return serviceDay < swapDay;
  const closedAt = completion?.created_at || record.created_at;
  return !!closedAt && new Date(closedAt) < new Date(swappedAt);
}

// The catch-up's product (the March Dimension 2EW row the window read added for an eligible visit) is listed on the CUSTOMER report only when
// this visit recorded that product as applied, and then it names itself (lawn-rounds-catchup.js). Eligibility alone never adds it: the plan may
// have dropped the line (cap, inactive product) and the technician may have skipped it. Not recorded, or a failed read: the row leaves the list.
// No catch-up read for this visit: the summary as it was (the same object).
async function withCatchUpIfApplied(summary, { record, knex, catchUp }) {
  if (!catchUp || !Array.isArray(summary?.products)) return summary;
  const isRow = (product) => roundsCatchUp.isCatchUpRow({ role: product.role, product_name: product.protocolProductName, catalog_product_name: product.productName });
  const rows = summary.products.filter(isRow);
  if (!rows.length) return summary;
  const ids = rows.map((product) => product.productId).filter(Boolean);
  const applied = record?.id && ids.length
    ? await knex('service_products').where({ service_record_id: record.id }).whereIn('product_id', ids).select('product_id').catch(() => [])
    : [];
  const appliedIds = new Set(applied.map((row) => String(row.product_id)));
  return {
    ...summary,
    products: summary.products.flatMap((product) => {
      if (!isRow(product)) return [product];
      return appliedIds.has(String(product.productId)) ? [{ ...product, roundsCatchUp: true, roundsCatchUpLabel: roundsCatchUp.CATCH_UP_LABEL }] : [];
    }),
  };
}

// The customer report lists a protocol window's products. A swap rule's replacement bag (the non-default December LESCO Black Out 0-0-24
// row, GATE_LAWN_DEC_LARGE_PATCH_K) is not part of the window for every lawn: it is listed only while the swap gate (and the gates it needs)
// is live AND this visit recorded the product as applied. Any other state, or a failed read, leaves it out (fail closed). Every other
// product, and a summary with no such row, is returned as it was (the same object).
async function withoutUnappliedSwapRows(summary, { record, knex }) {
  const { swapOnlyRule } = require('../../config/lawn-v13-trouble-product-swaps');
  const featureGates = require('../../config/feature-gates');
  const products = Array.isArray(summary?.products) ? summary.products : [];
  const swapRows = products.map((product) => ({ product, rule: swapOnlyRule(product) })).filter((entry) => entry.rule);
  if (!swapRows.length) return summary;
  const applied = new Set();
  if (record?.id && swapRows.some((entry) => featureGates[entry.rule.gate]?.() === true)) {
    const ids = [...new Set(swapRows.map((entry) => entry.product.productId).filter(Boolean))];
    const rows = ids.length
      ? await knex('service_products').where({ service_record_id: record.id }).whereIn('product_id', ids).select('product_id').catch(() => [])
      : [];
    for (const row of rows) applied.add(String(row.product_id));
  }
  const drop = new Set(swapRows
    .filter((entry) => !(featureGates[entry.rule.gate]?.() === true && applied.has(String(entry.product.productId))))
    .map((entry) => entry.product));
  return { ...summary, products: products.filter((product) => !drop.has(product)) };
}

async function buildServiceReportDynamicContext({
  recordId,
  mode = 'live',
  now = new Date(),
  currentPressureIndexOverride,
  // Caller may force-omit. When undefined (the common case), we compute
  // the visibility decision internally so PDF and email render paths —
  // which don't know about the pest-pressure module — still respect
  // showOnCustomerReport + the service-line/recurrence scope without
  // having to thread the flag through manually.
  omitPestPressureContext,
  pestPressureConfig,
  knex = db,
} = {}) {
  const record = await loadServiceRecordForDynamicContext(recordId, knex);
  if (!record) return {};

  let omitDecision = omitPestPressureContext;
  if (omitDecision === undefined) {
    // Internal visibility check — mirrors the gate in buildReportV1Data so
    // every caller of dynamic-context (PDF, email, public JSON) gets the
    // same answer without having to compute it themselves.
    try {
      const configPromise = pestPressureConfig === undefined
        ? loadActiveConfig(knex).catch(() => null)
        : Promise.resolve(pestPressureConfig);
      const [config, scoreRow, oneTimeExcluded] = await Promise.all([
        configPromise,
        loadScoreForServiceRecord(knex, record.id).catch(() => null),
        // Profile-resolved one-time exclusion (codex r7): a one-time
        // treatment for a customer with PRIOR recurring scores would
        // otherwise get a pressure trend whose "current" point is an
        // earlier visit — the omit decision suppresses the trend,
        // since-last-visit, and neighborhood context together.
        isOneTimePressureExcludedRecord(record, knex),
      ]);
      const view = buildPestPressureCustomerView({ config, scoreRow, serviceRecord: record, oneTimeExcluded });
      omitDecision = (view === null);
    } catch (err) {
      logger.warn('[service-report-dynamic] pest-pressure visibility check failed', { message: err.message });
      omitDecision = false;
    }
  }

  // Mask the column for downstream builders. Non-destructive — we don't
  // touch the DB row, only the in-memory copy we hand to the builders.
  if (omitDecision) {
    record.pressure_index = null;
  }

  const lawnProtocolPromise = isLawnService(record)
    ? safeBuild('lawn_protocol', async () => {
      return buildLawnProtocolReportContext(record, knex, now);
    })
    : Promise.resolve(undefined);

  const pressurePromise = omitDecision
    ? Promise.resolve(undefined)
    : safeBuild('pressure_trend', () => buildPressureTrendContext({
      record,
      currentPressureIndexOverride,
      // Report tokens are permanent and this context is computed at render
      // time: without the bound, visits completed AFTER this report become
      // the trend's "current" point, so an old link describes a later visit
      // (and contradicts sinceLastVisit, which is bounded).
      beforeDate: record.service_date || undefined,
      beforeStartedAt: record.started_at || undefined,
      knex,
    }));
  const sinceLastVisitPromise = omitDecision
    ? Promise.resolve(undefined)
    : safeBuild('since_last_visit', () => buildSinceLastVisitContext({
      record,
      currentPressureIndexOverride,
      knex,
      // Customer-report path: callbacks are not "since last visit"
      // baselines while the re-service gate is on (#3623 — the tech
      // pre-visit brief calls the builder directly without this flag).
      excludeCallbacks: true,
    }));
  const neighborhoodPromise = omitDecision
    ? Promise.resolve(undefined)
    : safeBuild('neighborhood_pressure', () => buildNeighborhoodPressureContext({
      record,
      knex,
    }));

  const aiSummaryRowsPromise = record?.id && typeof loadAiSummaryRows === 'function'
    ? loadAiSummaryRows(record.id, knex).catch(() => null)
    : Promise.resolve(null);
  const premiumRowsPromise = record?.id && typeof loadPremiumRows === 'function'
    ? loadPremiumRows(record, knex).catch(() => null)
    : Promise.resolve(null);

  const [pressureTrend, reentry, sinceLastVisit, neighborhoodPressure, lawnProtocol, aiSummaryRows, premiumRows] = await Promise.all([
    pressurePromise,
    safeBuild('reentry', () => buildReentryContext({
      record,
      now,
      knex,
    })),
    sinceLastVisitPromise,
    neighborhoodPromise,
    lawnProtocolPromise,
    aiSummaryRowsPromise,
    premiumRowsPromise,
  ]);

  const aiSummary = await safeBuild('ai_summary', () => buildWavesAiSummaryContext({
    record,
    pressureTrend,
    reentry,
    sinceLastVisit,
    now,
    knex,
    preloadedRows: aiSummaryRows || undefined,
  }));

  const premiumExperience = await safeBuild('premium_experience', () => buildPremiumExperienceContext({
    record,
    dynamicContext: {
      aiSummary,
      pressureTrend,
      reentry,
      sinceLastVisit,
    },
    now,
    knex,
    preloadedRows: premiumRows || undefined,
  }));

  return {
    mode,
    aiSummary,
    pressureTrend,
    reentry,
    sinceLastVisit,
    neighborhoodPressure,
    lawnProtocol,
    premiumExperience,
    forecast30Day: undefined,
    visitAssistant: undefined,
    actionItems: undefined,
    yearSummary: undefined,
  };
}

function isLawnService(record = {}) {
  const text = String(record.service_type || record.service_line || record.service_name || '').toLowerCase();
  return text.includes('lawn')
    || text.includes('fertiliz')
    || text.includes('turf')
    || text.includes('grass');
}

module.exports = {
  buildServiceReportDynamicContext,
  buildLawnProtocolReportContext,
  loadServiceRecordForDynamicContext,
  safeBuild,
  isLawnService,
};
