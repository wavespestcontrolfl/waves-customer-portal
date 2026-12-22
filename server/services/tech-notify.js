/**
 * Insert a notification row for the tech PWA to poll (GET /api/tech/notifications).
 * Returns true when the row was written, false when the insert failed (logged, never thrown).
 * `knex` lets a caller write the row inside its own transaction.
 */
const db = require('../models/db');
const logger = require('./logger');

async function sendTechNotification(technicianId, { type, message, payload }, { knex = db } = {}) {
  try {
    await knex('tech_notifications').insert({
      technician_id: technicianId,
      type,
      message,
      payload: payload ? JSON.stringify(payload) : null,
    });
    return true;
  } catch (err) {
    logger.error(`[tech-notify] sendTechNotification failed: ${err.message}`);
    return false;
  }
}

/**
 * The phone banner that goes with a field technician's card. Technicians only: the owner's own visits write the card on Today
 * and no banner (owner 2026-12-21, alerts for the second technician). Never throws; false = no banner went out.
 */
async function pushFieldTechnician(technicianId, { title, body, url = '/admin/dispatch?tab=schedule', tag }) {
  try {
    const tech = await db('technicians').where({ id: technicianId, active: true }).first('role');
    if (tech?.role !== 'technician') return false;
    await require('./push-notifications').sendToAdminUser(technicianId, { title, body, url, tag });
    return true;
  } catch (err) {
    logger.warn(`[tech-notify] banner failed for technician ${technicianId}: ${err.code || err.name}`);
    return false;
  }
}

module.exports = { sendTechNotification, pushFieldTechnician };
