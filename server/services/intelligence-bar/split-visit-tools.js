/**
 * Intelligence Bar — separate one service from a shared stop
 * server/services/intelligence-bar/split-visit-tools.js
 *
 * Owner ruling 2026-12-24 (bar access to field work, office logins). split_visit runs the split behind the day board's
 * Separate button (POST /admin/visits/:visitId/split → visit-groups.js splitChild), with that function's own freeze rules.
 *
 * It sends nothing. Grouping is retired (owner ruling 2026-10-22), so a split can't be put back: always a confirm card
 * (write-gates.js two-step), admin only, never owner-direct, platform path only, dark behind GATE_IB_SPLIT_VISIT.
 *
 *   unconfirmed -> a PREVIEW: nothing is written. `_version` pins the stop and every service on it.
 *   confirmed   -> re-derives the preview, refuses with preview_changed on any drift, splits once (the pinned services are
 *                  compared again under the stop's lock), then reads the stop back.
 */
const db = require('../../models/db');
const logger = require('../logger');
const VisitGroups = require('../visit-groups');
const { TERMINAL_ROW_STATUSES } = require('../visit-context/statuses');
const { UUID_RE } = require('./task-context');
const { dateOnlyString } = require('../../utils/date-only');

const SPLIT_VISIT_TOOLS = [
  {
    name: 'split_visit',
    description: `Separate ONE service from the other services at the same stop, so it becomes its own visit: the Schedule day board's Separate button. The first call returns a PREVIEW and changes nothing; the operator approves on the confirmation card. IT CAN'T BE PUT BACK: visits can no longer be grouped.
Pass the appointment_id of the service to separate, from a schedule lookup. If it isn't clear which service should come off, ask. Never pick one.
Effects: the date, time, technician and price stay as they are and nothing is sent now. From then on each visit is completed on its own and can send its own messages.
Refused: a service that shares no stop, a finished one, and a stop that already has a service record, an invoice, a payment or a completion under way.
Use for: "split the lawn service off Dana's visit", "separate the termite inspection from the pest visit".`,
    input_schema: {
      type: 'object',
      properties: { appointment_id: { type: 'string', format: 'uuid', description: 'The id of the service to separate, from a schedule lookup' } },
      required: ['appointment_id'],
    },
    _sideEffects: true,
  },
];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const nameOf = (row) => [row.first_name, row.last_name].filter(Boolean).join(' ') || 'the customer';
// splitChild's own refusals, in words.
const FROZEN = {
  visit_not_open: 'That stop is already closed.',
  reminder_in_flight: 'A reminder for that stop is being sent right now. Try again in a few minutes.',
  packet_in_flight: 'Completing that stop has already started, so its services stay together.',
  child_artifacts: 'That stop already has a service record or an invoice, so its services stay together.',
  link_issued: 'The customer already has a summary link for that stop, so its services stay together.',
  payment_attempted: 'A payment was already tried for that stop, so its services stay together.',
};
const frozenText = (reason) => FROZEN[reason] || 'That stop can’t be split right now.';

function loadService(id) {
  return db('scheduled_services as s').where('s.id', id).leftJoin('customers as c', 's.customer_id', 'c.id')
    .first('s.id', 's.visit_id', 's.status', 's.scheduled_date', 's.window_start', 's.service_type', 'c.first_name', 'c.last_name');
}

async function buildPlan(input) {
  const id = String(input.appointment_id || '').trim();
  if (!UUID_RE.test(id)) return refusal('Find the visit first, then pass its appointment_id.', 'invalid_input');
  const service = await loadService(id);
  if (!service) return refusal('That visit was not found.', 'not_found');
  if (TERMINAL_ROW_STATUSES.includes(service.status)) return refusal(`That service is already ${String(service.status).replace('_', ' ')}.`, 'already_finished');
  const members = service.visit_id ? await VisitGroups.liveMemberSnapshot(db, service.visit_id) : [];
  const others = members.filter((row) => row.id !== service.id);
  if (!others.length) return refusal('That service doesn’t share its stop with another one, so there is nothing to split.', 'not_grouped');
  const gate = VisitGroups.canSplit(await VisitGroups.visitActivity(service.visit_id));
  if (!gate.ok) return refusal(frozenText(gate.reason), gate.reason);
  return {
    preview: true,
    tool: 'split_visit',
    appointment_id: service.id,
    customer_name: nameOf(service),
    service: service.service_type,
    date: dateOnlyString(service.scheduled_date),
    starts: service.window_start ? String(service.window_start).slice(0, 5) : null,
    stays_at_stop: others.map((row) => row.service_type),
    _version: { stop: service.visit_id, service: service.id, members },
    note: 'PREVIEW ONLY: nothing was changed.',
  };
}

