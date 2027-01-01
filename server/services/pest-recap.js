/**
 * Pest-control "Service Recap" — a lightweight completion path for
 * pest_control services, the recurring/one-time pest visits that were
 * being forced into the heavy CreateProjectModal "project report" flow.
 *
 * What it does (recap-only completion, NO billing):
 *   1. Transitions scheduled_services.status -> 'completed'
 *      (via the canonical transitionJobStatus sole-writer).
 *   2. Writes/updates the service_records row keyed by the direct
 *      scheduled_service_id FK (migration 20260427000007) — same row the
 *      tech photo upload + customer portal service history read from.
 *   3. Writes service_products rows for the chemicals the tech selected.
 *   4. Flips track_state -> 'complete' (customer /track view).
 *   5. Optionally texts the customer the recap message (service_completion
 *      purpose, via the send-customer-message contract).
 *
 * It deliberately does NOT invoice / charge — this mirrors the existing
 * `oneTimeRecapOnly` recap mode of the full completion endpoint
 * (admin-dispatch :serviceId/complete), but as a slim, pest-only path so
 * the giant completion handler and its project-required gate are left
 * untouched. Reachable by admin + tech (the admin-dispatch router runs
 * requireTechOrAdmin, and the tech portal already calls /api/admin/*).
 */
const db = require('../models/db');
const { completionTierSnapshotFields } = require('./completion-tier-snapshot');
const { resolveCloseoutRequirementsSnapshotForCompletion } = require('./service-closeout-requirements');
const logger = require('./logger');
const { notFlaggedLineSql } = require('./flagged-product-lines');
const { VISIT_NO_CUSTOMER_CODE } = require('./invoice-helpers');
const { isAreaAddOnCatalogKey } = require('./pricing-engine/constants');
const { transitionJobStatus } = require('./job-status');
const trackTransitions = require('./track-transitions');
const { sendCustomerMessage } = require('./messaging/send-customer-message');
const { generateRecap, smsRecap } = require('./completion-recap');
const { resolveCompletionProfileForScheduledService } = require('./service-completion-profiles');
const { invalidateServiceReportPdfCache } = require('./service-report/pdf-storage');
const { buildReportIdentitySnapshot, canonicalProductId, resolveVisitAddress } = require('./service-report/report-identity-snapshot');
const { approvedReportProductFacts } = require('./service-report/report-data');
const { detectServiceLine } = require('./service-report/service-line-configs');
const { loadActivityRatingSettings, activityRatingAllowed } = require('./technician-activity-rating');
const { isValidRateUnit } = require('./inventory-units');
const { completionSuppliesOwedMarker } = require('./supplies-consumption');
const { promoteStagedServicePhotos } = require('./service-photos');
const { etDateString, addETDays, dateOnlyString } = require('../utils/datetime-et');
const { readsTogether } = require('./reads-together');

const PEST_CONTROL_CATEGORY = 'pest_control';

// A re-recap on an already-`completed` visit is idempotent: skip the
// status transition but still refresh the record (and re-send if asked).
const COMPLETED_STATUS = 'completed';

// `cancelled`/`skipped` visits are NOT completable. A recap on them must be
// rejected before any artifact is written — otherwise we'd emit a
// "completed" service_records row, mark the tracker complete, and text the
// customer for a visit the status machine says never happened (Codex P1).
const NON_COMPLETABLE_STATUSES = new Set(['cancelled', 'skipped', 'no_show']);

function maybeTriggerPostVisitRedraft({
  completedHere, recapPriorCompleted, recapPriorNonPerformed, svc, recordId, serviceDate, completedAt,
}) {
  if (!completedHere || recapPriorCompleted || recapPriorNonPerformed || !recordId || !svc?.customer_id) return;
  require('./sms-post-visit-redraft').triggerOnVisitComplete({
    isBackfillCompletion: false,
    isIncompleteVisit: false,
    svc,
    record: { id: recordId, service_date: serviceDate || svc.scheduled_date, created_at: completedAt || new Date() },
  });
}

// A visit already closed as NOT performed — status 'incomplete', or an
// inspection-only / customer-declined visitOutcome recorded by the heavy
// /complete path — must NOT earn a referral credit if it's later recapped: the
// recap re-completes the record, but the service was never actually delivered.
const NON_PERFORMED_VISIT_OUTCOMES = new Set(['inspection_only', 'customer_declined', 'incomplete']);

// service_records.structured_notes is jsonb in prod but may surface as a
// string depending on driver config — mirror admin-dispatch's tolerant parse.
function parseStructuredNotes(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

async function loadServiceWithCustomer(serviceId, knex = db) {
  return knex('scheduled_services')
    .where('scheduled_services.id', serviceId)
    .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
    .select(
      'scheduled_services.*',
      'customers.first_name',
      'customers.last_name',
      'customers.phone as cust_phone',
      'customers.email as cust_email',
      'customers.address_line1 as cust_address_line1',
      'customers.address_line2 as cust_address_line2',
      'customers.city as cust_city',
      'customers.state as cust_state',
      'customers.zip as cust_zip',
    )
    .first();
}

/**
 * Resolve eligibility: the service exists AND its completion profile
 * category is pest_control. The category is services-table backed (the
 * authoritative signal) — not the broad detectServiceCategory fallback.
 */
async function resolveEligibility(serviceId, knex = db, { strict = false } = {}) {
  const svc = await loadServiceWithCustomer(serviceId, knex);
  if (!svc) return { ok: false, reason: 'not_found' };
  // strict (lawn Fast Complete): the resolver rethrows a failed availability probe
  // or lookup instead of synthesizing a profile that has lost its project-backed
  // and companion flags. A failure is still a null profile here, but a null one.
  const profile = await resolveCompletionProfileForScheduledService(svc, knex, { strict }).catch((err) => {
    logger.warn(`[pest-recap] profile lookup failed for ${serviceId}: ${err.message}`);
    return null;
  });
  // Typed specialty services (profile findingsType set post-cutover) must
  // complete through the typed completion form — the recap has no findings
  // validation, billing gate, or customer-copy snapshot. Same rule the
  // /complete endpoint enforces (typed_recap_not_allowed). Project-backed
  // profiles (project_required / special_project) are likewise excluded:
  // those services must close through their project, and the recap would
  // skip that billing/artifact path entirely.
  // A visit that carries an area add-on row has work the lightweight flows cannot
  // record (its product and treated area): it keeps the generic completion form.
  // A failed read is "has rows" (the full form), never an eligible verdict.
  const hasAreaAddOnRows = await require('./area-addon-visit-rows').visitHasAreaAddOnRows(knex, serviceId)
    .catch((err) => {
      logger.warn(`[pest-recap] area add-on row lookup failed for ${serviceId}: ${err?.code || err?.name || 'Error'}`);
      return true;
    });
  // The flag rides on the visit (svc.hasAreaAddOnRows) so every sheet's own ineligible-reason check reads it.
  return { ok: true, svc: { ...svc, hasAreaAddOnRows }, profile, eligible: !hasAreaAddOnRows && recapEligibleProfile(profile) };
}

// An area add-on (the web sweep is pest control by family) is generic one-time
// work: it keeps the generic completion form, never the pest recap.
function recapEligibleProfile(profile) {
  return profile?.category === PEST_CONTROL_CATEGORY
    && !profile?.findingsType
    && !profile?.projectBacked
    && !profile?.requiresProject
    && !isAreaAddOnCatalogKey(profile?.serviceKey);
}

// "Used most on <line> visits" in the Fast Complete product picker: the
// active catalog products on the most completed visits of the visit's
// service line over the last 90 ET calendar days (today included).
const COMMON_PRODUCTS_WINDOW_DAYS = 90;
const COMMON_PRODUCTS_LIMIT = 8;
// A suggestion list must never hold up the context; the query is cancelled
// server-side past this and the list comes back empty.
const COMMON_PRODUCTS_TIMEOUT_MS = 1500;

// One round trip, at most COMMON_PRODUCTS_LIMIT rows. The inner join to
// products_catalog drops unlinked rows (product_id NULL); only active
// products count. service_date is a DATE holding the ET day, so the
// bounds are ET calendar-day strings. The usual unit is the amount unit
// on the most rows (ties: the more recently used unit, then alphabetical);
// a per-area rate unit ("oz/1000sf", which the completion writer can store
// when no amount unit was sent) is never an amount unit. The usual amount
// is the median of the newest 10 positive totals recorded in that unit, so it
// follows a changed amount in about a week (Antapex 10 g to 1 g, owner 2026-12-21).
const COMMON_PRODUCTS_SQL = `
  WITH window_rows AS (
    SELECT sp.product_id,
           pc.name AS product_name,
           sr.id AS service_record_id,
           sr.service_date,
           sr.created_at AS recorded_at,
           NULLIF(LOWER(BTRIM(sp.amount_unit)), '') AS unit,
           sp.total_amount
      FROM service_products sp
      JOIN service_records sr ON sr.id = sp.service_record_id
      JOIN products_catalog pc ON pc.id = sp.product_id
     WHERE pc.active = true
       AND pc.tech_selectable = true
       AND sr.status = 'completed'
       -- An area add-on's product row rides its host's record: it is the add-on's work, never the host line's usual product.
       AND sp.area_addon_key IS NULL
       -- A line the completion flagged over its product's ceiling (owner 2026-11-26) is a recorded typo, never the usual amount or unit.
       AND ${notFlaggedLineSql('sp', 'sr')}
       AND sr.service_line = ?
       AND sr.service_date BETWEEN ?::date AND ?::date
  ),
  top_products AS (
    SELECT product_id, product_name, COUNT(DISTINCT service_record_id)::int AS visits
      FROM window_rows
     GROUP BY product_id, product_name
     ORDER BY visits DESC, product_name ASC, product_id ASC
     LIMIT ?
  ),
  usual_units AS (
    SELECT DISTINCT ON (product_id) product_id, unit
      FROM window_rows
     WHERE unit IS NOT NULL
       AND strpos(unit, '/') = 0
       AND product_id IN (SELECT product_id FROM top_products)
     GROUP BY product_id, unit
     ORDER BY product_id, COUNT(*) DESC, MAX(service_date) DESC, unit ASC
  )
  SELECT t.product_id,
         t.visits,
         u.unit AS usual_unit,
         (SELECT ROUND((percentile_cont(0.5) WITHIN GROUP (ORDER BY newest.total_amount))::numeric, 3)
            FROM (SELECT w.total_amount
                    FROM window_rows w
                   WHERE w.product_id = t.product_id
                     AND w.unit = u.unit
                     AND w.total_amount > 0
                   ORDER BY w.service_date DESC, w.recorded_at DESC, w.service_record_id DESC, w.total_amount DESC
                   LIMIT 10) newest) AS usual_amount
    FROM top_products t
    LEFT JOIN usual_units u ON u.product_id = t.product_id
   ORDER BY t.visits DESC, t.product_name ASC, t.product_id ASC
`;

// pg returns numeric/decimal columns as strings.
function numberOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * The products used most on this visit's service line (see
 * COMMON_PRODUCTS_SQL). The line resolves as the completion path stamps
 * service_records.service_line: detectServiceLine(service_type). A visit
 * with no type has no line to learn from, so it gets none. Never rejects:
 * any failure is one warn and an empty list.
 */
async function loadCommonProducts(svc, knex) {
  let serviceLine = null;
  try {
    if (typeof svc.service_type !== 'string' || !svc.service_type.trim()) return [];
    serviceLine = detectServiceLine(svc.service_type);
    const now = new Date();
    const result = await knex
      .raw(COMMON_PRODUCTS_SQL, [
        serviceLine,
        etDateString(addETDays(now, -(COMMON_PRODUCTS_WINDOW_DAYS - 1))),
        etDateString(now),
        COMMON_PRODUCTS_LIMIT,
      ])
      .timeout(COMMON_PRODUCTS_TIMEOUT_MS, { cancel: true });
    return (result?.rows || []).map((row) => ({
      productId: String(row.product_id),
      visits: Number(row.visits),
      usualUnit: row.usual_unit || null,
      usualAmount: numberOrNull(row.usual_amount),
    }));
  } catch (err) {
    // No driver message: it can echo SQL and bound values.
    logger.warn(`[pest-recap] common products unavailable for ${svc?.id} (line ${serviceLine}): ${err?.code || err?.name || 'Error'}`);
    return [];
  }
}

