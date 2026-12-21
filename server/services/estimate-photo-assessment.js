'use strict';

/**
 * A photo assessment on its customer's estimate (GATE_ASSESSMENT_ESTIMATE_PAGE, owner 2026-12-20, dark by default).
 *
 * One estimate carries at most one photo assessment (a lawn_diagnostics or pest_identifications row): the customer's
 * estimate page opens with what the assessment found, above the price. Three parts, all on
 * estimate_photo_assessment_links (one row per estimate):
 *   - attachToEstimate / detachFromEstimate: staff put an assessment on an estimate or take it off (admin route
 *     POST / DELETE /api/admin/photo-assessments/:type/:id/estimate, which first applies its own release rule).
 *     Only for the same customer at the same home (attachRefusal). Attaching publishes nothing: a draft estimate
 *     stays invisible, and a sent one changes only at its next send. Taking it off is immediate. Attaching a
 *     different assessment drops the copy the customer held, so a copy is always of the attached assessment.
 *   - freezePhotoAssessmentForEstimate: at every send with a real provider handoff, copy the assessment's customer
 *     report (nextSendReport: the builder its own report page uses) into the row, with that handoff's time. Between
 *     sends the copy never changes, so a later edit cannot alter a page the customer already holds. Fail-soft: it
 *     never throws, so it can never block or fail a send.
 *   - photoAssessmentDocBlock: the /data key `{ photoAssessment: { type, report } }`, or `{}` so a response with
 *     nothing to show stays byte-identical. The copy is shown while it belongs to the estimate's latest handoff and
 *     the estimate still has the customer and the home it had at that send. A verified staff preview shows what the
 *     next send would freeze, marked `preview: true`.
 *
 * The copy leaves out what belongs to the report's own page: its greeting (first_name, city), its price (pricing)
 * and the pest report's closing sentence (next_step, "request your quote below", which points at that page's form).
 * The estimate page greets the customer itself, and the estimate is the price and the next step.
 *
 * Not in the emailed PDF (plan sign-off, 2026-12-20): the block is empty on the document render pass.
 *
 * Not on a WDO inspection or pre-slab termite estimate either. That page is a compliance document (AGENTS.md: no AI
 * narrative on it), so the block is empty there for the customer and for a staff preview, as the walkthrough photos
 * are. The route makes that decision once (isRegulatedCertificateSurface) and passes it in as regulatedSurface.
 */

const db = require('../models/db');
const logger = require('./logger');
const featureGates = require('../config/feature-gates');
const { isUuid, parseJson, sameHome, copyIsCurrent } = require('./estimate-walkthrough-snapshot');

const TABLE = 'estimate_photo_assessment_links';
// The estimate page has its own greeting, its own price and its own next step.
const LEFT_OUT = ['first_name', 'city', 'pricing', 'next_step'];
// Knex puts bound values (addresses, ids) in err.message: log the code only.
const errCode = (err) => err?.code || 'error';
const timeMs = (v) => (v ? new Date(v).getTime() : NaN);
const sameId = (a, b) => Boolean(a) && Boolean(b) && String(a).toLowerCase() === String(b).toLowerCase();
const enabled = () => Boolean(featureGates.assessmentEstimatePageLive?.());
// Required at call time: the per-type config module loads the report routes, which must not load this one first.
const configFor = (type) => require('./photo-assessment-create').configFor(type);

// The street address recorded on the assessment, as one line. '' when it has none: an assessment staff create
// carries no address, and a city or a ZIP alone does not name a home.
function assessmentStreetAddress(assessment) {
  const address = parseJson(assessment.address_snapshot, null) || {};
  return address.line1 ? [address.line1, address.city, address.state, address.zip].filter(Boolean).join(', ') : '';
}

/**
 * Why this assessment may not go on this estimate, or null. The same customer on both rows, and the same home: an
 * address recorded on the assessment must be the estimate's (sameHome, the rule the estimate's walkthrough photos
 * use). An assessment with no recorded address stands on the customer match alone.
 */
function attachRefusal(assessment, estimate) {
  if (!assessment.customer_id) return 'Link this assessment to its customer first.';
  if (!estimate.customer_id) return 'This estimate is not tied to a customer yet. Send the assessment and the estimate separately.';
  if (!sameId(assessment.customer_id, estimate.customer_id)) {
    return 'This estimate belongs to a different customer. Send the assessment and the estimate separately.';
  }
  const street = assessmentStreetAddress(assessment);
  if (street && !sameHome(street, estimate.address)) {
    return 'This assessment was recorded for a different address than the estimate. Send them separately.';
  }
  return null;
}

async function attachToEstimate({ type, assessment, estimateId, actorId = null, knex = db }) {
  const estimate = isUuid(estimateId)
    ? await knex('estimates').where({ id: estimateId }).first('id', 'customer_id', 'address')
    : null;
  if (!estimate) return { status: 404, error: 'Estimate not found' };
  const refusal = attachRefusal(assessment, estimate);
  if (refusal) return { status: 409, error: refusal };
  const link = { assessment_type: type, assessment_id: assessment.id, attached_by: actorId, updated_at: knex.fn.now() };
  await knex.transaction(async (trx) => {
    // Another assessment's row goes with its copy; the same assessment keeps the copy the customer holds.
    await trx(TABLE).where({ estimate_id: estimate.id }).whereNot({ assessment_id: assessment.id }).del();
    await trx(TABLE).insert({ estimate_id: estimate.id, ...link }).onConflict('estimate_id').merge(link);
  });
  return { estimateId: estimate.id };
}

