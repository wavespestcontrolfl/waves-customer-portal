// client/src/lib/lawn-trouble-places.js
//
// The lawn's known trouble areas on the lawn Fast Complete sheet (GATE_LAWN_TROUBLE_AREAS, owner 2026-10-09): the day each problem was
// last treated here, and the words of the yearly limits the context read for the month's spot products. No row asks where on the lawn it
// went (owner 2026-12-26), so the server sends an empty place list. With no `troubleAreas` in the context (the gate is off, or an older
// server) there is nothing to show.
const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : '');

/** The context's troubleAreas block, normalized, or null. */
export function troubleAreasOf(data) {
  const block = data?.spotRules === true ? data?.troubleAreas : null;
  if (!block || block.v !== 1) return null;
  const known = (Array.isArray(block.known) ? block.known : [])
    .filter((area) => text(area?.id) && text(area?.place) && text(area?.type))
    .map((area) => ({
      id: area.id, place: area.place, placeLabel: area.placeLabel || area.place, type: area.type, typeLabel: area.typeLabel || area.type, lastTreatedOn: area.lastTreatedOn || null,
    }));
  const limitWarned = Object.fromEntries(Object.entries(block.limitWarned || {}).filter(([, words]) => text(words)));
  return { known, knownUnavailable: block.knownUnavailable === true, limitWarned };
}

const CATEGORY_TYPE = { herbicide: 'weeds', fungicide: 'fungus', insecticide: 'other_insect' };
/** The trouble-area type a product is for, by its catalog category, or null. */
export const troubleTypeOfProduct = (product) => CATEGORY_TYPE[String(product?.category || '').trim().toLowerCase()] || null;

/** The last day a known trouble area of the type was treated ('YYYY-MM-DD'), or null. */
export const lastTreatedOfType = (areas, type) => (areas?.known || []).filter((area) => area.type === type && area.lastTreatedOn)
  .map((area) => String(area.lastTreatedOn).slice(0, 10)).sort().pop() || null;

/** A place in the closed list's own words. */
export const placeLabel = (areas, id) => areas.places.find((place) => place.id === id)?.label || id;
