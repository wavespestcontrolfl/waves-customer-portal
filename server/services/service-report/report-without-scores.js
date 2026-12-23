'use strict';

/**
 * Customer reports carry no score, rating or score trend (owner 2026-12-22).
 *
 * Saved scores stay in the database and keep picking which findings a report shows. This
 * module is the way out: it blanks the numbers on the object a payload is built from and
 * takes sentences that quote a score out of the saved text (a 2026 AI summary or tip can say
 * "weed suppression is the lowest score at 58%").
 */

const METRIC = '(?:density|weed (?:suppression|control)|colou?r(?: health)?|fungus control|thatch(?: level)?|stress(?:\\s?(?:/|and|&)\\s?damage)?|turf health|lawn health|plant health)';
const QUOTES_A_SCORE = new RegExp([
  '\\bscor(?:e|es|ed|ing)\\b',
  '\\b\\d{1,3}\\s?(?:/|out of)\\s?100\\b',
  // A metric beside its percent, in either order. "50% shade" and "20% off" are not scores.
  `\\b${METRIC}\\b[^.!?]{0,40}\\b\\d{1,3}\\s?%`,
  `\\b\\d{1,3}\\s?%[^.!?]{0,12}\\b${METRIC}\\b`,
].join('|'), 'i');

// "St. Augustine" is one sentence, not two.
const SENTENCE_BREAK = /(?<=[.!?])(?<!\bSt\.)\s+/;

function withoutScoreSentences(text) {
  if (typeof text !== 'string' || !QUOTES_A_SCORE.test(text)) return text;
  return text.split(SENTENCE_BREAK).filter((sentence) => !QUOTES_A_SCORE.test(sentence)).join(' ').trim();
}

// The same over a saved JSON value (recommendations): strings are cleaned, emptied list
// entries go, the shape is kept.
function withoutScoreText(value) {
  if (typeof value === 'string') return withoutScoreSentences(value);
  if (Array.isArray(value)) return value.map(withoutScoreText).filter((item) => item !== '');
  if (!value || Object.prototype.toString.call(value) !== '[object Object]') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutScoreText(item)]));
}

const LAWN_SCORE_FIELDS = ['overallScore', 'turfDensity', 'weedSuppression', 'colorHealth', 'stressDamage', 'fungusControl', 'thatchScore'];

/**
 * The numbers: last step before a lawn assessment joins the report payload, in place. `scores` stays an
 * object, because readers take its presence to mean the visit has an assessment.
 */
function dropLawnScores(lawnAssessment) {
  if (!lawnAssessment) return;
  for (const field of LAWN_SCORE_FIELDS) if (field in lawnAssessment.scores) lawnAssessment.scores[field] = null;
  delete lawnAssessment.trend;
}

module.exports = { withoutScoreSentences, withoutScoreText, dropLawnScores };
