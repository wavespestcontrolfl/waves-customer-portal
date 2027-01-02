const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { adminAuthenticate, requireAdmin, requireTechOrAdmin } = require('../middleware/admin-auth');
const { etParts } = require('../utils/datetime-et');
const { readOnce } = require('../utils/read-once');
const {
  buildMixOrder,
  calculateProductAmount,
  effectiveAreaFactor,
  matchCatalogProduct,
  visitNutrientTargets,
  sheetReadsPlansStep,
  nitrogenCutNotes,
  visitProjectionLive,
  productSwapNotes,
  chinchRateRows,
  chinchTetrinoNotes,
  parseProtocolLines,
  resolveProtocolItems,
  summarizeMaterialCost,
  loadV13RowsForMonth,
  v13RateOptions,
  v13ItemFields,
  v13LineState,
  planLineFields,
  v13SelectedGateWarnings,
  v13SelectionBlocks,
  visitForPlan,
  loadVisitForPlan,
  loadVisitCity,
  holdNorthPortProducts,
  holdTetrinoWithoutScoutEvidence,
  holdUnresolvedTurfHerbicides,
  roundRouting,
  roundsNitrogenHold,
  v13HoldWarnings,
  v13NorthPortReferenceWarnings,
  v13VisitLimits,
  settleCatchUpForVisit,
  normalizeOptionList,
} = require('../services/waveguard-plan-engine');
const { matchServiceProtocol, followupVisitMatch } = require('../services/protocol-matcher');
const { CARD_COLUMNS } = require('../services/reservice-pest-card');
const { ROTATION_COLUMNS, bookedCardKey } = require('../services/mosquito-rotation');
const { isLaterPackageVisit } = require('../services/protocol-package-stage');
const { activeProtocolProducts } = require('../services/lawn-protocol-retired');
const { fertilizerSafetyRules } = require('../services/lawn-fertilizer-safety');
const jobCard = require('../services/job-card');
const { withStepCard } = require('../services/step-cards');
const { loadVisitSop, withPriceList } = require('../services/visit-sop');
const { withGearPhotos } = require('../services/visit-gear');
const { programToRead, visitToRead } = require('../config/protocol-step-instructions');
const stepReports = require('../services/sop-step-reports');
const { currentStockOutlook } = require('../services/procurement/stock-outlook');
const pestPhotos = require('../services/pest-id-photos');
const diagnoseAnswers = require('../services/diagnose-answers');
const diagnoseReads = require('../services/diagnose-reads');
const { MAX_UPLOAD_BYTES } = require('../services/estimate-walkthrough-photos');
const { ibFullAccess, requireFullAccess } = require('../services/intelligence-bar/ib-access');
const multer = require('multer');
const mixRules = require('../services/product-mix-rules');
const logger = require('../services/logger');
const featureGates = require('../config/feature-gates');

const { treeShrubFieldGuide } = require('../services/tree-shrub-field-guide');
const { isTechnicianRequest, technicianCurrentVisitFilter } = require('../services/technician-visit-scope');
const { scopeFromText } = require('../services/service-report/action-scope');
const {
  getActiveLawnProtocol,
  getProtocolWindowContext,
  summarizeProtocolContext,
  protocolReferenceSyncIssues,
  lockDraftProtocol,
} = require('../services/lawn-protocol-operating-layer');
const { lawnProtocols, lawnV13AnyGrassTrack, isBahiaGrass, plannedLawnTrack } = require('../services/lawn-program');
const { stripPriceTokensFromText, deepStripPriceTokens, stripOwnerOnlyProtocolCostFields } = require('../services/protocol-reader');
const bermudaRemoval = require('../services/lawn-bermuda-removal');
const roundsCatchUp = require('../services/lawn-rounds-catchup');
const { tankReferenceAcrossTanks, tanksDiffer, sprayerTestWarning } = require('../services/lawn-tank-reference');
const { tankSheetPdf } = require('../services/pdf/tank-sheet-pdf');
const TRACK_SAFETY_RULES = require('../../shared/lawn-track-safety-rules.json');
const { spreaderForLine } = require('../services/spreader-settings');
const { buildTruckCardsPayload } = require('../services/truck-cards-data');
const { SHEETS } = require('../../shared/truck-cards.cjs');
const { truckCardsPdf } = require('../services/pdf/truck-cards-pdf');
const {
  listFieldProducts,
  loadFieldProduct,
  STEP_ID,
  listFieldServices,
  loadFieldServiceDetail,
  pdfFilenameForService,
  renderServiceSopPdf,
} = require('../services/protocol-service-library');

// Only a spreader card (not a hand-spreader bait, a sprayed product or a SKIP line) gets a spreader number.
const spreaderForTankLine = (product, line, amounts) => (amounts?.application === 'spreader' && amounts.applicator === 'spreader'
  ? spreaderForLine({ productName: product.name, raw: line.raw, rate: amounts.ratePer1000, rateUnit: amounts.rateUnit, substituted: Boolean(line.substitution) })
  : null);
const { completionRateFields, labelRateHoldText } = require('../utils/protocol-label-rate');
const { addonCardHints, labelRateFor, resolveCatalogProductForName } = require('../services/completion-product-defaults');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.use(adminAuthenticate, requireTechOrAdmin);

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const TRACK_MAP = {
  A_St_Aug_Sun: 'st_augustine',
  B_St_Aug_Shade: 'st_augustine',
  C1_Bermuda: 'bermuda',
  C2_Zoysia: 'zoysia',
  D_Bahia: 'bahia',
};
const PROGRAM_KEYS = [
  'tree_shrub',
  'pest',
  'rodent',
  'mosquito',
  'palm_injection',
  'cockroach',
  'flea',
  'bed_bug',
  'bee_wasp',
  'termite',
  'mosquito_misting',
  'bed_weeds',
];

function programSummary(key, program) {
  if (!program) return null;
  return {
    key,
    name: program.name,
    visits: Array.isArray(program.visits) ? program.visits.length : 0,
    notes: Array.isArray(program.notes) ? program.notes.length : 0,
  };
}

function monthAbbr(value) {
  const n = parseInt(value, 10);
  if (Number.isFinite(n) && n >= 1 && n <= 12) return MONTH_ABBR[n - 1];
  const raw = String(value || '').slice(0, 3).toLowerCase();
  return MONTH_ABBR.find((m) => m.toLowerCase() === raw) || MONTH_ABBR[etParts(new Date()).month - 1];
}

function dateOnlyToETNoon(value) {
  if (!value) return new Date();
  const dateOnly = String(value).slice(0, 10);
  return new Date(`${dateOnly}T12:00:00`);
}

function normalizeText(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function lawnTrackFromInput(value) {
  const text = normalizeText(value);
  if (text.includes('bermuda')) return 'bermuda';
  if (text.includes('zoysia')) return 'zoysia';
  if (isBahiaGrass(value)) return 'bahia';
  return 'st_augustine';
}

function actionKindForLine(line, product) {
  const text = normalizeText(`${line?.raw || ''} ${product?.name || ''} ${product?.category || ''}`);
  if (text.includes('pre emerg') || text.includes('prodiamine') || text.includes('stonewall')) return 'pre_emergent';
  if (text.includes('post emerg') || text.includes('celsius') || text.includes('sedge') || text.includes('dismiss') || text.includes('speedzone') || text.includes('weed')) return 'post_emergent';
  if (text.includes('slow release') || text.includes('polyplus') || text.includes('fert') || text.includes('nitrogen') || Number(product?.analysis_n || 0) > 0) return 'slow_release_fertilizer';
  if (text.includes('fungicide') || text.includes('frac') || text.includes('headway') || text.includes('medallion') || text.includes('armada') || text.includes('azoxy')) return 'fungicide';
  if (text.includes('insect') || text.includes('chinch') || text.includes('mole cricket') || text.includes('acelepryn') || text.includes('talstar') || text.includes('demand') || text.includes('alpine')) return 'insecticide';
  if (text.includes('bait')) return 'bait';
  if (text.includes('sweep') || text.includes('webster') || text.includes('de web')) return 'web_sweep';
  if (text.includes('inspect') || text.includes('scout') || text.includes('audit') || text.includes('sample') || text.includes('monitor')) return 'inspection';
  return 'service_action';
}

function actionLabel(kind, line, product) {
  const productName = product?.name || '';
  const raw = String(line?.raw || '').replace(/\s*\([^)]*\)\s*$/g, '').trim();
  if (kind === 'pre_emergent') return `Applied pre-emergent${productName ? ` - ${productName}` : ''}`;
  if (kind === 'post_emergent') return `Applied post-emergent${productName ? ` - ${productName}` : ''}`;
  if (kind === 'slow_release_fertilizer') return `Applied slow-release fertilizer${productName ? ` - ${productName}` : ''}`;
  if (kind === 'fungicide') return `Applied fungicide${productName ? ` - ${productName}` : ''}`;
  if (kind === 'insecticide') return `Applied insect control${productName ? ` - ${productName}` : ''}`;
  if (kind === 'bait') return raw || 'Placed bait';
  if (kind === 'web_sweep') return raw || 'Completed web sweep';
  if (kind === 'inspection') return raw || 'Completed inspection';
  return raw || productName || 'Completed protocol item';
}

// Interim scope classifier for protocol-derived actions (pest services show
// these instead of the generic chips). PR2 replaces this with explicit
// per-line metadata in protocols.json; until then this shared classifier is
// the fallback that lets an interior treatment fire the re-entry countdown.
function actionScopeForLine(line, product) {
  return scopeFromText(`${line?.raw || ''} ${product?.name || ''} ${product?.category || ''}`);
}

// A line that forbids or withholds work ("Do not apply the growth regulator again at this visit", "Avoid repellent spray on
// active trails"). Ticking it records no treatment, and it carries no product, so it never adds one to Products applied.
function isForbiddingLine(line) {
  return /^(do not|don t|never|no|not|avoid)\b/.test(normalizeText(line?.raw || ''));
}

function actionTreatmentApplied(kind, line) {
  if (kind === 'inspection') return false;
  const text = normalizeText(line?.raw || '');
  // A line that forbids or withholds work is a limit, not an application: ticking it records no treatment.
  if (isForbiddingLine(line)) return false;
  if (/\b(declin|no access|not treated|unavailable|skip|skipped|customer not home)\b/.test(text)) return false;
  return true;
}

function serializeProtocolProduct(product) {
  if (!product) return null;
  return {
    id: product.id,
    name: product.name,
    category: product.category,
    activeIngredient: product.active_ingredient || null,
    defaultRatePer1000: product.default_rate_per_1000 != null ? Number(product.default_rate_per_1000) : null,
    rateUnit: product.rate_unit || null,
    // Dilution products carry a /gal mix-concentration band in
    // default_rate/default_unit instead of a per-1k rate — SchedulePage's
    // addProduct prefills the band's low end from these. Fall back to
    // rate_unit for area-based products (the previous behavior).
    defaultRate: product.default_rate || null,
    defaultUnit: product.default_unit || product.rate_unit || null,
    // Explicit closeout method (e.g. soil_drench for EDDHA, granular for
    // Espoma) — defaultApplicationMethod honors `method` before inference.
    method: product.application_method || null,
    maxLabelRatePer1000: product.max_label_rate_per_1000 != null ? Number(product.max_label_rate_per_1000) : null,
  };
}

// A product's catalog rates, cleared where the v13 program supplies the amount.
const lawnV13On = () => featureGates.lawnV13Live?.() === true;
const NO_PRODUCT_RATES = { defaultRatePer1000: null, defaultRate: null, maxLabelRatePer1000: null };

