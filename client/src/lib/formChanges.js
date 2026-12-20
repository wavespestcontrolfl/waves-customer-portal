// An edit form sends only the fields a person changed, so a save never puts
// back a value that someone else changed while the form was open.

const isBlank = (value) => value === null || value === undefined || value === "";

// A number box holds 45 while the record says "45.00". Text is compared as typed.
function sameValue(a, b) {
  if (a === b) return true;
  if (isBlank(a) || isBlank(b)) return isBlank(a) && isBlank(b);
  return (typeof a === "number" || typeof b === "number") && Number(a) === Number(b);
}

export function changedFields(saved, form) {
  return Object.fromEntries(
    Object.entries(form).filter(([key, value]) => !sameValue(value, saved[key])),
  );
}

// The record was read again: fields with no unsaved edit take its new values.
export function keepEdits(form, saved, latest) {
  return { ...latest, ...changedFields(saved, form) };
}
