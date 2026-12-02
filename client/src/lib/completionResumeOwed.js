// Durable localStorage marker recording that a committed visit closeout still
// owes a resumable post-closeout side effect (invoice, report token, or SMS).
// Shared by SchedulePage's CompletionPanel and DispatchPageV2 without pulling
// the SchedulePage chunk into the initial Dispatch bundle.
export function completionResumeOwedKey(serviceId) {
  return `waves_completion_resume_owed_${serviceId}`;
}

export function completionResumeOwed(serviceId) {
  try {
    return localStorage.getItem(completionResumeOwedKey(serviceId)) === "1";
  } catch {
    return false;
  }
}
