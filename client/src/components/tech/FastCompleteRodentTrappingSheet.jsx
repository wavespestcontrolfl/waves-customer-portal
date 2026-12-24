// client/src/components/tech/FastCompleteRodentTrappingSheet.jsx
//
// Fast Complete for RODENT TRAPPING visits (owner 2026-12-23), laid out like the
// termite forms it shares its sheet with (FastCompleteTermiteParts.jsx): a note, the
// photos, and a few taps. A visit booked with sealing or cleanup is not one of these:
// it records that work on its own fields.
//
// The visit stays a TYPED rodent_trapping completion through the full
// /admin/dispatch/:id/complete, so every server rule still runs. Signs and trap work
// are read from the note, and its sentences about what was seen and what the tech
// recommends are quoted on the report (which never shows the note itself); each can
// be tapped off. The trap map and how the visit ended (Inspection only, Customer
// declined) are on the form (owner 2026-12-24), so it needs no Full form.
import React, { useEffect, useId } from 'react';
import {
  ACTIVITY_LEVELS, RODENTS, RODENT_TRAPPING_TYPE, TRAP_VISITS, countText, countsAsked, countsWithMap, expectedTrapVisit, readTrappingNote, trapEntries, trappingFindings,
  workFor,
} from '../../lib/rodent-trapping-short-form';
import { rodentTrapCountOutWarning } from '../../lib/typed-findings-rules';
import useTrapMap from '../../hooks/useTrapMap';
import { VisitOutcomeChoice } from './FastCompleteStationInspection';
import TrapMapCard from './FastCompleteTrapMap';
import { ChoiceChips, TermiteSheet, TermiteVisitForm, useTermiteForm } from './FastCompleteTermiteParts';
import { Input } from '../ui';

const WORK = 'rodent trapping';
const PHOTO_SLOTS = [
  { key: 'trapping_traps', label: 'Traps', required: true, caption: 'A trap where you set it', photoType: 'progress', reportCaption: 'Traps' },
  { key: 'trapping_signs', label: 'Signs or way in', required: true, caption: 'Droppings, gnawing or a gap', photoType: 'progress', reportCaption: 'What we found' },
  { key: 'trapping_other', label: 'Anything else', required: false, caption: 'A catch, damage or a sealed gap', photoType: 'progress', reportCaption: 'Also from today' },
];
const NO_ANSWERS = { outcome: 'completed', visit: '', counts: {}, rodent: '', level: null };

// The first answer Complete still waits for, or ''. The server refuses each. On a visit
// the customer declined, `visit` is 'declined' and nothing is asked about the traps.
function missingAnswer({ visit, counts, rodent, level }, traps, entries) {
  return [
    traps.map.open && 'Save or cancel the trap map first.',
    !visit && 'Were you setting, checking or taking out traps?',
    visit === 'set' && !(Number(counts.set) > 0) && 'How many traps did you set?',
    visit === 'out' && counts.out && !(Number(counts.out) > 0) && 'How many traps did you take out?',
    entries.some((entry) => entry.status === 'activity') && counts.caught && Number(counts.caught) === 0 && 'A trap is marked Capture, but Caught says 0. Change one of them.',
    !rodent && 'Which rodent is it?',
    level == null && 'How active is it?',
  ].find(Boolean) || '';
}

// What is worth a second look: never a hold.
function reminderFor({ visit, counts, level, heard, countOut }) {
  return [
    heard.refused && `The report can’t say “${heard.refused}”, so that line is left off. Reword it if the customer should see it.`,
    countOut,
    level === 0 && visit !== 'set' && Number(counts.caught) > 0 && `You caught ${Number(counts.caught)}, but activity says None.`,
    visit === 'check' && !counts.checked && 'No trap count yet. Add how many you checked.',
  ].find(Boolean);
}

export default function FastCompleteRodentTrappingSheet(props) {
  return <TermiteSheet {...props} work={WORK} contextPath="rodent-trapping" serviceLine="rodent" form={TrappingForm} />;
}

