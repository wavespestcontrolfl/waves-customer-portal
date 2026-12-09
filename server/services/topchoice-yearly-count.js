/**
 * topchoice-yearly-count
 *
 * TopChoice Granular Insecticide (EPA 432-1217, fipronil 0.0143%): the fire ant
 * label allows at most 1 application per 12 months (trailing 1 year) per home.
 * Mirrors server/services/taurus-yearly-count.js: read-only over the compliance
 * ledger (property_application_history) inside savepointRead, no row locks.
 *
 * Returns { count, eligible, lastAppliedDate } or null when history is unknown
 * (no customer or read failed). Callers fail closed when null or !eligible:
 * TopChoice is never auto-filled unless eligible === true.
 */
const db = require('../models/db');
const logger = require('./logger');
const { savepointRead } = require('../utils/savepoint-read');
const { etDateString, dateOnlyString } = require('../utils/datetime-et');

const TOPCHOICE_NAME_PATTERN = '\\ytop\\s*choice\\y';
const TOPCHOICE_EPA_REG = '432-1217';
const TOPCHOICE_EPA_PATTERN = '(^|[^0-9])432-1217([^0-9]|$)';

const LEDGER_SQL = `
  SELECT pah.id,
         pah.service_record_id,
         to_char(pah.application_date, 'YYYY-MM-DD') AS application_date
  FROM property_application_history pah
  LEFT JOIN service_products sp ON sp.id = pah.service_product_id
  LEFT JOIN service_records sr ON sr.id = pah.service_record_id
  LEFT JOIN scheduled_services ss ON ss.id = sr.scheduled_service_id
  WHERE pah.retracted_at IS NULL
    AND pah.application_date > (CAST(:refDate AS date) - INTERVAL '1 year')
    AND (
      pah.epa_registration_number ~* :epaPattern
      OR pah.product_id IN (
        SELECT pc.id FROM products_catalog pc
        WHERE pc.name ~* :namePattern OR pc.epa_reg_number ~* :epaPattern
      )
      OR sp.product_name ~* :namePattern
      OR sp.epa_reg_number ~* :epaPattern
    )
    AND NOT EXISTS (
      SELECT 1 FROM service_records cur
      WHERE cur.id = pah.service_record_id AND cur.scheduled_service_id = CAST(:visitId AS uuid)
    )
    AND (
      (
        CAST(:propertyId AS uuid) IS NOT NULL
        AND COALESCE(pah.property_id, ss.property_id) IN (
          SELECT CAST(:propertyId AS uuid)
          UNION
          SELECT cp_sib.id
          FROM customer_properties cp_cur
          JOIN customer_properties cp_sib
            ON cp_sib.address_key = cp_cur.address_key
          WHERE cp_cur.id = CAST(:propertyId AS uuid)
            AND cp_cur.address_key IS NOT NULL
            AND cp_cur.address_key <> ''
        )
      )
      OR (
        CAST(:propertyId AS uuid) IS NULL
        AND COALESCE(pah.property_id, ss.property_id) IN (
          SELECT cp_sib.id
          FROM customer_properties cp_cur
          JOIN customer_properties cp_sib
            ON cp_sib.address_key = cp_cur.address_key
          WHERE cp_cur.customer_id = :customerId
            AND cp_cur.active IS NOT FALSE
            AND cp_cur.address_key IS NOT NULL
            AND cp_cur.address_key <> ''
        )
      )
      OR (pah.customer_id = :customerId
          AND (CAST(:propertyId AS uuid) IS NULL OR COALESCE(pah.property_id, ss.property_id) IS NULL))
    )
  ORDER BY pah.application_date DESC
`;

function summarizeWindow(rows) {
  const byApp = new Map();
  let lastAppliedDate = null;
  for (const row of rows) {
    const key = row.service_record_id ? `record:${row.service_record_id}` : `row:${row.id}`;
    if (!byApp.has(key)) byApp.set(key, row.application_date || null);
    const d = dateOnlyString(row.application_date);
    if (d && (!lastAppliedDate || d > lastAppliedDate)) lastAppliedDate = d;
  }
  const count = byApp.size;
  return { count, eligible: count === 0, lastAppliedDate };
}

async function queryWindow(knex, visit, refDate) {
  const result = await knex.raw(LEDGER_SQL, {
    customerId: visit.customer_id,
    propertyId: visit.property_id || null,
    visitId: visit.id || null,
    refDate,
    namePattern: TOPCHOICE_NAME_PATTERN,
    epaPattern: TOPCHOICE_EPA_PATTERN,
  });
  const rows = result?.rows;
  if (!Array.isArray(rows)) throw new Error('no rows');
  return summarizeWindow(rows);
}

async function topchoiceYearlyCount(visit, { knex = db, now = new Date() } = {}) {
  if (!visit?.customer_id) return null;
  const today = etDateString(now);
  const scheduled = dateOnlyString(visit.scheduled_date);
  const refDates = scheduled && scheduled !== today ? [scheduled, today] : [today];
  try {
    const answers = await savepointRead(knex, async (k) => {
      const out = [];
      for (const refDate of refDates) out.push(await queryWindow(k, visit, refDate));
      return out;
    });
    return answers.find((a) => !a.eligible) || answers[0];
  } catch (err) {
    logger.warn(`[topchoice-yearly] count unavailable: ${err?.code || err?.name || 'Error'}`);
    return null;
  }
}

async function autofillContextFields(ctx, { knex = db, now = new Date() } = {}) {
  const gates = require('../config/feature-gates');
  if (!gates.propertySizedProductAutofillLive()) return {};
  const topchoiceYearly = await topchoiceYearlyCount({
    id: ctx?.service?.id,
    customer_id: ctx?.service?.customerId,
    property_id: ctx?.service?.propertyId,
    scheduled_date: ctx?.service?.scheduledDate,
  }, { knex, now });
  return {
    propertySizedAutofill: true,
    ...(topchoiceYearly ? { topchoiceYearly } : {}),
  };
}

module.exports = {
  topchoiceYearlyCount,
  autofillContextFields,
  TOPCHOICE_NAME_PATTERN,
  TOPCHOICE_EPA_REG,
  TOPCHOICE_EPA_PATTERN,
};
