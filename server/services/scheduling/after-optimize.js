/**
 * What follows an Optimize once its order is saved: the two schedule routes and the approved card. The day's route quality is read
 * again, which a direct write of route_order asks for nowhere else (codex #4295 r2 P2) and which may still repair the order. Then the
 * stops added from the Truck page find their best place in it. Never throws: the order is saved by then.
 */
const logger = require('../logger');

async function afterOptimize({ date, technicianId = null }) {
  try {
    await require('./quality-after-change').refreshScheduleQualityAfterChange({ dates: [date] });
  } catch (err) {
    logger.error(`[after-optimize] route quality refresh failed for ${date}: ${err.message}`);
  }
  await require('../truck-stops').refitStops({ date, technicianId });
}

module.exports = { afterOptimize };