function parsePositiveNumber(value) {
  if (value === '' || value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parseInventoryQuantity(value) {
  if (value === '' || value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function numberOrNull(value) {
  if (value === '' || value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function stringArray(value) {
  if (Array.isArray(value)) return value.map((item) => String(item || '').trim()).filter(Boolean);
  if (typeof value === 'string') {
    return value
      .split(/\r?\n|,/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function stockStatusForProduct(product) {
  if (!product) return 'unmapped';
  const onHand = parseInventoryQuantity(product.inventory_on_hand);
  const threshold = parsePositiveNumber(product.low_stock_threshold);
  if (onHand == null) return 'not_tracked';
  if (onHand <= 0) return 'depleted';
  if (threshold != null && onHand <= threshold) return 'low';
  return 'ok';
}

function bridgeLink(path, label, description) {
  return { path, label, description };
}

function markdownList(items = [], formatter = (item) => item) {
  const lines = (items || [])
    .map(formatter)
    .map((line) => String(line || '').trim())
    .filter(Boolean);
  return lines.length ? lines.map((line) => `- ${line}`).join('\n') : '- None recorded';
}

function protocolSopSlug(protocol, window) {
  return `waveguard-${protocol.protocol_key}-${window.window_key}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 190);
}

function renderWindowSopMarkdown({ protocol, window, products = [], gates = [] }) {
  const defaultProducts = products.filter((product) => product.default_in_plan);
  const conditionalProducts = products.filter((product) => !product.default_in_plan);
  const safetyRules = fertilizerSafetyRules(products);
  const applicableGates = gates.filter((gate) => {
    const logic = gate.logic || {};
    const months = Array.isArray(logic.months) ? logic.months : [];
    const windowKeys = Array.isArray(logic.windowKeys) ? logic.windowKeys : [];
    return !months.length && !windowKeys.length
      ? true
      : months.includes(window.month) || windowKeys.includes(window.window_key);
  });

  return [
    `# ${protocol.name} - ${window.title}`,
    '',
    `**Protocol:** ${protocol.protocol_key} ${protocol.version}`,
    `**Window:** ${window.window_key}`,
    `**Visit type:** ${window.visit_type || 'protocol visit'}`,
    `**Production mode:** ${window.production_mode || 'field route'}`,
    `**Carrier target:** ${window.default_carrier_gal_per_1000 || 'label/route'} gal per 1,000 sq ft`,
    '',
    '## Goal',
    window.goal || 'Follow the current WaveGuard lawn protocol for this seasonal window.',
    '',
    '## Required Field Tasks',
    markdownList(window.required_tasks, (task) => String(task).replace(/_/g, ' ')),
    '',
    '## Default Products',
    markdownList(defaultProducts, (product) => {
      const rate = product.rate_per_1000 != null ? `${product.rate_per_1000} ${product.rate_unit || ''}/1,000 sq ft` : 'label-rate';
      return `${product.product_name} - ${product.role || 'protocol product'} - ${rate}`;
    }),
    '',
    '## Conditional Products',
    markdownList(conditionalProducts, (product) => {
      const rate = product.rate_per_1000 != null ? `${product.rate_per_1000} ${product.rate_unit || ''}/1,000 sq ft` : 'label-rate';
      return `${product.product_name} - ${product.role || 'conditional'} - ${rate}`;
    }),
    '',
    '## Product Restrictions',
    markdownList(applicableGates, (gate) => `${gate.title}: ${gate.rule_text}`),
    '',
    ...(safetyRules.length ? ['## Fertilizer Safety', markdownList(safetyRules), ''] : []),
    '## Customer Note Templates',
    markdownList(window.customer_note_templates),
    '',
    '## Operating Sentence',
    protocol.operating_sentence || 'Follow product labels and document the treatment.',
  ].join('\n');
}

async function loadWindowSopPayload(knex, protocolId, windowKey) {
  const protocol = await knex('lawn_protocols').where({ id: protocolId }).first();
  if (!protocol) return null;
  const window = await knex('lawn_protocol_windows')
    .where({ lawn_protocol_id: protocol.id, window_key: windowKey })
    .first();
  if (!window) return null;
  const [products, gates] = await Promise.all([
    // The SOP and its wiki sync tell people what to apply: a retired row is left out.
    activeProtocolProducts(knex('lawn_protocol_products'))
      .where({ lawn_protocol_window_id: window.id })
      .orderBy('sort_order', 'asc'),
    knex('lawn_protocol_gates')
      .where({ lawn_protocol_id: protocol.id })
      .orderBy('gate_key', 'asc'),
  ]);
  return { protocol, window, products, gates };
}

async function loadProtocolWikiPages(knex, protocol, window) {
  if (!protocol?.protocol_key || !window?.key) return [];
  const rows = await knex('knowledge_base')
    .where({ category: 'protocols' })
    .whereRaw("metadata->>'protocolKey' = ?", [protocol.protocol_key])
    .whereRaw("metadata->>'windowKey' = ?", [window.key])
    .select('id', 'slug', 'title', 'category', 'confidence', 'status', 'last_verified_at', 'updated_at', 'metadata')
    .orderBy('updated_at', 'desc')
    .limit(10)
    .catch(() => []);
  return rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    title: row.title,
    category: row.category,
    confidence: row.confidence,
    status: row.status,
    lastVerifiedAt: row.last_verified_at,
    updatedAt: row.updated_at,
  }));
}

function actorFromRequest(req) {
  return {
    id: req.technicianId || req.technician?.id || null,
    name: req.technician?.name || req.technician?.full_name || req.technician?.email || null,
    email: req.technician?.email || null,
  };
}

function normalizeAuditSnapshot(row) {
  if (!row) return {};
  const out = { ...row };
  delete out.created_at;
  delete out.updated_at;
  return out;
}

function changedFields(before, after) {
  const beforeSnap = normalizeAuditSnapshot(before);
  const afterSnap = normalizeAuditSnapshot(after);
  return Object.keys(afterSnap).filter((key) => {
    if (!(key in beforeSnap)) return true;
    return JSON.stringify(beforeSnap[key]) !== JSON.stringify(afterSnap[key]);
  });
}

async function logProtocolAudit(trx, req, {
  protocolId,
  entityType,
  entityId,
  action,
  before,
  after,
  metadata = {},
}) {
  const fields = changedFields(before, after);
  if (!fields.length && action === 'update') return null;
  const actor = actorFromRequest(req);
  const [row] = await trx('lawn_protocol_audit_log').insert({
    lawn_protocol_id: protocolId || null,
    actor_technician_id: actor.id,
    actor_name: actor.name,
    actor_email: actor.email,
    entity_type: entityType,
    entity_id: entityId,
    action,
    changed_fields: JSON.stringify(fields),
    before_snapshot: JSON.stringify(normalizeAuditSnapshot(before)),
    after_snapshot: JSON.stringify(normalizeAuditSnapshot(after)),
    metadata: JSON.stringify(metadata),
  }).returning('*');
  return row;
}

async function cloneProtocolDraft(trx, active, req) {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const versionBase = `${active.version}-draft-${stamp}`;
  let version = versionBase;
  let suffix = 1;
  while (await trx('lawn_protocols').where({ protocol_key: active.protocol_key, version }).first()) {
    suffix += 1;
    version = `${versionBase}-${suffix}`;
  }

  const [draft] = await trx('lawn_protocols').insert({
    protocol_key: active.protocol_key,
    version,
    name: active.name,
    region: active.region,
    grass_track: active.grass_track,
    status: 'draft',
    effective_from: active.effective_from,
    effective_to: null,
    operating_sentence: active.operating_sentence,
    default_carriers: JSON.stringify(active.default_carriers || {}),
    production_rules: JSON.stringify(active.production_rules || {}),
    required_profile_fields: JSON.stringify(active.required_profile_fields || []),
    source_refs: JSON.stringify(active.source_refs || []),
  }).returning('*');

  const windows = await trx('lawn_protocol_windows')
    .where({ lawn_protocol_id: active.id })
    .orderBy('sort_order', 'asc');
  const windowIdByOldId = new Map();
  for (const win of windows) {
    const [newWin] = await trx('lawn_protocol_windows').insert({
      lawn_protocol_id: draft.id,
      month: win.month,
      window_key: win.window_key,
      title: win.title,
      visit_type: win.visit_type,
      goal: win.goal,
      default_carrier_gal_per_1000: win.default_carrier_gal_per_1000,
      production_mode: win.production_mode,
      main_tank: JSON.stringify(win.main_tank || {}),
      spot_work: JSON.stringify(win.spot_work || []),
      required_tasks: JSON.stringify(win.required_tasks || []),
      conditional_triggers: JSON.stringify(win.conditional_triggers || []),
      customer_note_templates: JSON.stringify(win.customer_note_templates || []),
      service_report_context: JSON.stringify(win.service_report_context || {}),
      assessment_bridge: JSON.stringify(win.assessment_bridge || {}),
      inventory_bridge: JSON.stringify(win.inventory_bridge || {}),
      wiki_refs: JSON.stringify(win.wiki_refs || []),
      sort_order: win.sort_order,
    }).returning('*');
    windowIdByOldId.set(String(win.id), newWin.id);
  }

  const products = await trx('lawn_protocol_products')
    .whereIn('lawn_protocol_window_id', Array.from(windowIdByOldId.keys()));
  for (const product of products) {
    await trx('lawn_protocol_products').insert({
      lawn_protocol_window_id: windowIdByOldId.get(String(product.lawn_protocol_window_id)),
      product_id: product.product_id,
      product_name: product.product_name,
      role: product.role,
      application_mode: product.application_mode,
      rate_per_1000: product.rate_per_1000,
      rate_unit: product.rate_unit,
      carrier_gal_per_1000: product.carrier_gal_per_1000,
      default_in_plan: product.default_in_plan,
      gates: JSON.stringify(product.gates || {}),
      annual_counter: JSON.stringify(product.annual_counter || {}),
      mixing: JSON.stringify(product.mixing || {}),
      report_copy: JSON.stringify(product.report_copy || {}),
      sort_order: product.sort_order,
    });
  }

  const gates = await trx('lawn_protocol_gates').where({ lawn_protocol_id: active.id });
  for (const gate of gates) {
    await trx('lawn_protocol_gates').insert({
      lawn_protocol_id: draft.id,
      gate_key: gate.gate_key,
      gate_type: gate.gate_type,
      severity: gate.severity,
      title: gate.title,
      rule_text: gate.rule_text,
      logic: JSON.stringify(gate.logic || {}),
      wiki_refs: JSON.stringify(gate.wiki_refs || []),
    });
  }

  await logProtocolAudit(trx, req, {
    protocolId: draft.id,
    entityType: 'protocol',
    entityId: draft.id,
    action: 'clone_draft',
    before: active,
    after: draft,
    metadata: { sourceProtocolId: active.id },
  });

  return draft;
}

function addPublishIssue(issues, severity, code, message, metadata = {}) {
  issues.push({ severity, code, message, metadata });
}

function defaultProductStockPublishIssue(status, { product = {}, catalog = {}, window = {} } = {}) {
  const metadata = {
    windowKey: window?.window_key || null,
    productId: product.id,
    catalogProductId: catalog.id,
    onHand: catalog.inventory_on_hand,
    lowStockThreshold: catalog.low_stock_threshold,
    unit: catalog.inventory_unit,
  };

  if (status === 'depleted') {
    return {
      severity: 'block',
      code: 'depleted_default_product',
      message: `${catalog.name} is depleted and is required by the draft.`,
      metadata,
    };
  }

  if (status === 'low') {
    return {
      severity: 'block',
      code: 'low_stock_default_product',
      message: `${catalog.name} is low stock and is required by the draft.`,
      metadata,
    };
  }

  return null;
}

async function validateLawnProtocolForPublish(knex, protocolId) {
  const protocol = await knex('lawn_protocols').where({ id: protocolId }).first();
  if (!protocol) {
    return {
      canPublish: false,
      issues: [{ severity: 'block', code: 'protocol_not_found', message: 'Protocol not found.', metadata: {} }],
      counts: { block: 1, warn: 0, info: 0 },
    };
  }

  const issues = await protocolReferenceSyncIssues(knex, protocol);
  const [windows, gates] = await Promise.all([
    knex('lawn_protocol_windows').where({ lawn_protocol_id: protocol.id }).orderBy('month', 'asc'),
    knex('lawn_protocol_gates').where({ lawn_protocol_id: protocol.id }).orderBy('gate_key', 'asc'),
  ]);

  if (!windows.length) {
    addPublishIssue(issues, 'block', 'no_windows', 'Protocol has no monthly windows.');
  }

  const products = windows.length
    ? await knex('lawn_protocol_products')
      .whereIn('lawn_protocol_window_id', windows.map((window) => window.id))
      .orderBy('sort_order', 'asc')
    : [];
  const productIds = products.map((product) => product.product_id).filter(Boolean);
  const catalogRows = productIds.length
    ? await knex('products_catalog')
      .whereIn('id', productIds)
      .select('id', 'name', 'inventory_on_hand', 'inventory_unit', 'low_stock_threshold')
      .catch(() => [])
    : [];
  const catalogById = new Map(catalogRows.map((row) => [String(row.id), row]));
  const windowById = new Map(windows.map((window) => [String(window.id), window]));

  for (const window of windows) {
    if (!Array.isArray(window.wiki_refs) || !window.wiki_refs.length) {
      addPublishIssue(issues, 'block', 'missing_window_sop_refs', `${window.title} is missing wiki/SOP references.`, {
        windowKey: window.window_key,
      });
    }
    if (!Array.isArray(window.required_tasks) || !window.required_tasks.length) {
      addPublishIssue(issues, 'warn', 'missing_required_tasks', `${window.title} has no required closeout tasks.`, {
        windowKey: window.window_key,
      });
    }
  }

  for (const product of products) {
    const window = windowById.get(String(product.lawn_protocol_window_id));
    if (product.default_in_plan && !product.product_id) {
      addPublishIssue(issues, 'block', 'unmapped_default_product', `${product.product_name} is a default product but is not mapped to inventory.`, {
        windowKey: window?.window_key || null,
        productId: product.id,
      });
      continue;
    }
    if (product.default_in_plan && product.product_id) {
      const catalog = catalogById.get(String(product.product_id));
      if (!catalog) {
        addPublishIssue(issues, 'block', 'missing_catalog_product', `${product.product_name} maps to a missing catalog product.`, {
          windowKey: window?.window_key || null,
          productId: product.id,
          catalogProductId: product.product_id,
        });
        continue;
      }
      const status = stockStatusForProduct(catalog);
      const stockIssue = defaultProductStockPublishIssue(status, { product, catalog, window });
      if (stockIssue) {
        addPublishIssue(issues, stockIssue.severity, stockIssue.code, stockIssue.message, stockIssue.metadata);
      }
    }
  }

  if (!gates.length) {
    addPublishIssue(issues, 'block', 'no_gates', 'Protocol has no enforcement gates.');
  }
  for (const gate of gates) {
    if (!gate.title || !gate.rule_text) {
      addPublishIssue(issues, 'block', 'incomplete_gate', `${gate.gate_key} is missing title or rule text.`, {
        gateKey: gate.gate_key,
      });
    }
    if (!gate.logic || typeof gate.logic !== 'object' || Array.isArray(gate.logic)) {
      addPublishIssue(issues, 'block', 'invalid_gate_logic', `${gate.gate_key} has invalid logic JSON.`, {
        gateKey: gate.gate_key,
      });
    }
    if (!Array.isArray(gate.wiki_refs) || !gate.wiki_refs.length) {
      addPublishIssue(issues, 'warn', 'missing_gate_sop_refs', `${gate.gate_key} has no wiki/SOP references.`, {
        gateKey: gate.gate_key,
      });
    }
  }

  const counts = issues.reduce((acc, issue) => {
    acc[issue.severity] = (acc[issue.severity] || 0) + 1;
    return acc;
  }, { block: 0, warn: 0, info: 0 });
  return {
    canPublish: counts.block === 0,
    issues,
    counts,
  };
}

function forbidsWithItsProduct(meta, line) {
  return meta?.treatmentApplied !== true && isForbiddingLine(line);
}

function buildCompletionActions({ lines, products, programKey, visit, addonHints = new Set() }) {
  // De-branded pest visits keep primary/secondary as plain strings (so every
  // existing string consumer — protocol UI tabs, /match — still works) and
  // carry per-line metadata here, keyed by the exact de-branded line text.
  const lineMeta = (visit && typeof visit.lineMeta === 'object' && visit.lineMeta) || {};
  if (visit?.stepsOnly) {
    return lines.map((line, index) => {
      const meta = lineMeta[line.raw] || null;
      const rawKind = actionKindForLine(line, null);
      const kind = rawKind === 'web_sweep' || rawKind === 'inspection' ? rawKind : 'service_action';
      const label = String(line?.raw || '').trim();
      return {
        id: `${programKey || 'protocol'}_${visit.visit || 'visit'}_${index}`,
        kind,
        label,
        note: label,
        raw: line.raw,
        role: line.role,
        conditional: !!line.conditional,
        scope: meta?.scope || actionScopeForLine(line, null),
        treatmentApplied: false,
        product: null,
      };
    });
  }
  return lines.flatMap((line, index) => {
    const meta = lineMeta[line.raw] || null;
    // Feed the catalog matcher the brand hints (the display text is de-branded),
    // so the right product still attaches.
    const lineForMatch = meta && Array.isArray(meta.catalogProductHints)
      ? { ...line, catalogProductHints: meta.catalogProductHints }
      : line;
    // A line flagged exactCatalogName (an injection label's own bottle) takes that row or none: a near name is another formulation.
    // A forbidding line names a product only to withhold it (isForbiddingLine): no product attaches, unless its lineMeta says it applies one.
    const product = forbidsWithItsProduct(meta, line) ? null : (meta?.exactCatalogName
      ? resolveCatalogProductForName(meta.catalogProductHints?.[0], products, { exactOnly: true })
      : matchCatalogProduct(lineForMatch, products));
    // Its bottle is not in the catalog: no action to pick. Picked, it would record an injection with no product on the materials record.
    if (meta?.exactCatalogName && meta.treatmentApplied !== false && !product) return [];
    const kind = actionKindForLine(line, product);
    // De-branded lines (have lineMeta) display their own text — do NOT run
    // actionLabel, which appends the matched product's brand name and re-leaks
    // it. Product stays attached below for selection/material tracking.
    const label = meta ? line.raw : actionLabel(kind, line, product);
    return [{
      id: `${programKey || 'protocol'}_${visit?.visit || 'visit'}_${index}`,
      kind,
      label,
      note: label,
      raw: line.raw,
      role: line.role,
      conditional: !!line.conditional,
      // Prefer explicit metadata; fall back to the keyword classifier for legacy lines.
      scope: meta?.scope || actionScopeForLine(line, product),
      treatmentApplied: meta?.treatmentApplied != null ? meta.treatmentApplied : actionTreatmentApplied(kind, line),
      // A line with its label's rate for this pest prefills and reviews at that rate (protocol-label-rate.js). The line's own
      // completion method wins over the catalog's, as on the completion defaults: a crack-and-crevice line never falls to the
      // inferred perimeter spray and its 4 oz pest default.
      product: product ? {
        ...serializeProtocolProduct(product),
        ...(meta?.completionApplicationMethod ? { method: meta.completionApplicationMethod } : {}),
        // A blank rate when a booked add-on's card lists the product too (completion-product-defaults.js labelRateFor).
        ...completionRateFields(labelRateFor(meta, addonHints), product),
      } : null,
    }];
  });
}

async function getProtocolProducts() {
  const products = await db('products_catalog')
    .where(function () {
      this.where({ active: true }).orWhereNull('active');
    })
    // As the closeout form's own list: it refuses a product hidden from technicians, so none is suggested.
    .where(function selectableOrUnknown() { this.where('tech_selectable', true).orWhereNull('tech_selectable'); })
    .select(
      'id', 'name', 'category', 'active_ingredient', 'moa_group',
      'frac_group', 'irac_group', 'hrac_group',
      'analysis_n', 'analysis_p', 'analysis_k',
      'default_rate_per_1000', 'rate_unit', 'default_rate', 'default_unit', 'application_method',
      'best_price', 'cost_per_unit', 'cost_unit', 'container_size', 'unit_size_oz', 'needs_pricing',
      'mixing_order_category', 'mixing_instructions',
      'label_verified_at', 'rainfast_minutes', 'rei_hours',
      'labeled_turf_species', 'excluded_turf_species',
      'requires_surfactant', 'allows_surfactant',
      'label_source_note', 'label_url', 'sds_url', 'epa_reg_number', 'manufacturer',
      'ppe_required', 'signal_word', 'compatibility_notes', 'pollinator_precautions',
      'ppe_text', 'reentry_text', 'do_not_tank_mix_with', 'irrigation_notes',
    )
    .catch(() => []);

  if (!products.length) return products;

  // Protocol lines reference products by shorthand ("High Mn Combo",
  // "Three-Way") that only resolves through product_aliases; matching
  // without them leaves most shorthand lines unmatched.
  const productIds = products.map((product) => product.id).filter(Boolean);
  const aliases = productIds.length
    ? await db('product_aliases')
      .whereIn('product_id', productIds)
      .select('product_id', 'alias_name')
      .catch(() => [])
    : [];
  const aliasesByProduct = aliases.reduce((acc, row) => {
    if (!acc[row.product_id]) acc[row.product_id] = [];
    acc[row.product_id].push(row.alias_name);
    return acc;
  }, {});

  return products.map((product) => ({
    ...product,
    aliases: aliasesByProduct[product.id] || [],
  }));
}

function calibrationAllowedForScope(row, { scopeByTechnician = false, technicianId = null } = {}) {
  if (!scopeByTechnician) return true;
  return !row.technician_id || (technicianId && String(row.technician_id) === String(technicianId));
}

async function getActiveCalibration(equipmentSystemId, { calibrationId = null, scopeByTechnician = false, technicianId = null } = {}) {
  const query = db('equipment_calibrations as ec')
    .join('equipment_systems as es', 'ec.equipment_system_id', 'es.id')
    .where('ec.active', true)
    .where('es.active', true)
    .select(
      'ec.*',
      'es.name as system_name',
      'es.system_type',
      'es.tank_capacity_gal',
      'es.default_application_type',
    )
    .orderByRaw("case when es.name ilike '110-Gallon Spray Tank #1%' then 0 when es.system_type = 'tank' then 1 else 2 end")
    .orderBy('es.name', 'asc');

  if (calibrationId) query.where('ec.id', calibrationId);
  if (equipmentSystemId) query.where('ec.equipment_system_id', equipmentSystemId);
  if (scopeByTechnician && !calibrationId) {
    const rows = await query.catch(() => []);
    const list = Array.isArray(rows) ? rows : [];
    return list.find((row) => calibrationAllowedForScope(row, { scopeByTechnician, technicianId })) || null;
  }
  return query.first().catch(() => null);
}

function sheetTechnicianScope(req, scheduled, pickedRigId) {
  const isTech = isTechnicianRequest(req);
  const visitTechId = scheduled?.technician_id || null;
  const scopeByTechnician = isTech || Boolean(scheduled && (!pickedRigId || visitTechId));
  const viewerTechId = isTech ? (req.technicianId || null) : null;
  const technicianId = !pickedRigId && scheduled ? visitTechId : (viewerTechId || visitTechId);
  return { scopeByTechnician, technicianId };
}

async function loadSheetCalibration(req, scheduled) {
  const pickedRigId = req.query.equipmentSystemId || null;
  const assignedSystemId = await assignedRigId(scheduled);
  const rigId = pickedRigId || assignedSystemId;
  const storedPin = scheduled?.assigned_calibration_id || null;
  const keepPin = Boolean(storedPin && (!pickedRigId || !assignedSystemId || String(pickedRigId) === String(assignedSystemId)));
  const calibrationId = keepPin ? storedPin : null;
  const techScope = sheetTechnicianScope(req, scheduled, pickedRigId);
  const calibration = await getActiveCalibration(rigId, { calibrationId, ...techScope });
  const unresolvedPinRigId = calibrationId && !calibration ? (rigId || '__unknown__') : null;
  const unresolvedRigId = !calibration && (rigId || calibrationId) ? (rigId || '__unknown__') : null;
  const calibrationScope = {
    ...techScope,
    ...(unresolvedPinRigId ? { unresolvedPinRigId } : {}),
    ...(unresolvedRigId ? { unresolvedRigId } : {}),
  };
  return { rigId, calibration, calibrationScope };
}

// The sprayer line of each other big tank the sheet names an amount for (tankOptions: no sprayer picked, the tanks differ).
function otherTankLines(calibration, bigTanks, items) {
  if (!items.some((item) => item.tankAmounts?.tankOptions)) return [];
  return bigTanks.filter((tank) => tank.equipment_system_id !== calibration?.equipment_system_id)
    .map((tank) => sprayerTestWarning(tank, { code: 'other_tank_calibration_overdue_or_estimated', noteCode: 'other_tank_sprayer_number' }))
    .filter(Boolean);
}

// A visit's own rig: its assigned equipment system, else the system of its assigned calibration (a visit can carry only that, as
// the job card reads it); null for none.
async function assignedRigId(scheduled) {
  if (scheduled?.assigned_equipment_system_id) return scheduled.assigned_equipment_system_id;
  if (!scheduled?.assigned_calibration_id) return null;
  const row = await db('equipment_calibrations').where({ id: scheduled.assigned_calibration_id }).first('equipment_system_id').catch(() => null);
  return row?.equipment_system_id || null;
}

// Every active 110 gal tank's active calibration, tank #1 first (as getActiveCalibration orders them).
async function getActiveBigTanks(scope = {}) {
  if (scope.unresolvedPinRigId) return [];
  const rows = await db('equipment_calibrations as ec')
    .join('equipment_systems as es', 'ec.equipment_system_id', 'es.id')
    .where({ 'ec.active': true, 'es.active': true, 'es.system_type': 'tank' })
    .where('es.tank_capacity_gal', BIG_TANK_CAPACITY_GAL)
    .select('ec.*', 'es.name as system_name', 'es.system_type', 'es.tank_capacity_gal')
    .orderByRaw("case when es.name ilike '110-Gallon Spray Tank #1%' then 0 else 1 end")
    // No catch: a failed read fails the sheet, never one tank's number shown as if it were the only tank.
    .orderBy('es.name', 'asc');
  return Array.isArray(rows) ? rows.filter((row) => calibrationAllowedForScope(row, scope)) : [];
}
const BIG_TANK_CAPACITY_GAL = 110;

// The 4 gal FlowZone backpack's active calibration, for the tank sheet's "FlowZone 4 gal" amounts (lawn-tank-reference.js): the
// sprayer is found by what it is (an active backpack system, 4 gal, named FlowZone), never by name order. With more than one, a field
// verified test first, then the newest test. A FlowZone picked as the rig (`selected`) sizes its own fill. null when none is on file.
const isFlowZone4Gal = (row) => row.system_type === 'backpack' && Number(row.tank_capacity_gal) === 4 && /flow\s*zone/i.test(row.system_name || '');
const newestTestFirst = (a, b) => (b.calibration_status === 'field_verified') - (a.calibration_status === 'field_verified')
  || new Date(b.calibrated_at || 0) - new Date(a.calibrated_at || 0);
async function isFlowZoneSystem(equipmentSystemId) {
  if (!equipmentSystemId || equipmentSystemId === '__unknown__') return true;
  const sys = await db('equipment_systems')
    .where({ id: equipmentSystemId })
    .first('system_type', 'tank_capacity_gal', 'name as system_name')
    .catch(() => null);
  return !sys || isFlowZone4Gal(sys);
}

async function getBackpackCalibration(selected, scope = {}) {
  if (selected && isFlowZone4Gal(selected)) return selected;
  const blockedRigId = scope.unresolvedRigId || scope.unresolvedPinRigId || null;
  if (blockedRigId && await isFlowZoneSystem(blockedRigId)) return null;
  const rows = await db('equipment_calibrations as ec')
    .join('equipment_systems as es', 'ec.equipment_system_id', 'es.id')
    .where('ec.active', true)
    .where('es.active', true)
    .where('es.system_type', 'backpack')
    .where('es.tank_capacity_gal', 4)
    .where('es.name', 'ilike', '%flow%zone%')
    .select('ec.*', 'es.name as system_name', 'es.system_type', 'es.tank_capacity_gal')
    .catch(() => []);
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => isFlowZone4Gal(row) && calibrationAllowedForScope(row, scope))
    .sort(newestTestFirst)[0] || null;
}

// GET /api/admin/protocols/photos?line=lawn — the Pest ID pictures the owner approved (services/pest-id-photos.js)
router.get('/photos', async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ photos: await pestPhotos.approvedPhotos(req.query.line ? String(req.query.line) : null) });
  } catch (err) { next(err); }
});

