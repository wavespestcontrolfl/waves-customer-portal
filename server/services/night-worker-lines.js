'use strict';

/**
 * Lines the 7-night worker left for the 5:30 AM Morning Ops email (owner 2026-12-21, "go").
 * The worker runs on the office Mac at 2:30 AM and writes one staff-only settings row.
 * Only this morning's row is shown, so a night that did not run shows nothing. Fail-soft.
 */
const logger = require('./logger');
const { etDateString } = require('../utils/datetime-et');

const NIGHT_WORKER_KEY = 'night_worker.last';
const MAX_LINES = 5;

async function loadNightWorkerLines(conn, nowDate = new Date()) {
  try {
    const row = await conn('system_settings').where({ key: NIGHT_WORKER_KEY }).first('value');
    const saved = JSON.parse(row?.value || '{}');
    if (saved.day !== etDateString(nowDate) || !Array.isArray(saved.lines)) return [];
    return saved.lines.slice(0, MAX_LINES).map((line) => String(line).slice(0, 160));
  } catch (err) {
    logger.warn(`[night-worker] lines not read: ${err?.code || err?.name || 'error'}`);
    return [];
  }
}

module.exports = { NIGHT_WORKER_KEY, loadNightWorkerLines };
