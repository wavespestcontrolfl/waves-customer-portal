/**
 * CALLBACK CREDIT — which technician a callback counts against on the admin
 * dashboard leaderboard (routes/admin-dashboard.js). GATE_CALLBACK_SOURCE_TECH
 * (census M9, second technician, 2026-10-25); off, nothing here runs.
 *
 * Without it a callback counts against the technician who DOES it: the owner who
 * fixes the hire's pest visit shows the callback, the hire shows none.
 * A re-service stores the visit it corrects (scheduled_services.corrects_visit_id,
 * set by corrects-visit.js): that visit's technician is credited. When the office
 * said none of the earlier visits is the one ('cleared'), nothing is guessed and the
 * callback stays with its own technician. A re-service with no link, or whose
 * linked visit no longer qualifies, is read as before:
 * the latest earlier regular record (not itself a callback) for the
 * same customer, in the same service category, with a technician, within
 * LOOKBACK_DAYS before the callback. Both reads, and the visits the office picks
 * from, share ONE rule: SOURCES_SQL + SOURCE_OF_SQL + creditCategory. The
 * two visits are at one home (HOME_SQL). A stored link was checked against that
 * rule when it was set, so every reader takes it whichever of the re-service's
 * records it counts, while both visits are still at one home. On the callback's own date only a record
 * created before the callback's record counts: a regular visit recorded later
 * that day cannot be the visit the callback corrects. The category is the
 * name classifier the night run uses (auto-dispatch/service-category.js
 * classifyServiceCategory), so a lawn re-service never lands on the last pest
 * visit. Rodent trapping and rodent exclusion count as ONE category here
 * (creditCategory): they are one job for the customer, so a trap-check callback
 * counts against the rodent visit before it, whichever of the two lines did it.
 * No source found: the callback stays with its own technician, as today.
 *
 * Reads only. Jobs, revenue and margins stay with the technician who did the
 * work; only the callback count moves.
 */
const { classifyServiceCategory } = require('./auto-dispatch/service-category');
const { NON_PERFORMED_VISIT_OUTCOMES } = require('./visit-outcomes');
const { STREET_SUFFIX_CANON, DIRECTIONAL_CANON, UNIT_DESIGNATOR_WORDS } = require('./customer-property-address-keys');

const LOOKBACK_DAYS = 60;

/** The category a callback and its source must share: the classifier's, with exclusion read as rodent. */
const creditCategory = (serviceType) => {
  const category = classifyServiceCategory(serviceType);
  return category === 'exclusion' ? 'rodent' : category;
};

// SQL for 'this record's visit outcome performed no application' - the shared list (visit-outcomes.js).
const PERFORMED_OUTCOME_SQL = (alias) => `COALESCE(${alias}.structured_notes->>'visitOutcome', '') NOT IN (${NON_PERFORMED_VISIT_OUTCOMES.map((o) => `'${o}'`).join(', ')})`;
// SQL for 'some sibling record of this visit is flagged a callback' (a visit is a callback if any sibling is).
const VISIT_IS_CALLBACK_SQL = (alias) => `(${alias}.is_callback IS TRUE OR (${alias}.scheduled_service_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM service_records vcb WHERE vcb.scheduled_service_id = ${alias}.scheduled_service_id AND vcb.is_callback IS TRUE)))`;

// SQL for an address as one comparable text: street words spelled as customer-property-address-keys.js spells them ("Dr" =
// "Drive"), the unit exactly as saved without its "Apt", "Unit" or "#" ("Unit E" is not "Unit East"; one written on both lines counts once), then the ZIP, or the city
// without one.
const STREET_WORDS_SQL = Object.entries({ ...STREET_SUFFIX_CANON, ...DIRECTIONAL_CANON })
  .filter(([word, spelled]) => word !== spelled).map(([word, spelled]) => `('${word}', '${spelled}')`).join(', ');
const UNIT_WORDS_SQL = [...UNIT_DESIGNATOR_WORDS].map((word) => `'${word}'`).join(', ');
const ADDRESS_SQL = (line, zip, city) => `(SELECT concat_ws('|', words.street, concat_ws(' ', words.unit, NULLIF(words.line2, words.unit)), COALESCE(NULLIF(left(btrim(${zip}), 5), ''), lower(btrim(${city})), ''))
             FROM (SELECT string_agg(COALESCE(known.spelled, part.word), ' ' ORDER BY part.at) FILTER (WHERE part.line = 1 AND NOT part.in_unit) AS street,
                          string_agg(part.word, ' ' ORDER BY part.at) FILTER (WHERE part.line = 1 AND part.in_unit) AS unit,
                          string_agg(part.word, ' ' ORDER BY part.at) FILTER (WHERE part.line = 2) AS line2
                     FROM (SELECT l.line, w.word, w.at, bool_or(w.word IN (${UNIT_WORDS_SQL})) OVER (PARTITION BY l.line ORDER BY w.at) AS in_unit
                             FROM (VALUES (1, ${line}1), (2, ${line}2)) l(line, text)
                            CROSS JOIN LATERAL regexp_split_to_table(lower(replace(l.text, '#', ' unit ')), '[^a-z0-9]+') WITH ORDINALITY w(word, at)) part
                     LEFT JOIN (VALUES ${STREET_WORDS_SQL}) known(word, spelled) ON known.word = part.word
                    WHERE part.word <> '' AND part.word NOT IN (${UNIT_WORDS_SQL})) words)`;