// The office list. Only the owner's login adds, approves or removes a picture.
router.get('/pest-photos', requireAdmin, async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ photos: await pestPhotos.allPhotos(), canDecide: ibFullAccess(req) });
  } catch (err) { next(err); }
});
router.get('/pest-photos/subjects', requireAdmin, (req, res) => res.json(pestPhotos.subjects(req.query.name)));

const onePhoto = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } }).single('photo');
const readPhoto = (req, res, next) => onePhoto(req, res, (err) => (err instanceof multer.MulterError
  ? res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Photo exceeds the 10 MB limit' : 'Send one photo' }) : next(err)));
const photoWrite = (write) => async (req, res, next) => {
  try {
    if (req.params.id && !UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid photo id' });
    const { statusCode, ...body } = await write({ id: req.params.id, body: req.body || {}, buffer: req.file?.buffer, by: req.technicianId });
    res.status(statusCode).json(body);
  } catch (err) { next(err); }
};
router.post('/pest-photos', requireFullAccess, readPhoto, photoWrite(pestPhotos.addPhoto));
router.post('/pest-photos/:id/approve', requireFullAccess, photoWrite(pestPhotos.approvePhoto));
router.delete('/pest-photos/:id', requireFullAccess, photoWrite(pestPhotos.removePhoto));

// What Diagnose tells a technician to do about each problem. Only the owner's login reads the list, approves a line or takes it back.
router.get('/diagnose-answers', requireFullAccess, async (_req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ answers: await diagnoseAnswers.allAnswers() });
  } catch (err) { next(err); }
});
const answerWrite = (write) => async (req, res, next) => {
  try {
    const { statusCode, ...body } = await write({ slug: req.params.slug, hash: req.body?.hash, by: req.technicianId });
    res.status(statusCode).json(body);
  } catch (err) { next(err); }
};
router.post('/diagnose-answers/:slug/approve', requireFullAccess, answerWrite(diagnoseAnswers.approveAnswer));
router.delete('/diagnose-answers/:slug/approve', requireFullAccess, answerWrite(diagnoseAnswers.holdAnswer));

// The photo reads Diagnose saved, and the owner's own name for each: how they are proven before a technician is alone with them.
router.get('/diagnose-reads', requireFullAccess, async (_req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ sections: await diagnoseReads.readsForOwner() });
  } catch (err) { next(err); }
});
router.post('/diagnose-reads/:id', requireFullAccess, async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
    const { statusCode, ...body } = await diagnoseReads.nameRead({ id: req.params.id, answer: req.body?.answer });
    return res.status(statusCode).json(body);
  } catch (err) { return next(err); }
});

// GET /api/admin/protocols/seasonal-index
router.get('/seasonal-index', async (req, res, next) => {
  try {
    const month = parseInt(req.query.month || new Date().getMonth() + 1);
    const { service_line } = req.query;
    let query = db('seasonal_pest_index').where({ month });
    if (service_line) query = query.where({ service_line });
    const index = await query.orderBy('sort_order');
    res.json({ month, pests: index });
  } catch (err) { next(err); }
});

// GET /api/admin/protocols/scripts
router.get('/scripts', async (req, res, next) => {
  try {
    const { scenario, service_line } = req.query;
    let query = db('communication_scripts').where({ active: true });
    if (scenario) query = query.where({ scenario });
    if (service_line) query = query.where(function () { this.where({ service_line }).orWhere({ service_line: 'general' }); });
    const scripts = await query.orderBy('sort_order');
    res.json({ scripts });
  } catch (err) { next(err); }
});

// GET /api/admin/protocols/equipment
router.get('/equipment', async (req, res, next) => {
  try {
    const { service_type, service_line } = req.query;
    let query = db('equipment_checklists');
    if (service_line) query = query.where({ service_line });
    if (service_type) query = query.whereILike('service_type', `%${service_type}%`);
    const checklists = await query;
    res.json({ checklists: checklists.map(c => ({
      ...c, checklist_items: typeof c.checklist_items === 'string' ? JSON.parse(c.checklist_items) : c.checklist_items,
    }))});
  } catch (err) { next(err); }
});

// The product hints the booked visit's add-on cards list (addonCardHints); none with no visit named. A visit this viewer may not see
// reads as unknown, so no card rate prefills.
async function bookedAddonHints(req, protocols) {
  const id = String(req.query.visitId || '');
  if (!UUID_RE.test(id)) return new Set();
  const seen = await technicianCurrentVisitFilter(req, db('scheduled_services').where({ 'scheduled_services.id': id })).first('scheduled_services.id');
  return seen ? addonCardHints(db, id, protocols) : null;
}

// The card for a service name, read the way the job card reads it. ?visitId= names the booked visit the screen is open on (one this
// viewer may see): its catalog service key decides the program before its name does, and a visit booked as a follow-up of a finished
// visit (its name is a copy of that visit's) gets the program's follow-up card, as does a later visit of a package booked up front
// (protocol-package-stage.js). With no visit, the name alone decides, as before.
// What a service with no card shows (owner pick D18, 2026-11-25; protocol-matcher.js reason no_protocol).
// The Waves Assessment's catalog key (protocol-matcher.js assessment rule).
const ASSESSMENT_KEY = 'lawn_inspection';
const NO_CARD_NOTE = 'Inspection only, no product: this service has no protocol card.';
async function matchForBookedVisit(req, protocols, serviceType) {
  const id = String(req.query.visitId || '');
  const visit = UUID_RE.test(id)
    ? await technicianCurrentVisitFilter(req, db('scheduled_services').where({ 'scheduled_services.id': id }))
      .leftJoin('services', 'scheduled_services.service_id', 'services.id')
      .first(
        'scheduled_services.id',
        'scheduled_services.recurring_parent_id', 'scheduled_services.recurring_ongoing',
        ...ROTATION_COLUMNS.map((column) => `scheduled_services.${column}`), ...CARD_COLUMNS.map((column) => `scheduled_services.${column}`),
        db.raw('COALESCE(scheduled_services.service_key_snapshot, services.service_key) as service_key'),
      )
    : null;
  const match = matchServiceProtocol(protocols, serviceType, { serviceKey: visit ? await bookedCardKey(db, visit, visit.service_key) : null, month: req.query.month || null });
  return followupVisitMatch(match, visit?.followup_source_service_id != null || await isLaterPackageVisit(db, visit, { protocols }));
}

// A lawn name sends a close-out to the lawn month's applications, except a booked Waves Assessment: its catalog key
// (lawn_inspection) gives it the Assessment card under any lawn name ("Lawn Inspection", the row's name before its rename,
// or a visit renamed by hand). The close-out keys the same visit off the lawn flow (SchedulePage.jsx lineTypeFor). A lawn
// close-out with a visit costs one key read; with no visit the name decides.
async function takesLawnApplications(req, serviceType) {
  const name = normalizeText(serviceType);
  if (!name.includes('lawn') && !name.includes('turf')) return false;
  const id = String(req.query.visitId || req.query.scheduledServiceId || '');
  if (!UUID_RE.test(id)) return true;
  // A failed read fails the request, as the lawn close-out's own visit read does: the close-out shows the actions as
  // unavailable and can retry, never a lawn application list for a visit that may be an assessment.
  const row = await technicianCurrentVisitFilter(req, db('scheduled_services').where({ 'scheduled_services.id': id }))
    .leftJoin('services', 'scheduled_services.service_id', 'services.id')
    .first('scheduled_services.service_key_snapshot', 'services.service_key');
  return (row?.service_key_snapshot || row?.service_key) !== ASSESSMENT_KEY;
}

// GET /api/admin/protocols/match — best service template plus full program fallback.
router.get('/match', async (req, res, next) => {
  try {
    const protocols = { ...require('../config/protocols.json'), lawn: lawnProtocols() };
    const serviceType = req.query.serviceType || req.query.service_type || '';
    // Month-keyed programs (tree & shrub) pick the appointment month's visit.
    // Passed raw, not through monthAbbr: an unusable month must keep the rule
    // visit, never default to today's month.
    const result = await matchForBookedVisit(req, protocols, serviceType);

    // A service with no card (owner pick D18): an answer, not a failed read. The panel shows no service protocol.
    if (result.reason === 'no_protocol') {
      return res.json({ serviceType, programKey: null, program: null, matchedVisit: null, matched: false, reason: result.reason, note: NO_CARD_NOTE });
    }
    if (!result.program) return res.status(404).json({ error: 'Protocol program not found' });

    res.json(protocolCatalogForViewer(req, {
      serviceType,
      programKey: result.programKey,
      program: programToRead(result.program),
      matchedVisit: visitToRead(result.matchedVisit),
      matched: result.matched,
      reason: result.reason,
    }));
  } catch (err) { next(err); }
});

