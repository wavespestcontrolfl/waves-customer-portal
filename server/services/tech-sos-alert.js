/**
 * The one Emergency SOS alert (owner 2026-11-28). The phone's SOS button (routes/tech-sos.js) and a spoken SOS from the
 * glasses (glasses-sos.js) both raise it here: one ringing row in the office bell and one audit_log line. It texts, emails
 * and calls nobody, and it carries the visit when there is one. A spoken
 * one also carries where the iPhone was, when that is known (owner "Yes, location's fine." 2026-12-28); the button does not.
 */
const { recordOwnerAlert, whyFromFreeText } = require('./owner-alerts');
const { recordAuditEvent } = require('./audit-log');
const { formatETTime } = require('../utils/datetime-et');
const logger = require('./logger');

const SOS_CATEGORIES = Object.freeze({
  // Nobody picked a playbook before the alert.
  general: 'General emergency',
  chemical_exposure: 'Chemical exposure / eye splash',
  chemical_spill: 'Chemical / tank spill',
  dog_bite_heat: 'Dog bite / severe sting / heat',
  property_damage: 'Property damage / plant burn',
  hostile_customer: 'Hostile or upset customer',
  vehicle_crash: 'Vehicle crash / rig breakdown',
});

async function audit(action, technicianId, incidentId, metadata) {
  try {
    await recordAuditEvent({ action, actor_type: 'technician', actor_id: technicianId, resource_type: 'tech_sos', resource_id: incidentId, metadata });
  } catch (err) {
    logger.warn(`[tech-sos] audit log failed: ${err.message}`);
  }
}

function whyOf({ techName, label, note, fromGlasses }) {
  if (fromGlasses) return whyFromFreeText(note) || `${techName} called for help through the glasses.`;
  return note || `${techName} tapped Emergency SOS for ${label.toLowerCase()} on the route.`;
}

const placeLine = ({ lat, lng, accuracy, at }) => `\nPhone was here at ${formatETTime(new Date(at))}, within ${Math.max(1, Math.round(accuracy * 3.281))} ft: https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;

/** Raises the alert once per `incidentId`. Answers recordOwnerAlert's result: without `ok` nobody was alerted. */
async function raiseTechSos({ technicianId, techName, category, incidentId, note, serviceId, occurredAt, fromGlasses = false, place = null }) {
  const label = SOS_CATEGORIES[category];
  const source = fromGlasses ? { from: 'glasses' } : {};
  const alert = await recordOwnerAlert('tech-sos', {
    action: `Schedule: ${techName} triggered SOS (${label})`,
    why: whyOf({ techName, label, note, fromGlasses }),
    link: serviceId ? `/admin/schedule?appointment=${encodeURIComponent(serviceId)}` : '/admin/schedule',
    subject: { type: 'check', id: incidentId },
    text: `SOS (${label}) from ${techName}${note ? `: ${note}` : ''}${place ? placeLine(place) : ''}`,
    dedupeKey: `owner-alert:tech-sos:${technicianId}:${incidentId}`,
    itemKeys: [incidentId],
    metadata: { category, technicianId, serviceId, occurredAt, incidentId, ...source, ...(place ? { place } : {}) },
  });
  if (alert?.ok) await audit('tech_sos_alert', technicianId, incidentId, { category, label, serviceId, occurredAt, hasNote: Boolean(note), hasPlace: Boolean(place), ...source });
  return alert;
}

/** Closes the open SOS alerts this person raised from the glasses, as the bell's own Done does (the office can Reopen
 * them). One raised with the phone's button stays: a spoken "false alarm" must not close it. Answers how many closed. */
async function standDownGlassesSos({ technicianId, techName }) {
  const db = require('../models/db');
  const rows = await db('notifications').where({ recipient_type: 'admin' }).whereNull('done_at')
    .whereRaw("metadata->>'ownerAlert' = 'tech-sos' AND metadata->>'from' = 'glasses' AND metadata->>'technicianId' = ?", [String(technicianId)])
    .select('id', db.raw("metadata->>'incidentId' AS incident_id"));
  if (!rows.length) return 0;
  // The bell's rows are the admins'; these are this person's own, chosen above, so a technician closes them too.
  const closed = await require('./notification-service').markAdminDone(rows.map((row) => row.id), {
    by: String(technicianId), role: 'admin', resolution: `${techName} stood this SOS down through the glasses.`,
  });
  for (const row of closed ? rows : []) await audit('tech_sos_stood_down', technicianId, row.incident_id, { from: 'glasses' });
  return closed;
}

module.exports = { SOS_CATEGORIES, raiseTechSos, standDownGlassesSos };
