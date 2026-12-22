'use strict';

// The owner's "What to check in the field" lines (2026-12-21), by catalog entry.
// Staff only: customer readers use services/species-catalog.js, which never sees
// them. They live outside the entries so an entry's approval hash still matches.
// How to change one: docs/photo-id/species-catalog.md, "Staff field checks".

const LINES = require('../data/pest-id-field-checks.json');

const fieldChecksForSpecies = (slug) => LINES.filter((line) => line.slugs.includes(slug)).map((line) => line.check);

module.exports = { fieldChecksForSpecies };