// Protocol visit text mixes product applications with scout/task/expectation
// lines that never resolve to a catalog row by design. Only unmatched lines
// carrying a "($N...)" cost tag — the protocol convention for a priced
// product application — indicate a real catalog/alias gap.
function isPricedProtocolLine(raw) {
  return /\(\s*\$\s*\d/.test(raw || '');
}

function unmatchedPricedProtocolLines(items) {
  return items
    .filter((item) => !item.matched && isPricedProtocolLine(item.raw))
    .map((item) => item.raw);
}

// GET /api/admin/protocols/lawn-mix — generic tech-facing protocol preview.
// Owner-only projection for lawn-mix (ADMIN-BUG-R44): neither this route nor
// command-center below applied the file's own viewerSeesPricing rule, so a
// technician received the vendor purchase price (bestPrice/costPerUnit) of
// every protocol product plus the per-line and whole-job material-cost
// (COGS) total — the same data the 2026-08-25 inventory role lockdown made
// owner-only. Technicians keep the recipe (rates, mixing order, label
// fields); pricing/materialCost fields are stripped.
function protocolCatalogForViewer(req, payload) {
  if (viewerSeesPricing(req)) return { ...payload, viewerRole: 'admin' };
  return { ...deepStripPriceTokens(stripOwnerOnlyProtocolCostFields(payload)), viewerRole: 'technician' };
}

// A SOP, with the stock picture of each piece of its equipment. Added for the screen only: a saved SOP never holds a picture.
function sopForViewer(req, sop) {
  const shown = protocolCatalogForViewer(req, sop);
  // Customer prices are for every technician (owner 2026-12-23), so the list is put back whole after the cost words are taken out.
  return { ...shown, ...(shown.gear && { gear: withGearPhotos(shown.gear) }), ...(sop.priceList && { priceList: sop.priceList }) };
}

function stripLawnMixItemPricing(item) {
  const stripMix = (mix) => {
    if (!mix) return mix;
    const { materialCost: _materialCost, materialCostSource: _materialCostSource, materialCostDetail: _materialCostDetail, ...rest } = mix;
    return rest;
  };
  let product = item.product;
  if (product) {
    const { bestPrice: _bestPrice, costPerUnit: _costPerUnit, costUnit: _costUnit, needsPricing: _needsPricing, ...rest } = product;
    product = rest;
  }
  return {
    ...item,
    raw: stripPriceTokensFromText(item.raw),
    product,
    jobMix: stripMix(item.jobMix),
    fullTankMix: stripMix(item.fullTankMix),
    plannedMix: stripMix(item.plannedMix),
    plannedFullTankMix: stripMix(item.plannedFullTankMix),
  };
}

// The catalog fields a tank-sheet row shows: [out, source, fallback, transform].
// A fallback replaces a falsy value (null, [] ...); no fallback copies the value;
// a transform runs instead of both.
const toNumberOrNull = (value) => (value != null ? Number(value) : null);
const LAWN_MIX_PRODUCT_FIELDS = [
  ['id', 'id'], ['name', 'name'], ['category', 'category'], ['activeIngredient', 'active_ingredient'],
  ['labelVerifiedAt', 'label_verified_at', null],
  ['bestPrice', 'best_price', null, toNumberOrNull], ['costPerUnit', 'cost_per_unit', null, toNumberOrNull],
  ['costUnit', 'cost_unit', null], ['containerSize', 'container_size', null],
  ['unitSizeOz', 'unit_size_oz', null, toNumberOrNull], ['needsPricing', 'needs_pricing', null, (v) => v === true],
  ['rainfastMinutes', 'rainfast_minutes', null], ['reiHours', 'rei_hours', null, (v) => v ?? null],
  ['labeledTurfSpecies', 'labeled_turf_species', []], ['excludedTurfSpecies', 'excluded_turf_species', []],
  ['requiresSurfactant', 'requires_surfactant'], ['allowsSurfactant', 'allows_surfactant'],
  ['mixingOrderCategory', 'mixing_order_category'], ['mixingInstructions', 'mixing_instructions'],
  ['labelSourceNote', 'label_source_note'], ['labelUrl', 'label_url', null], ['sdsUrl', 'sds_url', null],
  ['epaRegNumber', 'epa_reg_number', null], ['manufacturer', 'manufacturer', null],
  ['ppeRequired', 'ppe_required', null], ['signalWord', 'signal_word', null],
  ['compatibilityNotes', 'compatibility_notes', null], ['doNotTankMixWith', 'do_not_tank_mix_with', []],
  ['irrigationNotes', 'irrigation_notes', null], ['pollinatorPrecautions', 'pollinator_precautions', null],
  ['ppeText', 'ppe_text', null], ['reentryText', 'reentry_text', null],
];
const lawnMixProductView = (product) => ({
  ...Object.fromEntries(LAWN_MIX_PRODUCT_FIELDS.map(([out, source, fallback, transform]) => [
    out, transform ? transform(product[source]) : (fallback === undefined ? product[source] : (product[source] || fallback)),
  ])),
  groups: Object.fromEntries(['moa', 'frac', 'irac', 'hrac'].map((group) => [group, product[`${group}_group`] || null])),
});

// The rig, derived once: carrier, tank size, the coverage one tank gives, and the equipment view.
function lawnMixRig(calibration) {
  const [carrier, tankCapacity] = ['carrier_gal_per_1000', 'tank_capacity_gal'].map((key) => Number((calibration || {})[key] || 0));
  const tankCoverageSqft = carrier ? (tankCapacity / carrier) * 1000 : 0;
  const equipment = calibration ? {
    equipmentSystemId: calibration.equipment_system_id,
    calibrationId: calibration.id,
    systemName: calibration.system_name,
    systemType: calibration.system_type,
    carrierGalPer1000: carrier,
    tankCapacityGal: tankCapacity || null,
    tankCoverageSqft: tankCoverageSqft ? Math.round(tankCoverageSqft) : null,
    expiresAt: calibration.expires_at || null,
    calibratedAt: calibration.calibrated_at || null,
    calibrationStatus: calibration.calibration_status || null,
  } : null;
  return { carrier, tankCoverageSqft, equipment };
}

// No sprayer picked while the big tanks are on different numbers (owner 2026-11-27): no single rig, carrier, coverage or full-tank
// mix (each tank's comes in equipment.tankOptions and the items' tankAmounts.tankOptions), the name lists every tank; else the one
// rig as lawnMixRig gives it.
function lawnMixRigs(calibration, bigTanks) {
  const rig = lawnMixRig(calibration);
  if (!tanksDiffer(bigTanks) || !rig.equipment) return rig;
  const tankOptions = bigTanks.map((tank) => lawnMixRig(tank).equipment);
  const equipment = {
    ...rig.equipment, equipmentSystemId: null, calibrationId: null, carrierGalPer1000: null, tankCoverageSqft: null,
    systemName: `No sprayer picked: ${tankOptions.map((tank) => tank.systemName).join(' or ')}`, tankOptions,
  };
  return { ...rig, tankCoverageSqft: 0, equipment };
}

// With no single rig (lawnMixRigs), an area mix keeps its product amount but not the first tank's spray volume. A volume the line's
// own row sets (the spring catch-up hose pass: roundsCatchUp.carrierFor) is no rig's, so it stays.
const withoutRigCarrier = (mix) => (mix ? { ...mix, carrierGallons: null } : mix);
function rigNeutralItems(items, equipment) {
  return items.map(({ carrierFromRig, ...item }) => (equipment?.tankOptions && carrierFromRig
    ? { ...item, jobMix: withoutRigCarrier(item.jobMix), plannedMix: withoutRigCarrier(item.plannedMix) } : item));
}

// The sheet's warnings: a missing rig, unmatched priced lines, the required v13 gate notes of the
// selected items (as in the plan), the city hold (or, with no city resolved on the reference tab,
// the restriction on every gated row), then the cadence and limit warnings.
// A Bahia lawn plans from the shared program, so its sheet keeps the lawn's own grass and says which products stay off it and what to use
// instead. A warning, never a block (owner 2026-12-30).
// A sheet opened from a visit goes by that visit's own lawn, and claims nothing when that lawn has no grass on file (the track asked for
// can be the customer's other property). Only a sheet with no visit goes by the track asked for.
async function sheetGrass(track, visit) {
  const grass = visit ? await require('../services/job-card-lawn-grass').visitGrassType(visit.id, db) : track;
  // Its main grass: "St. Augustine with Bahia patches" is a St. Augustine lawn.
  return require('../services/lawn-grass-context').normalizeGrassType(grass) === 'bahia' ? 'bahia' : null;
}
const notOnBahiaWarnings = (lawnGrass, items) => (lawnGrass !== 'bahia' ? [] : items.flatMap(({ product }) => {
  const note = product && require('../config/grass-notes').grassNotes(product.name)?.bahia;
  return note?.stop ? [{ code: 'not_on_bahia', message: `${product.name}: ${note.text}` }] : [];
}));

function lawnMixWarnings({ lawnGrass, calibration, backpack, bigTanks = [], items, selectedItems, municipality, cadenceWarnings, limitCheck }) {
  const warnings = notOnBahiaWarnings(lawnGrass, items);
  if (!calibration) {
    warnings.push({
      code: 'missing_calibration',
      message: 'No sprayer test on file for the selected tank: amounts that need its spray volume are not shown.',
    });
  }
  // An overdue or estimated sprayer test keeps its amounts and says what they assume (owner 2026-11-26: warn, never hide). A standing
  // number with no expiry (owner 2026-11-27) gets a neutral note instead.
  const rigWarning = sprayerTestWarning(calibration, { code: 'calibration_overdue_or_estimated', noteCode: 'sprayer_number' });
  if (rigWarning) warnings.push(rigWarning);
  warnings.push(...otherTankLines(calibration, bigTanks, items));
  const usesBackpackTest = items.some((item) => item.tankAmounts?.backpack4Gal?.carrierSource === 'calibration');
  const backpackWarning = usesBackpackTest && backpack?.equipment_system_id !== calibration?.equipment_system_id
    ? sprayerTestWarning(backpack, { code: 'backpack_calibration_overdue_or_estimated', noteCode: 'backpack_sprayer_number' }) : null;
  if (backpackWarning) warnings.push(backpackWarning);
  const unmatchedPricedLines = unmatchedPricedProtocolLines(items);
  if (unmatchedPricedLines.length) {
    warnings.push({
      code: 'unmatched_product',
      lines: unmatchedPricedLines,
      message: `${unmatchedPricedLines.length} priced protocol line${unmatchedPricedLines.length === 1 ? ' has' : 's have'} no product catalog match; label-rate math is unavailable for: ${unmatchedPricedLines.join(' | ')}`,
    });
  }
  warnings.push(...v13SelectedGateWarnings(selectedItems));
  warnings.push(...v13HoldWarnings(items));
  if (!municipality) warnings.push(...v13NorthPortReferenceWarnings(items));
  warnings.push(...cadenceWarnings, ...limitCheck.warnings);
  return warnings;
}

// The tank-sheet response. A viewer who sees no pricing gets every price stripped (codex round-3 P2:
// ProtocolReferenceTabV2.jsx rendered the now-absent materialCostSummary as "0/N lines priced", a
// stripped-for-role response looking identical to a genuinely-unpriced one; viewerRole lets the
// client tell the difference and hide the Material Cost card and column instead of a fabricated zero).
// The mix safety table's answer for every pair of sprayed products on the sheet (services/product-mix-rules.js checkMix:
// one headline per pair). The sheet's one mix-line helper (ProtocolTankSheet.jsx applicationMethod) decides which products
// share a tank and shows the pairs of that tank. A warning only: it never hides or holds a product or an amount (owner
// 2026-11-26), and a failed check is left out (logged) so the sheet still renders.
// The program's tankMixWith names ("Celsius WG", "Recognition and Fusilade II"), resolved to catalog products the way the v13
// migrations resolve a recipe name: the exact catalog name, else one exact alias; the protocol's short names (NIS) by an explicit
// map to the catalog name. Never a fuzzy or partial match, so a seller word such as LESCO ties to nothing. The tank sheet ties a
// mix and its mix check by these ids only (a product not on the sheet: no tank); a name that resolves to nothing gives [] and the
// sheet says "No rule on file".
const MIX_WITH_ALIASES = { nis: 'LESCO 90/10 Nonionic Surfactant' };
function resolveMixWithName(name, products) {
  return resolveCatalogProductForName(MIX_WITH_ALIASES[name.toLowerCase()] || name, products, { exactOnly: true });
}
function resolveMixWith(items, products) {
  return items.map((item) => {
    const mixWith = item.tankAmounts?.mixWith;
    if (!mixWith) return item;
    const ids = String(mixWith).split(/\s+and\s+|\s*\+\s*|\s*,\s*/i).map((name) => name.trim()).filter(Boolean)
      .map((name) => resolveMixWithName(name, products)?.id).filter((id) => id != null && String(id) !== String(item.product?.id));
    return { ...item, tankAmounts: { ...item.tankAmounts, mixWithProductIds: [...new Set(ids.map(String))] } };
  });
}

async function sheetMixCheck(items) {
  const ids = [...new Set(items.filter((item) => item.product && item.tankAmounts?.application !== 'spreader').map((item) => String(item.product.id)))];
  if (ids.length < 2) return null;
  try {
    const { pairs } = await mixRules.checkMix(ids, { max: ids.length });
    return {
      pairs: pairs.map(({ productAId, productAName, productBId, productBName, verdict, reason, jarTestRequired }) => ({
        productAId, productAName, productBId, productBName, verdict, reason, jarTestRequired,
      })),
    };
  } catch (err) {
    logger.warn(`[admin-protocols] lawn-mix mix check failed: ${err.message}`);
    // The sheet says so in one line; products and amounts still show.
    return { status: 'unavailable', pairs: [] };
  }
}

function lawnMixResponse({ seesPricing, lawnGrass, trackKey, track, month, visit, equipment, areaSqft, materialCostSummary, items, selectedItems, products, warnings, blocks, limitCheck, mixable = () => true, mixInput = null, bermudaOrder = {}, extraBlocks = [], mixCheck = null }) {
  const view = seesPricing ? (list) => list : (list) => list.map(stripLawnMixItemPricing);
  const payload = {
    track: { key: trackKey, name: track.name, ...(lawnGrass === 'bahia' ? { lawnGrass: 'Bahia' } : {}) },
    month,
    viewerRole: seesPricing ? 'admin' : 'technician',
    visit: {
      visit: visit.visit,
      objective: visit.notes,
      primary: visit.primary,
      secondary: visit.secondary,
      tiers: visit.tiers,
    },
    equipment,
    areaSqft,
    materialCostSummary: seesPricing ? materialCostSummary : null,
    items: view(items),
    selectedItems: view(selectedItems),
    mixingOrder: blocks.length ? [] : buildMixOrder(selectedItems.filter(mixable).map(mixInput || ((item) => ({
      raw: item.raw,
      product: products.find((p) => String(p.id) === String(item.product?.id)) || null,
    }))), limitCheck.capped),
    ...bermudaOrder,
    warnings,
    blocks: [...blocks, ...limitCheck.blocks, ...extraBlocks],
    mixCheck,
  };
  return seesPricing ? payload : deepStripPriceTokens(payload);
}

// A 9x rounds visit on the tank sheet (lib: waveguard-plan-engine roundRouting; null for every other visit, which these leave as they were):
// the month of the appointment's own date (what Bermuda removal reads), the round's program recipe, the gate-context fields and the staged
// rows (the round window's, with the weed rows of the real date's window and Bermuda removal's step rows of the appointment month's window).
const roundsAppointmentMonth = (rounds, month) => (rounds ? MONTH_ABBR[rounds.realMonth - 1] : month);
function roundsRecipe(rounds, track, month, recipeVisit) {
  if (!rounds) return { month, recipeVisit };
  const stepMonth = MONTH_ABBR[rounds.month - 1];
  return { month: stepMonth, recipeVisit: track.visits?.find((v) => v.month === stepMonth) || recipeVisit };
}
const roundsGateContext = (rounds, holdRoundsNitrogen) => ({
  ...(rounds ? { spotMonthNumber: rounds.spotMonth, realMonthNumber: rounds.realMonth } : {}),
  ...(holdRoundsNitrogen ? { holdRoundsNitrogen: true } : {}),
});
async function loadSheetRows(trackKey, month, { rounds, appointmentMonth, rowOptions, stepActive, catchUp = false }) {
  if (!rounds) return loadV13RowsForMonth(db, trackKey, month, rowOptions);
  // `catchUp`: the March window's Dimension 2EW row joins the round's rows (lawn-rounds-catchup.js).
  const rows = await loadV13RowsForMonth(db, trackKey, month, { ...rowOptions, spotMonth: rounds.spotMonth, catchUp });
  if (!stepActive || appointmentMonth === month) return rows;
  // Round 3 in April reads February's window: the step's rows are the APPOINTMENT month's window's, in place of the round window's own
  // step rows (as the plan reads them, withStepProducts).
  const stepRows = [...new Set((await loadV13RowsForMonth(db, trackKey, appointmentMonth, rowOptions)).values())].filter(bermudaRemoval.isStepRow);
  return bermudaRemoval.rowsByProduct(bermudaRemoval.withStepProducts([...new Set(rows.values())], stepRows));
}

// The sheet's catch-up line (lawn-rounds-catchup.js), settled by the plan's own decision (settleCatchUpForVisit): a line with no active product, no
// linked row that calculates, or a reached limit leaves with a warning. v13 not live: the line leaves. No catch-up line: the inputs.
async function settleSheetCatchUp(items, { v13Active, scheduled, v13Rows, nutrientTargets }) {
  if (v13Active) return settleCatchUpForVisit(db, scheduled, items, v13Rows, nutrientTargets);
  return { items: items.filter((item) => !roundsCatchUp.isCatchUpItem(item)), warnings: [] };
}

function sendPdf(res, { buffer, filename }) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  return res.send(buffer);
}

