/**
 * The charts of the Requests page in Reviews, for one period of Eastern days. Read-only.
 * A review is a live one on one of our Google profiles. The steps and the texts count the asks made in the period: a
 * private check-in is not an ask.
 */
const db = require('../models/db');
const { WAVES_LOCATIONS } = require('../config/locations');
const { etDateString } = require('../utils/datetime-et');
const { chartWindow } = require('./chart-window');
const { ASK_STEPS_SQL } = require('./review-outreach-attribution');
const { ASK_TOUCH_SQL } = require('./review-outreach-templates');

const OFFICES = WAVES_LOCATIONS.map(({ id }) => id);

const liveReviews = (from, before) => db('google_reviews').where('reviewer_name', '!=', '_stats').whereNull('missing_since')
  .whereIn('location_id', OFFICES)
  .where('review_created_at', '>=', from).where('review_created_at', '<', before)
  .select('review_created_at', 'location_id');

const countOf = (step) => db.raw(`COUNT(*) FILTER (WHERE ${ASK_STEPS_SQL.sent} AND ${ASK_STEPS_SQL[step]})::int as ${step}`);
const asks = (from, before) => db('review_requests').where('created_at', '>=', from).where('created_at', '<', before)
  .whereRaw(ASK_TOUCH_SQL).whereRaw(ASK_STEPS_SQL.sent)
  .groupBy('template_key').select('template_key', ...['sent', 'opened', 'rated', 'reviewed'].map(countOf));

async function reviewCharts(period, now = new Date()) {
  const { unit, unfinished, buckets, from, before } = chartWindow(period, now);
  const [reviews, texts] = await Promise.all([liveReviews(from, before), asks(from, before)]);
  const landed = reviews.map((review) => etDateString(review.review_created_at));
  const all = (step) => texts.reduce((n, text) => n + text[step], 0);
  return {
    period, unit, unfinished,
    buckets: buckets.map((bucket) => ({ ...bucket, reviews: landed.filter((day) => day >= bucket.start && day <= bucket.end).length })),
    steps: { sent: all('sent'), opened: all('opened'), rated: all('rated'), reviewed: all('reviewed') },
    offices: WAVES_LOCATIONS.map(({ id, name }) => ({ id, name, reviews: reviews.filter((review) => review.location_id === id).length })),
    texts: texts.map((text) => ({ key: text.template_key, sent: text.sent, reviewed: text.reviewed })),
  };
}

module.exports = { asks, reviewCharts };
