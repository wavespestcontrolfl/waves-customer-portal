// client/src/components/tech/FastCompleteTermiteInspectionSheet.jsx
//
// Fast Complete for TERMITE INSPECTIONS (owner 2026-12-23), laid out like the
// termite treatment form it shares its sheet with (FastCompleteTermiteParts.jsx):
// a note, the photos, and the posted notice. A real-estate WDO inspection completes
// through its project and keeps the full form.
//
// The visit stays a TYPED termite_inspection completion through the full
// /admin/dispatch/:id/complete, so every server rule still runs. The state's
// report must say what was found and what could not be inspected and why (FS 482.226).
// Both are read from the note (owner 2026-12-28) and
// never assumed: Complete waits until the note says them. The notice is a tap that opens on Yes.
// No product section: an inspection applies nothing.
import React from 'react';
import { TERMITE_INSPECTION_TYPE, inspectionFindings, readInspectionNote, readStopInspectionNote } from '../../lib/termite-short-form';
import { ChoiceChips, TermiteSheet, TermiteStopPage, TermiteVisitForm, useTermiteForm } from './FastCompleteTermiteParts';
import { InspectionCreditToggle } from './FastCompleteReport';
import { useDraftState } from '../../hooks/useSheetDraft';

const PHOTO_SLOTS = [
  { key: 'inspection_outside', label: 'Outside', caption: 'The slab edge or an outside wall', photoType: 'progress', reportCaption: 'Outside' },
  { key: 'inspection_inside', label: 'Inside', caption: 'Garage wall, plumbing or attic', photoType: 'progress', reportCaption: 'Inside' },
  { key: 'inspection_found', label: 'What you found', caption: 'Tubes, damage or termites', photoType: 'progress', reportCaption: 'What we found' },
];
const YES_NO = [{ value: 'Yes', label: 'Yes' }, { value: 'No', label: 'No' }];
const NO_ANSWERS = { notice: 'Yes' };

// What Complete still waits for, or ''.
function missingAnswer({ note, notice }, { result, notChecked, uncheckedRefused }) {
  return [
    !note.trim() && 'What did you find?',
    !result && 'Say in your note: no termites, old damage, or live termites.',
    uncheckedRefused && `Say what you couldn’t check without “${uncheckedRefused}”.`,
    !notChecked && 'Say in your note: checked everywhere, or what you couldn’t check and why.',
    // The server refuses a report without it.
    notice === 'No' && 'Post the notice, then tap Yes.',
  ].find(Boolean) || '';
}

const reminderFor = ({ refused }) => (refused
  ? `The report can’t say “${refused}”, so that line is left off. Reword it if the customer should see it.` : '');

export default function FastCompleteTermiteInspectionSheet(props) {
  return <TermiteSheet {...props} kind="termite_inspection" contextPath="termite-inspection" form={InspectionForm} />;
}

/** The same form as a page of a stop's sheet. */
export const InspectionStopPage = (props) => <TermiteStopPage {...props} contextPath="termite-inspection" form={InspectionForm} />;

function InspectionForm(props) {
  const { service, locked } = props;
  const state = useTermiteForm({ stop: props.stop, service, initial: NO_ANSWERS, readNote: props.stop || service?.alsoFinish ? readStopInspectionNote : readInspectionNote });
  const { form, setField, heard } = state;
  // Shown where the full form shows it (offersInspectionCredit), and on until the tech turns it off.
  const creditShown = service?.inspectionCredit === true;
  const [offerCredit, setOfferCredit] = useDraftState('credit', true);
  // On a stop's sheet an answer tapped here finishes the visit, also one that says what it opened on.
  const [answered, setAnswered] = useDraftState(props.stop ? 'answered' : null, false);
  const touched = answered || form.notice !== NO_ANSWERS.notice || !offerCredit;
  const record = () => ({
    products: [],
    // `quoted`: the app copied these from the note, so the server screens them as customer copy.
    structuredFindings: { type: TERMITE_INSPECTION_TYPE, values: inspectionFindings({ notice: form.notice, heard }), quoted: ['areas_not_inspected', 'infestation_extent', 'treatment_recommendation'] },
    ...(creditShown ? { offerInspectionCredit: offerCredit } : {}),
  });

  return (
    <TermiteVisitForm
      {...props}
      placeholder="What did you find?"
      slots={PHOTO_SLOTS}
      capture="termite_inspection"
      state={state}
      touched={touched}
      missing={missingAnswer(form, heard)}
      reminder={reminderFor(heard)}
      record={record}
      summary="Termite inspection"
    >
      <ChoiceChips title="Notice posted?" choices={YES_NO} value={form.notice} locked={locked} onPick={(value) => { setAnswered(true); setField('notice', value); }} />
      {creditShown && <InspectionCreditToggle checked={offerCredit} locked={locked} onChange={(value) => { setAnswered(true); setOfferCredit(value); }} />}
    </TermiteVisitForm>
  );
}