// The sheet, with the address of its PDF: the same request with pdf=1, which answers that same sheet as a PDF. A track with no safety rules of its own has the ones the screen shows for it.
async function sendLawnMix(req, res, plan) {
  if (req.query.pdf !== '1') return res.json({ ...plan, pdfUrl: `/api/admin/protocols/lawn-mix?${new URLSearchParams({ ...req.query, pdf: '1' })}` });
  const { key } = plan.track;
  return sendPdf(res, await tankSheetPdf(plan, lawnProtocols()[key].safety_rules || TRACK_SAFETY_RULES[key] || []));
}

router.get('/lawn-mix', async (req, res, next) => {
  try {
    const trackKey = plannedLawnTrack(TRACK_MAP[req.query.track] || req.query.track || 'st_augustine');
    const track = lawnProtocols()?.[trackKey];
    if (!track) return res.status(404).json({ error: 'Lawn protocol track not found' });

    let month = monthAbbr(req.query.month);
    let recipeVisit = track.visits?.find((v) => v.month === month);
    if (!recipeVisit) return res.status(404).json({ error: 'Protocol visit not found for month' });
    // The visit the sheet is opened from (?scheduledServiceId=): its plan picks a cadence-
    // dependent step (v13 April, 9x; ?visitsPerYear= overrides it) and its customer,
    // property and date decide the application limits. With no visit (the reference tab)
    // the sheet keeps the 12x step, warns, and checks no limits.
    const scheduled = await loadVisitForPlan(db, req.query.scheduledServiceId, (q) => technicianCurrentVisitFilter(req, q));
    const lawnGrass = await sheetGrass(req.query.track, scheduled);
    // A visit on a 9x rounds series (scheduledServiceId) takes the step of its ROUND whatever month the client sent (the schedule page
    // sends the calendar month): the sheet reads the round's step and its rows, with the weed and spot rows of the real date.
    const rounds = roundRouting(scheduled, trackKey);
    // The appointment's own month (real date) is kept apart for the flows that follow the date, Bermuda removal's eligibility and its
    // rows: only the program recipe uses the round's month.
    const appointmentMonth = roundsAppointmentMonth(rounds, month);
    ({ month, recipeVisit } = roundsRecipe(rounds, track, month, recipeVisit));
    const { visit: recipeStep, warnings: cadenceWarnings } = await visitForPlan(db, recipeVisit, scheduled, req.query.visitsPerYear, { track, trackKey });
    // The visit the sheet reads: the recipe step, or (the November large patch cut, reclaimed water, GATE_LAWN_DEC_LARGE_PATCH_K) its copy
    // with the cut nitrogen or the swapped bag stated, so the line text, the objective and the amount agree. Only a visit the planner would also
    // plan on v13, and only for the month of the window the plan reads (a visit pinned to an older version, or to another month's window, gets no cut here).
    const scout = {
      conditionFlags: req.query.conditionFlags,
      tetrinoTarget: req.query.tetrinoTarget,
      tetrinoCurrentObservations: req.query.tetrinoCurrentObservations,
      tetrinoPressure: req.query.tetrinoPressure,
      grubTimingEvidence: req.query.grubTimingEvidence,
    };
    const nitrogen = await visitNutrientTargets(db, scheduled, { visit: recipeStep, month, v13Active: await sheetReadsPlansStep(db, scheduled, { trackKey, month }), scout });
    const { visit, targets: nutrientTargets, chinchRate, productSwap } = nitrogen;
    // A line's own declared label rate per gallon (its spot fill on the FlowZone: lawn-tank-reference.js).
    const lineMeta = visit.lineMeta || {};

    const areaSqft = Math.max(0, Number(req.query.lawnSqft || 10000));
    // The picked sprayer, else the visit's own assigned rig (scoped by assigned calibration and technician, matching the plan engine);
    // neither: every active 110 gal tank, so the sheet names each tank's amount when their numbers differ.
    const { rigId, calibration, calibrationScope } = await loadSheetCalibration(req, scheduled);
    const backpack = await getBackpackCalibration(calibration, calibrationScope);
    const bigTanks = rigId || calibrationScope.unresolvedPinRigId ? [] : await getActiveBigTanks(calibrationScope);
    const products = await getProtocolProducts();
    const exactName = track.exact_catalog_names === true;
    const baseLines = parseProtocolLines(visit.primary, 'base', { exactName });
    // GATE_LAWN_BERMUDA_REMOVAL: a sheet opened for a visit (`scheduledServiceId`) carries the
    // April / June bermuda removal step when that visit's account asked for it. The step is
    // one projection (lawn-bermuda-removal.js openStep) shared with the plan and the
    // completion actions; off, every part of it is a no-op and the sheet is the old one.
    const bermuda = await bermudaRemoval.openStep(db, {
      loadVisit: async () => scheduled, trackKey, month: appointmentMonth,
      parseLines: (text, role) => parseProtocolLines(text, role, { exactName }),
      loadRows: (options) => loadV13RowsForMonth(db, trackKey, appointmentMonth, options),
      probeLimits: (probe) => v13VisitLimits(db, scheduled, probe, v13Rows),
      productOf: (id) => products.find((p) => String(p.id) === String(id)) || null,
    });
    // A new customer's first rounds visit in round 3 with no pre-emergent this year carries the spring pre-emergent catch-up line, as the
    // plan does (one decision: lawn-rounds-catchup.js). A failed read is "no catch-up" here; the plan's strict read is the one that throws.
    const catchUpWanted = await roundsCatchUp.catchUpWanted(db, scheduled);
    const conditionalLines = [
      ...parseProtocolLines(visit.secondary, 'conditional', { exactName }), ...bermuda.lines,
      ...roundsCatchUp.catchUpLines(track, (text, role) => parseProtocolLines(text, role, { exactName }), catchUpWanted),
    ];
    const allLines = [...baseLines, ...conditionalLines];

    const matchedLines = resolveProtocolItems(allLines, products, {
      selectedConditionalProductIds: req.query.selectedConditionalProductIds,
      selectedConditionalProductNames: req.query.selectedConditionalProductNames,
      selectedConditionalRaw: req.query.selectedConditionalRaw,
      soilPIndex: req.query.soilPIndex,
      plan: req.query.plan,
      conditionFlags: req.query.conditionFlags,
      propertyFlags: req.query.propertyFlags,
      includePremiumOnly: req.query.includePremiumOnly === 'true',
    });

    // GATE_LAWN_V13: the tank sheet uses the staged protocol's stated rates and
    // nutrient-target derivation, as the plan does; no staged protocol = no sheet.
    let v13Rows;
    try {
      // GATE_LAWN_CHINCH_TETRINO_RATE: the May Tetrino row states the raised rate for a chinch-mapped lawn (same Map back otherwise).
      v13Rows = chinchRateRows(await loadSheetRows(trackKey, month, { rounds, appointmentMonth, rowOptions: bermuda.rowOptions, stepActive: bermuda.info.active, catchUp: catchUpWanted }), chinchRate ?? null);
    } catch (err) {
      if (err.code === 'lawn_v13_protocol_missing') return res.status(409).json({ error: 'The v13 lawn protocol is not loaded for this track', code: err.code });
      throw err;
    }
    // The city the visit is judged under (as the plan resolves it); none for the reference sheet.
    // A product the city bans for this window (North Port Nutra-TECH, June to September) is held
    // back as in the plan: not selected, no amount, the plan's warning.
    const municipality = await loadVisitCity(db, scheduled);
    const holdRoundsNitrogen = roundsNitrogenHold(rounds, municipality);
    const unresolvedTurf = ['mixed', 'unknown'].includes(normalizeText(req.query.grassType || req.query.lawnType));
    let resolvedLines = holdTetrinoWithoutScoutEvidence(matchedLines, v13Rows, scout);
    resolvedLines = holdUnresolvedTurfHerbicides(resolvedLines, v13Rows, unresolvedTurf);
    resolvedLines = holdNorthPortProducts(resolvedLines, v13Rows, municipality, ...(holdRoundsNitrogen ? [{ nitrogen: true }] : []));
    const { carrier, tankCoverageSqft, equipment } = lawnMixRigs(calibration, bigTanks);
    const gateContext = { monthNumber: MONTH_ABBR.indexOf(month) + 1, ...roundsGateContext(rounds, holdRoundsNitrogen), municipality };
    const areaContext = {
      plan: req.query.plan,
      weedPressure: req.query.weedPressure,
      conditionFlags: req.query.conditionFlags,
      propertyFlags: req.query.propertyFlags,
      includePremiumOnly: req.query.includePremiumOnly === 'true',
      isFirstYear: req.query.isFirstYear !== 'false',
    };
    // An apply-alone product selected beside another product is a block: judged
    // first, so the sheet withholds every quantity of the selected products and
    // offers no combined mixing order (the plan does the same).
    const v13Active = lawnV13On();
    // The step is one selection, whole or absent (see openStep / projectBermudaStep).
    resolvedLines = bermuda.select(resolvedLines);
    const settled = await bermuda.settle(resolvedLines, v13Rows);
    // The catch-up is selected and settled like the plan settles it: a line that cannot be applied leaves with a warning, never a block.
    const catchUp = await settleSheetCatchUp(roundsCatchUp.selectCatchUp(settled.items), { v13Active, scheduled, v13Rows, nutrientTargets });
    resolvedLines = catchUp.items;
    // Step blocks are product-scoped and ride the response beside the limit blocks: they
    // never hold the base products' quantities or the mixing order.
    const blocks = v13SelectionBlocks(resolvedLines, (line) => bermudaRemoval.rowFor(v13Rows, line.product.id, line.bermudaStep === true), gateContext);
    // The plan's own application-limit decision for a sheet opened from a visit: a capped
    // product gets no amount and its limit message (a block beside the apply-alone ones, not
    // holding the rest of the mix), a warning-level limit a sheet warning.
    const limitCheck = await v13VisitLimits(db, scheduled, resolvedLines, v13Rows, nutrientTargets);
    // A line the shared label-rate hold covers (its card's rate is for another EPA number): no amount anywhere and no mixing step,
    // only the hold's reason (lawn-tank-reference.js).
    const heldIds = new Set(resolvedLines.filter((line) => line.product && labelRateHoldText(lineMeta[line.raw], line.product)).map((line) => String(line.product.id)));
    const builtItems = resolvedLines.map((line) => {
      const { product, selected } = line;
      // The plan's own decision for a v13 line (unlinked, spot and label-rate rows get
      // no quantity at all; a capped line none either).
      const v13Line = v13Active && product ? v13LineState(product, v13Rows, limitCheck.capped, gateContext, line) : null;
      const v13Row = v13Line?.row;
      const lineCarrier = roundsCatchUp.carrierFor(line, v13Row, carrier);
      const canMix = Boolean(product && !line.fieldHold && !heldIds.has(String(product.id)) && lineCarrier && (!v13Line || v13Line.state === 'calculate') && !(blocks.length && selected));
      const mixAt = (sqft, areaFactor) => calculateProductAmount({
        product, lawnSqft: sqft, carrierGalPer1000: lineCarrier, areaFactor, ...nutrientTargets, ...v13RateOptions(v13Row),
      });
      // A sunny-turf-only row (Tetrino) narrows the whole-lawn line; the sheet has
      // no turf profile, so it takes the half the plan's own default assumes.
      const sizedLine = v13Row?.gates?.sunnyTurfOnly ? { ...line, sunnyTurfOnly: true } : line;
      const areaFactor = effectiveAreaFactor(sizedLine, areaContext);
      // plannedMix mirrors jobMix for unselected conditionals: the mix a tech
      // would put down if the line's trigger fired (rescue threshold met,
      // premium add-on taken). Inspection/scout lines keep a zero factor so a
      // "SKIP" or audit line never shows product math. jobMix stays
      // selected-only: it alone feeds the material-cost summary.
      const plannedAreaFactor = selected
        ? areaFactor
        : effectiveAreaFactor({ ...sizedLine, selected: true }, { ...areaContext, includePremiumOnly: true });
      const mixPair = (sqft, jobFactor, plannedFactor) => {
        const job = canMix && selected ? mixAt(sqft, jobFactor) : null;
        return [job, job || (canMix && plannedAreaFactor > 0 ? mixAt(sqft, plannedFactor) : null)];
      };
      const [jobMix, plannedMix] = mixPair(areaSqft, areaFactor, plannedAreaFactor);
      // A full tank at the line's own spray volume (a catch-up hose pass at 1 gal per 1,000 covers more than the rig's number).
      const [fullTankMix, plannedFullTankMix] = tankCoverageSqft ? mixPair((tankCoverageSqft * carrier) / lineCarrier) : [null, null];
      const tankAmounts = tankReferenceAcrossTanks({ product, item: line, v13Line, nutrientTargets, rig: calibration, backpack, lineMeta: lineMeta[line.raw], tanks: bigTanks });
      return {
        ...planLineFields(line),
        // Gate off: no v13 field at all.
        ...(v13Active ? v13ItemFields(v13Line, gateContext, product, [...nitrogenCutNotes(plannedMix, product, nitrogen), ...chinchTetrinoNotes(v13Row, plannedMix, chinchRate), ...productSwapNotes(product, productSwap, v13Rows), ...roundsCatchUp.catchUpNotes(line)]) : {}),
        matched: !!product,
        // Scout/task/expectation lines carry no "($N)" cost tag and never
        // resolve to a catalog row by design — flag them so the UI can render
        // them as tasks instead of alerting on a missing product match.
        taskLine: !product && !isPricedProtocolLine(line.raw),
        product: product ? lawnMixProductView(product) : null,
        jobMix,
        fullTankMix,
        plannedMix,
        plannedFullTankMix,
        // The tank sheet's per-fill amounts (100 gal, full tank, 4 gal FlowZone): shown for every matched product, with the plan's
        // state as a warning beside them, never in place of them. No job amount or cost reads these.
        tankAmounts,
        // The LESCO spreader number for a line that goes on with the spreader (spreader-settings.js), at the rate the sheet shows.
        spreader: spreaderForTankLine(product, line, tankAmounts),
        // Internal (rigNeutralItems drops it): the spray volume is the rig's, not the line's own row (a catch-up hose pass).
        carrierFromRig: roundsCatchUp.carrierFor(line, v13Row, null) == null,
      };
    });
    const items = resolveMixWith(bermuda.decorate(rigNeutralItems(builtItems, equipment)), products);
    const selectedItems = items.filter((item) => item.selected);
    // A mixing-order input: the line's recipe text, its catalog product, and the step marks.
    const mixInput = (item) => ({
      raw: item.raw,
      bermudaStep: item.bermudaStep,
      unavailable: item.unavailable,
      product: products.find((p) => String(p.id) === String(item.product?.id)) || null,
    });
    const materialCostSummary = summarizeMaterialCost(selectedItems.map((item) => ({
      selected: item.selected,
      product: item.product,
      mix: item.jobMix,
    })));
    const warnings = [...settled.warnings, ...catchUp.warnings, ...lawnMixWarnings({ lawnGrass, calibration, backpack, bigTanks, items, selectedItems, municipality, cadenceWarnings, limitCheck })];

    await sendLawnMix(req, res, lawnMixResponse({
      seesPricing: viewerSeesPricing(req), lawnGrass, trackKey, track, month, visit, equipment, areaSqft, materialCostSummary, items, selectedItems, products, warnings, blocks, limitCheck,
      // The bermuda step: its lines stay out of the base mixing order, its own order and its blocks ride beside.
      mixable: (item) => bermuda.mixable(item) && !heldIds.has(String(item.product?.id)), mixInput, bermudaOrder: bermuda.mixOrderField(items.map(mixInput), blocks.length > 0), extraBlocks: settled.blocks,
      mixCheck: await sheetMixCheck(items),
    }));
  } catch (err) { next(err); }
});

