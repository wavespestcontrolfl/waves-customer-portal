/**
 * Intelligence Bar — say what a photo of an open visit shows
 * server/services/intelligence-bar/photo-label-tools.js
 *
 * Owner "Yes, add 3 through 8." 2026-12-28 (glasses plan). label_visit_photo writes the description of ONE photo that waits
 * on an open visit, and its kind when he says one: the same fields and the same writer as the description box of the
 * photo lists (service-photos.js updateStagedServicePhotoCaption), with its check of words a customer must not read.
 *
 * It sends nothing, but the customer reads the label on the report: always a confirm card (write-gates.js two-step),
 * admin only, never owner-direct, platform path only, dark behind GATE_IB_LABEL_PHOTO.
 *
 * WHICH PHOTO is decided here, never by the model. Words from the glasses come with the time of the last photo he took at
 * that visit (actionContext.photoTakenAt, null when he took none that was saved): that one or none. From the box it is the newest photo of the visit. The card
 * says the time it was taken. `_version` pins the photo and what it said before; Confirm refuses on any drift.
 */
const db = require('../../models/db');
const logger = require('../logger');
const ServicePhotos = require('../service-photos');
const { UUID_RE } = require('./task-context');
const { formatETTime } = require('../../utils/datetime-et');

const LABEL_MAX = 200; // what the writer keeps
const KINDS = ['before', 'after', 'issue', 'progress'];

const PHOTO_LABEL_TOOLS = [
  {
    name: 'label_visit_photo',
    description: `Save what the LAST photo of an open visit shows as that photo's label, the description box of the visit's photo list. The first call returns a PREVIEW and changes nothing; the operator approves on the confirmation card.
Pass the appointment_id of the visit: the one open on screen, or from a schedule lookup. The server picks the photo and the card says when it was taken. You can't pick another one.
label: what the operator says the photo shows, in their own words. Add nothing they did not say. If they did not say what it shows, ask "What does the photo show?".
photo_type: only when they call it a before photo, an after photo or a problem (issue). Else leave it out.
The customer reads the label on the visit report. Nothing is sent now. Refused: a finished visit, and words that can't go on a customer report.
Use for: "that photo is termite tubes on the garage wall", "label the photo: before we treated", "the picture shows the bait station by the AC".`,
    input_schema: {
      type: 'object',
      properties: {
        appointment_id: { type: 'string', format: 'uuid', description: 'The id of the visit the photo belongs to' },
        label: { type: 'string', description: `What the photo shows, at most ${LABEL_MAX} characters` },
        photo_type: { type: 'string', enum: KINDS, description: 'Only when the operator said which kind it is' },
      },
      required: ['appointment_id', 'label'],
    },
    _sideEffects: true,
  },
];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });

const WHY_NOT = {
  photo_not_found: 'That photo is no longer on the visit.',
  service_not_found: 'That visit was not found.',
  visit_completed: 'That visit is finished, so its photos are on the report already.',
};

const loadVisit = (id) => db('scheduled_services as s').where('s.id', id).leftJoin('customers as c', 's.customer_id', 'c.id')
  .first('s.id', 's.service_type', 'c.first_name', 'c.last_name');

/** The pinned photo, the one taken at `takenAt` (the phone sends whole seconds), or the newest one. */
function findPhoto(visitId, { photoId, takenAt }) {
  const photos = db('scheduled_service_photo_staging').where({ scheduled_service_id: visitId });
  if (!photoId && takenAt === null) return null;
  if (photoId) photos.where({ id: photoId });
  else if (takenAt) photos.whereBetween('captured_at', [new Date(takenAt), new Date(Date.parse(takenAt) + 999)]);
  return photos.orderByRaw('COALESCE(captured_at, created_at) DESC').orderBy('created_at', 'desc').first('id', 'caption', 'photo_type', 'captured_at', 'created_at');
}

/** Why there is no photo to label. The first photo of a lawn visit moves into the lawn check (lawn-front-photo.js). */
async function noPhoto(visitId, takenAt) {
  if (takenAt === null) return refusal('The glasses have no photo he just took at this visit, and no other photo may take its label. Ask him only this: "Can you take that photo again, and then say what it shows?"', 'no_new_photo');
  if (!takenAt) return refusal('That visit has no photo that waits for its report.', 'no_photo');
  const inLawnCheck = await db('lawn_assessment_photos as p').join('lawn_assessments as a', 'a.id', 'p.assessment_id')
    .where({ 'a.service_id': visitId }).where('p.filename', 'like', 'glasses-front-%').where('p.created_at', '>=', new Date(takenAt)).first('p.id');
  if (inLawnCheck) return refusal('That photo is the front yard photo of the lawn check now, so it takes no label here. No other photo was changed.', 'in_lawn_check');
  return refusal('The last photo he took is not in Waves yet, and no other photo may take its label. Ask him only this: "Can you say that again in a minute, when the photo is in Waves?"', 'photo_not_here');
}

