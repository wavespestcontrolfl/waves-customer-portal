// admin-ui-standard: v1
// Which estimates need someone, and which are out with a customer. Estimates' lists and its Open chart
// (quotes/quote-slides.js) share these rules, so a count always matches the list it opens.
// The "Call today" rule lives in shared/estimate-call-today.cjs so the 9 AM push counts the same list.
import { HOUR, lastEngagementMs } from "@estimate-call-today";

const DAY = 86400000;

// Follow-up overdue = offers needing action NOW: a send unopened past 72h, or a
// viewed offer gone quiet past the going-cold window (7d+). Kept DISJOINT from
// isGoingColdEstimate so the two rows of the Open chart never double-count the
// same offer — every open offer lands in at most one bucket.
// None of the three follow-up buckets lists a self-serve quote nobody delivered
// (undeliveredSelfServe, from the server: plan restart, plan start, report
// card): the customer opened it from the portal, and it carries a
// zero-follow-up contract. Nor one whose customer booked since it went out
// (bookedSinceSent, owner 2026-12-23).
export function isFollowUpOverdueEstimate(estimate, nowMs = Date.now()) {
  if (estimate?.undeliveredSelfServe || estimate?.bookedSinceSent) return false;
  if (estimate?.status === "sent" && !estimate.viewedAt && estimate.sentAt) {
    const sentAt = new Date(estimate.sentAt).getTime();
    return !Number.isNaN(sentAt) && nowMs - sentAt > 72 * HOUR;
  }
  if (estimate?.status === "viewed") {
    const last = lastEngagementMs(estimate);
    return last != null && nowMs - last >= 168 * HOUR;
  }
  return false;
}

// What is out with a customer: the Open chart's count and the list that typing
// "sent" finds: awaiting,
// viewed (follow_up) and scheduled estimates, except a self-serve quote
// nobody delivered that still waits on the customer. That is no send (codex
// pre-push P1). One staff scheduled to send counts, as scheduled.
const SENT_GROUP_CLASSES = new Set(["awaiting", "follow_up", "scheduled"]);
export function isSentGroupEstimate(estimate) {
  if (!SENT_GROUP_CLASSES.has(estimate?._class)) return false;
  return !(estimate._class === "awaiting" && estimate.undeliveredSelfServe);
}

// Going cold = the early-warning window only: a VIEWED offer idle 48h–7d. A
// never-opened send is follow-up-overdue (not "cold"), and past 7d a viewed
// offer crosses into follow-up-overdue too — so this is the complement slice,
// disjoint from isFollowUpOverdueEstimate.
export function isGoingColdEstimate(estimate, nowMs = Date.now()) {
  if (estimate?.status !== "viewed") return false;
  if (estimate.undeliveredSelfServe || estimate.bookedSinceSent) return false;
  const last = lastEngagementMs(estimate);
  if (last == null) return false;
  const age = nowMs - last;
  return age > 48 * HOUR && age < 168 * HOUR;
}

// Pick reason = an offer the expiry sweep closed after the customer opened
// it (disposition expired_viewed), expired in the last 30 days, that no staff member has given a
// reason yet. A staff reason takes it off the list.
export function isPickReasonEstimate(estimate, nowMs = Date.now()) {
  if (estimate?.status !== "expired" || estimate.archivedAt) return false;
  if (estimate.disposition !== "expired_viewed") return false;
  if (estimate.dispositionSource === "staff") return false;
  // Rows older than the expiry column fall back to their last change.
  const ts = Date.parse(estimate.expiresAt || estimate.updatedAt || estimate.createdAt);
  return !Number.isNaN(ts) && nowMs - ts <= 30 * DAY;
}