// GET /api/admin/protocols/lawn/active — structured protocol operating layer.
router.get('/lawn/active', async (req, res, next) => {
  try {
    const protocol = await getActiveLawnProtocol(db, {
      grassTrack: req.query.grassTrack || req.query.grass_track || 'st_augustine',
      region: req.query.region || 'swfl',
      protocolKey: req.query.protocolKey || req.query.protocol_key || null,
      planning: true,
    });
    if (!protocol) return res.status(404).json({ error: 'Active lawn protocol not found' });
    res.json({ protocol });
  } catch (err) { next(err); }
});

// GET /api/admin/protocols/lawn/window — month-specific bridge context for
// schedule cards, service reports, assessments, inventory, wiki links.
router.get('/lawn/window', async (req, res, next) => {
  try {
    const serviceDate = req.query.date ? dateOnlyToETNoon(req.query.date) : new Date();
    const context = await getProtocolWindowContext(db, {
      serviceDate,
      grassTrack: req.query.grassTrack || req.query.grass_track || 'st_augustine',
      region: req.query.region || 'swfl',
      planning: true,
    });
    if (!context?.protocol) return res.status(404).json({ error: 'Active lawn protocol not found' });
    res.json({ context: summarizeProtocolContext(context) });
  } catch (err) { next(err); }
});

// GET /api/admin/protocols/completion-actions — targeted completion chips
// derived from the protocol program + matched product catalog rows.
router.get('/completion-actions', async (req, res, next) => {
  try {
    const protocols = { ...require('../config/protocols.json'), lawn: lawnProtocols() };
    const visitOnce = bermudaRemoval.once(() => loadVisitForPlan(db, req.query.scheduledServiceId, (q) => technicianCurrentVisitFilter(req, q)));
    const serviceType = req.query.serviceType || req.query.service_type || '';
    const products = await getProtocolProducts();
    let programKey;
    let program;
    let visit;
    let track = null;
    let month = null;
    // The appointment's own month (real date): Bermuda removal's eligibility and rows follow it, not the round's recipe month.
    let appointmentMonth = null;

    if (await takesLawnApplications(req, serviceType)) {
      programKey = 'lawn';
      const lawnInputs = [req.query.lawnType, req.query.grassType, req.query.track];
      // With a booked visit the active turf profile's grass sets the track, not the request's.
      track = plannedLawnTrack(await bermudaRemoval.trackForVisit(db, visitOnce, lawnTrackFromInput(lawnInputs.find(Boolean))));
      program = lawnProtocols()?.[track];
      month = monthAbbr(req.query.month);
      appointmentMonth = month;
      visit = program?.visits?.find((v) => v.month === month) || program?.visits?.[0] || null;
      // A visit on a 9x rounds series (scheduledServiceId) takes the step of its ROUND, with the round's variant (April's 9x bag, February's
      // 1.0 lb N bag) and the real date's weed and spot lines: the chips state what the plan and the tank sheet state. Any other booked
      // visit keeps its calendar month's step, in its own plan's variant (July's potassium is the 12x plan's alone).
      const roundsVisit = req.query.scheduledServiceId ? await visitOnce() : null;
      const rounds = roundRouting(roundsVisit, track);
      if (rounds) {
        month = MONTH_ABBR[rounds.month - 1];
        appointmentMonth = MONTH_ABBR[rounds.realMonth - 1];
        visit = program?.visits?.find((v) => v.month === month) || visit;
      }
      if (visit) ({ visit } = await visitForPlan(db, visit, roundsVisit, null, { track: program, trackKey: track }));
    } else {
      // Raw month (see /match): an unusable value keeps the rule visit.
      // The lawn close-out sends its visit as scheduledServiceId: a booked assessment under a lawn name is matched by it too.
      const matched = await matchForBookedVisit({ ...req, query: { ...req.query, visitId: req.query.visitId || req.query.scheduledServiceId } }, protocols, serviceType);
      programKey = matched.programKey;
      program = matched.program;
      visit = matched.matchedVisit || program?.visits?.[0];
      // A service with no card (owner pick D18) has no actions and no products to offer: the close-out says so.
      if (matched.reason === 'no_protocol') return res.json({ serviceType, programKey: null, programName: null, visit: null, actions: [], noProtocol: true, note: NO_CARD_NOTE });
    }

    if (!program || !visit) return res.status(404).json({ error: 'Protocol actions not found' });

    // The visit this fallback builds its chips from is the plan's visit: a lawn step rewritten by a rule from the lawn's own data (the
    // November nitrogen cut, the May Tetrino raise, the December large patch bag) goes through the SAME shared decision the plan and the tank
    // sheet use (visitNutrientTargets, for the booked visit and only when the plan would read the same step), so the chips and the objective
    // show exactly what the plan shows. With none of those rules live nothing is read and the visit is the recipe's own object.
    if (programKey === 'lawn' && visitProjectionLive()) {
      const scheduled = await visitOnce();
      ({ visit } = await visitNutrientTargets(db, scheduled, { visit, month, v13Active: await sheetReadsPlansStep(db, scheduled, { trackKey: track, month }) }));
    }

    const exactName = program.exact_catalog_names === true;
    const baseLines = parseProtocolLines(visit.primary, 'base', { exactName });
    // GATE_LAWN_BERMUDA_REMOVAL: with `scheduledServiceId`, a visit whose account asked for
    // bermuda removal gets the step's three actions through the SAME projection as the plan
    // and the tank sheet: the serving v13 window's staged rows must link all three, and
    // neither limited product may be capped or too soon, or none of the three is offered
    // (with a warning). Off, every part of it is a no-op.
    const bermuda = await bermudaRemoval.openStep(db, {
      loadVisit: visitOnce,
      trackKey: track, month: appointmentMonth ?? month,
      parseLines: (text, role) => parseProtocolLines(text, role, { exactName }),
      loadRows: (options) => loadV13RowsForMonth(db, track, appointmentMonth ?? month, options),
      probeLimits: async (probe, rows) => v13VisitLimits(db, await visitOnce(), probe, rows || new Map()),
      productOf: (id) => serializeProtocolProduct(products.find((p) => String(p.id) === String(id)) || null),
      reportLimitWarnings: true,
    });
    const actionLines = [...baseLines, ...parseProtocolLines(visit.secondary, 'conditional', { exactName }), ...bermuda.lines];
    const settled = await bermuda.settle(bermuda.tagActions(buildCompletionActions({
      lines: actionLines,
      products,
      programKey,
      visit,
      // The booked visit's add-ons (?visitId=, a visit this viewer may see): a product another booked card lists prefills no card rate.
      addonHints: await bookedAddonHints(req, protocols),
    }), actionLines));
    const actions = bermuda.decorate(settled.items);
    // GATE_LAWN_V13: this fallback never sizes a lawn product from the catalog defaults
    // (January Nutra-TECH is 6 fl oz in the v13 program, not the catalog's 12; spot
    // products have no amount). Amounts come from the visit plan's completion defaults,
    // the single source; the actions carry products with no rates.
    const noRates = (action) => (action.product ? { ...action, product: { ...action.product, ...NO_PRODUCT_RATES } } : action);
    const v13Extra = programKey === 'lawn' && lawnV13On()
      ? { actions: actions.map(noRates), note: 'The v13 program takes its amounts from the visit plan; these actions list products with no amounts.' }
      : {};

    res.json(protocolCatalogForViewer(req, {
      serviceType,
      programKey,
      track,
      month,
      programName: program.name,
      visit: {
        visit: visit.visit,
        month: visit.month,
        objective: visit.notes,
      },
      actions,
      ...settled.warningFields,
      ...v13Extra,
    }));
  } catch (err) { next(err); }
});