// The card's own lines.
function cardLines(preview) {
  return [
    ['operational', `Separates ${preview.service} for ${preview.customer_name} on ${preview.date}${preview.starts ? ` (starts ${preview.starts})` : ''} into its own visit`],
    ['operational', `Leaves behind: ${preview.stays_at_stop.join(', ')}`],
    ['operational', 'Dates, times, technicians and prices stay the same'],
    ['operational', 'This can’t be undone: visits can no longer be grouped'],
    ['comms', 'Nothing is sent now. From here on the customer can get separate messages for each visit'],
  ].map(([kind, text]) => ({ kind, text }));
}

// Says what the stop looks like now. The split also separates what is left when only one service, or no connected times, remain.
async function readBack(plan) {
  const { stop, service, members } = plan._version;
  const rows = await db('scheduled_services').whereIn('id', members.map((row) => row.id)).orderBy('id').select('id', 'visit_id');
  const at = Object.fromEntries(rows.map((row) => [row.id, row.visit_id]));
  if (at[service] === stop) return { failed: true, code: 'not_split', error: 'The service was not separated. Nothing was changed.' };
  const apart = members.length > 2 && members.every((row) => at[row.id] !== stop);
  return {
    success: true,
    appointment_id: service,
    customer_name: plan.customer_name,
    note: `${plan.service} is now its own visit.${apart ? ' The other services’ times don’t connect without it, so each of those is its own visit too.' : ''}`,
  };
}

async function commit(input, actionContext) {
  const pinned = input._verified_split_visit_version;
  if (!pinned) return refusal('Use the confirmation card to approve this.', 'approval_required');
  const plan = await buildPlan(input);
  if (plan.error) return refusal(`Nothing was changed: ${plan.error}`, plan.code, { preview_changed: true });
  const changed = refusal('The stop changed after the card was shown, so nothing was changed. Ask again for a fresh card.', 'preview_changed', { preview_changed: true });
  if (JSON.stringify(plan._version) !== JSON.stringify(pinned)) return changed;
  try {
    await VisitGroups.splitChild({ visitId: plan._version.stop, scheduledServiceId: plan.appointment_id, createdBy: `admin:${actionContext.technicianId || 'unknown'}`, expectedMembers: plan._version.members });
  } catch (err) {
    if (err.code === 'VISIT_MEMBERS_CHANGED') return changed;
    if (err.code === 'VISIT_SPLIT_REFUSED') return { failed: true, code: 'split_refused', error: `Nothing was changed: ${frozenText(err.reason)}` };
    // Any other failure can come after the commit: the read below decides.
    logger.error(`[intelligence-bar:split-visit] split threw (${err.code || err.name || 'error'})`);
  }
  return readBack(plan).catch(() => ({ outcome_unknown: true, code: 'execution_interrupted', error: 'The service may or may not have been separated. Check the schedule before trying again.' }));
}

async function executeSplitVisitTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'split_visit') return { error: `Unknown tool: ${toolName}` };
  if (actionContext?.isAdmin === false || (input.confirmed === true && actionContext?.isAdmin !== true)) return refusal('Splitting a visit from the bar needs an office login.', 'permission_denied');
  if (!require('../../config/feature-gates').ibSplitVisitLive()) return refusal('Splitting visits from the bar is switched off.', 'gate_off');
  try {
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    return input.confirmed === true ? await commit(input, actionContext) : await buildPlan(input);
  } catch (err) {
    logger.error(`[intelligence-bar:split-visit] failed (${err.code || err.name || 'error'})`);
    return input.confirmed === true
      ? { failed: true, code: 'split_visit_failed', error: 'The visit could not be checked, so nothing was changed.' }
      : { error: 'Could not prepare this. Try again.' };
  }
}

module.exports = { SPLIT_VISIT_TOOLS, executeSplitVisitTool, cardLines };
