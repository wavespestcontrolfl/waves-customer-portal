'use strict';

/**
 * Non-blocking Calendar Reminders & Drive-Bys routes (mounted at /api/admin/schedule/reminders).
 *
 * Mounted before /api/admin/schedule so /reminders is never parsed as a visit id.
 * Accessible to admins and active technicians (`requireTechOrAdmin`).
 */

const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireAdmin, requireTechOrAdmin } = require('../middleware/admin-auth');
const {
  listTeammates,
  listReminders,
  createReminder,
  approveReminder,
  updateReminderStatus,
} = require('../services/calendar-reminders');

router.use(adminAuthenticate, requireTechOrAdmin);

function sendOperational(res, err) {
  return res.status(err.status || 400).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
}

function actorFromReq(req) {
  return {
    id: req.technicianId,
    role: req.techRole,
    name: req.technician?.name || '',
  };
}

router.get('/teammates', async (req, res, next) => {
  try {
    const teammates = await listTeammates({ isAdmin: req.techRole === 'admin' });
    res.json({ teammates });
  } catch (err) {
    next(err);
  }
});

router.get('/', async (req, res, next) => {
  try {
    const reminders = await listReminders({
      date: req.query?.date,
      assignedToId: req.query?.assignedToId,
      status: req.query?.status,
      actor: actorFromReq(req),
    });
    res.json({ reminders });
  } catch (err) {
    if (err?.isOperational) return sendOperational(res, err);
    next(err);
  }
});

router.post('/', async (req, res, next) => {
  try {
    const reminder = await createReminder({
      input: req.body,
      actor: actorFromReq(req),
    });
    res.status(201).json({ reminder });
  } catch (err) {
    if (err?.isOperational) return sendOperational(res, err);
    next(err);
  }
});

router.post('/:id/approve', requireAdmin, async (req, res, next) => {
  try {
    const reminder = await approveReminder({
      reminderId: req.params.id,
      decision: req.body?.decision,
      actor: actorFromReq(req),
    });
    res.json({ reminder });
  } catch (err) {
    if (err?.isOperational) return sendOperational(res, err);
    next(err);
  }
});

router.patch('/:id', async (req, res, next) => {
  try {
    const reminder = await updateReminderStatus({
      reminderId: req.params.id,
      status: req.body?.status,
      actor: actorFromReq(req),
    });
    res.json({ reminder });
  } catch (err) {
    if (err?.isOperational) return sendOperational(res, err);
    next(err);
  }
});

module.exports = router;