// Take the assessment off the estimate. Immediate: the customer page stops showing it with this delete.
async function detachFromEstimate({ assessmentId, estimateId, knex = db }) {
  if (!isUuid(estimateId)) return false;
  return (await knex(TABLE).where({ estimate_id: estimateId, assessment_id: assessmentId }).del()) > 0;
}

async function photoCountOf(config, assessmentId, knex) {
  const counted = await knex(config.photoTable).where({ [config.photoFk]: assessmentId }).count('id as count').first();
  const n = Number(counted && counted.count);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * What the estimate's next send would freeze: the assessment's customer report, built by the builder its own report
 * page uses, without LEFT_OUT. Null when the assessment is gone, has no customer report, or is no longer this
 * estimate's customer and home (attachRefusal, judged now).
 */
async function nextSendReport(link, estimate, knex) {
  const config = configFor(link.assessment_type);
  if (!config || !config.reportPath) return null;
  let query = knex(config.table).where({ id: link.assessment_id });
  if (config.scope) query = config.scope(query);
  const assessment = await query.first();
  if (!assessment || attachRefusal(assessment, estimate)) return null;
  const built = config.customerPreview(assessment, { photoCount: await photoCountOf(config, assessment.id, knex) });
  if (!built) return null;
  const report = { ...built };
  LEFT_OUT.forEach((key) => { delete report[key]; });
  return report;
}

/**
 * Freeze (or clear) the estimate's assessment copy for the send handed off at `deliveredAt` (the lastDeliveredAt that
 * send stamps on the estimate). Returns 'frozen', 'cleared', 'none' (nothing attached) or 'skipped' (switch off, a
 * storage error, or a later handoff already wrote the copy). Never throws.
 *
 * The write names the assessment it read, so a send racing a change of assessment cannot put one assessment's copy
 * on another's row, and only a copy that no later handoff wrote, so a send never undoes a later one.
 */
async function freezePhotoAssessmentForEstimate(estimate, { deliveredAt, knex = db } = {}) {
  if (!enabled() || !estimate?.id || !Number.isFinite(timeMs(deliveredAt))) return 'skipped';
  try {
    const link = await knex(TABLE).where({ estimate_id: estimate.id }).first();
    if (!link) return 'none';
    const at = new Date(deliveredAt).toISOString();
    const report = await nextSendReport(link, estimate, knex);
    const written = await knex(TABLE)
      .where({ estimate_id: estimate.id, assessment_id: link.assessment_id })
      .where((qb) => qb.whereNull('delivered_at').orWhere('delivered_at', '<=', at))
      .update({
        snapshot: report ? JSON.stringify(report) : null,
        // Who and where this copy is for: the page shows it only while the estimate still has both (copyServable).
        customer_id: estimate.customer_id || null,
        address: String(estimate.address || ''),
        delivered_at: at,
        frozen_at: knex.fn.now(),
      });
    if (!written) return 'skipped';
    return report ? 'frozen' : 'cleared';
  } catch (err) {
    logger.warn(`[estimate-photo-assessment] freeze skipped for estimate ${estimate.id}: ${errCode(err)}`);
    return 'skipped';
  }
}

// May the frozen copy be shown now: it belongs to the estimate's latest handoff (a later send could not replace or
// clear it otherwise), and the estimate still has the customer and the home it had at that send.
function copyServable(link, estimate) {
  if (!link.snapshot || !copyIsCurrent(link, estimate) || !sameId(link.customer_id, estimate.customer_id)) return false;
  return String(link.address || '') === String(estimate.address || '') || sameHome(link.address, estimate.address);
}

async function photoAssessmentDocBlock(estimate, { staffPreview = false, isPdfRenderPass = false, regulatedSurface = false, knex = db } = {}) {
  if (!enabled() || isPdfRenderPass || regulatedSurface === true || !estimate?.id) return {};
  try {
    const link = await knex(TABLE).where({ estimate_id: estimate.id }).first();
    if (!link) return {};
    const type = link.assessment_type;
    if (copyServable(link, estimate)) return { photoAssessment: { type, report: parseJson(link.snapshot) } };
    if (!staffPreview) return {};
    const report = await nextSendReport(link, estimate, knex);
    return report ? { photoAssessment: { type, report, preview: true } } : {};
  } catch (err) {
    logger.warn(`[estimate-photo-assessment] doc block skipped for estimate ${estimate.id}: ${errCode(err)}`);
    return {};
  }
}

module.exports = {
  TABLE, enabled, attachRefusal, attachToEstimate, detachFromEstimate,
  freezePhotoAssessmentForEstimate, photoAssessmentDocBlock,
};
