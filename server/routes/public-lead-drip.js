'use strict';

/**
 * Public "Already handled / close my file" confirmation page for new_lead drip emails
 * (owner 2026-11-29 /grill-me Decision 7/8; 100% DARK behind GATE_NEW_LEAD_DRIP_EXTENDED).
 *
 * Mounted at /api/public/lead-drip.
 * - GET /close/:token is strictly READ-ONLY so corporate mail scanners can never mutate state.
 * - POST /close/:token atomically cancels the active new_lead enrollment, marks an open lead
 *   row lost ('already_handled'), resolves any open hot-click rows, and logs one lead activity.
 * - preParserGuard mounts ahead of the global /api limiter and body parsers in server/index.js
 *   so while dark the route answers a uniform 404 with no-store/noindex headers.
 */

const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const db = require('../models/db');
const logger = require('../services/logger');
const { newLeadDripExtendedLive } = require('../config/feature-gates');
const { verifyLeadDripCloseToken } = require('../utils/lead-drip-close-token');
const { OPEN_LEAD_STATUSES } = require('../services/lead-statuses');
const { escapeHtml, renderConfirmPage } = require('./public-newsletter');
const { WAVES_SUPPORT_PHONE_DISPLAY, WAVES_SUPPORT_PHONE_TEL } = require('../constants/business');

const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: require('../middleware/rate-limit-key').unauthenticatedAuthLimitKey,
  message: { error: 'Too many requests. Try again in a minute.' },
});

function privacyHeaders(_req, res, next) {
  res.set({
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex',
    'Referrer-Policy': 'no-referrer',
  });
  next();
}

const isFormSubmission = (req) => !!(req.is('application/x-www-form-urlencoded') || req.is('multipart/form-data'));
const htmlPage = (res, status, heading, bodyHtml) => res.status(status).type('html').send(renderConfirmPage(heading, bodyHtml));

function notAvailable(req, res) {
  if (req.method === 'POST' && !isFormSubmission(req)) {
    return res.status(404).json({ success: false, state: 'expired' });
  }
  return htmlPage(
    res,
    404,
    'This link has expired',
    `<p style="margin-bottom:0">Need anything from Waves Pest Control? Call us any time at <a href="${WAVES_SUPPORT_PHONE_TEL}">${WAVES_SUPPORT_PHONE_DISPLAY}</a>.</p>`,
  );
}

function preParserGuard(req, res, next) {
  privacyHeaders(req, res, () => (newLeadDripExtendedLive() ? next() : notAvailable(req, res)));
}

router.use(preParserGuard);
router.use(limiter);

function parseMeta(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) || {}; } catch { return {}; }
  }
  return {};
}

async function loadState(leadId, enrollmentId) {
  const [enrollment, lead] = await Promise.all([
    db('automation_enrollments')
      .where({ id: enrollmentId, template_key: 'new_lead' })
      .first('id', 'status', 'metadata'),
    db('leads')
      .where({ id: leadId })
      .whereNull('deleted_at')
      .first('id', 'status', 'lost_reason', 'converted_at'),
  ]);
  if (!enrollment) return null;
  const meta = parseMeta(enrollment.metadata);
  if (String(meta.lead_id || '') !== String(leadId)) return null;
  return { enrollment, lead, meta };
}

