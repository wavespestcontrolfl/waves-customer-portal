const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const {
  ScheduleBlockError,
  createBlock,
  updateBlock,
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

const blockInput = (req) => ({
  technicianId: req.body?.technician_id,
  date: req.body?.date,
  startTime: req.body?.start_time,
  endTime: req.body?.end_time,
  title: req.body?.title,
  notes: req.body?.notes,
  reminderMinutesBefore: req.body?.reminder_minutes_before,
  actorId: req.technicianId || req.user?.id || null,
});

const saveRoute = (status, save) => async (req, res, next) => {
  try {
    res.status(status).json({ block: await save(req) });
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
};

router.post('/', saveRoute(201, (req) => createBlock(blockInput(req))));
router.put('/:id', saveRoute(200, (req) => updateBlock({ id: req.params.id, ...blockInput(req) })));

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
