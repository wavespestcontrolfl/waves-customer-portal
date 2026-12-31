// New county photos: once a week, read each county's own public list of aerial photo sets and ring one bell when it has
// a year newer than the one quotes use (owner 2026-12-30: "the newest satellite version on a regular basis"). Free lists,
// no AI. Runs beside the Monday permit sync (scheduler.js); it adds no cron. The new set is put in by hand, in
// COUNTY_IMAGERY, after someone has looked at it; that also ends the check for that year.
const logger = require('./logger');
const { runExclusive } = require('../utils/cron-lock');
const { COUNTY_IMAGERY } = require('./roof-imagery-geometry');

const TIMEOUT_MS = 20000;
// A bell falls off after 3 days (admin-alert-retention.js), so it rings again every fourth Monday until the set is in.
const RING_AGAIN_MS = 27 * 24 * 60 * 60 * 1000;
// `year` reads a finished set's name. Drafts, storm flights and infrared sets do not match.
const LISTS = [
  { county: 'manatee', name: 'Manatee', url: 'https://www.mymanatee.org/gisimg/rest/services?f=json', year: /^(20\d\d)$/ },
  { county: 'sarasota', name: 'Sarasota', url: 'https://ags3.scgov.net/agsimg/rest/services/Imagery2020s?f=json', year: /\/SC(20\d\d)$/ },
  { county: 'charlotte', name: 'Charlotte', url: 'https://agis.charlottecountyfl.gov/arcgis/rest/services/Aerials?f=json', year: /\/Aerials(20\d\d)$/ },
];

async function newestYear({ url, year }, fetchImpl) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { folders = [], services = [] } = await response.json();
  const years = [...folders, ...services.map((s) => s.name)].map((name) => Number(year.exec(name)?.[1])).filter(Boolean);
  // A list without even the set we use has moved or been renamed, so it cannot say there is nothing new.
  if (!years.length) throw new Error('no photo sets listed');
  return Math.max(...years);
}

async function checkCounty(list, fetchImpl) {
  const newest = await newestYear(list, fetchImpl);
  const ours = COUNTY_IMAGERY[list.county].year;
  if (newest <= ours) return null;
  const alert = await require('./admin-alert-compose').raiseAdminAlert('agents', {
    area: 'System',
    action: `add ${list.name} County's ${newest} photos`,
    why: `Quotes still show the ${ours} ones, so ask Claude to add the new set`,
    severity: 'needs-you',
    link: '/admin/pipeline?tab=new',
    subject: { type: 'check', id: `county-photos-${list.county}` },
    doneWhen: 'county_photos_added',
    who: 'either',
  }, { bell: true, dedupeKey: `county-photos:${list.county}:${newest}`, dedupeWindowMs: RING_AGAIN_MS });
  if (!alert || (alert.id == null && !alert.suppressed)) throw new Error('the bell was not saved');
  return { county: list.county, year: newest };
}

/** A county that does not answer fails the run after the others are checked, so it shows as a failing job, not as no news. */
async function runCountyPhotoCheck({ fetchImpl = fetch } = {}) {
  const results = await Promise.allSettled(LISTS.map((list) => checkCounty(list, fetchImpl)));
  const failed = results.flatMap((r, i) => (r.status === 'rejected' ? [`${LISTS[i].name} (${r.reason.message})`] : []));
  if (failed.length) throw new Error(`county photo lists not read: ${failed.join(', ')}`);
  return { found: results.map((r) => r.value).filter(Boolean) };
}

// Its own job beside the permit sync: neither waits on the other's lease or fails with it.
const weeklyTick = () => runExclusive('county-photo-check', () => runCountyPhotoCheck())
  .catch((e) => logger.error(`[county-photos] weekly check failed: ${e.message}`));

module.exports = { runCountyPhotoCheck, weeklyTick };
