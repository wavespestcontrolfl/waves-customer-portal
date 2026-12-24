const db = require('../models/db');
const { counterpartServiceName } = require('../config/service-name-aliases');

const APPLICATION_CATEGORIES = new Set([
  'pest_control',
  'lawn_care',
  'mosquito',
  'termite',
  'tree_shrub',
]);

const INSPECTION_RE = /inspection|assessment|wdo|letter/i;
const APPLICATION_RE = /pest|roach|ant|flea|bed|mosquito|termite|lawn|weed|fertili|tree|shrub|palm|fire ant|treatment|application/i;
const PHOTO_RE = /termite|wdo|rodent|palm|tree|shrub|inspection|assessment/i;
const NO_PESTICIDE_ELIGIBLE_SERVICE_KEYS = new Set([
  'bed_bug_treatment',
  'bee_wasp_removal',
  'honey_bee_removal',
  'rodent_bait_quarterly',
  'rodent_bait_setup',
]);
const NO_PESTICIDE_ELIGIBLE_RE = /bed[\s_-]?bug|bee[\s/_-]*wasp|honey[\s_-]?bee|wasp|hornet|yellow[\s_-]?jacket|stinging|rodent[\s_-]*bait/i;

// Explicit per-key application-log truth (2026-12-03 full service-lane audit):
// category/regex inference misclassified EPA rodenticide bait stations as no-log
// and misclassified mechanical zero-chemical lawn services + rodent inspection/
// guarantee rows as pesticide-applying. Check exact service_key first.
const EXPLICIT_KEY_APPLICATION_LOG = Object.freeze({
  rodent_bait_quarterly: true,
  rodent_bait_setup: true,
  rodent_general_one_time: false,
  rodent_guarantee: false,
  dethatching: false,
  plugging: false,
  top_dressing: false,
  tick_control: true,
  wildlife_trapping: false,
});

function isNoPesticideCloseoutEligible({ serviceKey, serviceType } = {}) {
  const key = String(serviceKey || '').trim().toLowerCase();
  if (key) return NO_PESTICIDE_ELIGIBLE_SERVICE_KEYS.has(key);
  return NO_PESTICIDE_ELIGIBLE_RE.test(String(serviceType || ''));
}

function hasRodentBaitRefillEvidence(findingsValues) {
  if (!findingsValues || typeof findingsValues !== 'object') return false;
  if (String(findingsValues.bait_replaced || '').trim().toLowerCase() === 'yes') return true;
  const actions = String(findingsValues.station_actions || '')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return actions.includes('refilled');
}

const INFERRED_SOURCES = new Set(['default', 'inferred_v1', 'fallback_inference']);

function bool(value, fallback = false) {
  if (value === true || value === false) return value;
  if (value == null) return fallback;
  return ['true', '1', 'yes'].includes(String(value).toLowerCase());
}

function inferApplicationLog({ serviceKey = null, category, serviceType }) {
  const key = String(serviceKey || '').trim().toLowerCase();
  if (key && Object.prototype.hasOwnProperty.call(EXPLICIT_KEY_APPLICATION_LOG, key)) {
    return EXPLICIT_KEY_APPLICATION_LOG[key];
  }
  const haystack = `${category || ''} ${serviceType || ''}`;
  if (INSPECTION_RE.test(haystack) && !/treatment|application|bond/i.test(haystack)) return false;
  return APPLICATION_CATEGORIES.has(String(category || '').toLowerCase()) || APPLICATION_RE.test(haystack);
}

function inferPhotoCount({ category, serviceType }) {
  return PHOTO_RE.test(`${category || ''} ${serviceType || ''}`) ? 2 : 0;
}

function inferCloseoutDefaults(row = {}, serviceType = null) {
  const category = row.category || null;
  const label = row.name || serviceType || 'Service';
  const applicationLog = inferApplicationLog({ serviceKey: row.service_key || null, category, serviceType: label });
  return {
    requires_service_report: true,
    requires_application_log: applicationLog,
    required_photo_count: inferPhotoCount({ category, serviceType: label }),
    requires_customer_signature: false,
    requires_customer_notice: applicationLog,
    closeout_requirements_source: 'inferred_v1',
  };
}

function shouldInferRequirements(row = {}) {
  if (!row.id) return true;
  const source = String(row.closeout_requirements_source || '').trim();
  return !source || INFERRED_SOURCES.has(source);
}