// SQL for the home a visit was at, as text. The address saved on it comes first, because a customer's move changes their
// property in place and leaves finished visits at the old address: it is the customer's property there, or the address itself
// when they have none. With no saved address it is the visit's property, else the customer's primary home
// (reservice-fold.js's rule). `visit` names the scheduled_services row, which may be missing.
const HOME_SQL = (customer, visit) => `(SELECT COALESCE(
         (SELECT home.id::text FROM customer_properties home WHERE home.customer_id = ${customer}
             AND ${ADDRESS_SQL('home.address_line', 'home.zip', 'home.city')} = saved.address ORDER BY home.active DESC, home.id LIMIT 1),
         saved.address, ${visit}.property_id::text,
         (SELECT home.id::text FROM customer_properties home WHERE home.customer_id = ${customer} AND home.is_primary AND home.active LIMIT 1))
       FROM (SELECT CASE WHEN btrim(${visit}.service_address_line1) <> ''
         THEN ${ADDRESS_SQL(`${visit}.service_address_line`, `${visit}.service_address_zip`, `${visit}.service_address_city`)} END AS address) saved)`;
// SQL table: the work a callback can correct, one row per visit: the newest completed, performed record of a regular, completed
// visit (a legacy record with no visit stands for itself), with the home it was at.
const SOURCES_SQL = `(SELECT sr.id, sr.scheduled_service_id, sr.customer_id, sr.technician_id, sr.service_type, sr.service_date, sr.created_at,
           ${HOME_SQL('sr.customer_id', 'sv')} AS home
      FROM service_records sr
      LEFT JOIN scheduled_services sv ON sv.id = sr.scheduled_service_id
     WHERE sr.status = 'completed' AND ${PERFORMED_OUTCOME_SQL('sr')}
       AND NOT ${VISIT_IS_CALLBACK_SQL('sr')}
       AND (sv.id IS NULL OR (sv.status = 'completed' AND sv.is_callback IS NOT TRUE))
       AND NOT EXISTS (SELECT 1 FROM service_records newer WHERE newer.scheduled_service_id = sr.scheduled_service_id
         AND newer.status = 'completed' AND ${PERFORMED_OUTCOME_SQL('newer')} AND (newer.created_at, newer.id) > (sr.created_at, sr.id)))`;
// SQL condition: that work (a SOURCES_SQL row) came before this callback, for the same customer and home. `callback` names
// the callback's SQL expressions (`home` = its HOME_SQL, `link` = its corrects_visit_id).
const SOURCE_OF_SQL = (src, callback) => `${src}.customer_id = ${callback.customer}
       AND (${callback.visit} IS NULL OR ${src}.scheduled_service_id IS DISTINCT FROM ${callback.visit})
       AND ${src}.home IS NOT DISTINCT FROM ${callback.home}
       AND (${src}.service_date < ${callback.day} OR (${src}.service_date = ${callback.day} AND ${src}.created_at < ${callback.recordedAt}))`;
// SQL condition: that work is the visit this callback is linked to, still the same customer's and at the same home.
const LINKED_SQL = (src, callback) => `${src}.scheduled_service_id = ${callback.link}
       AND ${src}.customer_id = ${callback.customer} AND ${src}.home IS NOT DISTINCT FROM ${callback.home}`;

const visitKey = (alias) => `COALESCE(${alias}.scheduled_service_id::text, ${alias}.id::text)`;
const performedCompleted = (alias) => `
           AND ${alias}.status = 'completed'
           AND ${PERFORMED_OUTCOME_SQL(alias)}`;

// The callback side of the query. Distinct-visit mode resolves the visit first: a visit is a callback when ANY
// sibling record is flagged, it counts when some sibling is completed with a performed outcome, and ONE canonical
// record (the newest such sibling, id as the tie break) supplies its date, category and technician before any
// source is looked up.
function callbackSide({ distinctVisits, performedSourcesOnly, excludeInternalTests, start, endDate }) {
  const notInternalTest = (alias) => (excludeInternalTests
    ? `\n           AND NOT (${require('./completion-record-invariants')._private.internalTestVisitSql(alias)})`
    : '');
  if (!distinctVisits) {
    return {
      from: 'service_records',
      where: `cb.is_callback = true${performedSourcesOnly ? performedCompleted('cb') : ''}${notInternalTest('cb')}`,
      visit: 'NULL',
      params: [],
    };
  }
  return {
    from: `(SELECT DISTINCT ON (${visitKey('x')}) x.id, x.customer_id, x.service_type, x.technician_id, x.service_date, x.created_at, x.scheduled_service_id
          FROM service_records x
         WHERE ${visitKey('x')} IN (SELECT ${visitKey('y')} FROM service_records y WHERE y.service_date >= ? AND y.service_date <= ?)
           AND ${VISIT_IS_CALLBACK_SQL('x')}${performedSourcesOnly ? performedCompleted('x') : ''}${notInternalTest('x')}
         ORDER BY ${visitKey('x')}, x.created_at DESC, x.id DESC)`,
    where: 'TRUE',
    visit: visitKey('cb'),
    // candidates are bounded to visits with a record in the window BEFORE the canonical sibling is chosen
    // (so a short window never scans the whole history); the canonical record's own date is rechecked below
    params: [start, endDate],
  };
}

