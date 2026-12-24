// How a bait station or rodent trapping visit ended, as its Complete service sheet asks it
// (owner 2026-12-23 and 2026-12-24). The values are the full form's own.
export const VISIT_OUTCOME_CHOICES = Object.freeze([
  { value: 'completed', label: 'Completed' },
  { value: 'inspection_only', label: 'Inspection only' },
  { value: 'customer_declined', label: 'Customer declined' },
]);
// A trapping visit is done or only looked at (owner 2026-12-24).
export const TRAPPING_OUTCOME_CHOICES = Object.freeze(VISIT_OUTCOME_CHOICES.filter(({ value }) => value !== 'customer_declined'));

// A declined visit asks for no review, as on the full form.
export const reviewFieldsFor = (visitOutcome) => (visitOutcome === 'customer_declined'
  ? { requestReview: false, reviewSuppression: 'customer_declined' }
  : {});