function normalizeRequirements(row = {}, serviceType = null) {
  const category = row.category || null;
  const label = row.name || serviceType || 'Service';
  const shouldInfer = shouldInferRequirements(row);
  const inferred = shouldInfer ? inferCloseoutDefaults(row, label) : null;
  const applicationLog = shouldInfer
    ? inferred.requires_application_log
    : bool(row.requires_application_log, false);
  const photoCount = shouldInfer
    ? Number(inferred.required_photo_count || 0)
    : Number(row.required_photo_count || 0);

  return {
    serviceId: row.id || null,
    serviceName: label,
    category,
    requiresServiceReport: shouldInfer
      ? inferred.requires_service_report
      : bool(row.requires_service_report, true),
    requiresApplicationLog: applicationLog,
    requiredPhotoCount: Number.isFinite(photoCount) ? Math.max(0, photoCount) : 0,
    requiresCustomerSignature: shouldInfer
      ? inferred.requires_customer_signature
      : bool(row.requires_customer_signature, false),
    requiresCustomerNotice: shouldInfer
      ? inferred.requires_customer_notice
      : bool(row.requires_customer_notice, applicationLog),
    requiresLicense: bool(row.requires_license, false),
    licenseCategory: row.license_category || null,
    source: row.id ? (row.closeout_requirements_source || 'inferred_v1') : 'fallback_inference',
  };
}

// The close-out rules a visit of this catalog row is held to now, under the
// services column names. A guessed row (shouldInferRequirements) is held to a
// fresh guess, not to its stored boxes, which can lag the guess; any other row
// is held to its stored boxes. A save that changes one box starts from these,
// so it cannot switch the others off (owner 2026-12-21).
function closeoutRulesInForce(row = {}) {
  const rules = normalizeRequirements(row);
  return {
    requires_service_report: rules.requiresServiceReport,
    requires_application_log: rules.requiresApplicationLog,
    required_photo_count: rules.requiredPhotoCount,
    requires_customer_signature: rules.requiresCustomerSignature,
    requires_customer_notice: rules.requiresCustomerNotice,
  };
}

const REQUIREMENT_COLUMNS = [
  'id',
  'name',
  'category',
  'requires_service_report',
  'requires_application_log',
  'required_photo_count',
  'requires_customer_signature',
  'requires_customer_notice',
  'requires_license',
  'license_category',
  'closeout_requirements_source',
  // The catalog key names the area add-on a requirement belongs to (areaAddOnApplication below).
  'service_key',
];

// Area add-ons (GATE_AREA_ADDONS): several add-ons are one visit, and every
// add-on past the first is a scheduled_service_addons row, not the visit's own
// service. The visit's own catalog row alone would call a web sweep with a
// chemical add-on "no license required", so the closeout requirements of the
// area add-on rows ride the visit: a requirement any of them has, the visit
// has. Scoped to the area add-on catalog keys (area_addon_*) on purpose: an
// admin-built visit's other add-on rows keep resolving exactly as before.
const AREA_ADDON_KEY_PREFIX = 'area_addon_';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let addOnProbeSchemaReady = false;
async function addOnProbeReady(knex) {
  if (addOnProbeSchemaReady) return true;
  const ready = (await knex.schema.hasColumn('scheduled_service_addons', 'service_key_snapshot'))
    && (await knex.schema.hasColumn('scheduled_service_addons', 'scheduled_service_id'));
  if (ready) addOnProbeSchemaReady = true;
  return ready;
}

async function areaAddOnCatalogRowsByVisit(jobs, { knex, strict }) {
  const byVisit = new Map();
  // Only real scheduled_services ids can carry add-on rows. Callers also pass
  // synthetic ids (the 20260831000080 backfill uses 'combo'); a non-uuid in a
  // uuid-column IN list is a Postgres cast error, not "no rows".
  const visitIds = [...new Set(jobs.map((job) => job.id).filter(Boolean).map(String))]
    .filter((id) => UUID_RE.test(id));
  if (!visitIds.length) return byVisit;
  const read = async () => {
    // An old migration can run this resolver before the add-on table or its
    // snapshot column exist; that is "no add-on rows", not a failure. The
    // probe is a schema read, not a failed query: inside a migration
    // transaction a failed query would abort every later statement.
    if (!(await addOnProbeReady(knex))) return;
    const lines = await knex('scheduled_service_addons as a')
      .leftJoin('services as s', 's.id', 'a.service_id')
      .whereIn('a.scheduled_service_id', visitIds)
      .select('a.scheduled_service_id', knex.raw('COALESCE(a.service_key_snapshot, s.service_key) as service_key'))
      .then((rows) => rows.filter((row) => String(row.service_key || '').startsWith(AREA_ADDON_KEY_PREFIX)));
    if (!lines.length) return;
    const catalog = await knex('services').whereIn('service_key', [...new Set(lines.map((row) => row.service_key))])
      .select(...REQUIREMENT_COLUMNS);
    const byKey = new Map(catalog.map((row) => [row.service_key, row]));
    for (const line of lines) {
      const row = byKey.get(line.service_key);
      // An add-on whose catalog row cannot be read is not "no requirement": the
      // strict reader (closeout status) must say unavailable, never green.
      if (!row) throw new Error(`area add-on catalog row ${line.service_key} not found`);
      const id = String(line.scheduled_service_id);
      byVisit.set(id, [...(byVisit.get(id) || []), row]);
    }
  };
  if (strict) await read();
  else await read().catch(() => {});
  return byVisit;
}

