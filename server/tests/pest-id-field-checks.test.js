'use strict';

const fs = require('fs');
const path = require('path');
const catalog = require('../services/species-catalog');
const lines = require('../data/pest-id-field-checks.json');
const { fieldChecksForSpecies } = require('../services/species-field-checks');

const SERVER = path.join(__dirname, '..');

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (['node_modules', 'tests', 'data'].includes(entry.name)) return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

describe('staff field checks', () => {
  test('every line is on real entries, once each, with no price, share or case count', () => {
    for (const line of lines) {
      expect(Object.keys(line)).toEqual(['issue', 'slugs', 'check']);
      expect(line.slugs.length).toBeGreaterThan(0);
      expect(line.slugs.filter((slug) => !catalog.getEntry(slug))).toEqual([]);
      expect(line.check).toMatch(/\.$/);
      expect(line.check).not.toMatch(/[$%]|\d|\bcases?\b.*\bcount/i);
    }
    const all = lines.flatMap((line) => line.slugs);
    expect(new Set(all).size).toBe(all.length);
  });

  test('an entry gets its own line, and an entry with none gets an empty list', () => {
    expect(fieldChecksForSpecies('mole-cricket')).toEqual(['Check tunnels and loosened soil, especially in bahiagrass and bermudagrass.']);
    expect(fieldChecksForSpecies('ghost-ant')).toEqual([]);
    // Owner 2026-10-22 and 2026-12-22: looking for live bugs never replaces the can count.
    expect(fieldChecksForSpecies('chinch-bug')).toEqual([expect.stringMatching(/look for live bugs.*Then do the can count before treating\.$/)]);
  });

  test('only the staff entry, the staff assistant and the staff picture cards read them, and the catalog entries never carry them', () => {
    const readers = sourceFiles(SERVER).filter((f) => /species-field-checks|pest-id-field-checks/.test(fs.readFileSync(f, 'utf8')));
    expect(readers.map((f) => path.relative(SERVER, f)).sort()).toEqual([
      'services/pest-id-photos.js', 'services/species-field-checks.js', 'services/species-staff-entry.js', 'services/species-staff-search.js',
    ]);
    // The staff entry carries them too: the Pest ID list, a stop's screen, and the staff tree & shrub card and lawn sheet, which send only the pictures.
    const entries = sourceFiles(SERVER).filter((f) => /species-staff-entry'/.test(fs.readFileSync(f, 'utf8')));
    expect(entries.map((f) => path.relative(SERVER, f)).sort()).toEqual(['routes/tech-knowledge.js', 'services/diagnose-answers.js', 'services/diagnose-read.js', 'services/lawn-target-photos.js', 'services/stop-reference.js', 'services/tree-shrub-card.js']);
    // The Diagnose answers name problems by the staff entry: the owner's list, a staff read of a photo, and the
    // staff route that checks a pick again (it sends product ids only).
    const answers = sourceFiles(SERVER).filter((f) => /\/diagnose-answers'/.test(fs.readFileSync(f, 'utf8')));
    expect(answers.map((f) => path.relative(SERVER, f)).sort()).toEqual(['routes/admin-protocols.js', 'routes/tech-snap-id.js', 'services/diagnose-read.js']);
    // What was diagnosed on a visit shows on two staff screens (owner 2026-12-28): the Brief's past visits and the customer's page.
    const photoReads = sourceFiles(SERVER).filter((f) => /\/diagnose-reads?'/.test(fs.readFileSync(f, 'utf8')));
    expect(photoReads.map((f) => path.relative(SERVER, f)).sort()).toEqual(['routes/admin-protocols.js', 'routes/tech-snap-id.js', 'services/customers/load-customer-360.js', 'services/previsit-brief.js', 'services/scheduler.js']);
    // The picture cards carry them, so only signed-in staff routes may use the cards.
    const cards = sourceFiles(SERVER).filter((f) => /services\/pest-id-photos'|'\.\/pest-id-photos'/.test(fs.readFileSync(f, 'utf8')));
    expect(cards.map((f) => path.relative(SERVER, f)).sort()).toEqual(['routes/admin-protocols.js', 'routes/tech-knowledge.js', 'services/lawn-guides.js']);
    const guides = sourceFiles(SERVER).filter((f) => /lawn-guides'/.test(fs.readFileSync(f, 'utf8')));
    expect(guides.map((f) => path.relative(SERVER, f))).toEqual(['routes/tech-knowledge.js']);
    const assistant = sourceFiles(SERVER).filter((f) => /species-staff-search'/.test(fs.readFileSync(f, 'utf8')));
    expect(assistant.map((f) => path.relative(SERVER, f))).toEqual(['services/intelligence-bar/tech-tools.js']);
    expect(catalog.listEntries().filter((e) => 'field_check' in e || 'fieldChecks' in e)).toEqual([]);
  });
});
