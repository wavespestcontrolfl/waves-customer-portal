const db = require('../models/db');
const { savepointRead } = require('../utils/savepoint-read');
const { etParts } = require('../utils/datetime-et');
const { isDeepStrictEqual } = require('node:util');
const featureGates = require('../config/feature-gates');
const { activeProtocolProducts } = require('./lawn-protocol-retired');
const { LAWN_V13_VERSION, BAHIA_TRACK, plannedLawnTrack, isAsNeededRow } = require('./lawn-program');
const { roundSpotMonth } = require('./lawn-rounds');

// The checked-in field reference and plan matcher are released with protocol
// product/rate/gate changes. Portal publication may update DB-owned SOP and
// closeout fields, but must never activate a divergent treatment definition.
async function protocolTreatmentSnapshot(knex, protocolId) {
  const windows = await knex('lawn_protocol_windows')
    .where({ lawn_protocol_id: protocolId })
    .select('window_key', 'month', 'title', 'visit_type', 'goal', 'default_carrier_gal_per_1000', 'production_mode', 'main_tank', 'spot_work', 'conditional_triggers')
    .orderBy('window_key');
  const products = await knex('lawn_protocol_products as p')
    .join('lawn_protocol_windows as w', 'p.lawn_protocol_window_id', 'w.id')
    .where('w.lawn_protocol_id', protocolId)
    .select('w.window_key', 'p.product_id', 'p.product_name', 'p.role', 'p.application_mode', 'p.rate_per_1000', 'p.rate_unit', 'p.carrier_gal_per_1000', 'p.default_in_plan', 'p.gates', 'p.annual_counter', 'p.mixing', 'p.sort_order')
    .orderBy('w.window_key').orderBy('p.sort_order').orderBy('p.product_name').orderBy('p.product_id').orderBy('p.role');
  const gates = await knex('lawn_protocol_gates')
    .where({ lawn_protocol_id: protocolId })
    .select('gate_key', 'gate_type', 'severity', 'title', 'rule_text', 'logic')
    .orderBy('gate_key');
  return { windows, products, gates };
}

async function protocolReferenceSyncIssues(knex, protocol) {
  if (protocol.status !== 'draft') return [];
  const active = await knex('lawn_protocols')
    .where({ protocol_key: protocol.protocol_key, status: 'active' }).first();
  if (!active) return [{ severity: 'block', code: 'reference_baseline_missing', message: 'The active protocol is unavailable. Publication requires its reviewed treatment baseline.', metadata: {} }];
  const [baseline, proposed] = await Promise.all([
    protocolTreatmentSnapshot(knex, active.id), protocolTreatmentSnapshot(knex, protocol.id),
  ]);
  return Object.keys(baseline).filter((section) => !isDeepStrictEqual(baseline[section], proposed[section])).map((section) => {
    const fields = new Set();
    const rows = [...baseline[section], ...proposed[section]];
    for (const field of new Set(rows.flatMap((row) => Object.keys(row)))) {
      if (!isDeepStrictEqual(baseline[section].map((row) => row[field]), proposed[section].map((row) => row[field]))) fields.add(field);
    }
    return {
      severity: 'block', code: 'reference_sync_required',
      message: `Treatment ${section} changed (${[...fields].join(', ')}). Update the field reference, protocol data and catalog together in a reviewed release before publishing this draft. SOP links and closeout tasks can be published here.`,
      metadata: { section, changedFields: [...fields], activeProtocolId: active.id },
    };
  });
}

