const { addETDays, etDateString } = require('../utils/datetime-et');
const { failSoftRead } = require('../utils/savepoint-read');
const { estimatedAreaIds, enteredIds } = require('./lawn-weed-mix');
const { isHeadwayLiquidProduct, isStrobeProLiquidProduct } = require('../config/lawn-fungicide-equivalents');

// GATE_LAWN_ACTUALS_LEDGER (dark): the ledger records EVERY lawn visit —
// member, one-time, commercial, and incomplete visits that applied product —
// with protocol attribution left absent when the visit has none. Read at call
// time so unsetting the var is a live kill; strict `=== 'true'` so an
// inherited '1' / 'on' cannot open a new write path. Off = the WaveGuard-only
// writer.
function lawnActualsLedgerEnabled() {
  return process.env.GATE_LAWN_ACTUALS_LEDGER === 'true';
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

function normalizeText(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function taskKey(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function normalizeChecklist(input, requiredTasks = []) {
  const raw = input?.checklist || input?.tasks || {};
  const rows = Array.isArray(raw)
    ? raw
    : Object.entries(raw || {}).map(([key, value]) => ({
      key,
      completed: value === true || value === 'completed',
      note: typeof value === 'object' ? value.note : null,
    }));

  const byKey = new Map(rows.map((row) => [taskKey(row.key || row.task || row.label), {
    key: taskKey(row.key || row.task || row.label),
    label: row.label || row.task || row.key,
    completed: row.completed === true || row.status === 'completed' || row.value === true,
    note: row.note || null,
    value: row.value == null || typeof row.value === 'boolean' ? null : row.value,
  }]));

  for (const required of requiredTasks || []) {
    const key = taskKey(required);
    if (!byKey.has(key)) {
      byKey.set(key, { key, label: String(required).replace(/_/g, ' '), completed: false, note: null, value: null });
    }
  }

  return Array.from(byKey.values());
}

function missingRequiredTasks(checklist, requiredTasks = []) {
  const completed = new Set((checklist || []).filter((row) => row.completed).map((row) => taskKey(row.key)));
  return (requiredTasks || [])
    .map((task) => ({ key: taskKey(task), label: String(task).replace(/_/g, ' ') }))
    .filter((task) => !completed.has(task.key));
}

function summarizeExpectedResponse(window = {}, completionInput = {}) {
  if (completionInput.expectedResponse && typeof completionInput.expectedResponse === 'object') {
    return completionInput.expectedResponse;
  }
  const key = String(window.window_key || window.key || '');
  // jan_v13_pre_m_hose retains its historical window_key for completion attribution,
  // but v13 retired the January pre-emergent (micronutrients + spot work only).
  if (key.includes('pre_m') && key !== 'jan_v13_pre_m_hose') {
    return { window: 'Preventive barrier; water-in required within label window.', metric: 'weed_breakthrough' };
  }
  if (key.includes('insect') || key.includes('chinch')) {
    return { window: 'Scout response in 3-7 days when active insect pressure was present.', metric: 'active_insects_and_spreading_damage' };
  }
  if (key.includes('blackout')) {
    return { window: 'Stress support; color response depends on irrigation and heat load.', metric: 'stress_and_irrigation' };
  }
  if (key.includes('recovery')) {
    return { window: 'Visible recovery typically reviewed over the next 10-21 days.', metric: 'color_density_and_disease_pressure' };
  }
  return { window: 'Review response at the next scheduled lawn visit.', metric: 'overall_lawn_response' };
}

function defaultRecheckDueDate(window = {}, completionInput = {}, serviceDate = new Date()) {
  if (completionInput.recheckDueDate) return String(completionInput.recheckDueDate).slice(0, 10);
  // The structured plan window carries `key`; a stored row carries
  // `window_key` (Codex #4113 P2: the plan shape stored generic follow-up).
  const key = String(window.window_key || window.key || '');
  const needsFastRecheck = key.includes('chinch') || key.includes('insect') || key.includes('blackout');
  return needsFastRecheck ? etDateString(addETDays(serviceDate, 7)) : null;
}

function matchProtocolProduct(protocolProducts = [], product = {}) {
  const productId = product.product_id || product.productId || product.id;
  if (productId) {
    const direct = protocolProducts.find((row) => String(row.product_id || '') === String(productId));
    if (direct) return direct;
  }
  const name = normalizeText(product.product_name || product.productName || product.name);
  return protocolProducts.find((row) => {
    const rowName = normalizeText(row.catalog_product_name || row.product_name);
    return rowName && name && (rowName.includes(name) || name.includes(rowName));
  }) || null;
}

// The completion route validates the shape ({ productId (uuid), productName,
// reason? } — unknown keys rejected) before the writer sees it, so there are
// no aliases to reconcile here.
function normalizeSkippedProducts(input) {
  if (!Array.isArray(input)) return [];
  return input.map((row) => ({
    productId: row.productId,
    productName: row.productName,
    reason: row.reason || 'Not applied',
    // Whether the technician typed a reason or the default stands in;
    // the closeout never demands a reason for a removed default.
    reasonSupplied: !!row.reason,
  }));
}

// A product can have an ordinary row and a bermuda removal step row on one visit (LESCO 90/10 is
// in the weed mix and in the step). The ledger carries no line identity, so the visit decides:
// when it recorded the step's own herbicide (a product that has ONLY a step row, Recognition),
// the shared product was the step's and its step row is matched first; otherwise the ordinary row
// is, as before. Returns the rows in matching order.
const isStepRow = (row) => {
  const gates = typeof row?.gates === 'string' ? (() => { try { return JSON.parse(row.gates); } catch { return null; } })() : row?.gates;
  return gates?.bermudaRemoval === true;
};
function rowsInMatchingOrder(protocolProducts, serviceProducts) {
  const stepRows = protocolProducts.filter(isStepRow);
  if (!stepRows.length) return protocolProducts;
  const ordinary = protocolProducts.filter((row) => !isStepRow(row));
  const ordinaryIds = new Set(ordinary.map((row) => String(row.product_id || '')));
  const applied = new Set((serviceProducts || []).map((p) => String(p.product_id || '')));
  const stepSprayed = stepRows.some((row) => !ordinaryIds.has(String(row.product_id || '')) && applied.has(String(row.product_id || '')));
  return stepSprayed ? [...stepRows, ...ordinary] : protocolProducts;
}

// Both actual-row kinds (applied, skipped) resolve their protocol row the
// same way: an approved substitute maps back to the protocol row of the
// product it replaced; anything else matches by product id, then name.
function resolveProtocolProduct(protocolProducts, substitution, product) {
  return substitution?.originalProductId
    ? protocolProducts.find((row) => String(row.product_id || '') === String(substitution.originalProductId)) || null
    : matchProtocolProduct(protocolProducts, product);
}

// First finite, non-zero number among the candidates; null when none. The
// completion payload is spread from the client, so a value may arrive under
// its camel or snake name.
function firstPositiveNumber(...values) {
  for (const value of values) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

// The completion payload is spread from the client: a carrier alias is only
// forwarded when it is a finite positive number the column can hold —
// carrier_gal_per_1000 is numeric(6,3), total_carrier_gal numeric(10,3). An
// out-of-range value is omitted rather than rolling the closeout back as a
// 500 or persisting a negative measurement (Codex #4113 P2).
const CARRIER_GAL_PER_1000_MAX = 999.999;
const TOTAL_CARRIER_GAL_MAX = 9999999.999;
function boundedPositive(max, ...values) {
  for (const value of values) {
    const n = firstPositiveNumber(value);
    if (n != null && n <= max) return n;
  }
  return null;
}

// A visit is attributed to a protocol only when the plan carries a structured
// protocol with a window. Without the gate, an unattributed visit leaves no
// row at all (legacy WaveGuard-only behaviour); with it, the visit is
// recorded with attribution "none" rather than an invented residential plan.
function resolveAttribution(plan, allLawn) {
  const structured = plan?.protocol?.structured || null;
  const window = structured?.window || null;
  const attributed = Boolean(structured && window);
  if (!attributed && !allLawn) return null;
  // `bermudaStep`: the plan carries the bermuda removal step, so its staged rows are planned work.
  // `bermudaStepMonth`: the appointment month the plan read the step from (it can differ from the
  // assigned window's when the visit was rescheduled).
  return { structured, window, attributed, bermudaStep: plan?.bermudaRemoval?.active === true, bermudaStepMonth: plan?.bermudaRemoval?.month || null, roundStep: plan?.roundStep || null };
}

// The protocol rows the completion attributes to: protocol → window →
// window products. Each lookup depends on the previous one resolving; any
// read failure degrades to "no row" rather than failing the closeout.
// Each read runs under its own savepoint: a bare `.catch()` on the
// completion transaction would return the fallback while PostgreSQL left
// the transaction aborted, and the completion upsert that follows would
// fail with 25P02 and roll back the closeout — or its whole packet
// (Codex #4113 P2). Outside a transaction failSoftRead is a plain read.
// The bermuda removal step's staged rows for a visit whose plan carries the step: the rows of the
// APPOINTMENT month's window of the same protocol (the plan's own source, lawn-bermuda-removal.js
// openPlanStep), which is the assigned window unless the visit was rescheduled across months.
const STEP_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
async function loadBermudaStepRows(trx, protocolId, assignedWindowId, stepMonth) {
  const month = STEP_MONTHS.indexOf(stepMonth) + 1;
  return failSoftRead(trx, (k) => {
    const query = k('lawn_protocol_products as lpp')
      .leftJoin('products_catalog as pc', 'lpp.product_id', 'pc.id')
      .whereRaw("lpp.gates->>'bermudaRemoval' = 'true'");
    if (month > 0) {
      query.whereIn('lpp.lawn_protocol_window_id', k('lawn_protocol_windows').where({ lawn_protocol_id: protocolId, month }).select('id'));
    } else {
      query.where({ lawn_protocol_window_id: assignedWindowId });
    }
    return query.select('lpp.*', 'pc.name as catalog_product_name');
  }, []);
}

// The rows a rounds visit's plan read: the round window's program rows with the real-date window's weed and spot rows in place of its own.
async function roundWindowProducts(trx, protocolId, windowRow, programProducts, roundStep) {
  const { getLawnProtocolById, withRoundSpotRows } = require('./lawn-protocol-operating-layer');
  const protocol = await getLawnProtocolById(trx, protocolId);
  if (!protocol) return programProducts;
  return (await withRoundSpotRows(trx, protocol, windowRow, programProducts, { roundStep, realMonth: roundStep.realMonth, strict: false, includeBermudaRemoval: false })).rows;
}

async function loadProtocolRows(trx, { structured, window, attributed, bermudaStep = false, bermudaStepMonth = null, roundStep = null }) {
  if (!attributed) return { protocolRow: null, windowRow: null, protocolProducts: [] };
  const protocolRow = await failSoftRead(trx, (k) => k('lawn_protocols')
    .where({ protocol_key: structured.protocolKey, version: structured.version })
    .first('id'), null);
  const windowRow = protocolRow?.id
    ? await failSoftRead(trx, (k) => k('lawn_protocol_windows')
      .where({ lawn_protocol_id: protocolRow.id, window_key: window.key })
      .first('id'), null)
    : null;
  // The window's own rows never include the bermuda removal rows: those are planned work only on
  // a visit whose plan carries the step, and then they come from the appointment month's window
  // (loadBermudaStepRows). On any other visit (gate off, an unflagged lawn) Recognition or
  // Fusilade II recorded by hand is off-protocol.
  const programProducts = windowRow?.id
    ? await failSoftRead(trx, (k) => require('./lawn-bermuda-removal').withoutBermudaRemovalRows(k('lawn_protocol_products as lpp')
      .leftJoin('products_catalog as pc', 'lpp.product_id', 'pc.id')
      .where({ lawn_protocol_window_id: windowRow.id }), 'lpp')
      .select('lpp.*', 'pc.name as catalog_product_name'), [])
    : [];
  // A 9x rounds visit: the plan read the round step window's program rows with the weed and spot rows of the REAL date's window, so the
  // completion resolves that same set, through the same merge (lawn-protocol-operating-layer withRoundSpotRows). Any other visit: the
  // window's own rows.
  const windowProducts = roundStep && windowRow?.id
    ? await roundWindowProducts(trx, protocolRow.id, windowRow, programProducts, roundStep)
    : programProducts;
  const stepProducts = bermudaStep && windowRow?.id
    ? await loadBermudaStepRows(trx, protocolRow.id, windowRow.id, bermudaStepMonth)
    : [];
  return { protocolRow, windowRow, protocolProducts: require('./lawn-bermuda-removal').withStepProducts(windowProducts, stepProducts) };
}

// The completion screen no longer submits a protocol checklist (read-only
// protocol redesign). When none was provided, record an explicitly empty
// checklist with no missing tasks — normalizeChecklist would otherwise
// backfill every required task as incomplete, and Command Center's
// missingRequired30d would count every closeout as non-compliant.
function resolveChecklist(completionInput, requiredTasks) {
  const provided = Boolean(completionInput?.checklist || completionInput?.tasks);
  const checklist = provided ? normalizeChecklist(completionInput, requiredTasks) : [];
  return { provided, checklist, missingTasks: provided ? missingRequiredTasks(checklist, requiredTasks) : [] };
}

// The visit-level treated area is the technician's actual. Under the
// all-lawn ledger an explicitly missing area stays NULL — the planned turf
// area is never substituted for it (scope 2026-09-06). Legacy keeps the
// plan fallback so the WaveGuard-only rows are unchanged while dark.
// Under the ledger gate the plan's carrier is an actual only when it belongs
// to the visit's own verified rig assignment: the planner may otherwise carry
// a globally inferred tank or the protocol window's default, which
// resolveEquipment already refuses to record as equipment used. Recording
// that number would invent gallons the estimate actuals and customer reports
// then treat as observed (Codex #4113 P2). Legacy WaveGuard rows are unchanged.
function planCarrierUsable(plan, allLawn, calibrationCleared) {
  if (!allLawn) return true;
  return !calibrationCleared && !plan?.equipmentCalibration?.inferred && Boolean(plan?.mixCalculator?.equipmentSystemId);
}

function resolveTreatedArea(completionInput, plan, allLawn, calibrationCleared = false) {
  // Legacy payloads carried the snake-case alias; the writer keeps accepting
  // it while dark. Under the gate the handler passes the validated camelCase
  // field only, so a raw alias cannot bypass that validation (pre-push audit P1).
  const enteredSqft = firstPositiveNumber(completionInput.treatedSqft, allLawn ? undefined : completionInput.treated_sqft);
  const treatedSqft = enteredSqft || (allLawn ? null : firstPositiveNumber(plan?.mixCalculator?.lawnSqft));
  const source = enteredSqft ? 'visit' : (treatedSqft ? 'plan' : 'missing');
  const carrier = boundedPositive(
    CARRIER_GAL_PER_1000_MAX,
    completionInput.carrierGalPer1000,
    completionInput.carrier_gal_per_1000,
    planCarrierUsable(plan, allLawn, calibrationCleared) ? plan?.mixCalculator?.carrierGalPer1000 : null,
  );
  const totalCarrier = boundedPositive(TOTAL_CARRIER_GAL_MAX, completionInput.totalCarrierGal, completionInput.total_carrier_gal)
    || (treatedSqft && carrier ? boundedPositive(TOTAL_CARRIER_GAL_MAX, Number(((treatedSqft / 1000) * carrier).toFixed(3))) : null);
  return { treatedSqft, source, carrier, totalCarrier };
}

// calibrationCleared means the tech completed without field-verified
// equipment (calibration advisory bypass) — record "none" rather than
// falling back to the stale assigned system carried on the plan. An
// inferred rig (the engine's pick, not the visit's) is mix math only:
// it is never recorded as equipment used (Codex #4124 r2 P1).
function resolveEquipment({ plan, equipmentSystemId, calibrationId, calibrationCleared }) {
  const planUsable = !calibrationCleared && !plan?.equipmentCalibration?.inferred;
  return {
    equipmentSystemId: equipmentSystemId || (planUsable ? plan?.mixCalculator?.equipmentSystemId : null) || null,
    calibrationId: calibrationId || (planUsable ? plan?.equipmentCalibration?.selected?.id : null) || null,
  };
}

// Approved substitutions on the plan, keyed by the substitute's catalog id
// so an applied or skipped substitute maps back to the protocol row of the
// product it replaced.
// `visitSubstitutions`: substitutions the visit itself made that the plan does not carry, in the same shape (the
// new-sod bag swap, lawn-sod-sheet.js sodSwapSubstitutions). A substitute the plan already names keeps the plan's.
function resolveSubstitutions(plan, visitSubstitutions = []) {
  const planned = (plan?.mixCalculator?.items || [])
    .map((item) => item?.substitution)
    .filter(Boolean);
  const plannedIds = new Set(planned.map((sub) => String(sub.substituteProductId || '')));
  const substitutions = [
    ...planned,
    ...(plan ? visitSubstitutions : []).filter((sub) => sub?.substituteProductId && !plannedIds.has(String(sub.substituteProductId))),
  ];
  const bySubstituteProductId = new Map(
    substitutions
      .filter((sub) => sub.substituteProductId)
      .map((sub) => [String(sub.substituteProductId), sub]),
  );
  return { substitutions, bySubstituteProductId };
}

// Skipped rows are part of the all-lawn ledger: with the gate off the
// legacy WaveGuard writer must stay byte-identical even though Complete
// Service (defaults gates on) now submits removed defaults. A skipped row
// is only ever a default THIS visit's plan selected — the same rows the
// closeout prefilled (selected `defaultInPlan` items, an approved
// substitute standing in for one included) — never a premium, optional or
// unselected conditional product of the window. A default the form showed
// from a plan that changed before submit, an id retired meanwhile, or a
// crafted id stays on the completion's metadata (`unlisted`) and never
// becomes a `skipped` actual that Command Center would count.
function partitionSkippedProducts(completionInput, plan, structured, allLawn) {
  if (!allLawn) return { skipped: [], unlisted: [] };
  const structuredProducts = structured?.products || [];
  // `productSwapIn` (GATE_LAWN_DEC_LARGE_PATCH_K): the plan swapped this bag in for the window's default, so it is the visit's default.
  const isVisitDefault = (item) => item?.selected === true
    && (structuredProducts.find((row) => row.productId === (item.substitution?.originalProductId || item.product?.id))?.defaultInPlan || item.productSwapIn === true);
  const visitDefaultIds = new Set((plan?.mixCalculator?.items || [])
    .filter(isVisitDefault)
    .map((item) => String(item.product?.id || ''))
    .filter(Boolean));
  const submitted = normalizeSkippedProducts(completionInput.skippedProducts);
  return {
    skipped: submitted.filter((row) => visitDefaultIds.has(String(row.productId))),
    unlisted: submitted
      .filter((row) => !visitDefaultIds.has(String(row.productId)))
      .map(({ productId, productName }) => ({ productId, productName })),
  };
}

// A skipped default lands in the foreign-keyed product_id column. The plan
// was built before this transaction: a catalog row deleted in between still
// sits in the plan's defaults, and inserting its id would roll the whole
// closeout back as a 500. Ids the catalog no longer resolves stay on the
// completion's metadata as unlisted (Codex #4113 P2).
async function revalidateSkippedProducts(trx, skips) {
  if (!skips.skipped.length) return skips;
  const ids = skips.skipped.map((row) => String(row.productId));
  // FOR SHARE: the accepted rows stay locked through the skipped-actual
  // inserts, so a catalog delete racing this transaction blocks instead of
  // winning the FK race after the check (Codex #4113 P2).
  // The locked row also supplies the name: a skipped actual's product_name
  // is the catalog's, never the request's, so an older or crafted client
  // cannot label a real product_id as an unrelated product (Codex #4113 P2).
  // The submitted name is kept for the audit metadata when it differs.
  const known = new Map((await trx('products_catalog').whereIn('id', ids).forShare().select('id', 'name')).map((row) => [String(row.id), String(row.name || '').trim()]));
  const retired = skips.skipped.filter((row) => !known.has(String(row.productId)));
  return {
    skipped: skips.skipped.filter((row) => known.has(String(row.productId))).map((row) => {
      const catalogName = known.get(String(row.productId));
      if (!catalogName || catalogName === row.productName) return row;
      return { ...row, productName: catalogName, submittedProductName: row.productName };
    }),
    unlisted: [...skips.unlisted, ...retired.map(({ productId, productName }) => ({ productId, productName }))],
  };
}

// actual_rate_per_1000 is a per-1,000 sq ft number — a per-basis recorded
// rate must not land in it verbatim (codex P2/P1, PR #3419): an /acre rate
// converts EXACTLY (1 acre = 43.56 k sq ft) with its unit rebased; any
// other per-basis unit (g/spot, fl_oz/gal, …) has no honest per-1,000
// representation and stores NULL here. The technician-recorded value+unit
// stay authoritative on the service_products row and are preserved in
// metadata.
function rebaseRatePer1000(serviceProduct) {
  const recordedRate = Number(serviceProduct.application_rate);
  const recordedRateUnit = String(serviceProduct.rate_unit || '').trim();
  if (Number.isFinite(recordedRate) && /\/acre$/i.test(recordedRateUnit)) {
    return { rate: Number((recordedRate / 43.56).toFixed(4)), unit: recordedRateUnit.slice(0, recordedRateUnit.indexOf('/')) };
  }
  if (recordedRateUnit.includes('/') && !/\/1000sf$/i.test(recordedRateUnit)) {
    return { rate: null, unit: null };
  }
  return { rate: serviceProduct.application_rate || null, unit: serviceProduct.rate_unit || null };
}

// Every actual / completion column that is absent, empty or zero is stored
// as NULL (never undefined, which knex would bind as DEFAULT).
function nullDefaults(row) {
  return Object.fromEntries(Object.entries(row).map(([column, value]) => [column, value || null]));
}

// The rate the visit's own plan gave a product, which a cut or a cap for the day can move off the protocol's rate.
function planRateOf(plan, productId) {
  // A spot treatment has no mix; its rate is under `spot`.
  const rated = (plan?.mixCalculator?.items || []).filter((item) => String(item?.product?.id || '') === String(productId || ''))
    .map(({ selected, mix, spot }) => ({ selected, ...(mix || spot) })).filter(({ ratePer1000 }) => Number(ratePer1000) > 0);
  const planned = rated.find(({ selected }) => selected) || rated[0];
  return planned ? { rate: planned.ratePer1000, unit: planned.rateUnit } : null;
}

function areaKnown({ product_id: id, area_value: value }, estimated, entered) {
  const key = String(id).toLowerCase();
  if (estimated.has(key)) return { areaEstimated: true };
  return value == null && entered.has(key) ? { areaUnknown: true } : null;
}

function appliedActualMetadata(serviceProduct, substitution, planRate, area) {
  return {
    planRate,
    // Square feet worked out from its amount, or not known at all, say nothing of the rate it went down at.
    ...area,
    applicationMethod: serviceProduct.application_method || null,
    substitution: substitution || null,
    recordedRate: serviceProduct.application_rate || null,
    recordedRateUnit: serviceProduct.rate_unit || null,
    // The product's OWN treated area and zones (spot treatment across
    // three zones must not read as a whole-lawn broadcast). Copied from
    // the service_products row so the ledger stands alone.
    areaValue: serviceProduct.area_value == null ? null : Number(serviceProduct.area_value),
    areaUnit: serviceProduct.area_unit || null,
    applicationArea: serviceProduct.application_area || null,
    zoneIds: Array.isArray(serviceProduct.zone_ids) ? serviceProduct.zone_ids : [],
  };
}

function buildAppliedActual({ completionId, serviceProduct, substitution, protocolProduct, attributed, plan, area }) {
  const actual = rebaseRatePer1000(serviceProduct);
  const protocol = protocolProduct || {};
  // off_protocol means the visit HAD a protocol and this product was not on
  // it; a visit with no protocol at all records a plain application.
  let status = 'applied';
  if (substitution) status = 'substituted_applied';
  else if (attributed && !protocolProduct) status = 'off_protocol_applied';
  return nullDefaults({
    lawn_protocol_service_completion_id: completionId,
    service_product_id: serviceProduct.id,
    protocol_product_id: protocol.id,
    product_id: serviceProduct.product_id || protocol.product_id,
    product_name: serviceProduct.product_name || protocol.catalog_product_name || protocol.product_name || 'Applied product',
    role: protocol.role,
    status,
    planned_rate_per_1000: protocol.rate_per_1000,
    planned_rate_unit: protocol.rate_unit,
    actual_rate_per_1000: actual.rate,
    actual_rate_unit: actual.unit,
    actual_amount: serviceProduct.total_amount,
    actual_amount_unit: serviceProduct.amount_unit,
    metadata: JSON.stringify(appliedActualMetadata(serviceProduct, substitution, attributed ? planRateOf(plan, serviceProduct.product_id) : null, area)),
  });
}

// A removed default may be an approved substitute: the closeout knows the
// substitute catalog id, the protocol row holds the original. Resolving
// through the plan's substitution map keeps the skipped row's protocol
// identity, role, planned rate and substitution relationship.
function buildSkippedActual({ completionId, skipped, substitution, protocolProduct }) {
  const protocol = protocolProduct || {};
  return nullDefaults({
    lawn_protocol_service_completion_id: completionId,
    protocol_product_id: protocol.id,
    product_id: skipped.productId,
    product_name: skipped.productName,
    role: protocol.role,
    status: 'skipped',
    planned_rate_per_1000: protocol.rate_per_1000,
    planned_rate_unit: protocol.rate_unit,
    skip_reason: skipped.reason,
    metadata: JSON.stringify({
      source: 'tech_closeout', reasonSupplied: skipped.reasonSupplied, substitution: substitution || null,
      ...(skipped.submittedProductName ? { submittedProductName: skipped.submittedProductName } : {}),
    }),
  });
}

function completionMetadata({ window, attributed, completionInput, area, checklistProvided, substitutions, skips }) {
  return {
    source: 'dispatch_completion',
    // 'protocol' = a structured window attributed the visit; 'none' = the
    // visit was recorded without a lawn plan (one-time / commercial / no
    // assignment). Never a guessed residential protocol.
    attribution: attributed ? 'protocol' : 'none',
    treatedSqftSource: area.source,
    incompleteVisit: completionInput.incompleteVisit === true,
    // Distinguishes "no checklist collected" (read-only protocol flow)
    // from "checklist collected with nothing missing" for audits.
    checklistCollected: checklistProvided,
    customerNoteTemplates: window.customerNoteTemplates || [],
    serviceReportContext: window.serviceReportContext || {},
    assessmentBridge: window.assessmentBridge || {},
    substitutions,
    unlistedSkippedProducts: skips.unlisted,
    inventoryDeductions: Array.isArray(completionInput.inventoryDeductions)
      ? completionInput.inventoryDeductions
      : [],
  };
}

function buildCompletionRow({
  calibrationCleared = false,
  service, serviceRecord, plan, completionInput, serviceDate, allLawn,
  attribution: { attributed }, structured, window, rows, equipment, substitutions, skips,
}) {
  const requiredTasks = window.requiredTasks || [];
  const { provided: checklistProvided, checklist, missingTasks } = resolveChecklist(completionInput, requiredTasks);
  const area = resolveTreatedArea(completionInput, plan, allLawn, calibrationCleared);
  const watchItems = Array.isArray(completionInput.watchItems)
    ? completionInput.watchItems
    : requiredTasks.map((task) => String(task).replace(/_/g, ' '));
  return nullDefaults({
    service_record_id: serviceRecord.id,
    scheduled_service_id: service.id || serviceRecord.scheduled_service_id,
    customer_id: service.customer_id || serviceRecord.customer_id,
    // Frozen service property (migration 20260907000110 ships in this PR).
    // An older unstamped visit (null property_id) can still be proven
    // through the plan's history scope (the sole saved property); that
    // property governed the protocol, so it is the one frozen here rather
    // than null — otherwise the row loses its property and the
    // property-reference preservation cannot see it (Codex #4113 P2).
    property_id: service.property_id || plan?.propertyGate?.addressProof?.propertyId || null,
    lawn_protocol_id: rows.protocolRow?.id,
    lawn_protocol_window_id: rows.windowRow?.id,
    protocol_key: structured.protocolKey,
    protocol_version: structured.version,
    window_key: window.key,
    window_title: window.title,
    equipment_system_id: equipment.equipmentSystemId,
    calibration_id: equipment.calibrationId,
    treated_sqft: area.treatedSqft,
    carrier_gal_per_1000: area.carrier,
    total_carrier_gal: area.totalCarrier,
    checklist: JSON.stringify(checklist),
    required_tasks: JSON.stringify(requiredTasks),
    missing_required_tasks: JSON.stringify(missingTasks),
    // No protocol window → no protocol-derived response window or watch
    // items; the columns stay at their empty defaults instead of a generic
    // promise.
    expected_response: JSON.stringify(attributed ? summarizeExpectedResponse(window, completionInput) : {}),
    watch_items: JSON.stringify(watchItems),
    recheck_due_date: defaultRecheckDueDate(window, completionInput, serviceDate),
    metadata: JSON.stringify(completionMetadata({
      window, attributed, completionInput, area, checklistProvided, substitutions, skips,
    })),
  });
}

// When a visit logs Quali-Pro Strobe Pro SC (EPA 53883-418) on a protocol window that stages liquid
// Headway Fungicide (EPA 100-1216), map the actual row back to the staged Headway protocol row while
// keeping Strobe Pro SC's own product_id and EPA registration on the ledger (owner 2026-12-18).
function approvedGenericSubstitutions(protocolProducts = [], serviceProducts = [], existingBySubId = new Map()) {
  const headwayRow = (protocolProducts || []).find((row) => isHeadwayLiquidProduct(row));
  if (!headwayRow?.product_id) return [];
  const extra = [];
  for (const sp of serviceProducts || []) {
    const subId = String(sp?.product_id || '');
    if (!subId || existingBySubId.has(subId) || !isStrobeProLiquidProduct(sp)) continue;
    extra.push({
      originalProductId: headwayRow.product_id,
      originalProductName: headwayRow.product_name,
      substituteProductId: sp.product_id,
      substituteProductName: sp.product_name || 'Quali-Pro Strobe Pro SC',
      reason: 'Approved one-jug backpack generic substitute for Headway Fungicide (EPA 53883-418)',
      source: 'approved_generic',
    });
  }
  return extra;
}

function resolveSubstitutionsWithGenerics(plan, visitSubstitutions, { attributed, protocolProducts, serviceProducts }) {
  const baseSubs = resolveSubstitutions(attributed ? plan : null, visitSubstitutions);
  const genericSubs = attributed ? approvedGenericSubstitutions(protocolProducts, serviceProducts, baseSubs.bySubstituteProductId) : [];
  return {
    substitutions: [...baseSubs.substitutions, ...genericSubs],
    bySubstituteProductId: new Map([
      ...baseSubs.bySubstituteProductId.entries(),
      ...genericSubs.map((sub) => [String(sub.substituteProductId), sub]),
    ]),
  };
}

async function recordLawnProtocolCompletion(trx, {
  service,
  serviceRecord,
  plan,
  serviceProducts = [],
  visitSubstitutions = [],
  completionInput = {},
  equipmentSystemId = null,
  calibrationId = null,
  calibrationCleared = false,
  serviceDate = new Date(),
} = {}) {
  if (!serviceRecord?.id) return null;
  const allLawn = lawnActualsLedgerEnabled();
  const attribution = resolveAttribution(plan, allLawn);
  if (!attribution) return null;

  const rows = await loadProtocolRows(trx, attribution);
  const equipment = resolveEquipment({ plan, equipmentSystemId, calibrationId, calibrationCleared });
  // A plan whose protocol attribution is withheld contributes no
  // substitution labels either: an applied product that happens to be the
  // calendar plan's substitute is a plain application on a visit with no
  // applicable protocol, never an approved protocol substitution (Codex #4113).
  const { substitutions, bySubstituteProductId } = resolveSubstitutionsWithGenerics(plan, visitSubstitutions, {
    attributed: attribution.attributed,
    protocolProducts: rows.protocolProducts,
    serviceProducts,
  });
  // A product the visit applied is not a skipped default, whatever the client
  // submitted: an applied and a skipped row for one product would inflate
  // Command Center's skip counts (pre-push audit P1).
  // Compared by protocol identity, not catalog id: default A applied while its
  // approved substitute B is submitted as skipped (or the reverse) is one
  // protocol product, and both rows would resolve to A's protocol row
  // (Codex #4113 P2).
  const protocolIdentity = (productId) => String(bySubstituteProductId.get(String(productId || ''))?.originalProductId || productId || '');
  const appliedIdentities = new Set(serviceProducts.map((row) => protocolIdentity(row.product_id)));
  const partitioned = partitionSkippedProducts(completionInput, plan, attribution.structured, allLawn);
  const skips = await revalidateSkippedProducts(trx, {
    skipped: partitioned.skipped.filter((row) => !appliedIdentities.has(protocolIdentity(row.productId))),
    unlisted: partitioned.unlisted.filter((row) => !appliedIdentities.has(protocolIdentity(row.productId))),
  });

  const [completion] = await trx('lawn_protocol_service_completions')
    .insert(buildCompletionRow({
      service: service || {}, serviceRecord, plan, completionInput, serviceDate, allLawn, calibrationCleared,
      attribution, structured: attribution.structured || {}, window: attribution.window || {},
      rows, equipment, substitutions, skips,
    }))
    .onConflict('service_record_id')
    .merge()
    .returning('*');

  // The completion row upserts on service_record_id; its actual rows must be
  // just as idempotent, or a durable-completion resume / retry doubles every
  // applied and skipped product. Same trx as the completion, so a failure
  // after the delete rolls the old rows back with it.
  await trx('lawn_protocol_product_actuals').where({ lawn_protocol_service_completion_id: completion.id }).del();

  const matchRows = rowsInMatchingOrder(rows.protocolProducts, serviceProducts);
  const [estimated, entered] = [estimatedAreaIds, enteredIds].map((idsOf) => idsOf(serviceRecord.structured_notes));
  for (const serviceProduct of serviceProducts) {
    const substitution = bySubstituteProductId.get(String(serviceProduct.product_id)) || null;
    const protocolProduct = resolveProtocolProduct(matchRows, substitution, serviceProduct);
    await trx('lawn_protocol_product_actuals').insert(buildAppliedActual({
      completionId: completion.id, serviceProduct, substitution, protocolProduct, attributed: attribution.attributed, plan,
      area: areaKnown(serviceProduct, estimated, entered),
    }));
  }

  for (const skipped of skips.skipped) {
    const substitution = bySubstituteProductId.get(String(skipped.productId)) || null;
    const protocolProduct = resolveProtocolProduct(matchRows, substitution, skipped);
    await trx('lawn_protocol_product_actuals').insert(buildSkippedActual({
      completionId: completion.id, skipped, substitution, protocolProduct,
    }));
  }

  return completion;
}

// The program rows a finished visit's late products are matched to (loadProtocolRows): its window's, without the bermuda removal rows, and
// on a 9x rounds visit with the weed and spot rows of the month it was done in.
async function windowProductRows(trx, completion, serviceRecord) {
  const windowId = completion.lawn_protocol_window_id;
  if (!windowId) return [];
  const rows = await require('./lawn-bermuda-removal').withoutBermudaRemovalRows(trx('lawn_protocol_products as lpp')
    .leftJoin('products_catalog as pc', 'lpp.product_id', 'pc.id').where({ lawn_protocol_window_id: windowId }), 'lpp').select('lpp.*', 'pc.name as catalog_product_name');
  const visit = await trx('scheduled_services').where({ id: serviceRecord.scheduled_service_id }).first('recurring_pattern');
  const day = require('../utils/date-only').dateOnlyString(serviceRecord.service_date);
  const step = require('./lawn-rounds').roundStepForVisit({ ...visit, scheduled_date: day });
  return step ? roundWindowProducts(trx, completion.lawn_protocol_id, { id: windowId }, rows, { ...step, realMonth: Number(day.slice(5, 7)) }) : rows;
}

/** Lawn products taken off after a visit was finished (visit-late-products.js), read before their lines are deleted. */
async function dropLateProductActuals(trx, { serviceRecord, removedIds }) {
  const completion = await trx('lawn_protocol_service_completions').where({ service_record_id: serviceRecord.id }).first('id');
  if (!completion) return;
  const rows = () => trx('lawn_protocol_product_actuals').where({ lawn_protocol_service_completion_id: completion.id });
  // One of the window's defaults taken off was left out, unless another row still answers for it. Any other product was never due.
  const gone = await rows().whereIn('service_product_id', removedIds).whereNotNull('protocol_product_id').select('id', 'protocol_product_id');
  const due = new Set(await trx('lawn_protocol_products').whereIn('id', gone.map((row) => row.protocol_product_id)).where({ default_in_plan: true }).pluck('id'));
  const others = await rows().where((q) => q.whereNull('service_product_id').orWhereNotIn('service_product_id', removedIds)).whereNotNull('protocol_product_id').pluck('protocol_product_id');
  for (const id of others) due.delete(id);
  const left = [...due].map((id) => gone.find((row) => row.protocol_product_id === id).id);
  await rows().whereIn('id', left).update({
    service_product_id: null, status: 'skipped', skip_reason: 'Taken off after the visit', updated_at: new Date(),
    actual_rate_per_1000: null, actual_rate_unit: null, actual_amount: null, actual_amount_unit: null,
  });
  await rows().whereIn('service_product_id', removedIds).del();
}

/**
 * Products added or corrected after a lawn visit was finished: only their own rows change, so what the completion
 * attributed to the protocol stands. A visit the completion wrote no protocol row for gets none here either.
 */
async function syncLateProductActuals(trx, { serviceRecord, saved }) {
  const completion = await trx('lawn_protocol_service_completions').where({ service_record_id: serviceRecord.id }).first('id', 'lawn_protocol_id', 'lawn_protocol_window_id', 'metadata');
  if (!completion) return;
  const rows = () => trx('lawn_protocol_product_actuals').where({ lawn_protocol_service_completion_id: completion.id });
  const windowId = completion.lawn_protocol_window_id;
  const planned = rowsInMatchingOrder(await windowProductRows(trx, completion, serviceRecord), saved);
  // The substitutes approved for the visit, as the completion recorded them.
  const approved = parseJson(completion.metadata, {}).substitutions || [];
  const { bySubstituteProductId } = resolveSubstitutionsWithGenerics({}, approved, { attributed: !!windowId, protocolProducts: planned, serviceProducts: saved });
  const [estimated, entered] = [estimatedAreaIds, enteredIds].map((idsOf) => idsOf(serviceRecord.structured_notes));
  for (const serviceProduct of saved) {
    const substitution = bySubstituteProductId.get(String(serviceProduct.product_id)) || null;
    const protocolProduct = resolveProtocolProduct(planned, substitution, serviceProduct);
    const actual = buildAppliedActual({
      completionId: completion.id, serviceProduct, substitution, protocolProduct, attributed: !!windowId, area: areaKnown(serviceProduct, estimated, entered),
    });
    // A product the closeout recorded as left out went down after all: its own row says so, with the plan it had.
    const existing = await rows().where({ service_product_id: serviceProduct.id }).first()
      || await rows().where({ status: 'skipped' }).whereNull('service_product_id').where((q) => (protocolProduct
        ? q.where({ product_id: serviceProduct.product_id }).orWhere({ protocol_product_id: protocolProduct.id }) : q.where({ product_id: serviceProduct.product_id }))).first();
    if (!existing) { await trx('lawn_protocol_product_actuals').insert(actual); continue; }
    // Which protocol product it answers for stays; how it went down is read again from the line.
    const { areaEstimated: _estimated, areaUnknown: _unknown, reasonSupplied: _reason, substitution: before, ...kept } = parseJson(existing.metadata, {});
    const { planRate: _plan, substitution: now, ...line } = parseJson(actual.metadata, {});
    // What another product stood in for is not this one's.
    const replaces = now || (existing.product_id === serviceProduct.product_id && before);
    await trx('lawn_protocol_product_actuals').where({ id: existing.id }).update({
      ...(existing.status === 'skipped' ? { service_product_id: serviceProduct.id, status: replaces ? 'substituted_applied' : 'applied', skip_reason: null, product_id: actual.product_id, product_name: actual.product_name } : {}),
      actual_rate_per_1000: actual.actual_rate_per_1000,
      actual_rate_unit: actual.actual_rate_unit,
      actual_amount: actual.actual_amount,
      actual_amount_unit: actual.actual_amount_unit,
      metadata: JSON.stringify({ ...kept, ...line, ...(replaces ? { substitution: replaces } : {}) }),
      updated_at: new Date(),
    });
  }
}

function normalizeCompletionForStructuredNotes(completion) {
  if (!completion) return null;
  return {
    id: completion.id,
    protocolKey: completion.protocol_key,
    protocolVersion: completion.protocol_version,
    windowKey: completion.window_key,
    windowTitle: completion.window_title,
    missingRequiredTasks: parseJson(completion.missing_required_tasks, []),
    recheckDueDate: completion.recheck_due_date || null,
  };
}

module.exports = {
  rowsInMatchingOrder,
  lawnActualsLedgerEnabled,
  loadProtocolRows,
  recordLawnProtocolCompletion,
  syncLateProductActuals,
  dropLateProductActuals,
  normalizeChecklist,
  missingRequiredTasks,
  normalizeCompletionForStructuredNotes,
  partitionSkippedProducts,
  summarizeExpectedResponse,
};