// POST /api/admin/protocols/lawn/drafts — clone active protocol into editable draft.
router.post('/lawn/drafts', requireAdmin, async (req, res, next) => {
  try {
    const draft = await db.transaction(async (trx) => {
      const active = await trx('lawn_protocols')
        .where({
          protocol_key: req.body.protocolKey || 'swfl_st_augustine_10_10',
          status: 'active',
        })
        .orderBy('effective_from', 'desc')
        .first();
      if (!active) {
        const err = new Error('Active lawn protocol not found');
        err.statusCode = 404;
        throw err;
      }
      return cloneProtocolDraft(trx, active, req);
    });
    res.status(201).json({ success: true, draft });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// POST /api/admin/protocols/lawn/drafts/:id/publish — promote draft to active protocol.
router.post('/lawn/drafts/:id/publish', requireAdmin, async (req, res, next) => {
  try {
    const published = await db.transaction(async (trx) => {
      const draft = await trx('lawn_protocols').where({ id: req.params.id }).forUpdate().first();
      if (!draft) {
        const err = new Error('Draft protocol not found');
        err.statusCode = 404;
        throw err;
      }
      if (draft.status !== 'draft') {
        const err = new Error('Only draft protocols can be published');
        err.statusCode = 400;
        throw err;
      }
      // Hold the reviewed baseline through comparison and activation.
      const active = await trx('lawn_protocols').where({ protocol_key: draft.protocol_key, status: 'active' }).forUpdate().first();
      if (!active) {
        const err = new Error('Active protocol changed during publication. Reload and retry.');
        err.statusCode = 409;
        throw err;
      }
      const validation = await validateLawnProtocolForPublish(trx, draft.id);
      if (!validation.canPublish) {
        const err = new Error('Draft protocol failed publish validation');
        err.statusCode = 409;
        err.details = validation;
        throw err;
      }

      await trx('lawn_protocols')
        .where({ protocol_key: draft.protocol_key, status: 'active' })
        .update({ status: 'archived', effective_to: new Date(), updated_at: new Date() });

      const [row] = await trx('lawn_protocols')
        .where({ id: draft.id })
        .update({
          status: 'active',
          effective_from: req.body.effectiveFrom || new Date(),
          effective_to: null,
          updated_at: new Date(),
        })
        .returning('*');

      await logProtocolAudit(trx, req, {
        protocolId: row.id,
        entityType: 'protocol',
        entityId: row.id,
        action: 'publish',
        before: draft,
        after: row,
        metadata: { route: 'lawn/drafts/:id/publish' },
      });
      return row;
    });
    res.json({ success: true, protocol: published });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, validation: err.details || null });
    next(err);
  }
});

// GET /api/admin/protocols/lawn/command-center — office operating view that
// connects treatment plans, inventory, service reports, assessments, and wiki.
// Admin-only (ADMIN-BUG-R44): hands back vendor purchase price/vendor for
// every mapped product, colleagues' staff emails in the audit trail, and
// unpublished draft protocol versions — this Service Library screen is not
// in TECH_ALLOWED_PATH_PREFIXES (no technician UI reaches it), so it is an
// owner surface end to end rather than a per-field projection.
router.get('/lawn/command-center', requireAdmin, async (req, res, next) => {
  try {
    const serviceDate = req.query.date ? dateOnlyToETNoon(req.query.date) : new Date();
    const protocolId = req.query.protocolId || null;
    const context = await getProtocolWindowContext(db, { serviceDate, protocolId });
    const structured = summarizeProtocolContext(context);
    if (!structured) return res.status(404).json({ error: 'Lawn protocol not found' });

    const productIds = (structured.products || []).map((p) => p.productId).filter(Boolean);
    const catalogRows = productIds.length
      ? await db('products_catalog')
        .whereIn('id', productIds)
        .select(
          'id',
          'name',
          'category',
          'active_ingredient',
          'best_vendor',
          'best_price',
          'inventory_on_hand',
          'inventory_unit',
          'low_stock_threshold',
          'label_verified_at',
          'label_url',
          'sds_url',
        )
        .catch(() => [])
      : [];
    const catalogById = new Map(catalogRows.map((row) => [String(row.id), row]));
    const products = (structured.products || []).map((product) => {
      const catalog = product.productId ? catalogById.get(String(product.productId)) : null;
      return {
        ...product,
        inventory: {
          mapped: !!catalog,
          status: stockStatusForProduct(catalog),
          onHand: catalog?.inventory_on_hand != null ? Number(catalog.inventory_on_hand) : null,
          unit: catalog?.inventory_unit || null,
          lowStockThreshold: catalog?.low_stock_threshold != null ? Number(catalog.low_stock_threshold) : null,
          bestVendor: catalog?.best_vendor || null,
          bestPrice: catalog?.best_price != null ? Number(catalog.best_price) : null,
          labelVerifiedAt: catalog?.label_verified_at || null,
          labelUrl: catalog?.label_url || null,
          sdsUrl: catalog?.sds_url || null,
        },
      };
    });

    let completionStats = {
      completions30d: 0,
      missingRequired30d: 0,
      skippedProducts30d: 0,
      recent: [],
    };
    if (await db.schema.hasTable('lawn_protocol_service_completions')) {
      const since = new Date();
      since.setDate(since.getDate() - 30);
      // Protocol compliance counts only protocol-attributed rows: under
      // GATE_LAWN_ACTUALS_LEDGER the table also holds one-time / commercial
      // lawn visits with no protocol, which are not protocol completions.
      const [totalRow, missingRow] = await Promise.all([
        db('lawn_protocol_service_completions')
          .where('created_at', '>=', since)
          .whereNotNull('protocol_key')
          .count('id as count')
          .first(),
        db('lawn_protocol_service_completions')
          .where('created_at', '>=', since)
          .whereNotNull('protocol_key')
          .whereRaw("jsonb_array_length(coalesce(missing_required_tasks, '[]'::jsonb)) > 0")
          .count('id as count')
          .first()
          .catch(() => ({ count: 0 })),
      ]);
      const skippedRow = await db('lawn_protocol_product_actuals as lppa')
        .join('lawn_protocol_service_completions as lpsc', 'lppa.lawn_protocol_service_completion_id', 'lpsc.id')
        .where('lpsc.created_at', '>=', since)
        .whereNotNull('lpsc.protocol_key')
        .where('lppa.status', 'skipped')
        .count('lppa.id as count')
        .first()
        .catch(() => ({ count: 0 }));
      const recent = await db('lawn_protocol_service_completions')
        .select('id', 'service_record_id', 'window_title', 'treated_sqft', 'carrier_gal_per_1000', 'missing_required_tasks', 'created_at')
        .whereNotNull('protocol_key')
        .orderBy('created_at', 'desc')
        .limit(5)
        .catch(() => []);
      completionStats = {
        completions30d: Number(totalRow?.count || 0),
        missingRequired30d: Number(missingRow?.count || 0),
        skippedProducts30d: Number(skippedRow?.count || 0),
        recent,
      };
    }

    const recentAudit = await db('lawn_protocol_audit_log')
      .where({ lawn_protocol_id: context.protocol.id })
      .orderBy('created_at', 'desc')
      .limit(20)
      .select(
        'id',
        'entity_type',
        'entity_id',
        'action',
        'changed_fields',
        'actor_name',
        'actor_email',
        'created_at',
        'metadata',
      )
      .catch(() => []);

    const drafts = await db('lawn_protocols')
      .where({ protocol_key: context.protocol.protocol_key, status: 'draft' })
      .orderBy('updated_at', 'desc')
      .select('id', 'version', 'name', 'updated_at', 'created_at')
      .catch(() => []);
    const wikiPages = await loadProtocolWikiPages(db, context.protocol, structured.window);
    const publishValidation = await validateLawnProtocolForPublish(db, context.protocol.id).catch(() => ({
      canPublish: false,
      issues: [{ severity: 'block', code: 'validation_error', message: 'Publish validation could not be completed.', metadata: {} }],
      counts: { block: 1, warn: 0, info: 0 },
    }));

    res.json({
      protocol: {
        ...structured,
        products,
      },
      health: {
        requiredProfileFields: context.protocol.required_profile_fields || [],
        lowStockProducts: products.filter((p) => ['low', 'depleted'].includes(p.inventory?.status)).length,
        depletedStockProducts: products.filter((p) => p.inventory?.status === 'depleted').length,
        unmappedProducts: products.filter((p) => !p.inventory?.mapped).length,
      },
      completionStats,
      recentAudit,
      drafts,
      wikiPages,
      publishValidation,
      bridges: {
        fieldExecution: [
          bridgeLink('/admin/dispatch?tab=schedule', 'Appointments', 'Protocol closeout checklist is enforced on lawn appointments.'),
          bridgeLink('/admin/lawn-assessments?tab=field', 'Field Assessment', 'Capture turf, irrigation, thatch, pest, disease, and chronic decline inputs.'),
        ],
        officeControl: [
          bridgeLink('/admin/inventory?tab=protocols', 'Inventory Protocols', 'Map products, cost, stock, labels, and reorder status.'),
          bridgeLink('/admin/knowledge', 'Wiki', 'Keep crew SOP and seasonal field notes current.'),
          bridgeLink('/admin/kb', 'Knowledge Base', 'Link outcomes, customer notes, and assessment recommendations.'),
        ],
        reporting: [
          bridgeLink('/admin/dispatch?tab=board', 'Service Reports', 'Report context is generated from the active protocol window.'),
          bridgeLink('/admin/compliance', 'Compliance', 'Review ordinance, product, and annual-rate audit risks.'),
        ],
      },
    });
  } catch (err) { next(err); }
});

// PUT /api/admin/protocols/lawn/products/:id — map/edit a protocol product row.
router.put('/lawn/products/:id', requireAdmin, async (req, res, next) => {
  try {
    const existing = await db('lawn_protocol_products').where({ id: req.params.id }).first();
    if (!existing) return res.status(404).json({ error: 'Protocol product not found' });
    const existingWindow = await db('lawn_protocol_windows').where({ id: existing.lawn_protocol_window_id }).first();
    const existingProtocol = existingWindow
      ? await db('lawn_protocols').where({ id: existingWindow.lawn_protocol_id }).first()
      : null;
    if (existingProtocol?.status !== 'draft') {
      return res.status(409).json({ error: 'Create or select a draft before editing protocol products' });
    }

    const updates = { updated_at: new Date() };
    if (req.body.productId !== undefined) {
      if (req.body.productId === '' || req.body.productId === null) {
        updates.product_id = null;
      } else {
        const product = await db('products_catalog').where({ id: req.body.productId }).first();
        if (!product) return res.status(400).json({ error: 'Catalog product not found' });
        updates.product_id = product.id;
        if (req.body.syncName !== false) updates.product_name = product.name;
      }
    }
    if (req.body.productName !== undefined) updates.product_name = String(req.body.productName || '').trim() || existing.product_name;
    if (req.body.role !== undefined) updates.role = String(req.body.role || '').trim() || existing.role;
    if (req.body.applicationMode !== undefined) updates.application_mode = String(req.body.applicationMode || '').trim() || existing.application_mode;
    if (req.body.ratePer1000 !== undefined) updates.rate_per_1000 = numberOrNull(req.body.ratePer1000);
    if (req.body.rateUnit !== undefined) updates.rate_unit = String(req.body.rateUnit || '').trim() || null;
    if (req.body.carrierGalPer1000 !== undefined) updates.carrier_gal_per_1000 = numberOrNull(req.body.carrierGalPer1000);
    if (req.body.defaultInPlan !== undefined) updates.default_in_plan = !!req.body.defaultInPlan;
    if (req.body.gates !== undefined && typeof req.body.gates === 'object') updates.gates = JSON.stringify(req.body.gates || {});
    if (req.body.mixing !== undefined && typeof req.body.mixing === 'object') updates.mixing = JSON.stringify(req.body.mixing || {});
    if (req.body.reportCopy !== undefined && typeof req.body.reportCopy === 'object') updates.report_copy = JSON.stringify(req.body.reportCopy || {});

    const [updated] = await db.transaction(async (trx) => {
      await lockDraftProtocol(trx, existingProtocol.id);
      const [row] = await trx('lawn_protocol_products')
        .where({ id: existing.id })
        .update(updates)
        .returning('*');
      await logProtocolAudit(trx, req, {
        protocolId: existingProtocol.id,
        entityType: 'product',
        entityId: row.id,
        action: 'update',
        before: existing,
        after: row,
        metadata: { route: 'lawn/products/:id', windowKey: existingWindow?.window_key || null },
      });
      return [row];
    });
    res.json({ success: true, product: updated });
  } catch (err) { next(err); }
});

// PUT /api/admin/protocols/lawn/windows/:windowKey — update current SOP/wiki bridge fields.
router.put('/lawn/windows/:windowKey', requireAdmin, async (req, res, next) => {
  try {
    const protocolQuery = db('lawn_protocols').orderBy('effective_from', 'desc');
    if (req.body.protocolId) {
      protocolQuery.where({ id: req.body.protocolId });
    } else {
      protocolQuery.where({
        status: 'active',
        protocol_key: req.body.protocolKey || 'swfl_st_augustine_10_10',
      });
    }
    const protocol = await protocolQuery.first();
    if (!protocol) return res.status(404).json({ error: 'Lawn protocol not found' });
    if (protocol.status !== 'draft') {
      return res.status(409).json({ error: 'Create or select a draft before editing protocol windows' });
    }

    const existing = await db('lawn_protocol_windows')
      .where({ lawn_protocol_id: protocol.id, window_key: req.params.windowKey })
      .first();
    if (!existing) return res.status(404).json({ error: 'Protocol window not found' });

    const updates = { updated_at: new Date() };
    if (req.body.wikiRefs !== undefined) updates.wiki_refs = JSON.stringify(stringArray(req.body.wikiRefs));
    if (req.body.requiredTasks !== undefined) updates.required_tasks = JSON.stringify(stringArray(req.body.requiredTasks));
    if (req.body.customerNoteTemplates !== undefined) updates.customer_note_templates = JSON.stringify(stringArray(req.body.customerNoteTemplates));
    if (req.body.goal !== undefined) updates.goal = String(req.body.goal || '').trim() || existing.goal;

    const [updated] = await db.transaction(async (trx) => {
      await lockDraftProtocol(trx, protocol.id);
      const [row] = await trx('lawn_protocol_windows')
        .where({ id: existing.id })
        .update(updates)
        .returning('*');
      await logProtocolAudit(trx, req, {
        protocolId: protocol.id,
        entityType: 'window',
        entityId: row.id,
        action: 'update',
        before: existing,
        after: row,
        metadata: { route: 'lawn/windows/:windowKey', windowKey: row.window_key },
      });
      return [row];
    });
    res.json({ success: true, window: updated });
  } catch (err) { next(err); }
});

// POST /api/admin/protocols/lawn/windows/:windowKey/wiki-sync — create/update the window SOP page.
router.post('/lawn/windows/:windowKey/wiki-sync', requireAdmin, async (req, res, next) => {
  try {
    const protocolQuery = db('lawn_protocols').orderBy('effective_from', 'desc');
    if (req.body.protocolId) {
      protocolQuery.where({ id: req.body.protocolId });
    } else {
      protocolQuery.where({
        status: 'active',
        protocol_key: req.body.protocolKey || 'swfl_st_augustine_10_10',
      });
    }
    const protocol = await protocolQuery.first();
    if (!protocol) return res.status(404).json({ error: 'Lawn protocol not found' });

    const result = await db.transaction(async (trx) => {
      const locked = await trx('lawn_protocols').where({ id: protocol.id }).forUpdate().first();
      if (locked?.status !== protocol.status) {
        const error = new Error('Protocol status changed during SOP synchronization. Reload and retry.');
        error.statusCode = 409;
        error.isOperational = true;
        throw error;
      }
      const payload = await loadWindowSopPayload(trx, protocol.id, req.params.windowKey);
      if (!payload) {
        const error = new Error('Protocol window not found');
        error.statusCode = 404;
        error.isOperational = true;
        throw error;
      }

      const slug = protocolSopSlug(payload.protocol, payload.window);
      const title = `${payload.protocol.name} - ${payload.window.title}`;
      const content = renderWindowSopMarkdown(payload);
      const metadata = {
        source: 'lawn_protocol_command_center',
        protocolId: payload.protocol.id,
        protocolKey: payload.protocol.protocol_key,
        protocolVersion: payload.protocol.version,
        windowId: payload.window.id,
        windowKey: payload.window.window_key,
        generatedAt: new Date().toISOString(),
      };
      const existing = await trx('knowledge_base').where({ slug }).first();
      const rowData = {
        path: `kb/protocols/${slug}.md`,
        slug,
        title,
        content,
        category: 'protocols',
        tags: JSON.stringify(['waveguard', 'lawn_protocol', 'st_augustine', payload.window.window_key]),
        source: 'protocol-sync',
        confidence: 'high',
        metadata: JSON.stringify(metadata),
        status: 'active',
        last_verified_at: new Date(),
        verified_by: actorFromRequest(req).name || 'protocol-sync',
        updated_at: new Date(),
      };

      const [entry] = existing
        ? await trx('knowledge_base').where({ id: existing.id }).update(rowData).returning('*')
        : await trx('knowledge_base').insert({ ...rowData, created_at: new Date() }).returning('*');

      const attached = payload.protocol.status === 'draft';
      if (attached) {
        const existingRefs = Array.isArray(payload.window.wiki_refs) ? payload.window.wiki_refs : [];
        const ref = `kb:${slug}`;
        if (!existingRefs.includes(ref)) {
          const nextRefs = [...existingRefs, ref];
          const [updatedWindow] = await trx('lawn_protocol_windows')
            .where({ id: payload.window.id })
            .update({ wiki_refs: JSON.stringify(nextRefs), updated_at: new Date() })
            .returning('*');
          await logProtocolAudit(trx, req, {
            protocolId: payload.protocol.id,
            entityType: 'window',
            entityId: payload.window.id,
            action: 'update',
            before: payload.window,
            after: updatedWindow,
            metadata: { route: 'lawn/windows/:windowKey/wiki-sync', kbEntryId: entry.id, slug },
          });
        }
      }

      return {
        success: true,
        attached,
        attachmentRequiresDraft: payload.protocol.status !== 'draft',
        ref: `kb:${slug}`,
        entry: {
          id: entry.id,
          slug: entry.slug,
          title: entry.title,
          category: entry.category,
          status: entry.status,
          confidence: entry.confidence,
          updatedAt: entry.updated_at,
        },
      };
    });
    res.json(result);
  } catch (err) { next(err); }
});

// GET /api/admin/protocols/product-label/:productId
router.get('/product-label/:productId', async (req, res, next) => {
  try {
    const product = await db('products_catalog').where({ id: req.params.productId }).first();
    if (!product) return res.status(404).json({ error: 'Product not found' });
    res.json({
      name: product.name, category: product.category,
      activeIngredient: product.active_ingredient, moaGroup: product.moa_group,
      signalWord: product.signal_word, reiHours: product.rei_hours,
      rainFreeHours: product.rain_free_hours, minTempF: product.min_temp_f,
      maxTempF: product.max_temp_f, maxWindMph: product.max_wind_mph,
      dilutionRate: product.dilution_rate, mixingInstructions: product.mixing_instructions,
      ppeRequired: product.ppe_required, restrictedUse: product.restricted_use,
      maximumAnnualRate: product.maximum_annual_rate,
      reapplicationIntervalDays: product.reapplication_interval_days,
      pollinatorPrecautions: product.pollinator_precautions,
      aquaticBufferFt: product.aquatic_buffer_ft,
      compatibilityNotes: product.compatibility_notes,
    });
  } catch (err) { next(err); }
});

// GET /api/admin/protocols/job-card/:serviceId — the drawer's Job card tab
// (GATE_JOB_CARD, read at call time). Off → { enabled: false } and the tab
// hides; nothing is read or written. Tech-or-admin like the rest of the
// router. Raw access codes ride ONLY in strip.access.codes (tap-to-reveal).

// The Plan tab's "Use" ticks on "if needed" lawn lines, as the treatment-plan
// route reads them (the engine's own comma-list parse); null = not a list of product ids.
const MAX_SELECTED_CONDITIONAL_IDS = 50;
function selectedConditionalIds(raw) {
  const ids = normalizeOptionList(raw);
  return ids.length <= MAX_SELECTED_CONDITIONAL_IDS && ids.every((id) => UUID_RE.test(id)) ? ids : null;
}

// GET /api/admin/protocols/job-card/mix?serviceId=&productId=&gallons=110|4|1 —
// the Tank section's search helper: amount of one product for that much
// water on the visit's rig (the appointment's assigned equipment), or with
// `rig=<equipment system id>` in place of gallons, for a full tank of that
// rig on its own volume and carrier — a technician's pick doses only on a
// shared calibration or their own. Same gate; pure read. Registered BEFORE /:serviceId so the
// literal segment never falls into the id param.
// A technician token reads only its CURRENT assignment — the shared
// technicianCurrentVisitFilter predicate (assigned tech, not a
// dead status, inside the 7-day access window); admins are unscoped. The
// card carries gate / garage / lockbox codes, so the card route checks
// before the build AND after it: a dispatch reassignment during the reads
// must not hand them to the former technician.
// Vendor pricing is owner-only (admin-inventory's technician projection):
// a technician's card and mix answers carry no lastPrice.
function viewerSeesPricing(req) {
  return req.techRole !== 'technician';
}
async function techOwnsVisit(req, serviceId) {
  if (!isTechnicianRequest(req)) return true;
  const row = await db('scheduled_services')
    .where({ id: serviceId })
    .modify((q) => technicianCurrentVisitFilter(req, q))
    .first('id');
  return Boolean(row);
}

router.get('/job-card/mix', async (req, res, next) => {
  try {
    if (!jobCard.jobCardEnabled()) return res.json({ enabled: false });
    const { productId, serviceId } = req.query;
    if (!UUID_RE.test(String(productId || ''))) return res.status(400).json({ error: 'productId required' });
    if (!UUID_RE.test(String(serviceId || ''))) return res.status(400).json({ error: 'serviceId required' });
    const rig = req.query.rig ? String(req.query.rig) : null;
    if (rig && !UUID_RE.test(rig)) return res.status(400).json({ error: 'rig must be an equipment system id' });
    const gallons = rig ? null : Number(req.query.gallons);
    if (!rig && ![110, 4, 1].includes(gallons)) return res.status(400).json({ error: 'gallons must be 110, 4 or 1' });
    // The Tank search reads the plan the card shows: the Use ticks ride along.
    const selectedConditionalProductIds = selectedConditionalIds(req.query.selectedConditionalProductIds);
    if (!selectedConditionalProductIds) return res.status(400).json({ error: 'Invalid selectedConditionalProductIds' });
    if (!(await techOwnsVisit(req, serviceId))) return res.status(404).json({ error: 'Product or visit not found' });
    const mix = await jobCard.mixForProduct(productId, gallons, { serviceId, includePricing: viewerSeesPricing(req), selectedConditionalProductIds, ...(rig ? { equipmentSystemId: rig, technicianId: isTechnicianRequest(req) ? req.technicianId : null } : {}) });
    if (!mix) return res.status(404).json({ error: 'Product or visit not found' });
    res.json({ enabled: true, ...mix });
  } catch (err) {
    if (err.statusCode === 503) return res.status(503).json({ error: err.message });
    next(err);
  }
});

// GET /job-card/products?q= — the Tank search. Active catalog products by
// name / category / active ingredient, id + name + category only: the mix
// route owns rates and keeps vendor pricing owner-only. (The lawn
// substitution search this replaced was retired with #3935.)
router.get('/job-card/products', async (req, res, next) => {
  try {
    if (!jobCard.jobCardEnabled()) return res.json({ enabled: false, products: [] });
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ enabled: true, products: [] });
    const products = await db('products_catalog')
      .where(function activeProducts() { this.where({ active: true }).orWhereNull('active'); })
      .where(function selectableOrUnknown() { this.where('tech_selectable', true).orWhereNull('tech_selectable'); })
      .where(function searchProducts() {
        this.whereILike('name', `%${q}%`).orWhereILike('category', `%${q}%`).orWhereILike('active_ingredient', `%${q}%`);
      })
      .orderBy('name')
      .limit(8)
      .select('id', 'name', 'category');
    res.json({ enabled: true, products });
  } catch (err) {
    next(err);
  }
});

async function readOrders(ids, req) {
  const ordersReadAt = new Date().toISOString();
  const { orderStateFor } = require('../services/inventory-restock-queue');
  const orders = await orderStateFor(ids, { isAdmin: req.techRole === 'admin', actorId: req.technicianId || null }).catch((err) => {
    logger.warn(`[job-card] order list not read: ${err.message}`);
    return new Map();
  });
  return { ordersReadAt, orders };
}

// Every product on the visit's card with its place on the order list (`order.cart`), low or not (owner 2026-12-26).
async function withCart(products, req) {
  const orderable = products.filter((product) => product.order);
  if (!orderable.length) return products;
  const { ordersReadAt, orders } = await readOrders([...new Set(orderable.map(({ id }) => String(id)))], req);
  return products.map((product) => {
    const order = product.order && orders.get(String(product.id));
    return order ? { ...product, order: { ...product.order, cart: { productId: product.id, name: product.name, ordersReadAt, order } } } : product;
  });
}

