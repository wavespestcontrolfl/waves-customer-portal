'use strict';
/**
 * Tells the pre-push hook what a check really did. Several checks exit 0 when
 * they pass, when they skip and when they break, so the exit code alone cannot
 * say. The hook (scripts/lib/check-runs.sh) opens a private pipe and names it in
 * WAVES_CHECK_OUTCOME_FD; anywhere else this does nothing.
 *
 *   ran | blocked | skipped (could not check) | crashed | none (nothing relevant changed)
 *
 * The variable is removed on load, so the tests a check starts never inherit it.
 */
const fs = require('fs');

const FD = Number(process.env.WAVES_CHECK_OUTCOME_FD || 0);
delete process.env.WAVES_CHECK_OUTCOME_FD;

function reportOutcome(result, why = '') {
  if (!FD) return;
  try {
    fs.writeSync(FD, `${result}\t${String(why).replace(/\s+/g, ' ')}\n`);
  } catch { /* recording never changes a check */ }
}

module.exports = { reportOutcome };
