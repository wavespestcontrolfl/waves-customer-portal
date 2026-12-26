// What a one-time lawn visit treats. One list for the full estimate form and the quick estimate, in the
// order and words the website asks ("What Does Your Lawn Need?"). `asked` is the website's name for the
// pick inside the lead's service interest.
export const ONE_TIME_LAWN_TREATMENTS = [
  { value: 'WEED', label: 'Weeds', asked: /\blawn weed control\b/i },
  { value: 'FERT', label: 'Fertilizer', asked: /\blawn fertilization\b/i },
  { value: 'PEST', label: 'Insects', asked: /\blawn insect control\b/i },
  { value: 'FUNGICIDE', label: 'Fungus', asked: /\blawn fungus control\b/i },
];

export function customerLawnPick(serviceInterest) {
  const text = String(serviceInterest || '');
  return ONE_TIME_LAWN_TREATMENTS.find((option) => option.asked.test(text)) || null;
}

// A saved quote that never had a one-time lawn visit still holds the old Fertilizer default: that was
// nobody's pick, so ticking the service on it asks. One that sold the visit keeps what it was priced on.
export function hydratedLawnTreatment(inputs) {
  if (!inputs) return {};
  return { otLawnType: inputs.svcOnetimeLawn ? inputs.otLawnType || 'FERT' : '' };
}

export const PICK_LAWN_TREATMENT = 'Pick a treatment to get the price.';

// Why this form has no price yet, or "". Commercial lawns are quoted by the office, not by treatment.
export function lawnTreatmentBlock(form, commercial) {
  return form.svcOnetimeLawn && !commercial && !form.otLawnType ? PICK_LAWN_TREATMENT : '';
}
