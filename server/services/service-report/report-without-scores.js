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

// Says so by itself, whatever it is about: a score or rating word, "72 out of 100", any count of points ("up 17
// points", "a 10-point improvement"), "up 5 from last visit". "5 points of entry" and "3 points along the drive" are places.
const SCORE_TALK = new RegExp([
  '\\bscor(?:e|es|ed|ing)\\b|\\bratings?\\b|\\brated\\b',
  '\\b\\d{1,3}\\s?(?:/|out of)\\s?100?\\b',
  '\\d[\\s\\u2010-\\u2013-]?(?:points?|pts?)\\b(?!\\s+(?:of entry|along|around|near)\\b)',
  '\\b(?:up|down) \\d{1,3} (?:from|since)\\b',
].join('|'), 'i');
// A sentence about one of the things we scored may keep a number only when it is a plain quantity: a time, a size, a
// temperature, a date, a share of shade, a fertilizer grade. Any other number there reads as a score, so it goes.
const SCORED_THING = /\b(?:density|fullness|vigor|weed (?:suppression|control)|colou?r|fungus control|thatch|stress|(?:turf|lawn|plant) health|condition|overall)\b/i;
const NUMBER = '\\d+(?:[.,/]\\d+)?';
const PLAIN_QUANTITY = new RegExp([
  '\\b\\d{1,2}-\\d{1,2}-\\d{1,2}\\b',
  '\\b(?:jan|feb|mar|apr|may|june?|july?|aug|sept?|oct|nov|dec)[a-z]*\\.? \\d{1,2}(?:, \\d{4})?\\b',
  `${NUMBER}(?:\\s?(?:-|–|to|or)\\s?${NUMBER})?\\s?(?:["″°]|%\\s(?:shade|sun|humidity)\\b|(?:-\\s?)?(?:degrees?|minutes?|hours?|days?|weeks?|months?|years?|inch(?:es)?|in\\.|feet|foot|ft|yards?|square|sq|pounds?|lbs?|ounces?|oz|gallons?|times?|visits?|applications?|treatments?|plants?|spots?|areas?|am|pm|a\\.m|p\\.m)\\b)`,
].join('|'), 'gi');

// A score said without a number: a letter grade, stars, "four out of five", top marks (Ask Waves answers).
// "4 out of 5 plants" is a count.
const GRADE_TALK = /(?<!-)\bgrad(?:e|es|ed)\b|\b(?:\d|one|two|three|four|five|half|gold)(?:-|\s)stars?\b|\bstar rat(?:ed|ings?)\b|\b(?:top|high|full|good|low|passing) marks\b|\bout of (?:five|ten|a hundred|one hundred|5|10)\b(?!\s+(?:\w+\s+)?(?:plants?|shrubs?|trees?|palms?|hedges?|beds?|areas?|zones?|stations?|spots?|visits?)\b)|\b\d{1,3}\s?\/\s?(?:5|10)\b/i;
const LETTER_GRADE = /\b(?:[Aa]n?|gets?|got|earn(?:s|ed)?|deserves?|is|at) (?:solid |strong |clear )?[ABCDF](?:[+-]|[- ](?:plus|minus))?(?![\w'’-])|\b[ABCDF](?:\+|[- ](?:plus|minus)\b)/;
const statesARating = (text) => SCORE_TALK.test(text) || GRADE_TALK.test(text) || LETTER_GRADE.test(text);

const quotesAScore = (sentence) => SCORE_TALK.test(sentence)
  || (SCORED_THING.test(sentence) && /\d/.test(sentence.replace(PLAIN_QUANTITY, '')));

// "St. Augustine" is one sentence, not two.
const SENTENCE_BREAK = /(?<=[.!?])(?<!\bSt\.)\s+/;

function withoutScoreSentences(text) {
  if (typeof text !== 'string') return text;
  const sentences = text.split(SENTENCE_BREAK);
  if (!sentences.some(quotesAScore)) return text;
  const kept = sentences.filter((sentence) => !quotesAScore(sentence)).join(' ').trim();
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

// For a photo read's paragraph, which prints whole or not at all: a rating said either way, with a number or
// without, and a labelled verdict ("Plant health: B", "Overall condition: Excellent", "Pest activity: 80%").
const LABELLED_VERDICT = /\b(?:health|condition|activity|fullness|vigor|overall)\s*[:=]\s*(?:[a-f]\b|\d|excellent|good|fair|poor)/i;
const ratesAnything = (text) => statesARating(text) || LABELLED_VERDICT.test(text) || String(text).split(SENTENCE_BREAK).some(quotesAScore);

module.exports = { ratesAnything, statesARating, withoutScoreSentences, withoutScoreText, dropLawnScores };
