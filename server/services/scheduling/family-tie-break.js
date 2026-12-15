/**
 * Bounded staff-only same-service-family tie-break helpers (owner 2026-12-14).
 * Pure + fail-open catalog/add-on resolvers shared across arrival-window,
 * capacity, gap, and auto-dispatch paths; customer pickers always stay 0.
 */
const { serviceFamilies, serviceFamilyTieBreak, combineServiceTypes, lineForCatalogRow } = require('../auto-dispatch/service-category');

const STAFF_FAMILY_TIE = Symbol('staffFamilyTie');
const RESOLVED_FAMILY_TARGET = Symbol('resolvedFamilyTarget');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isCustomerOpts = (opts) => opts?.customerFacing === true || opts?.noCustomerReads === true;
const pendingServiceTypes = (opts) => (Array.isArray(opts?.serviceTypes) ? opts.serviceTypes.filter((t) => typeof t === 'string' && t.trim()) : []);
const storedTargetServices = (target) => (Array.isArray(target?.memberServices) && target.memberServices.length ? target.memberServices : (target?.service_type ? [target] : []));
const singleServiceEntry = (opts) => {
  const single = opts?.serviceType || opts?.serviceKey || '';
  return single ? [{ service_type: single, ...(opts?.serviceKey ? { service_key: opts.serviceKey } : {}) }] : [];
};

function nonSelfMemberIds(target, fallbackSelfId = null) {
  const selfId = target?.id != null ? String(target.id) : (fallbackSelfId != null ? String(fallbackSelfId) : null);
  return (Array.isArray(target?.memberIds) ? target.memberIds : []).filter((id) => id != null && (!selfId || String(id) !== selfId));
}

function nonSelfMemberServices(target) {
  const members = Array.isArray(target?.memberServices) ? target.memberServices : [];
  if (!members.length) return [];
  const selfId = target?.id != null ? String(target.id) : null;
  const ids = Array.isArray(target?.memberIds) ? target.memberIds : [];
  if (ids.length === members.length) return members.filter((_m, i) => !selfId || ids[i] == null || String(ids[i]) !== selfId);
  if (members.length === 1 && members[0]?.id == null) return [];
  return members.filter((m) => !selfId || m?.id == null || String(m.id) !== selfId);
}

function requestedServiceEntries(opts) {
  if (!Array.isArray(opts?.serviceTypes) || !opts.serviceTypes.length) return singleServiceEntry(opts);
  const keys = Array.isArray(opts.serviceKeys) ? opts.serviceKeys : [];
  const fallbackKey = !keys.some(Boolean) && opts.serviceTypes.length === 1 && opts.serviceKey ? opts.serviceKey : '';
  return opts.serviceTypes.reduce((acc, rawType, idx) => {
    const service_type = typeof rawType === 'string' ? rawType.trim() : '';
    if (!service_type) return acc;
    const key = typeof keys[idx] === 'string' ? keys[idx].trim() : fallbackKey;
    acc.push({ service_type, ...(key ? { service_key: key } : {}) });
    return acc;
  }, []);
}

function staffFamilyServiceTypeFor(opts, wantsPackedEnds) {
  if (wantsPackedEnds || isCustomerOpts(opts)) return null;
  const named = combineServiceTypes([
    opts.serviceIdentity?.serviceType, opts.serviceType,
    ...(Array.isArray(opts.serviceTypes) ? opts.serviceTypes : []),
    ...(Array.isArray(opts.serviceAddons) ? opts.serviceAddons : []),
  ]);
  return named || combineServiceTypes([opts.serviceKey, ...(Array.isArray(opts.serviceKeys) ? opts.serviceKeys : [])]);
}

function arrivalTargetType(context, opts) {
  if (isCustomerOpts(opts)) return null;
  if (opts && RESOLVED_FAMILY_TARGET in opts) return opts[RESOLVED_FAMILY_TARGET];
  const stored = storedTargetServices(context?.target);
  if (!stored.length) return opts ? staffFamilyServiceTypeFor(opts, false) : null;
  const addons = Array.isArray(opts?.serviceAddons) ? opts.serviceAddons : [];
  const pending = pendingServiceTypes(opts);
  return combineServiceTypes(pending.length ? [...nonSelfMemberServices(context?.target), ...pending, ...addons] : [...stored, ...addons]);
}

