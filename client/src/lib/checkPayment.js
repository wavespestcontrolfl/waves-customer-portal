// A check payment's requests: record it, read a photo of the check, and undo one a photo recorded (GATE_CHECK_PHOTO).
import { adminFetch } from '../utils/admin-fetch';
import { getAdminAuthToken, isStillSignedInWith } from './adminAuth';
import { prepareCompletionPhoto } from './completion-photo';

export const checkPhotoOffered = (invoiceId) => adminFetch(`/admin/invoices/${invoiceId}/check-photo`).then((answer) => answer.enabled === true, () => false);

// With GATE_CHECKOUT_TENDER_RECEIPT on, the server queues the receipt and records exactly the amount the sheet showed (a
// balance that moved since is refused). Gate off, sendReceipt: false stands. holdReceipt keeps that receipt back for Undo.
export const recordCheck = (invoiceId, { number, amount, holdReceipt = false }) => adminFetch(`/admin/invoices/${invoiceId}/record-payment`, { method: 'POST', body: JSON.stringify({
  method: 'check', note: null, reference: number || null, sendReceipt: false, checkoutTender: true, totalSeen: Number(amount || 0), ...(holdReceipt ? { holdReceipt } : {}),
}) });

/** What a photo of the check says, and why the payment can't record itself (`problem`, null when it can). */
export async function readCheck(invoiceId, file, amount) {
  const signedIn = getAdminAuthToken();
  // Someone else signed in meanwhile: the photo is not theirs to send, nor the payment theirs to record by itself.
  const sameStaff = () => { if (!isStillSignedInWith(signedIn)) throw new Error('The sign-in changed while the check was read. Nothing was recorded.'); };
  const photo = await prepareCompletionPhoto(file).catch(() => { throw new Error('That photo could not be used. Take it again.'); });
  sameStaff();
  const { number, amountCents } = await adminFetch(`/admin/invoices/${invoiceId}/check-photo`, { method: 'POST', body: JSON.stringify({ photo: photo.data }) });
  sameStaff();
  const owed = Math.round(Number(amount || 0) * 100);
  const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;
  const problems = [
    !number && 'Couldn’t read the check number.',
    amountCents == null && 'Couldn’t read the amount.',
    amountCents != null && amountCents !== owed && `The check says ${dollars(amountCents)}. The invoice is ${dollars(owed)}.`,
  ].filter(Boolean);
  return { number: number || '', problem: problems.join(' ') || null };
}

export const undoCheck = (invoiceId, paymentId) => adminFetch(`/admin/invoices/${invoiceId}/undo-payment`, { method: 'POST', body: JSON.stringify({ paymentId, reason: 'Undone on the Check payment screen' }) });

/** Whether the invoice takes no payment now (paid, prepaid, processing, void): asked when the answer to a payment or an Undo never came. */
export const isSettled = (invoiceId) => adminFetch(`/admin/invoices/${invoiceId}`).then((invoice) => !['draft', 'scheduled', 'sent', 'viewed', 'overdue'].includes(invoice.status),
  () => { throw new Error('Could not check whether this invoice is paid. Try again when you are back online.'); });
