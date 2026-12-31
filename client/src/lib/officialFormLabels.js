// Short names for the boxes of the WDO and slab certificate forms. The reports and the state PDF keep their own official wording.
const BOX_LABELS = {
  structures_inspected: 'Structures inspected',
  structure_type: 'Built with',
  inspection_fee: 'Inspection fee ($)',
  requested_by: 'Requested by',
  inspection_scope: 'Areas inspected',
  wdo_finding: 'Signs of WDO',
  live_wdo: 'Live WDO',
  wdo_evidence: 'Evidence of WDO',
  wdo_damage: 'Damage by WDO',
  inaccessible_areas: 'Could not inspect',
  previous_treatment_notes: 'What you saw',
  notice_location: 'Notice posted at',
  treated_at_inspection: 'Treated at inspection',
  treatment_terms: 'Treatment terms',
  spot_treatment_location: 'Where it was treated',
  treatment_notice_location: 'Treatment notice posted at',
  treatment_time: 'Time',
  lot_block: 'Lot / block',
  permit_number: 'Permit #',
  subdivision: 'Subdivision',
  builder_contractor: 'Builder',
  product_name: 'Product',
  wdo_target: 'Treated for',
  square_footage: 'Square feet',
  gallons_applied: 'Gallons applied',
  linear_feet: 'Feet around the slab',
  foundation_type: 'Foundation',
  trench_depth_ft: 'Depth (ft)',
  warranty_type: 'Warranty',
  renewal_due: 'Renewal due',
  applicator_name: 'Name',
  applicator_fdacs_id: 'FDACS ID',
};
const SECTIONS = {
  'Property & scope': 'Property',
  'Findings (FDACS Section 2)': 'Findings',
  'Notice & treatment at inspection': 'Notice and treatment',
};
const CHOICES = {
  'No visible signs of WDO observed': 'None visible',
  'Visible evidence of WDO observed': 'Visible evidence',
};

export const boxLabel = (field) => BOX_LABELS[field.key] || field.label;
export const boxSection = (section) => SECTIONS[section] || section;
export const choiceLabel = (option) => CHOICES[option] || option;

// The boxes a blank leaves open to question, so the technician is asked once before the report goes out (owner 2026-12-30). It never stops them.
const BLANK_ASKS = {
  structures_inspected: 'Type the buildings you checked.',
  inaccessible_areas: 'Type the places and why, or "None."',
};
export const wdoBlankBoxes = (findings = {}) => Object.keys(BLANK_ASKS).filter((key) => !String(findings[key] || '').trim());
export const wdoBlankQuestion = (keys) => keys.map((key) => `"${BOX_LABELS[key]}" is blank. ${BLANK_ASKS[key]}`).join('\n\n');

const lower = (value) => String(value || '').trim().toLowerCase();

// The answers a licensee signs for, in one line above the signature. Some started filled in, so they are read back.
export function wdoAnswersLine(findings = {}) {
  const answers = [
    lower(CHOICES[findings.wdo_finding]) || 'signs of WDO not answered',
    `previous treatment ${lower(findings.previous_treatment_evidence) || 'not answered'}`,
    `treated today ${lower(findings.treated_at_inspection) || 'not answered'}`,
    lower(findings.notice_location) ? `notice at ${lower(findings.notice_location)}` : 'no notice location',
  ];
  return `Your answers: ${answers.join(' · ')}`;
}
