// Whether the customer was home: the answers the Fast Complete sheets offer, and the one a stop's next sheet opens on. Kept
// out of the sheets, so Schedule can carry an answer over without loading them.

// The full form's own three customer choices (its fourth, "Customer had
// specific concern", stays on the full form). The writer reads the full
// form's wording; the tiles say it shorter. Owner 2026-10-04 (replaces
// 2026-10-01): "home — spoke with them" is picked every time the sheet opens.
export const CUSTOMER_HOME_CHOICES = [
  { value: 'tech_home_spoke_with_them', label: 'Home — spoke with them', writerLabel: 'Customer home — spoke with them' },
  { value: 'tech_home_no_answer', label: "Home — didn't speak with them", writerLabel: "Customer home — didn't speak with them" },
  { value: 'not_home_full_access', label: 'Not home — full access', writerLabel: 'Customer not home — full access' },
  { value: 'not_home_partial_access', label: 'Not home — partial access', writerLabel: 'Customer not home — partial access' },
];
export const AGENT_CUSTOMER_HOME_CHOICE = {
  value: 'met_agent_property_manager',
  label: 'Met agent / property manager',
  writerLabel: 'Met agent or property manager',
};
// What a note can say without the rest (customer-home-words.js): shown as a choice only while it is the answer.
export const SAID_CUSTOMER_HOME = [
  { value: 'customer_home', label: 'Home', writerLabel: 'Customer home' },
  { value: 'customer_not_home', label: 'Not home', writerLabel: 'Customer not home' },
];
export const ALL_CUSTOMER_HOME_CHOICES = [...CUSTOMER_HOME_CHOICES, AGENT_CUSTOMER_HOME_CHOICE];
export const DEFAULT_CUSTOMER_HOME = 'tech_home_spoke_with_them';
const customerHomeOf = (value) => [...ALL_CUSTOMER_HOME_CHOICES, ...SAID_CUSTOMER_HOME].find((choice) => choice.value === value);
// An answer one sheet gives that the next sheet at the same stop opens on.
export const isCarriedCustomerHome = (value) => [...CUSTOMER_HOME_CHOICES, ...SAID_CUSTOMER_HOME].some((choice) => choice.value === value);
export const customerHomeWriterLabel = (value) => customerHomeOf(value)?.writerLabel || '';
export const customerHomeLineText = (value) => (customerHomeOf(value)?.label || '').replace(' — ', ', ');
