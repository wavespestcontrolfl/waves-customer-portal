// admin-ui-standard: v1
//
// The slab certificate's boxes (owner 2026-12-24): most start filled in, and the rare ones show only when the job
// needs them. `renderBox(field, props)` draws one box the way the WDO form draws its own.
import React, { useState } from 'react';
import { Button } from '../ui';
import { Checkbox } from '../ui/Checkbox';
import { ReportBox, TwoAnswers } from './ReportBox';
import StickerButton from './StickerButton';
import { certificateBoxes, gallonsLine, has, slabFeet, trenchAnswers } from '../../lib/certificateAnswers';

const CHEMISTRY_KEYS = ['epa_registration', 'active_ingredient', 'concentration_pct'];
const BORATE_KEYS = ['framing_inspection_date', 'wood_base_plate_pct', 'borate_treatment_date'];
const FINAL_KEYS = ['date', 'time', 'product', 'active_ingredient', 'applicator_name'].map((name) => `final_exterior_${name}`);
const HALF = 'min-w-0';
const FULL = 'col-span-2 min-w-0';

function Section({ title, children }) {
  return (
    <>
      <h3 className="col-span-2 m-0 mt-3 text-16 font-semibold">{title}</h3>
      {children}
    </>
  );
}

function FinalExterior({ open, children }) {
  const [added, setAdded] = useState(false);
  if (open || added) return <Section title="Final exterior treatment">{children}</Section>;
  return <Button variant="ghost" className={FULL} onClick={() => setAdded(true)}>Add a final exterior treatment</Button>;
}

function ChemistryLine({ findings, onChange }) {
  const { epa_registration: epa, active_ingredient: ingredient, concentration_pct: strength } = findings;
  const facts = [`EPA ${epa}`, ingredient, has(strength) && `${String(strength).replace(/\s*%$/, '')}%`].filter(Boolean);
  return (
    <div className={`${FULL} flex items-center justify-between gap-2`}>
      <p className="m-0 text-ink-secondary">{facts.join(' · ')}</p>
      <Button variant="ghost" className="shrink-0" onClick={onChange}>Change</Button>
    </div>
  );
}

function FeetChoices({ squareFootage, value, onPick }) {
  const slab = slabFeet(squareFootage);
  if (!slab) return null;
  return (
    <div className={`${FULL} grid gap-2`}>
      <div className="report-box">
        <div role="group" aria-label="Feet around the slab, sizes" className="grid grid-flow-col gap-2">
          {slab.choices.map((feet) => (
            <Button key={feet} className="report-answer !px-0" aria-pressed={String(value) === String(feet)} onClick={() => onPick(String(feet))}>{feet}</Button>
          ))}
        </div>
      </div>
      <p className="m-0 text-ink-secondary">{slab.note}</p>
    </div>
  );
}

function Attestation({ field, value, onChange }) {
  const [statement] = field.options;
  return (
    <div className={FULL}>
      <ReportBox id="certificate-attestation">
        <Checkbox id="certificate-attestation" label={statement} checked={value === statement} onChange={(event) => onChange(event.target.checked ? statement : '')} />
      </ReportBox>
    </div>
  );
}

export default function CertificateFields({ fields, findings, chemistry, dateBox, sticker, renderBox, onAnswer }) {
  const [editsChemistry, setEditsChemistry] = useState(false);
  const { trenched, asksMethod, asksTrench, chemistryMissing, shows } = certificateBoxes(findings, fields);
  const byKey = Object.fromEntries(fields.map((field) => [field.key, field]));
  const box = (key, width = FULL, props = {}) => (
    <div key={key} className={width}>{renderBox({ ...byKey[key], ...props })}</div>
  );
  const boxIf = (key, width, props) => shows(key) && box(key, width, props);
  const gallonsNote = gallonsLine(chemistry);
  const chemistryOpen = editsChemistry || chemistryMissing;
  // A date picker cannot show an older free-text answer ("June 2027").
  const renewalType = !has(findings.renewal_due) || /^\d{4}-\d{2}-\d{2}$/.test(findings.renewal_due) ? 'date' : 'text';

  return (
    <div className="grid grid-cols-2 items-start gap-3">
      <Section title="Site">
        <div className={HALF}>{dateBox}</div>
        {box('treatment_time', HALF)}
        {box('treatment_address')}
        {box('lot_block', HALF, { placeholder: '' })}
        {box('permit_number', HALF, { placeholder: '' })}
        {box('subdivision', FULL, { placeholder: '' })}
        {box('builder_contractor', FULL, { placeholder: '' })}
      </Section>
      <Section title="Treatment">
        {box('product_name')}
        {has(findings.product_name) && !chemistryOpen && <ChemistryLine findings={findings} onChange={() => setEditsChemistry(true)} />}
        {/* Opened by a tap, so the boxes stay while the last blank one is being typed in. */}
        {chemistryOpen && <div className="contents" onFocus={() => setEditsChemistry(true)}>{CHEMISTRY_KEYS.map((key) => box(key))}</div>}
        {asksMethod && box('treatment_method')}
        {box('wdo_target')}
        {box('square_footage', HALF)}
        {boxIf('gallons_applied', HALF)}
        {gallonsNote && <p className={`${FULL} m-0 text-ink-secondary`}>{gallonsNote}</p>}
        {asksTrench && (
          <div className={FULL}>
            <ReportBox id="certificate-trench" label="Trenched around the outside?">
              <TwoAnswers id="certificate-trench" options={['No', 'Yes']} value={trenched ? 'Yes' : 'No'} onChange={(answer) => Object.entries(trenchAnswers(findings, answer)).forEach(([key, value]) => onAnswer(key, value))} />
            </ReportBox>
          </div>
        )}
        {boxIf('linear_feet', FULL, { placeholder: '' })}
        {trenched && asksTrench && <FeetChoices squareFootage={findings.square_footage} value={findings.linear_feet} onPick={(feet) => onAnswer('linear_feet', feet)} />}
        {['foundation_type', 'trench_depth_ft'].map((key) => boxIf(key, HALF, { placeholder: '' }))}
        {box('additional_applications', FULL, { addLabel: 'Add another product' })}
      </Section>
      {BORATE_KEYS.some(shows) && <Section title="Bora-Care">{BORATE_KEYS.map((key) => boxIf(key))}</Section>}
      <FinalExterior open={FINAL_KEYS.some(shows)}>{FINAL_KEYS.map((key) => box(key))}</FinalExterior>
      <Section title="Warranty">
        {box('warranty_type')}
        {boxIf('renewal_due', FULL, { type: renewalType })}
      </Section>
      <Section title="Notes">{box('comments', FULL, { label: 'Notes' })}</Section>
      <Section title="Applicator">
        {box('applicator_name', HALF)}
        {box('applicator_fdacs_id', HALF)}
        <Attestation field={byKey.applicator_attestation} value={findings.applicator_attestation} onChange={(value) => onAnswer('applicator_attestation', value)} />
        <div className={`${FULL} grid`}>
          <StickerButton certificate findings={findings} {...sticker}>Preview sticker and certificate</StickerButton>
        </div>
      </Section>
    </div>
  );
}
