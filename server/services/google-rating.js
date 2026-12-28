'use strict';

/**
 * Every office's Google reviews as one: how many, and the rating of all of them together, so an office with 200 reviews
 * counts for more than one with 10. `offices` are Google's own { totalReviews, rating }. No rating anywhere is null.
 */
function allOffices(offices) {
  const total = offices.reduce((all, office) => all + (office.totalReviews || 0), 0);
  const rated = offices.filter((office) => office.rating > 0 && office.totalReviews > 0);
  const reviews = rated.reduce((all, office) => all + office.totalReviews, 0);
  const stars = rated.reduce((all, office) => all + office.rating * office.totalReviews, 0);
  return { total, rating: reviews ? (stars / reviews).toFixed(1) : null };
}

module.exports = { allOffices };