// GET /api/public/lead-drip/close/:token — read-only confirmation screen.
router.get('/close/:token', async (req, res) => {
  try {
    const parsed = verifyLeadDripCloseToken(req.params.token);
    if (!parsed) return notAvailable(req, res);
    const state = await loadState(parsed.leadId, parsed.enrollmentId);
    if (!state) return notAvailable(req, res);

    const enrollmentActive = state.enrollment.status === 'active';
    const leadOpen = Boolean(
      state.lead && !state.lead.converted_at && OPEN_LEAD_STATUSES.includes(state.lead.status),
    );
    const alreadyClosed = Boolean(state.meta.closed_file_at)
      || state.lead?.lost_reason === 'already_handled'
      || (!enrollmentActive && !leadOpen);
    if (alreadyClosed) {
      return htmlPage(
        res,
        200,
        'Your file is already closed',
        `<p style="margin-bottom:0">We will not send any more follow-up emails for this request. If you ever need help later, call us at <a href="${WAVES_SUPPORT_PHONE_TEL}">${WAVES_SUPPORT_PHONE_DISPLAY}</a>.</p>`,
      );
    }

    return htmlPage(
      res,
      200,
      'Close your Waves request?',
      `<p>Already took care of things, or decided to hold off? Tap below and we will close your request and stop sending follow-up emails.</p>
       <form method="POST" action="/api/public/lead-drip/close/${escapeHtml(req.params.token)}">
         <button type="submit" class="btn">Yes, close my file</button>
       </form>
       <p style="margin-bottom:0;font-size:14px;color:#4F5B70;">Changed your mind? Just close this tab or call <a href="${WAVES_SUPPORT_PHONE_TEL}">${WAVES_SUPPORT_PHONE_DISPLAY}</a>.</p>`,
    );
  } catch (err) {
    logger.error(`[public-lead-drip] GET close failed: ${(err && (err.code || err.name)) || 'error'}`);
    return htmlPage(res, 500, 'Something went wrong', '<p style="margin-bottom:0">Please try again in a minute.</p>');
  }
});

// POST /api/public/lead-drip/close/:token — deliberate confirmation write.
router.post('/close/:token', async (req, res) => {
  try {
    const parsed = verifyLeadDripCloseToken(req.params.token);
    if (!parsed) return notAvailable(req, res);
    const state = await loadState(parsed.leadId, parsed.enrollmentId);
    if (!state) return notAvailable(req, res);

    const now = new Date();
    const closeMeta = {
      cancel_reason: 'lead_closed_file',
      closed_file_at: now.toISOString(),
    };

    await db.transaction(async (trx) => {
      const cancelled = await trx('automation_enrollments')
        .where({ id: parsed.enrollmentId, template_key: 'new_lead', status: 'active' })
        .update({
          status: 'cancelled',
          next_send_at: null,
          completed_at: now,
          metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(closeMeta)]),
          updated_at: now,
        });
      if (!cancelled) {
        await trx('automation_enrollments')
          .where({ id: parsed.enrollmentId, template_key: 'new_lead' })
          .update({
            metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ closed_file_at: now.toISOString() })]),
            updated_at: now,
          });
      }

      const leadUpdated = await trx('leads')
        .where({ id: parsed.leadId })
        .whereNull('deleted_at')
        .whereNull('converted_at')
        .whereIn('status', OPEN_LEAD_STATUSES)
        .update({
          status: 'lost',
          lost_reason: 'already_handled',
          updated_at: now,
        });

      if (leadUpdated > 0) {
        await trx('lead_activities').insert({
          lead_id: parsed.leadId,
          activity_type: 'note',
          description: 'Lead closed their file from the follow-up email link (already handled).',
          performed_by: 'lead_self_serve',
          metadata: JSON.stringify({ source: 'public_lead_drip_close', enrollment_id: parsed.enrollmentId }),
          created_at: now,
        });
      }

      await trx('new_lead_drip_hot_clicks')
        .where((q) => q.where({ enrollment_id: parsed.enrollmentId }).orWhere({ lead_id: parsed.leadId }))
        .whereNull('resolved_at')
        .update({
          resolved_at: now,
          resolved_reason: 'lead_closed_file',
          updated_at: now,
        });
    });

    if (!isFormSubmission(req)) {
      return res.status(200).json({ success: true, closed: true });
    }
    return htmlPage(
      res,
      200,
      'All set — your file is closed',
      `<p style="margin-bottom:0">Thanks for letting us know. We stopped all follow-up emails for this request, and you can reach Waves Pest Control any time at <a href="${WAVES_SUPPORT_PHONE_TEL}">${WAVES_SUPPORT_PHONE_DISPLAY}</a>.</p>`,
    );
  } catch (err) {
    logger.error(`[public-lead-drip] POST close failed: ${(err && (err.code || err.name)) || 'error'}`);
    if (!isFormSubmission(req)) return res.status(500).json({ success: false, error: 'close_failed' });
    return htmlPage(res, 500, 'Something went wrong', '<p style="margin-bottom:0">Please try again in a minute.</p>');
  }
});

module.exports = router;
module.exports.preParserGuard = preParserGuard;
