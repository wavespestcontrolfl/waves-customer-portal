/**
 * Bounded staff-only same-service-family tie-break helpers (owner 2026-12-14).
 *
 * Extracted from find-time.js to keep the main slot finder slim. Pure helpers
 * (zero DB, zero I/O) shared across arrival-window, capacity, and gap paths:
 *  - Customer self-serve pickers always receive 0 (never jumps a slot across days).
 *  - Complete moving units (existing co-visit members, pending edit services,
 *    and addons) are classified together so mixed lawn+pest units stay neutral.
 *  - STAFF_FAMILY_TIE carries the bounded +-1.5 min tie-break separately from
 *    capacity mode's legacy service_family_score.
 */
const { serviceFamilyTieBreak, combineServiceTypes } = require('../auto-dispatch/service-category');

const STAFF_FAMILY_TIE = Symbol('staffFamilyTie');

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
  return target?.service_type ? [target.service_type] : [];
}

// Staff-only bounded same-service-family target (skip customer self-serve
// pickers so a <=3 min tie-break never jumps a slot 6 days ahead of tomorrow).
function staffFamilyServiceTypeFor(opts, wantsPackedEnds) {
  if (wantsPackedEnds || opts.customerFacing === true || opts.noCustomerReads === true) return null;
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
  const addons = Array.isArray(opts?.serviceAddons) ? opts.serviceAddons : [];
  const pending = pendingServiceTypes(opts);
  const items = pending.length
    ? [...nonSelfMemberServices(context?.target), ...pending, ...addons]
    : [...storedTargetServices(context?.target), ...addons];
  return combineServiceTypes(items) || (opts ? staffFamilyServiceTypeFor(opts, false) : null);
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

async function optsWithStoredAddons(db, opts, routes) {
  if (!opts || Array.isArray(opts.serviceAddons) || !opts.arrivalWindow?.serviceId) return opts;
  const firstTarget = Array.isArray(routes) ? routes[0]?.context?.target : null;
  const ids = opts.arrivalWindow.alone === true
    ? [opts.arrivalWindow.serviceId]
    : [opts.arrivalWindow.serviceId, ...(Array.isArray(firstTarget?.memberIds) ? firstTarget.memberIds : [])];
  const addons = await loadStoredAddonsForIds(db, ids);
  return addons.length ? { ...opts, serviceAddons: addons } : opts;
}

function capacityStaffTieField(context, techId, fit, opts, requestedServices = null) {
  const extra = !Array.isArray(opts?.serviceAddons) && Array.isArray(requestedServices) && requestedServices.length
    ? { ...opts, serviceAddons: requestedServices }
    : opts;
  return { [STAFF_FAMILY_TIE]: arrivalSlotFamilyTie(context, techId, fit, extra) };
}

function gapFamilyTie(dayStops, targetServiceType, before, after) {
  if (!targetServiceType) return 0;
  return serviceFamilyTieBreak(dayStops, targetServiceType, { before, after });
}

function requestedServiceEntries(opts) {
  if (Array.isArray(opts.serviceTypes) && opts.serviceTypes.length) {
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
  const single = opts.serviceType || opts.serviceKey || '';
  return single ? [{ service_type: single, ...(opts.serviceKey ? { service_key: opts.serviceKey } : {}) }] : [];
}

module.exports = {
  STAFF_FAMILY_TIE,
  staffFamilyServiceTypeFor,
  arrivalSlotFamilyTie,
  capacityStaffTieField,
  gapFamilyTie,
  requestedServiceEntries,
  loadStoredAddonsForIds,
  optsWithStoredAddons,
};