async function buildPlan(input, which) {
  const visitId = String(input.appointment_id || '').trim();
  if (!UUID_RE.test(visitId)) return refusal('Find the visit first, then pass its appointment_id.', 'invalid_input');
  const label = String(input.label || '').replace(/\s+/g, ' ').trim();
  if (!label) return refusal('Ask only this: "What does the photo show?"', 'label_missing');
  if (label.length > LABEL_MAX) return refusal(`A label takes at most ${LABEL_MAX} characters. Ask for a shorter one.`, 'label_too_long');
  ServicePhotos.sanitizeCustomerFacingPhotoCaption(label);
  const visit = await loadVisit(visitId);
  if (!visit) return refusal(WHY_NOT.service_not_found, 'not_found');
  if (await db('service_records').where({ scheduled_service_id: visitId }).first('id')) return refusal(WHY_NOT.visit_completed, 'visit_completed');
  const photo = await findPhoto(visitId, which);
  if (!photo) return which.photoId ? refusal(WHY_NOT.photo_not_found, 'photo_not_found') : noPhoto(visitId, which.takenAt);
  const type = input.photo_type || photo.photo_type;
  return {
    preview: true,
    tool: 'label_visit_photo',
    appointment_id: visit.id,
    customer_name: [visit.first_name, visit.last_name].filter(Boolean).join(' ') || 'the customer',
    service: visit.service_type,
    taken_at: formatETTime(new Date(photo.captured_at || photo.created_at)),
    label,
    photo_type: type,
    replaces: photo.caption || null,
    kind_changes: type !== photo.photo_type,
    _version: { visit: visit.id, photo: photo.id, was: photo.caption || null, wasType: photo.photo_type, label, type },
    note: 'PREVIEW ONLY: nothing was changed.',
  };
}

const KIND_WORDS = { before: 'a before photo', after: 'an after photo', issue: 'a problem photo', progress: 'a photo of the work' };

// The card's own lines.
function cardLines(preview) {
  return [
    ['operational', `Labels the photo taken at ${preview.taken_at} on ${preview.customer_name}'s ${preview.service}: "${preview.label}"`],
    preview.replaces && ['operational', `Replaces the label "${preview.replaces}"`],
    preview.kind_changes && ['operational', `Marks it as ${KIND_WORDS[preview.photo_type]}`],
    ['operational', 'The customer reads this label on the visit report. Nothing is sent now'],
  ].filter(Boolean).map(([kind, text]) => ({ kind, text }));
}

/** The whole card for the ear. It is short by itself: a label has at most 200 characters. */
function cardAloud(preview) {
  return [`Label the ${preview.taken_at} photo for ${preview.customer_name}: ${preview.label.replace(/[.!?\s]*$/, '.')}`,
    preview.kind_changes && `It is marked as ${KIND_WORDS[preview.photo_type]}.`,
    preview.replaces && `It replaces the label: ${preview.replaces.replace(/[.!?\s]*$/, '.')}`,
    'The customer reads it on the report. Press twice to save it.'].filter(Boolean).join(' ');
}

async function commit(input, actionContext) {
  const pinned = input._verified_photo_label_version;
  if (!pinned) return refusal('Use the confirmation card to approve this.', 'approval_required');
  const plan = await buildPlan(input, { photoId: pinned.photo });
  if (plan.error) return refusal(`Nothing was changed: ${plan.error}`, plan.code, { preview_changed: true });
  if (JSON.stringify(plan._version) !== JSON.stringify(pinned)) return refusal('The photo changed after the card was shown, so nothing was changed. Ask again for a fresh card.', 'preview_changed', { preview_changed: true });
  const { error, changed } = await ServicePhotos.updateStagedServicePhotoCaption({
    scheduledServiceId: plan.appointment_id, photoId: pinned.photo, caption: plan.label, photoType: plan.photo_type, expected: { caption: pinned.was, photoType: pinned.wasType },
    actor: { techRole: 'admin', technicianId: actionContext.technicianId },
  });
  if (changed) return refusal('The photo changed after the card was shown, so nothing was changed. Ask again for a fresh card.', 'preview_changed', { preview_changed: true });
  if (error) return { failed: true, code: error.code, error: `Nothing was changed: ${WHY_NOT[error.code] || 'the photo can’t be changed.'}` };
  return { success: true, appointment_id: plan.appointment_id, customer_name: plan.customer_name, note: `The ${plan.taken_at} photo is labeled: ${plan.label}` };
}

function failed(err, confirmed) {
  // The writer's own check: words a customer must not read, or a gate code.
  if (err.code === 'photo_caption_banned_copy') return refusal(`${err.message} Ask for other words.`, err.code);
  logger.error(`[intelligence-bar:photo-label] failed (${err.code || err.name || 'error'})`);
  return confirmed ? { outcome_unknown: true, code: 'execution_interrupted', error: 'The label may or may not have been saved. Look at the visit’s photos.' } : { error: 'Could not prepare this. Try again.' };
}

async function executePhotoLabelTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'label_visit_photo') return { error: `Unknown tool: ${toolName}` };
  const confirmed = input.confirmed === true;
  if (actionContext?.isAdmin === false || (confirmed && actionContext?.isAdmin !== true)) return refusal('Labeling a photo from the bar needs an office login.', 'permission_denied');
  if (!require('../../config/feature-gates').ibLabelPhotoLive()) return refusal('Labeling photos from the bar is switched off.', 'gate_off');
  try {
    // Only /confirm-action sets confirmed, and only it runs the preview again with the photo of the card (never model params).
    return confirmed ? await commit(input, actionContext)
      : await buildPlan(input, { photoId: input._approved_photo, takenAt: actionContext?.photoTakenAt });
  } catch (err) { return failed(err, confirmed); }
}

module.exports = { PHOTO_LABEL_TOOLS, executePhotoLabelTool, cardLines, cardAloud };
