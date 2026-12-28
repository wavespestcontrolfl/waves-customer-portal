// admin-ui-standard: v1
// The visit's notes as short labeled rows, so the tech reads what to do at a
// glance (owner 2026-12-22). Drawn by the stop's Brief.

const TYPE_LABELS = {
  chemical: 'Sensitivity', service_pref: 'Service', pet: 'Pets', pet_plan: 'Pets', access: 'Access', special: 'Note',
};
const WARN_TYPES = new Set(['chemical', 'service_pref']);
// The day a call note was filed ("[call 2026-08-12]", "[call Wed Aug 12]").
const CALL_TAG = /^\[call ([^\]]*)\]\s*/;
// A label the note already carries: up to three words, then ": ".
const OWN_LABEL = /^([A-Za-z][\w/&'-]*(?: [\w/&'-]+){0,2}): (.+)$/;

function noteRow(type, line) {
  const text = line.trim().replace(CALL_TAG, '').trim();
  if (!text) return null;
  if (type === 'chemical') return { label: TYPE_LABELS.chemical, text: text.replace(/^Caller reports: /, ''), warn: true };
  const own = text.match(OWN_LABEL);
  const label = own ? own[1] : TYPE_LABELS[type];
  return { label, text: own ? own[2] : text, warn: WARN_TYPES.has(type) || label === 'Do not spray' };
}

// The visit with the sensitivity and pets its job card just read. The schedule's own copy may be from this morning, and stays where
// the card has none.
export function withCardNotes(service, card) {
  if (card?.serviceId !== service.id) return service;
  const { chemicalSensitivity, pets, petsSecured } = card.notes || {};
  const fresh = [
    { type: 'chemical', text: chemicalSensitivity === 'yes' ? 'Chemical sensitivity' : chemicalSensitivity },
    { type: 'pet', text: pets }, { type: 'pet_plan', text: petsSecured },
  ].filter(({ text }) => text);
  const read = new Set(fresh.map(({ type }) => type));
  return { ...service, propertyAlerts: [...fresh, ...(service.propertyAlerts || []).filter((alert) => !read.has(alert?.type))] };
}

// One row per stored fact (its own line, or split by " | "), in full: only the call-date tag
// and exact repeats are left out. Warnings lead.
export function visitNoteRows(service) {
  const rows = new Map();
  const alerts = Array.isArray(service?.propertyAlerts) ? service.propertyAlerts : [];
  const lines = alerts.filter((a) => a && TYPE_LABELS[a.type])
    .flatMap(({ type, text }) => String(text || '').split('\n').map((line) => ({ type, line })));
  for (const { type, line } of lines) {
    for (const part of line.split(' | ')) {
      const row = noteRow(type, part);
      const key = row && `${row.label}: ${row.text}`;
      if (row && !rows.has(key)) rows.set(key, { key, ...row });
    }
  }
  const all = [...rows.values()];
  return [...all.filter((r) => r.warn), ...all.filter((r) => !r.warn)];
}
