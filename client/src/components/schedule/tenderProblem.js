/** Why the Cash or Check sheet may not record this payment, or null. The server records what is owed, so a total the sheet could not show must not be sent. */
export function tenderProblem(invoiceId, amount) {
  if (!invoiceId) return 'Missing invoice id';
  return Number(amount) > 0 && Number.isFinite(Number(amount)) ? null : 'The amount is missing. Close this and open the payment again.';
}
