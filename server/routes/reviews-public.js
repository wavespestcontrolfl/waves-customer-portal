const express = require('express');
const router = express.Router();
const db = require('../models/db');

// GET /api/reviews/featured — public, no auth
router.get('/featured', async (req, res, next) => {
  try {
    const { location, limit } = req.query;
    const clampedLimit = Math.min(Math.max(parseInt(limit, 10) || 6, 1), 24);

    let query = db('google_reviews')
      .where('star_rating', '>=', 4)
      .whereNotNull('review_text')
      // Exclude the Places aggregate pseudo-rows the stats sync upserts
      // (reviewer_name='_stats', review_text='{"rating":...}') — they carry a
      // 5-star rating and a fresh synced review_created_at, so without this
      // they sort to the top and render raw JSON as the first "review".
      .whereRaw("coalesce(reviewer_name, '') <> '_stats'")
      // A review Google removed/filtered must not keep appearing as a
      // current testimonial (the row is retained for admin evidence only).
      .whereNull('missing_since')
      .orderBy('review_created_at', 'desc');

    if (location) {
      // Prioritize the requested location, then fill from others
      const locReviews = await query.clone().where('location_id', location).limit(clampedLimit);
      if (locReviews.length < clampedLimit) {
        const otherReviews = await query.clone().whereNot('location_id', location)
          .limit(clampedLimit - locReviews.length);
        const all = [...locReviews, ...otherReviews];
        return res.json(formatFeatured(all));
      }
      return res.json(formatFeatured(locReviews));
    }

    const reviews = await query.limit(clampedLimit);
    res.json(formatFeatured(reviews));
  } catch (err) { next(err); }
});

function formatFeatured(reviews) {
  return {
    reviews: reviews.map(r => ({
      reviewerName: sanitizeName(r.reviewer_name),
      starRating: r.star_rating,
      text: r.review_text,
      date: r.review_created_at,
      location: r.location_id?.replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase()),
    })),
    aggregate: {
      averageRating: reviews.length > 0 ? (reviews.reduce((s, r) => s + r.star_rating, 0) / reviews.length).toFixed(1) : '0',
      totalCount: reviews.length,
    },
  };
}

function sanitizeName(name) {
  if (!name) return 'Customer';
  const parts = name.trim().split(' ');
  if (parts.length >= 2) return `${parts[0]} ${parts[parts.length - 1][0]}.`;
  return parts[0];
}

module.exports = router;
