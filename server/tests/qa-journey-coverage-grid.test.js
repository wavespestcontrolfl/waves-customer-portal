'use strict';
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.join(__dirname, '../..');
const E2E_PATH = path.join(REPO_ROOT, 'scripts/qa/e2e.js');
const JOURNEYS_DIR = path.join(REPO_ROOT, 'scripts/qa/journeys');
const GRID_PATH = path.join(REPO_ROOT, 'docs/qa/journey-coverage-grid.md');

const EXPECTED_HEADERS = [
  'Journey',
  'Domain',
  'Happy Path',
  'Error / Refusal',
  'Cancel / Hold / Refund',
  'Retry / Race',
  'Surface',
  'Phone (390px)',
];

function parseE2eJourneys(source) {
  const matches = [...source.matchAll(/require\(['"]\.\/journeys\/([^'"]+)['"]\)/g)];
  return matches.map((m) => m[1].replace(/\.js$/, ''));
}

function hasMobileViewport(source) {
  for (const m of source.matchAll(/viewport\s*:\s*\{[^}]*?\bwidth\s*:\s*(\d+)/g)) {
    if (Number(m[1]) <= 430) return true;
  }
  for (const m of source.matchAll(/setViewportSize\(\s*\{[^}]*?\bwidth\s*:\s*(\d+)/g)) {
    if (Number(m[1]) <= 430) return true;
  }
  return false;
}

function parseGridTable(markdown) {
  const sectionMarker = '## Live `qa:e2e` Journey Coverage Grid';
  const start = markdown.indexOf(sectionMarker);
  if (start === -1) throw new Error(`Missing section header: ${sectionMarker}`);

  const afterStart = markdown.slice(start + sectionMarker.length);
  const nextSection = afterStart.search(/\n##\s+/);
  const sectionBody = nextSection === -1 ? afterStart : afterStart.slice(0, nextSection);

  const lines = sectionBody
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('|'));

  if (lines.length < 3) {
    throw new Error('Expected header, separator, and at least one journey row in coverage grid');
  }

  const splitRow = (line) => {
    if (!line.startsWith('|') || !line.endsWith('|')) {
      throw new Error(`Malformed markdown table row: ${line}`);
    }
    return line
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim());
  };

  const headers = splitRow(lines[0]);
  const separator = splitRow(lines[1]);
  if (separator.length !== headers.length || !separator.every((cell) => /^:?-{3,}:?$/.test(cell))) {
    throw new Error(`Malformed markdown separator row: ${lines[1]}`);
  }

  const rows = lines.slice(2).map((line) => {
    const cells = splitRow(line);
    if (cells.length !== headers.length) {
      throw new Error(`Expected ${headers.length} columns in row: ${line}`);
    }
    return Object.fromEntries(headers.map((header, idx) => [header, cells[idx]]));
  });

  return { headers, rows };
}

describe('docs/qa/journey-coverage-grid.md sync guard', () => {
  test('matches scripts/qa/e2e.js and scripts/qa/journeys/*.js 1-to-1 with truthful mobile flags', () => {
    const e2eSource = fs.readFileSync(E2E_PATH, 'utf8');
    const e2eSlugs = parseE2eJourneys(e2eSource);
    expect(e2eSlugs.length).toBeGreaterThan(0);
    expect(new Set(e2eSlugs).size).toBe(e2eSlugs.length);

    const diskSlugs = fs
      .readdirSync(JOURNEYS_DIR)
      .filter((file) => file.endsWith('.js'))
      .map((file) => file.replace(/\.js$/, ''))
      .sort();

    expect([...e2eSlugs].sort()).toEqual(diskSlugs);

    const gridMarkdown = fs.readFileSync(GRID_PATH, 'utf8');
    const { headers, rows } = parseGridTable(gridMarkdown);
    expect(headers).toEqual(EXPECTED_HEADERS);

    const gridSlugs = rows.map((row) => row.Journey);
    expect(new Set(gridSlugs).size).toBe(gridSlugs.length);
    expect(gridSlugs).toEqual(e2eSlugs);

    for (const row of rows) {
      for (const header of EXPECTED_HEADERS) {
        expect(row[header]).toBeTruthy();
      }
      expect(['yes', 'no']).toContain(row['Happy Path']);
      expect(['yes', 'no']).toContain(row['Phone (390px)']);

      const journeyPath = path.join(JOURNEYS_DIR, `${row.Journey}.js`);
      const journeySource = fs.readFileSync(journeyPath, 'utf8');
      const journeyModule = require(journeyPath);
      expect(journeyModule.name).toBe(row.Journey);

      const expectedPhone = hasMobileViewport(journeySource) ? 'yes' : 'no';
      expect(row['Phone (390px)']).toBe(expectedPhone);
    }
  });
});
