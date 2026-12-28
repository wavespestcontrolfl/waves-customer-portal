'use strict';

// What a Diagnose read checks before it is paid for, and how it says a product label or a gate code (diagnose-read.js).
const { validateSnapImage, normalizeSnapResult, attachJugGuardIfNeeded } = require('./tech-snap-id');

const MAX_PHOTOS = 5;
const LINES = new Set(['lawn', 'tree_shrub', 'pest', 'termite', 'rodent', 'mosquito']);
const GRASSES = ['st_augustine', 'bermuda', 'zoysia', 'bahia', 'mixed', 'unknown'];

const textOf = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max).trim() : '');

// A label or a code is Identify's own answer, with its check of the label.
function textResult(json, line, grassType) {
  const name = textOf(json.text_name, 120) || (json.shows === 'label' ? 'Product label' : 'Gate code');
  const result = normalizeSnapResult({ category: json.shows, name, confidence: 'medium', extractedText: json.text }, json.shows);
  attachJugGuardIfNeeded(result, json.shows, line, grassType);
  return result;
}

const lineError = (line) => (line && !LINES.has(line) ? 'Unsupported service.' : null);

function checkRequest(images, line) {
  if (!Array.isArray(images) || !images.length) return { error: 'Add a photo.' };
  if (images.length > MAX_PHOTOS) return { error: `Only ${MAX_PHOTOS} photos at a time.` };
  if (lineError(line)) return { error: lineError(line) };
  const checked = images.map(validateSnapImage);
  const bad = checked.find(({ ok }) => !ok);
  return bad ? { error: bad.error } : { photos: checked.map(({ image }, i) => ({ data: image.data, mimeType: image.mediaType, label: `Photo ${i + 1}` })) };
}

module.exports = { GRASSES, checkRequest, lineError, textOf, textResult };
