// admin-ui-standard: v1
// What a document being written is made of: the sections in its text, the citations of a section, and the fields of a form.

// A required text field with this id is a signature, on the server too (services/staff-document-source.js).
const SIGNED = 'signed-name';
export const FIELD_KINDS = { text: 'Text', textarea: 'Long text', date: 'Date', checkbox: 'Checkbox', signature: 'Signature' };
export const kindOf = ({ id, type }) => (id === SIGNED && type === 'text' ? 'signature' : type);

const HEADING = /^## (.+?) \{#([a-z][a-z0-9-]{1,79})\}$/gm;
export const sectionsOf = (text) => [...text.matchAll(HEADING)].map(([, title, id], i) => ({ id, name: `${i + 1}. ${title}` }));

/** "Vehicle use" is "vehicle-use" as the key of a document or the id of a field. */
export const slugOf = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+/, '').slice(0, 60).replace(/-+$/, '');

// Answers are kept under a field's id, so a field keeps it when its name changes. A new one is called after its name.
function idOf(had, { kind, label }, others) {
  if (kind === 'signature') return SIGNED;
  if (had && had.id !== SIGNED) return had.id;
  const name = slugOf(label).length > 1 ? slugOf(label) : 'field';
  const taken = [SIGNED, ...others.map(({ id }) => id)];
  let id = name;
  for (let n = 2; taken.includes(id); n += 1) id = `${name}-${n}`;
  return id;
}

/** The fields with this one in the place of the one at `at`, or added to them, right after the field `after` or as the first. */
export function putField(fields, at, { label, kind, required, after }) {
  const others = fields.filter((_, i) => i !== at);
  const signature = kind === 'signature';
  const field = { id: idOf(fields[at], { kind, label }, others), label, type: signature ? 'text' : kind, required: signature || required };
  const place = others.findIndex(({ id }) => id === after) + 1;
  return [...others.slice(0, place), field, ...others.slice(place)];
}

export const putCitation = (citations, at, citation) => [...citations.slice(0, at), citation, ...citations.slice(at + 1)];
