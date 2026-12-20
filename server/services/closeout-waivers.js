/**
 * Which completion closeouts skip the service's forms and mint no invoice.
 *
 * "No treatment needed" (owner 2026-12-20): the tech arrived, the problem was
 * gone and nothing was applied. The visit details sheet closes it with
 * `noTreatmentNeeded: true` and `visitOutcome: 'inspection_only'`. That
 * closeout owes no findings form (typed, companion, tree and shrub, lawn
 * assessment) and mints no invoice, whatever the visit's price or
 * invoice-on-completion flag. The flag with any other outcome changes nothing,
 * so a performed visit cannot use it to skip its form.
 *
 *   findingsWaived   — no findings form is owed: an incomplete visit, or a
 *                      no-treatment closeout.
 *   formlessCloseout — a closeout with no form behind it that never mints: the
 *                      invoice-issued closeout (its invoice IS the visit's), or
 *                      a no-treatment closeout.
 *   neverMints       — neither invoice decider may mint: a formless closeout,
 *                      or a system quiet closeout (nobody's bill).
 */
function closeoutWaivers({ body, visitOutcome, issuedInvoiceCloseout, systemQuietCloseout }) {
  const noTreatmentCloseout = body?.noTreatmentNeeded === true && visitOutcome === 'inspection_only';
  const formlessCloseout = !!issuedInvoiceCloseout || noTreatmentCloseout;
  return {
    findingsWaived: visitOutcome === 'incomplete' || noTreatmentCloseout,
    formlessCloseout,
    neverMints: formlessCloseout || systemQuietCloseout === true,
  };
}

module.exports = { closeoutWaivers };
