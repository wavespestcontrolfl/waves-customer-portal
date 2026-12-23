// Why a lead was lost: the choices in the Mark lost popup, and the words the dashboard shows for the stored codes.
export const LOST_REASONS = [
  { value: "price", label: "Price too high" },
  { value: "competitor", label: "Chose competitor" },
  { value: "diy", label: "DIY / self-treating" },
  { value: "not_ready", label: "Not ready yet" },
  { value: "no_response", label: "No response" },
  { value: "out_of_area", label: "Out of service area" },
  { value: "no_need", label: "No longer needed" },
  { value: "other", label: "Other" },
];

// Plain words for a code the popup does not list.
export const lostReasonLabel = (reason) =>
  LOST_REASONS.find((option) => option.value === reason)?.label ?? String(reason).replace(/_/g, " ");