/**
 * The visit identity the recap context returns as `service` — also what a
 * client echoes back as `expectedVisit` (see recapVisitIdentityChanged).
 */
function recapServiceIdentity(svc, profile) {
  return {
    id: svc.id,
    customerId: svc.customer_id,
    customerName: `${svc.first_name || ''} ${svc.last_name || ''}`.trim() || 'Customer',
    serviceType: svc.service_type,
    status: svc.status,
    scheduledDate: svc.scheduled_date,
    propertyId: svc.property_id ?? null,
    catalogServiceId: svc.service_id ?? null,
    address: resolveVisitAddress({
      visit: svc,
      customer: {
        address_line1: svc.cust_address_line1,
        address_line2: svc.cust_address_line2,
        city: svc.cust_city,
        state: svc.cust_state,
        zip: svc.cust_zip,
      },
    }),
    hasPhone: !!svc.cust_phone,
    category: profile?.category || null,
    // The live completion profile key, so a client routed from a stale
    // schedule row (the tech Fast Complete sheet) can confirm this is
    // still the visit type it was opened for.
    serviceKey: profile?.serviceKey || null,
    // A free callback booked under a regular service key: the Fast Complete
    // report flow treats it as the re-service it is (no pay link, no review
    // ask), so that flow echoes it back and a visit the office changed to or
    // from a callback meanwhile is refused (recapVisitIdentityChanged).
    isCallback: svc.is_callback === true,
    // A visit of a recurring series (a plan's booster or add-on is not): the one-tap report
    // (GATE_ONE_TAP_REPORT) is the recurring pest sheet only.
    isRecurring: svc.is_recurring === true,
  };
}

/**
 * The active catalog list the Fast Complete product picker and the recap modal
 * share. `extraColumns` lets another sheet (Tree & Shrub Fast Complete) add
 * classifier inputs to the same row shape. A failed read rejects so callers
 * can distinguish an unavailable catalog from an authoritative empty list.
 */
function loadRecapCatalogProducts(knex = db, { extraColumns = [] } = {}) {
  return knex('products_catalog')
    .where({ active: true, tech_selectable: true })
    .orderBy('category')
    .orderBy('name')
    .select(
      'id', 'name', 'category', 'active_ingredient', 'moa_group',
      // Rate-prefill inputs: the modal computes the same prefill as
      // CompletionPanel (per-1,000 verified rate first, else the per-basis
      // display default's low bound) and shows it as an EDITABLE field —
      // the persisted rate is technician-confirmed, never a silent default.
      // application_method is a prefill INPUT too (codex P1 r7): an
      // explicit catalog method (e.g. foliar_spray) suppresses the pest
      // perimeter-spray inference and with it the label's outside rule —
      // omitting it here would feed the shared resolver different inputs
      // than CompletionPanel receives.
      'default_rate', 'default_unit', 'rate_unit', 'default_rate_per_1000',
      // The per-1,000 label ceiling for the modal's over-label warning
      // (codex P1 r19) — per-basis ceilings come from the display band.
      'max_label_rate_per_1000',
      'application_method',
      // Fast Complete product picker: the short label, stock on hand for
      // its "0 in stock" warning, EPA reg no. for Taurus identity matching,
      // and the formulation that names a gel bait its name doesn't (Vendetta Plus),
      // so it is weighed in grams.
      'display_name', 'inventory_unit', 'inventory_on_hand', 'formulation', 'epa_reg_number',
      // The product cards: their low-stock words, and the lines a product is applied on.
      'low_stock_threshold', 'service_lines',
      // What one bait block weighs: the sheet counts Tomcat and Contrac in blocks.
      'unit_weight_oz',
      ...extraColumns,
    )
    .then((rows) => rows.map((row) => ({ ...row, inventory_on_hand: numberOrNull(row.inventory_on_hand) })));
}

/**
 * Build the data the recap modal needs: service info, timeline, catalog,
 * prior note. `includeCommonProducts` adds the Fast Complete picker's
 * most-used list; only that sheet asks for it, so the recap modal (and the
 * sheet's stock re-read) never pay for the aggregate.
 */
// Whether a trace saved on a lane or typed visit would show on its report, judged as
// the report judges it (trace-eligibility.js): with the eligibility gate on,
// the visit's own line (bed bug's indoor work and bee, wasp and mud dauber
// nest work carry no map) or, when it carries none, an add-on line that
// does; with the gate off, the report's legacy indoor-only rule for bed bug.
// The line is judged from the profile this context already resolved, never
// a second lookup, and an add-on read that fails counts as shown: the
// report's render fails closed, but here an unknown must keep the sheet's
// trace holds (codex local r6 on #5629).
// The record the Fast Complete sheet reads from a visit's note, each resolved
// as the completion resolves it: a specialty lane (GATE_LANE_VOICE_FILL,
// visit-lane-facts.js voiceLaneFor) or a typed form (GATE_TYPED_VOICE_FILL,
// visit-typed-facts.js sheetTypeFor, the profile's own findingsType when the
// sheet reads it; never a combined visit, whose companion sections are
// required at completion and the sheet has none). Neither for a visit that completes through a project,
// nor when the profile could not be read (whether it does is then unknown).
// Only the sheet's report flow reads either, so both also need
// GATE_FAST_COMPLETE_REPORT here: the schedule row a phone cached may predate
// the gate going off, and this live answer is what stops that sheet (Codex
// replay of #5633). Neither for a visit a project is now linked to: the
// office may link one after the schedule loaded, and the sheet would file a
// second record beside it. A legacy project linked only through its service
// record counts too (the admin-projects create guard's own lookup). A linkage
// read that fails counts as linked.
async function sheetRecordFor(profile, svc, knex) {
  const none = { lane: null, typedType: null, boraCareField: {}, hasSheetRecord: false };
  // An attached area add-on's product and area go on the full form (a visit that IS the add-on has its own lane).
  if (!profile || profile.projectBacked || profile.requiresProject || svc.hasAreaAddOnRows) return none;
  const gates = require('../config/feature-gates');
  if (!gates.fastCompleteReportLive()) return none;
  if (require('./boracare-closeout').isBoraCareFastCompleteProfile(profile, svc.service_type)) {
    return (await serviceHasLinkedProject(svc.id, knex))
      ? none
      : { lane: null, typedType: null, boraCareField: { boraCare: true }, hasSheetRecord: true };
  }
  const lane = gates.laneVoiceFillLive() ? require('./visit-lane-facts').voiceLaneFor({ profile, serviceType: svc.service_type }) : null;
  const typedType = gates.typedVoiceFillLive() && !(profile.companions || []).length ? require('./visit-typed-facts').sheetTypeFor(profile) : null;
  if (!lane && !typedType) return none;
  return (await serviceHasLinkedProject(svc.id, knex))
    ? none
    : { lane, typedType, boraCareField: {}, hasSheetRecord: true };
}

// Is a project linked to this visit, directly (projects.scheduled_service_id) or only through its service record
// (the legacy link)? The admin-projects create guard's own lookup. A read that fails counts as linked (fail closed).
// Used by the sheet record above, on the caller's connection.
async function serviceHasLinkedProject(serviceId, knex = db) {
  const linked = await knex('projects')
    .leftJoin('service_records', 'projects.service_record_id', 'service_records.id')
    .where((q) => q
      .where('projects.scheduled_service_id', serviceId)
      .orWhere('service_records.scheduled_service_id', serviceId))
    .first('projects.id')
    .catch(() => ({}));
  return !!linked;
}

async function visitTraceOnReport(svc, profile, lane, knex) {
  const traceEligibility = require('./service-report/trace-eligibility');
  if (!traceEligibility.traceEligibilityGateOn()) return lane !== 'bed_bug_treatment';
  const satellite = (verdict) => !!verdict?.eligible && verdict.variant !== 'photo';
  const own = traceEligibility.resolveTraceEligibility({
    serviceKey: profile?.serviceKey || null,
    findingsType: profile?.findingsType || null,
    displayName: svc.service_type || '',
  });
  if (satellite(own)) return true;
  try {
    const addons = await traceEligibility.resolveAddonVerdicts(svc.id, knex, { renderSide: true });
    return addons.some(satellite);
  } catch {
    return true;
  }
}

// The same verdict for a visit row the caller already holds (the completion
// re-judges it under the visit lock).
async function traceOnReportForVisit(svc, profile, knex = db) {
  const { lane } = await sheetRecordFor(profile, svc, knex);
  return visitTraceOnReport(svc, profile, lane, knex);
}

