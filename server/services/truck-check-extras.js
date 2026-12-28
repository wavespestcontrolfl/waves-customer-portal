/**
 * What the truck check carries besides the tools (owner 2026-12-28): the truck's own parts (tires, lights, leaks, warning
 * lights) and the pictures of a problem. services/truck-kit.js records the check; this file reads and stores these two.
 *
 * A part's problem is a maintenance alert on the truck's own equipment row, one alert type per part.
 */
const PhotoService = require('./photos');
const logger = require('./logger');
const { assertPhotos, storePhotos, discardPhotos } = require('./staff-chat');

const TRUCK_PARTS = Object.freeze([
  { part: 'tires', label: 'Tires', alertType: 'truck_tires' },
  { part: 'lights', label: 'Lights', alertType: 'truck_lights' },
  { part: 'leaks', label: 'Leaks', alertType: 'truck_leaks' },
  { part: 'warning_lights', label: 'Warning lights', alertType: 'truck_warning_lights' },
]);
const PART_ALERT_TYPES = TRUCK_PARTS.map((row) => row.alertType);
const PART_STATES = ['ok', 'problem'];
const NOTE_MAX = 300;
const PHOTO_LINK_SECONDS = 60 * 60;

const cleanNote = (note) => (note == null ? '' : String(note).trim().slice(0, NOTE_MAX));

// Every part once, each ok or problem. Null when the check does not carry them (a page from before this), so a problem
// already reported stays open.
function readPartResults(raw, refuse) {
  if (raw == null) return null;
  const given = new Map((Array.isArray(raw) ? raw : []).map((entry) => [entry?.part, entry]));
  const complete = Array.isArray(raw) && raw.length === TRUCK_PARTS.length
    && TRUCK_PARTS.every(({ part }) => PART_STATES.includes(given.get(part)?.state));
  if (!complete) throw refuse('truck must give tires, lights, leaks and warning lights, each ok or problem');
  return TRUCK_PARTS.map((row) => ({ ...row, state: given.get(row.part).state, note: cleanNote(given.get(row.part).note) }));
}

// Stores the pictures of one check: Map of equipment id or part name -> files, to Map of the same -> [{ key, mimeType }].
// All of them or none.
async function storeCheckPhotos(technicianId, filesByLine) {
  for (const files of filesByLine.values()) assertPhotos(files);
  const stored = new Map();
  try {
    for (const [line, files] of filesByLine) stored.set(line, await storePhotos(technicianId, files));
  } catch (err) {
    await discardCheckPhotos(stored);
    throw err;
  }
  return stored;
}

const discardCheckPhotos = (stored) => discardPhotos([...stored.values()].flat());

// An alert's stored pictures as links that work for an hour. One that cannot be signed is left out, so the list still opens.
async function photoLinks(photos) {
  const links = await Promise.all((Array.isArray(photos) ? photos : []).map(async ({ key }) => {
    try {
      return { url: await PhotoService.getViewUrl(key, PHOTO_LINK_SECONDS) };
    } catch (err) {
      logger.error(`[truck-check] photo link failed: ${err.message}`);
      return null;
    }
  }));
  return links.filter(Boolean);
}

module.exports = { TRUCK_PARTS, PART_ALERT_TYPES, readPartResults, storeCheckPhotos, discardCheckPhotos, photoLinks };