// Adds each low product's place on the order list. `ordersReadAt` lets the page keep a change it made after this read. A
// failed read leaves the warnings without an Order button.
async function withOrderState(visits, req) {
  const ids = [...new Set(visits.flatMap((visit) => (visit.stock || []).map((item) => item.productId)))];
  if (!ids.length) return visits;
  const { ordersReadAt, orders } = await readOrders(ids, req);
  return visits.map((visit) => ({ ...visit, ordersReadAt, stock: (visit.stock || []).map((item) => ({ ...item, order: orders.get(item.productId) || null })) }));
}

// Bounded read-only batch for the Schedule day view. The existing visit scope
// is checked before and after each build, including a mid-read reassignment.
router.get('/job-card/readiness', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    if (!jobCard.jobCardEnabled()) return res.json({ enabled: false });
    const raw = req.query.serviceIds;
    const ids = typeof raw === 'string' ? raw.split(',') : [];
    if (!ids.length || ids.length > 6 || ids.some(id => !UUID_RE.test(id))) return res.status(400).json({ error: 'Provide 1 to 6 serviceIds' });
    const stockOutlook = await currentStockOutlook();
    // About ten connections at most for one request: a single visit's plan reads four things at once, six visits one each.
    const deps = { once: readOnce(), readWidth: Math.min(4, Math.floor(10 / ids.length)) };
    const visits = await Promise.all([...new Set(ids)].map(async serviceId => {
      const unavailable = { serviceId, checkedAt: null, issues: [{ kind: 'readiness', status: 'unknown', label: 'Check unavailable' }] };
      if (!(await techOwnsVisit(req, serviceId))) return unavailable;
      try {
        const result = await jobCard.buildJobCard(serviceId, { readinessOnly: true, stockOutlook, deps });
        return result && await techOwnsVisit(req, serviceId) ? result : unavailable;
      } catch {
        return unavailable;
      }
    }));
    if (!jobCard.jobCardEnabled()) return res.json({ enabled: false });
    res.json({ enabled: true, visits: await withOrderState(visits, req) });
  } catch (err) { next(err); }
});

router.get('/job-card/:serviceId', async (req, res, next) => {
  try {
    if (!jobCard.jobCardEnabled()) return res.json({ enabled: false });
    if (!UUID_RE.test(req.params.serviceId)) return res.status(400).json({ error: 'Invalid service id' });
    const selectedConditionalProductIds = selectedConditionalIds(req.query.selectedConditionalProductIds);
    if (!selectedConditionalProductIds) return res.status(400).json({ error: 'Invalid selectedConditionalProductIds' });
    if (!(await techOwnsVisit(req, req.params.serviceId))) return res.status(404).json({ error: 'Service not found' });
    const card = await jobCard.buildJobCard(req.params.serviceId, { includePricing: viewerSeesPricing(req), selectedConditionalProductIds, stockOutlook: await currentStockOutlook(), deps: { readWidth: 4 } });
    if (!card) return res.status(404).json({ error: 'Service not found' });
    const products = await withCart(card.products || [], req);
    if (!(await techOwnsVisit(req, req.params.serviceId))) return res.status(404).json({ error: 'Service not found' });
    res.json({ ...card, ...(card.products ? { products } : {}) });
  } catch (err) {
    // A safety-data outage (preferences, open requests, catalog) fails the
    // card instead of rendering it incomplete.
    if (err.statusCode === 503) return res.status(503).json({ error: err.message });
    next(err);
  }
});

// GET /api/admin/protocols/visit-sop/:serviceId — the SOP for one booked visit; ?pdf=1 is the same SOP as a PDF.
// A finished visit answers with the SOP saved that day.
router.get('/visit-sop/:serviceId', async (req, res, next) => {
  try {
    const { serviceId } = req.params;
    if (!UUID_RE.test(serviceId)) return res.status(400).json({ error: 'Invalid service id' });
    const sop = await techOwnsVisit(req, serviceId) && await loadVisitSop(serviceId, db, { labelCheck: true });
    // Again after the label check: the visit may have gone to another technician meanwhile (as on the job card).
    if (!sop || !(await techOwnsVisit(req, serviceId))) return res.status(404).json({ error: 'Service not found' });
    res.setHeader('Cache-Control', 'private, no-store');
    if (sop.available && req.query.pdf === '1') return await sendSopPdf(res, sop);
    const service = sop.available && { ...sop.service, pdfUrl: `/api/admin/protocols/visit-sop/${serviceId}?pdf=1` };
    res.json(sopForViewer(req, service ? { ...sop, service } : sop));
  } catch (err) { next(err); }
});

// POST /api/admin/protocols/visit-sop/:serviceId/reports — "this step is wrong"
router.post('/visit-sop/:serviceId/reports', async (req, res, next) => {
  try {
    const { serviceId } = req.params;
    if (!UUID_RE.test(serviceId)) return res.status(400).json({ error: 'Invalid service id' });
    if (!(await techOwnsVisit(req, serviceId))) return res.status(404).json({ error: 'Service not found' });
    const { revision, step, note } = req.body || {};
    const { statusCode, ...body } = await stepReports.reportStep({ visitId: serviceId, technicianId: req.technicianId, revision, step, note });
    res.status(statusCode).json(body);
  } catch (err) { next(err); }
});

// GET /api/admin/protocols/step-reports — the open reports; POST .../:id/close closes one. Neither edits an SOP.
router.get('/step-reports', requireAdmin, async (_req, res, next) => {
  try {
    res.json({ reports: await stepReports.openReports() });
  } catch (err) { next(err); }
});

router.post('/step-reports/:id/close', requireAdmin, async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid report id' });
    const { statusCode, ...body } = await stepReports.closeReport({ id: req.params.id, outcome: req.body?.outcome, closedBy: req.technicianId });
    res.status(statusCode).json(body);
  } catch (err) { next(err); }
});

// GET /api/admin/protocols/truck-cards — live truck cards from catalog + spreader + protocols (zero pricing). pdf=1 answers them as a
// PDF: one `sheet` or all, and with inStock=1 only what is on hand, as the screen shows them.
router.get('/truck-cards', async (req, res, next) => {
  try {
    const { pdf, sheet = 'all', inStock } = req.query;
    const viewer = { technicianId: isTechnicianRequest(req) ? req.technicianId : null };
    if (pdf !== '1') return res.json(await buildTruckCardsPayload(viewer));
    if (!SHEETS.some(({ key }) => key === sheet)) return res.status(400).json({ error: 'Unknown truck card.' });
    return sendPdf(res, await truckCardsPdf(await buildTruckCardsPayload(viewer), { sheet, inStockOnly: inStock === '1' }));
  } catch (err) { return next(err); }
});

function catalogLinksForRow(row) {
  const labelUrl = row?.label_url || null;
  const sdsUrl = row?.sds_url || null;
  return labelUrl || sdsUrl ? { labelUrl, sdsUrl } : null;
}

function indexCatalogLinks(rows) {
  const byName = new Map();
  const byEpa = new Map();
  for (const row of rows) {
    const links = catalogLinksForRow(row);
    if (!links) continue;
    const nameKey = String(row.name || '').trim().toLowerCase();
    const epaKey = String(row.epa_reg_number || '').trim();
    if (nameKey && !byName.has(nameKey)) byName.set(nameKey, links);
    if (epaKey && !byEpa.has(epaKey)) byEpa.set(epaKey, links);
  }
  return { byName, byEpa };
}

function mergeMixLinks(mix, { byName, byEpa }) {
  const match = byName.get(String(mix?.product || '').trim().toLowerCase()) || byEpa.get(String(mix?.epa || '').trim());
  if (!match) return mix;
  return { ...mix, labelUrl: mix.labelUrl || match.labelUrl || undefined, sdsUrl: mix.sdsUrl || match.sdsUrl || undefined };
}

async function attachMixRateLabelLinks(programData) {
  if (!Array.isArray(programData?.visits) || !programData.visits.some((v) => v?.mixRates?.length)) return programData;
  let rows;
  try {
    rows = await db('products_catalog').where({ active: true }).select('name', 'epa_reg_number', 'label_url', 'sds_url');
  } catch { return programData; }
  if (!Array.isArray(rows) || !rows.length) return programData;
  const index = indexCatalogLinks(rows);
  return {
    ...programData,
    visits: programData.visits.map((v) => (v?.mixRates?.length ? { ...v, mixRates: v.mixRates.map((m) => mergeMixLinks(m, index)) } : v)),
  };
}

// An SOP is a service's, or a program step's of no service.
const isSopId = (id) => UUID_RE.test(id) || STEP_ID.test(id);

function validLibrarySelection({ serviceId, month, visit, grass }) {
  return [serviceId, month, visit, grass].every(value => value == null || typeof value === 'string')
    && (visit == null || /^[1-9]\d?$/.test(visit));
}

async function handleProductReference(req, res) {
  const { productId } = req.query;
  res.setHeader('Cache-Control', 'private, no-store');
  if (typeof productId !== 'string' || !UUID_RE.test(productId)
    || Object.keys(req.query).some(key => !['productId', 'reload'].includes(key))) {
    res.status(400).json({ error: 'Invalid product selection.' });
    return true;
  }
  const product = await loadFieldProduct(db, productId);
  if (!product) res.status(404).json({ error: 'Product unavailable.' });
  else res.json(protocolCatalogForViewer(req, { available: true, products: [product] }));
  return true;
}

async function sendSopPdf(res, detail) {
  const buffer = await renderServiceSopPdf(detail);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${pdfFilenameForService(detail)}"`);
  res.setHeader('X-SOP-Service-Id', detail.service.id);
  res.send(buffer);
}

async function handleServiceLibraryQuery(req, res, protocols) {
  if (req.query.productId != null) return handleProductReference(req, res);
  const { services, serviceId, pdf, month, visit, grass } = req.query;
  if (services !== '1' && pdf !== '1' && serviceId == null) return false;
  res.setHeader('Cache-Control', 'private, no-store');
  if (!validLibrarySelection(req.query)) {
    res.status(400).json({ error: 'Invalid SOP selection.' });
    return true;
  }
  if (pdf === '1' || serviceId != null) {
    if (!isSopId(serviceId)) {
      res.status(400).json({ error: 'Valid serviceId is required.' });
      return true;
    }
    const detail = await withPriceList(await loadFieldServiceDetail(db, protocols, serviceId, { month, visit, grass }));
    if (detail.notFound) {
      res.status(404).json({ error: 'Service not found.' });
      return true;
    }
    if (pdf === '1') {
      if (!detail.available) {
        res.status(404).json({ error: detail.unavailableReason || 'No published SOP available for this service.' });
        return true;
      }
      await sendSopPdf(res, detail);
      return true;
    }
    res.json(sopForViewer(req, await withStepCard(detail, db)));
    return true;
  }
  const list = await listFieldServices(db, protocols, { month, grass });
  const grassTracks = lawnV13AnyGrassTrack() ? [] : Object.entries(lawnProtocols()).map(([key, track]) => ({ key, name: track.name }));
  const result = { services: list, grassTracks };
  if (req.query.includeProducts === '1') {
    result.products = await listFieldProducts(db);
    result.references = require('../services/protocol-product-documents').referenceList(result.products);
  }
  res.json(protocolCatalogForViewer(req, result));
  return true;
}

// GET /api/admin/protocols/by-month — what goes down, by service and month: the Program tab of Schedule. No home and no price.
router.get('/by-month', (_req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(require('../services/program-by-month').programByMonth());
  } catch (err) { next(err); }
});

// GET /api/admin/protocols/by-month/product?service=&visit=&name= — what that product works on, and what of its visit may share the tank.
router.get('/by-month/product', async (req, res, next) => {
  try {
    const [service, visit, name] = [req.query.service, req.query.visit, req.query.name].map(String);
    const product = await require('../services/program-by-month').programProduct({ service, visit, name });
    if (!product) return res.status(404).json({ error: 'Not in the program.' });
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json(product);
  } catch (err) { return next(err); }
});

// A program opened from a visit (`scheduledServiceId`) goes by that visit's own lawn, as its tank sheet does.
const requestGrass = async (req, track) => sheetGrass(track, await loadVisitForPlan(db, req.query.scheduledServiceId, (q) => technicianCurrentVisitFilter(req, q)));

// The shared program as a Bahia lawn reads it: under its own name, with what stays off it first in the notes.
function programWithNote(grass, program) {
  if (grass !== 'bahia') return program;
  const bahia = require('../config/grass-notes').programForGrass(grass, program);
  return { ...bahia, notes: [bahia.safety_rules[0], ...bahia.notes] };
}

// GET /api/admin/protocols/programs — WaveGuard lawn + service-line protocols
router.get('/programs', async (req, res, next) => {
  try {
    const protocols = require('../config/protocols.json');
    if (await handleServiceLibraryQuery(req, res, protocols)) return;
    const { track, program } = req.query;

    if (program && PROGRAM_KEYS.includes(program) && protocols[program]) {
      const data = programToRead(await attachMixRateLabelLinks(protocols[program]));
      return res.json(protocolCatalogForViewer(req, { program: program === 'tree_shrub' ? {
        ...data, fieldGuideEnabled: true,
        visits: data.visits.map(visit => ({ ...visit, fieldGuide: treeShrubFieldGuide(visit) })),
      } : data }));
    }

    // Backward compat: map old track letters to new keys
    const TRACK_MAP = { A_St_Aug_Sun: 'st_augustine', B_St_Aug_Shade: 'st_augustine', C1_Bermuda: 'bermuda', C2_Zoysia: 'zoysia', D_Bahia: 'bahia' };
    const resolvedTrack = plannedLawnTrack(TRACK_MAP[track] || track);
    const lawn = lawnProtocols();
    if (resolvedTrack && lawn[resolvedTrack]) {
      return res.json(protocolCatalogForViewer(req, { track: programWithNote(resolvedTrack !== 'bahia' && await requestGrass(req, track), lawn[resolvedTrack]) }));
    }

    // Return summary of all tracks
    const summary = Object.entries(lawn).map(([key, t]) => ({
      key, name: t.name, visits: t.visits.length, notes: t.notes.length,
    }));

    res.json(protocolCatalogForViewer(req, {
      operations: protocols.operations || {},
      lawn: { tracks: summary },
      programs: PROGRAM_KEYS.map((key) => programSummary(key, protocols[key])).filter(Boolean),
      tree_shrub: programSummary('tree_shrub', protocols.tree_shrub),
      pest: programSummary('pest', protocols.pest),
      rodent: programSummary('rodent', protocols.rodent),
      mosquito: programSummary('mosquito', protocols.mosquito),
      palm_injection: programSummary('palm_injection', protocols.palm_injection),
      cockroach: programSummary('cockroach', protocols.cockroach),
      flea: programSummary('flea', protocols.flea),
      bed_bug: programSummary('bed_bug', protocols.bed_bug),
      bee_wasp: programSummary('bee_wasp', protocols.bee_wasp),
      termite: programSummary('termite', protocols.termite),
      mosquito_misting: programSummary('mosquito_misting', protocols.mosquito_misting),
      bed_weeds: programSummary('bed_weeds', protocols.bed_weeds),
    }));
  } catch (err) { next(err); }
});

// GET /api/admin/protocols/programs/:track/visit/:num
router.get('/programs/:track/visit/:num', async (req, res, next) => {
  try {
    const protocols = require('../config/protocols.json');
    const { track, num } = req.params;

    if (track === 'tree_shrub') {
      const visit = protocols.tree_shrub.visits.find(v => v.visit === parseInt(num));
      return res.json(protocolCatalogForViewer(req, { visit, notes: protocols.tree_shrub.notes }));
    }

    const VISIT_TRACK_MAP = { A_St_Aug_Sun: 'st_augustine', B_St_Aug_Shade: 'st_augustine', C1_Bermuda: 'bermuda', C2_Zoysia: 'zoysia', D_Bahia: 'bahia' };
    const resolvedVisitTrack = plannedLawnTrack(VISIT_TRACK_MAP[track] || track);
    const shared = lawnProtocols()[resolvedVisitTrack];
    if (!shared) return res.status(404).json({ error: 'Track not found' });
    const trackData = programWithNote(resolvedVisitTrack !== 'bahia' && require('../services/lawn-grass-context').normalizeGrassType(track), shared);

    const visit = trackData.visits.find(v => v.visit === parseInt(num));
    res.json(protocolCatalogForViewer(req, { visit, trackName: trackData.name, notes: trackData.notes }));
  } catch (err) { next(err); }
});

router._internals = {
  buildCompletionActions,
  defaultProductStockPublishIssue,
  stockStatusForProduct,
  unmatchedPricedProtocolLines,
  isPricedProtocolLine,
  loadWindowSopPayload,
  renderWindowSopMarkdown,
  resolveMixWith,
  loadSheetCalibration,
  getBackpackCalibration,
  getActiveBigTanks,
};

module.exports = router;