// What this visit records: the tech's answers over what the map and the booking say, and the
// typed values. A declined visit is a check with nothing checked (a setup must count its traps).
function trappingAnswers({ form, heard, serviceKey, traps }) {
  const { priorTraps, declined } = traps;
  const visit = declined ? 'declined' : form.visit || expectedTrapVisit(serviceKey, priorTraps);
  const counts = countsWithMap(form.counts, visit, traps);
  const recorded = declined ? { visit: 'check', counts: {}, heard: { ...heard, work: [] } } : { visit, counts, heard };
  const values = visit ? trappingFindings({ ...recorded, rodent: form.rodent, priorTraps }) : {};
  return { answers: { ...form, visit, counts }, values, entries: trapEntries(form.counts, visit, traps) };
}

function TrappingForm(props) {
  const { service, request, ctx, locked, onMapOpen } = props;
  const state = useTermiteForm({ service, initial: NO_ANSWERS, readNote: readTrappingNote });
  const { form, setField, said, heard } = state;
  const traps = useTrapMap({ serviceId: service?.id, request, visitOutcome: form.outcome });
  const { answers, values, entries } = trappingAnswers({ form, heard, serviceKey: ctx.visit?.serviceKey, traps });
  const { visit, counts, rodent, level } = answers;
  const countOut = visit === 'out' ? rodentTrapCountOutWarning(RODENT_TRAPPING_TYPE, values, { priorTrapsSet: traps.priorTraps }) : null;
  const mapOpen = traps.map.open;
  useEffect(() => { onMapOpen(mapOpen); return () => onMapOpen(false); }, [mapOpen, onMapOpen]);
  const record = () => ({
    products: [],
    activityScore: level,
    recommendations: heard.advice,
    // `quoted`: the app copied these from the note, so the server screens them as customer copy.
    structuredFindings: { type: RODENT_TRAPPING_TYPE, values, quoted: ['trap_activity_locations', 'recommendations'] },
    ...(entries.length ? { termiteStations: entries } : {}),
  });

  return (
    <TermiteVisitForm
      {...props}
      work={WORK}
      visitOutcome={form.outcome}
      placeholder="Where the traps are, what you saw, what you recommend"
      slots={PHOTO_SLOTS}
      state={state}
      heardNames={[...said.evidence, ...(traps.declined ? [] : workFor(visit, said.work))]}
      reportLines={[...said.found, ...said.advice]}
      missing={missingAnswer(answers, traps, entries)}
      reminder={reminderFor({ visit, counts, level, heard, countOut })}
      record={record}
      summary="Rodent trapping"
    >
      <VisitOutcomeChoice service={service} value={form.outcome} onChange={(value) => setField('outcome', value)} locked={locked} />
      <TrapMapCard traps={traps} marking={['check', 'out'].includes(visit)} locked={locked} />
      {!traps.declined && <ChoiceChips title="Traps" columns={1} choices={TRAP_VISITS} value={visit} locked={locked} onPick={(value) => setField('visit', value)} />}
      <TrapCounts items={countsAsked(visit, traps)} counts={counts} locked={locked} onChange={(key, value) => setField('counts', { ...form.counts, [key]: countText(value) })} />
      <ChoiceChips title="Which rodent?" choices={RODENTS} value={rodent} locked={locked} onPick={(value) => setField('rodent', value)} />
      <ChoiceChips title="How active?" choices={ACTIVITY_LEVELS} value={level} locked={locked} onPick={(value) => setField('level', value)} />
    </TermiteVisitForm>
  );
}

function TrapCounts({ items, counts, locked, onChange }) {
  const id = useId();
  if (!items.length) return null;
  return (
    <section className="tech-visit-choice-section">
      <div className="tech-visit-tile-grid">
        {items.map(({ key, label }) => (
          <div key={key}>
            <label htmlFor={`${id}-${key}`} className="tech-product-editor-label">{label}</label>
            <Input id={`${id}-${key}`} className="tech-visit-control" type="text" inputMode="numeric" disabled={locked} value={counts[key] || ''} onChange={(e) => onChange(key, e.target.value)} />
          </div>
        ))}
      </div>
    </section>
  );
}