async function lockDraftProtocol(knex, protocolId) {
  const protocol = await knex('lawn_protocols').where({ id: protocolId }).forUpdate().first();
  if (protocol?.status !== 'draft') {
    const error = new Error('This protocol is no longer an editable draft. Reload before making changes.');
    error.statusCode = 409;
    error.isOperational = true;
    throw error;
  }
  return protocol;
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

function normalizeRowJson(row, fields) {
  if (!row) return null;
  const out = { ...row };
  for (const [field, fallback] of Object.entries(fields)) {
    out[field] = parseJson(out[field], fallback);
  }
  return out;
}

function normalizeProtocol(row) {
  return normalizeRowJson(row, {
    default_carriers: {},
    production_rules: {},
    required_profile_fields: [],
    source_refs: [],
  });
}

function normalizeWindow(row) {
  return normalizeRowJson(row, {
    main_tank: {},
    spot_work: [],
    required_tasks: [],
    conditional_triggers: [],
    customer_note_templates: [],
    service_report_context: {},
    assessment_bridge: {},
    inventory_bridge: {},
    wiki_refs: [],
  });
}

function normalizeProduct(row) {
  return normalizeRowJson(row, {
    gates: {},
    annual_counter: {},
    mixing: {},
    report_copy: {},
  });
}

function normalizeGate(row) {
  return normalizeRowJson(row, {
    logic: {},
    wiki_refs: [],
  });
}

// strict: propagate DB errors instead of swallowing them to null/[] —
// callers that persist derived state keyed on this data (pre-visit brief
// grounding hash) must not read a transient outage as "no protocol".
// Default stays fail-soft for existing consumers (waveguard plan engine).
// GATE_LAWN_V13: every grass plans from the one program, so the staged bahia rows are never served for planning (a bahia
// lawn reads the shared track's). They stay in the database for the history that points at them.
function v13UnservedRow(protocol) {
  return protocol?.version === LAWN_V13_VERSION && plannedLawnTrack(protocol.grass_track) !== protocol.grass_track;
}

function activeProtocolQuery(knex, filters) {
  // GATE_LAWN_V13 on, for a PLANNING caller (planning: true: the plan engine, tank
  // sheet, pre-visit brief, live assessment, admin reference views): a visit with
  // no assignment resolves the staged v13 version and nothing else (an assigned
  // visit resolves its own pinned version in getProtocolWindowContext and never
  // reaches this lookup). With no staged row (migration not run, or the key had no
  // active baseline) this returns null: falling back to the active version would
  // pair its windows, gates and rates with the v13 recipe lawnProtocols() already
  // switched to. A HISTORICAL reader (the service report context) never passes
  // planning, so a legacy completed record with no ledger row and no pin keeps the
  // pre-gate resolution and never reads as having followed v13. Off, the query is
  // exactly the old one.
  const v13Planning = filters.planning && featureGates.lawnV13Live?.() === true;
  const query = knex('lawn_protocols');
  if (v13Planning) {
    query.where({ status: 'staged', version: LAWN_V13_VERSION }).whereNot('grass_track', BAHIA_TRACK);
  } else query.where({ status: 'active' });
  query.orderBy('effective_from', 'desc').orderBy('created_at', 'desc');

  if (filters.protocolKey) query.where({ protocol_key: filters.protocolKey });
  if (filters.grassTrack) query.where({ grass_track: v13Planning ? plannedLawnTrack(filters.grassTrack) : filters.grassTrack });
  if (filters.region) query.where({ region: filters.region });
  return query;
}

async function getActiveLawnProtocol(knex = db, filters = {}) {
  const soft = (query, fallback) => {
    const read = savepointRead(knex, () => query);
    return filters.strict ? read : read.catch(() => fallback);
  };
  const protocol = normalizeProtocol(await soft(activeProtocolQuery(knex, filters).first(), null));
  if (!protocol) return null;

  // Savepoints sharing a transaction must finish before the next starts.
  const windows = await soft(knex('lawn_protocol_windows')
    .where({ lawn_protocol_id: protocol.id })
    .orderBy('sort_order', 'asc')
    .orderBy('month', 'asc'), []);
  const gates = await soft(knex('lawn_protocol_gates')
    .where({ lawn_protocol_id: protocol.id })
    .orderBy('gate_type', 'asc')
    .orderBy('gate_key', 'asc'), []);

  return {
    ...protocol,
    windows: windows.map(normalizeWindow),
    gates: gates.map(normalizeGate),
  };
}

async function getLawnProtocolById(knex = db, id, { strict = false } = {}) {
  const soft = (query, fallback) => {
    const read = savepointRead(knex, () => query);
    return strict ? read : read.catch(() => fallback);
  };
  const protocol = normalizeProtocol(await soft(knex('lawn_protocols').where({ id }).first(), null));
  if (!protocol) return null;

  const windows = await soft(knex('lawn_protocol_windows')
    .where({ lawn_protocol_id: protocol.id })
    .orderBy('sort_order', 'asc')
    .orderBy('month', 'asc'), []);
  const gates = await soft(knex('lawn_protocol_gates')
    .where({ lawn_protocol_id: protocol.id })
    .orderBy('gate_type', 'asc')
    .orderBy('gate_key', 'asc'), []);

  return {
    ...protocol,
    windows: windows.map(normalizeWindow),
    gates: gates.map(normalizeGate),
  };
}

// The id of the protocol row an appointment was assigned from (key, and version when it has one),
// newest match; null when that assignment can no longer be resolved.
async function resolveAssignedProtocolId(knex, protocolKey, protocolVersion) {
  const query = knex('lawn_protocols').where({ protocol_key: protocolKey });
  if (protocolVersion) query.where({ version: protocolVersion });
  const assigned = await query.orderBy('effective_from', 'desc').orderBy('created_at', 'desc').first('id');
  return assigned ? assigned.id : null;
}

// The window a visit is read from: the one it names, else the one for its service month.
function windowForVisit(protocol, windowKey, month) {
  const match = windowKey
    ? (item) => item.window_key === windowKey
    : (item) => Number(item.month) === Number(month);
  return protocol.windows.find(match) || null;
}

// A staged v13 row can carry a cap figure (gates.annualMaxApps, annual_counter.maxApplications) above
// the cap the app enforces (a stale row, an older value): every reader sees min(row, v13 cap), so a
// screen never advertises more than the plan and the closeout allow. Gate off, or not a v13
// protocol: the rows as stored.
async function withV13CapMetadata(knex, protocol, products) {
  if (protocol?.version !== LAWN_V13_VERSION || !products.length) return products;
  const caps = require('../config/lawn-v13-count-caps');
  const clamped = [];
  for (const product of products) {
    const entry = await caps.v13CapEntryFor(knex, product.product_id, product.product_name);
    clamped.push(caps.withEntryCapMetadata(entry, product));
  }
  return clamped;
}

// The rows of some windows (ids, or a query for them), in sort order, with their catalog fields. Bermuda removal rows (migration 20261006190100) belong to the lawns
// that asked for the step, never to the window as a whole: every reader leaves them out unless it names the account as a bermuda removal lawn.
function windowProductsQuery(knex, windowIds, { includeBermudaRemoval = false } = {}) {
  const productsQuery = activeProtocolProducts(knex('lawn_protocol_products as lpp'), 'lpp')
    .leftJoin('products_catalog as pc', 'lpp.product_id', 'pc.id')
    .whereIn('lpp.lawn_protocol_window_id', windowIds)
    .select(
      'lpp.*',
      'pc.name as catalog_product_name',
      'pc.category as catalog_category',
      'pc.active_ingredient',
      'pc.analysis_n',
      'pc.analysis_p',
      'pc.analysis_k',
      'pc.frac_group',
      'pc.irac_group',
      'pc.hrac_group',
      'pc.moa_group',
    )
    .orderBy('lpp.sort_order', 'asc');
  if (!includeBermudaRemoval) require('./lawn-bermuda-removal').withoutBermudaRemovalRows(productsQuery, 'lpp');
  return productsQuery;
}

async function readWindowProducts(knex, window, { strict, includeBermudaRemoval }) {
  const productsRead = savepointRead(knex, () => windowProductsQuery(knex, [window.id], { includeBermudaRemoval }));
  const products = strict ? await productsRead : await productsRead.catch(() => []);
  return products.map(normalizeProduct);
}

/** The rows of every month (1-12) of the program a grass plans from now, in one read, for pricing the whole program (planned-costs.js). They come
 * without the yearly caps, which no price reads (withV13CapMetadata). A failed read throws. Empty when the program is not there. */
async function getPlannedProductsByMonth(knex, grassTrack) {
  const planned = activeProtocolQuery(knex, { grassTrack, region: 'swfl', planning: true }).limit(1).select('id');
  const rows = await windowProductsQuery(knex, knex('lawn_protocol_windows').where('lawn_protocol_id', planned).select('id'))
    .join('lawn_protocol_windows as step', 'step.id', 'lpp.lawn_protocol_window_id').select('step.month as step_month')
    .clearOrder().orderBy(['step.sort_order', 'step.month', 'lpp.sort_order']);
  const byWindow = Map.groupBy(rows, (row) => row.lawn_protocol_window_id);
  // Of two windows for one month the first is read, as in windowForVisit.
  return new Map([...byWindow.values()].toReversed().map((own) => [Number(own[0].step_month), own.map(({ step_month: _month, ...row }) => normalizeProduct(row))]));
}

// The month whose window a visit reads when it is not pinned: the round's step month for a rounds visit, else the month of its date.
const stepMonthOf = (roundStep, realMonth) => (roundStep ? roundStep.month : realMonth);
const namedSpotWindow = (spotWindow) => (spotWindow ? { spotWindow } : {});

// A 9x rounds visit (`roundStep`, lawn-rounds.js roundStepForVisit; a caller that already knows the spot month passes `spotMonth`): the
// round window's own as-needed rows (the weed, disease and insect spots, the wetting agent, the curative granule, the fire ant add-on:
// lawn-program.js isAsNeededRow) are replaced by those of the window of the REAL service date's month, with the St. Augustine green-up
// exception (roundSpotMonth). `rows` are the round window's rows. Returns { rows, spotWindow }; the same rows and no spot window when the
// real window is the round's window or does not exist.
async function withRoundSpotRows(knex, protocol, window, rows, { roundStep, realMonth, strict, includeBermudaRemoval }) {
  if (!roundStep) return { rows, spotWindow: null };
  const spotMonth = roundStep.spotMonth ?? roundSpotMonth({ round: roundStep.round, realMonth, grassTrack: protocol.grass_track });
  const spotWindow = windowForVisit(protocol, null, spotMonth);
  const spot = !spotWindow || spotWindow.id === window.id
    ? { rows, spotWindow: null }
    : { rows: [...rows.filter((row) => !isAsNeededRow(row)), ...(await readWindowProducts(knex, spotWindow, { strict, includeBermudaRemoval })).filter(isAsNeededRow)], spotWindow };
  return { ...spot, rows: await withCatchUpRows(knex, protocol, spot.rows, { roundStep, strict }) };
}

// The spring pre-emergent catch-up (lawn-rounds-catchup.js; `roundStep.catchUp`, set by the caller that decided the visit qualifies): the
// MARCH window's Dimension 2EW row joins the round's rows, so the plan, the completion attribution and every reader resolve one list. Not
// added twice, and the same rows back when the visit has no catch-up or the March window has no such row.
async function withCatchUpRows(knex, protocol, rows, { roundStep, strict }) {
  if (roundStep?.catchUp !== true) return rows;
  const catchUp = require('./lawn-rounds-catchup');
  if (rows.some(catchUp.isCatchUpRow)) return rows;
  const marchWindow = windowForVisit(protocol, null, catchUp.CATCH_UP_MONTH);
  if (!marchWindow) return rows;
  const found = (await readWindowProducts(knex, marchWindow, { strict, includeBermudaRemoval: false })).filter(catchUp.isCatchUpRow);
  return found.length ? [...rows, found[0]] : rows;
}

// `roundStep` ({ round, month }): a 9x rounds visit. Its program rows come from the window of the ROUND's step month (`roundStep.month`; a
// pinned `windowKey` still wins, as it does for every visit) and its as-needed rows from the REAL date's window (withRoundSpotRows).
// The result then also names that window (`spotWindow`). Without `roundStep` nothing here differs from the one-window read.
async function getProtocolWindowContext(knex = db, { serviceDate = new Date(), grassTrack = 'st_augustine', region = 'swfl', protocolId, protocolKey, protocolVersion, windowKey, strict = false, planning = false, includeBermudaRemoval = false, roundStep } = {}) {
  // An appointment's assigned version must not fall through to the currently
  // active protocol when that assignment can no longer be resolved.
  const assignedId = !protocolId && protocolKey ? await resolveAssignedProtocolId(knex, protocolKey, protocolVersion) : protocolId;
  if (!assignedId && protocolKey) return null;
  const active = (track) => getActiveLawnProtocol(knex, { grassTrack: track, region, strict, planning });
  let protocol = assignedId ? await getLawnProtocolById(knex, assignedId, { strict }) : await active(grassTrack);
  // A visit pinned to the staged bahia rows plans from the one program (same window keys); a historical read keeps its pin.
  if (planning && v13UnservedRow(protocol)) protocol = await active(protocol.grass_track);
  if (!protocol) return null;

  const realMonth = etParts(serviceDate).month;
  const window = windowForVisit(protocol, windowKey, stepMonthOf(roundStep, realMonth));
  if (!window) return { protocol, window: null, products: [], gates: protocol.gates };

  const read = { strict, includeBermudaRemoval };
  const windowRows = await readWindowProducts(knex, window, read);
  const { rows, spotWindow } = await withRoundSpotRows(knex, protocol, window, windowRows, { roundStep, realMonth, ...read });

  return {
    protocol,
    window,
    products: await withV13CapMetadata(knex, protocol, rows),
    gates: protocol.gates,
    ...namedSpotWindow(spotWindow),
  };
}

function summarizeProtocolContext(context) {
  if (!context?.protocol) return null;
  return {
    protocolKey: context.protocol.protocol_key,
    id: context.protocol.id,
    version: context.protocol.version,
    name: context.protocol.name,
    status: context.protocol.status,
    effectiveFrom: context.protocol.effective_from,
    effectiveTo: context.protocol.effective_to,
    grassTrack: context.protocol.grass_track,
    region: context.protocol.region,
    operatingSentence: context.protocol.operating_sentence,
    window: context.window ? {
      key: context.window.window_key,
      month: context.window.month,
      title: context.window.title,
      visitType: context.window.visit_type,
      goal: context.window.goal,
      defaultCarrierGalPer1000: context.window.default_carrier_gal_per_1000 != null
        ? Number(context.window.default_carrier_gal_per_1000)
        : null,
      productionMode: context.window.production_mode,
      requiredTasks: context.window.required_tasks,
      serviceReportContext: context.window.service_report_context,
      assessmentBridge: context.window.assessment_bridge,
      inventoryBridge: context.window.inventory_bridge,
      wikiRefs: context.window.wiki_refs,
      customerNoteTemplates: context.window.customer_note_templates,
    } : null,
    products: (context.products || []).map((product) => ({
      id: product.id,
      productId: product.product_id,
      productName: product.catalog_product_name || product.product_name,
      protocolProductName: product.product_name,
      role: product.role,
      applicationMode: product.application_mode,
      ratePer1000: product.rate_per_1000 != null ? Number(product.rate_per_1000) : null,
      rateUnit: product.rate_unit,
      carrierGalPer1000: product.carrier_gal_per_1000 != null ? Number(product.carrier_gal_per_1000) : null,
      defaultInPlan: product.default_in_plan,
      gates: product.gates,
      annualCounter: product.annual_counter,
      groups: {
        frac: product.frac_group || null,
        irac: product.irac_group || null,
        hrac: product.hrac_group || null,
        moa: product.moa_group || null,
      },
      analysis: {
        n: product.analysis_n,
        p: product.analysis_p,
        k: product.analysis_k,
      },
    })),
    gates: (context.gates || []).map((gate) => ({
      id: gate.id,
      key: gate.gate_key,
      type: gate.gate_type,
      severity: gate.severity,
      title: gate.title,
      ruleText: gate.rule_text,
      logic: gate.logic,
      wikiRefs: gate.wiki_refs,
    })),
  };
}

module.exports = {
  protocolReferenceSyncIssues,
  lockDraftProtocol,
  getActiveLawnProtocol,
  getLawnProtocolById,
  withRoundSpotRows,
  getProtocolWindowContext,
  getPlannedProductsByMonth,
  summarizeProtocolContext,
};
