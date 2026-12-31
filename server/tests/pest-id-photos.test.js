'use strict';

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const catalog = require('../services/species-catalog');
const { ENTRIES } = require('../services/lawn-target-photos');
const records = require('../data/pest-id-photos/photos.json');
const { photoFile, photoProblems, photosForSpecies } = require('../services/species-library-photos');

const SERVER = path.join(__dirname, '..');
const DIR = path.join(SERVER, 'data', 'pest-id-photos');
const GOOD = { id: 'x-1', author: 'Pat Sample', license: 'cc-by-4.0', source: 'https://example.org/1' };

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (['node_modules', 'tests', 'data'].includes(entry.name)) return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

describe('staff Pest ID pictures', () => {
  test.each([
    ['author', { author: ' ' }],
    ['license', { license: '' }],
    ['license', { license: 'PERMISSION NEEDED' }],
    ['license', { license: 'cc-by-nc-4.0' }],
    ['license', { license: 'constructor' }],
    ['source', { source: undefined }],
  ])('a picture with a bad %s is refused: %j', (field, change) => {
    expect(photoProblems(GOOD)).toEqual([]);
    expect(photoProblems({ ...GOOD, ...change })).toEqual([field]);
  });

  test('an AI picture says so, and never claims a photographer, license or source', () => {
    const ai = { id: 'x-1', aiMade: true };
    expect(photoProblems(ai)).toEqual([]);
    expect(photoProblems({ ...GOOD, aiMade: true })).toEqual(['author', 'license', 'source']);
    const [photo] = photosForSpecies('mower-scalping');
    expect(photo).toMatchObject({ aiMade: true, caption: expect.any(String) });
    expect(photo).not.toHaveProperty('author');
  });

  test('a photo from a yard we service carries no credit fields and is never marked AI', () => {
    expect(photoProblems({ id: 'x-1', ourPhoto: true })).toEqual([]);
    expect(photoProblems({ ...GOOD, ourPhoto: true })).toEqual(['author', 'license', 'source']);
    const photo = photosForSpecies('eastern-mole').find((p) => p.ourPhoto);
    expect(photo.caption).toMatch(/we service/);
    expect(photo).not.toHaveProperty('aiMade');
    expect(photo).not.toHaveProperty('author');
  });

  test('every record is credited, unique, captioned and on a real entry, or on a name the lawn sheet shows', () => {
    expect(records.filter((r) => photoProblems(r).length)).toEqual([]);
    expect(new Set(records.map((r) => r.id)).size).toBe(records.length);
    expect(records.filter((r) => !r.caption || !(catalog.getEntry(r.slug) || Object.values(ENTRIES).includes(r.slug))).map((r) => r.id)).toEqual([]);
  });

  test('every record has both files, at most 900 px, and no file is left over', async () => {
    const expected = records.flatMap((r) => [`${r.id}.webp`, `${r.id}-sm.webp`]);
    expect(fs.readdirSync(DIR).filter((f) => f !== 'photos.json').sort()).toEqual(expected.sort());
    for (const record of records) {
      const { width, height } = await sharp(photoFile(record.id)).metadata();
      expect([width, height]).toEqual([record.width, record.height]);
      expect(Math.max(width, height)).toBeLessThanOrEqual(900);
    }
  });

  test('a picture of another species says so', () => {
    expect(photosForSpecies('drywood-termite-frass')[0].closeRelative).toMatch(/Western drywood termite/);
    expect(photosForSpecies('ghost-ant')[0].closeRelative).toBeNull();
  });

  test('only the staff reference route, the staff entry and the staff lawn sheet read the pictures, and the catalog entries never carry them', () => {
    const readers = sourceFiles(SERVER).filter((f) => /species-library-photos|'data', 'pest-id-photos'|data\/pest-id-photos/.test(fs.readFileSync(f, 'utf8')));
    expect(readers.map((f) => path.relative(SERVER, f)).sort()).toEqual(['routes/tech-knowledge.js', 'services/lawn-target-photos.js', 'services/species-library-photos.js', 'services/species-staff-entry.js']);
    expect(catalog.listEntries().filter((e) => 'photos' in e)).toEqual([]);
  });
});