function arrivalNeighbors(rows, fit, targetId, excludeIds = []) {
  const order = Array.isArray(fit?.routeOrder) ? fit.routeOrder : [];
  const index = order.indexOf(targetId);
  if (index < 0) return { before: null, after: null };
  const skip = new Set([targetId, ...(excludeIds || [])].filter((id) => id != null).map(String));
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  const pick = (ids) => { const hit = ids.find((id) => !skip.has(String(id))); return hit != null ? byId.get(String(hit)) || null : null; };
  return { before: pick(order.slice(0, index).reverse()), after: pick(order.slice(index + 1)) };
}

function arrivalSlotFamilyTie(context, techId, fit, opts = null) {
  const targetType = arrivalTargetType(context, opts);
  if (!targetType || !Array.isArray(context?.rows)) return 0;
  const target = context.target;
  const excludeIds = [target?.id, ...(Array.isArray(target?.memberIds) ? target.memberIds : [])];
  return serviceFamilyTieBreak(
    context.rows.filter((row) => row.technician_id === techId),
    targetType,
    { ...arrivalNeighbors(context.rows, fit, target?.id, excludeIds), excludeIds },
  );
}

function gapFamilyTie(dayStops, targetServiceType, before, after, excludeIds = null) {
  if (!targetServiceType) return 0;
  const skip = new Set(Array.from(excludeIds || []).filter((id) => id != null).map(String));
  return serviceFamilyTieBreak(dayStops, targetServiceType, {
    before: before && !skip.has(String(before.id)) ? before : null,
    after: after && !skip.has(String(after.id)) ? after : null,
    excludeIds,
  });
}

async function loadStoredAddonsForIds(db, ids) {
  const unique = [...new Set(Array.from(ids || []).filter((id) => id != null).map(String))];
  if (!unique.length || typeof db !== 'function') return [];
  try {
    const rows = await db('scheduled_service_addons').whereIn('scheduled_service_id', unique).select('service_name as service_type', 'service_id', 'service_key_snapshot');
    return Array.isArray(rows) ? rows : [];
  } catch { return []; }
}

const catalogIdOf = (item) => (item && typeof item === 'object' && item.service_id && UUID_RE.test(String(item.service_id)) ? String(item.service_id) : null);
const catalogKeyOf = (item) => {
  const key = item && typeof item === 'object' ? (item.service_key || item.serviceKey || item.service_key_snapshot) : null;
  return typeof key === 'string' && key.trim() ? key.trim() : null;
};

async function loadCatalogRowsForItems(db, items) {
  if (typeof db !== 'function') return [];
  const ids = [...new Set((items || []).map(catalogIdOf).filter(Boolean))];
  const keys = [...new Set((items || []).map(catalogKeyOf).filter(Boolean))];
  if (!ids.length && !keys.length) return [];
  try {
    const rows = await db('services').where((q) => { if (ids.length) q.whereIn('id', ids); if (keys.length) q.orWhereIn('service_key', keys); }).select('id', 'service_key', 'category', 'name');
    return Array.isArray(rows) ? rows : [];
  } catch { return []; }
}

function itemFamiliesWithCatalog(item, byId, byKey) {
  const catalogRow = (catalogIdOf(item) && byId.get(catalogIdOf(item))) || (catalogKeyOf(item) && byKey.get(catalogKeyOf(item))) || null;
  if (catalogRow) {
    const line = lineForCatalogRow(catalogRow);
    if (line) return new Set([line === 'lawn' ? 'lawn' : 'pest']);
  }
  const text = combineServiceTypes([item]);
  return text ? serviceFamilies(text) : new Set();
}

async function resolveCatalogFamilyLabel(db, items) {
  const list = (items || []).filter(Boolean);
  if (!list.length) return null;
  const catalog = await loadCatalogRowsForItems(db, list);
  const byId = new Map(catalog.map((row) => [String(row.id), row]));
  const byKey = new Map(catalog.map((row) => [row.service_key, row]));
  const families = new Set();
  for (const item of list) {
    for (const fam of itemFamiliesWithCatalog(item, byId, byKey)) families.add(fam);
  }
  if (families.size !== 1) return null;
  return families.has('lawn') ? 'Lawn Care' : 'Pest Control';
}

