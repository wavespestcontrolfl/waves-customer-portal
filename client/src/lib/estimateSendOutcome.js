// True when a send or schedule finished with nothing left for staff to read.
// A replayed receipt stays open: it reports an earlier attempt, not this tap.
export function isCleanSend(outcome) {
  if (!outcome?.sent && !outcome?.scheduled) return false;
  if (outcome.replayed || outcome.uncertain || outcome.partialFailure || outcome.groupPublicationFailures > 0) return false;
  if (outcome.photoAssessment && outcome.photoAssessment !== "frozen") return false;
  const results = Object.values(outcome.channels || {});
  if (!results.length) return Boolean(outcome.scheduled);
  return results.every((r) => r.ok && r.real !== false && !r.uncertain);
}
