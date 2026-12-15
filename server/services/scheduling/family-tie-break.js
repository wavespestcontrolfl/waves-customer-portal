/**
 * Bounded staff-only same-service-family tie-break helpers (owner 2026-12-14).
 *
 * Extracted from find-time.js to keep the main slot finder slim. Shared across
 * arrival-window, capacity, gap, and auto-dispatch paths:
 *  - Customer self-serve pickers always receive 0 (never jumps a slot across days).
 *  - Complete moving units (existing co-visit members, pending edit services,
 *    and stored/pending add-ons) are classified together through catalog identity
 *    first, then service-name rules, so mixed lawn+pest units stay neutral.
 *  - STAFF_FAMILY_TIE carries the bounded +-1.5 min tie-break separately from
 *    capacity mode's legacy service_family_score.
 */
const {
  serviceFamily,
  serviceFamilyTieBreak,
  combineServiceTypes,
  lineForCatalogRow,
} = require('../auto-dispatch/service-category');

const STAFF_FAMILY_TIE = Symbol('staffFamilyTie');
const RESOLVED_FAMILY_TARGET = Symbol('resolvedFamilyTarget');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  if (ids.length === members.length) {
    return members.filter((_m, idx) => !selfId || ids[idx] == null || String(ids[idx]) !== selfId);
  }
  // resolveSeparatedTarget returns a 1-entry memberServices for the target alone with no ids.
  if (members.length === 1 && members[0]?.id == null) return [];
  return members.filter((m) => !selfId || m?.id == null || String(m.id) !== selfId);
}

function pendingServiceTypes(opts) {
  if (!Array.isArray(opts?.serviceTypes)) return [];
  return opts.serviceTypes.filter((t) => typeof t === 'string' && t.trim());
}

function storedTargetServices(target) {
  if (Array.isArray(target?.memberServices) && target.memberServices.length) return target.memberServices;
  return target?.service_type ? [target] : [];
}