function isProspectiveContext(context, opts) {
  return Boolean(context?.prospective || opts?.arrivalWindow?.prospective || String(context?.target?.id || '') === '__prospective__');
}

function storedUnitAddonIds(opts, target) {
  const sid = opts.arrivalWindow?.serviceId;
  if (opts.arrivalWindow?.alone === true) return [sid];
  return [sid, ...(Array.isArray(target?.memberIds) ? target.memberIds : [])];
}

async function arrivalUnitItems(db, opts, target, prospective = false) {
  const addons = Array.isArray(opts.serviceAddons) ? opts.serviceAddons.filter(Boolean) : null;
  const stored = prospective ? [] : storedTargetServices(target);
  if (!stored.length) return [...requestedServiceEntries(opts), ...(addons || [])];
  if (pendingServiceTypes(opts).length) {
    const sibIds = nonSelfMemberIds(target, opts.arrivalWindow?.serviceId);
    const sibAddons = addons ?? (await loadStoredAddonsForIds(db, sibIds));
    return [...nonSelfMemberServices(target), ...requestedServiceEntries(opts), ...sibAddons];
  }
  const unitAddons = addons ?? (await loadStoredAddonsForIds(db, storedUnitAddonIds(opts, target)));
  return [...stored, ...unitAddons];
}

async function attachStopCatalogFamilies(db, rows) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  if (!list.length) return list;
  const catalog = await loadCatalogRowsForItems(db, list);
  if (!catalog.length) return list;
  const byId = new Map(catalog.map((row) => [String(row.id), row]));
  const byKey = new Map(catalog.map((row) => [row.service_key, row]));
  for (const row of list) {
    const fams = itemFamiliesWithCatalog(row, byId, byKey);
    if (fams.size === 1) row.service_family = [...fams][0];
  }
  return list;
}

async function optsWithStoredAddons(db, opts, routes) {
  if (!opts || isCustomerOpts(opts)) return opts;
  const allRows = (routes || []).flatMap((r) => r?.context?.rows || []);
  const firstCtx = Array.isArray(routes) ? routes[0]?.context : null;
  const [items] = await Promise.all([
    arrivalUnitItems(db, opts, firstCtx?.target, isProspectiveContext(firstCtx, opts)),
    attachStopCatalogFamilies(db, allRows),
  ]);
  return { ...opts, [RESOLVED_FAMILY_TARGET]: await resolveCatalogFamilyLabel(db, items) };
}

async function optsWithCapacityFamily(db, opts, candidates, requestedServices = null) {
  if (!opts || isCustomerOpts(opts)) return opts;
  await attachStopCatalogFamilies(db, (candidates || []).flatMap((c) => c?.context?.rows || []));
  const firstCtx = Array.isArray(candidates) ? candidates[0]?.context : null;
  if (firstCtx && !isProspectiveContext(firstCtx, opts) && storedTargetServices(firstCtx.target).length) {
    return { ...opts, [RESOLVED_FAMILY_TARGET]: await resolveCatalogFamilyLabel(db, await arrivalUnitItems(db, opts, firstCtx.target, false)) };
  }
  const useReqEntries = pendingServiceTypes(opts).length || (opts.familyScopedToTech && !opts.familyAuthorizedServiceId);
  const items = useReqEntries
    ? [...requestedServiceEntries(opts), ...(Array.isArray(opts.serviceAddons) ? opts.serviceAddons.filter(Boolean) : [])]
    : (Array.isArray(requestedServices) && requestedServices.length ? requestedServices : requestedServiceEntries(opts));
  return { ...opts, [RESOLVED_FAMILY_TARGET]: await resolveCatalogFamilyLabel(db, items) };
}

function capacitySlotFamilyFields({ fit, daysOut, context, techId, capacityFamilyOpts, familyScore }) {
  const tie = isCustomerOpts(capacityFamilyOpts) ? 0 : arrivalSlotFamilyTie(context, techId, fit, capacityFamilyOpts);
  const deduct = isCustomerOpts(capacityFamilyOpts) ? familyScore : tie;
  return { score: fit.detourMinutes + daysOut * 0.5 - deduct, service_family_score: familyScore, [STAFF_FAMILY_TIE]: tie };
}

const GAP_COLS = ['id', 'visit_id', 'service_type', 'service_id', 'service_key_snapshot'];

