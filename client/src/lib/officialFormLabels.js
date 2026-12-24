// Short names for the boxes of the WDO form. The report and the state PDF keep their own official wording.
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
