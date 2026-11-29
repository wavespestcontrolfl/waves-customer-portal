// The processor's customer-LESS lead-creation gate — ONE definition on
// purpose (extracted from call-recording-processor.js, pre-push P1 PR
// #3303 r20): the call processor uses it to decide whether a customer-less
// call carries enough signal to mint a workable lead, and the attribution
// retire path applies the SAME gate as the linkage-decision mirror on
// customer-less phone-matched successors — two drifting copies would let a
// call the processor refused to link inherit a lead's funnel history
// anyway. Dependency-free by design, like call-lead-customer-gate.js and
// non-lead-call-content.js (a jest partial mock of the processor must
// never blank it). EMAIL_RE moved here with it (newsletter-subscribers
// re-exports — same pattern as estimate-claim-sql's helpers).

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Non-service placeholders (e.g. V2 `primary_service_category: "other"` before
// V1-retirement normalization) carry no pest/lawn service intent and must never
// promote a vague or spoof-callback voicemail into a new_inquiry lead.
const NON_SERVICE_PLACEHOLDERS = new Set(['other', 'none', 'unknown', 'n/a', 'na']);

function concreteServiceText(value) {
  const trimmed = String(value == null ? '' : value).trim();
  if (!trimmed) return '';
  return NON_SERVICE_PLACEHOLDERS.has(trimmed.toLowerCase()) ? '' : trimmed;
}

function hasWorkableLeadSignal({ extracted = {}, phone = null, voicemail = false } = {}) {
  const text = (v) => String(v == null ? '' : v).trim();
  const hasServiceIntent = !!(concreteServiceText(extracted.matched_service) || concreteServiceText(extracted.requested_service));
  // V1/V2 email DISAGREEMENT (owner ruling 2026-09-25): adoptV2PrimaryFields
  // nulls extracted.email pending office read-back when the two call
  // extractors captured different spellings, stamping BOTH raw candidates
  // onto extracted.email_candidates (extraction-compat.js). The caller DID
  // give a reachable email — the extractors just disagree on the spelling —
  // so this counts as reachback exactly like a single valid email would.
  // Without it, a blocked/anonymous-caller voicemail whose only reachback is
  // a disputed spelling fails this gate before the read-back card logic
  // ever runs, and a real service voicemail is silently classified
  // non-workable with no lead and no card (codex P1).
  const hasEmailDisagreementReachback = Array.isArray(extracted.email_candidates)
    && extracted.email_candidates.length >= 2;
  if (!phone) {
    return hasServiceIntent
      && (EMAIL_RE.test(text(extracted.email).toLowerCase()) || hasEmailDisagreementReachback);
  }
  const hasReachback = !!(text(extracted.email) || text(extracted.address_line1) || hasEmailDisagreementReachback);
  // Phone-only prospect (owner 2026-11-19): a live caller who gave no name,
  // street or email made no lead, so a caller who heard a price and said "I
  // will call back" was in no list. The caller ID is the reachback, as on a
  // voicemail, when the processor stamped `caller_id_reachback: true` on the
  // stored extraction (stampCallerIdReachback: an adopted V2 extraction that
  // did not end with nothing to do, from a caller who did not disclaim the
  // line, with the lead keyed on the call's own number). Read from the
  // extraction, never passed in, so both callers of this gate judge the
  // same stored fact. A call stored without a true stamp (processed before
  // it existed, or one that left before the lead step) keeps its old verdict.
  const callerIdReachback = extracted.caller_id_reachback === true;
  return hasServiceIntent && (hasReachback || voicemail === true || callerIdReachback);
}

module.exports = { EMAIL_RE, concreteServiceText, hasWorkableLeadSignal };
