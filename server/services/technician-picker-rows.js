const logger = require('./logger');

// GET /api/admin/technicians feeds the schedule modals' technician picker. An
// admin gets every field. A technician gets its own row as is (own number) and
// each coworker as name, id, role and active only: no coworker phone (owner
// 2026-11-04, "Own number only").
function technicianPickerRows(rows, req) {
  if (req && req.technician && req.technician.role === 'admin') return rows;
  const ownId = req ? req.technicianId : null;
  return rows.map((row) => (
    row.id === ownId ? row : { id: row.id, name: row.name, role: row.role, active: row.active }
  ));
}

// Who a new appointment opens on when it was not started from someone's lane (owner 2026-12-27): a technician gets
// themselves, an admin the default technician call bookings use. null leaves the form on Auto: that person cannot take
// a visit, or the read failed.
async function defaultPickerTechnicianId(rows, req) {
  let id = req?.technicianId;
  if (req?.technician?.role === 'admin') {
    try {
      id = await require('./call-recording-processor').resolveDefaultCallBookingTechnicianId();
    } catch (err) {
      logger.warn(`[technician-picker] default technician read failed: ${err.message}`);
      return null;
    }
  }
  return rows.find((row) => String(row.id) === String(id))?.id ?? null;
}

module.exports = { technicianPickerRows, defaultPickerTechnicianId };
