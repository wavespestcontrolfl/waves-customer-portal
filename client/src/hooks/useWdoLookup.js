import { useEffect, useRef, useState } from 'react';
import { adminFetch } from '../lib/adminFetch';

async function answerOf(response) {
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error || 'lookup failed');
  return data;
}

function lookUpProperty({ reportId, customerId, visitId, address }) {
  const form = new FormData();
  Object.entries({ project_id: reportId, customer_id: customerId, scheduled_service_id: visitId, property_address: address, findings: '{}' })
    .forEach(([key, value]) => value && form.append(key, value));
  return adminFetch('/admin/projects/wdo-intelligence', { method: 'POST', body: form, headers: {} }).then(answerOf);
}

function lookUpHistory({ reportId, customerId, visitId, address }) {
  return adminFetch('/admin/projects/wdo-history', {
    method: 'POST',
    body: { project_id: reportId || undefined, customer_id: customerId, scheduled_service_id: visitId || undefined, property_address: address },
  }).then(answerOf);
}

const NO_TREATMENT = 'No past treatment found in records.';
const HISTORY_NOTES = {
  checking: 'Checking records for past treatments…',
  failed: 'Could not check records for past treatments. Look for a sticker.',
  yes: 'Records show a past treatment. Check it before you sign.',
  no: NO_TREATMENT,
};

// A guess is told, never filled in.
function historyNote(history) {
  if (history?.previousTreatment !== 'yes') return HISTORY_NOTES[history?.previousTreatment] || 'Records do not say if it was treated before. Look for a sticker.';
  return history.confidence === 'low' ? 'Records may show a past treatment. Look for a sticker.' : HISTORY_NOTES.yes;
}

/**
 * Looks up the property and its past treatments once, when the WDO form opens. `ready` is false while the form is
 * loading, saving or signed: an answer that lands then waits, and one for an address that has since changed is dropped.
 * `known` ({ profile, history }) came with a saved report and is not paid for again.
 * Returns the line to show under a box, by field key.
 */
export default function useWdoLookup({ ready, known, onProperty, onHistory, ...property }) {
  const [notes, setNotes] = useState({});
  // Answers not used yet. A ref, so a redraw in between can never use one twice; the count redraws the form for a new one.
  const waiting = useRef([]);
  const [, setArrived] = useState(0);
  const started = useRef('');
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    if (!ready || started.current || !property.address) return;
    started.current = property.address;
    const note = (line) => mounted.current && setNotes((lines) => ({ ...lines, ...line }));
    const keep = (answer) => {
      waiting.current.push(answer);
      if (mounted.current) setArrived((count) => count + 1);
    };
    if (!known.profile) lookUpProperty(property).then((data) => keep(['property', data])).catch(() => {});
    if (known.history) { note({ previous_treatment_notes: historyNote(known.history) }); return; }
    note({ previous_treatment_notes: HISTORY_NOTES.checking });
    lookUpHistory(property)
      .then(({ history }) => keep(['history', history]))
      .catch(() => note({ previous_treatment_notes: HISTORY_NOTES.failed }));
  });

  useEffect(() => {
    if (!ready || !waiting.current.length) return;
    const answers = waiting.current.splice(0);
    if (property.address !== started.current) { setNotes({}); return; }
    for (const [kind, found] of answers) {
      if (kind === 'history') {
        setNotes((lines) => ({ ...lines, previous_treatment_notes: historyNote(found) }));
        if (found) onHistory(found);
      } else if (onProperty(found)) {
        setNotes((lines) => ({ ...lines, structure_type: 'From property records. Check it on site.' }));
      }
    }
  });

  return notes;
}
