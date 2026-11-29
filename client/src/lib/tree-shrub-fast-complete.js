// client/src/lib/tree-shrub-fast-complete.js
//
// The one rule for "this visit completes on the Tree & Shrub Fast Complete
// sheet", shared by the technician home page and admin Dispatch so the two
// surfaces can never disagree.
//
// An open tree & shrub visit opens the one-screen sheet instead of the full
// typed completion form (no per-tech flag, owner 2026-10-01). A terminal
// status or any other service routes as before.
import { carriesAreaAddOnWork } from './areaAddOns';

const TERMINAL_SERVICE_STATUSES = new Set(['completed', 'cancelled', 'skipped', 'no_show']);

export function isTreeShrubFastCompleteEligible(service) {
  return !carriesAreaAddOnWork(service)
    && service?.completionProfile?.findingsType === 'tree_shrub'
    && !TERMINAL_SERVICE_STATUSES.has(String(service?.status || ''));
}
