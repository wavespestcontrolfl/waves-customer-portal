// client/src/lib/lawn-spot-target.js
//
// The target of a spot fungicide or insecticide row on the lawn Fast Complete sheet (owner 2026-10-09). The server sends the closed
// lists (the context's `spotTargets`, from lawn-spot-target.js, with the guide) and decides what is stored (it checks the target against
// the row's trouble type); this file only reads that block and builds what a row sends. The sheet itself asks nothing (owner 2026-12-26).
//
// With no `spotTargets` in the context (the guide is off, or an older server) every function answers "no target" and the sheet
// renders and submits exactly as before.
import { normalizeApplicationMethod } from '@application-method';

const lowerId = (value) => String(value ?? '').toLowerCase();
const names = (list) => (Array.isArray(list) ? list.filter((name) => typeof name === 'string' && name.trim()) : []);

/** The context's spotTargets block, normalized, or null. */
export function spotTargetsOf(data) {
  const block = data?.spotTargets;
  if (!block || block.v !== 1) return null;
  const fungicide = names(block.fungicide);
  const insecticide = names(block.insecticide);
  if (!fungicide.length && !insecticide.length) return null;
  return { fungicide, insecticide };
}

const categoryOf = (row) => String(row?.product?.category || '').trim().toLowerCase();
const isSpot = (row) => normalizeApplicationMethod(row?.method) === 'spot_treatment';

/**
 * The /complete row's target fields, decided AT PAYLOAD TIME from what the row is now: the tag the tech picked goes only while the row
 * is still a spot fungicide / insecticide row and the tag is on that product family's closed list (a row moved to a whole-lawn method,
 * or to a product of another family, sends none); the chinch-find hint goes only for a spot insecticide row the chinch entry opened or
 * the technician's standing "Found" tap marked (`chinchTap`, the lower-case product id, for a shared rung already on the sheet).
 * Always carries `targets` (an empty list when none), exactly `[]` while the context has no `spotTargets`. The server checks it again.
 */
export function targetBodyFields(row, config = null, { chinchTap = null } = {}) {
  const category = categoryOf(row);
  const live = !!config && !!row && isSpot(row) && ['fungicide', 'insecticide'].includes(category);
  const picked = live && typeof row.spotTarget === 'string' && config[category].includes(row.spotTarget) ? [row.spotTarget] : [];
  return { targets: picked, ...(live && category === 'insecticide' && (row.guided === 'chinch' || (!!chinchTap && lowerId(row.productId) === chinchTap)) ? { targetFind: 'chinch' } : {}) };
}
