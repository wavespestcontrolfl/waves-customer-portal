// What a finished visit still needs from the person who finished it. Nothing: the screen goes straight to the next
// visit. Something: the green strip keeps a row for it (owner 2026-12-23).
import { getAdminUser } from './adminAuth';
import { isPaidByTap } from './tap-paid-visits';

// An invoice settled by the annual prepay keeps its total (status
// 'prepaid'), so it is settled, never shown as due or collected.
export const SETTLED_BILL = new Set(['paid', 'prepaid', 'processing']);

// A bill the completion says still needs collecting on the spot: an unpaid
// invoice whose pay link did not go out with the report (a blocked text, no
// phone). Requires invoiceId (never invoiceToken — technicians do not receive
// public bearer pay tokens, and MobilePaymentSheet collects cards via Tap to
// Pay / Card on File using invoiceId alone).
const INVOICE_TEXT_TYPES = new Set(['service_complete_with_invoice', 'service_report_v1_with_invoice']);
export function collectibleBill(result) {
  const amount = Number(result?.invoiceTotal || 0);
  const linkWent = INVOICE_TEXT_TYPES.has(result?.completionSmsType) && result?.completionSmsStatus === 'sent';
  const owed = result?.invoiceId && amount > 0
    && result?.invoicePaymentActionRequired !== false && !SETTLED_BILL.has(result?.invoiceStatus);
  return owed && !linkWent ? { invoiceId: result.invoiceId, invoiceToken: result.invoiceToken || null, amount } : null;
}

// The server's completion warnings (a flagged over-ceiling amount, a product
// not allowed on this lawn, a stock shortfall): warned, never blocked (owner
// 2026-11-26). The full form lists the same strings on its saved screen.
export function completionAdvisoriesOf(response) {
  const list = Array.isArray(response?.completionAdvisories) ? response.completionAdvisories : [];
  return [...new Set(list.filter((text) => typeof text === 'string' && text.trim()))];
}

// Went out, was not asked for, or goes out by itself later: nothing for anyone to do.
const REPORT_SETTLED = new Set(['sent', 'sending', 'not_requested', 'deferred', 'skipped_recap_sms_already_sent', 'suppressed_delivery_mode', 'waiting_linked_jobs']);
function reportNotSent(result) {
  const status = result?.completionSmsStatus;
  if (status) return !REPORT_SETTLED.has(status);
  const text = result?.customerText;
  return Boolean(text && !text.sent && !text.queued);
}

const followupToBook = (result) => Boolean(result?.followupSuggestion?.required && result.followupSuggestion.suggestedDate);

// In the order the strip names them.
const NEEDS = [
  ['payment due', (result, at) => at.collects && collectibleBill(result)],
  ['report not sent', reportNotSent],
  ['follow-up to book', (result, at) => at.followupBooking && followupToBook(result)],
  ['check products', (result) => completionAdvisoriesOf(result).length > 0],
  ['new lead', (result) => result?.fieldSpotFlag?.status === 'created' && getAdminUser()?.role === 'admin'],
  ['review code', (_result, at) => at.visitId && isPaidByTap(at.visitId)],
];

/**
 * The first thing left to do, in a few words for the strip, or '' for nothing.
 * `collects`: this screen is where the bill is taken. `followupBooking`: the visit offers its follow-up in one tap.
 */
export function finishedVisitNeeds(result, { visitId = null, collects = true, followupBooking = false } = {}) {
  const first = NEEDS.find(([, isLeft]) => isLeft(result, { visitId, collects, followupBooking }));
  return first ? first[0] : '';
}
