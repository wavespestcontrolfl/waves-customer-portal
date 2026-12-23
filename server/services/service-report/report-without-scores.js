'use strict';

/**
 * Customer reports carry no score, rating or score trend (owner 2026-12-22).
 *
 * Saved scores stay in the database and keep picking which findings a report shows. This
 * module is the way out: it blanks the numbers on the object a payload is built from and
 * takes sentences that quote a score out of the saved text (a 2026 AI summary or tip can say
 * "weed suppression is the lowest score at 58%").
 */

const { customerCopyViolations } = require('./technician-report-copy');

const METRIC = '(?:density|weed (?:suppression|control)|colou?r(?: health)?|fungus control|thatch(?: level)?|stress(?:\\s?(?:/|and|&)\\s?damage)?|(?:turf|lawn|plant|overall) (?:health|condition)|condition|overall)';
const MOVED = '(?:up|down|gain(?:s|ed)?|los(?:es|t)|improved|rose|fell|dropped|climbed|increased|decreased)';
const POINTS = '\\d{1,3}\\s?(?:points?|pts?)\\b';
const QUOTES_A_SCORE = new RegExp([
  '\\bscor(?:e|es|ed|ing)\\b',
  '\\b\\d{1,3}\\s?(?:/|out of)\\s?100\\b',
  // A metric beside its percent, in either order. "50% shade" and "20% off" are not scores.
  `\\b${METRIC}\\b[^.!?]{0,40}\\b\\d{1,3}\\s?%(?!\\s*(?:shade|sun|humidity|off)\\b)`,
  `\\b\\d{1,3}\\s?%[^.!?]{0,12}\\b${METRIC}\\b`,
  // A change in points ("up 17 points since your first assessment") or a rating. "5 points of entry" is neither.
  `\\b${MOVED}(?:\\s+(?:by|about|another|roughly))*\\s+[+-]?${POINTS}`,
  `(?<!\\d)[+-]${POINTS}`,
  '\\b(?:up|down) \\d{1,3} (?:from|since)\\b',
  // A metric given a bare number: "Lawn health is 80." and "Color: 72, holding". Not "Density is 10 plants a foot".
  `\\b${METRIC}(?:\\s+(?:is|was|at|of|now|still|reads|holds|stands)){0,3}\\s*:?\\s*\\d{2,3}(?=\\s*(?:[.,;!?)]|$|and\\b|up\\b|down\\b|from\\b|today\\b|now\\b))`,
  `\\b${POINTS}\\s+(?:higher|lower|better|worse|gain|drop|increase|decrease|improvement|since|from (?:last|your|the) )`,
  '\\bratings?\\b|\\brated\\b',
].join('|'), 'i');

// "St. Augustine" is one sentence, not two.
const SENTENCE_BREAK = /(?<=[.!?])(?<!\bSt\.)\s+/;

function withoutScoreSentences(text) {
  if (typeof text !== 'string' || !QUOTES_A_SCORE.test(text)) return text;
  const kept = text.split(SENTENCE_BREAK).filter((sentence) => !QUOTES_A_SCORE.test(sentence)).join(' ').trim();
  // A sentence taken out can have qualified the one before it ("safe once dry"): what is left passes the customer
  // copy screen on its own, or none of it shows.
  return customerCopyViolations(kept).length ? '' : kept;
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
