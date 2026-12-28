'use strict';

// Pictures for the staff Pest ID list (owner 2026-12-21). Staff only: customer
// readers use services/species-catalog.js, which never sees these records.
// They live outside the catalog entries so an entry's approval hash still
// matches after a picture is added or removed.
// How to add one: docs/photo-id/species-catalog.md, "Staff pictures".

const path = require('path');
const RECORDS = require('../data/pest-id-photos/photos.json');

const PHOTO_DIR = path.join(__dirname, '..', 'data', 'pest-id-photos');

// The only licenses a picture may carry. Anything else ("PERMISSION NEEDED",
// noncommercial, blank) is refused.
const LICENSES = Object.freeze({
  'cc0-1.0': { label: 'CC0 1.0', url: 'https://creativecommons.org/publicdomain/zero/1.0/' },
  'cc-by-2.0': { label: 'CC BY 2.0', url: 'https://creativecommons.org/licenses/by/2.0/' },
  'cc-by-sa-2.0': { label: 'CC BY-SA 2.0', url: 'https://creativecommons.org/licenses/by-sa/2.0/' },
  'cc-by-3.0-us': { label: 'CC BY 3.0 US', url: 'https://creativecommons.org/licenses/by/3.0/us/' },
  'cc-by-sa-3.0': { label: 'CC BY-SA 3.0', url: 'https://creativecommons.org/licenses/by-sa/3.0/' },
  'cc-by-4.0': { label: 'CC BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0/' },
  'cc-by-sa-4.0': { label: 'CC BY-SA 4.0', url: 'https://creativecommons.org/licenses/by-sa/4.0/' },
  'pd-csiro': { label: 'Public domain', url: 'https://commons.wikimedia.org/wiki/Template:PD-CSIRO/en' },
});

function photoProblems(record) {
  const problems = [];
  if (!/^[a-z0-9-]+$/.test(record?.id || '')) problems.push('id');
  // An AI picture (owner 2026-12-26) has no photographer or license to name, and may not claim one.
  // Neither does a photo from a yard we service (ourPhoto, owner 2026-12-28): its caption says so.
  if (record?.aiMade || record?.ourPhoto) return problems.concat(['author', 'license', 'source'].filter((field) => record[field]));
  if (!String(record?.author || '').trim()) problems.push('author');
  if (!Object.hasOwn(LICENSES, record?.license || '')) problems.push('license');
  if (!/^https:\/\/\S+$/.test(record?.source || '')) problems.push('source');
  return problems;
}

// A picture without full credit is left out, never shown uncredited.
const PHOTOS = RECORDS.filter((record) => photoProblems(record).length === 0);
const PHOTO_IDS = new Set(PHOTOS.map((photo) => photo.id));

function photosForSpecies(slug) {
  return PHOTOS.filter((photo) => photo.slug === slug).map((photo) => (photo.aiMade || photo.ourPhoto ? {
    id: photo.id,
    caption: photo.caption,
    closeRelative: null,
    ...(photo.aiMade ? { aiMade: true } : { ourPhoto: true }),
    width: photo.width,
    height: photo.height,
  } : {
    id: photo.id,
    caption: photo.caption,
    closeRelative: photo.closeRelative || null,
    author: photo.author,
    license: LICENSES[photo.license].label,
    licenseUrl: LICENSES[photo.license].url,
    source: photo.source,
    width: photo.width,
    height: photo.height,
  }));
}

// The file for a known picture id, or null. Ids come from the record set, so
// a request can never name another file.
function photoFile(id, { small = false } = {}) {
  return PHOTO_IDS.has(id) ? path.join(PHOTO_DIR, `${id}${small ? '-sm' : ''}.webp`) : null;
}

module.exports = { photoFile, photoProblems, photosForSpecies };
