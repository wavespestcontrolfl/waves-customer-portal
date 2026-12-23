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
 * "Inspection only" on a bait station visit's Complete service sheet (owner
 * 2026-12-23): the sheet tells the tech "This visit won't be billed", so that
 * closeout mints no invoice either, whatever the price, tier or
 * invoice-on-completion flag. It still owes its findings form and sends its
 * report. Known by the sheet's own marker (`stationRosterSeen`) on a visit whose
 * profile is a bait station program; the full form's inspection only is not it.
 *
 *   findingsWaived   — no findings form is owed: an incomplete visit, or a
 *                      no-treatment closeout.
 *   formlessCloseout — a closeout with no form behind it that never mints: the
 *                      invoice-issued closeout (its invoice IS the visit's), or
 *                      a no-treatment closeout.
 *   neverMints       — neither invoice decider may mint: a formless closeout,
 *                      a station sheet's inspection only, or a system quiet
 *                      closeout (nobody's bill).
 */
function stationInspectionOnly({ body, visitOutcome, completionProfile }) {
  return visitOutcome === 'inspection_only' && Array.isArray(body?.stationRosterSeen)
    && require('./visit-station-facts').stationSheetProgramFor(completionProfile) != null;
}

function closeoutWaivers({ body, visitOutcome, issuedInvoiceCloseout, systemQuietCloseout, completionProfile = null }) {
  const noTreatmentCloseout = body?.noTreatmentNeeded === true && visitOutcome === 'inspection_only';
  const formlessCloseout = !!issuedInvoiceCloseout || noTreatmentCloseout;
  return {
    findingsWaived: visitOutcome === 'incomplete' || noTreatmentCloseout,
    formlessCloseout,
    neverMints: formlessCloseout || systemQuietCloseout === true || stationInspectionOnly({ body, visitOutcome, completionProfile }),
  };
}

module.exports = { closeoutWaivers };
