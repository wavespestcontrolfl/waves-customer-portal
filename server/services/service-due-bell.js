'use strict';
/**
 * Equipment service that newly came due rings ONE admin bell per nightly check (owner 2026-12-26), never one per item.
 * The check (equipment-maintenance.js checkMaintenanceDue) passes the maintenance_alerts rows it just made; an alert
 * already open is not among them. A bell closes at a later check, once every alert it names is resolved.
 *
 * Two kinds ring again every Monday until they are logged, together on one row (owner 2027-01-01): an overdue oil change
 * on anything, and any overdue service on a pump. Done quiets the row until the next Monday.
 */
const db = require('../models/db');
const logger = require('./logger');
const { etDateString, etParts } = require('../utils/datetime-et');

const KEY_PREFIX = 'service-due:';
const DONE_WHEN = 'service_alerts_resolved';
const MONDAY = 1;
const OPEN_STATUSES = ['new', 'acknowledged'];
const plain = (name) => String(name || '').replace(/[._]+\s+/g, ' ').replace(/\s+/g, ' ').trim();

async function closeSettledBells() {
  const episodes = require('./admin-alert-episodes');
  const bells = await episodes.openAdminAlertMetadata(db, KEY_PREFIX);
  if (!bells.length) return;
  const open = new Set(await db('maintenance_alerts').whereIn('id', bells.flatMap((bell) => bell.alertIds || []))
    .whereIn('status', OPEN_STATUSES).pluck('id'));
  const settled = bells.filter((bell) => !(bell.alertIds || []).some((id) => open.has(id)));
  await episodes.closeAdminAlertKeys(db, settled.map((bell) => bell.dedupeKey), DONE_WHEN, { resolution: 'Every service in this alert is done' });
}

// items: [{ alert, schedule, isOverdue }]
async function ring(items, opts = {}) {
  const { truncateAtWord } = require('./ops-digest');
  const { fitAction } = require('./admin-alert-names');
  const names = items.map(({ schedule }) => `${plain(schedule.task_name)} (${plain(schedule.equipment_name)})`);
  const [first] = items;
  await require('./admin-alert-compose').raiseAdminAlert('truck_kit', {
    area: 'Inventory',
    action: items.length === 1
      ? fitAction('Inventory', first.schedule.task_name, [(task) => `service due: ${task}`])
      : `${items.length} equipment services are due`,
    why: truncateAtWord(names.join(', '), 110),
    severity: 'needs-you',
    link: '/admin/equipment?tab=maintenance',
    subject: { type: 'equipment', id: first.schedule.equipment_id },
    doneWhen: DONE_WHEN,
    who: 'person',
  }, {
    dedupeKey: `${KEY_PREFIX}${first.alert.id}`,
    bellDefault: true,
    detail: items.map(({ isOverdue }, i) => `${isOverdue ? 'Overdue' : 'Due soon'}: ${names[i]}`).join('\n'),
    metadata: { alertIds: items.map(({ alert }) => alert.id) },
    ...opts,
  });
}

const repeats = ({ schedule, isOverdue }) => isOverdue
  && (schedule.category === 'pump' || /\boil\b.*\bchange\b/i.test(schedule.task_name));

// Rings once a Monday: a second check that day, after one service is logged, only updates the list.
async function ringAgain(stillOpen, now) {
  const items = stillOpen.filter(repeats);
  if (!items.length || etParts(now).dayOfWeek !== MONDAY) return;
  const today = etDateString(now);
  await ring(items, {
    dedupeKey: `${KEY_PREFIX}weekly`, dedupeVersion: today, refreshOnDedupe: true, bumpOnRefresh: true,
    ringOnRefresh: (_row, meta) => meta.dedupeVersion !== today,
    metadata: { alertIds: items.map(({ alert }) => alert.id), autoCleared: false },
  });
}

// The miles warranty of a truck is about to end. closeSettledBells closes this bell too, once its alert is resolved.
async function ringWarranty({ alert, truck, left }) {
  const { fitAction } = require('./admin-alert-names');
  await require('./admin-alert-compose').raiseAdminAlert('truck_kit', {
    area: 'Inventory',
    action: fitAction('Inventory', plain(truck.name), [(name) => `use the warranty on ${name}`]),
    why: `It ends in ${left.toLocaleString('en-US')} miles; have the dealer fix anything wrong before then.`,
    severity: 'needs-you',
    link: '/admin/equipment?tab=maintenance',
    subject: { type: 'equipment', id: truck.id },
    doneWhen: DONE_WHEN,
    who: 'person',
  }, { dedupeKey: `${KEY_PREFIX}${alert.id}`, bellDefault: true, metadata: { alertIds: [alert.id] } });
}

/** Never throws, like noteServiceDue. */
async function noteWarrantyEnding(warranty) {
  try {
    await ringWarranty(warranty);
  } catch (err) {
    logger.error(`[service-due-bell] warranty failed: ${err.code || err.name || 'error'}`);
  }
}

/** Never throws: the nightly check must finish whatever happens to its bell. */
async function noteServiceDue(items, stillOpen = [], now = new Date()) {
  for (const step of [closeSettledBells, () => (items.length ? ring(items) : null), () => ringAgain(stillOpen, now)]) {
    try {
      await step();
    } catch (err) {
      logger.error(`[service-due-bell] failed: ${err.code || err.name || 'error'}`);
    }
  }
}

module.exports = { noteServiceDue, noteWarrantyEnding };
