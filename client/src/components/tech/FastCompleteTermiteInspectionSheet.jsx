// client/src/components/tech/FastCompleteTermiteInspectionSheet.jsx
//
// Fast Complete for TERMITE INSPECTIONS (owner 2026-12-23), laid out like the
// termite treatment form it shares its sheet with (FastCompleteTermiteParts.jsx):
// a note, the photos, and four taps. A real-estate WDO inspection completes
// through its project and keeps the full form.
//
// The visit stays a TYPED termite_inspection completion through the full
// /admin/dispatch/:id/complete, so every server rule still runs. The state's
// report must say what was found, what could not be inspected and why, and that
// the notice was posted (FS 482.226), so those are always taps, never read from
// the note. The areas inspected are read from the note, and its sentences about what
// was found and what the tech recommends are quoted on the report (which never shows
// the note itself); each can be tapped off. No product section: an inspection
// applies nothing.
import React, { useId, useState } from 'react';
import { INSPECTION_RESULTS, INSPECTION_TERMITES, TERMITE_INSPECTION_TYPE, foundTermites, inspectionFindings, quotedLines, readInspectionNote } from '../../lib/termite-short-form';
import { ChoiceChips, TermiteSheet, TermiteVisitForm, useTermiteForm } from './FastCompleteTermiteParts';
import { InspectionCreditToggle } from './FastCompleteReport';
import { Input } from '../ui';

const WORK = 'termite inspection';
const PHOTO_SLOTS = [
  { key: 'inspection_outside', label: 'Outside', required: true, caption: 'The slab edge or an outside wall', photoType: 'progress', reportCaption: 'Outside' },
  { key: 'inspection_inside', label: 'Inside', required: true, caption: 'Garage wall, plumbing or attic', photoType: 'progress', reportCaption: 'Inside' },
  { key: 'inspection_found', label: 'What you found', required: false, caption: 'Tubes, damage or termites', photoType: 'progress', reportCaption: 'What we found' },
];
const YES_NO = [{ value: 'Yes', label: 'Yes' }, { value: 'No', label: 'No' }];
const NO_ANSWERS = { result: '', termite: '', checkedAll: '', notChecked: '', notice: '' };

// The first answer Complete still waits for, or ''.
function missingAnswer({ result, termite, checkedAll, notChecked, notice }) {
  return [
    !result && 'What did you find?',
    foundTermites(result) && !termite && 'Which termites did you find?',
    !checkedAll && 'Could you check everywhere?',
    checkedAll === 'No' && !notChecked.trim() && 'Say where you couldn’t check, and why.',
    !notice && 'Was the notice posted?',
    // The server refuses a report without it.
    notice === 'No' && 'Post the notice, then tap Yes.',
  ].find(Boolean) || '';
}

export default function FastCompleteTermiteInspectionSheet(props) {
  return <TermiteSheet {...props} work={WORK} contextPath="termite-inspection" form={InspectionForm} />;
}

function InspectionForm(props) {
  const { service, locked } = props;
  const state = useTermiteForm({ service, initial: NO_ANSWERS, readNote: readInspectionNote });
  const { form, setField, said, heard } = state;
  // Shown where the full form shows it (offersInspectionCredit), and on until the tech turns it off.
  const creditShown = service?.inspectionCredit === true;
  const [offerCredit, setOfferCredit] = useState(true);
  const record = () => ({
    products: [],
    // `quoted`: the app copied these from the note, so the server screens them as customer copy.
    structuredFindings: { type: TERMITE_INSPECTION_TYPE, values: inspectionFindings({ ...form, heard }), quoted: ['infestation_extent', 'treatment_recommendation'] },
    ...(creditShown ? { offerInspectionCredit: offerCredit } : {}),
  });

  return (
    <TermiteVisitForm
      {...props}
      work={WORK}
      placeholder="Where you looked, what you found, what you recommend"
      slots={PHOTO_SLOTS}
      state={state}
      heardNames={said.areas}
      reportLines={quotedLines(form.result, said)}
      missing={missingAnswer(form)}
      reminder={heard.refused && `The report can’t say “${heard.refused}”, so that line is left off. Reword it if the customer should see it.`}
      record={record}
      summary="Termite inspection"
    >
      <ChoiceChips title="What did you find?" columns={3} choices={INSPECTION_RESULTS} value={form.result} locked={locked} onPick={(value) => setField('result', value)} />
      {foundTermites(form.result) && (
        <ChoiceChips title="Which termites?" choices={INSPECTION_TERMITES} value={form.termite} locked={locked} onPick={(value) => setField('termite', value)} />
      )}
      <ChoiceChips title="Could you check everywhere?" choices={YES_NO} value={form.checkedAll} locked={locked} onPick={(value) => setField('checkedAll', value)} />
      {form.checkedAll === 'No' && <NotCheckedBox value={form.notChecked} locked={locked} onChange={(value) => setField('notChecked', value)} />}
      <ChoiceChips title="Notice posted?" choices={YES_NO} value={form.notice} locked={locked} onPick={(value) => setField('notice', value)} />
      {creditShown && <InspectionCreditToggle checked={offerCredit} locked={locked} onChange={setOfferCredit} />}
    </TermiteVisitForm>
  );
}

function NotCheckedBox({ value, locked, onChange }) {
  const id = useId();
  return (
    <section className="tech-visit-choice-section">
      <label htmlFor={id} className="tech-product-editor-label">Where you couldn’t check, and why</label>
      <Input id={id} className="tech-visit-control" type="text" maxLength={300} placeholder="e.g. Attic past the decking, boxes in the way" disabled={locked} value={value} onChange={(e) => onChange(e.target.value)} />
    </section>
  );
}
