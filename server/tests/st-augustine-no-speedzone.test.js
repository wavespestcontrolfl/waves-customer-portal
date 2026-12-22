// Owner 2026-12-22: "No SpeedZone on any St. Augustine, and take it out of that plan." Bermuda, zoysia and bahia keep theirs.
const { lawn } = require('../config/protocols.json');
const v13 = require('../config/lawn-protocol-v13.json');
const { activeGrassProductRules, grassBriefWarnings } = require('../services/lawn-product-grass-warnings');
const { evaluateEpaJugMatch } = require('../services/epa-jug-guard');

const SPEEDZONE = /speed\s*zone/i;
const treatmentLines = (program) => program.visits.flatMap((visit) => [visit.primary, visit.secondary].flatMap((text) => String(text || '').split('\n')));
const messageFor = (grassType, name) => activeGrassProductRules({ grassType, otherGrasses: [] }).rules
  .filter((rule) => new RegExp(rule.pattern, 'i').test(name)).map((rule) => rule.message).join(' ');

describe('no SpeedZone on St. Augustine', () => {
  test.each([['protocols.json', lawn.st_augustine], ['lawn-protocol-v13.json', v13.st_augustine]])('%s: no St. Augustine visit names it as a treatment', (_file, program) => {
    expect(program.visits).toHaveLength(12);
    expect(treatmentLines(program).filter((line) => SPEEDZONE.test(line))).toEqual([]);
  });

  test('every other mention in the St. Augustine plan is the ban itself', () => {
    const { notes, visits, site_condition_rules: rules } = lawn.st_augustine;
    const mentions = [...notes, ...Object.values(rules), ...visits.map((visit) => visit.notes)].filter((text) => SPEEDZONE.test(text));
    expect(mentions.length).toBeGreaterThan(0);
    for (const text of mentions) expect(text).toMatch(/^(⚠ )?No SpeedZone on any variety of this grass/);
  });

  // The protocol page and the tank sheet print the live plan's own safety_rules, not the static list, when the plan has them.
  // The three v13 tracks are one program (a mixed or unknown lawn may read any of them), so each carries the same line.
  test.each(['st_augustine', 'bermuda', 'zoysia'])('the live v13 plan states the ban in its safety rules and nowhere else: %s', (track) => {
    const ban = 'SpeedZone: never on any St. Augustine lawn, whatever the variety (Waves rule).';
    expect(v13[track].safety_rules.filter((line) => SPEEDZONE.test(line))).toEqual([ban]);
    expect(JSON.stringify({ ...v13[track], safety_rules: [] })).not.toMatch(SPEEDZONE);
  });

  // Estimate product review (protocolContainsProduct) reads the whole plan as text, so a ban that
  // spells the catalog name in full would count the product as part of the plan.
  test('no ban line spells the full catalog name', () => {
    for (const plan of [lawn.st_augustine, v13.st_augustine, v13.bermuda, v13.zoysia]) {
      expect(JSON.stringify(plan).toLowerCase().replace(/[^a-z0-9]+/g, ' ')).not.toContain('speedzone southern');
    }
  });

  // Both visits carry K-Flow, a fertilizer, and Celsius never mixes with fertilizer (product_mix_rules).
  test('April and September name no replacement, so scheduled Celsius stays at January and July', () => {
    const scheduled = lawn.st_augustine.visits.filter((visit) => /celsius/i.test(visit.primary)).map((visit) => visit.month);
    expect(scheduled).toEqual(['Jan', 'Jul']);
    const open = lawn.st_augustine.visits.filter((visit) => ['Apr', 'Sep'].includes(visit.month));
    expect(open).toHaveLength(2);
    for (const visit of open) expect(`${visit.primary}\n${visit.secondary}`).not.toMatch(/celsius/i);
  });

  test.each([
    ['bermuda', ['Jan', 'Mar', 'Apr', 'Sep', 'Oct', 'Nov']],
    ['zoysia', ['Jan', 'Apr', 'Jul', 'Sep', 'Oct', 'Nov']],
    ['bahia', ['Jan', 'Mar', 'Apr', 'Jul', 'Sep', 'Nov']],
  ])('%s still names SpeedZone in the same months', (track, months) => {
    expect(lawn[track].visits.filter((visit) => SPEEDZONE.test(`${visit.primary}\n${visit.secondary}`)).map((visit) => visit.month)).toEqual(months);
  });

  test.each(['SpeedZone Southern', 'SpeedZone Southern EW', 'SpeedZone® Southern', 'Speed Zone', 'SPEED-ZONE'])('%s: the technician warning bans it on St. Augustine and does not offer a variety check', (name) => {
    expect(messageFor('st_augustine', name)).toMatch(/do NOT spray on any St\. Augustine/);
    expect(messageFor('st_augustine', name)).not.toMatch(/cultivar|Floratam|50–85/i);
    expect(messageFor(null, name)).toMatch(/NOT for any St\. Augustine/);
    expect(messageFor('bermuda', name)).toMatch(/50–85°F/);
    expect(messageFor('zoysia', name)).toMatch(/50–85°F/);
    expect(messageFor('bahia', name)).toMatch(/50–85°F/);
  });

  test('the visit brief line bans it on St. Augustine', () => {
    const line = grassBriefWarnings({ grassType: 'st_augustine' }).lines.find((text) => SPEEDZONE.test(text));
    expect(line).toMatch(/Do NOT spray SpeedZone Southern \/ EW on any St\. Augustine/);
    expect(line).toMatch(/Recognition \/ Fusilade II: never on ProVista, Captiva, or Seville/);
  });

  test('the jug photo check calls it a mismatch on St. Augustine and keeps the temperature caution elsewhere', () => {
    const check = (grassType) => evaluateEpaJugMatch({ productName: 'SpeedZone Southern', extractedText: 'EPA Reg. No. 2217-835', serviceType: 'lawn', grassType, protocols: { lawn } });
    expect(check('st_augustine').status).toBe('mismatch');
    expect(check('st_augustine').warnings.join(' ')).toMatch(/SpeedZone does not go on any St\. Augustine lawn/);
    expect(check('st_augustine').warnings.join(' ')).not.toMatch(/50-85 F/);
    for (const extractedText of ['Speed Zone Southern EW', 'SpeedZone® Southern EW', 'SPEED-ZONE']) {
      const scan = evaluateEpaJugMatch({ productName: 'Herbicide', extractedText, serviceType: 'lawn', grassType: 'st_augustine', protocols: { lawn } });
      expect(scan.status).toBe('mismatch');
      expect(scan.warnings.join(' ')).toMatch(/SpeedZone does not go on any St\. Augustine lawn/);
    }
    for (const grass of ['bermuda', 'zoysia', 'bahia']) {
      expect(check(grass).status).toBe('caution');
      expect(check(grass).warnings.join(' ')).toMatch(/50-85 F/);
    }
  });
});
