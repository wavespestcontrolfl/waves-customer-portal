// client/src/components/tech/FastCompleteRodentTrappingSheet.jsx
//
// Fast Complete for RODENT TRAPPING visits (owner 2026-12-23), laid out like the
// termite forms it shares its sheet with (FastCompleteTermiteParts.jsx): a note, the
// photos, how the visit ended and the trap map. A visit booked with sealing or cleanup
// is not one of these: it records that work on its own fields.
//
// The visit stays a TYPED rodent_trapping completion through the full
// /admin/dispatch/:id/complete, so every server rule still runs. The rodent, signs and
// trap work are read from the note, and its sentences about what was seen and what the
// tech recommends are quoted on the report (which never shows the note itself); each can
// be tapped off. Whether traps were set or checked is worked out, not asked, and the
// tech rates no activity level (owner 2026-12-24).
import React, { useEffect, useId } from 'react';
import {
  RODENT_TRAPPING_TYPE, countText, countsAsked, countsWithMap, readTrappingNote, trapEntries, trapVisitFor, trappingFindings, workFor,
} from '../../lib/rodent-trapping-short-form';
import { TRAPPING_OUTCOME_CHOICES } from '../../lib/visit-outcome-choice';
import useTrapMap from '../../hooks/useTrapMap';
import { VisitOutcomeChoice } from './FastCompleteStationInspection';
import TrapMapCard from './FastCompleteTrapMap';
import { TermiteSheet, TermiteVisitForm, useTermiteForm } from './FastCompleteTermiteParts';
import { Input } from '../ui';

const WORK = 'rodent trapping';
// An inspection only may have no trap to photograph.
const photoSlots = (inspectionOnly) => [
  { key: 'trapping_traps', label: 'Traps', required: !inspectionOnly, caption: 'A trap in place', photoType: 'progress', reportCaption: 'Traps' },
  { key: 'trapping_signs', label: 'Signs or way in', required: false, caption: 'Droppings, gnawing or a gap', photoType: 'progress', reportCaption: 'What we found' },
];
const PHOTO_SLOTS = { completed: photoSlots(false), inspection_only: photoSlots(true) };
const NO_ANSWERS = { outcome: 'completed', counts: {} };
const trappingContext = (data) => ({ trapsOut: data?.trapsOut === true });

// The first answer Complete still waits for, or ''.
function missingAnswer({ visit, counts, traps }) {
  if (traps.map.open) return 'Save or cancel the trap map first.';
  if (visit !== 'set' || Number(counts.set) > 0) return '';
  if (traps.state === 'loading') return 'Loading the traps…';
  return traps.map.image ? 'Add the traps to the map, or enter how many you set.' : 'How many traps did you set?';
}

// What is worth a second look: never a hold.
function reminderFor({ visit, counts, heard, traps }) {
  return [
    heard.refused && `The report can’t say “${heard.refused}”, so that line is left off. Reword it if the customer should see it.`,
    visit === 'check' && !traps.inspectionOnly && !counts.checked && 'No trap count yet. Add how many you checked.',
  ].find(Boolean);
}

export default function FastCompleteRodentTrappingSheet(props) {
  return <TermiteSheet {...props} work={WORK} contextPath="rodent-trapping" contextExtra={trappingContext} serviceLine="rodent" form={TrappingForm} />;
}

function TrappingForm(props) {
  const { service, request, ctx, locked, onMapOpen } = props;
  const state = useTermiteForm({ service, initial: NO_ANSWERS, readNote: readTrappingNote });
  const { form, setField, said, heard } = state;
  const traps = useTrapMap({ serviceId: service?.id, request, visitOutcome: form.outcome });
  const visit = trapVisitFor({ serviceKey: ctx.visit?.serviceKey, priorTraps: traps.priorTraps, trapsOut: ctx.trapsOut, inspectionOnly: traps.inspectionOnly });
  const counts = countsWithMap(form.counts, visit, traps);
  const entries = trapEntries(visit, traps);
  const mapOpen = traps.map.open;
  useEffect(() => { onMapOpen(mapOpen); return () => onMapOpen(false); }, [mapOpen, onMapOpen]);
  const record = () => ({
    products: [],
    recommendations: heard.advice,
    // `quoted`: the app copied these from the note, so the server screens them as customer copy.
    structuredFindings: { type: RODENT_TRAPPING_TYPE, values: trappingFindings({ visit, counts, heard }), quoted: ['trap_activity_locations', 'recommendations'] },
    ...(entries.length ? { termiteStations: entries } : {}),
  });

  return (
    <TermiteVisitForm
      {...props}
      work={WORK}
      visitOutcome={form.outcome}
      placeholder="Which rodent, where the traps are, what you saw, what you recommend"
      slots={PHOTO_SLOTS[form.outcome]}
      state={state}
      heardNames={[...said.rodents, ...said.evidence, ...workFor(visit, said.work)]}
      reportLines={[...said.found, ...said.advice]}
      missing={missingAnswer({ visit, counts, traps })}
      reminder={reminderFor({ visit, counts, heard, traps })}
      record={record}
      summary="Rodent trapping"
    >
      <VisitOutcomeChoice service={service} choices={TRAPPING_OUTCOME_CHOICES} value={form.outcome} onChange={(value) => setField('outcome', value)} locked={locked} />
      <TrapMapCard traps={traps} marking={visit === 'check'} locked={locked}>
        <TrapCounts items={countsAsked(visit, traps)} counts={form.counts} locked={locked} onChange={(key, value) => setField('counts', { ...form.counts, [key]: countText(value) })} />
      </TrapMapCard>
    </TermiteVisitForm>
  );
}

function TrapCounts({ items, counts, locked, onChange }) {
  const id = useId();
  if (!items.length) return null;
  return (
    <div className="tech-visit-tile-grid">
      {items.map(({ key, label }) => (
        <div key={key}>
          <label htmlFor={`${id}-${key}`} className="tech-product-editor-label">{label}</label>
          <Input id={`${id}-${key}`} className="tech-visit-control" type="text" inputMode="numeric" disabled={locked} value={counts[key] || ''} onChange={(e) => onChange(key, e.target.value)} />
        </div>
      ))}
    </div>
  );
}
