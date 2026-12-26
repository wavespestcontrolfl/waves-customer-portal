// The sizes and grass on file for this property (server/services/saved-property-facts.js), put into a new estimate's form.
// `_savedFill` names the fields filled that way. Such a field shows "on file" until somebody edits it, the next lookup
// replaces it, and it never counts as a size confirmed on this estimate (server/services/lawn-size-sync.js).
const FIELDS = [
  ["measuredTurfSf", "lawnSqFt", ""],
  ["bedArea", "bedSqFt", ""],
  ["palmCount", "palmCount", ""],
  ["grassType", "grassType", "st_augustine"],
];

const edited = (form, field) => Boolean(form._manualFields?.includes(field));
export const isSavedFill = (form, field) => Boolean(form._savedFill?.includes(field)) && !edited(form, field);
// A size somebody typed or that is on file, as opposed to a satellite estimate.
export const isKnownSize = (form, field) => edited(form, field) || isSavedFill(form, field);

// Another address or another customer: what came from the file goes back out.
export function dropSavedFill(form) {
  if (!form._savedFill?.length) return form;
  const next = { ...form, _savedFill: [] };
  for (const [field, , blank] of FIELDS) if (isSavedFill(form, field)) next[field] = blank;
  if (isSavedFill(form, "palmCount")) next._palmCountAuto = true;
  return next;
}

// What a property lookup leaves alone: typed or picked here, and what a saved estimate took from the file.
export const keptFields = (form) => [...(form._manualFields || []), ...(form._savedFill || [])];

// Puts the saved values in, over the lookup's. A value typed or picked on this estimate stays. No palms on file is the
// emptied palm box: the form's own way to say none, which also voids the satellite's count.
export function fillSavedFacts(form, facts) {
  const filled = FIELDS.filter(([field, fact]) => facts?.[fact] != null && !edited(form, field));
  const noPalms = facts?.palmCount === 0;
  return {
    ...form,
    ...Object.fromEntries(filled.map(([field, fact]) => [field, String(facts[fact])])),
    ...(filled.some(([field]) => field === "palmCount") ? { palmCount: noPalms ? "" : String(facts.palmCount), _palmCountAuto: !noPalms } : {}),
    _savedFill: filled.map(([field]) => field),
  };
}

// Where the lawn size on the screen came from. Typed here = no word.
export function lawnSizeSource(form) {
  if (isSavedFill(form, "measuredTurfSf")) return "on file";
  return String(form.measuredTurfSf ?? "").trim() ? "" : "estimate";
}

export const lawnSizeText = (sqFt, source) => (sqFt > 0 ? [`${sqFt.toLocaleString("en-US")} sq ft`, source].filter(Boolean).join(", ") : "");
