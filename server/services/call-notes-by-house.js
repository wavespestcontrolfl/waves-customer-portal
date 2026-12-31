'use strict';

/**
 * A caller's access note, "[call 2026-08-05] key under the pot", sits in ONE customer-wide field (property_preferences.access_notes)
 * and says nothing about which house. With two or more homes on file it can be about another house, so it is not shown on a
 * visit and no new one is added there (owner 2026-12-22: "a note for another property never shows"). Staff-typed lines stay.
 * One home: nothing changes. The customer page still shows the whole field, and nothing stored is rewritten.
 */
const CALL_LINE = /^\s*\[call [^\]]*\]/i;

const hasCallLine = (prefs) => typeof prefs?.access_notes === 'string' && prefs.access_notes.split('\n').some((line) => CALL_LINE.test(line));

// Only the tagged line goes: what staff typed around it stays.
const withoutCallLines = (prefs) => ({
  ...prefs, access_notes: prefs.access_notes.split('\n').filter((line) => !CALL_LINE.test(line)).join('\n').trim() || null,
});

/** homeCount = the customer's active homes. */
const prefsForVisit = (prefs, homeCount) => (homeCount > 1 && hasCallLine(prefs) ? withoutCallLines(prefs) : prefs);

async function hasSeveralHomes(conn, customerId) {
  const homes = await conn('customer_properties').where({ customer_id: customerId, active: true }).limit(2).select('id');
  return homes.length > 1;
}

/** Same, reading the homes only when there is a call line to judge. Homes unreadable: the call lines are left out. */
async function loadPrefsForVisit(conn, prefs) {
  if (!hasCallLine(prefs)) return prefs;
  const several = await hasSeveralHomes(conn, prefs.customer_id).catch(() => true);
  return several ? withoutCallLines(prefs) : prefs;
}

/** Many customers at once, with one read of the homes. A row may be null (nothing on file). */
async function loadPrefsForVisits(conn, rows) {
  const ids = rows.filter(hasCallLine).map((row) => row.customer_id);
  if (!ids.length) return rows;
  const homes = await conn('customer_properties').whereIn('customer_id', ids).where({ active: true }).select('customer_id').catch(() => null);
  const count = (id) => (homes ? homes.filter((home) => String(home.customer_id) === String(id)).length : Infinity);
  return rows.map((row) => row && prefsForVisit(row, count(row.customer_id)));
}

module.exports = { prefsForVisit, loadPrefsForVisit, loadPrefsForVisits, hasSeveralHomes };
