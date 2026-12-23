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
// be tapped off. The property's trap map is untouched: it is on the full form.
import React, { useId } from 'react';
import {
  ACTIVITY_LEVELS, RODENTS, RODENT_TRAPPING_TYPE, TRAP_COUNTS, TRAP_VISITS, countText, expectedTrapVisit, readTrappingNote, trappingFindings, workFor,
} from '../../lib/rodent-trapping-short-form';
import { rodentTrapCountOutWarning } from '../../lib/typed-findings-rules';
import usePriorTrapsSet from '../../hooks/usePriorTrapsSet';
import { ChoiceChips, TermiteSheet, TermiteVisitForm, useTermiteForm } from './FastCompleteTermiteParts';
import { Input } from '../ui';

const WORK = 'rodent trapping';
const PHOTO_SLOTS = [
  { key: 'trapping_traps', label: 'Traps', required: true, caption: 'A trap where you set it', photoType: 'progress', reportCaption: 'Traps' },
  { key: 'trapping_signs', label: 'Signs or way in', required: true, caption: 'Droppings, gnawing or a gap', photoType: 'progress', reportCaption: 'What we found' },
  { key: 'trapping_other', label: 'Anything else', required: false, caption: 'A catch, damage or a sealed gap', photoType: 'progress', reportCaption: 'Also from today' },
];
const NO_ANSWERS = { visit: '', counts: {}, rodent: '', level: null };

// The first answer Complete still waits for, or ''. The server refuses each.
function missingAnswer({ visit, counts, rodent, level }) {
  return [
    !visit && 'Were you setting, checking or taking out traps?',
    visit === 'set' && !(Number(counts.set) > 0) && 'How many traps did you set?',
    visit === 'out' && counts.out && !(Number(counts.out) > 0) && 'How many traps did you take out?',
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
  return <TermiteSheet {...props} work={WORK} contextPath="rodent-trapping" serviceLine="rodent" fullFormAlways form={TrappingForm} />;
}

function TrappingForm(props) {
  const { service, request, ctx, locked } = props;
  const state = useTermiteForm({ service, initial: NO_ANSWERS, readNote: readTrappingNote });
  const { form, setField, said, heard } = state;
  const priorTraps = usePriorTrapsSet({ serviceId: service?.id, request, active: true });
  const answers = { ...form, visit: form.visit || expectedTrapVisit(ctx.visit?.serviceKey, priorTraps) };
  const { visit, counts, rodent, level } = answers;
  const values = visit ? trappingFindings({ visit, counts, rodent, heard, priorTraps }) : {};
  const countOut = visit === 'out' ? rodentTrapCountOutWarning(RODENT_TRAPPING_TYPE, values, { priorTrapsSet: priorTraps }) : null;
  const record = () => ({
    products: [],
    activityScore: level,
    recommendations: heard.advice,
    // `quoted`: the app copied these from the note, so the server screens them as customer copy.
    structuredFindings: { type: RODENT_TRAPPING_TYPE, values, quoted: ['trap_activity_locations', 'recommendations'] },
  });

  return (
    <TermiteVisitForm
      {...props}
      work={WORK}
      placeholder="Where the traps are, what you saw, what you recommend"
      slots={PHOTO_SLOTS}
      state={state}
      heardNames={[...said.evidence, ...workFor(visit, said.work)]}
      reportLines={[...said.found, ...said.advice]}
      missing={missingAnswer(answers)}
      reminder={reminderFor({ visit, counts, level, heard, countOut })}
      record={record}
      summary="Rodent trapping"
    >
      <ChoiceChips title="This visit" columns={1} choices={TRAP_VISITS} value={visit} locked={locked} onPick={(value) => setField('visit', value)} />
      {visit && <TrapCounts items={TRAP_COUNTS[visit]} counts={counts} locked={locked} onChange={(key, value) => setField('counts', { ...counts, [key]: countText(value) })} />}
      <ChoiceChips title="Which rodent?" choices={RODENTS} value={rodent} locked={locked} onPick={(value) => setField('rodent', value)} />
      <ChoiceChips title="How active?" choices={ACTIVITY_LEVELS} value={level} locked={locked} onPick={(value) => setField('level', value)} />
    </TermiteVisitForm>
  );
}

function TrapCounts({ items, counts, locked, onChange }) {
  const id = useId();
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
