const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const {
  ScheduleBlockError,
  createBlock,
  listBlocks,
  listActiveStaff,
  deleteBlock,
} = require('../services/schedule-block-reminders');

router.use(adminAuthenticate, requireAdmin);

router.get('/', async (req, res, next) => {
  try {
    const [blocks, staff] = await Promise.all([
      listBlocks({
        from: req.query.from,
        to: req.query.to,
        technicianId: req.query.technician_id,
      }),
      listActiveStaff(),
    ]);
    res.json({ blocks, staff });
  } catch (err) {
    next(err);
  }
});

router.post('/', async (req, res, next) => {
  try {
    const body = req.body || {};
    const block = await createBlock({
      technicianId: body.technician_id,
      date: body.date,
      startTime: body.start_time,
      endTime: body.end_time,
      title: body.title,
      notes: body.notes,
      reminderMinutesBefore: body.reminder_minutes_before,
      actorId: req.technicianId || req.user?.id || null,
    });
    res.status(201).json({ block });
  } catch (err) {
    if (err instanceof ScheduleBlockError) {
      return res.status(err.status).json({
        error: err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(err.conflictCount != null ? { conflictCount: err.conflictCount } : {}),
      });
    }
    return next(err);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const deleted = await deleteBlock(req.params.id, req.technicianId || req.user?.id || null);
    res.json({ deleted });
  } catch (err) {
    if (err instanceof ScheduleBlockError) {
      return res.status(err.status).json({ error: err.message });
    }
    return next(err);
  }
});

module.exports = router;
