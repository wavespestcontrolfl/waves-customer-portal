'use strict';

// How far a review ask got. The live /rate/<token> flow (review-gate.js) records score / category / submitted_at, NOT the
// legacy rating / rated_at / redirected_to_google (those belong to the older review-public.js submitRating path), so BOTH
// families count. A bare 8-10 score TAP stores category='promoter' with no submitted_at and no Google redirect
// (review-gate.js /score): that draft must NOT count as rated, promoter or Google-directed, so the live-flow promoter is
// gated on submitted_at.
const ASK_STEPS_SQL = {
  sent: '(sms_sent_at IS NOT NULL OR sent_at IS NOT NULL)',
  opened: '(opened_at IS NOT NULL OR submitted_at IS NOT NULL OR rated_at IS NOT NULL)',
  rated: '(submitted_at IS NOT NULL OR rated_at IS NOT NULL)',
  reviewed: "(redirected_to_google = true OR (category = 'promoter' AND submitted_at IS NOT NULL))",
};

/**
 * Deduplicated 1:1 attribution of linked live Google reviews to the newest
 * prior sent review ask for that customer within 30 days (owner 2026-12-15
 * "fix coverage"), plus analytics response shaping for ReviewService.getOutreachAnalytics.
 */
async function loadAttributedGoogleReviews(database, since, { sentSql, askTouchSql }) {
  try {
    const result = await database.raw(
      `WITH eligible_asks AS (
         SELECT id, customer_id, location_id, template_key, channel,
                LEAST(sms_sent_at, sent_at) AS ask_sent_at
           FROM review_requests
          WHERE created_at >= ?
            AND customer_id IS NOT NULL
            AND ${sentSql}
            AND ${askTouchSql}
       )
       SELECT DISTINCT ON (gr.id)
              gr.id AS review_id,
              ea.location_id,
              ea.template_key,
              ea.channel
         FROM google_reviews gr
         JOIN eligible_asks ea
           ON ea.customer_id = gr.customer_id
          AND ea.ask_sent_at <= gr.review_created_at
          AND gr.review_created_at <= ea.ask_sent_at + INTERVAL '30 days'
        WHERE gr.customer_id IS NOT NULL
          AND gr.missing_since IS NULL
          AND COALESCE(gr.reviewer_name, '') != '_stats'
          AND gr.review_created_at IS NOT NULL
        ORDER BY gr.id, ea.ask_sent_at DESC, ea.id DESC`,
      [since],
    );
    return Array.isArray(result?.rows) ? result.rows : [];
  } catch {
    return [];
  }
}

function tallyAttributedGoogleReviews(rows) {
  const byLocation = new Map();
  const byTemplate = new Map();
  const byChannel = new Map();
  const bump = (map, key) => map.set(key, (map.get(key) || 0) + 1);
  for (const row of rows) {
    bump(byLocation, row.location_id ?? null);
    bump(byTemplate, row.template_key ?? null);
    bump(byChannel, row.channel ?? null);
  }
  return { total: rows.length, byLocation, byTemplate, byChannel };
}

function formatOutreachAnalytics({
  window,
  funnel,
  byLocation,
  byTemplate,
  byChannel,
  googleByLocation,
  velocity,
  attributed,
  activeSequences,
}) {
  const num = (v) => Number(v) || 0;
  const sent = num(funnel?.sent);
  const reviewed = num(funnel?.reviewed);
  const attributedGoogleReviews = attributed.total;
  return {
    window,
    funnel: {
      sent,
      opened: num(funnel?.opened),
      rated: num(funnel?.rated),
      promoters: num(funnel?.promoters),
      reviewed,
      attributedGoogleReviews,
      emailTouches: num(funnel?.email_touches),
      conversionRate: sent > 0 ? Math.round((reviewed / sent) * 100) : 0,
      attributedConversionRate: sent > 0 ? Math.round((attributedGoogleReviews / sent) * 1000) / 10 : 0,
      openRate: sent > 0 ? Math.round((num(funnel?.opened) / sent) * 100) : 0,
    },
    byLocation: byLocation.map((r) => ({
      locationId: r.location_id,
      sent: num(r.sent),
      reviewed: num(r.reviewed),
      googleReviews: attributed.byLocation.get(r.location_id ?? null) || 0,
    })),
    byTemplate: byTemplate.map((r) => ({
      templateKey: r.template_key || 'canonical',
      sent: num(r.sent),
      reviewed: num(r.reviewed),
      googleReviews: attributed.byTemplate.get(r.template_key ?? null) || 0,
    })),
    byChannel: byChannel.map((r) => ({
      channel: r.channel || 'sms',
      sent: num(r.sent),
      reviewed: num(r.reviewed),
      googleReviews: attributed.byChannel.get(r.channel ?? null) || 0,
    })),
    googleByLocation: googleByLocation.map((r) => ({
      locationId: r.location_id,
      reviews: num(r.reviews),
      avgRating: Number(r.avg_rating) || 0,
    })),
    velocity: velocity.map((r) => ({ week: r.week, reviews: num(r.reviews) })),
    activeSequences,
  };
}

module.exports = {
  ASK_STEPS_SQL,
  loadAttributedGoogleReviews,
  tallyAttributedGoogleReviews,
  formatOutreachAnalytics,
};
