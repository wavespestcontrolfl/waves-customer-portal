'use strict';

const fs = require('fs');
const path = require('path');
const { answerEstimateQuestionFallback } = require('../services/estimate-assistant');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const readRepoFile = (relPath) => fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');

describe('wiki & Estimate Assistant retired-facts guard (2026-12-03 MD audit)', () => {
  test('wiki/protocols/mosquito-misting-systems.md removes unverified weather-sensor promises and names the misting system app', () => {
    const text = readRepoFile('wiki/protocols/mosquito-misting-systems.md');
    expect(text).not.toMatch(/\bby\s+(?:a|an\s+optional)\s+weather\s+sensor\b/i);
    expect(text).not.toMatch(/\bconnect the app and any weather sensor\b/i);
    expect(text).not.toMatch(/\bsensor status\b/i);
    expect(text).not.toMatch(/\bfrom the app\b/i);
    expect(text.toLowerCase()).toContain("misting system's app");
    expect(text).toMatch(/50°F/);
  });

  test('Estimate Assistant misting fallback matches Dec 2 ruling (no weather-sensor promise, names misting system app)', () => {
    const answer = answerEstimateQuestionFallback('Will it pause if it rains or gets cold?', {
      billing: { quoteRequired: true, amountText: null },
      services: [{ service: 'mosquito_misting_system', label: 'Mosquito Misting System Service' }],
    });
    expect(answer).not.toMatch(/\bweather sensor\b/i);
    expect(answer).not.toMatch(/\bfrom the app\b/i);
    expect(answer.toLowerCase()).toContain("misting system's app");
    expect(answer).toContain('50°F');
  });

  test('wiki/services/service-dispatch-rules.md reflects settled lawn, T&S, misting, palm, and rodent rules', () => {
    const text = readRepoFile('wiki/services/service-dispatch-rules.md');
    // Lawn Care: 9x or 12x only (6-visit retired 2026-09-24 / 10-01)
    expect(text).not.toMatch(/\b6x\s+or\s+8x\b/i);
    expect(text).toMatch(/## Lawn Care[\s\S]*?9x\s+or\s+12x/i);
    // Mosquito Misting: no retired "21-day barrier" cadence wording
    expect(text).not.toMatch(/\b21-day\s+barrier\b/i);
    // Tree & Shrub: 6 a year, or 4 quoted by the office (owner 2026-12-28), and no hardcoded $35/$75 palm pricing
    expect(text.match(/## Tree & Shrub Care[\s\S]*?(?=\n## )/)[0]).not.toMatch(/\b9x\b/i);
    expect(text).not.toMatch(/## Tree & Shrub Care[\s\S]*?\b4x\s+or\s+6x\b/i);
    expect(text).not.toMatch(/\$35\/palm|\$75\s+visit\s+minimum/i);
    expect(text).toMatch(/## Tree & Shrub Care[\s\S]*?assessment/i);
    // Second tech does first rodent visits and sealing too (owner 2026-12-22)
    expect(text).not.toMatch(/## Rodent Bait Stations[\s\S]*?\*\*Who:\*\*\s*Any licensed tech/i);
    expect(text).toMatch(/## Rodent Bait Stations[\s\S]*?first rodent visit/i);
  });

  test('technician-profiles.md, routing-rules.md and service-dispatch-rules.md give the second tech every service (owner 2026-12-04, 2026-12-22)', () => {
    const profiles = readRepoFile('wiki/techs/technician-profiles.md');
    const routing = readRepoFile('wiki/protocols/routing-rules.md');
    expect(profiles).toMatch(/Mon[–-]Sun/i);
    expect(profiles).toMatch(/Every service, in every served ZIP/i);
    expect(routing).toMatch(/Mon[–-]Sun/i);
    expect(routing).toMatch(/he takes all visits, for every service/i);
    const dispatch = readRepoFile('wiki/services/service-dispatch-rules.md');
    for (const text of [profiles, routing, dispatch]) {
      expect(text).not.toMatch(/January 4\b|own route \(?(?:from )?January 18|first solo day: Monday, January 18/i); // starts January 18, solo February 1 (owner 2026-12-26)
      expect(text).not.toMatch(/second tech's line|(?:lawn|tree & shrub) stays with Adam|Adam only|split is (?:\*\*)?by service line/i);
    }
  });
});