/**
 * Callback counts by credited technician for callbacks dated start..endDate
 * (YYYY-MM-DD, inclusive). Opt-in options for the Tech Rewards score, off for every other reader:
 * distinctVisits resolves each scheduled service as ONE visit (a callback when any sibling record is flagged;
 * one canonical record, the newest performed sibling, gives its date, category and technician before any source
 * is chosen), performedSourcesOnly requires completed records with a performed outcome (the shared non-performed list in
 * visit-outcomes.js) for the callbacks too (a source always needs one), and
 * excludeInternalTests leaves out internal test customer records so test re-services never penalize a real score.
 * Returns a Map: technician id (string) or null (no technician anywhere) -> count.
 */
async function callbackCreditByTechnician(conn, {
  start, endDate, distinctVisits = false, performedSourcesOnly = false, excludeInternalTests = false,
}) {
  const side = callbackSide({ distinctVisits, performedSourcesOnly, excludeInternalTests, start, endDate });
  const callback = { customer: 'cb.customer_id', visit: 'cb.scheduled_service_id', home: 'at.home', link: 'cv.corrects_visit_id', day: 'cb.service_date', recordedAt: 'cb.created_at' };
  const { rows } = await conn.raw(`
    WITH src AS MATERIALIZED (SELECT * FROM ${SOURCES_SQL} work
      WHERE work.customer_id IN (SELECT flagged.customer_id FROM service_records flagged
              WHERE flagged.service_date >= ? AND flagged.service_date <= ? AND ${VISIT_IS_CALLBACK_SQL('flagged')})
        AND ((work.service_date >= CAST(? AS date) - CAST(? AS integer) AND work.service_date <= ?)
          OR work.scheduled_service_id IN (SELECT linked.corrects_visit_id FROM scheduled_services linked WHERE linked.corrects_visit_id IS NOT NULL)))
    SELECT cb.id AS callback_id,
           cb.service_type AS callback_type,
           cb.technician_id AS callback_tech_id,
           ${side.visit} AS callback_visit,
           COALESCE(src.scheduled_service_id = cv.corrects_visit_id, false) AS linked,
           src.technician_id AS source_tech_id,
           src.service_type AS source_type
      FROM ${side.from} cb
      LEFT JOIN scheduled_services cv ON cv.id = cb.scheduled_service_id
     CROSS JOIN LATERAL (SELECT ${HOME_SQL('cb.customer_id', 'cv')} AS home) at
      LEFT JOIN src
        ON src.id <> cb.id AND cv.corrects_visit_set_by IS DISTINCT FROM 'cleared'
       AND ((${LINKED_SQL('src', callback)})
         OR (src.service_date >= cb.service_date - CAST(? AS integer) AND src.technician_id IS NOT NULL
             AND ${SOURCE_OF_SQL('src', callback)}))
     WHERE ${side.where}
       AND cb.service_date >= ?
       AND cb.service_date <= ?
     ORDER BY cb.id, linked DESC, src.service_date DESC NULLS LAST, src.created_at DESC NULLS LAST
  `, [start, endDate, start, LOOKBACK_DAYS, endDate, ...side.params, LOOKBACK_DAYS, start, endDate]);

  // Rows arrive grouped by callback, the linked visit first, then the newest: the linked
  // one, or else the first in the callback's category, is its source. A linked visit with no technician leaves the
  // callback with its own; an unlinked one with none is passed over.
  const credited = new Map();
  for (const row of rows) {
    const id = distinctVisits ? String(row.callback_visit) : String(row.callback_id);
    let entry = credited.get(id);
    if (!entry) {
      entry = { techId: row.callback_tech_id, category: creditCategory(row.callback_type), found: false };
      credited.set(id, entry);
    }
    if (entry.found || row.source_type == null) continue;
    if (row.linked || creditCategory(row.source_type) === entry.category) {
      entry.techId = row.source_tech_id ?? entry.techId;
      entry.found = true;
    }
  }

  const counts = new Map();
  for (const { techId } of credited.values()) {
    const key = techId == null ? null : String(techId);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

module.exports = {
  callbackCreditByTechnician, creditCategory, LOOKBACK_DAYS, PERFORMED_OUTCOME_SQL, VISIT_IS_CALLBACK_SQL, SOURCES_SQL, SOURCE_OF_SQL, LINKED_SQL, HOME_SQL,
};
