const db = require('../models/db');
const logger = require('./logger');

const EMPTY_TECH_RELATION = Object.freeze({
  sameAsLastVisit: false,
  isNewTechForCustomer: false,
});

/**
 * Determine how a scheduled recurring visit's assigned technician relates to
 * the customer's completed visit history. Fail-closed on missing fields or DB
 * errors so customer pages never claim a false continuity or handoff.
 */
async function lastVisitTechRelation(svc, conn = db) {
  if (!svc?.technician_id || !svc?.customer_id || !svc?.is_recurring) {
    return { ...EMPTY_TECH_RELATION };
  }
  try {
    const last = await conn('scheduled_services')
      .where({ customer_id: svc.customer_id, status: 'completed' })
      .whereNot('id', svc.id)
      .orderBy([
        { column: 'scheduled_date', order: 'desc' },
        { column: 'window_start', order: 'desc' },
        { column: 'updated_at', order: 'desc' },
      ])
      .first('technician_id');

    if (!last?.technician_id) {
      return { ...EMPTY_TECH_RELATION };
    }
    if (String(last.technician_id) === String(svc.technician_id)) {
      return { sameAsLastVisit: true, isNewTechForCustomer: false };
    }

    const priorWithSameTech = await conn('scheduled_services')
      .where({
        customer_id: svc.customer_id,
        status: 'completed',
        technician_id: svc.technician_id,
      })
      .whereNot('id', svc.id)
      .first('id');

    return {
      sameAsLastVisit: false,
      isNewTechForCustomer: !priorWithSameTech,
    };
  } catch (err) {
    logger.warn(`[last-visit-tech] lookup failed for ${svc.id}: ${err.message}`);
    return { ...EMPTY_TECH_RELATION };
  }
}

async function sameTechAsLastVisit(svc, conn = db) {
  const relation = await lastVisitTechRelation(svc, conn);
  return relation.sameAsLastVisit;
}

module.exports = {
  lastVisitTechRelation,
  sameTechAsLastVisit,
};
