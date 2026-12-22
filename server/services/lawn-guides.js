'use strict';

// The two lawn how-to guides in the technician Field Reference. The steps are a knowledge_base article at a fixed path, written
// and approved by the owner; until one exists the guide says so. The numbers are read live on every load from the spreader
// sheet and the sprayer calibrations, each marked field tested or not. Never write a dial number into the steps.
const db = require('../models/db');
const { applyTechnicianKbScope, technicianKnowledgeRow } = require('./knowledge/technician-categories');
const { spreaderCatalog } = require('./spreader-settings');
const { guidePhotos } = require('./pest-id-photos');

const GUIDES = [
  { id: 'using-the-spreader', path: 'guides/using-the-spreader', title: 'Using the spreader', photos: 'guide:spreader', numbers: spreaderNumbers },
  { id: 'spraying-a-lawn-evenly', path: 'guides/spraying-a-lawn-evenly', title: 'Spraying a lawn evenly', photos: 'guide:spray', numbers: sprayerNumbers },
];
const GUIDE_PATHS = GUIDES.map((guide) => guide.path);

// A dial number is only right on the spreader and at the walking width it was set for, so a row that differs from the sheet says so.
const ownSpreader = (row, sheet) => (row.spreaderModel !== sheet.spreaderModel || row.swathFt !== sheet.swathFt
  ? `Only for the ${row.spreaderModel}. Walk ${row.swathFt} ft apart.` : null);

function spreaderNumbers() {
  const sheet = spreaderCatalog();
  return {
    heading: `Dial numbers: ${sheet.spreaderModel || sheet.spreader}`,
    rows: sheet.rows.map((row) => ({
      label: row.productMatch, value: row.settingLabel, detail: `${row.lbPer1000} lb per 1,000 sq ft`,
      basis: row.basisLabel, cautions: [ownSpreader(row, sheet), row.note].filter(Boolean),
    })),
    notes: [`Walk ${sheet.swathFt} ft apart unless a row says otherwise.`, sheet.firstUseRule, sheet.handheldRule].filter(Boolean),
  };
}

// A test past its date is no longer a tested number.
const sprayerBasis = (row, now) => {
  if (row.calibration_status !== 'field_verified') return 'Estimate';
  return row.expires_at && new Date(row.expires_at) < now ? 'Test out of date' : 'Field tested';
};

async function sprayerNumbers() {
  const now = new Date();
  const rows = await db('equipment_calibrations as c').join('equipment_systems as s', 's.id', 'c.equipment_system_id')
    .where({ 'c.active': true, 's.active': true }).whereNotNull('c.carrier_gal_per_1000').orderBy('s.name')
    .select('s.name', 'c.carrier_gal_per_1000', 'c.calibration_status', 'c.expires_at');
  return {
    heading: 'Water per 1,000 sq ft',
    rows: rows.map((row) => ({ label: row.name, value: `${Number(row.carrier_gal_per_1000)} gal`, detail: null, basis: sprayerBasis(row, now), cautions: [] })),
    notes: [],
  };
}

async function loadLawnGuides() {
  const articles = (await applyTechnicianKbScope(db('knowledge_base')).whereIn('path', GUIDE_PATHS)
    .select('path', 'title', 'content', 'visible_to_techs', 'status', 'active')).map(technicianKnowledgeRow).filter(Boolean);
  return Promise.all(GUIDES.map(async ({ id, path, title, photos, numbers }) => {
    const article = articles.find((row) => row.path === path);
    return { id, title: article?.title || title, category: 'Lawn', content: article?.content || null, numbers: await numbers(), photos: await guidePhotos(photos) };
  }));
}

module.exports = { GUIDE_PATHS, loadLawnGuides };