async function loadStoredGapUnitRows(db, ids, alone, scopedTechId = null) {
  const unique = [...new Set(Array.from(ids || []).filter((id) => id != null).map(String))];
  if (!unique.length || typeof db !== 'function') return { own: [], siblings: [] };
  try {
    let q = db('scheduled_services').whereIn('id', unique);
    if (scopedTechId) q = q.where('technician_id', scopedTechId);
    const own = await q.select(...GAP_COLS);
    if (!Array.isArray(own) || !own.length) return { own: [], siblings: [] };
    const visitIds = alone ? [] : [...new Set(own.map((r) => r.visit_id).filter(Boolean))];
    if (!visitIds.length) return { own, siblings: [] };
    const { TERMINAL_ROW_STATUSES } = require('../visit-context/statuses');
    let sibQ = db('scheduled_services').whereIn('visit_id', visitIds).whereNotIn('id', unique)
      .where((w) => w.whereNull('status').orWhereNotIn('status', TERMINAL_ROW_STATUSES));
    if (scopedTechId) sibQ = sibQ.where('technician_id', scopedTechId);
    const siblings = await sibQ.select(...GAP_COLS);
    return { own, siblings: Array.isArray(siblings) ? siblings : [] };
  } catch { return { own: [], siblings: [] }; }
}

function authorizedGapLookupIds(opts) {
  if (opts?.familyScopedToTech) return opts.familyAuthorizedServiceId ? [opts.familyAuthorizedServiceId] : [];
  return Array.isArray(opts?.excludeServiceIds) ? opts.excludeServiceIds : [];
}

async function resolveStoredGapFamily(db, opts, pending, addons) {
  const lookupIds = authorizedGapLookupIds(opts);
  if (!lookupIds.length) return undefined;
  const { own, siblings } = await loadStoredGapUnitRows(db, lookupIds, opts.moveAlone === true || opts.arrivalWindow?.alone === true, opts?.familyScopedToTech || null);
  if (!own.length) return undefined;
  const movingIds = [...own, ...siblings].map((r) => r.id);
  const addonIds = pending.length ? siblings.map((s) => s.id) : movingIds;
  const rows = pending.length ? [...siblings, ...pending] : [...own, ...siblings];
  return { target: await resolveCatalogFamilyLabel(db, [...rows, ...(addons ?? (await loadStoredAddonsForIds(db, addonIds)))]), excludeIds: movingIds };
}

function requestedGapItems(opts, addons) {
  const entries = requestedServiceEntries(opts);
  const idEntry = !entries.length && opts?.serviceIdentity?.serviceType ? [{ service_type: opts.serviceIdentity.serviceType }] : [];
  return [...entries, ...idEntry, ...(addons || [])];
}

async function resolveStaffFamilyContext(db, opts, wantsPackedEnds, dayServiceRows = null) {
  if (wantsPackedEnds || isCustomerOpts(opts)) return { target: null, excludeIds: [] };
  if (Array.isArray(dayServiceRows) && dayServiceRows.length) await attachStopCatalogFamilies(db, dayServiceRows);
  const addons = Array.isArray(opts?.serviceAddons) ? opts.serviceAddons.filter(Boolean) : null;
  const pending = pendingServiceTypes(opts).length ? requestedServiceEntries(opts) : [];
  const stored = await resolveStoredGapFamily(db, opts, pending, addons);
  if (stored !== undefined) return stored;
  const items = requestedGapItems(opts, addons);
  return { target: items.length ? await resolveCatalogFamilyLabel(db, items) : staffFamilyServiceTypeFor(opts, wantsPackedEnds), excludeIds: [] };
}

const resolveStaffFamilyTarget = async (db, opts, wantsPackedEnds) => (await resolveStaffFamilyContext(db, opts, wantsPackedEnds)).target;

module.exports = {
  STAFF_FAMILY_TIE, RESOLVED_FAMILY_TARGET, staffFamilyServiceTypeFor, arrivalSlotFamilyTie,
  capacitySlotFamilyFields, gapFamilyTie, requestedServiceEntries, loadStoredAddonsForIds,
  resolveCatalogFamilyLabel, attachStopCatalogFamilies, optsWithStoredAddons,
  optsWithCapacityFamily, resolveStaffFamilyContext, resolveStaffFamilyTarget,
};