/** Non-retracted ledger rows on one service record (quantity, dilution, date); [] on any failure. */
async function ledgerFactsFor(recordId, knex) {
  try {
    const rows = await knex('property_application_history')
      .where({ service_record_id: recordId })
      .whereNull('retracted_at')
      .select(['product_id', 'service_product_id', 'quantity_applied', 'quantity_unit', 'dilution_rate', 'application_date']);
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

/** One ledger row's facts the Taurus warning reads (quantity with its unit, dilution, application date). */
function ledgerRowFacts(row) {
  const dilution = String(row.dilution_rate ?? '').trim();
  const appliedOn = dateOnlyString(row.application_date);
  return {
    ...(Number(row.quantity_applied) > 0 && row.quantity_unit
      ? { quantity: Number(row.quantity_applied), quantity_unit: row.quantity_unit } : {}),
    ...(dilution ? { dilution_rate: dilution } : {}),
    ...(appliedOn ? { application_date: appliedOn } : {}),
  };
}

/**
 * The compliance ledger's rows on each recorded product, for the Taurus yearly-limit warning on a reopened
 * recap: their quantity (a recap save replaces its product rows without amounts, but the ledger keeps it), their
 * dilution (no recap writes it, so a save keeps it, and it decides the count) and their date. A record can hold
 * several active rows for one product, and the yearly count reads it at its strongest, so every row goes: the
 * ones linked to the product row (a legacy row with no product_id is reachable only that way) and the ones of
 * its catalog id. Fail-soft (no rows, no warning input).
 */
async function attachLedgerFacts(recordId, products, knex) {
  const ledgerRows = await ledgerFactsFor(recordId, knex);
  const same = (a, b) => a != null && b != null && String(a) === String(b);
  for (const sp of products) {
    const rows = ledgerRows.filter((row) => same(row.service_product_id, sp.service_product_id) || same(row.product_id, sp.product_id));
    if (rows.length) sp.ledger_rows = rows.map(ledgerRowFacts);
  }
}

function onSiteAtField(svc) {
  const value = svc?.actual_start_time || svc?.arrived_at || svc?.check_in_time || null;
  return value ? { onSiteAt: value } : {};
}

// What is already recorded on the visit: `{ existingRecord, existingRecordLoadFailed, existingProducts, productsLoadFailed }`.
async function loadRecorded(serviceId, knex) {
  // A FAILED lookup is not "no record" (codex P1 r15): reporting null on
  // a transient error would let the modal treat a real completed visit as
  // fresh and submit an authoritative empty set that erases and retracts
  // its applications once the error clears. The flag makes the modal fail
  // closed instead.
  let existingRecordLoadFailed = false;
  const existingRecord = await knex('service_records')
    .where({ scheduled_service_id: serviceId })
    .orderBy('created_at', 'desc')
    .first('id', 'technician_notes', 'status')
    .catch(() => {
      existingRecordLoadFailed = true;
      return null;
    });

  // Products already recorded on the existing record, so reopening a recap
  // shows (and preserves) the chemicals already applied instead of starting
  // from an empty selection. A FAILED load is not an empty list (codex P1,
  // PR #3419 r13): the flag tells the modal its picker cannot speak for
  // the recorded set, so it must not submit an authoritative
  // (productsConfirmed) replacement that would erase and retract real
  // applications over a transient error.
  let productsLoadFailed = false;
  // product_id lets the modal match a recorded row to its catalog entry
  // by stable id (codex P2 r16) — a rename between visits would otherwise
  // duplicate the product on resubmit. Column-guarded like the writers.
  let existingProducts = [];
  if (existingRecord) {
    const hasProductIdCol = await knex.schema.hasColumn('service_products', 'product_id').catch(() => false);
    existingProducts = await knex('service_products')
      .where({ service_record_id: existingRecord.id })
      .select([
        'product_name', 'product_category', 'active_ingredient', 'moa_group',
        'application_rate', 'rate_unit',
        // The row id, to find its compliance-ledger row (the Taurus yearly-limit warning reads its quantity).
        'id as service_product_id',
        ...(hasProductIdCol ? ['product_id'] : []),
      ])
      .catch(() => {
        productsLoadFailed = true;
        return [];
      });
  }

  if (existingProducts.length) await attachLedgerFacts(existingRecord.id, existingProducts, knex);
  return { existingRecord, existingRecordLoadFailed, existingProducts, productsLoadFailed };
}

async function buildRecapContext(serviceId, knex = db, { includeCommonProducts = false, productColumns } = {}) {
  const { ok, reason, svc, profile, eligible } = await resolveEligibility(serviceId, knex);
  if (!ok) return { ok: false, reason };

  // Started first so the aggregate overlaps the reads below.
  const commonProductsLoad = includeCommonProducts ? loadCommonProducts(svc, knex) : null;

  // These do not need each other. Each that may fail says so itself.
  let catalogLoadFailed = false;
  const [timeline, products, recorded, sheet, materials] = await readsTogether(knex, [
    () => knex('job_status_history')
      .where({ job_id: serviceId })
      .orderBy('transitioned_at', 'asc')
      .select('from_status', 'to_status', 'transitioned_at')
      .catch(() => []),
    () => loadRecapCatalogProducts(knex, { extraColumns: productColumns }).catch(() => {
      catalogLoadFailed = true;
      return [];
    }),
    () => loadRecorded(serviceId, knex),
    // The record the Fast Complete sheet reads from the note (null for both:
    // none). The recap's own `eligible` stays pest control only.
    () => sheetRecordFor(profile, svc, knex),
    // The supplies the visit can count; they are optional, so a failed read leaves them out.
    () => require('./visit-stock-usage').sheetMaterials(knex, profile).catch(() => []),
  ]);
  const { existingRecord, existingRecordLoadFailed, existingProducts, productsLoadFailed } = recorded;
  const { lane, typedType, boraCareField, hasSheetRecord } = sheet;

  // null when the caller did not ask for the list.
  const commonProducts = await commonProductsLoad;

  const [traceOnReport, dosageHints] = await readsTogether(knex, [
    () => (hasSheetRecord ? visitTraceOnReport(svc, profile, lane, knex) : undefined),
    () => (includeCommonProducts
      ? require('./closeout-dosage-hints').loadCloseoutDosageHints(knex, svc, { profile, catalog: products })
      : null),
  ]);

  return {
    ok: true,
    eligible,
    materials,
    ...(typedType ? { typedType } : {}),
    ...boraCareField,
    // Whether a saved trace would show on a lane or typed visit's report,
    // so the sheet holds only on a map the customer would see.
    ...(traceOnReport === undefined ? {} : { traceOnReport }),
    ...(dosageHints ? { dosageHints } : {}),
    // Typed voice fill (GATE_TYPED_VOICE_FILL, step 3 "after sending"): the
    // sheet offers to book the follow-up a completion suggests (bed bug,
    // flea, cockroach and the knockdowns), as the office's Schedule
    // follow-up does.
    followupBooking: require('../config/feature-gates').typedVoiceFillLive(),
    // Whether the sheet's report flow is live now. A plain pest visit reads
    // no lane and no typed form, so `eligible` alone cannot tell a phone's
    // cached report-flow row that GATE_FAST_COMPLETE_REPORT went off.
    reportFlow: require('../config/feature-gates').fastCompleteReportLive(),
    lane,
    existingRecordLoadFailed,
    catalogLoadFailed,
    service: recapServiceIdentity(svc, profile),
    // The customer's phone and email for the sheet header's call and email
    // links (owner 2026-10-22). Kept out of `service`: that object is the
    // visit identity a client echoes back as `expectedVisit`.
    contact: {
      phone: svc.cust_phone || null,
      email: svc.cust_email || null,
    },
    ...onSiteAtField(svc),
    timeline,
    products,
    ...(commonProducts && { commonProducts }),
    existingRecord: existingRecord
      ? { ...existingRecord, products: existingProducts, productsLoadFailed }
      : null,
  };
}

/** Draft the customer-facing recap SMS copy via the shared recap generator. */
async function draftRecapMessage({ serviceId, technicianNotes, areasTreated, products = [], includeCustomerComms = false, knex = db }) {
  const { ok, reason, svc, eligible } = await resolveEligibility(serviceId, knex);
  if (!ok) return { ok: false, reason };
  if (!eligible) return { ok: false, reason: 'not_pest_control' };

  // F2 (ratified Q13): opt-in windowed comms context. resolveEligibility
  // already bound this call to the service, and the route's ownership guard
  // gates the caller — the context is scoped to this service's customer.
  let commsContext = '';
  if (includeCustomerComms === true && svc.customer_id) {
    try {
      const { buildCompletionCommsContext } = require('./completion-comms-context');
      const comms = await buildCompletionCommsContext({
        customerId: svc.customer_id,
        scheduledServiceId: svc.id,
        knex,
      });
      if (comms.text) commsContext = `${comms.promptHint}\n${comms.text}`;
    } catch (err) {
      logger.warn(`[pest-recap] comms context failed: ${err.message}`);
    }
  }

  // Season/weather/expectations context (owner directive 2026-07-21).
  let visitContext = '';
  try {
    const { buildRecapVisitContext } = require('./recap-visit-context');
    visitContext = await buildRecapVisitContext({
      serviceType: svc.service_type,
      customerId: svc.customer_id,
      knex,
    });
  } catch { /* context is polish — never block the draft */ }

  const { recap, source } = await generateRecap({
    serviceType: svc.service_type,
    technicianNotes: require('../utils/closeout-voice-split').stripOfficeNoteForCustomer(technicianNotes),
    areasTreated,
    // Tech-chosen solutions feed the AI prompt (context only — the recap
    // rules keep product names out of the customer copy).
    products,
    visitOutcome: 'completed',
    commsContext,
    visitContext,
  });
  return { ok: true, recap, source };
}

/**
 * Commit the recap: complete (no bill) + service_records + service_products,
 * track_state complete, optional customer SMS.
 */
const sameIdentityKey = (a, b) => String(a ?? '') === String(b ?? '');
// Calendar-day identity for scheduled_date on both sides: the context
// serializes a driver Date as ISO, the lock reads the same driver value.
const dateIdentity = (v) => (v == null ? '' : (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10));

// The identity keys recapVisitIdentityChanged compares (each only when the client
// sent it). They are all fields recapServiceIdentity returns, so a sheet that
// echoes the identity object it was given sends every one. A caller that must
// not accept a partial identity (lawn Fast Complete) requires this whole list;
// a drift test pins that each key is returned by recapServiceIdentity and moves
// the verdict.
const RECAP_COMPARED_IDENTITY_KEYS = Object.freeze([
  'propertyId', 'customerId', 'catalogServiceId', 'serviceType', 'scheduledDate', 'isCallback', 'address',
]);

// True when the client's expected ownership identity no longer matches the
// locked visit row. Only keys the client sent are compared (ownership,
// catalog service, service type, calendar day); the address is
// resolved the same way the context resolves it (stamped visit address
// first, legacy primary fallback).
// The visit's yes/no facts a client form depends on, as [the client's key, the locked row's column]: whether it is a
// free callback (the pay link and the review ask the client sends) and whether it belongs to a recurring series (the
// one-tap report, GATE_ONE_TAP_REPORT). A change to either is a changed visit.
const VISIT_FLAG_IDENTITY = [['isCallback', 'is_callback'], ['isRecurring', 'is_recurring']];

function recapVisitIdentityChanged(expected, locked, customerRow) {
  if (!expected || typeof expected !== 'object') return false;
  if ('propertyId' in expected && !sameIdentityKey(expected.propertyId, locked.property_id)) return true;
  if ('customerId' in expected && !sameIdentityKey(expected.customerId, locked.customer_id)) return true;
  if ('catalogServiceId' in expected && !sameIdentityKey(expected.catalogServiceId, locked.service_id)) return true;
  if ('serviceType' in expected && !sameIdentityKey(expected.serviceType, locked.service_type)) return true;
  // The assigned technician, sent only by the lawn Fast Complete sheet.
  if ('technicianId' in expected && !sameIdentityKey(expected.technicianId, locked.technician_id)) return true;
  if ('scheduledDate' in expected && dateIdentity(expected.scheduledDate) !== dateIdentity(locked.scheduled_date)) return true;
  if (VISIT_FLAG_IDENTITY.some(([key, column]) => key in expected && (expected[key] === true) !== (locked[column] === true))) return true;
  if (!('address' in expected)) return false;
  const live = resolveVisitAddress({ visit: locked, customer: customerRow || {} });
  const want = expected.address || {};
  return ['line1', 'line2', 'city', 'state', 'zip'].some((field) => !sameIdentityKey(want[field], live[field]));
}

async function loadPriorServiceProducts(trx, existing) {
  if (!existing) return { retainedProductIds: [], priorProductNameSet: new Set() };
  const rows = await trx('service_products')
    .where({ service_record_id: existing.id })
    .select('product_id', 'product_name');
  const retainedProductIds = rows.map((row) => canonicalProductId(row.product_id)).filter(Boolean);
  const priorProductNameSet = new Set(
    rows.map((row) => String(row.product_name || '').trim().toLowerCase()).filter(Boolean),
  );
  return { retainedProductIds, priorProductNameSet };
}

function operationalBadRequest(message) {
  const err = new Error(message);
  err.isOperational = true;
  err.statusCode = 400;
  return err;
}

async function findCatalogBySubmittedName(trx, rawName) {
  const exactRows = await trx('products_catalog')
    .whereRaw('LOWER(TRIM(name)) = ?', [rawName])
    .select('*');
  const exactMatches = (Array.isArray(exactRows) ? exactRows : [])
    .filter((r) => String(r?.name || '').trim().toLowerCase() === rawName);
  if (exactMatches.length === 1) return { row: exactMatches[0], ambiguous: false };
  if (exactMatches.length > 1) return { row: null, ambiguous: true };

  const aliasRows = await trx('product_aliases')
    .whereRaw('LOWER(TRIM(alias_name)) = ?', [rawName])
    .select('product_id');
  const aliasIds = [...new Set((Array.isArray(aliasRows) ? aliasRows : []).map((r) => r?.product_id).filter(Boolean))];
  if (aliasIds.length > 1) return { row: null, ambiguous: true };
  if (aliasIds.length === 1) {
    const byAlias = await trx('products_catalog')
      .where({ id: aliasIds[0] })
      .first('*');
    if (byAlias) return { row: byAlias, ambiguous: false };
  }

  const subRows = await trx('products_catalog')
    .where('name', 'ilike', `%${rawName}%`)
    .select('*');
  const matched = (Array.isArray(subRows) ? subRows : [])
    .filter((r) => String(r?.name || '').toLowerCase().includes(rawName));
  if (matched.length === 1) return { row: matched[0], ambiguous: false };
  if (matched.length > 1) return { row: null, ambiguous: true };
  return { row: null, ambiguous: false };
}

async function resolveNameOnlyCandidateIds(trx, products) {
  const ids = [];
  for (const item of Array.isArray(products) ? products : []) {
    if (item?.product_id != null) continue;
    const rawName = String(item?.product_name || item?.name || '').trim().toLowerCase();
    if (!rawName) continue;
    const { row } = await findCatalogBySubmittedName(trx, rawName);
    const cid = row?.id && row?.name ? canonicalProductId(row.id) : null;
    if (cid) ids.push(cid);
  }
  return ids;
}

function isPriorNameOnlyAllowed(rawName, matched, priorProductIdSet, priorProductNameSet) {
  if (priorProductNameSet && priorProductNameSet.has(rawName)) return true;
  if (!matched || matched.id == null || !priorProductIdSet) return false;
  return priorProductIdSet.has(canonicalProductId(matched.id));
}

function assertNameOnlySelectable(rawName, displayName, matched, ambiguous, priorAllowed) {
  if (priorAllowed) return;
  if (ambiguous) {
    throw operationalBadRequest(`Ambiguous product name — select the exact catalog product: ${displayName}`);
  }
  if (!matched) return;
  if (matched.active === false) throw operationalBadRequest(`Product is inactive: ${matched.name}`);
  if (matched.tech_selectable === false) {
    throw operationalBadRequest(`Product is not selectable for field applications: ${matched.name}`);
  }
}

async function validateNameOnlyRecapProduct(trx, entry, ctx) {
  const row = entry.row || {};
  const rawName = String(row.product_name || '').trim().toLowerCase();
  if (!rawName) return null;
  const { row: found, ambiguous } = await findCatalogBySubmittedName(trx, rawName);
  const matched = (found && ctx.snapshotCatalogById && ctx.snapshotCatalogById.get(canonicalProductId(found.id))) || found || null;
  entry.resolvedLedgerChecked = true;
  entry.resolvedLedgerCatalogId = matched ? (matched.id ?? null) : null;
  const priorAllowed = isPriorNameOnlyAllowed(rawName, matched, ctx.priorProductIdSet, ctx.priorProductNameSet);
  assertNameOnlySelectable(rawName, row.product_name, matched, ambiguous, priorAllowed);
  return matched && matched.id && matched.name ? matched : null;
}

function findPriorRatedRow(entry, priorById, priorByName) {
  if (entry.catalogId != null && priorById.has(String(entry.catalogId))) return priorById.get(String(entry.catalogId));
  const canonicalKey = String(entry.row.product_name || '').trim().toLowerCase();
  if (priorByName.has(canonicalKey)) return priorByName.get(canonicalKey);
  return entry.submittedProductName ? (priorByName.get(entry.submittedProductName) || null) : null;
}

function partialReplaceMatchNames(productEntries) {
  const names = new Set();
  for (const e of productEntries) {
    const canon = String(e.row?.product_name || '').trim().toLowerCase();
    if (canon) names.add(canon);
    if (e.submittedProductName) names.add(e.submittedProductName);
  }
  return [...names];
}

function takeLegacyLedgerId(legacyByName, spName, submittedName) {
  for (const key of [String(spName || '').trim().toLowerCase(), submittedName]) {
    if (key && legacyByName.has(key)) {
      const id = legacyByName.get(key);
      legacyByName.delete(key);
      return id;
    }
  }
  return null;
}

async function resolveRecapCatalogRow(trx, entry, { snapshotCatalogById, priorProductIdSet, priorProductNameSet } = {}) {
  if (entry.submittedProductId == null) {
    return validateNameOnlyRecapProduct(trx, entry, { snapshotCatalogById, priorProductIdSet, priorProductNameSet });
  }
  const lockedRow = snapshotCatalogById?.get(canonicalProductId(entry.submittedProductId));
  const catalog = lockedRow || await trx('products_catalog')
    .whereRaw('id::text = ?', [entry.submittedProductId])
    .first('id', 'name', 'category', 'active_ingredient', 'moa_group', 'application_method', 'active', 'tech_selectable');
  if (!catalog) throw operationalBadRequest(`Product not found: ${entry.submittedProductId}`);
  if (catalog.active === false) throw operationalBadRequest(`Product is inactive: ${catalog.name}`);
  if (catalog.tech_selectable === false && !priorProductIdSet?.has(canonicalProductId(catalog.id))) {
    throw operationalBadRequest(`Product is not selectable for field applications: ${catalog.name}`);
  }
  return catalog;
}

async function submitRecap({
  serviceId,
  actorType,
  actorId,
  technicianNotes,
  products = [],
  // Modern clients set true: the submitted product SET is deliberate, so
  // an empty set is a full deselection (clear the recorded applications),
  // not a legacy resend-only omission (codex P1 r11).
  productsConfirmed = false,
  // Recorded products the client could NOT represent in its picker
  // (renamed/inactive catalog rows). An authoritative set preserves these
  // by name instead of dropping authority for the whole submission —
  // otherwise deselecting a VISIBLE product alongside one unrepresentable
  // row would silently survive the partial path (codex P1 r16).
  productsPreserve = [],
  customerRecap,
  sendSms = false,
  clientPestRating = null,
  // Ownership identity the client's form was built against (customer,
  // property, catalog service, resolved address). Re-checked under the
  // row lock so a visit reassigned after the context loaded cannot be
  // completed with the former property's treatment (codex P1 on #4249).
  // Legacy clients omit it and keep the previous behavior.
  expectedVisit = null,
  knex = db,
}) {
  const { ok, reason, svc, eligible } = await resolveEligibility(serviceId, knex);
  if (!ok) return { ok: false, reason };
  // A visit booked by address only has no customer to record the recap against.
  if (!svc.customer_id) return { ok: false, reason: VISIT_NO_CUSTOMER_CODE };
  if (!eligible) return { ok: false, reason: 'not_pest_control' };

  // Stale-recap guard: a live job force-rescheduled to a future day
  // (rebooker allowLive) must not be completed by a recap form opened
  // before the reschedule. See track-transitions.isFutureScheduledDate.
  if (trackTransitions.isFutureScheduledDate(svc.scheduled_date)) {
    return { ok: false, reason: 'future_scheduled_date' };
  }

  if (clientPestRating != null
    && (!Number.isInteger(clientPestRating) || clientPestRating < 0 || clientPestRating > 5)) {
    return { ok: false, reason: 'client_pest_rating_invalid' };
  }

  const note = typeof technicianNotes === 'string' ? technicianNotes.trim() : '';
  const recapText = typeof customerRecap === 'string' ? customerRecap.trim() : '';
  const serviceDate = dateOnlyString(svc.scheduled_date) || etDateString();
  // transitionedBy FKs technicians(id) ON DELETE SET NULL — only a tech
  // actor has a valid id; admin operators pass null.
  const transitionedBy = actorType === 'tech' ? (actorId || null) : null;
  // Does this submit ask to text the customer, and can it?
  const wantSms = !!sendSms && !!recapText && !!svc.cust_phone;

  let recordId;
  let createdRecord = false;
  // Whether THIS submit is the one that gets to send the recap text.
  // Decided under the row lock so concurrent submits can't both send.
  let willSendSms = false;
  // Set under the lock when the heavy /complete flow already texted this
  // customer its templated completion SMS (structured_notes claim). The
  // recap text and the completion SMS are two wordings of the same
  // "service done" message — sending both double-texts the customer.
  let completionSmsAlreadySent = false;
  // Set under the lock if the visit can't be recapped (cancelled/skipped);
  // the transaction aborts having written nothing and we return ok:false.
  let rejectReason = null;
  // True when THIS submit moved the visit to completed (a performed completion).
  let completedHere = false;
  let completedAt = null;
  // Set under the lock if the existing record shows the visit was NOT performed
  // (incomplete / inspection-only / customer-declined) — gates the referral credit.
  let recapPriorNonPerformed = false;
  // True when the scheduled service was already 'completed' before this
  // recap (a re-recap / edit of a historical completion, not the completion
  // itself) — callers must not apply once-per-completion effects.
  let recapPriorCompleted = false;
  // Set inside the transaction: the staff rating passed the admin switch /
  // service-line gate (read again after commit to decide the rescore).
  let recapRatingAllowed = false;
  // Concurrency idempotency (Codex P1): scheduled_service_id has only a
  // non-unique index, so two simultaneous submits (double-tap, browser
  // retry, admin+tech race) could each pass the existing-record lookup
  // and insert duplicate service_records + double-text the customer.
  // We don't reuse service_completion_attempts here because that table is
  // keyed by service_id and shared with the real /complete flow — a recap
  // "succeeded" row would make a later genuine completion 409. Instead we
  // SELECT ... FOR UPDATE the scheduled_services row: concurrent recap
  // submits serialize on that lock, so the loser observes the winner's
  // committed status + record and takes the update (not insert) path. The
  // one-time customer SMS is gated on a recap_sms_sent_at claim taken under
  // that same lock (see below), so a duplicate/concurrent submit never
  // re-texts — while a genuine "completed earlier, text now" still sends.
  // The stop lock's key revalidation throws VISIT_STOP_MOVED when a
  // reschedule/linkage commits between its peek and lock (codex #3590
  // r13/r14) — an expected race, retried ×3 like the main completion
  // path. Nothing below mutates state before that lock, so a retry
  // restarts cleanly.
  const recapTransaction = async (trx) => {
    // Customer → stop → service matches grouping, packet closeout and
    // customer dedupe. Taking the customer snapshot after the stop lock
    // lets a concurrent packet hold the customer while waiting for this stop.
    const snapshotCustomerRow = await trx('customers')
      .where({ id: svc.customer_id })
      .forShare()
      .first('first_name', 'last_name', 'address_line1', 'address_line2', 'city', 'state', 'zip', 'latitude', 'longitude');
    // 0a. Visit-group stop lock BEFORE THE SERVICE (codex #3590 r13): the in-transaction
    //     dissolve below needs the stop advisory lock, and every other
    //     visit writer takes stop → row. Taking it before the row lock keeps
    //     that order. Best-effort against a mocked knex; on PG a failure
    //     here fails the recap (fail closed, never a stale membership).
    let visitGroups = null;
    try {
      visitGroups = require('./visit-groups');
      await visitGroups.lockStopForRow(trx, serviceId);
    } catch (vgErr) {
      if (vgErr && vgErr.code === 'VISIT_STOP_MOVED') throw vgErr;
      visitGroups = null;
    }
    // 0. Lock the service row — serializes concurrent recap submissions.
    const locked = await trx('scheduled_services')
      .where({ id: serviceId })
      .forUpdate()
      .first('id', 'status', 'scheduled_date', 'service_id', 'service_type', 'visit_id', 'is_callback',
        'customer_id', 'property_id',
        // Stamped visit address + coords feed the report identity snapshot.
        'service_address_line1', 'service_address_line2', 'service_address_city',
        'service_address_state', 'service_address_zip', 'lat', 'lng',
        // The customer's booking words freeze onto the record here too
        // (reservice-report-card.js), same as the /complete path.
        'customer_request', 'customer_request_source', 'customer_request_pests');
    // Re-read status under the lock — svc.status was read before the lock
    // and may be stale once a concurrent submit has completed the visit.
    const lockedStatus = locked ? locked.status : svc.status;
    recapPriorCompleted = lockedStatus === COMPLETED_STATUS;
    if (locked?.visit_id) {
      const allowed = await require('./visit-groups').ensureLegacyCompletable(serviceId, trx);
      if (!allowed.ok) {
        rejectReason = 'visit_grouped';
        return;
      }
    }

    // 0b. Reject a recap on a cancelled/skipped visit before writing any
    //     artifact. Returning here aborts the transaction body with nothing
    //     written (no transition, no record, no products, no SMS).
    if (NON_COMPLETABLE_STATUSES.has(lockedStatus)) {
      rejectReason = `service_${lockedStatus}`;
      return;
    }

    // 0b2. An area add-on attached after the unlocked eligibility read (Update Details) is work the recap cannot record
    //      (its product, rate and treated area) or bill through the normal completion: read again UNDER the visit lock,
    //      and refuse the stale recap as a changed visit. A failed read is "has rows" (the full form), as before the lock.
    const addOnAttachedUnderLock = await require('./area-addon-visit-rows').visitHasAreaAddOnRows(trx, serviceId).catch(() => true);
    if (addOnAttachedUnderLock) {
      rejectReason = 'visit_identity_changed';
      return;
    }

    // 0c. Re-check the stale-recap guard under the lock. The pre-lock
    //     check reads scheduled_date before FOR UPDATE — a staff live
    //     reschedule can commit while this submit waits on the lock,
    //     leaving the row pointing at a future visit that this recap
    //     must not complete (TOCTOU; Codex P1).
    if (locked && trackTransitions.isFutureScheduledDate(locked.scheduled_date)) {
      rejectReason = 'future_scheduled_date';
      return;
    }

    // 0d. Ownership identity under the lock (codex P1 on #4249): the same
    //     visit id can be moved to another property, customer or catalog
    //     service between the context read and this submit; the client's
    //     comparison against its stale context cannot see that.
    if (locked && recapVisitIdentityChanged(expectedVisit, locked, snapshotCustomerRow)) {
      rejectReason = 'visit_identity_changed';
      return;
    }

    // 1. Status -> completed. Skip only when already completed (idempotent
    //    re-recap); any other non-terminal status transitions now.
    if (lockedStatus !== COMPLETED_STATUS) {
      await transitionJobStatus({
        jobId: serviceId,
        fromStatus: lockedStatus,
        toStatus: 'completed',
        transitionedBy,
        trx,
      });
      completedHere = true;
      completedAt = new Date();
    }
    // 1b. A grouped row completing through this legacy path dissolves its
    //     open packet-less visit IN THIS TRANSACTION (codex #3590 r13):
    //     the recap has no durable attempt to replay a post-commit cleanup,
    //     so the dissolve commits with the completion or not at all.
    //     Fresh visit_id from the locked row (a stamp can commit between
    //     the route preflight and this lock); helper no-ops otherwise.
    if (visitGroups && locked && locked.visit_id) {
      await visitGroups.dissolveForLegacyCompletion(locked.visit_id, { expectChildId: serviceId, trx });
    }

    // 1c. Report identity snapshot — the same freeze the /complete rail
    //     writes (report-identity-snapshot.js): a recap-completed visit's
    //     permanent report must not follow later customer / technician /
    //     catalog edits either (codex P2 on #3742). Read in THIS trx under
    //     locks (customer above, technician here, catalog after the record
    //     lookup), keyed by the ids the record persists; a new record
    //     carries it, an existing record gains it only when this recap IS
    //     the completion (first freeze wins, same rule as the trace
    //     identity below).
    const snapshotTechnicianRow = svc.technician_id
      ? await trx('technicians').where({ id: svc.technician_id }).forShare().first('name')
      : null;

    // 2. Upsert the service_records row keyed by the direct FK. Under the
    // row lock this lookup is race-free — the loser sees the committed row.
    // Column probe fail-open to the LEGACY insert shape (schema probe or a
    // limited test double) — the snapshot is additive; the recap itself must
    // never block on it.
    let serviceRecordCols = {};
    try { serviceRecordCols = await trx('service_records').columnInfo(); } catch { serviceRecordCols = {}; }
    // Staff-entered rating: stamp the technician source (and time), same as
    // the completion form. Without the stamp the null source reads as a
    // customer rating.
    // Same admin switch + service-line gate as the completion form: with
    // technician entry off, a stale or direct request's rating is ignored
    // rather than written with technician provenance.
    if (clientPestRating != null) {
      recapRatingAllowed = activityRatingAllowed({
        settings: await loadActivityRatingSettings(trx),
        serviceLine: detectServiceLine(locked?.service_type || svc.service_type || 'Pest Control'),
      });
    }
    const staffRatingFields = clientPestRating != null && recapRatingAllowed
      ? {
        client_pest_rating: clientPestRating,
        ...(serviceRecordCols.client_pest_rating_source ? { client_pest_rating_source: 'technician' } : {}),
        ...(serviceRecordCols.client_pest_rating_at ? { client_pest_rating_at: new Date() } : {}),
        // Owner ruling 2026-09-29: a rating submitted through Recap is
        // always an explicit staff/tech action — this form has no
        // first-visit-default concept — so it always clears (or never
        // sets) the completion form's default flag. Without this a recap
        // that replaces a completion's untouched first-visit 5 with the
        // tech's own chosen rating would leave the row wrongly excluded
        // from email-division's activity averages.
        ...(serviceRecordCols.client_pest_rating_defaulted ? { client_pest_rating_defaulted: false } : {}),
      }
      : {};
    const existing = await trx('service_records')
      .where({ scheduled_service_id: serviceId })
      .orderBy('created_at', 'desc')
      .first(
        'id', 'status', 'recap_sms_sent_at', 'structured_notes', 'service_data',
        ...(serviceRecordCols.is_callback ? ['is_callback'] : []),
        ...(serviceRecordCols.service_tier ? ['service_tier'] : []),
        ...(serviceRecordCols.service_tier_source ? ['service_tier_source'] : []),
        ...(serviceRecordCols.service_id ? ['service_id'] : []),
        ...(serviceRecordCols.service_type ? ['service_type'] : []),
        ...(serviceRecordCols.service_line ? ['service_line'] : []),
      );

    // Product facts for the snapshot cover the FINAL product set: the ids
    // this submit sends PLUS the ids already recorded on the existing record
    // — a non-authoritative empty submit or productsPreserve keeps those
    // rows, and a report that still consulted the live catalog for them
    // would follow later EPA / re-entry / approval edits (codex P2 #3742
    // r4). The product loop below re-validates the submitted rows, which
    // the FOR UPDATE here keeps unchanged meanwhile.
    const { retainedProductIds, priorProductNameSet } = await loadPriorServiceProducts(trx, existing);
    const nameOnlyCandidateIds = await resolveNameOnlyCandidateIds(trx, products);
    const snapshotProductIds = [...new Set([
      ...(Array.isArray(products) ? products : []).map((p) => canonicalProductId(p?.product_id)),
      ...nameOnlyCandidateIds,
      ...retainedProductIds,
    ].filter(Boolean))].sort();
    const snapshotCatalogRows = snapshotProductIds.length
      ? await trx('products_catalog')
        .whereRaw('lower(id::text) = ANY(?)', [snapshotProductIds])
        .orderBy('id', 'asc')
        .forUpdate()
        .select('*')
      : [];
    const snapshotCatalogById = new Map(snapshotCatalogRows.map((row) => [canonicalProductId(row.id), row]));
    const reportProductFactsSnapshot = {};
    for (const productId of snapshotProductIds) {
      reportProductFactsSnapshot[productId] = approvedReportProductFacts(snapshotCatalogById.get(productId) || null);
    }
    const reportIdentitySnapshot = buildReportIdentitySnapshot({
      // Locked-row fields win over the preflight join; the preflight row
      // backfills anything the lock's column list did not carry.
      visit: { ...svc, ...(locked || {}) },
      customer: snapshotCustomerRow || null,
      technicianName: snapshotTechnicianRow ? snapshotTechnicianRow.name : null,
      productFacts: reportProductFactsSnapshot,
    });

    // Tier/provenance/callback snapshot — the SAME shared builder the heavy
    // /complete path uses (completion-tier-snapshot.js), so a recap-created
    // record carries the callback identity and the membership provenance the
    // permanent report trusts (codex #3617 r4 P1). Customer tier read
    // column-guarded: pre-provenance schemas freeze 'manual'.
    let tierSnapshot = {};
    try {
      const customerCols = await trx('customers').columnInfo();
      const custRow = customerCols.waveguard_tier
        ? await trx('customers').where({ id: svc.customer_id }).first(
          'waveguard_tier',
          ...(customerCols.waveguard_tier_source ? ['waveguard_tier_source'] : []),
          ...(customerCols.monthly_rate ? ['monthly_rate'] : []),
          ...(customerCols.billing_mode ? ['billing_mode'] : []),
        )
        : null;
      tierSnapshot = completionTierSnapshotFields({
        serviceRecordCols,
        waveguardTier: custRow?.waveguard_tier || null,
        waveguardTierSource: custRow?.waveguard_tier_source || null,
        monthlyRate: custRow?.monthly_rate ?? null,
        billingMode: custRow?.billing_mode ?? null,
        // The LOCKED row's flag: svc was read before the row lock, and an
        // admin reclassify between the read and the lock would freeze a
        // stale callback identity forever (codex #3617 GH-r2 P2).
        isCallback: locked ? locked.is_callback === true : !!svc.is_callback,
      });
    } catch { tierSnapshot = {}; /* legacy insert shape — never block the recap */ }

    // Freeze the closeout requirements in force at completion.
    // Identity (GH codex r2 P2): a re-recap of an ALREADY-COMPLETED record
    // freezes the RECORD's own historical identity — update-details may
    // have repointed the scheduled row after completion, and the freeze
    // must record the service that actually completed (same rule as the
    // backfill migration). A recap that IS the completion uses the LOCKED
    // row's identity (codex r20 rule, as frozenTraceIdentity below).
    // SAVEPOINT-wrapped inside the helper; null = lookup failed, freeze
    // nothing — never block the recap.
    const recapFreezeIdentity = (existing && String(existing.status) === 'completed'
      && (existing.service_id || existing.service_type))
      ? existing
      : (locked || svc);
    const closeoutSnap = await resolveCloseoutRequirementsSnapshotForCompletion({
      trx,
      serviceId,
      catalogServiceId: recapFreezeIdentity.service_id || null,
      serviceType: recapFreezeIdentity.service_type || null,
    });

    // At-most-once recap text: claim recap_sms_sent_at here, inside the
    // lock. If a prior submit already sent (column set), this one skips —
    // so a double-tap/retry/race never re-texts the customer, while a
    // record whose claim is still NULL (e.g. completed earlier via the
    // heavy /complete path WITHOUT a text) can still send. When that
    // /complete path DID text (completionSmsStatus claim in
    // structured_notes), the recap must not send a second, differently
    // worded completion message. A fresh 'sending' status counts too —
    // /complete writes it before the provider call, so a recap landing in
    // that window would double-text once the in-flight send delivers.
    // The 10-minute freshness window mirrors /complete's own
    // completionSmsSendingFresh guard: a stale 'sending' (crashed
    // mid-send) does not suppress, the same way /complete itself treats
    // it as retryable. If the in-flight send ultimately fails, /complete
    // overwrites the status with 'failed'/'blocked' and a recap re-submit
    // is then allowed to text.
    const existingNotes = parseStructuredNotes(existing?.structured_notes);
    // The recap is about to overwrite this record to 'completed' below. If it
    // currently reflects a NOT-performed visit (incomplete status, or a non-
    // performed visitOutcome recorded by /complete — preserved here because the
    // recap update never rewrites structured_notes), block the referral credit so
    // a recap resubmit can't reward a service that was never delivered.
    recapPriorNonPerformed = existing?.status === 'incomplete'
      || NON_PERFORMED_VISIT_OUTCOMES.has(String(existingNotes.visitOutcome || ''));
    const completionSmsAttemptedAtMs = existingNotes.completionSmsAttemptedAt
      ? new Date(existingNotes.completionSmsAttemptedAt).getTime()
      : 0;
    const completionSmsSendingFresh = existingNotes.completionSmsStatus === 'sending'
      && completionSmsAttemptedAtMs
      && Date.now() - completionSmsAttemptedAtMs < 10 * 60 * 1000;
    // 'deferred' waits on the text rail or for the stop's last job; the skipped one is told by another job's text (stop-text-hold.js).
    completionSmsAlreadySent = [['sent', 'deferred', 'skipped_recap_sms_already_sent'].includes(existingNotes.completionSmsStatus),
      existingNotes.sentSmsBody, completionSmsSendingFresh].some(Boolean);
    // Fast Complete's fixed re-service text is frozen onto the record at
    // insert (completionSmsRecapMode), before /complete writes 'sending':
    // that record's one completion text belongs to /complete, so a recap
    // landing in between must not claim and send a second wording.
    const fixedReserviceText = existingNotes.completionSmsRecapMode === require('./reservice-fixed-recap').MODE;
    const alreadyTexted = !!existing?.recap_sms_sent_at || completionSmsAlreadySent || fixedReserviceText;
    willSendSms = wantSms && !alreadyTexted;
    const smsClaim = willSendSms ? { recap_sms_sent_at: new Date() } : {};

    // Trace-identity freeze, same as the full /complete handler (codex
    // P2 on #3189): this lightweight path also completes permanent report
    // records, and without the frozen identities a later update-details
    // edit would re-resolve the mutable schedule rows. Computed for BOTH
    // branches (codex P2 r19): a recap that completes a pre-existing
    // draft/legacy record must freeze too, merging only when the fields
    // are absent so an earlier full completion's freeze is never
    // overwritten. Fail-soft — a lookup error omits the fields.
    let frozenTraceIdentity = {};
    try {
      const { resolveCompletionProfileForScheduledService } = require('./service-completion-profiles');
      // Resolve from the LOCKED row's identity (codex P2 r20): an
      // update-details transaction can repoint service_id/service_type
      // between the pre-lock read and this lock — the freeze must record
      // the service that is actually completing.
      const lockedIdentity = locked
        ? { id: serviceId, service_id: locked.service_id, service_type: locked.service_type }
        : svc;
      const recapProfile = await resolveCompletionProfileForScheduledService(lockedIdentity, trx);
      // Lines freeze their key + findings pointer too (codex P2 r21) —
      // shared freezer, same fail-soft posture as the /complete path.
      const { frozenAddonLinesForCompletion } = require('./service-report/trace-eligibility');
      const recapAddonLines = await frozenAddonLinesForCompletion(serviceId, trx).catch(() => null);
      // The freeze must be SAFE for the key's classification family —
      // typed and pointer-required keys stay live-resolvable without
      // their pointer, same as the /complete path (codex P2 r28/r29).
      const { primaryIdentityFreezable } = require('./service-report/trace-eligibility');
      // The visit's place in its plan series, and the cycle of each line that has a cadence of its own
      // (returning-setup-fee-waiver.js reads both), like the /complete path. Only when this recap performs the
      // completion: a later re-recap would freeze today's schedule as the completion's.
      const recapPlan = recapPriorCompleted ? null
        : await require('./returning-setup-fee-waiver').frozenPlanSeriesForCompletion(serviceId, trx, recapAddonLines).catch(() => null);
      frozenTraceIdentity = {
        ...(recapPlan ? { completedSeries: recapPlan.series } : {}),
        ...(!primaryIdentityFreezable(recapProfile || {})
          ? {}
          : {
            completedServiceKey: recapProfile?.serviceKey || null,
            completedServiceName: (locked ? locked.service_type : svc.service_type) || null,
          }),
        ...(Array.isArray(recapAddonLines)
          ? { completedAddonLines: (recapPlan && recapPlan.addonLines) || recapAddonLines }
          : {}),
      };
    } catch { /* legacy live-row behavior */ }

    if (existing) {
      let mergedServiceData;
      try {
        const existingData = typeof existing.service_data === 'string'
          ? JSON.parse(existing.service_data || '{}')
          : (existing.service_data || {});
        // Fields merge INDEPENDENTLY (codex P2 r28): a /complete whose
        // add-on freezer transiently failed leaves completedServiceKey
        // present but completedAddonLines absent — the recap fills only
        // what is missing, never overwriting an existing freeze.
        const missing = {};
        if (!Object.prototype.hasOwnProperty.call(existingData, 'completedServiceKey')
          && Object.prototype.hasOwnProperty.call(frozenTraceIdentity, 'completedServiceKey')) {
          missing.completedServiceKey = frozenTraceIdentity.completedServiceKey;
          missing.completedServiceName = frozenTraceIdentity.completedServiceName;
        }
        if (!Object.prototype.hasOwnProperty.call(existingData, 'completedAddonLines')
          && Object.prototype.hasOwnProperty.call(frozenTraceIdentity, 'completedAddonLines')) {
          missing.completedAddonLines = frozenTraceIdentity.completedAddonLines;
        }
        if (!Object.prototype.hasOwnProperty.call(existingData, 'completedSeries')
          && Object.prototype.hasOwnProperty.call(frozenTraceIdentity, 'completedSeries')) {
          missing.completedSeries = frozenTraceIdentity.completedSeries;
        }
        // Only when THIS recap is the completion (the existing row is not
        // yet 'completed'): a resend/retry against a record completed
        // long ago must not freeze today's customer / technician as if
        // they were the completion-time identity (pre-push codex P1). A
        // record the tech marked incomplete carries the identity of THAT
        // moment; the recap that actually completes the visit owns the
        // completion-time identity and replaces it (pre-push codex P1).
        if (existing.status !== COMPLETED_STATUS) {
          missing.reportIdentitySnapshot = reportIdentitySnapshot;
          // The booking words freeze with the completion, fill-if-absent,
          // and only when THIS recap performs the completion transition
          // (the locked scheduled row was not already completed): a recap
          // re-submit on history never freezes today's booking words.
          const frozenRequest = recapPriorCompleted ? null
            : require('./service-report/reservice-report-card').freezeReserviceRequest(locked);
          if (frozenRequest && !Object.prototype.hasOwnProperty.call(existingData, 'reserviceRequest')) {
            missing.reserviceRequest = frozenRequest;
          }
        }
        if (Object.keys(missing).length) {
          mergedServiceData = JSON.stringify({ ...existingData, ...missing });
        }
      } catch { /* leave service_data untouched */ }
      // Backfill ONLY the callback identity, and only when the existing row
      // never carried it: is_callback comes from the SCHEDULED row and is
      // immutable evidence of what the visit was. Tier/provenance are NEVER
      // backfilled on a retry — the customer's row is mutable, so a later
      // membership could stamp an old visit as a member visit and make its
      // permanent report claim $0 (codex r5 P1). A record created without
      // the tier snapshot stays unfrozen, and the money claim stays refused.
      const snapshotBackfill = {};
      if (Object.prototype.hasOwnProperty.call(tierSnapshot, 'is_callback')) {
        // NULL fills from the completion snapshot. An explicit false is
        // promoted ONLY on the record's OWN frozen completedServiceKey —
        // the same creation-time evidence migration 20260830000051 uses —
        // never from the scheduled row's mutable flag (codex r10 P1): a
        // post-completion update-details reclassify must not rewrite a
        // historical non-callback report on a recap retry. The frozen-key
        // path exists for the rolling-deploy window where an old pod mints
        // a default-false record AFTER the one-shot migration already ran
        // (codex r12 P1). Never demotes.
        if (existing.is_callback == null) {
          snapshotBackfill.is_callback = tierSnapshot.is_callback;
        } else if (existing.is_callback === false) {
          let frozenKey = null;
          try {
            const existingServiceData = typeof existing.service_data === 'string'
              ? JSON.parse(existing.service_data)
              : (existing.service_data || {});
            frozenKey = existingServiceData?.completedServiceKey || null;
          } catch { frozenKey = null; }
          if (frozenKey === 'pest_re_service' || frozenKey === 'lawn_re_service') {
            snapshotBackfill.is_callback = true;
          }
        }
      }
      await trx('service_records').where({ id: existing.id }).update({
        technician_notes: note || null,
        status: 'completed',
        ...snapshotBackfill,
        // Fill-if-absent: a record created before the line was stamped at
        // insert gets the same frozen verdict (pre-push codex P1).
        ...(serviceRecordCols.service_line && !existing.service_line
          ? { service_line: detectServiceLine(existing.service_type || svc.service_type || 'Pest Control') }
          : {}),
        ...(mergedServiceData ? { service_data: mergedServiceData } : {}),
        ...staffRatingFields,
        ...smsClaim,
        // The completion TRANSITION owes the yard-sign kit: a durable marker
        // the route's consumption hook reads and clears, so a retry after a
        // crash between this commit and the hook still consumes, while a
        // recap edit of an already-completed visit (no transition) never
        // does (GH codex r3 P1).
        ...(recapPriorCompleted ? {} : { field_flags: completionSuppliesOwedMarker(trx) }),
        updated_at: new Date(),
      });
      // Merge-if-absent requirement freeze — ATOMIC guarded jsonb key
      // merge on the CURRENT column value (GH codex r2 P1): concurrent
      // structured_notes writers (deferred completion finalization's SMS
      // claims) merge keys without the scheduled-service lock, so a
      // whole-column read-modify-write here could erase them. The IS NULL
      // guard keeps first-freeze-wins.
      if (closeoutSnap && !existingNotes.closeoutRequirements) {
        await trx('service_records')
          .where({ id: existing.id })
          .whereRaw(`(structured_notes -> 'closeoutRequirements') IS NULL`)
          .update({
            structured_notes: trx.raw(
              `COALESCE(structured_notes, '{}'::jsonb) || jsonb_build_object('closeoutRequirements', ?::jsonb)`,
              [JSON.stringify(closeoutSnap)],
            ),
          });
      }
      recordId = existing.id;
    } else {
      const inserted = await trx('service_records').insert({
        customer_id: svc.customer_id,
        technician_id: svc.technician_id || null,
        scheduled_service_id: serviceId,
        service_date: serviceDate,
        service_type: svc.service_type || 'Pest Control',
        // Report line, frozen at write like the /complete path (see
        // project-completion buildServiceRecordInsert for the reader note).
        ...(serviceRecordCols.service_line
          ? { service_line: detectServiceLine(svc.service_type || 'Pest Control') }
          : {}),
        status: 'completed',
        technician_notes: note || null,
        ...tierSnapshot,
        ...(closeoutSnap && serviceRecordCols.structured_notes
          ? { structured_notes: JSON.stringify({ closeoutRequirements: closeoutSnap }) }
          : {}),
        service_data: JSON.stringify({
          ...frozenTraceIdentity,
          reportIdentitySnapshot,
          // The customer's booking words, frozen with the completion like
          // the /complete path (reservice-report-card.js).
          // Only when this recap performs the completion: recreating a record
          // for a visit already completed never freezes today's words.
          ...(() => {
            const frozenRequest = recapPriorCompleted ? null
              : require('./service-report/reservice-report-card').freezeReserviceRequest(locked);
            return frozenRequest ? { reserviceRequest: frozenRequest } : {};
          })(),
        }),
        ...staffRatingFields,
        ...smsClaim,
        // completion_supplies_owed: this recap performs the completion
        // transition (see the update branch above).
        field_flags: JSON.stringify({ recap: true, recap_source: actorType || 'admin', ...(recapPriorCompleted ? {} : { completion_supplies_owed: true }) }),
      }).returning('id');
      recordId = inserted[0]?.id || inserted[0];
      createdRecord = true;
    }

    // Attach photos captured before closeout while the visit lock is still
    // held, so durable uploads cannot remain indefinitely in staging.
    await promoteStagedServicePhotos({ scheduledServiceId: serviceId, serviceRecordId: recordId, knex: trx });
    await require('./corrects-visit').linkIfReservice(trx, svc);

    // 3. service_products for the chemicals the tech selected. The rate is
    // TECHNICIAN-CONFIRMED: the recap modal collects it in an editable field
    // (prefilled from the catalog default, same computation as
    // CompletionPanel) and submits it per product. The server records only a
    // submitted rate — it never writes a catalog default as an observed
    // application (codex P1 r5): application_rate feeds the compliance
    // ledger and application-limit math, which read it as ground truth.
    const productEntries = (Array.isArray(products) ? products : [])
      .map((p) => {
        const rate = p.application_rate != null && p.application_rate !== ''
          ? Number(p.application_rate)
          : null;
        const unit = String(p.rate_unit || '').trim();
        return {
          // Modern clients send the selected catalog row's id and
          // rate_confirmed: true. Both are validated/consumed server-side
          // below — neither is trusted as-is (codex P1s r9).
          submittedProductId: p.product_id != null ? String(p.product_id) : null,
          rateConfirmed: p.rate_confirmed === true,
          row: {
            service_record_id: recordId,
            product_name: String(p.product_name || p.name || '').slice(0, 150),
            product_category: p.product_category || p.category || null,
            active_ingredient: p.active_ingredient || null,
            moa_group: p.moa_group || null,
            notes: p.notes || null,
            ...(Number.isFinite(rate) && rate > 0 && unit
              ? { application_rate: rate, rate_unit: unit.slice(0, 50) }
              : {}),
          },
        };
      })
      .filter((e) => e.row.product_name);
    const productRows = productEntries.map((e) => e.row);
    // Replace product rows only when this submit specifies a set, so an
    // explicit re-selection isn't additive. An EMPTY submission from a
    // legacy client must not wipe the recorded applications (resend-only
    // reopen). A modern client marks its set deliberate with
    // productsConfirmed, so a CONFIRMED empty set is a full deselection
    // (codex P1 r11): the recorded rows are cleared and every attributable
    // ledger row retracted, same as deselecting them one by one.
    const preserveNames = (Array.isArray(productsPreserve) ? productsPreserve : [])
      .map((n) => String(n || '').trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 100);
    const confirmedEmptyReplace = productsConfirmed === true
      && productRows.length === 0
      && Array.isArray(products)
      && !createdRecord;
    if (productRows.length || confirmedEmptyReplace) {
      // GATE_LAWN_BERMUDA_REMOVAL: a record that already carries Recognition (recorded through
      // /complete) cannot have its products replaced here: the replace would retract the row the
      // bermuda removal caps count. Checked BEFORE anything is deleted or retracted.
      await require('./lawn-bermuda-removal').refuseStepSprayOnRecap(trx, recordId, { existing: true });
      // Resolve each submitted catalog id to a REAL catalog row before
      // anything is persisted (codex P1 r9): the exact id keys the
      // compliance ledger identity, so a name-pattern fallback ("Advion
      // Cockroach Gel" ilike-matching "Advion Cockroach Gel Bait") is used
      // only for payloads without an id. id::text comparison so a garbage
      // id from an arbitrary caller can't throw a cast error mid-trx.
      const hasProductIdCol = await trx.schema
        .hasColumn('service_products', 'product_id')
        .catch(() => false);
      const hasMethodCol = await trx.schema
        .hasColumn('service_products', 'application_method')
        .catch(() => false);
      for (const entry of productEntries) {
        // Rate units share the /complete allowlist (codex P1 r11): a
        // typo'd or unsupported unit from a stale client or direct API
        // caller must not reach service_products or the FDACS ledger.
        if (entry.row.rate_unit && !isValidRateUnit(entry.row.rate_unit)) {
          const err = new Error(`Invalid product unit for ${entry.row.product_name}`);
          err.isOperational = true;
          err.statusCode = 400;
          throw err;
        }
        // Retain the original submitted name ONLY for name-only submissions
        // (verified to resolve to this catalog row) so an ID-backed submission
        // with a mismatched label can never touch another product's row or rate.
        entry.submittedProductName = entry.submittedProductId == null
          ? String(entry.row.product_name || '').trim().toLowerCase()
          : null;
        // Validate both ID-submitted and name-only entries against active /
        // tech_selectable quarantine (preserving previously recorded visit rows).
        const catalog = await resolveRecapCatalogRow(trx, entry, {
          snapshotCatalogById,
          priorProductIdSet: new Set(retainedProductIds),
          priorProductNameSet,
        });
        if (!catalog) continue;
        entry.catalogId = catalog.id;
        if (hasProductIdCol) entry.row.product_id = entry.catalogId;
        // Bind the persisted row's metadata to the VALIDATED catalog row
        // (codex P1 r10) — the compliance writer resolves EPA/AI facts
        // from the id, so the displayed name/category must come from the
        // same row, not from caller-supplied fields that may be stale.
        // Same authority order as the /complete path.
        if (catalog.name) entry.row.product_name = String(catalog.name).slice(0, 150);
        entry.row.product_category = catalog.category ?? entry.row.product_category;
        entry.row.active_ingredient = catalog.active_ingredient ?? entry.row.active_ingredient;
        entry.row.moa_group = catalog.moa_group ?? entry.row.moa_group;
        // An explicit catalog method is a truthful application detail
        // (codex P1 r10: the FDACS row otherwise records no method).
        // Methodless products stay null — null is "not recorded"; a
        // fabricated method would be a false field observation.
        if (catalog.application_method && hasMethodCol) {
          entry.row.application_method = catalog.application_method;
        }
      }
      // A re-submitted product with NO rate from a client that did NOT
      // confirm the field state (older client, API caller) keeps the rate
      // already recorded for it: the previously observed value outranks
      // absence and must survive the replace-not-merge delete below. A
      // rate-less row WITH rate_confirmed is a deliberate clear (codex P1
      // r9) — the tech removed a wrong rate, so nothing is restored.
      const rateless = productEntries
        .filter((e) => e.row.application_rate == null && !e.rateConfirmed);
      if (rateless.length && !createdRecord) {
        const priorRows = await trx('service_products')
          .where({ service_record_id: recordId })
          .select([
            'product_name', 'application_rate', 'rate_unit',
            ...(hasProductIdCol ? ['product_id'] : []),
          ])
          .catch(() => []);
        const withRate = (Array.isArray(priorRows) ? priorRows : [])
          .filter((r) => r.application_rate != null);
        // Catalog id first (codex P2 r17): binding already rewrote the
        // row's product_name to the CURRENT catalog name, so after a
        // rename the recorded row's old name can never match — only the
        // stable id can. Names remain the fallback for id-less rows.
        const priorById = new Map(
          withRate.filter((r) => r.product_id != null).map((r) => [String(r.product_id), r]),
        );
        const priorByName = new Map(
          withRate.map((r) => [String(r.product_name || '').trim().toLowerCase(), r]),
        );
        for (const e of rateless) {
          const prior = findPriorRatedRow(e, priorById, priorByName);
          if (prior) {
            e.row.application_rate = prior.application_rate;
            e.row.rate_unit = prior.rate_unit;
          }
        }
      }
      // Product-less legacy ledger rows (product_id NULL — a supported
      // legacy state in the FDACS writer) are reachable ONLY through
      // their service_product_id link, which the delete below SET-NULLs.
      // Capture them WITH their source row's product name BEFORE the FK
      // link is erased (codex P1 r14) so the replace can reconcile them:
      // a same-name replacement row re-adopts its legacy row (one record,
      // no second identified row minted beside it), and an authoritative
      // set retracts the leftovers like any other deselected application
      // — the retraction sweep's product_id predicate can't reach them.
      const legacyLedgerRows = createdRecord
        ? []
        : await trx('property_application_history')
          .leftJoin('service_products', 'property_application_history.service_product_id', 'service_products.id')
          .where('property_application_history.service_record_id', recordId)
          .whereNull('property_application_history.product_id')
          .whereNotNull('property_application_history.service_product_id')
          .select('property_application_history.id as ledger_id', 'service_products.product_name');
      const legacyByName = new Map();
      for (const row of (Array.isArray(legacyLedgerRows) ? legacyLedgerRows : [])) {
        const name = String(row.product_name || '').trim().toLowerCase();
        if (name && !legacyByName.has(name)) legacyByName.set(name, row.ledger_id);
      }
      // An AUTHORITATIVE set (productsConfirmed) replaces everything; an
      // UNCONFIRMED set replaces only the rows it names — a recorded
      // product the client could not represent (inactive/renamed, so the
      // modal cleared productsConfirmed) must survive a partial resubmit
      // (codex P1 r12), keeping both its service_products row and its
      // live ledger link.
      if (productsConfirmed === true) {
        let clearQuery = trx('service_products').where({ service_record_id: recordId });
        if (preserveNames.length) {
          // The named unrepresentable rows (and their live ledger links)
          // survive an otherwise-authoritative replace (codex P1 r16).
          clearQuery = clearQuery.whereRaw(
            'LOWER(TRIM(product_name)) != ALL(?::text[])',
            [preserveNames],
          );
        }
        await clearQuery.del();
      } else {
        await trx('service_products')
          .where({ service_record_id: recordId })
          .whereRaw('LOWER(TRIM(product_name)) = ANY(?::text[])', [
            partialReplaceMatchNames(productEntries),
          ])
          .del();
      }
      const insertedProducts = productRows.length
        ? await trx('service_products')
          .insert(productRows)
          .returning(['id', 'product_name', 'application_rate', 'rate_unit'])
        : [];
      // The delete above SET-NULLs the compliance ledger's
      // (property_application_history) service_product_id link, and the
      // ledger's stable (service_record_id, product_id) identity makes
      // createComplianceRecords skip — not replace — these applications on
      // any later run. A recap that edits a recorded rate must not leave
      // the ledger (the DACS inspector export and application-limit caps
      // read it as ground truth) holding the stale value (codex P1 r7):
      // re-link each replacement row to its ledger row and sync the
      // recorded rate, in the same trx as the replace so the report and
      // the ledger can never diverge. The validated exact catalog id wins;
      // the ledger writer's name resolution is the id-less fallback. A
      // rate-less row from a legacy client leaves the ledger rate standing
      // (absence never erases an observed value); a CONFIRMED clear (codex
      // P1 r9) clears the ledger rate with it.
      const linkedCatalogIds = [];
      const insertedList = Array.isArray(insertedProducts) ? insertedProducts : [];
      for (let i = 0; i < insertedList.length; i += 1) {
        const sp = insertedList[i];
        // returning() preserves insert order, so the entry metadata
        // (validated catalog id, rate_confirmed) pairs by index.
        const entry = productEntries[i] || {};
        if (!sp?.id || !sp.product_name) continue;
        let ledgerProductId = entry.catalogId ?? entry.resolvedLedgerCatalogId ?? null;
        if (ledgerProductId == null && !entry.resolvedLedgerChecked) {
          const catalog = await trx('products_catalog')
            .where('name', 'ilike', `%${sp.product_name}%`)
            .first('id');
          ledgerProductId = catalog?.id ?? null;
        }
        const ledgerSyncPatch = {
          service_product_id: sp.id,
          // Re-selecting a previously deselected product un-retracts
          // its ledger row — the re-link IS the correction record.
          retracted_at: null,
          retraction_reason: null,
          // The validated catalog method reaches EXISTING ledger rows
          // too (codex P1 r12) — createComplianceRecords skips the
          // stable (service_record_id, product_id) row, so this sync is
          // the only writer that can refresh its method.
          ...(entry.row && entry.row.application_method
            ? { application_method: entry.row.application_method }
            : {}),
          ...(sp.application_rate != null
            ? { application_rate: sp.application_rate, rate_unit: sp.rate_unit || null }
            : entry.rateConfirmed
              ? { application_rate: null, rate_unit: null }
              : {}),
        };
        let synced = 0;
        if (ledgerProductId != null) {
          linkedCatalogIds.push(ledgerProductId);
          synced = await trx('property_application_history')
            .where({ service_record_id: recordId, product_id: ledgerProductId })
            .update(ledgerSyncPatch);
        }
        // No identified ledger row took the sync — re-adopt a captured
        // product-less legacy row of the same name instead (codex P1
        // r14): the legacy row stays THE record of this application, and
        // createComplianceRecords sees it linked so it never mints a
        // second identified row beside it.
        if (!synced) {
          const legacyId = takeLegacyLedgerId(legacyByName, sp.product_name, entry.submittedProductName);
          if (legacyId != null) {
            await trx('property_application_history')
              .where({ id: legacyId })
              .update(ledgerSyncPatch);
          }
        }
      }
      // Deselected products (codex P1 r9): the replace removed their
      // service_products rows, so their ledger rows still carry a NULL
      // link after the re-link pass above. RETRACT them — never delete
      // (codex P1 r10): the ledger is append-safe by design (the FK is ON
      // DELETE SET NULL so rows survive product replacement), so the row
      // stays as the auditable record of the correction while compliance
      // reporting and application-limit totals (which filter
      // retracted_at) mirror the corrected record. Rows with no catalog
      // product are left standing: they can't be attributed to a specific
      // product, and an unmatched-name replacement row keeps such a row
      // as the record of its application. Only an AUTHORITATIVE set may
      // retract (codex P1 r12) — an unconfirmed partial submit preserved
      // its unmatched rows above, so absence from it proves nothing.
      if (productsConfirmed === true) {
        // Preserved (unrepresentable) products survive the replace, but
        // an EARLIER pre-retraction-era replace may have left their
        // identified ledger row orphaned (service_product_id nulled by ON
        // DELETE SET NULL) — and linkedCatalogIds only carries submitted
        // products, so the sweep would retract an application that is
        // still on the service record (codex P1 r17). Re-link each
        // preserved row's orphaned ledger row to its surviving
        // service_products row and exclude its catalog id from the sweep.
        if (preserveNames.length) {
          const preservedRows = await trx('service_products')
            .where({ service_record_id: recordId })
            .whereRaw('LOWER(TRIM(product_name)) = ANY(?::text[])', [preserveNames])
            .select(['id', 'product_name', ...(hasProductIdCol ? ['product_id'] : [])]);
          for (const row of (Array.isArray(preservedRows) ? preservedRows : [])) {
            let preservedCatalogId = row.product_id ?? null;
            if (preservedCatalogId == null && row.product_name) {
              const catalog = await trx('products_catalog')
                .where('name', 'ilike', `%${row.product_name}%`)
                .first('id');
              preservedCatalogId = catalog?.id ?? null;
            }
            if (preservedCatalogId == null) continue;
            linkedCatalogIds.push(preservedCatalogId);
            await trx('property_application_history')
              .where({ service_record_id: recordId, product_id: preservedCatalogId })
              .whereNull('service_product_id')
              .update({ service_product_id: row.id });
          }
        }
        let staleLedgerQuery = trx('property_application_history')
          .where({ service_record_id: recordId })
          .whereNull('service_product_id')
          .whereNotNull('product_id')
          .whereNull('retracted_at');
        if (linkedCatalogIds.length) {
          staleLedgerQuery = staleLedgerQuery.whereNotIn('product_id', linkedCatalogIds);
        }
        await staleLedgerQuery.update({
          retracted_at: new Date(),
          retraction_reason: 'recap_deselected',
        });
        // Captured product-less rows no replacement re-adopted: their
        // source row was deleted and the authoritative set does not
        // contain them — retract them like any other deselected
        // application (codex P1 r14).
        const leftoverLegacyIds = [...legacyByName.values()];
        if (leftoverLegacyIds.length) {
          await trx('property_application_history')
            .whereIn('id', leftoverLegacyIds)
            .whereNull('service_product_id')
            .whereNull('retracted_at')
            .update({
              retracted_at: new Date(),
              retraction_reason: 'recap_deselected',
            });
        }
      }
      // A first-time recap completion (never through /complete) has NO
      // ledger rows for the update above to hit — the recap was the only
      // completion path that skipped the FDACS writer entirely (codex P1
      // r8). Run the shared idempotent writer after the sync, in the same
      // trx: rows the loop just re-linked are already ledgered (unique
      // service_product_id / stable record+product identity) and are
      // skipped; anything new — a fresh recap completion, a product added
      // on an edit — gets its compliance row with the recap's
      // technician-confirmed rate.
      if (productRows.length) {
        const ComplianceService = require('./compliance');
        await ComplianceService.createComplianceRecords(recordId, { trx });
        // GATE_LAWN_BERMUDA_REMOVAL: the pest recap never records Recognition, the bermuda removal
        // step's counted herbicide. It is judged on the ledger rows just written, so a product sent
        // by id, by a legacy name or with no rate is caught the same way; the refusal rolls the
        // whole recap back. Gate off, or no Recognition row: nothing.
        await require('./lawn-bermuda-removal').refuseStepSprayOnRecap(trx, recordId);
      }
    }

    // Re-completing an EXISTING record rewrites its notes / rating / products —
    // all of which the service report renders — so drop any cached PDF for it.
    // The report cache key is content-insensitive, so without this the next
    // view/email would serve the pre-edit PDF. New records have no cached PDF.
    if (existing) {
      await invalidateServiceReportPdfCache(recordId, trx);
    }
  };
  for (let stopAttempt = 0; stopAttempt < 3; stopAttempt += 1) {
    try {
      await knex.transaction(recapTransaction);
      break;
    } catch (trxErr) {
      if (trxErr && trxErr.code === 'VISIT_STOP_MOVED' && stopAttempt < 2) continue;
      throw trxErr;
    }
  }

  // Cancelled/skipped visit: nothing was written, skip all completion
  // side effects (track-complete, SMS) and report the rejection.
  if (rejectReason) {
    logger.info(`[pest-recap] recap rejected service=${serviceId} reason=${rejectReason}`);
    return { ok: false, reason: rejectReason };
  }

  // Referral reward: a recap completes a PERFORMED visit (we're past the
  // cancelled/skipped reject guard above), so a referred customer's first
  // *recurring* service can land here. The helper re-confirms THIS visit is
  // recurring — a one-time pest visit never qualifies — and handles idempotency
  // itself. Best-effort; never blocks. Skip when the recap is re-completing a
  // visit that was previously recorded as NOT performed (incomplete / inspection /
  // declined) — re-completing it must not mint a reward for a service never done.
  if (!recapPriorNonPerformed) {
    try {
      const referralEngine = require('./referral-engine');
      await referralEngine.creditReferralOnFirstService({ customerId: svc.customer_id, serviceId });
    } catch (referralErr) {
      logger.warn(`[pest-recap] referral first-service credit failed for customer=${svc.customer_id}: ${referralErr.message}`);
    }
    // Same performed-visit signal as the referral credit: convert the
    // originating lead to won if it's still open. Best-effort + idempotent;
    // only matches never-converted leads.
    try {
      const { convertLeadFromEvent } = require('./lead-estimate-link');
      await convertLeadFromEvent({ source: 'service_completed', customerId: svc.customer_id, booking: svc });
    } catch (leadErr) {
      logger.warn(`[pest-recap] lead conversion failed for customer=${svc.customer_id}: ${leadErr.message}`);
    }
  }

  // A recap is a PERFORMED completion: when it completed a street-level address hold's visit, the shared
  // transition stamped the field confirmation, and the hold is released here (before the recap text, so
  // the recap is no longer a held message). A no-op for every other visit; best-effort — an unreleased hold
  // keeps the recap held (its claim is released below) and the lazy activation / sweep retry the release.
  if (completedHere) {
    const holdReleased = await require('./outbound-review-confirm').releaseStreetLevelHoldForPerformedCompletion(serviceId, { technicianId: transitionedBy }, 'pest-recap');
    if (holdReleased === false) logger.warn(`[pest-recap] street-level hold for ${serviceId} was not released; the recap text stays held`);
  }

  // 4. Customer-facing track_state -> complete (best-effort, post-trx).
  let trackCompleted = false;
  try {
    const tr = await trackTransitions.markComplete(serviceId, { actorType, actorId });
    trackCompleted = !!tr?.ok;
  } catch (err) {
    logger.warn(`[pest-recap] markComplete failed for ${serviceId}: ${err.message}`);
  }

  // 4b. One-time card-on-file hold: the recap path completes WITHOUT invoicing,
  // so a held card would otherwise never be charged. For a held card-hold job
  // only, this mints the completion invoice from the recap's service record and
  // charges the saved card. Dark until ONE_TIME_CARD_HOLD; no-op when no hold
  // exists (normal recaps stay no-bill). Best-effort — never blocks the recap.
  try {
    const CardHolds = require('./estimate-card-holds');
    const holdResult = await CardHolds.chargeCardHoldForRecapCompletion({
      scheduledServiceId: serviceId,
      serviceRecordId: recordId,
      // A re-completed NOT-performed visit (incomplete / inspection-only /
      // declined) must not auto-charge a full completion fee — route to review.
      priorNonPerformed: recapPriorNonPerformed,
    });
    // Appointment-card completion lane (Codex #3153 r1 P1): a one-time visit
    // whose card came through the /secure link makes the same "charged after
    // completion" promise but has no hold row — without this fallback a
    // recap closeout leaves it uncharged forever. Runs ONLY when the hold
    // rail positively owns nothing here; any other hold outcome (charged,
    // review, failed) means that rail handled or parked the visit.
    if (!holdResult?.charged && ['no_hold', 'feature_disabled'].includes(holdResult?.reason)) {
      const ApptCards = require('./appointment-card-request');
      await ApptCards.chargeAppointmentCardForRecapCompletion({
        scheduledServiceId: serviceId,
        serviceRecordId: recordId,
        priorNonPerformed: recapPriorNonPerformed,
      });
    }
  } catch (err) {
    logger.warn(`[pest-recap] card-hold completion charge failed for ${serviceId}: ${err.message}`);
    // The completed visit may be UNBILLED with no pay-link fallback (Codex
    // #3153 r13 P1) — e.g. the hold rail threw BEFORE the appointment-card
    // fallback could run its own alerting. Best-effort office alert from
    // this outer boundary so a saved-card recap never strands silently.
    try {
      await require('./notification-service').notifyAdmin(
        'billing',
        'Recap completion needs billing review (saved card)',
        `A recap-completed visit's saved-card billing step errored before it could resolve (${err.message}). Review the visit's billing and collect manually if appropriate.`,
        {
          link: svc?.customer_id ? `/admin/customers?customerId=${svc.customer_id}` : '/admin/dispatch',
          metadata: { scheduledServiceId: serviceId, reason: 'recap_billing_error' },
        },
      );
    } catch (notifyErr) {
      logger.warn(`[pest-recap] recap billing alert failed: ${notifyErr.message}`);
    }
  }

  // 5. Optional customer recap SMS. Only the submit that won the
  //    recap_sms_sent_at claim under the lock reaches the send — a
  //    concurrent/retried submit has willSendSms=false and is skipped.
  let smsSent = false;
  let smsError = null;
  if (willSendSms) {
    try {
      const msg = await sendCustomerMessage({
        to: svc.cust_phone,
        // recapText is the full recap (stored for the service report); the SMS
        // gets the tightened, sentence-complete version.
        body: smsRecap(recapText),
        channel: 'sms',
        audience: 'customer',
        purpose: 'service_completion',
        customerId: svc.customer_id,
        identityTrustLevel: 'admin_operator',
        // scheduled_service_id lets the shared send step hold the recap while an address hold is live.
        metadata: { original_message_type: 'pest_recap', service_record_id: recordId, scheduled_service_id: serviceId },
      });
      smsSent = !(msg?.blocked || msg?.sent === false);
      if (!smsSent) smsError = msg?.code || msg?.reason || 'blocked';
    } catch (err) {
      smsError = err.message;
      logger.warn(`[pest-recap] recap SMS failed for ${serviceId}: ${err.message}`);
    }
    if (!smsSent) {
      // Send failed/blocked — release the at-most-once claim so a later
      // retry can re-attempt the text instead of being permanently skipped.
      await knex('service_records')
        .where({ id: recordId })
        .update({ recap_sms_sent_at: null })
        .catch((err) => logger.warn(`[pest-recap] failed to release recap SMS claim for ${serviceId}: ${err.message}`));
    }
  } else if (sendSms && recapText && !svc.cust_phone) {
    smsError = 'no_phone';
  } else if (wantSms && completionSmsAlreadySent) {
    // The /complete flow already texted this customer its completion SMS
    // for this visit — a recap text on top would be the "two different
    // versions of the same message" double-text.
    smsError = 'completion_sms_already_sent';
  } else if (wantSms) {
    // Wanted to text but the claim was already taken (concurrent double-
    // submit, or a recap that already texted this customer): no-op.
    smsError = 'duplicate_suppressed';
  }

  // Cross-sell evidence pre-warm is DELIBERATELY NOT wired here (codex
  // #3382 rounds r1–r3 converged on this): recap-created service_records
  // carry no report_template_version, and reports-public returns the base
  // payload for non-v1 records before the builder that composes crossSell —
  // those reports render the legacy layout with NO card, so warming buys
  // nothing. The only v1 records this path touches are re-recaps of visits
  // completed through /complete — where the scheduled row is already
  // 'completed', this submit is not the transition winner, and the ORIGINAL
  // completion already warmed through the dispatch call site. Both branches
  // together make a recap-side warm unreachable; if recap completions ever
  // start stamping service_report_v1 (a product decision — the v1 layout
  // presents findings/coverage the recap doesn't capture), wire the warm
  // AFTER the SMS send above: the transaction durably claims
  // recap_sms_sent_at, and nothing may sit between that claim and the send.

  // Digital business card: a recap completion is a real performed visit —
  // mirror the /complete path's best-effort mint so a customer whose FIRST
  // completed visit lands through the recap flow still gets their card, tied
  // to the right tech/visit (Codex P2 on PR #2588 round 2). Skips recaps of
  // previously non-performed visits (incomplete / inspection_only /
  // customer_declined), matching the referral-credit gating above (Codex P2
  // round 3). Fire-and-forget.
  if (!recapPriorNonPerformed) {
    try {
      const CustomerCardService = require('./customer-card');
      void CustomerCardService.ensureCardForCompletion({
        customerId: svc.customer_id,
        serviceRecordId: recordId,
        scheduledServiceId: serviceId,
      }).catch((e) => logger.warn(`[pest-recap] card mint failed (customerId=${svc.customer_id} errType=${e?.name || 'Error'})`));
    } catch (e) {
      logger.warn(`[pest-recap] card mint dispatch failed: ${e?.name || 'Error'}`);
    }
  }

  // Post-visit SMS re-draft revision (owner 2026-11-27, Decision 4D): fire on
  // first successful recap completion only (skips edits and prior non-performed).
  maybeTriggerPostVisitRedraft({
    completedHere,
    recapPriorCompleted,
    recapPriorNonPerformed,
    svc,
    recordId,
    serviceDate,
    completedAt,
  });

  logger.info(
    `[pest-recap] recap committed service=${serviceId} record=${recordId} `
    + `actor=${actorType} created=${createdRecord} `
    + `products=${Array.isArray(products) ? products.length : 0} `
    + `smsSent=${smsSent}${smsError ? ` smsError=${smsError}` : ''}`,
  );

  return {
    ok: true,
    recordId,
    completed: true,
    created: createdRecord,
    // A recap re-closing a NOT-performed visit (incomplete / inspection-only
    // / declined) — callers must not apply performed-visit effects.
    priorNonPerformed: recapPriorNonPerformed,
    priorCompleted: recapPriorCompleted,
    trackCompleted,
    smsSent,
    smsError,
  };
}

module.exports = {
  PEST_CONTROL_CATEGORY,
  resolveEligibility,
  recapEligibleProfile,
  sheetRecordFor,
  serviceHasLinkedProject,
  loadServiceWithCustomer,
  RECAP_COMPARED_IDENTITY_KEYS,
  buildRecapContext,
  traceOnReportForVisit,
  draftRecapMessage,
  submitRecap,
  // Shared with completeScheduledService's expectedVisit guard.
  recapVisitIdentityChanged,
  recapServiceIdentity,
  loadRecapCatalogProducts,
  loadCommonProducts,
  resolveRecapCatalogRow,
};