function uniqueCategories(list) {
  return [...new Set(list.filter(Boolean))];
}

// The application logs an area add-on visit owes, one for each chemical add-on (Codex round 8 on #6135).
// requiresApplicationLog folds to ONE boolean, and one application row satisfied it for any number of
// add-ons, so a visit with two chemical add-ons closed green with one treatment undocumented. The
// requirement now also names the chemical add-ons (catalog keys, each needing a row tagged with its own
// key: service_products.area_addon_key) and whether the visit's host service owes a log of its own (a
// lawn or pest visit does; an add-on visit has no host). The fields exist ONLY for a visit that has a
// chemical add-on, and a snapshot frozen without them keeps its original verdict.
// A chemical add-on is an area add-on whose own catalog row requires an application log (the web sweep
// does not).
const isAreaAddOnKey = (key) => typeof key === 'string' && key.startsWith(AREA_ADDON_KEY_PREFIX);

function areaAddOnApplication(catalogRow, own, extraRows) {
  const chemical = (row) => isAreaAddOnKey(row?.service_key) && normalizeRequirements(row).requiresApplicationLog;
  const keys = [...new Set([catalogRow, ...extraRows].filter(chemical).map((row) => row.service_key))];
  return keys.length
    ? { areaAddOnApplicationKeys: keys, hostApplicationLog: !isAreaAddOnKey(catalogRow?.service_key) && own.requiresApplicationLog }
    : {};
}

// The per-add-on application fields of a requirement or a frozen snapshot, or {} when the shape is not
// exactly the one written above (a snapshot without them is read as it always was).
function frozenAddOnApplication(src) {
  const keys = src.areaAddOnApplicationKeys;
  return Array.isArray(keys) && keys.length > 0 && keys.every(isAreaAddOnKey) && typeof src.hostApplicationLog === 'boolean'
    ? { areaAddOnApplicationKeys: [...keys], hostApplicationLog: src.hostApplicationLog }
    : {};
}

// The visit's requirements with its area add-on rows folded in: a flag any row
// sets is set; photos take the largest; a license needs every row's category.
function foldAddOnRequirements(own, extra) {
  const all = [own, ...extra];
  const licensed = all.filter((req) => req.requiresLicense);
  const categories = uniqueCategories(licensed.map((req) => req.licenseCategory));
  return {
    ...own,
    requiresServiceReport: all.some((req) => req.requiresServiceReport),
    requiresApplicationLog: all.some((req) => req.requiresApplicationLog),
    requiredPhotoCount: Math.max(...all.map((req) => req.requiredPhotoCount || 0)),
    requiresCustomerSignature: all.some((req) => req.requiresCustomerSignature),
    requiresCustomerNotice: all.some((req) => req.requiresCustomerNotice),
    requiresLicense: licensed.length > 0,
    licenseCategory: categories[0] || null,
    ...(categories.length > 1 ? { licenseCategories: categories } : {}),
  };
}