function singleServiceEntry(opts) {
  const single = opts?.serviceIdentity?.serviceType || opts?.serviceType || opts?.serviceKey || '';
  if (!single) return [];
  return [{ service_type: single, ...(opts?.serviceKey ? { service_key: opts.serviceKey } : {}) }];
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

// Staff-only bounded same-service-family target (skip customer self-serve
// pickers so a <=3 min tie-break never jumps a slot 6 days ahead of tomorrow).
function staffFamilyServiceTypeFor(opts, wantsPackedEnds) {
  if (wantsPackedEnds || opts?.customerFacing === true || opts?.noCustomerReads === true) return null;
  const named = combineServiceTypes([
    opts.serviceIdentity?.serviceType,
    opts.serviceType,
    ...(Array.isArray(opts.serviceTypes) ? opts.serviceTypes : []),
    ...(Array.isArray(opts.serviceAddons) ? opts.serviceAddons : []),
  ]);
  if (named) return named;
  return combineServiceTypes([
    opts.serviceKey,
    ...(Array.isArray(opts.serviceKeys) ? opts.serviceKeys : []),
  ]);
}

function arrivalTargetType(context, opts) {
  if (opts?.customerFacing === true || opts?.noCustomerReads === true) return null;
  if (opts && RESOLVED_FAMILY_TARGET in opts) return opts[RESOLVED_FAMILY_TARGET];
  const stored = storedTargetServices(context?.target);
  if (!stored.length) return opts ? staffFamilyServiceTypeFor(opts, false) : null;
  const addons = Array.isArray(opts?.serviceAddons) ? opts.serviceAddons : [];
  const pending = pendingServiceTypes(opts);
  const items = pending.length
    ? [...nonSelfMemberServices(context?.target), ...pending, ...addons]
    : [...stored, ...addons];
  return combineServiceTypes(items);
}

function arrivalNeighbors(rows, fit, targetId) {
  const order = Array.isArray(fit?.routeOrder) ? fit.routeOrder : [];
  const index = order.indexOf(targetId);
  if (index < 0) return { before: null, after: null };
  const byId = new Map(rows.map((row) => [row.id, row]));
  return {
    before: index > 0 ? byId.get(order[index - 1]) : null,
    after: byId.get(order[index + 1]) || null,
  };
}

function arrivalExcludeIds(target) {
  const memberIds = Array.isArray(target?.memberIds) ? target.memberIds : [];
  return [target?.id, ...memberIds];
}

function arrivalSlotFamilyTie(context, techId, fit, opts = null) {
  const targetType = arrivalTargetType(context, opts);
  if (!targetType || !Array.isArray(context?.rows)) return 0;
  const neighbors = arrivalNeighbors(context.rows, fit, context.target?.id);
  return serviceFamilyTieBreak(
    context.rows.filter((row) => row.technician_id === techId),
    targetType,
    { ...neighbors, excludeIds: arrivalExcludeIds(context.target) },
  );
}

function gapFamilyTie(dayStops, targetServiceType, before, after) {
  if (!targetServiceType) return 0;
  return serviceFamilyTieBreak(dayStops, targetServiceType, { before, after });
}

async function loadStoredAddonsForIds(db, ids) {
  const unique = [...new Set(Array.from(ids || []).filter((id) => id != null).map(String))];
  if (!unique.length || typeof db !== 'function') return [];
  try {
    const rows = await db('scheduled_service_addons')
      .whereIn('scheduled_service_id', unique)
      .select('service_name as service_type', 'service_id');
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

function catalogIdOf(item) {
  const id = item && typeof item === 'object' ? item.service_id : null;
  return id && UUID_RE.test(String(id)) ? String(id) : null;
}

function catalogKeyOf(item) {
  if (!item || typeof item !== 'object') return null;
  const key = item.service_key || item.serviceKey || item.service_key_snapshot;
  return typeof key === 'string' && key.trim() ? key.trim() : null;
}

async function loadCatalogRowsForItems(db, items) {
  if (typeof db !== 'function') return [];
  const ids = [...new Set((items || []).map(catalogIdOf).filter(Boolean))];
  const keys = [...new Set((items || []).map(catalogKeyOf).filter(Boolean))];
  if (!ids.length && !keys.length) return [];
  try {
    const rows = await db('services')
      .where((q) => {
        if (ids.length) q.whereIn('id', ids);
        if (keys.length) q.orWhereIn('service_key', keys);
      })
      .select('id', 'service_key', 'category', 'name');
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

function itemFamilyWithCatalog(item, byId, byKey) {
  const id = catalogIdOf(item);
  const key = catalogKeyOf(item);
  const catalogRow = (id && byId.get(id)) || (key && byKey.get(key)) || null;
  if (catalogRow) {
    const line = lineForCatalogRow(catalogRow);
    if (line === 'lawn') return 'lawn';
    if (line) return 'pest';
  }
  const text = combineServiceTypes([item]);
  return text ? serviceFamily(text) : null;
}

async function resolveCatalogFamilyLabel(db, items) {
  const list = (items || []).filter(Boolean);
  if (!list.length) return null;
  const catalog = await loadCatalogRowsForItems(db, list);
  const byId = new Map(catalog.map((row) => [String(row.id), row]));
  const byKey = new Map(catalog.map((row) => [row.service_key, row]));
  const families = new Set();
  for (const item of list) {
    const fam = itemFamilyWithCatalog(item, byId, byKey);
    if (fam) families.add(fam);
  }
  if (families.size !== 1) return null;
  return families.has('lawn') ? 'Lawn Care' : 'Pest Control';
}

async function arrivalUnitItems(db, opts, target) {
  const addons = Array.isArray(opts.serviceAddons) ? opts.serviceAddons.filter(Boolean) : null;
  const stored = storedTargetServices(target);
  if (!stored.length) {
    return [...requestedServiceEntries(opts), ...(addons || [])];
  }
  const pending = pendingServiceTypes(opts).length ? requestedServiceEntries(opts) : [];
  if (pending.length) {
    // Pending edit lines are authoritative for the edited row; keep untouched siblings and their stored add-ons.
    const siblingIds = nonSelfMemberIds(target, opts.arrivalWindow?.serviceId);
    const siblingAddons = addons ?? (await loadStoredAddonsForIds(db, siblingIds));
    return [...nonSelfMemberServices(target), ...pending, ...siblingAddons];
  }
  const allIds = opts.arrivalWindow?.alone === true
    ? [opts.arrivalWindow.serviceId]
    : [opts.arrivalWindow?.serviceId, ...(Array.isArray(target?.memberIds) ? target.memberIds : [])];
  const unitAddons = addons ?? (await loadStoredAddonsForIds(db, allIds));
  return [...stored, ...unitAddons];
}

async function optsWithStoredAddons(db, opts, routes) {
  if (!opts || opts.customerFacing === true || opts.noCustomerReads === true) return opts;
  const firstTarget = Array.isArray(routes) ? routes[0]?.context?.target : null;
  const items = await arrivalUnitItems(db, opts, firstTarget);
  const resolved = await resolveCatalogFamilyLabel(db, items);
  return { ...opts, [RESOLVED_FAMILY_TARGET]: resolved };
}

async function optsWithCapacityFamily(db, opts, candidates, requestedServices = null) {
  if (!opts || opts.customerFacing === true || opts.noCustomerReads === true) return opts;
  const firstTarget = Array.isArray(candidates) ? candidates[0]?.context?.target : null;
  if (firstTarget && storedTargetServices(firstTarget).length) {
    const items = await arrivalUnitItems(db, opts, firstTarget);
    const resolved = await resolveCatalogFamilyLabel(db, items);
    return { ...opts, [RESOLVED_FAMILY_TARGET]: resolved };
  }
  const items = pendingServiceTypes(opts).length
    ? [...requestedServiceEntries(opts), ...(Array.isArray(opts.serviceAddons) ? opts.serviceAddons.filter(Boolean) : [])]
    : (Array.isArray(requestedServices) ? requestedServices : requestedServiceEntries(opts));
  const resolved = await resolveCatalogFamilyLabel(db, items);
  return { ...opts, [RESOLVED_FAMILY_TARGET]: resolved };
}

function capacityStaffTieField(context, techId, fit, opts) {
  if (opts?.customerFacing === true || opts?.noCustomerReads === true) return { [STAFF_FAMILY_TIE]: 0 };
  return { [STAFF_FAMILY_TIE]: arrivalSlotFamilyTie(context, techId, fit, opts) };
}

async function resolveStaffFamilyTarget(db, opts, wantsPackedEnds) {
  if (wantsPackedEnds || opts?.customerFacing === true || opts?.noCustomerReads === true) return null;
  const entries = requestedServiceEntries(opts);
  const addons = Array.isArray(opts?.serviceAddons) ? opts.serviceAddons.filter(Boolean) : [];
  const items = [...entries, ...addons];
  if (!items.length) return staffFamilyServiceTypeFor(opts, wantsPackedEnds);
  return resolveCatalogFamilyLabel(db, items);
}

module.exports = {
  STAFF_FAMILY_TIE,
  RESOLVED_FAMILY_TARGET,
  staffFamilyServiceTypeFor,
  arrivalSlotFamilyTie,
  capacityStaffTieField,
  gapFamilyTie,
  requestedServiceEntries,
  loadStoredAddonsForIds,
  resolveCatalogFamilyLabel,
  optsWithStoredAddons,
  optsWithCapacityFamily,
  resolveStaffFamilyTarget,
};
