/**
 * Bounded staff-only same-service-family tie-break helpers (owner 2026-12-14).
 * Pure + fail-open catalog/add-on resolvers shared across arrival-window,
 * capacity, gap, and auto-dispatch paths; customer pickers always stay 0.
 */
const {
  serviceFamilies, serviceFamilyTieBreak, combineServiceTypes, lineForCatalogRow,
} = require('../auto-dispatch/service-category');

const STAFF_FAMILY_TIE = Symbol('staffFamilyTie');
const RESOLVED_FAMILY_TARGET = Symbol('resolvedFamilyTarget');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isCustomerOpts = (opts) => opts?.customerFacing === true || opts?.noCustomerReads === true;

function nonSelfMemberIds(target, fallbackSelfId = null) {
  const selfId = target?.id != null ? String(target.id) : (fallbackSelfId != null ? String(fallbackSelfId) : null);
  const ids = Array.isArray(target?.memberIds) ? target.memberIds : [];
  return ids.filter((id) => id != null && (!selfId || String(id) !== selfId));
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

function pendingServiceTypes(opts) {
  return Array.isArray(opts?.serviceTypes) ? opts.serviceTypes.filter((t) => typeof t === 'string' && t.trim()) : [];
}

function storedTargetServices(target) {
  if (Array.isArray(target?.memberServices) && target.memberServices.length) return target.memberServices;
  return target?.service_type ? [target] : [];
}

function singleServiceEntry(opts) {
  const single = opts?.serviceType || opts?.serviceKey || '';
  return single ? [{ service_type: single, ...(opts?.serviceKey ? { service_key: opts.serviceKey } : {}) }] : [];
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
  const items = pending.length ? [...nonSelfMemberServices(context?.target), ...pending, ...addons] : [...stored, ...addons];
  return combineServiceTypes(items);
}

function arrivalNeighbors(rows, fit, targetId, excludeIds = []) {
  const order = Array.isArray(fit?.routeOrder) ? fit.routeOrder : [];
  const index = order.indexOf(targetId);
  if (index < 0) return { before: null, after: null };
  const skip = new Set([targetId, ...(excludeIds || [])].filter((id) => id != null).map(String));
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  let before = null;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (!skip.has(String(order[i]))) { before = byId.get(String(order[i])) || null; break; }
  }
  let after = null;
  for (let i = index + 1; i < order.length; i += 1) {
    if (!skip.has(String(order[i]))) { after = byId.get(String(order[i])) || null; break; }
  }
  return { before, after };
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

function gapFamilyTie(dayStops, targetServiceType, before, after) {
  return targetServiceType ? serviceFamilyTieBreak(dayStops, targetServiceType, { before, after }) : 0;
}

async function loadStoredAddonsForIds(db, ids) {
  const unique = [...new Set(Array.from(ids || []).filter((id) => id != null).map(String))];
  if (!unique.length || typeof db !== 'function') return [];
  try {
    const rows = await db('scheduled_service_addons')
      .whereIn('scheduled_service_id', unique)
      .select('service_name as service_type', 'service_id', 'service_key_snapshot');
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
    const rows = await db('services')
      .where((q) => { if (ids.length) q.whereIn('id', ids); if (keys.length) q.orWhereIn('service_key', keys); })
      .select('id', 'service_key', 'category', 'name');
    return Array.isArray(rows) ? rows : [];
  } catch { return []; }
}

function itemFamiliesWithCatalog(item, byId, byKey) {
  const catalogRow = (catalogIdOf(item) && byId.get(catalogIdOf(item))) || (catalogKeyOf(item) && byKey.get(catalogKeyOf(item))) || null;
  if (catalogRow) {
    const line = lineForCatalogRow(catalogRow);
    if (line === 'lawn') return new Set(['lawn']);
    if (line) return new Set(['pest']);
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

async function optsWithStoredAddons(db, opts, routes) {
  if (!opts || isCustomerOpts(opts)) return opts;
  const firstCtx = Array.isArray(routes) ? routes[0]?.context : null;
  const items = await arrivalUnitItems(db, opts, firstCtx?.target, isProspectiveContext(firstCtx, opts));
  return { ...opts, [RESOLVED_FAMILY_TARGET]: await resolveCatalogFamilyLabel(db, items) };
}

async function optsWithCapacityFamily(db, opts, candidates, requestedServices = null) {
  if (!opts || isCustomerOpts(opts)) return opts;
  const firstCtx = Array.isArray(candidates) ? candidates[0]?.context : null;
  if (firstCtx && !isProspectiveContext(firstCtx, opts) && storedTargetServices(firstCtx.target).length) {
    const items = await arrivalUnitItems(db, opts, firstCtx.target, false);
    return { ...opts, [RESOLVED_FAMILY_TARGET]: await resolveCatalogFamilyLabel(db, items) };
  }
  const items = pendingServiceTypes(opts).length
    ? [...requestedServiceEntries(opts), ...(Array.isArray(opts.serviceAddons) ? opts.serviceAddons.filter(Boolean) : [])]
    : (Array.isArray(requestedServices) && requestedServices.length ? requestedServices : requestedServiceEntries(opts));
  return { ...opts, [RESOLVED_FAMILY_TARGET]: await resolveCatalogFamilyLabel(db, items) };
}

function capacitySlotFamilyFields({ fit, daysOut, context, techId, capacityFamilyOpts, familyScore }) {
  if (isCustomerOpts(capacityFamilyOpts)) {
    return { score: fit.detourMinutes + daysOut * 0.5 - familyScore, service_family_score: familyScore, [STAFF_FAMILY_TIE]: 0 };
  }
  const staffTie = arrivalSlotFamilyTie(context, techId, fit, capacityFamilyOpts);
  return { score: fit.detourMinutes + daysOut * 0.5 - staffTie, service_family_score: familyScore, [STAFF_FAMILY_TIE]: staffTie };
}

async function loadStoredGapUnitRows(db, ids, alone) {
  const unique = [...new Set(Array.from(ids || []).filter((id) => id != null).map(String))];
  if (!unique.length || typeof db !== 'function') return { own: [], siblings: [] };
  try {
    const own = await db('scheduled_services').whereIn('id', unique).select('id', 'visit_id', 'service_type', 'service_id', 'service_key_snapshot');
    if (!Array.isArray(own) || !own.length) return { own: [], siblings: [] };
    const visitIds = alone ? [] : [...new Set(own.map((r) => r.visit_id).filter(Boolean))];
    if (!visitIds.length) return { own, siblings: [] };
    const { TERMINAL_ROW_STATUSES } = require('../visit-context/statuses');
    const siblings = await db('scheduled_services')
      .whereIn('visit_id', visitIds).whereNotIn('id', unique)
      .where((q) => q.whereNull('status').orWhereNotIn('status', TERMINAL_ROW_STATUSES))
      .select('id', 'visit_id', 'service_type', 'service_id', 'service_key_snapshot');
    return { own, siblings: Array.isArray(siblings) ? siblings : [] };
  } catch { return { own: [], siblings: [] }; }
}

async function resolveStoredGapFamily(db, opts, pending, addons) {
  if (!Array.isArray(opts?.excludeServiceIds) || !opts.excludeServiceIds.length) return undefined;
  const alone = opts.moveAlone === true || opts.arrivalWindow?.alone === true;
  const { own, siblings } = await loadStoredGapUnitRows(db, opts.excludeServiceIds, alone);
  if (!own.length) return undefined;
  if (pending.length) {
    const sibAddons = addons ?? (await loadStoredAddonsForIds(db, siblings.map((s) => s.id)));
    return resolveCatalogFamilyLabel(db, [...siblings, ...pending, ...sibAddons]);
  }
  const allRows = [...own, ...siblings];
  const unitAddons = addons ?? (await loadStoredAddonsForIds(db, allRows.map((r) => r.id)));
  return resolveCatalogFamilyLabel(db, [...allRows, ...unitAddons]);
}

async function resolveStaffFamilyTarget(db, opts, wantsPackedEnds) {
  if (wantsPackedEnds || isCustomerOpts(opts)) return null;
  const addons = Array.isArray(opts?.serviceAddons) ? opts.serviceAddons.filter(Boolean) : null;
  const pending = pendingServiceTypes(opts).length ? requestedServiceEntries(opts) : [];
  const stored = await resolveStoredGapFamily(db, opts, pending, addons);
  if (stored !== undefined) return stored;
  const entries = requestedServiceEntries(opts);
  const idEntry = !entries.length && opts?.serviceIdentity?.serviceType ? [{ service_type: opts.serviceIdentity.serviceType }] : [];
  const items = [...entries, ...idEntry, ...(addons || [])];
  return items.length ? resolveCatalogFamilyLabel(db, items) : staffFamilyServiceTypeFor(opts, wantsPackedEnds);
}

module.exports = {
  STAFF_FAMILY_TIE, RESOLVED_FAMILY_TARGET, staffFamilyServiceTypeFor, arrivalSlotFamilyTie,
  capacitySlotFamilyFields, gapFamilyTie, requestedServiceEntries, loadStoredAddonsForIds,
  resolveCatalogFamilyLabel, optsWithStoredAddons, optsWithCapacityFamily, resolveStaffFamilyTarget,
};