function parseJsonObject(value) {
  if (value == null) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// Freeze a resolved requirements verdict at completion time. The snapshot
// reuses the normalizeRequirements shape verbatim (writer/reader symmetry)
// plus provenance: `source` is closeout_requirements_source at freeze time,
// and serviceName/category are captured because inference keys off them —
// a later catalog RENAME moves verdicts just like a requirement edit would.
function buildCloseoutRequirementsSnapshot(requirements, { now = new Date() } = {}) {
  if (!requirements || typeof requirements.requiresServiceReport !== 'boolean') return null;
  return {
    v: 1,
    frozenAt: now.toISOString(),
    serviceId: requirements.serviceId || null,
    serviceName: requirements.serviceName || null,
    category: requirements.category || null,
    source: requirements.source || 'fallback_inference',
    requiresServiceReport: requirements.requiresServiceReport === true,
    requiresApplicationLog: requirements.requiresApplicationLog === true,
    requiredPhotoCount: Number.isFinite(Number(requirements.requiredPhotoCount))
      ? Math.max(0, Number(requirements.requiredPhotoCount))
      : 0,
    requiresCustomerSignature: requirements.requiresCustomerSignature === true,
    requiresCustomerNotice: requirements.requiresCustomerNotice === true,
    requiresLicense: requirements.requiresLicense === true,
    licenseCategory: requirements.licenseCategory || null,
    ...frozenLicenseCategories(requirements),
    ...frozenAddOnApplication(requirements),
  };
}

// Frozen-first reader (typed-followup-obligation.js frozenVerdict shape): a
// well-typed structured_notes.closeoutRequirements wins over the live
// catalog; absent or malformed returns null and the caller falls back live.
// A frozen source of 'fallback_inference'/'inferred_v1' IS honored — "frozen
// as inferred" is what the tooling showed at completion, distinct from "not
// frozen".
const FROZEN_BOOLEAN_FIELDS = Object.freeze([
  'requiresServiceReport',
  'requiresApplicationLog',
  'requiresCustomerSignature',
  'requiresCustomerNotice',
  'requiresLicense',
]);

// The several categories a visit with area add-ons needs, when the snapshot has them.
function frozenLicenseCategories(snap) {
  const list = snap.licenseCategories;
  return Array.isArray(list) && list.length > 1 && list.every((c) => typeof c === 'string')
    ? { licenseCategories: list } : {};
}

function frozenCloseoutRequirements(structuredNotes) {
  const snap = parseJsonObject(structuredNotes).closeoutRequirements;
  if (!snap || typeof snap !== 'object' || Array.isArray(snap)) return null;
  // STRICT validation (pre-push codex P1): every field must be present and
  // well-typed, or the snapshot is not frozen and the live catalog decides.
  // A permissive reader that defaults a missing flag to false would let a
  // partial/corrupt snapshot SUPPRESS required closeout work.
  if (snap.v !== 1) return null;
  for (const field of FROZEN_BOOLEAN_FIELDS) {
    if (typeof snap[field] !== 'boolean') return null;
  }
  if (typeof snap.requiredPhotoCount !== 'number'
    || !Number.isFinite(snap.requiredPhotoCount)
    || snap.requiredPhotoCount < 0) return null;
  if (typeof snap.source !== 'string' || !snap.source) return null;
  return {
    serviceId: snap.serviceId || null,
    serviceName: snap.serviceName || null,
    category: snap.category || null,
    requiresServiceReport: snap.requiresServiceReport,
    requiresApplicationLog: snap.requiresApplicationLog,
    requiredPhotoCount: snap.requiredPhotoCount,
    requiresCustomerSignature: snap.requiresCustomerSignature,
    requiresCustomerNotice: snap.requiresCustomerNotice,
    requiresLicense: snap.requiresLicense,
    licenseCategory: snap.licenseCategory || null,
    ...frozenLicenseCategories(snap),
    ...frozenAddOnApplication(snap),
    source: snap.source,
    // Backfilled snapshots record the original verdict's provenance here
    // (migration 20260831000080) — passed through so status classification
    // can still tell a catalog-backed rule from a fallback guess
    // (GH codex r2 P2).
    catalogSource: snap.catalogSource || null,
    frozen: true,
    frozenAt: snap.frozenAt || null,
  };
}

// Write-side probe for the three service_records writers. SAVEPOINT-wrapped
// (waves-db §5b): the strict lookup runs on the caller's trx, so a failure
// must roll back only this statement, never abort the completion
// transaction. Lookup failure ⇒ null ⇒ freeze NOTHING (provenanceUnknown
// precedent, completion-tier-snapshot.js) — a reader must be able to tell
// "not frozen" from "frozen as inferred". A MISSING catalog row does not
// throw: it freezes the fallback_inference verdict, which is what the
// operator's tooling showed at completion time.
async function resolveCloseoutRequirementsSnapshotForCompletion({
  trx = db,
  serviceId,
  catalogServiceId = null,
  serviceType = null,
  serviceKey = null,
  now = new Date(),
} = {}) {
  if (!serviceId) return null;
  try {
    const requirements = await trx.transaction(async (sp) => {
      let resolvedKey = serviceKey || null;
      if (!resolvedKey && UUID_RE.test(String(serviceId))
        && typeof sp?.schema?.hasTable === 'function' && (await sp.schema.hasTable('scheduled_services'))) {
        try {
          const snapRow = await sp.transaction((inner) => inner('scheduled_services').where({ id: serviceId }).first('service_key_snapshot'));
          resolvedKey = snapRow?.service_key_snapshot || null;
        } catch {
          resolvedKey = null;
        }
      }
      const map = await resolveCloseoutRequirementsForJobs(
        [{ id: serviceId, service_id: catalogServiceId, service_type: serviceType, service_key_snapshot: resolvedKey }],
        { knex: sp, strict: true },
      );
      return map.get(serviceId) || null;
    });
    return buildCloseoutRequirementsSnapshot(requirements, { now });
  } catch {
    return null;
  }
}

// `knex` lets a caller inside a transaction / test harness supply its own
// handle; `strict` makes a catalog lookup failure PROPAGATE instead of
// degrading every job to fallback inference — a status reader must be able
// to tell "catalog unavailable" from "no catalog row" (closeout-status.js).
// Frozen-first resolution lives with the CALLER (closeout-status.js reads
// frozenCloseoutRequirements off the record before probing) — this resolver
// is live-catalog only (GH codex r3: an in-resolver frozen branch had no
// production consumer).
function fallbackCatalogRowForJob(job) {
  const key = job.service_key_snapshot || job.service_key || job.metadata?.serviceKey || null;
  return key ? { service_key: key } : {};
}

async function resolveCloseoutRequirementsForJobs(jobs = [], { knex = db, strict = false } = {}) {
  const result = new Map();
  const serviceIds = [...new Set(jobs.map((job) => job.service_id).filter(Boolean))];
  const serviceNames = [...new Set(jobs
    .filter((job) => !job.service_id && job.service_type)
    .flatMap((job) => {
      // The label as typed, then both catalog spellings of a renamed service whatever the label's case.
      const other = counterpartServiceName(job.service_type);
      return [String(job.service_type).trim(), other, counterpartServiceName(other)];
    })
    .filter(Boolean))];
  const nameKey = (name) => String(name || '').trim().toLowerCase();

  const byId = new Map();
  const byName = new Map();
  // A visit booked before a rename still carries the old name.
  const rowNamed = (name) => byName.get(nameKey(name)) || byName.get(nameKey(counterpartServiceName(name)));
  if (serviceIds.length || serviceNames.length) {
    const q = knex('services').select(...REQUIREMENT_COLUMNS);
    q.where((qb) => {
      if (serviceIds.length) qb.whereIn('id', serviceIds);
      if (serviceNames.length) qb[serviceIds.length ? 'orWhereIn' : 'whereIn']('name', serviceNames);
    });
    const rows = strict ? await q : await q.catch(() => []);
    for (const row of rows) {
      byId.set(row.id, row);
      byName.set(nameKey(row.name), row);
    }
  }

  const addOnRows = await areaAddOnCatalogRowsByVisit(jobs, { knex, strict });
  for (const job of jobs) {
    const serviceType = job.service_type || job.metadata?.serviceType || null;
    const catalogRow = byId.get(job.service_id) || rowNamed(serviceType);
    const own = normalizeRequirements(catalogRow || fallbackCatalogRowForJob(job), serviceType);
    const extraRows = addOnRows.get(String(job.id)) || [];
    const extra = extraRows.map((row) => normalizeRequirements(row));
    const requirements = extra.length ? foldAddOnRequirements(own, extra) : own;
    result.set(job.id || job.sourceRecordId, { ...requirements, ...areaAddOnApplication(catalogRow, own, extraRows) });
  }
  return result;
}

module.exports = {
  EXPLICIT_KEY_APPLICATION_LOG,
  inferCloseoutDefaults,
  normalizeRequirements,
  closeoutRulesInForce,
  shouldInferRequirements,
  isNoPesticideCloseoutEligible,
  hasRodentBaitRefillEvidence,
  resolveCloseoutRequirementsForJobs,
  buildCloseoutRequirementsSnapshot,
  frozenCloseoutRequirements,
  resolveCloseoutRequirementsSnapshotForCompletion,
};
